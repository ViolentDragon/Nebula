param(
  [string]$AndroidJar,
  [string]$Aapt2,
  [string]$R8Jar,
  [string]$ApkSigJar,
  [string]$ZxingJar,
  [string]$JavaBin,
  [string]$OutputDirectory
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$android = Join-Path $root 'android'
$appSource = Join-Path $android 'app\src\main'
$state = Join-Path $android '.build'
$work = Join-Path ([IO.Path]::GetTempPath()) ('nebula-apk-' + [guid]::NewGuid().ToString('N'))
$release = if ($OutputDirectory) { $OutputDirectory } else { Join-Path $root 'release\android' }
$tools = if ($env:NEBULA_ANDROID_TOOLS) { $env:NEBULA_ANDROID_TOOLS } else { Join-Path $state 'tools' }

function Find-AndroidTool([string]$Path, [string]$Name) {
  if (!$Path) { $Path = Join-Path $tools $Name }
  if (!(Test-Path -LiteralPath $Path -PathType Leaf)) {
    throw "Android build tool missing: $Path. Configure NEBULA_ANDROID_TOOLS or the build-android.ps1 arguments."
  }
  (Resolve-Path -LiteralPath $Path).Path
}

$androidJar = Find-AndroidTool $AndroidJar 'android.jar'
$aapt = Find-AndroidTool $Aapt2 'aapt2.exe'
$r8 = Find-AndroidTool $R8Jar 'r8.jar'
$apksig = Find-AndroidTool $ApkSigJar 'apksig.jar'
$zxing = Find-AndroidTool $ZxingJar 'zxing-core.jar'
if ($JavaBin) {
  $java = Join-Path $JavaBin 'java.exe'
  $javac = Join-Path $JavaBin 'javac.exe'
  $jar = Join-Path $JavaBin 'jar.exe'
  $keytool = Join-Path $JavaBin 'keytool.exe'
} else {
  $java = (Get-Command java.exe).Source
  $javac = Join-Path (Split-Path $java) 'javac.exe'
  $jar = Join-Path (Split-Path $java) 'jar.exe'
  $keytool = Join-Path (Split-Path $java) 'keytool.exe'
}

function Invoke-Tool([string]$Executable, [string[]]$ToolArgs) {
  & $Executable @ToolArgs
  if ($LASTEXITCODE -ne 0) { throw "$Executable failed ($LASTEXITCODE)" }
}

$generated = Join-Path $work 'generated'
$classes = Join-Path $work 'classes'
$dex = Join-Path $work 'dex'
# Older Windows builds of aapt2 require a path representable in the system code page.
New-Item -ItemType Directory -Force -Path $generated,$classes,$dex,$release,$state | Out-Null
$src = Join-Path $work 'main'
Copy-Item -LiteralPath $appSource -Destination $src -Recurse
$manifestPath = Join-Path $src 'AndroidManifest.xml'
$manifest = (Get-Content -LiteralPath $manifestPath -Raw).Replace('<manifest ', '<manifest package="com.nebula.mediaplayer" ')
[IO.File]::WriteAllText($manifestPath, $manifest, [System.Text.UTF8Encoding]::new($false))
$assets = Join-Path $work 'assets'
New-Item -ItemType Directory -Path $assets -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $root 'src\shared\vod-sources.json') -Destination $assets
$shaderSource = Join-Path $root 'src\main\player\anime4k'
Get-ChildItem -LiteralPath $shaderSource -Filter '*.glsl' -File | Copy-Item -Destination $assets
Copy-Item -LiteralPath (Join-Path $shaderSource 'LICENSE.txt') -Destination (Join-Path $assets 'Anime4K-LICENSE.txt')
$gradle = Get-Content -LiteralPath (Join-Path $android 'app\build.gradle') -Raw
$versionCode = [regex]::Match($gradle, '(?m)^\s*versionCode (\d+)').Groups[1].Value
$versionName = [regex]::Match($gradle, "(?m)^\s*versionName '([^']+)'").Groups[1].Value
if (!$versionCode -or !$versionName) { throw '无法读取 Android 版本' }
$resources = Join-Path $work 'resources.zip'
$unsigned = Join-Path $work 'unsigned.apk'
$program = Join-Path $work 'classes.jar'
$keystore = Join-Path $state 'local-debug.p12'
$signed = Join-Path $work 'Nebula-Android.apk'

Invoke-Tool $aapt @('compile','--dir',(Join-Path $src 'res'),'-o',$resources)
Invoke-Tool $aapt @('link','-I',$androidJar,'--manifest',(Join-Path $src 'AndroidManifest.xml'),
  '--min-sdk-version','23','--target-sdk-version','34','--version-code',$versionCode,'--version-name',$versionName,'-A',$assets,
  '--java',$generated,'--auto-add-overlay','-R',$resources,'-o',$unsigned)
$sources = @((Get-ChildItem -LiteralPath (Join-Path $src 'java'),$generated -Filter '*.java' -File -Recurse).FullName)
Invoke-Tool $javac (@('--release','8','-encoding','UTF-8','-cp',"$androidJar;$zxing",'-d',$classes) + $sources)
Invoke-Tool $jar @('cf',$program,'-C',$classes,'.')
Invoke-Tool $java @('-cp',$r8,'com.android.tools.r8.D8','--lib',$androidJar,'--min-api','23','--output',$dex,$program,$zxing)
Invoke-Tool $jar @('uf',$unsigned,'-C',$dex,'classes.dex')
$archiveEntries = & $jar tf $unsigned
if ($LASTEXITCODE -ne 0) { throw '无法读取 APK 内容' }
foreach ($asset in 'vod-sources.json','Anime4K_Restore_CNN_Soft_S.glsl','Anime4K_Upscale_CNN_x2_S.glsl','Anime4K-LICENSE.txt') {
  if ($archiveEntries -cnotcontains "assets/$asset") { throw "APK 缺少资源 $asset" }
}

if (!(Test-Path -LiteralPath $keystore)) {
  Invoke-Tool $keytool @('-genkeypair','-storetype','PKCS12','-keystore',$keystore,
    '-storepass','android','-keypass','android','-alias','nebula-local','-keyalg','RSA','-keysize','2048',
    '-validity','10000','-dname','CN=Nebula Local Android')
}
$signer = Join-Path $work 'SignNebula.java'
@'
import com.android.apksig.ApkSigner;
import com.android.apksig.ApkVerifier;
import java.io.File;
import java.io.FileInputStream;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.cert.X509Certificate;
import java.util.Collections;

public class SignNebula {
    public static void main(String[] args) throws Exception {
        char[] password = "android".toCharArray();
        KeyStore keys = KeyStore.getInstance("PKCS12");
        try (FileInputStream input = new FileInputStream(args[2])) {
            keys.load(input, password);
        }
        ApkSigner.SignerConfig signer = new ApkSigner.SignerConfig.Builder("Nebula",
                (PrivateKey) keys.getKey("nebula-local", password),
                Collections.singletonList((X509Certificate) keys.getCertificate("nebula-local"))).build();
        File output = new File(args[1]);
        new ApkSigner.Builder(Collections.singletonList(signer))
                .setInputApk(new File(args[0])).setOutputApk(output).setMinSdkVersion(23)
                .setV1SigningEnabled(true).setV2SigningEnabled(true).setV3SigningEnabled(true).build().sign();
        ApkVerifier.Result result = new ApkVerifier.Builder(output).setMinCheckedPlatformVersion(23).build().verify();
        if (!result.isVerified() || !result.isVerifiedUsingV2Scheme()) {
            throw new IllegalStateException("APK signature failed verification: " + result.getErrors());
        }
        System.out.println("Android APK v2 signing verified.");
    }
}
'@ | Set-Content -LiteralPath $signer -Encoding ascii
Invoke-Tool $java @('--class-path',$apksig,$signer,$unsigned,$signed,$keystore)
Invoke-Tool $aapt @('dump','badging',$signed)
$destination = Join-Path $release 'Nebula-Android.apk'
$staged = Join-Path $release ('Nebula-Android-' + [guid]::NewGuid().ToString('N') + '.apk')
Copy-Item -LiteralPath $signed -Destination $staged
try {
  Move-Item -LiteralPath $staged -Destination $destination -Force
} finally {
  if (Test-Path -LiteralPath $staged) { Remove-Item -LiteralPath $staged -Force }
}
Get-Item -LiteralPath $destination

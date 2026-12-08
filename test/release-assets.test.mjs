import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { collectReleaseAssets, GitHubReleases } from '../scripts/release-assets.mjs';
import { localReleaseTags, maintainLocalRelease } from '../scripts/pack-windows.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'nebula-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    file(path) {
      const target = join(root, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, path);
      return target;
    },
  };
}

test('Release 按平台收集多种版本，跳过旧目录和解包目录', (t) => {
  const { root, file } = fixture(t);
  for (const path of [
    'v0.1.5/Nebula-0.1.5-x64.exe',
    'v0.1.5/Nebula-0.1.5-portable.exe',
    'v0.1.5/latest.yml',
    'v0.1.5/Nebula-0.1.5-x64.exe.blockmap',
    'v0.1.5/linux/Nebula-x64.tar.gz',
    'android/Nebula-arm64.apk',
    'android/Nebula-x86.apk',
    'macos/Nebula-universal.dmg',
    'v0.1.4/Nebula-old.apk',
    'desktop/Nebula.exe',
    'v0.1.5/win-unpacked/Nebula.exe',
    'android/build.log',
  ]) file(path);

  const files = collectReleaseAssets(root, 'v0.1.5', 'Nebula', { requireWindows: true });
  assert.deepEqual(files.map((entry) => entry.name).sort(), [
    'Nebula-0.1.5-portable.exe', 'Nebula-0.1.5-x64.exe', 'Nebula-0.1.5-x64.exe.blockmap',
    'Nebula-arm64.apk', 'Nebula-universal.dmg', 'Nebula-x64.tar.gz', 'Nebula-x86.apk', 'latest.yml',
  ]);
  const extras = collectReleaseAssets(root, 'v0.1.5', 'Nebula', { extrasOnly: true });
  assert.deepEqual(extras.map((entry) => entry.name).sort(), [
    'Nebula-arm64.apk', 'Nebula-universal.dmg', 'Nebula-x64.tar.gz', 'Nebula-x86.apk',
  ]);
  file('v0.1.5/Nebula-ARM64.apk');
  assert.throws(() => collectReleaseAssets(root, 'v0.1.5', 'Nebula'), /附件重名/);
});

test('完整更新同步两个独立端，并保留前两个版本目录', (t) => {
  const { root, file } = fixture(t);
  const apk = 'Nebula-Android.apk';
  const activeApk = file('android/' + apk);
  const previousInstaller = file('v0.1.7/Nebula-0.1.7-x64.exe');
  const latestInstaller = file('v0.1.8/Nebula-0.1.8-x64.exe');
  const desktop = file('desktop/Nebula.exe');
  const win = 'v0.1.9/win-unpacked/Nebula.exe';
  for (const path of [
    win,
    'v0.1.9/win-unpacked/resources/app.asar',
    'v0.1.9/Nebula-0.1.9-x64.exe',
    'v0.1.9/Nebula-0.1.9-portable.exe',
  ]) file(path);

  const requirements = { requireWindows: true, requireAndroid: true };
  assert.throws(() => collectReleaseAssets(root, 'v0.1.9', 'Nebula', requirements), /缺少本次发布的 Android/);
  assert.equal(readFileSync(desktop, 'utf8'), 'desktop/Nebula.exe');

  const archivedApk = file('v0.1.9/android/' + apk);
  maintainLocalRelease(root, '0.1.9', 'Nebula', { includeAndroid: true });
  assert.deepEqual(readdirSync(root).sort(), ['android', 'desktop', 'v0.1.7', 'v0.1.8', 'v0.1.9']);
  assert.deepEqual(localReleaseTags(root).sort(), ['v0.1.7', 'v0.1.8', 'v0.1.9']);
  assert.equal(readFileSync(desktop, 'utf8'), win);
  assert.equal(readFileSync(activeApk, 'utf8'), readFileSync(archivedApk, 'utf8'));
  assert.equal(readFileSync(previousInstaller, 'utf8'), 'v0.1.7/Nebula-0.1.7-x64.exe');
  assert.equal(readFileSync(latestInstaller, 'utf8'), 'v0.1.8/Nebula-0.1.8-x64.exe');

  writeFileSync(activeApk, 'future APK');
  const files = collectReleaseAssets(root, 'v0.1.9', 'Nebula', requirements);
  assert.equal(files.find((entry) => entry.name === apk).path, archivedApk);
  assert.equal(files.filter((entry) => entry.name === apk).length, 1);
});

test('两段标签使用同名归档目录并收集三段版本的 Windows 程序包', (t) => {
  const { root, file } = fixture(t);
  const archive = 'v1.10';
  file('v1.9/Nebula-1.9.0-x64.exe');
  const desktopExe = file(archive + '/win-unpacked/Nebula.exe');
  file(archive + '/win-unpacked/resources/app.asar');
  const installer = file(archive + '/Nebula-1.10.0-x64.exe');
  file(archive + '/Nebula-1.10.0-portable.exe');
  const apk = file(archive + '/android/Nebula-Android.apk');

  assert.deepEqual(localReleaseTags(root).sort(), ['v1.10', 'v1.9']);
  assert.throws(() => maintainLocalRelease(root, '1.9', 'Nebula'), /已有更新的版本目录/);
  maintainLocalRelease(root, '1.10', 'Nebula', { includeAndroid: true });
  assert.equal(readFileSync(join(root, 'desktop/Nebula.exe'), 'utf8'), readFileSync(desktopExe, 'utf8'));
  const options = { requireWindows: true, requireAndroid: true };
  const assets = collectReleaseAssets(root, archive, 'Nebula', options);
  assert.ok(assets.some((entry) => entry.path === installer));
  assert.equal(assets.filter((entry) => entry.path === apk).length, 1);
});

test('上传失败保留草稿，重试复用已校验附件，完整后公开', async (t) => {
  const { root, file } = fixture(t);
  file('android/Nebula.apk');
  file('linux/Nebula.AppImage');
  const files = collectReleaseAssets(root, 'v0.2.0', 'Nebula');
  const assets = [];
  const upload_url = 'https://uploads.github.com/repos/owner/project/releases/1/assets{?name,label}';
  let release;
  let failSecond = true;
  let uploads = 0;
  const client = new GitHubReleases('owner/project', 'test-token', async (input, request) => {
    const url = new URL(input);
    switch (`${request.method ?? 'GET'} ${url.pathname}`) {
      case 'GET /repos/owner/project/releases/tags/v0.2.0':
        return release?.draft !== false ? new Response(null, { status: 404 }) : Response.json(release);
      case 'GET /repos/owner/project/releases':
        return Response.json(release ? [release] : []);
      case 'POST /repos/owner/project/releases':
        assert.equal(release, undefined);
        release = { id: 1, tag_name: 'v0.2.0', draft: true, upload_url, assets };
        return Response.json(release);
      case 'POST /repos/owner/project/releases/1/assets': {
        const content = await new Response(request.body).arrayBuffer();
        const asset = {
          name: url.searchParams.get('name'), state: 'uploaded', size: content.byteLength,
          digest: `sha256:${createHash('sha256').update(new Uint8Array(content)).digest('hex')}`,
        };
        assert.equal(Number(request.headers['Content-Length']), asset.size);
        if (asset.name.endsWith('.AppImage') && failSecond) {
          return Response.json({ message: 'Upload temporarily unavailable' }, { status: 500 });
        }
        assets.push(asset);
        uploads++;
        return Response.json(asset);
      }
      case 'GET /repos/owner/project/releases/1':
        return Response.json(release);
      case 'PATCH /repos/owner/project/releases/1':
        assert.equal(assets.length, files.length);
        assert.equal(JSON.parse(request.body).draft, false);
        release.draft = false;
        return Response.json(release);
      default:
        throw new Error(`Unexpected request ${request.method} ${url}`);
    }
  });
  await assert.rejects(client.publish('v0.2.0', files), /HTTP 500/);
  assert.equal(release.draft, true);
  assert.equal(assets.length, 1);
  failSecond = false;
  const published = await client.publish('v0.2.0', files);
  assert.equal(published.draft, false);
  await client.publish('v0.2.0', files, { assetsOnly: true });
  assert.equal(uploads, 2);
});

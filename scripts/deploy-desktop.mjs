/**
 * 默认使用 release/desktop。指定 NEBULA_DESKTOP_DIR 时，也可同步到另一个目录。
 * 用法：node scripts/deploy-desktop.mjs [--shortcut]
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tagForPackageVersion } from './release-version.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const source = join(root, 'release', tagForPackageVersion(version), 'win-unpacked');
const desktop = join(root, 'release', 'desktop');
const configuredDestination = process.env['NEBULA_DESKTOP_DIR'];

function includesPath(parent, child) {
  const childPath = relative(parent, child);
  return !isAbsolute(childPath) && !/^\.\.(?:[\\/]|$)/.test(childPath);
}

function install(from, to) {
  if (includesPath(from, to) || includesPath(to, from)) {
    throw new Error('安装目录与构建目录重叠，请指定独立的 NEBULA_DESKTOP_DIR');
  }
  mkdirSync(to, { recursive: true });
  if (relative(to, realpathSync(to)) !== '') throw new Error('安装目录指向其他位置');
  for (const name of readdirSync(to)) rmSync(join(to, name), { recursive: true, force: true });
  cpSync(from, to, { recursive: true });
  console.log('[deploy] 程序已同步至 ' + to);
}

function createShortcuts(exe) {
  const quote = (value) => "'" + value.replaceAll("'", "''") + "'";
  const command = `
$shell = New-Object -ComObject WScript.Shell
foreach ($folder in 'Desktop', 'Programs') {
  $shortcut = $shell.CreateShortcut((Join-Path ([Environment]::GetFolderPath($folder)) '星云影库.lnk'))
  $shortcut.TargetPath = ${quote(exe)}
  $shortcut.WorkingDirectory = ${quote(dirname(exe))}
  $shortcut.Description = '星云影库 Nebula'
  $shortcut.Save()
}
`;
  execFileSync('powershell', ['-NoProfile', '-Command', command], { encoding: 'utf8', windowsHide: true });
  console.log('[deploy] 已更新桌面与开始菜单快捷方式');
}

try {
  const localDesktop = !configuredDestination && existsSync(join(desktop, 'Nebula.exe')) ? desktop : source;
  if (!existsSync(join(localDesktop, 'Nebula.exe'))) {
    throw new Error('找不到 ' + join(localDesktop, 'Nebula.exe') + '，请先运行 npm run pack');
  }

  const from = realpathSync(localDesktop);
  const to = configuredDestination ? resolve(configuredDestination) : from;
  if (relative(from, to) !== '') install(from, to);

  const exe = join(to, 'Nebula.exe');
  if (process.argv.includes('--shortcut')) createShortcuts(exe);
  console.log('[deploy] ' + exe);
} catch (error) {
  console.error('[deploy] ' + error.message);
  process.exitCode = 1;
}

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { windowsExecutables } from './release-assets.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const releaseDir = join(root, 'release');

export function versionParts(value) {
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value);
  return match?.slice(1).map(BigInt);
}

export function compareVersions(a, b) {
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

export async function withReleaseLock(action) {
  mkdirSync(releaseDir, { recursive: true });
  checkDirectory(releaseDir);
  const lock = join(releaseDir, '.update.lock');
  try {
    writeFileSync(lock, String(process.pid) + '\n', { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error('打包或更新已在运行。若上次异常中断，确认进程结束后可移除 ' + lock);
  }
  try {
    return await action();
  } finally {
    unlinkSync(lock);
  }
}

export function buildWindows(args) {
  const options = { cwd: root, stdio: 'inherit', windowsHide: true };
  const node = process.execPath;
  execFileSync(node, [process.env.npm_execpath, 'run', 'build'], options);
  execFileSync(node, [join(root, 'scripts', 'vendor-mpv.mjs')], options);
  execFileSync(node, [join(root, 'node_modules', 'electron-builder', 'cli.js'), '--win', '--x64', ...args], options);
}

function checkDirectory(path) {
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) {
    throw new Error('软件包目录不可用：' + path);
  }
}

function requireFile(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size === 0) {
    throw new Error('缺少打包产物：' + path);
  }
}

function replaceDesktop(release, source) {
  const desktop = join(release, 'desktop');
  const hadDesktop = existsSync(desktop);
  if (hadDesktop) checkDirectory(desktop);

  const stage = mkdtempSync(join(release, '.desktop-sync-'));
  const next = join(stage, 'next');
  const previous = join(stage, 'previous');
  let installed = false;
  try {
    cpSync(source, next, { recursive: true, preserveTimestamps: true, force: false, errorOnExist: true });
    if (hadDesktop) renameSync(desktop, previous);
    try {
      renameSync(next, desktop);
      installed = true;
    } catch (error) {
      if (hadDesktop) renameSync(previous, desktop);
      throw error;
    }
  } finally {
    // Keep the previous desktop available if a failed swap could not be rolled back.
    if (installed || !existsSync(previous)) {
      checkDirectory(stage);
      rmSync(stage, { recursive: true, force: true, maxRetries: 2 });
    }
  }
}

export function maintainLocalRelease(release, version, product, { directoryOnly = false } = {}) {
  const versionNumber = versionParts(version);
  if (!versionNumber || version.startsWith('v')) throw new Error('无效的 Windows 软件包版本：' + version);
  checkDirectory(release);

  const tag = 'v' + version;
  const output = join(release, tag);
  const source = join(output, 'win-unpacked');
  checkDirectory(output);
  checkDirectory(source);
  requireFile(join(source, product + '.exe'));
  requireFile(join(source, 'resources', 'app.asar'));
  if (!directoryOnly) {
    for (const file of windowsExecutables(version, product)) requireFile(join(output, file));
  }

  const directories = readdirSync(release, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  const versionDirectories = directories.filter(({ name }) => name.startsWith('v') && versionParts(name));
  if (versionDirectories.some(({ name }) => compareVersions(versionParts(name), versionNumber) > 0)) {
    throw new Error('已存在更新的版本目录，无法将 desktop 更新为 ' + tag);
  }

  const previousBackup = /^\.(?:desktop|v\d+\.\d+\.\d+)(?:-[\w-]+)?-previous-\d+$/;
  const old = directoryOnly ? [] : directories
    .filter(({ name }) => previousBackup.test(name) || (name !== tag && name.startsWith('v') && versionParts(name)))
    .map(({ name }) => join(release, name));
  for (const path of old) checkDirectory(path);

  replaceDesktop(release, source);
  for (const path of old) {
    checkDirectory(path);
    rmSync(path, { recursive: true, force: true, maxRetries: 2 });
  }
  console.log('[pack] desktop 已同步到 ' + tag + '，清理了 ' + old.length + ' 个旧目录。');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    await withReleaseLock(() => {
      buildWindows(args);
      // Keep custom electron-builder output independent of the standard release directories.
      if (args.every((arg) => ['--dir', '--publish=never'].includes(arg))) {
        const { version, productName } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
        maintainLocalRelease(releaseDir, version, productName, { directoryOnly: args.includes('--dir') });
      }
    });
  } catch (error) {
    console.error('[pack] ' + error.message);
    process.exitCode = 1;
  }
}

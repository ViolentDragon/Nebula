import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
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

export function localReleaseTags(release) {
  return readdirSync(release, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('v') && versionParts(entry.name))
    .map(({ name }) => name);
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

function refreshLocalApps(release, apps) {
  const stage = mkdtempSync(join(release, '.app-sync-'));
  const moves = [];
  let keepStage = false;
  try {
    for (const [index, app] of apps.entries()) {
      const { from, to, directory } = app;
      checkDirectory(dirname(to));
      const existing = lstatSync(to, { throwIfNoEntry: false });
      if (existing && !(directory ? existing.isDirectory() : existing.isFile())) {
        throw new Error('安装路径不可用：' + to);
      }
      const next = join(stage, `next-${index}`);
      const previous = join(stage, `previous-${index}`);
      cpSync(from, next, { recursive: directory, preserveTimestamps: true, force: false, errorOnExist: true });
      moves.push({ to, next, previous, existing, backedUp: false, replaced: false });
    }

    for (const move of moves) {
      if (move.existing) {
        renameSync(move.to, move.previous);
        move.backedUp = true;
      }
      renameSync(move.next, move.to);
      move.replaced = true;
    }
  } catch (error) {
    const failures = [];
    for (const move of moves.reverse()) {
      try {
        if (move.replaced) renameSync(move.to, move.next);
        if (move.backedUp) renameSync(move.previous, move.to);
      } catch (restoreError) {
        failures.push(restoreError.message);
      }
    }
    if (failures.length) {
      keepStage = true;
      throw new Error(`本地软件包同步失败：${error.message}。恢复文件位于 ${stage}。 ${failures.join(' | ')}`);
    }
    throw error;
  } finally {
    if (!keepStage) {
      checkDirectory(stage);
      rmSync(stage, { recursive: true, force: true, maxRetries: 2 });
    }
  }
}

function checkLatestVersion(release, version) {
  const current = versionParts(version);
  if (!current || version.startsWith('v')) throw new Error('无效的 Windows 软件包版本：' + version);
  if (localReleaseTags(release).some((tag) => compareVersions(versionParts(tag), current) > 0)) {
    throw new Error('已有更新的版本目录，请使用 update-release.cmd --package-only 构建下一版');
  }
}

export function maintainLocalRelease(release, version, product, { directoryOnly = false, includeAndroid = false } = {}) {
  checkDirectory(release);
  checkLatestVersion(release, version);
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

  const apps = [{ from: source, to: join(release, 'desktop'), directory: true }];
  if (includeAndroid) {
    const snapshot = join(output, 'android');
    checkDirectory(snapshot);
    const apk = 'Nebula-Android.apk';
    const from = join(snapshot, apk);
    requireFile(from);
    const android = join(release, 'android');
    mkdirSync(android, { recursive: true });
    checkDirectory(android);
    apps.push({ from, to: join(android, apk), directory: false });
  }
  refreshLocalApps(release, apps);
  console.log('[pack] 已同步 ' + (includeAndroid ? 'desktop 与 android' : 'desktop') + '，本次产物位于 ' + tag + '。');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    await withReleaseLock(() => {
      const syncDesktop = args.every((arg) => ['--dir', '--publish=never'].includes(arg));
      const { version, productName } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
      if (syncDesktop) {
        checkLatestVersion(releaseDir, version);
        if (existsSync(join(releaseDir, 'v' + version, 'android', 'Nebula-Android.apk'))) {
          throw new Error('此版本已完成归档，请使用 update-release.cmd --package-only 构建下一版');
        }
      }
      buildWindows(args);
      if (syncDesktop) maintainLocalRelease(releaseDir, version, productName, { directoryOnly: args.includes('--dir') });
    });
  } catch (error) {
    console.error('[pack] ' + error.message);
    process.exitCode = 1;
  }
}

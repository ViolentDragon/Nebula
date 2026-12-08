import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';

const mockReleaseServices = String.raw`
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

const spawn = cp.spawnSync;
const execFile = cp.execFileSync;
const bare = process.env.NEBULA_TEST_REMOTE;
const cwd = process.cwd();
const releaseDir = join(cwd, 'release');
const events = join(releaseDir, '.events');
const stateFile = join(releaseDir, '.mock-github.json');
const testAuth = 'test-token';
const tag = 'v1.2';
const api = 'https://api.github.com/repos/owner/Nebula';
const event = (name) => appendFileSync(events, name + '\n');

function verifyPushedSource() {
  const head = execFile('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const remoteHead = execFile('git', ['--git-dir', bare, 'rev-parse', 'refs/heads/master'], { encoding: 'utf8' }).trim();
  assert.equal(remoteHead, head);
  assert.equal(execFile('git', ['--git-dir', bare, 'show', 'refs/heads/master:latest.txt'], { encoding: 'utf8' }).trim(), 'new content');
  const pkg = execFile('git', ['--git-dir', bare, 'show', 'refs/heads/master:package.json'], { encoding: 'utf8' });
  assert.equal(JSON.parse(pkg).version, '1.2.0');
}

cp.spawnSync = (command, args, opts) => {
  if (command === 'git' && args.join(' ') === 'remote get-url --push origin') {
    return { status: 0, stdout: 'https://github.com/owner/Nebula.git\n' };
  }
  if (command === process.execPath && (args[1] === 'test' || args[1] === 'run' && args[2] === 'typecheck')) {
    verifyPushedSource();
    event(args[1] === 'test' ? 'test' : 'typecheck');
    return { status: 0 };
  }
  if (command === 'powershell.exe' && args.some((arg) => arg.endsWith('build-android.ps1'))) {
    verifyPushedSource();
    event('android');
    const output = args[args.indexOf('-OutputDirectory') + 1];
    mkdirSync(output, { recursive: true });
    writeFileSync(join(output, 'Nebula-Android.apk'), 'Android APK');
    return { status: 0 };
  }
  return spawn(command, args, opts);
};

cp.execFileSync = (command, args, opts) => {
  if (command === process.execPath && args[1] === 'run' && args[2] === 'build') {
    verifyPushedSource();
    event('compile');
    return;
  }
  if (command === process.execPath && args[0].endsWith('vendor-mpv.mjs')) return;
  if (command === process.execPath && args[0].endsWith('electron-builder\\cli.js')) {
    verifyPushedSource();
    event('windows');
    const output = args.find((arg) => arg.startsWith('--config.directories.output=')).split('=')[1];
    const activity = join(output, 'win-unpacked');
    mkdirSync(join(activity, 'resources'), { recursive: true });
    writeFileSync(join(activity, 'Nebula.exe'), 'Synced desktop');
    writeFileSync(join(activity, 'resources', 'app.asar'), 'Desktop app');
    const installer = 'Nebula-1.2.0-x64.exe';
    const bytes = Buffer.from('Windows installer');
    writeFileSync(join(output, installer), bytes);
    const once = join(releaseDir, '.portable-missing-once');
    if (existsSync(once)) writeFileSync(join(output, 'Nebula-1.2.0-portable.exe'), 'Windows portable');
    else writeFileSync(once, 'first build omitted portable');
    writeFileSync(join(output, installer + '.blockmap'), 'Update map');
    writeFileSync(join(output, 'latest.yml'), 'version: 1.2.0\nsha512: ' + createHash('sha512').update(bytes).digest('base64') + '\n');
    return;
  }
  return execFile(command, args, opts);
};
syncBuiltinESMExports();

globalThis.fetch = async (input, request) => {
  const url = new URL(input);
  const method = request.method ?? 'GET';
  assert.equal(request.headers.Authorization, 'Bearer ' + testAuth);
  let draft = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : null;
  const save = () => writeFileSync(stateFile, JSON.stringify(draft));
  if (url.href === api) return Response.json({ full_name: 'owner/Nebula', permissions: { push: true } });
  if (url.href === api + '/releases/tags/' + tag) return draft?.draft === false ? Response.json(draft) : new Response(null, { status: 404 });
  if (url.pathname === '/repos/owner/Nebula/releases' && method === 'GET') return Response.json(draft ? [draft] : []);
  if (url.href === api + '/releases' && method === 'POST') {
    assert.equal(JSON.parse(request.body).tag_name, tag);
    assert.equal(readFileSync(join(releaseDir, 'desktop/Nebula.exe'), 'utf8'), 'Synced desktop');
    assert.equal(readFileSync(join(releaseDir, 'android/Nebula-Android.apk'), 'utf8'), 'Android APK');
    assert.equal(execFile('git', ['--git-dir', bare, 'rev-parse', 'refs/tags/' + tag], { encoding: 'utf8' }).trim(),
      execFile('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim());
    event('draft');
    draft = { id: 1, tag_name: tag, draft: true, upload_url: 'https://uploads.github.com/repos/owner/Nebula/releases/1/assets{?name}',
      html_url: 'https://github.com/owner/Nebula/releases/tag/' + tag, assets: [] };
    save();
    return Response.json(draft);
  }
  if (url.origin === 'https://uploads.github.com' && method === 'POST') {
    if (!draft.failedOnce) {
      draft.failedOnce = true;
      save();
      event('upload-failed');
      return Response.json({ message: 'upload temporarily unavailable' }, { status: 503 });
    }
    const name = url.searchParams.get('name');
    const bytes = Buffer.from(await new Response(request.body).arrayBuffer());
    assert.equal(bytes.length, Number(request.headers['Content-Length']));
    const asset = { name, state: 'uploaded', size: bytes.length, digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex') };
    draft.assets.push(asset);
    save();
    event('uploaded ' + name);
    return Response.json(asset);
  }
  if (url.href === api + '/releases/1') {
    if (method === 'GET') return Response.json(draft);
    if (method === 'PATCH') {
      assert.equal(draft.assets.length, 5);
      assert.equal(JSON.parse(request.body).draft, false);
      draft.draft = false;
      save();
      event('published');
      return Response.json(draft);
    }
  }
  throw new Error('Unexpected mock URL: ' + method + ' ' + url.href);
};
`;

test('默认入口先推送源码，三包同步后发布，构建和上传失败均继续同一版', { skip: process.platform !== 'win32' }, (t) => {
  const parent = realpathSync(tmpdir());
  const temp = mkdtempSync(join(parent, 'nebula-release-pipeline-'));
  t.after(() => {
    const target = realpathSync(temp);
    assert.equal(target, temp);
    assert.equal(dirname(target), parent);
    rmSync(target, { recursive: true, force: true });
  });
  const repo = fileURLToPath(new URL('../', import.meta.url));
  const checkout = join(temp, 'local');
  const bare = join(temp, 'remote.git');
  mkdirSync(checkout);
  const git = (...args) => execFileSync('git', args, { cwd: checkout, encoding: 'utf8', windowsHide: true }).trim();
  for (const name of [
    'update-release.cmd', 'scripts/update-release.mjs', 'scripts/release-assets.mjs',
    'scripts/pack-windows.mjs', 'scripts/release-version.mjs',
  ]) {
    const path = join(checkout, name);
    mkdirSync(dirname(path), { recursive: true });
    copyFileSync(join(repo, name), path);
  }
  const pkg = { name: 'nebula-release-fixture', productName: 'Nebula', version: '1.1.0', scripts: { update: 'node scripts/update-release.mjs' } };
  const write = (name, data) => writeFileSync(join(checkout, name), data);
  write('package.json', JSON.stringify(pkg));
  write('package-lock.json', JSON.stringify({ name: pkg.name, version: pkg.version, lockfileVersion: 3, packages: { '': { name: pkg.name, version: pkg.version } } }));
  write('.gitignore', 'release/\n');
  write('latest.txt', 'old content');
  git('init', '--quiet', '--initial-branch=master');
  git('config', 'user.name', 'Nebula test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.hooksPath', join(temp, 'no-hooks'));
  git('init', '--quiet', '--bare', '--initial-branch=master', bare);
  git('remote', 'add', 'origin', bare);
  git('add', '--all');
  git('commit', '--quiet', '-m', 'fixture');
  git('tag', 'v1.1');
  git('push', '--quiet', 'origin', 'master', 'v1.1');
  write('latest.txt', 'new content');
  const preload = join(temp, 'mock-services.mjs');
  writeFileSync(preload, mockReleaseServices);

  const run = () => spawnSync('cmd.exe', ['/d', '/c', 'update-release.cmd'], {
    cwd: checkout, input: '\r\n', encoding: 'utf8', windowsHide: true, timeout: 55_000,
    env: { ...process.env, GH_TOKEN: 'test-token', NODE_OPTIONS: '--import=' + pathToFileURL(preload).href, NEBULA_TEST_REMOTE: bare },
  });
  const readEvents = () => readFileSync(join(checkout, 'release', '.events'), 'utf8').trim().split('\n');

  const buildFailed = run();
  assert.equal(buildFailed.status, 1, buildFailed.stdout + buildFailed.stderr);
  assert.match(buildFailed.stderr, /缺少 Windows 软件包.*Nebula-1\.2\.0-portable\.exe/);
  assert.deepEqual(readEvents(), ['typecheck', 'android', 'compile', 'windows', 'test']);
  assert.equal(existsSync(join(checkout, 'release', 'v1.2')), false);
  const releaseCommit = git('rev-parse', 'HEAD');
  assert.equal(git('--git-dir', bare, 'rev-parse', 'refs/heads/master'), releaseCommit);
  assert.equal(git('tag', '--list', 'v1.2'), '');

  const uploadFailed = run();
  assert.equal(uploadFailed.status, 1, uploadFailed.stdout + uploadFailed.stderr);
  assert.match(uploadFailed.stderr, /upload temporarily unavailable/);
  assert.deepEqual(readEvents(), ['typecheck', 'android', 'compile', 'windows', 'test',
    'typecheck', 'android', 'compile', 'windows', 'test', 'draft', 'upload-failed']);
  assert.equal(git('rev-parse', 'HEAD'), releaseCommit);

  const success = run();
  assert.equal(success.status, 0, success.stdout + success.stderr);
  assert.equal(git('rev-parse', 'HEAD'), releaseCommit);
  const final = readEvents();
  assert.equal(final.filter((event) => event === 'windows').length, 2);
  assert.equal(final.at(-1), 'published');
  assert.ok(final.includes('uploaded Nebula-1.2.0-x64.exe'));
  assert.ok(final.includes('uploaded Nebula-1.2.0-portable.exe'));
  assert.ok(final.includes('uploaded Nebula-Android.apk'));
});


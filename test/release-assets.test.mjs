import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { collectReleaseAssets, GitHubReleases } from '../scripts/release-assets.mjs';
import { maintainLocalRelease } from '../scripts/pack-windows.mjs';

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

test('完整打包后更新固定的桌面目录，并只保留最新的版本目录', (t) => {
  const { root, file } = fixture(t);
  const android = file('android/Nebula-Android.apk');
  const desktop = 'desktop/Nebula.exe';
  for (const path of [
    desktop,
    'v0.1.9/Nebula-0.1.9-x64.exe',
    '.desktop-previous-123/Nebula.exe',
    'v0.1.10/win-unpacked/Nebula.exe',
    'v0.1.10/win-unpacked/resources/app.asar',
    'v0.1.10/Nebula-0.1.10-x64.exe',
  ]) file(path);

  assert.throws(() => maintainLocalRelease(root, '0.1.10', 'Nebula'), /缺少打包产物/);
  assert.equal(readFileSync(join(root, desktop), 'utf8'), desktop);
  assert.ok(readdirSync(root).includes('v0.1.9'));

  file('v0.1.10/Nebula-0.1.10-portable.exe');
  maintainLocalRelease(root, '0.1.10', 'Nebula');
  assert.deepEqual(readdirSync(root).sort(), ['android', 'desktop', 'v0.1.10']);
  assert.equal(readFileSync(join(root, desktop), 'utf8'), 'v0.1.10/win-unpacked/Nebula.exe');
  assert.equal(readFileSync(android, 'utf8'), 'android/Nebula-Android.apk');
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

import { createHash } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { packageVersion } from './release-version.mjs';

const platforms = {
  android: /\.(apk|aab|apks)$/i,
  windows: /\.(exe|msi|msix|msixbundle|zip)$/i,
  macos: /\.(dmg|pkg|zip)$/i,
  linux: /\.(appimage|deb|rpm|snap|flatpak|tar\.(gz|xz)|zip)$/i,
  ios: /\.ipa$/i,
};
const platformFiles = /\.(apk|aab|apks|dmg|pkg|appimage|deb|rpm|snap|flatpak|tar\.(gz|xz)|ipa|exe|msi|msix|msixbundle|zip)$/i;

export function windowsExecutables(releaseVersion, product) {
  const version = packageVersion(releaseVersion);
  return [`${product}-${version}-x64.exe`, `${product}-${version}-portable.exe`];
}

export function collectReleaseAssets(releaseDir, tag, product, { requireWindows = false, requireAndroid = false, extrasOnly = false } = {}) {
  if (typeof tag !== 'string' || !tag.startsWith('v') || !packageVersion(tag)) {
    throw new Error('请输入 v1.0 或 v0.1.13 格式的版本标签');
  }
  const assets = new Map();
  const output = join(releaseDir, tag);
  const windows = windowsExecutables(tag.slice(1), product);

  function addAsset(path, name) {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size === 0) throw new Error(`软件包不可用：${path}`);
    if (stat.size >= 2 ** 31) throw new Error(`软件包超过 GitHub 单文件上传限制：${path}`);
    const key = name.toLowerCase();
    if (assets.has(key)) throw new Error(`发布附件重名：${assets.get(key).path} 与 ${path}`);
    assets.set(key, { path, name, size: stat.size });
  }

  function addDirectory(path, pattern, ignored = []) {
    if (!existsSync(path)) return;
    if (!lstatSync(path).isDirectory()) throw new Error(`软件包目录不可用：${path}`);
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (!entry.name.startsWith('.') && pattern.test(entry.name) && !ignored.includes(entry.name)) addAsset(join(path, entry.name), entry.name);
    }
  }

  if (existsSync(output) && !lstatSync(output).isDirectory()) throw new Error(`软件包目录不可用：${output}`);
  if (!extrasOnly) {
    for (const name of [...windows, `${windows[0]}.blockmap`, 'latest.yml']) {
      const path = join(output, name);
      if (existsSync(path)) addAsset(path, name);
      else if (requireWindows && windows.includes(name)) throw new Error(`缺少 Windows 软件包：${path}`);
    }
  }

  addDirectory(output, platformFiles, windows);
  const apk = 'Nebula-Android.apk';
  const snapshot = join(output, 'android', apk);
  const hasSnapshot = existsSync(snapshot);
  if (requireAndroid && !hasSnapshot) throw new Error(`缺少本次发布的 Android 软件包：${snapshot}`);
  for (const [platform, pattern] of Object.entries(platforms)) {
    addDirectory(join(output, platform), pattern);
    addDirectory(join(releaseDir, platform), pattern, platform === 'android' && hasSnapshot ? [apk] : []);
  }
  return [...assets.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export class GitHubReleases {
  constructor(repo, token, request = fetch) {
    this.api = `https://api.github.com/repos/${repo}`;
    this.token = token;
    this.request = request;
  }

  async call(url, options = {}, allow404 = false) {
    const response = await this.request(url, {
      ...options,
      redirect: 'error',
      signal: AbortSignal.timeout(options.duplex ? 30 * 60_000 : 30_000),
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${this.token}`,
        'User-Agent': 'Nebula-release',
        'X-GitHub-Api-Version': '2022-11-28',
        ...options.headers,
      },
    });
    if (allow404 && response.status === 404) return null;
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(`GitHub ${options.method ?? 'GET'} 请求失败（HTTP ${response.status}）${body.message ? `：${body.message}` : ''}`);
    }
    return response.status === 204 ? null : response.json();
  }

  async resolveRepository() {
    // GET can follow GitHub's repository rename before requests that mutate release data.
    const response = await this.request(this.api, {
      signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${this.token}`, 'User-Agent': 'Nebula-release' },
    });
    if (!response.ok) throw new Error(`无法访问 GitHub 仓库（HTTP ${response.status}）`);
    const repo = await response.json();
    if (repo.permissions?.push !== true || !/^[\w.-]+\/[\w.-]+$/.test(repo.full_name)) {
      throw new Error('GitHub 凭据需要目标仓库的写入权限');
    }
    this.api = `https://api.github.com/repos/${repo.full_name}`;
    return repo.full_name;
  }

  async find(tag, includeDrafts) {
    const release = await this.call(`${this.api}/releases/tags/${tag}`, {}, true);
    if (release || !includeDrafts) return release;
    for (let page = 1; ; page++) {
      const releases = await this.call(`${this.api}/releases?per_page=100&page=${page}`);
      const draft = releases.find((entry) => entry.tag_name === tag);
      if (draft || releases.length < 100) return draft ?? null;
    }
  }

  async write(path, method, body) {
    return this.call(`${this.api}${path}`, {
      method,
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
    });
  }

  async publish(tag, files, { assetsOnly = false } = {}) {
    let release = await this.find(tag, !assetsOnly);
    if (assetsOnly && (!release || release.draft)) throw new Error(`GitHub 上没有已发布的 ${tag}`);
    if (!release) {
      release = await this.write('/releases', 'POST', { tag_name: tag, draft: true, generate_release_notes: true });
    }
    const upload = new URL(release.upload_url.replace(/\{.*\}$/, ''));
    if (upload.origin !== 'https://uploads.github.com') throw new Error('GitHub 返回了无法识别的附件上传地址');
    const expected = [];
    for (const asset of files) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(asset.path)) hash.update(chunk);
      const digest = `sha256:${hash.digest('hex')}`;
      const old = release.assets.find((item) => item.name === asset.name);
      const matches = (item) => item?.name === asset.name && item.state === 'uploaded'
        && item.size === asset.size && item.digest === digest;
      if (old) {
        if (!matches(old)) throw new Error(`${tag} 已有同名附件 ${asset.name}，请给新版软件包使用不同文件名`);
        console.log(`[update] 已上传 ${asset.name}，校验一致。`);
      } else {
        upload.searchParams.set('name', asset.name);
        console.log(`[update] 上传 ${asset.name}`);
        const uploaded = await this.call(upload, {
          method: 'POST',
          body: createReadStream(asset.path),
          duplex: 'half',
          headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(asset.size) },
        });
        if (!matches(uploaded)) throw new Error(`附件上传校验失败：${asset.name}`);
      }
      expected.push({ name: asset.name, matches });
    }
    release = await this.call(`${this.api}/releases/${release.id}`);
    for (const { name, matches } of expected) {
      if (!release.assets.some(matches)) throw new Error(`GitHub Release 缺少已验证的附件：${name}`);
    }
    if (release.draft) {
      release = await this.write(`/releases/${release.id}`, 'PATCH', { draft: false, make_latest: 'true' });
      if (release.draft) throw new Error(`GitHub 尚未公开 ${tag}`);
    }
    return release;
  }
}

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { collectReleaseAssets, GitHubReleases } from './release-assets.mjs';
import { buildWindows, compareVersions, localReleaseTags, maintainLocalRelease, versionParts, withReleaseLock } from './pack-windows.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const releaseDir = join(root, 'release');
const pendingFile = join(releaseDir, '.pending-release.json');
const gitHubUrl = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i;

function run(command, args, capture = false) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    stdio: capture ? ['inherit', 'pipe', 'inherit'] : 'inherit',
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const label = command === process.execPath ? ['npm', ...args.slice(1, 3)].join(' ') : `${command} ${args[0]}`;
    throw new Error(`${label} 失败`);
  }
  return result.stdout?.trim() ?? '';
}

const git = (...args) => run('git', args, true);
const npm = (...args) => run(process.execPath, [process.env.npm_execpath, ...args]);

function latestVersion(current, tags) {
  let latest = versionParts(current);
  for (const tag of tags) {
    const candidate = versionParts(tag);
    if (candidate && compareVersions(candidate, latest) > 0) latest = candidate;
  }
  return latest;
}

function nextPatch(current, tags) {
  const [major, minor, patch] = latestVersion(current, tags);
  return `${major}.${minor}.${patch + 1n}`;
}

function removeVersionOutput(output) {
  if (dirname(output) !== realpathSync(releaseDir) || !lstatSync(output).isDirectory() || realpathSync(output) !== output) {
    throw new Error(`无法安全清理 ${output}`);
  }
  rmSync(output, { recursive: true, force: true });
}

function packageLocal(version, productName) {
  const tag = `v${version}`;
  const output = join(realpathSync(releaseDir), tag);
  if (lstatSync(output, { throwIfNoEntry: false })) throw new Error(`版本目录已存在：${output}`);
  npm('run', 'typecheck');
  try {
    run('powershell.exe', ['-NoProfile', '-File', join(root, 'scripts', 'build-android.ps1'),
      '-OutputDirectory', join(output, 'android')]);
    buildWindows(['--publish=never', `--config.extraMetadata.version=${version}`,
      `--config.directories.output=${output}`]);
    npm('test');
    collectReleaseAssets(releaseDir, tag, productName, { requireWindows: true, requireAndroid: true });
    maintainLocalRelease(releaseDir, version, productName, { includeAndroid: true });
  } catch (error) {
    if (existsSync(output)) removeVersionOutput(output);
    throw error;
  }
  return collectReleaseAssets(releaseDir, tag, productName, { requireWindows: true, requireAndroid: true });
}

function pushGit(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd: root, stdio: ['inherit', 'inherit', 'pipe'], windowsHide: true });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      process.stderr.write(chunk);
      stderr = (stderr + chunk).slice(-16_384);
    });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stderr }));
  });
}

function workflowPermissionDenied(stderr) {
  return /create or update workflow/i.test(stderr)
    && /without\s+(?:the\s+)?[`'"]?workflows?[`'"]?\s+(?:scope|permission)/i.test(stderr);
}

async function pushRelease(branch, tag, reauthorize) {
  const args = ['push', '--atomic', 'origin', `HEAD:refs/heads/${branch}`, `refs/tags/${tag}`];
  try {
    let result = await pushGit(args);
    if (reauthorize && result.code !== null && result.code !== 0 && workflowPermissionDenied(result.stderr)) {
      console.log('[update] GitHub 凭据缺少工作流写权限。请在浏览器中确认 GitHub 授权，完成后会重试当前版本。');
      run('git', ['credential-manager', 'github', 'login', '--browser', '--force']);
      result = await pushGit(args);
    }
    if (result.code !== 0) {
      if (workflowPermissionDenied(result.stderr)) {
        console.error('[update] 请使用有仓库写入和工作流写入权限的 GitHub 凭据，再运行 update-release.cmd。');
      }
      throw new Error('git push 失败');
    }
  } catch (error) {
    console.error(`[update] ${tag} 已保存在本地。排除推送问题后可重新运行，本次版本会继续推送。`);
    throw error;
  }
  console.log(`[update] ${tag} 已推送，开始上传本地程序包。`);
}

function githubToken(pushUrl) {
  if (process.env.GH_TOKEN || process.env.GITHUB_TOKEN) return process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (!pushUrl.startsWith('https://')) return;
  const result = spawnSync('git', ['credential', 'fill'], {
    cwd: root,
    input: `url=${pushUrl}\n\n`,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' },
    windowsHide: true,
  });
  return /^password=(.+)$/m.exec(result.stdout ?? '')?.[1].trim();
}

function printAssets(assets) {
  for (const { path, size } of assets) console.log(`[update] ${path}（${size} 字节）`);
}

async function update(pkg, options) {
  const tag = options.tag ?? `v${pkg.version}`;
  if (options['package-only']) {
    const tags = git('tag', '--list').split('\n');
    const version = nextPatch(pkg.version, [...tags, ...localReleaseTags(releaseDir)]);
    const files = packageLocal(version, pkg.productName);
    printAssets(files);
    return;
  }
  if (options['list-assets']) {
    const previewTag = options.tag ?? 'v' + latestVersion(pkg.version, localReleaseTags(releaseDir)).join('.');
    const assets = collectReleaseAssets(releaseDir, previewTag, pkg.productName);
    if (!assets.length) console.log(`[update] 本地没有找到 ${previewTag} 的发布附件。`);
    return printAssets(assets);
  }

  const pushUrl = git('remote', 'get-url', '--push', 'origin');
  const originRepo = gitHubUrl.exec(pushUrl)?.[1];
  if (!originRepo) throw new Error('origin 必须指向 github.com 仓库');
  const token = githubToken(pushUrl);
  if (!token) throw new Error('请使用有仓库写入权限的 GitHub 登录凭据，或配置 GH_TOKEN');
  const github = new GitHubReleases(originRepo, token);
  const repo = await github.resolveRepository();

  if (options['assets-only']) {
    const assets = collectReleaseAssets(releaseDir, tag, pkg.productName, { extrasOnly: true });
    if (!assets.length) throw new Error('没有可补传的平台软件包');
    printAssets(assets);
    const published = await github.publish(tag, assets, { assetsOnly: true });
    console.log(`[update] ${tag} 附件已验证。\n${published.html_url}`);
    return;
  }

  const branch = git('symbolic-ref', '--short', 'HEAD');
  const branchRef = `refs/heads/${branch}`;
  const remoteRefs = new Map(git('ls-remote', '--refs', 'origin', branchRef, 'refs/tags/*')
    .split('\n').filter(Boolean).map((line) => {
      const [hash, ref] = line.split('\t');
      return [ref, hash];
    }));
  const remoteTip = remoteRefs.get(branchRef);
  if (remoteTip) {
    const ancestor = spawnSync('git', ['merge-base', '--is-ancestor', remoteTip, 'HEAD'], { cwd: root, windowsHide: true });
    if (ancestor.status !== 0) throw new Error(`远端 ${branch} 包含本地尚未合入的提交，请先同步分支`);
  }

  const localTags = git('tag', '--list').split('\n').filter(Boolean);
  const pending = existsSync(pendingFile) ? JSON.parse(readFileSync(pendingFile, 'utf8')) : null;
  const localRef = `refs/tags/${tag}`;
  const publish = async (releaseTag, files) => {
    printAssets(files);
    if (!existsSync(pendingFile)) writeFileSync(pendingFile, JSON.stringify({ tag: releaseTag, repo, branch }), { flag: 'wx' });
    try {
      const ref = `refs/tags/${releaseTag}`;
      if (!remoteRefs.has(ref)) {
        if (git('rev-parse', `${ref}^{commit}`) !== git('rev-parse', 'HEAD')) {
          throw new Error(`请切换到 ${releaseTag} 所在的发布提交后重试`);
        }
        await pushRelease(branch, releaseTag, options['reauth-on-workflow-error'] && /^https:\/\//i.test(pushUrl));
      } else if (remoteRefs.get(ref) !== git('rev-parse', ref)) {
        throw new Error(`远端 ${releaseTag} 与本地标签不同`);
      }
      const released = await github.publish(releaseTag, files);
      unlinkSync(pendingFile);
      console.log(`[update] ${releaseTag} 已发布，${files.length} 个附件已验证。\n${released.html_url}`);
    } catch (error) {
      console.error(`[update] ${releaseTag} 已保留，修复问题后重跑可继续发布此版本。`);
      throw error;
    }
  };

  if (pending || (localTags.includes(tag) && !remoteRefs.has(localRef)
      && git('rev-parse', `${localRef}^{commit}`) === git('rev-parse', 'HEAD'))) {
    if (pending && (pending.tag !== tag || pending.repo !== repo || pending.branch !== branch)) throw new Error('待发布版本与当前版本、分支或仓库不一致');
    if (!localTags.includes(tag)) throw new Error(`待发布的本地标签 ${tag} 不存在`);
    console.log(`[update] 继续发布已提交的 ${tag}。`);
    return publish(tag, collectReleaseAssets(releaseDir, tag, pkg.productName, { requireWindows: true, requireAndroid: true }));
  }

  git('var', 'GIT_AUTHOR_IDENT');
  git('var', 'GIT_COMMITTER_IDENT');
  const remoteTags = [...remoteRefs.keys()].filter((ref) => ref.startsWith('refs/tags/'))
    .map((ref) => ref.slice('refs/tags/'.length));
  const version = nextPatch(pkg.version, [...localTags, ...remoteTags, ...localReleaseTags(releaseDir)]);
  const nextTag = `v${version}`;
  console.log(`[update] 准备发布 ${nextTag} 到 ${repo} 的 ${branch} 分支`);
  collectReleaseAssets(releaseDir, nextTag, pkg.productName);
  run('git', ['status', '--short']);
  const assets = packageLocal(version, pkg.productName);
  npm('version', version, '--no-git-tag-version', '--ignore-scripts');
  run('git', ['add', '--all']);
  run('git', ['commit', '-m', `release: ${nextTag}`]);
  run('git', ['tag', nextTag]);
  await publish(nextTag, assets);
}

try {
  const { values } = parseArgs({ options: {
    'package-only': { type: 'boolean' },
    'list-assets': { type: 'boolean' },
    'assets-only': { type: 'boolean' },
    tag: { type: 'string' },
    'reauth-on-workflow-error': { type: 'boolean' },
    help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('npm run update                                   构建 Android 和 Windows、同步 desktop 并发布');
    console.log('npm run update -- --list-assets [--tag v0.1.4]    预览本地发布附件');
    console.log('npm run update -- --assets-only [--tag v0.1.4]    为已发布版本补传平台软件包');
    console.log('npm run update -- --package-only                  本地构建下一版 Android 和 Windows、同步 desktop');
    console.log('npm run update -- --reauth-on-workflow-error   工作流写入被拒绝时重新授权并重试');
  } else {
    const modes = ['package-only', 'list-assets', 'assets-only'].filter((key) => values[key]);
    if (modes.length > 1 || (values.tag && !values['list-assets'] && !values['assets-only'])) {
      throw new Error('请选择一种模式。--tag 适用于附件预览和补传');
    }
    if (process.platform !== 'win32') throw new Error('请在 Windows 上运行此脚本');
    if (!process.env.npm_execpath) throw new Error('请通过 npm run update 运行');
    await withReleaseLock(async () => {
      const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
      if (!versionParts(pkg.version)) throw new Error('package.json 版本应为 major.minor.patch');
      await update(pkg, values);
    });
  }
} catch (error) {
  console.error(`[update] ${error.message}`);
  process.exitCode = 1;
}

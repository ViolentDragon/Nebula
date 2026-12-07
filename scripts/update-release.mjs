import { spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { collectReleaseAssets, GitHubReleases, windowsExecutables } from './release-assets.mjs';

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

function versionParts(value) {
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value);
  return match?.slice(1).map(BigInt);
}

function nextPatch(current, tags) {
  let latest = versionParts(current);
  for (const tag of tags) {
    const candidate = versionParts(tag);
    if (!candidate) continue;
    const difference = candidate.findIndex((part, index) => part !== latest[index]);
    if (difference >= 0 && candidate[difference] > latest[difference]) latest = candidate;
  }
  const [major, minor, patch] = latest;
  return `${major}.${minor}.${patch + 1n}`;
}

function removeVersionOutput(output) {
  if (lstatSync(output).isSymbolicLink() || realpathSync(output) !== output) {
    throw new Error(`无法安全清理 ${output}`);
  }
  rmSync(output, { recursive: true, force: true });
}

function packageWindows(version, productName) {
  const output = join(realpathSync(releaseDir), `v${version}`);
  const hadOutput = existsSync(output);
  if (hadOutput && realpathSync(output) !== output) throw new Error(`无法安全写入 ${output}`);
  npm('run', 'typecheck');
  try {
    npm('run', 'pack', '--', '--publish=never', `--config.extraMetadata.version=${version}`,
      `--config.directories.output=${output}`);
    npm('test');
    for (const name of windowsExecutables(version, productName)) {
      if (!existsSync(join(output, name))) throw new Error(`缺少打包产物 ${name}`);
    }
  } catch (error) {
    if (!hadOutput && existsSync(output)) removeVersionOutput(output);
    throw error;
  }
  console.log(`[update] Windows 安装包和便携版已生成：${output}`);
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
  if (options['package-only']) return packageWindows(pkg.version, pkg.productName);
  if (options['list-assets']) {
    const assets = collectReleaseAssets(releaseDir, tag, pkg.productName);
    if (!assets.length) console.log(`[update] 本地没有找到 ${tag} 的发布附件。`);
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
    return publish(tag, collectReleaseAssets(releaseDir, tag, pkg.productName, { requireWindows: true }));
  }

  git('var', 'GIT_AUTHOR_IDENT');
  git('var', 'GIT_COMMITTER_IDENT');
  const remoteTags = [...remoteRefs.keys()].filter((ref) => ref.startsWith('refs/tags/'))
    .map((ref) => ref.slice('refs/tags/'.length));
  const version = nextPatch(pkg.version, [...localTags, ...remoteTags]);
  const nextTag = `v${version}`;
  console.log(`[update] 准备发布 ${nextTag} 到 ${repo} 的 ${branch} 分支`);
  collectReleaseAssets(releaseDir, nextTag, pkg.productName);
  run('git', ['status', '--short']);
  packageWindows(version, pkg.productName);
  const assets = collectReleaseAssets(releaseDir, nextTag, pkg.productName, { requireWindows: true });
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
    console.log('npm run update                                   打包 Windows，发布所有本地平台软件包');
    console.log('npm run update -- --list-assets [--tag v0.1.4]    预览本地发布附件');
    console.log('npm run update -- --assets-only [--tag v0.1.4]    为已发布版本补传平台软件包');
    console.log('npm run update -- --package-only   为当前版本生成 Windows 安装包和便携版');
    console.log('npm run update -- --reauth-on-workflow-error   工作流写入被拒绝时重新授权并重试');
  } else {
    const modes = ['package-only', 'list-assets', 'assets-only'].filter((key) => values[key]);
    if (modes.length > 1 || (values.tag && !values['list-assets'] && !values['assets-only'])) {
      throw new Error('请选择一种模式。--tag 适用于附件预览和补传');
    }
    if (process.platform !== 'win32') throw new Error('请在 Windows 上运行此脚本');
    if (!process.env.npm_execpath) throw new Error('请通过 npm run update 运行');
    mkdirSync(releaseDir, { recursive: true });
    if (realpathSync(releaseDir) !== join(realpathSync(root), 'release')) throw new Error('release 必须位于项目目录内');
    const lock = join(releaseDir, '.update.lock');
    try {
      writeFileSync(lock, `${process.pid}\n`, { flag: 'wx' });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      throw new Error(`更新已在运行。若上次异常中断，确认进程结束后可移除 ${lock}`);
    }
    try {
      const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
      if (!versionParts(pkg.version)) throw new Error('package.json 版本应为 major.minor.patch');
      await update(pkg, values);
    } finally {
      unlinkSync(lock);
    }
  }
} catch (error) {
  console.error(`[update] ${error.message}`);
  process.exitCode = 1;
}

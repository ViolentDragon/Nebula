import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { collectReleaseAssets, GitHubReleases } from './release-assets.mjs';
import { buildWindows, localReleaseTags, maintainLocalRelease, withReleaseLock } from './pack-windows.mjs';
import { compareVersions, latestReleaseTag, nextReleaseTag, packageVersion, tagForPackageVersion, versionParts } from './release-version.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const releaseDir = join(root, 'release');
const legacyPendingFile = join(releaseDir, '.pending-release.json');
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

function hasChanges() {
  return Boolean(git('status', '--porcelain=v1', '--untracked-files=normal'));
}

function commitLatest() {
  if (!hasChanges()) {
    console.log('[update] 当前工作区已提交。');
    return;
  }
  run('git', ['add', '--all']);
  run('git', ['commit', '-m', 'chore: sync latest Nebula changes']);
  console.log('[update] 已提交 ' + git('log', '-1', '--oneline'));
}

function pendingRelease(tag) {
  const file = join(releaseDir, `.pending-release-${tag}.json`);
  if (existsSync(file)) return { file, record: JSON.parse(readFileSync(file, 'utf8')) };
  if (existsSync(legacyPendingFile)) {
    const record = JSON.parse(readFileSync(legacyPendingFile, 'utf8'));
    if (record?.tag === tag) return { file: legacyPendingFile, record };
  }
  return { file, record: null };
}

function removeBuildStage(stage) {
  if (dirname(stage) !== realpathSync(releaseDir) || !lstatSync(stage).isDirectory() || realpathSync(stage) !== stage) {
    throw new Error(`无法安全清理打包临时目录：${stage}`);
  }
  rmSync(stage, { recursive: true, force: true, maxRetries: 2 });
}

function syncLocalRelease(tag, productName) {
  maintainLocalRelease(releaseDir, tag.slice(1), productName, { includeAndroid: true });
  return collectReleaseAssets(releaseDir, tag, productName, { requireWindows: true, requireAndroid: true });
}

async function packageLocal(tag, productName, verifySource) {
  const version = packageVersion(tag);
  const release = realpathSync(releaseDir);
  const output = join(release, tag);
  if (lstatSync(output, { throwIfNoEntry: false })) throw new Error(`版本目录已存在：${output}`);
  npm('run', 'typecheck');
  const stage = mkdtempSync(join(release, '.pack-'));
  const stagedOutput = join(stage, tag);
  try {
    run('powershell.exe', ['-NoProfile', '-File', join(root, 'scripts', 'build-android.ps1'),
      '-OutputDirectory', join(stagedOutput, 'android')]);
    buildWindows(['--publish=never', `--config.extraMetadata.version=${version}`,
      `--config.directories.output=${stagedOutput}`]);
    npm('test');
    await archivedRelease(productName, tag, [tag], stage);
    verifySource?.();
    renameSync(stagedOutput, output);
  } finally {
    removeBuildStage(stage);
  }
  return syncLocalRelease(tag, productName);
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

async function pushRefs(refs, reauthorize) {
  const args = ['push', '--atomic', 'origin', ...refs];
  let result = await pushGit(args);
  if (reauthorize && result.code !== null && result.code !== 0 && workflowPermissionDenied(result.stderr)) {
    console.log('[update] GitHub 凭据缺少工作流写权限。请在浏览器中确认 GitHub 授权，完成后会重试推送。');
    run('git', ['credential-manager', 'github', 'login', '--browser', '--force']);
    result = await pushGit(args);
  }
  if (result.code !== 0) {
    if (workflowPermissionDenied(result.stderr)) {
      console.error('[update] 请使用有仓库写入和工作流写入权限的 GitHub 凭据，再运行 update-release.cmd。');
    }
    throw new Error('git push 失败');
  }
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

async function archivedRelease(productName, requestedTag, archiveTags, directory = releaseDir) {
  const tag = requestedTag ?? latestReleaseTag('0.0.0', archiveTags);
  if (!archiveTags.includes(tag)) throw new Error(requestedTag ? '找不到本地归档 ' + tag : 'release 目录内没有已打好的版本');
  const files = collectReleaseAssets(directory, tag, productName, { requireWindows: true, requireAndroid: true });
  const version = packageVersion(tag);
  const installer = files.find(({ name }) => name === `${productName}-${version}-x64.exe`);
  const manifest = files.find(({ name }) => name === 'latest.yml');
  const metadata = manifest ? readFileSync(manifest.path, 'utf8') : '';
  const manifestVersion = /^version:[ \t]+(\S+)/m.exec(metadata)?.[1];
  const manifestDigest = /^sha512:[ \t]+(\S+)/m.exec(metadata)?.[1];
  if (!installer || manifestVersion !== version || !manifestDigest) {
    throw new Error(`${tag} 的 Windows 更新清单与归档版本不一致`);
  }
  const hash = createHash('sha512');
  for await (const chunk of createReadStream(installer.path)) hash.update(chunk);
  if (hash.digest('base64') !== manifestDigest) throw new Error(`${tag} 的 Windows 安装包校验失败`);
  return { tag, files, version };
}

async function update(pkg, options) {
  const archiveTags = localReleaseTags(releaseDir);
  const reservedTags = readdirSync(releaseDir)
    .map((name) => /^\.pending-release-(v[\d.]+)\.json$/.exec(name)?.[1])
    .filter((tag) => tag && versionParts(tag));
  const archived = options.upload ? await archivedRelease(pkg.productName, options.tag, archiveTags) : null;
  if (options['package-only']) {
    const tags = git('tag', '--list').split('\n');
    const tag = nextReleaseTag(pkg.version, [...tags, ...archiveTags, ...reservedTags]);
    console.log(`[update] 准备构建 ${tag}`);
    const files = await packageLocal(tag, pkg.productName);
    printAssets(files);
    return;
  }
  if (options['list-assets']) {
    const previewTag = options.tag ?? latestReleaseTag(pkg.version, archiveTags);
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
    const currentArchives = archiveTags.filter((tag) => packageVersion(tag) === pkg.version);
    const tag = options.tag ?? latestReleaseTag(pkg.version, currentArchives);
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
  const reauthorize = options['reauth-on-workflow-error'] && /^https:\/\//i.test(pushUrl);
  const isAncestor = (older, newer) => spawnSync('git', ['merge-base', '--is-ancestor', older, newer],
    { cwd: root, windowsHide: true }).status === 0;

  const localTags = git('tag', '--list').split('\n').filter(Boolean);
  const currentTag = tagForPackageVersion(pkg.version);
  const legacyTag = `v${pkg.version}`;
  const tag = options.tag ?? (!localTags.includes(currentTag) && localTags.includes(legacyTag) ? legacyTag : currentTag);
  const localRef = `refs/tags/${tag}`;

  function releaseRecord(releaseTag) {
    const pending = pendingRelease(releaseTag);
    if (pending.record && (pending.record.tag !== releaseTag || pending.record.repo !== repo || pending.record.branch !== branch)) {
      throw new Error('待发布版本与当前分支或仓库不一致');
    }
    return pending;
  }

  const publish = async (releaseTag, files) => {
    const pending = releaseRecord(releaseTag);
    const ref = `refs/tags/${releaseTag}`;
    const commit = git('rev-parse', `${ref}^{commit}`);
    if (pending.record?.commit && pending.record.commit !== commit) {
      throw new Error(`标签 ${releaseTag} 与已构建的源码提交不同`);
    }
    printAssets(files);
    if (!pending.record) writeFileSync(pending.file, JSON.stringify({ tag: releaseTag, repo, branch }), { flag: 'wx' });
    try {
      if (!remoteRefs.has(ref)) {
        const pushedCommit = remoteRefs.get(branchRef);
        const updateBranch = pushedCommit !== commit && commit === git('rev-parse', 'HEAD');
        if (updateBranch ? pushedCommit && !isAncestor(pushedCommit, commit) : !pushedCommit || !isAncestor(commit, pushedCommit)) {
          throw new Error(`请先同步分支 ${branch}，再重试发布 ${releaseTag}`);
        }
        const refs = [ref];
        if (updateBranch) refs.push(`${commit}:${branchRef}`);
        await pushRefs(refs, reauthorize);
        github.token = githubToken(pushUrl) ?? github.token;
      } else if (remoteRefs.get(ref) !== git('rev-parse', ref)) {
        throw new Error(`远端 ${releaseTag} 与本地标签不同`);
      }
      const released = await github.publish(releaseTag, files);
      unlinkSync(pending.file);
      console.log(`[update] ${releaseTag} 已发布，${files.length} 个附件已验证。\n${released.html_url}`);
    } catch (error) {
      console.error(`[update] ${releaseTag} 已保留。请用 update-release.cmd --resume --tag ${releaseTag} 继续。`);
      throw error;
    }
  };

  if (archived) {
    const { tag: archiveTag, files, version } = archived;
    const ref = `refs/tags/${archiveTag}`;
    if (remoteRefs.has(ref) && !localTags.includes(archiveTag)) {
      run('git', ['fetch', '--no-tags', 'origin', `${ref}:${ref}`]);
    } else if (!localTags.includes(archiveTag)) {
      if (hasChanges()) throw new Error('首次上传该版本前，请先提交与归档对应的源码改动');
      if (remoteTip && !isAncestor(remoteTip, 'HEAD')) {
        throw new Error(`远端 ${branch} 包含本地尚未合入的提交，请先同步分支`);
      }
      if (compareVersions(versionParts(version), versionParts(pkg.version)) < 0) {
        throw new Error(`${archiveTag} 早于当前源码版本，上传前需要定位该归档对应的 Git 标签`);
      }
      if (version !== pkg.version) {
        npm('version', version, '--no-git-tag-version', '--ignore-scripts');
        run('git', ['add', '--', 'package.json', 'package-lock.json']);
        run('git', ['commit', '-m', `release: ${archiveTag}`]);
      }
      run('git', ['tag', archiveTag]);
    }
    console.log(`[update] 正在上传 release/${archiveTag} 的现成软件包`);
    return publish(archiveTag, files);
  }

  async function buildAndPublish(releaseTag, commit) {
    const verifySource = () => {
      if (git('rev-parse', 'HEAD') !== commit || git('symbolic-ref', '--short', 'HEAD') !== branch || hasChanges()) {
        throw new Error('发布源码准备后工作区又有改动，请重新运行以发布最新源码');
      }
    };
    try {
      verifySource();
      if (remoteTip !== commit) {
        if (remoteTip && !isAncestor(remoteTip, commit)) {
          throw new Error(`远端 ${branch} 包含本地尚未合入的提交，请先同步分支`);
        }
        await pushRefs([`${commit}:${branchRef}`], reauthorize);
        remoteRefs.set(branchRef, commit);
        github.token = githubToken(pushUrl) ?? github.token;
      }
      console.log(`[update] 最新源码已推送 ${commit.slice(0, 12)}，开始准备 ${releaseTag} 软件包。`);
      verifySource();

      let assets;
      if (existsSync(join(releaseDir, releaseTag))) {
        await archivedRelease(pkg.productName, releaseTag, [releaseTag]);
        verifySource();
        assets = syncLocalRelease(releaseTag, pkg.productName);
      } else {
        assets = await packageLocal(releaseTag, pkg.productName, verifySource);
      }
      verifySource();
      run('git', ['tag', releaseTag, commit]);
      await publish(releaseTag, assets);
    } catch (error) {
      console.error(`[update] 已保留 ${releaseTag} 的发布进度。可在排除问题后重新运行。`);
      throw error;
    }
  }

  const pending = pendingRelease(tag).record;
  const head = git('rev-parse', 'HEAD');
  const clean = !hasChanges();
  const newestArchive = archiveTags.every((archive) => compareVersions(versionParts(archive), versionParts(tag)) <= 0);
  if (localTags.includes(tag) && (options.resume || (clean && newestArchive && git('rev-parse', `${localRef}^{commit}`) === head
      && (pending || !remoteRefs.has(localRef))))) {
    console.log(`[update] 继续发布已构建的软件包 ${tag}。`);
    return publish(tag, collectReleaseAssets(releaseDir, tag, pkg.productName, { requireWindows: true, requireAndroid: true }));
  }
  if (pending?.commit === head && clean && newestArchive && packageVersion(tag) === pkg.version && !remoteRefs.has(localRef)) {
    releaseRecord(tag);
    return buildAndPublish(tag, head);
  }
  if (options.resume) throw new Error(`找不到当前提交可续传的发布版本 ${tag}`);

  if (remoteTip && !isAncestor(remoteTip, head)) {
    throw new Error(`远端 ${branch} 包含本地尚未合入的提交，请先同步分支`);
  }
  git('var', 'GIT_AUTHOR_IDENT');
  git('var', 'GIT_COMMITTER_IDENT');
  const remoteTags = [...remoteRefs.keys()].filter((ref) => ref.startsWith('refs/tags/'))
    .map((ref) => ref.slice('refs/tags/'.length));
  const nextTag = nextReleaseTag(pkg.version, [...localTags, ...remoteTags, ...archiveTags, ...reservedTags]);
  console.log(`[update] 准备发布 ${nextTag} 到 ${repo} 的 ${branch} 分支`);
  const nextPending = releaseRecord(nextTag);
  if (nextPending.record) throw new Error(`${nextTag} 已有待发布记录`);
  npm('version', packageVersion(nextTag), '--no-git-tag-version', '--ignore-scripts');
  run('git', ['add', '--all']);
  run('git', ['commit', '-m', `release: ${nextTag}`]);
  const commit = git('rev-parse', 'HEAD');
  writeFileSync(nextPending.file, JSON.stringify({ tag: nextTag, repo, branch, commit }), { flag: 'wx' });
  await buildAndPublish(nextTag, commit);
}

try {
  const { values } = parseArgs({ options: {
    'commit-only': { type: 'boolean' },
    'publish': { type: 'boolean' },
    'upload': { type: 'boolean' },
    'resume': { type: 'boolean' },
    'package-only': { type: 'boolean' },
    'list-assets': { type: 'boolean' },
    'assets-only': { type: 'boolean' },
    tag: { type: 'string' },
    'reauth-on-workflow-error': { type: 'boolean' },
    help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('update-release.cmd 或 --publish                 提交并推送最新源码，构建、同步并发布三个程序包');
    console.log('update-release.cmd --upload                      上传 release 目录最新的现成软件包');
    console.log('update-release.cmd --commit-only                 直接提交当前工作区');
    console.log('update-release.cmd --resume --tag v1.0           继续发布指定版本');
    console.log('npm run update -- --list-assets [--tag v1.0]      预览本地发布附件');
    console.log('npm run update -- --assets-only [--tag v1.0]      为已发布版本补传平台软件包');
    console.log('npm run update -- --package-only                  本地构建下一版 Android 和 Windows、同步 desktop');
    console.log('npm run update -- --reauth-on-workflow-error   工作流写入被拒绝时重新授权并重试');
  } else {
    const modes = ['commit-only', 'publish', 'upload', 'resume', 'package-only', 'list-assets', 'assets-only'].filter((key) => values[key]);
    const acceptsTag = values.upload || values.resume || values['list-assets'] || values['assets-only'];
    if (modes.length > 1 || (values.tag !== undefined && !acceptsTag)) {
      throw new Error('请选择一种模式。--tag 适用于上传、续传、附件预览和补传');
    }
    if (values.tag !== undefined && (!values.tag.startsWith('v') || !packageVersion(values.tag))) {
      throw new Error('请输入 v1.0 或 v0.1.13 格式的版本标签');
    }
    if (process.platform !== 'win32') throw new Error('请在 Windows 上运行此脚本');
    if (!process.env.npm_execpath) throw new Error('请通过 npm run update 运行');
    await withReleaseLock(async () => {
      if (values['commit-only']) return commitLatest();
      const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
      if (typeof pkg.version !== 'string' || packageVersion(pkg.version) !== pkg.version) throw new Error('package.json 版本应为 major.minor.patch');
      await update(pkg, values);
    });
  }
} catch (error) {
  console.error(`[update] ${error.message}`);
  process.exitCode = 1;
}

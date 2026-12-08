import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

test('仅提交模式收录当前工作区的修改、新增和删除，保留待发布记录', { skip: process.platform !== 'win32' }, (t) => {
  const parent = realpathSync(tmpdir());
  const temp = mkdtempSync(join(parent, 'nebula-commit-test-'));
  t.after(() => {
    const target = realpathSync(temp);
    assert.equal(target, temp);
    assert.equal(dirname(target), parent);
    rmSync(target, { recursive: true, force: true });
  });
  const repo = fileURLToPath(new URL('../', import.meta.url));
  for (const name of [
    'package.json', 'update-release.cmd', 'scripts/update-release.mjs', 'scripts/release-assets.mjs',
    'scripts/pack-windows.mjs', 'scripts/release-version.mjs',
  ]) {
    const dest = join(temp, name);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(repo, name), dest);
  }

  const git = (...args) => execFileSync('git', args, { cwd: temp, encoding: 'utf8', windowsHide: true }).trim();
  const write = (path, contents) => writeFileSync(join(temp, path), contents);
  git('init', '--quiet');
  git('config', 'user.name', 'Nebula test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.hooksPath', join(temp, 'no-hooks'));
  write('.gitignore', 'release/\n');
  write('keep.txt', '旧内容');
  write('delete.txt', '待删除');
  git('add', '--all');
  git('commit', '--quiet', '-m', 'fixture');
  git('config', 'status.showUntrackedFiles', 'no');

  mkdirSync(join(temp, 'release'));
  const pending = '{"tag":"v0.1.13","repo":"owner/Nebula","branch":"master"}';
  write('release/.pending-release.json', pending);
  write('keep.txt', '当前内容');
  git('add', 'keep.txt');
  write('keep.txt', '最终内容');
  write('new.txt', '新文件');
  unlinkSync(join(temp, 'delete.txt'));

  const run = (...flags) => execFileSync('cmd.exe', ['/d', '/c', 'update-release.cmd', ...flags], {
    cwd: temp, input: '\r\n', encoding: 'utf8', windowsHide: true, timeout: 30_000,
  });
  run('--commit-only');
  assert.equal(git('show', 'HEAD:keep.txt'), '最终内容');
  assert.equal(git('show', 'HEAD:new.txt'), '新文件');
  assert.equal(git('ls-tree', '--name-only', 'HEAD', 'delete.txt'), '');
  assert.equal(git('status', '--porcelain=v1', '--untracked-files=normal'), '');
  assert.equal(readFileSync(join(temp, 'release/.pending-release.json'), 'utf8'), pending);
  const head = git('rev-parse', 'HEAD');

  run('--commit-only');
  assert.equal(git('rev-parse', 'HEAD'), head);
  write('new-only.txt', '来自尚未跟踪的文件');
  run('--commit-only');
  assert.equal(git('show', 'HEAD:new-only.txt'), '来自尚未跟踪的文件');
});

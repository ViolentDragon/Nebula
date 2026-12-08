import assert from 'node:assert/strict';
import { test } from 'node:test';
import { latestReleaseTag, nextReleaseTag, packageVersion, tagForPackageVersion } from '../scripts/release-version.mjs';

test('新版编号从 1.0 开始，每到 .10 就切换到下一主版本的 .0', () => {
  const tags = ['v0.1.13', 'v0.1.15', 'v2.0-beta.1'];
  for (const major of [1, 2, 3]) {
    for (let minor = 0; minor <= 10; minor++) {
      const next = nextReleaseTag('0.1.13', tags);
      assert.equal(next, `v${major}.${minor}`);
      tags.push(next);
    }
  }
  assert.equal(nextReleaseTag('3.10.0', []), 'v4.0');
});

test('预览保留现有版本目录名称，且按数值比较两段与三段编号', () => {
  assert.equal(latestReleaseTag('0.1.13', ['v0.1.9', 'v0.1.15']), 'v0.1.15');
  assert.equal(latestReleaseTag('1.0.0', ['v1.10', 'v1.9']), 'v1.10');
  assert.equal(latestReleaseTag('1.10.0', ['v1.10.0', 'v1.10']), 'v1.10');
  assert.equal(latestReleaseTag('1.10.0', ['v1.10.0']), 'v1.10.0');
  assert.equal(latestReleaseTag('2.0.0', ['v1.10']), 'v2.0');
  assert.equal(nextReleaseTag('1.9.0', ['v1.8.0', 'v1.10.0']), 'v2.0');
  assert.equal(nextReleaseTag('1.9.0', ['1.10']), 'v2.0');
});

test('新标签映射到 Windows 三段版本，旧标签继续可用', () => {
  assert.equal(packageVersion('v1.10'), '1.10.0');
  assert.equal(tagForPackageVersion('1.10.0'), 'v1.10');
  assert.equal(packageVersion('v0.1.13'), '0.1.13');
  assert.equal(tagForPackageVersion('0.1.13'), 'v0.1.13');
  assert.equal(packageVersion('v01.10'), undefined);
  assert.equal(packageVersion('v1.10/../desktop'), undefined);
});

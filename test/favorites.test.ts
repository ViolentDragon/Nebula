import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRepository } from '../src/main/db';
import { createFavorites, sourcesDueForRefresh } from '../src/main/favorites';
import { scanSource } from '../src/main/scan/scanner';
import { LocalProvider } from '../src/main/sources/local';
import { FAVORITE_REFRESH_INTERVAL } from '../src/shared/favorites';
import type { StorageSource } from '../src/shared/types';

function source(id: string, root: string): StorageSource {
  return {
    id, name: id, kind: 'local', config: { kind: 'local', roots: [root] }, enabled: true,
    lastScanAt: null, lastScanCount: 0, lastError: null, createdAt: 1,
  };
}

test('收藏分组和新分集跨重启保存，替换清晰度及合并文件不会重复提醒', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nebula-favorites-'));
  const library = join(root, 'library');
  const second = join(root, 'second');
  mkdirSync(library);
  mkdirSync(second);
  const paths = ['峡谷之城.S01E01.1080p.mkv', '峡谷之城.S01E03.1080p.mkv', '留存记忆.2024.1080p.mkv'];
  for (const name of paths) writeFileSync(join(library, name), 'x');
  const dbPath = join(root, 'test.db');
  let repo = createRepository(dbPath);
  try {
    const local = source('primary', library);
    const copy = source('copy', second);
    repo.insertSources([local, copy]);
    const scan = async (entry: StorageSource, folder: string) => scanSource({
      repo, source: entry, provider: new LocalProvider([folder]), ignorePatterns: [],
    });
    await scan(local, library);
    let favorites = createFavorites(repo);
    const candidates = repo.browse({ group: 'catalog' }).entries ?? [];
    const series = candidates.find(({ kind }) => kind === 'series');
    const movie = candidates.find(({ kind }) => kind === 'item');
    assert.ok(series?.workKey);
    assert.ok(movie?.workKey);

    const list = favorites.apply({ type: 'group-create', name: ' 追剧 ' });
    const group = list.groups[0]!.id;
    favorites.apply({ type: 'group-rename', groupId: group, name: '正在追' });
    favorites.apply({ type: 'add', workKey: movie.workKey });
    favorites.apply({ type: 'add', workKey: series.workKey });
    favorites.apply({ type: 'add', workKey: series.workKey });
    favorites.apply({ type: 'move', workKey: series.workKey, groupId: group });
    assert.equal(favorites.list().entries.length, 2);
    assert.equal(favorites.list().entries.find((entry) => entry.workKey === series.workKey)?.groupId, group);
    assert.equal(favorites.select(movie.workKey)?.kind, 'item');
    assert.deepEqual([...favorites.sourceIds()], ['primary']);
    assert.deepEqual(favorites.recordUpdates('primary'), []);

    writeFileSync(join(library, '峡谷之城.S01E01E03.2160p.mkv'), 'x');
    writeFileSync(join(library, '峡谷之城.S02E01.1080p.mkv'), 'x');
    writeFileSync(join(library, '另一部剧.S01E01.mkv'), 'x');
    await scan(local, library);
    assert.deepEqual(favorites.recordUpdates('primary', 1234), [{ title: '峡谷之城', episodes: 2 }]);

    writeFileSync(join(second, '峡谷之城.S01E02.1080p.mkv'), 'x');
    writeFileSync(join(second, '峡谷之城.S02E01.2160p.mkv'), 'x');
    await scan(copy, second);
    assert.deepEqual(favorites.recordUpdates('copy'), []);
    assert.deepEqual(favorites.recordUpdates('primary'), []);

    repo.close();
    repo = createRepository(dbPath);
    favorites = createFavorites(repo);
    assert.deepEqual(favorites.list().groups, [{ id: group, name: '正在追' }]);
    const selected = favorites.select(series.workKey);
    assert.ok(selected?.kind === 'series');
    assert.deepEqual(favorites.list().entries.find((entry) => entry.workKey === series.workKey), {
      workKey: series.workKey, title: '峡谷之城', groupId: group, unread: 2, updatedAt: 1234,
      artwork: { id: selected.summary.artworkId, poster: selected.summary.poster, posterItemId: selected.summary.posterItemId },
    });
    assert.deepEqual(favorites.recordUpdates('primary'), []);
    favorites.apply({ type: 'read', workKey: series.workKey });
    favorites.apply({ type: 'group-remove', groupId: group });
    assert.deepEqual(favorites.list().groups, []);
    assert.equal(favorites.list().entries.find((entry) => entry.workKey === series.workKey)?.groupId, null);
    assert.equal(favorites.list().entries.find((entry) => entry.workKey === series.workKey)?.unread, 0);
    favorites.apply({ type: 'remove', workKey: movie.workKey });
    assert.equal(favorites.list().entries.length, 1);

    repo.beginScan('primary');
    repo.beginScan('copy');
    const [unavailable] = favorites.list().entries;
    assert.equal(unavailable?.workKey, series.workKey);
    assert.equal(unavailable?.artwork, undefined);
  } finally {
    repo.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('六小时刷新覆盖在线源与收藏剧集来源，跳过未到期、禁用和未设扫描范围的源', () => {
  const now = 10 * FAVORITE_REFRESH_INTERVAL;
  const old = now - FAVORITE_REFRESH_INTERVAL;
  const online: StorageSource = {
    ...source('online', '/'), kind: 'online', config: { kind: 'online', url: 'https://example.com/catalog.m3u' },
    lastScanAt: old,
  };
  const candidates: StorageSource[] = [
    online,
    { ...source('favorite', '/'), lastScanAt: old },
    { ...source('not-due', '/'), lastScanAt: old + 1 },
    { ...source('unrelated', '/'), lastScanAt: old },
    { ...source('disabled', '/'), enabled: false },
    { ...source('pending', '/'), config: { kind: 'local', roots: ['/'], scanScope: { mode: 'pending' } } },
  ];
  const due = sourcesDueForRefresh(candidates, new Set(['favorite', 'not-due', 'disabled', 'pending']), now);
  assert.deepEqual(due.map(({ id }) => id), ['online', 'favorite']);
});

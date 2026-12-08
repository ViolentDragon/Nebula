import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRepository } from '../src/main/db';
import { createFavorites } from '../src/main/favorites';
import { scanSource } from '../src/main/scan/scanner';
import { OnlineVideoProvider } from '../src/main/sources/online-video';
import type { OnlineSourceConfig, StorageSource } from '../src/shared/types';

test('批量移除只影响在线作品，重扫和重启后仍保持，撤销恢复作品和续播', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'nebula-removal-'));
  const file = join(temp, 'library.db');
  const config: OnlineSourceConfig = { kind: 'online', url: 'https://catalog.example.com/list.m3u', section: 'anime' };
  const online: StorageSource = {
    id: 'online', name: '在线', kind: 'online', config, enabled: true, createdAt: 1,
    lastScanAt: null, lastScanCount: 0, lastError: null,
  };
  const alternate = { ...online, id: 'alternate' };
  const local: StorageSource = { ...online, id: 'local', kind: 'local', config: { kind: 'local', roots: ['/library'] } };
  let repo = createRepository(file);
  let episodes = [1, 2];
  async function scan(source: StorageSource) {
    const playlist = ['#EXTM3U', ...episodes.flatMap((episode) => [
      '#EXTINF:100,测试动画 S01E0' + episode, 'https://video.example.com/episode-' + episode + '.mp4',
    ]), ...(source.id === online.id ? ['#EXTINF:100,独立短片', 'https://video.example.com/movie.mp4'] : [])].join('\n');
    const provider = new OnlineVideoProvider(config, source.name, async () => new Response(playlist));
    assert.equal((await scanSource({ source, provider, repo, indexOnly: true, ignorePatterns: [] })).error, null);
  }
  function works() {
    return repo.browse({ group: 'catalog', onlineCategory: 'all' }).entries ?? [];
  }

  try {
    repo.insertSources([online, alternate, local]);
    await scan(online);
    await scan(alternate);
    const show = works().find(({ kind }) => kind === 'series');
    const movie = works().find(({ kind }) => kind === 'item');
    assert.ok(show?.kind === 'series' && show.workKey && movie?.kind === 'item' && movie.workKey);
    const episode = repo.getSeries(show.series.key, true)?.items[0];
    assert.ok(episode);
    repo.upsertItems([{ ...episode, id: 'local-episode', sourceId: local.id, path: '/library/copy.mp4' },
      { ...movie.item, id: 'local-only', sourceId: local.id, path: '/library/other.mp4' }]);
    repo.savePlayback({ itemId: episode.id, seriesKey: episode.seriesKey, position: 60, duration: 100, finished: false, updatedAt: 10 });
    repo.queueVideoRepair(episode.id, '4k');
    createFavorites(repo).apply({ type: 'add', workKey: show.workKey });
    const keys = [show.workKey, movie.workKey];
    assert.deepEqual(new Set(repo.removeOnlineWorks([...keys, show.workKey, 'local-only'])), new Set(keys));
    assert.equal(works().length, 0);
    assert.equal(repo.getSeries(show.series.key, true), null);
    assert.equal(repo.getSeries(show.series.key)?.items[0]?.id, 'local-episode');
    assert.equal(repo.continueWatching(5).length, 0);
    assert.equal(repo.getNextVideoRepair(), null);
    assert.equal(repo.getSource(online.id)?.id, online.id);

    episodes = [1, 2, 3];
    await scan(online);
    assert.deepEqual(createFavorites(repo).recordUpdates(online.id), []);
    repo.close();
    repo = createRepository(file);

    assert.equal(works().length, 0);
    assert.deepEqual(repo.removeOnlineWorks(keys), []);
    assert.deepEqual(repo.restoreOnlineWorks([show.workKey]), [show.workKey]);
    assert.equal(repo.getSeries(show.series.key, true)?.items.length, 3);
    assert.equal(repo.continueWatching(5)[0]?.record.position, 60);
    assert.equal(repo.getNextVideoRepair()?.itemId, episode.id);
    assert.ok(createFavorites(repo).list().entries.some(({ workKey }) => workKey === show.workKey));
    assert.equal(repo.restoreOnlineSourceWorks(online.id), true);
    assert.equal(works().length, 2);
  } finally {
    repo.close();
    rmSync(temp, { recursive: true, force: true });
  }
});

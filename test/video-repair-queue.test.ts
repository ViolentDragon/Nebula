import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import type { MediaItem, OnlineSourceConfig, StorageSource } from '../src/shared/types';
import { FAVORITE_REFRESH_INTERVAL } from '../src/shared/favorites';
import { DEFAULT_AUTOMATIC_VIDEO_REPAIR } from '../src/shared/video-repair';
import { sourcesDueForRefresh } from '../src/main/favorites';
import { scanSource } from '../src/main/scan/scanner';
import { OnlineVideoProvider } from '../src/main/sources/online-video';
import { createRepository } from '../src/main/db';
import { VideoRepairQueue } from '../src/main/player/video-repair-queue';

const source: StorageSource = {
  id: 'vod', kind: 'online', name: '测试片源', enabled: true,
  config: { kind: 'online', url: 'https://example.com/playlist.m3u' },
  lastScanAt: null, lastScanCount: 0, lastError: null, createdAt: 1,
};

function episode(id: string, number: number, season = 1, seriesKey = 'series'): MediaItem {
  return {
    id, sourceId: source.id, path: 'https://example.com/' + id + '.mp4', name: id + '.mp4', ext: 'mp4',
    size: 1, mtime: 1, section: 'anime', title: id, season, episode: number,
    seriesKey, seriesTitle: seriesKey, episodeEnd: null, year: null, resolution: null, quality: null,
    videoCodec: null, audioCodec: null, releaseGroup: null, confidence: 1,
    poster: null, backdrop: null, overview: null, rating: null, durationSec: null, width: null, height: null,
    addedAt: 1, updatedAt: 1, missing: false,
  };
}

const tools = () => ({ ffmpeg: 'ffmpeg', video2x: 'video2x' });
const media = async (item: MediaItem) => ({ url: item.path, headers: {} });

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('等待 4K 队列状态超时');
    await delay(10);
  }
}


test('首次入库默认从首集开始，六小时刷新只将新集加入 4K 队列', async () => {
  const repo = createRepository(':memory:');
  const config: OnlineSourceConfig = { kind: 'online', url: 'https://example.com/playlist.m3u', vodOnly: true };
  let indexedSource = { ...source, config };
  repo.insertSource(indexedSource);
  let episodeNumbers = [2, 1];
  const provider = new OnlineVideoProvider(config, indexedSource.name, async () => new Response(
    ['#EXTM3U', ...episodeNumbers.flatMap((number) => [
      '#EXTINF:100 group-title="Series",更新测试 S01E' + String(number).padStart(2, '0'),
      'https://example.com/episode-' + number + '.mp4',
    ])].join('\n'),
  ));
  let canStart = false;
  const processed: number[] = [];
  const queue = new VideoRepairQueue(repo, () => canStart ? tools() : null, () => '.',
    async (item) => {
      processed.push(item.episode!);
      return { ...await media(item), dimensions: { width: 3840, height: 2160 } };
    }, () => {}, () => {}, async () => assert.fail('已核验的原生 4K 不需要 AI 修复'));
  async function index(now: number) {
    const added: MediaItem[] = [];
    const summary = await scanSource({
      source: indexedSource, provider, repo, ignorePatterns: [], indexOnly: true,
      onItemBatch: (_, newItems) => added.push(...newItems),
    });
    assert.equal(summary.error, null);
    const firstScan = indexedSource.lastScanAt === null;
    indexedSource = { ...indexedSource, lastScanAt: now, lastScanCount: summary.found };
    repo.updateSource(indexedSource);
    queue.enqueueIndexed(added, DEFAULT_AUTOMATIC_VIDEO_REPAIR, firstScan);
    return added;
  }
  try {
    const importedAt = 10 * FAVORITE_REFRESH_INTERVAL;
    const [second, first] = await index(importedAt);
    assert.equal(repo.getNextVideoRepair()?.itemId, first!.id);
    assert.deepEqual(repo.listVideoRepairs(second!.id), []);
    assert.equal(sourcesDueForRefresh(repo.listSources(), new Set(), importedAt + FAVORITE_REFRESH_INTERVAL - 1).length, 0);

    const now = importedAt + FAVORITE_REFRESH_INTERVAL;
    assert.equal(sourcesDueForRefresh(repo.listSources(), new Set(), now)[0]?.id, indexedSource.id);
    episodeNumbers = [3, 2, 4, 1];
    const added = await index(now);
    assert.deepEqual(added.map(({ episode }) => episode), [3, 4]);
    assert.equal(repo.getNextVideoRepair()?.itemId, added[1]!.id);
    assert.deepEqual(repo.listVideoRepairs(second!.id), []);

    canStart = true;
    queue.start();
    await waitFor(() => queue.getProgress(first!).series?.completed === 4);
    assert.deepEqual(processed, [4, 3, 1, 2]);
    assert.deepEqual(await index(now + FAVORITE_REFRESH_INTERVAL), []);
    assert.equal(repo.getNextVideoRepair(), null);
    assert.deepEqual(processed, [4, 3, 1, 2]);
  } finally {
    queue.dispose();
    repo.close();
  }
});

test('入库时已有播放中的同剧分集则从该集开始', () => {
  const repo = createRepository(':memory:');
  repo.insertSource(source);
  const first = episode('first', 1);
  const current = episode('current', 2);
  repo.upsertItems([first, current]);
  const queue = new VideoRepairQueue(repo, () => null, () => '.', media, () => {}, () => {});
  try {
    queue.enqueueIndexed([first, current], DEFAULT_AUTOMATIC_VIDEO_REPAIR, true, current);
    assert.equal(repo.getNextVideoRepair()?.itemId, current.id);
    assert.deepEqual(repo.listVideoRepairs(first.id), []);
  } finally {
    queue.dispose();
    repo.close();
  }
});

test('播放中的分集优先完成 4K，再排入同一作品的未处理分集', async () => {
  const repo = createRepository(':memory:');
  const other = episode('other', 1, 1, 'other');
  const first = episode('first', 1);
  const selected = episode('selected', 2);
  const duplicate = { ...episode('duplicate', 2), resolution: '4K' };
  const secondSeason = episode('next-season', 1, 2);
  repo.insertSource(source);
  repo.upsertItems([other, first, selected, duplicate, secondSeason]);
  const starts: string[] = [];
  const errors: unknown[] = [];
  let release = () => {};
  const currentComplete = new Promise<void>((resolve) => { release = resolve; });
  const queue = new VideoRepairQueue(repo, tools, () => '.', media, () => {}, (error) => errors.push(error),
    async (_tools, _media, _target, _directory, id, _anime, signal, onProgress) => {
      starts.push(id);
      if (id === other.id && starts.length === 1) await delay(30000, undefined, { signal });
      if (id === selected.id) {
        onProgress?.({ phase: 'enhancing', percent: 46 });
        await currentComplete;
      }
      if (id === first.id) throw new Error('测试片源不可用');
      return null;
    });
  try {
    repo.queueVideoRepair(other.id, '2k');
    queue.start();
    await waitFor(() => starts[0] === other.id);
    queue.enqueuePlayback(selected);
    await waitFor(() => starts[1] === selected.id);
    assert.deepEqual(queue.getProgress(selected).active?.progress, { phase: 'enhancing', percent: 46 });
    assert.deepEqual(queue.getProgress(selected).series, { total: 3, completed: 0, queued: 0, waiting: 2, failed: 0 });
    assert.equal(repo.listVideoRepairs(secondSeason.id).length, 0);

    release();
    await waitFor(() => repo.listVideoRepairs(secondSeason.id)[0]?.status === 'native' &&
      repo.listVideoRepairs(first.id)[0]?.status === 'failed' && repo.listVideoRepairs(other.id)[0]?.status === 'native');
    assert.deepEqual(starts.slice(0, 2), [other.id, selected.id]);
    assert.deepEqual(new Set(starts.slice(2, 4)), new Set([first.id, secondSeason.id]));
    assert.equal(starts.at(-1), other.id);
    assert.deepEqual(queue.getProgress(selected).series, { total: 3, completed: 2, queued: 0, waiting: 0, failed: 1 });
    assert.equal(repo.listVideoRepairs(duplicate.id).length, 0);
    assert.deepEqual(errors, []);
  } finally {
    release();
    queue.dispose();
    repo.close();
  }
});

test('应用重开后恢复当前集 4K 任务并继续排入其余分集', async () => {
  const repo = createRepository(':memory:');
  const selected = episode('selected', 2);
  const first = episode('first', 1);
  repo.insertSource(source);
  repo.upsertItems([selected, first]);
  repo.queueVideoRepair(selected.id, '4k', { priority: 2, expandSeries: true });
  const interrupted = repo.getNextVideoRepair()!;
  repo.saveVideoRepair({ ...interrupted, status: 'running' });
  const queue = new VideoRepairQueue(repo, tools, () => '.',
    async (item) => ({ ...await media(item), dimensions: { width: 3840, height: 2160 } }),
    () => {}, () => {}, async () => assert.fail('已经核验的原生 4K 无须重新处理'));
  try {
    assert.equal(repo.getNextVideoRepair()?.itemId, selected.id);
    queue.start();
    await waitFor(() => repo.listVideoRepairs(first.id)[0]?.status === 'native');
    assert.equal(repo.listVideoRepairs(selected.id)[0]?.status, 'native');
    assert.equal(queue.getProgress(selected).series?.completed, 2);
  } finally {
    queue.dispose();
    repo.close();
  }
});

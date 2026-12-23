import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VodLibraryScraper } from '../src/main/sources/vod-library-scraper';
import { test } from 'node:test';
import type { MediaItem, OnlineSourceConfig, StorageSource } from '../src/shared/types';
import { FAVORITE_REFRESH_INTERVAL } from '../src/shared/favorites';
import { DEFAULT_AUTOMATIC_VIDEO_REPAIR } from '../src/shared/video-repair';
import { sourcesDueForRefresh } from '../src/main/favorites';
import { scanSource } from '../src/main/scan/scanner';
import { OnlineVideoProvider } from '../src/main/sources/online-video';
import { createRepository } from '../src/main/db';
import { VideoRepairQueue } from '../src/main/player/video-repair-queue';
import { VodTaskPool } from '../src/main/vod-task-pool';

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
    if (Date.now() > deadline) throw new Error('等待修复队列状态超时');
    await delay(10);
  }
}



test('片源任务按作品与分集去重，汇总全库进行中和已完成记录', () => {
  const repo = createRepository(':memory:');
  const queuedSource = { ...source, id: 'queued-source' };
  const disabledSource = { ...source, id: 'disabled-source', enabled: false };
  try {
    repo.insertSources([source, queuedSource, disabledSource]);
    repo.upsertItems([
      episode('active-one', 1, 1, '进行中的剧'),
      episode('duplicate', 1, 1, '进行中的剧'),
      episode('next-episode', 2, 1, '进行中的剧'),
      episode('completed', 1, 2, '已经完成的剧'),
      { ...episode('source-waiting', 1, 1, '等待核验的剧'), sourceId: queuedSource.id },
      { ...episode('disabled', 1, 1, '停用的剧'), sourceId: disabledSource.id },
      episode('untouched', 1, 1, '未加入任务的剧'),
    ]);
    for (const id of ['active-one', 'duplicate', 'completed', 'disabled']) repo.saveVodQuality(id, null);
    for (const id of ['active-one', 'duplicate', 'completed']) {
      repo.queueVideoRepair(id, '4k');
      repo.saveVideoRepair({ ...repo.listVideoRepairs(id)[0]!, status: 'native' });
    }
    repo.queueVideoRepair('next-episode', '4k');
    repo.saveVideoRepair({ ...repo.listVideoRepairs('next-episode')[0]!, status: 'running' });
    repo.queueVideoRepair('next-episode', '2k');

    const works = repo.listVodWorkActivity(['active-one'], [queuedSource.id]);
    const counts = (title: string) => works.find((work) => work.title === title)?.tasks
      .map(({ kind, total, running, queued, completed }) => [kind, total, running, queued, completed]);
    assert.equal(works.length, 3);
    assert.deepEqual(counts('进行中的剧'), [['scrape', 2, 1, 0, 1], ['2k', 2, 0, 1, 0], ['4k', 2, 1, 0, 1]]);
    assert.deepEqual(counts('已经完成的剧'), [['scrape', 1, 0, 0, 1], ['4k', 1, 0, 0, 1]]);
    assert.deepEqual(counts('等待核验的剧'), [['scrape', 1, 0, 1, 0]]);
    const hidden = works.find((work) => work.title === '已经完成的剧')!;
    repo.removeOnlineWorks([hidden.workKey]);
    assert.equal(repo.listVodWorkActivity([], [queuedSource.id]).some(({ workKey }) => workKey === hidden.workKey), false);
  } finally {
    repo.close();
  }
});

test('同名电影和动画片源合并为一张任务卡，保留独立片名和不同年份的版本', () => {
  const repo = createRepository(':memory:');
  const alternate = { ...source, id: 'alternate' };
  const movie = {
    ...episode('movie', 1), section: 'movie' as const, title: '测试作品', seriesKey: null,
    seriesTitle: null, season: null, episode: null,
  };
  const animation = { ...movie, id: 'animation', section: 'anime' as const, sourceId: alternate.id, title: '测试 作品' };
  try {
    repo.insertSources([source, alternate]);
    repo.upsertItems([movie, animation,
      { ...movie, id: 'special', path: 'special.mp4', title: '测试作品：编年史' },
      { ...movie, id: 'remake', path: 'remake.mp4', year: 2024 },
      { ...movie, id: 'original', path: 'original.mp4', year: 1990 },
    ]);
    for (const id of ['movie', 'animation', 'special', 'remake', 'original']) repo.queueVideoRepair(id, '4k');
    const active = [movie, animation].map(({ id }) => {
      const job = repo.listVideoRepairs(id)[0]!;
      repo.saveVideoRepair({ ...job, status: 'running' });
      return { itemId: id, target: job.target, progress: { phase: 'downloading' as const, percent: 12 } };
    });
    repo.saveVodQuality(movie.id, null);
    const works = repo.listVodWorkActivity([], [alternate.id], active);
    assert.equal(works.length, 4);
    const card = works.find(({ tasks }) => tasks.some(({ running }) => running > 0))!;
    const repair = card.tasks.find(({ kind }) => kind === '4k')!;
    assert.deepEqual([repair.total, repair.running, repair.activeRepairs?.length], [1, 1, 1]);
    const check = card.tasks.find(({ kind }) => kind === 'scrape')!;
    assert.deepEqual([check.total, check.completed, check.queued], [1, 1, 0]);
    assert.equal(works.filter(({ title }) => title === '测试作品：编年史').length, 1);
    assert.equal(repo.listVodQualityItems(alternate.id, 0).length, 0);
    repo.invalidateVodQuality(movie.id);
    assert.equal(repo.listVodQualityItems(alternate.id, 0, undefined, [movie.id]).length, 0);
    assert.equal(repo.listVodQualityItems(alternate.id, 0)[0]?.id, animation.id);
    assert.ok(repo.getItem(animation.id) && repo.getItem(movie.id));
  } finally {
    repo.close();
  }
});

test('旧队列的多条片源共用同季同集的修复，切换片源可看到相同进度', async () => {
  const repo = createRepository(':memory:');
  const alternates = Array.from({ length: 5 }, (_, index) => ({ ...source, id: 'route-' + index }));
  const items = alternates.map(({ id }) => ({ ...episode(id, 1, 2), sourceId: id }));
  const firstSeason = { ...episode('season-one', 1), sourceId: alternates[0]!.id };
  const starts: string[] = [];
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  repo.insertSources(alternates);
  repo.upsertItems([...items, firstSeason]);
  for (const item of items) {
    repo.queueVideoRepair(item.id, '4k');
    repo.saveVideoRepair({ ...repo.listVideoRepairs(item.id)[0]!, status: 'running' });
    repo.queueVideoRepair(item.id, '2k');
  }
  repo.queueVideoRepair(firstSeason.id, '4k');
  const pool = new VodTaskPool();
  const queue = new VideoRepairQueue(repo, tools, () => '.', media, () => {}, () => {},
    async (_tools, _media, target, _directory, id, _anime, _signal, progress) => {
      starts.push(id + ':' + target);
      progress?.({ phase: 'downloading', percent: 27 });
      await gate;
      return null;
    }, pool);
  try {
    queue.start();
    await waitFor(() => starts.length >= 2);
    assert.equal(pool.running, 2);
    const alternate = items.find((item) => !starts.includes(item.id + ':4k'))!;
    queue.enqueuePlayback(alternate);
    assert.equal(pool.running, 2);
    const status = queue.getProgress(alternate);
    assert.equal(status.current?.status, 'running');
    assert.equal(status.active?.progress.percent, 27);
    assert.equal(status.series?.total, 2);
    assert.equal(queue.getProgress(alternate, '2k').runningTarget, '4k');
    const works = repo.listVodWorkActivity([], [], queue.getActiveRepairs());
    assert.equal(works.length, 1);
    assert.deepEqual(works[0]?.tasks.find(({ kind }) => kind === '4k')?.activeRepairs?.map((entry) => entry.season), [1, 2]);
    release();
    await waitFor(() => pool.running === 0);
    assert.equal(starts.length, 3);
    assert.equal(starts.filter((key) => key.endsWith(':2k')).length, 1);
    assert.equal(queue.getProgress(alternate).series?.completed, 2);
    assert.equal(repo.getNextVideoRepair(), null);
    assert.ok(items.every(({ id }) => repo.listEpisodeRepairs(id).every(({ status }) => status === 'native')));
  } finally {
    release();
    queue.dispose();
    await waitFor(() => pool.running === 0);
    repo.close();
  }
});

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
    }, new VodTaskPool(1));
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

test('同一分集的 2K 与 4K 使用独立的排队、实时进度及完结计数', async () => {
  const repo = createRepository(':memory:');
  const item = episode('selected', 1);
  repo.insertSource(source);
  repo.upsertItems([item]);
  let finishFourK = () => {};
  let finishTwoK = () => {};
  const fourK = new Promise<void>((resolve) => { finishFourK = resolve; });
  const twoK = new Promise<void>((resolve) => { finishTwoK = resolve; });
  const queue = new VideoRepairQueue(repo, tools, () => '.', media, () => {}, () => {},
    async (_tools, _media, target, _directory, _id, _anime, _signal, onProgress) => {
      const operation = target === '4k' ? fourK : twoK;
      onProgress?.(target === '4k' ? { phase: 'downloading', percent: 49 } : { phase: 'enhancing', percent: 36 });
      await operation;
      return null;
    });
  try {
    queue.enqueue(item.id, '4k');
    queue.enqueue(item.id, '2k');
    await waitFor(() => queue.getProgress(item, '4k').active?.progress.percent === 49);
    const queued = queue.getProgress(item, '2k');
    assert.equal(queued.current?.status, 'queued');
    assert.equal(queued.runningTarget, '4k');
    assert.equal(queued.active, null);
    assert.equal(queued.series?.queued, 1);

    finishFourK();
    await waitFor(() => queue.getProgress(item, '2k').active?.progress.percent === 36);
    assert.equal(queue.getProgress(item, '2k').current?.status, 'running');
    assert.equal(queue.getProgress(item, '4k').active, null);
    assert.equal(queue.getProgress(item, '4k').series?.completed, 1);
    assert.equal(queue.getProgress(item, '2k').series?.completed, 0);

    finishTwoK();
    await waitFor(() => queue.getProgress(item, '2k').series?.completed === 1);
    assert.equal(queue.getProgress(item, '2k').runningTarget, null);
  } finally {
    finishFourK();
    finishTwoK();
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

test('片源核验和视频修复合计最多同时处理 10 个分集，空出名额后自动补位', async () => {
  const repo = createRepository(':memory:');
  const repairSource = { ...source, id: 'repair-source' };
  const checks = Array.from({ length: 6 }, (_, index) => episode('check-' + index, index + 1, 1, '核验'));
  const repairs = Array.from({ length: 6 }, (_, index) => ({
    ...episode('repair-' + index, index + 1, 1, '修复'), sourceId: repairSource.id,
  }));
  repo.insertSources([source, repairSource]);
  repo.upsertItems([...checks, ...repairs]);
  for (const [index, item] of repairs.entries()) repo.queueVideoRepair(item.id, index % 2 ? '2k' : '4k');

  const pool = new VodTaskPool();
  const checkReleases: Array<() => void> = [];
  const repairReleases: Array<() => void> = [];
  const hold = (releases: Array<() => void>) => new Promise<void>((resolve) => { releases.push(resolve); });
  const errors: unknown[] = [];
  const fetcher: typeof fetch = async () => assert.fail('原生 4K 无须查询目录');
  const provider = new OnlineVideoProvider(source.config as OnlineSourceConfig, source.name, fetcher, async () => {
    await hold(checkReleases);
    return { width: 3840, height: 2160 };
  });
  const scraper = new VodLibraryScraper(repo, () => provider, fetcher, () => {}, (error) => errors.push(error), pool);
  const queue = new VideoRepairQueue(repo, tools, () => '.', media, () => {}, (error) => errors.push(error),
    async () => { await hold(repairReleases); return null; }, pool);
  try {
    scraper.enqueue(source.id);
    await waitFor(() => checkReleases.length + repairReleases.length === 10);
    assert.equal(pool.running, 10);
    assert.equal(scraper.getWorkActivity().activeItemIds.length, 5);
    assert.equal(queue.getActiveRepairs().length, 5);
    assert.deepEqual(new Set(queue.getActiveRepairs().map(({ target }) => target)), new Set(['2k', '4k']));

    checkReleases[0]!();
    await waitFor(() => checkReleases.length === 6);
    assert.equal(pool.running, 10);
    assert.equal(checks.filter(({ id }) => repo.getVodQuality(id)).length, 1);

    repairReleases[0]!();
    await waitFor(() => repairReleases.length === 6);
    assert.equal(pool.running, 10);
    [...checkReleases, ...repairReleases].forEach((release) => release());
    await waitFor(() => pool.running === 0);
    assert.ok(checks.every(({ id }) => repo.getVodQuality(id)));
    assert.ok(repairs.every(({ id }) => repo.listVideoRepairs(id)[0]?.status === 'native'));
    assert.deepEqual(errors, []);
  } finally {
    scraper.cancel();
    queue.dispose();
    [...checkReleases, ...repairReleases].forEach((release) => release());
    await waitFor(() => pool.running === 0);
    repo.close();
  }
});

test('播放集的高清核验可以打断后台慢探测，暂停任务随后继续', async () => {
  const repo = createRepository(':memory:');
  repo.insertSource(source);
  const playing = episode('urgent', 1);
  const background = episode('background', 2);
  repo.upsertItems([playing, background]);
  const started: string[] = [];
  const completed: string[] = [];
  const fetcher: typeof fetch = async () => assert.fail('已是 4K 时不需要查询目录');
  const provider = new OnlineVideoProvider(source.config as OnlineSourceConfig, source.name, fetcher,
    async ({ url }, signal) => {
      started.push(url);
      if (started.length === 1) {
        await delay(30_000, undefined, { signal }).catch(() => undefined);
        return null;
      }
      return { width: 3840, height: 2160 };
    });
  const scraper = new VodLibraryScraper(repo, () => provider, fetcher,
    (itemId) => completed.push(itemId), (error) => assert.fail(String(error)), new VodTaskPool(1));
  try {
    scraper.enqueue(source.id);
    await waitFor(() => started.length === 1);
    assert.equal(started[0], background.path);
    scraper.enqueue(source.id, playing.id);
    await waitFor(() => completed.length === 2);
    assert.deepEqual(completed, [playing.id, background.id]);
    assert.deepEqual(started, [background.path, playing.path, background.path]);
  } finally {
    scraper.cancel();
    repo.close();
  }
});

test('2K 优先复用同一集的已修复 4K 文件，源站离线也可以生成', async () => {
  const repo = createRepository(':memory:');
  const item = episode('selected', 1);
  repo.insertSource(source);
  repo.upsertItems([item]);
  const folder = mkdtempSync(join(tmpdir(), 'nebula-reuse-test-'));
  const fourK = join(folder, 'already-restored.mkv');
  writeFileSync(fourK, 'test fixture');
  const calls: Array<{ path: string; useRepaired4k: boolean | undefined }> = [];
  repo.queueVideoRepair(item.id, '4k');
  repo.finishVideoRepair({ ...repo.listVideoRepairs(item.id)[0]!, status: 'ready', error: null,
    video: { path: fourK, width: 3840, height: 2160 } });
  const queue = new VideoRepairQueue(repo, tools, () => folder,
    async () => assert.fail('使用 4K 缓存时不应重复请求源站'), () => {}, () => {},
    async (_tools, media, _target, _directory, _id, _anime, _signal, _onProgress, useRepaired4k) => {
      calls.push({ path: media.url, useRepaired4k });
      return { path: join(folder, 'small.mkv'), width: 2560, height: 1440 };
    });
  try {
    queue.enqueue(item.id, '2k');
    await waitFor(() => queue.getProgress(item, '2k').current?.status === 'ready');
    assert.deepEqual(calls, [{ path: fourK, useRepaired4k: true }]);
    assert.equal(queue.getProgress(item, '4k').current?.status, 'ready');
  } finally {
    queue.dispose();
    repo.close();
    rmSync(folder, { recursive: true, force: true });
  }
});


test('当前集的 4K 完成后先做同一集的 2K，再处理其他分集', async () => {
  const repo = createRepository(':memory:');
  const current = episode('current', 106);
  const background = episode('background', 107);
  repo.insertSource(source);
  repo.upsertItems([current, background]);
  const started: string[] = [];
  let finishCurrent = () => {};
  const waitForCurrent = new Promise<void>((resolve) => { finishCurrent = resolve; });
  const queue = new VideoRepairQueue(repo, tools, () => '.', media, () => {}, () => {},
    async (_tools, _media, target, _directory, id) => {
      started.push(id + ':' + target);
      if (id === current.id && target === '4k') await waitForCurrent;
      return null;
    }, new VodTaskPool(1));
  try {
    queue.enqueuePlayback(current);
    queue.enqueue(current.id, '2k');
    repo.queueVideoRepair(background.id, '4k', { priority: 10 });
    finishCurrent();
    await waitFor(() => repo.listVideoRepairs(background.id)[0]?.status === 'native');
    assert.deepEqual(started, ['current:4k', 'current:2k', 'background:4k']);
  } finally {
    finishCurrent();
    queue.dispose();
    repo.close();
  }
});

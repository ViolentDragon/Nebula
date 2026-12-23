import { existsSync } from 'node:fs';
import type { MediaItem, StorageSource } from '../../shared/types';
import {
  VIDEO_REPAIR_TARGETS, type AutomaticVideoRepair, type VideoRepairOverview,
  type VideoRepairProgress, type VideoRepairTarget,
} from '../../shared/video-repair';
import type { Repository } from '../db';
import { VodTaskPool } from '../vod-task-pool';
import type { ResolvedMedia } from '../sources/types';
import { resolutionLabel, type VideoDimensions } from '../sources/stream-quality';
import { restoreVideo, type VideoRepairTools } from './video-repair';

const INITIAL_REPAIR_PRIORITY = 2;
const NEW_EPISODE_PRIORITY = 3;
const MANUAL_REPAIR_PRIORITY = 4;
const PLAYBACK_PRIORITY = 5;

interface ActiveRepair {
  itemId: string;
  target: VideoRepairTarget;
  abort: AbortController;
  progress: VideoRepairProgress;
}

export class VideoRepairQueue {
  private preferredItemId: string | undefined;
  private readonly processing = new Map<string, ActiveRepair>();
  private readonly unregister: () => void;
  private closed = false;

  constructor(
    private readonly repo: Repository,
    private readonly tools: () => VideoRepairTools | null,
    private readonly directory: () => string,
    private readonly resolve: (item: MediaItem, source: StorageSource, signal: AbortSignal) => Promise<ResolvedMedia & { dimensions?: VideoDimensions }>,
    private readonly update: (itemId: string) => void,
    private readonly report: (error: unknown) => void,
    private readonly restore = restoreVideo,
    private readonly pool = new VodTaskPool(),
  ) {
    repo.recoverVideoRepairs();
    this.unregister = this.pool.register(() => this.startNext());
  }

  enqueueIndexed(items: readonly MediaItem[], mode: AutomaticVideoRepair, firstScan: boolean, playing?: MediaItem): void {
    if (mode === 'off' || !items.length) return;
    const targets = mode === 'both' ? VIDEO_REPAIR_TARGETS : [mode];
    const ordered = [...items].sort((a, b) => {
      const specialsLast = Number(a.season === 0) - Number(b.season === 0);
      const season = (a.season ?? 1) - (b.season ?? 1);
      const episode = (a.episode ?? 0) - (b.episode ?? 0);
      return specialsLast || (firstScan ? 1 : -1) * (season || episode);
    });
    const current = firstScan && playing ? this.repo.getItem(playing.id) : null;
    const activeEpisode = current && !current.missing && this.repo.getSource(current.sourceId)?.enabled ? current : null;
    const episodes = new Set<string>();
    const seeded = new Set<string>();
    for (const item of ordered) {
      const key = item.seriesKey && item.episode !== null
        ? JSON.stringify([item.seriesKey, item.season ?? 1, item.episode, item.episodeEnd ?? item.episode])
        : item.id;
      if (episodes.has(key)) continue;
      episodes.add(key);

      for (const target of targets) {
        if (firstScan && target === '4k' && item.seriesKey) {
          if (seeded.has(item.seriesKey)) continue;
          seeded.add(item.seriesKey);
          const first = activeEpisode?.seriesKey === item.seriesKey ? activeEpisode : item;
          this.queueSeriesFrom(first, INITIAL_REPAIR_PRIORITY, false);
          this.update(first.id);
        } else {
          const priority = firstScan ? INITIAL_REPAIR_PRIORITY : NEW_EPISODE_PRIORITY;
          this.repo.queueVideoRepair(item.id, target, { priority: target === '4k' ? priority : 0 });
          this.update(item.id);
        }
      }
    }
    this.start();
  }

  enqueue(itemId: string, target: VideoRepairTarget): void {
    if (!this.tools()) throw new Error('未找到 Video2X 或 FFmpeg');
    this.checkRepairFile(itemId, target);
    this.repo.queueVideoRepair(itemId, target, { retry: true, priority: MANUAL_REPAIR_PRIORITY });
    this.update(itemId);
    this.start();
  }

  enqueuePlayback(item: MediaItem): void {
    this.checkRepairFile(item.id, '4k');
    const current = this.queueSeriesFrom(item, PLAYBACK_PRIORITY, true);
    this.preferredItemId = current?.itemId ?? item.id;
    if (current?.status === 'queued') {
      const running = this.repo.listEpisodeRepairs(item.id).find(({ status }) => status === 'running');
      const sameEpisode = running && this.processing.get(running.itemId);
      if (sameEpisode?.target === '2k') sameEpisode.abort.abort();
      else if (this.pool.running >= this.pool.limit
          && ![...this.processing.values()].some(({ abort }) => abort.signal.aborted)) {
        // Reserve a slot for the playing episode when all workers are occupied.
        this.processing.values().next().value?.abort.abort();
      }
    }
    this.update(item.id);
    this.start();
  }

  private queueSeriesFrom(item: MediaItem, priority: number, retry: boolean) {
    this.repo.queueVideoRepair(item.id, '4k', { retry, priority, expandSeries: Boolean(item.seriesKey) });
    const job = this.repo.listEpisodeRepairs(item.id).find(({ target }) => target === '4k');
    if (job && job.status !== 'queued' && job.status !== 'running') this.repo.finishVideoRepair(job);
    return job;
  }

  getActiveRepairs(): Array<Pick<ActiveRepair, 'itemId' | 'target' | 'progress'>> {
    return [...this.processing.values()].filter(({ abort }) => !abort.signal.aborted)
      .map(({ itemId, target, progress }) => ({ itemId, target, progress }));
  }

  getProgress(item: MediaItem, target: VideoRepairTarget = '4k'): VideoRepairOverview {
    const episodes = this.repo.listVideoRepairEpisodes(item, target);
    const jobs = this.repo.listEpisodeRepairs(item.id);
    const job = jobs.find((entry) => entry.target === target);
    const running = jobs.find(({ status }) => status === 'running');
    const currentRepair = running && this.processing.get(running.itemId);
    const playingRepair = currentRepair?.target === target && !currentRepair.abort.signal.aborted ? currentRepair : undefined;
    const otherEpisode = episodes.find(({ itemId, status }) => {
      const repair = this.processing.get(itemId);
      return status === 'running' && repair?.target === target && !repair.abort.signal.aborted;
    });
    const processing = playingRepair ?? (otherEpisode && this.processing.get(otherEpisode.itemId));
    const activeEpisode = playingRepair && job
      ? { itemId: item.id, season: item.season, episode: item.episode, status: job.status }
      : otherEpisode;
    const series = episodes.length ? { total: episodes.length, completed: 0, queued: 0, waiting: 0, failed: 0 } : null;
    if (series) {
      for (const { status } of episodes) {
        if (status === 'ready' || status === 'native') series.completed += 1;
        else if (status === 'queued') series.queued += 1;
        else if (status === 'waiting') series.waiting += 1;
        else if (status === 'failed') series.failed += 1;
      }
    }
    return {
      available: Boolean(this.tools()),
      runningTarget: currentRepair?.target ?? processing?.target ?? null,
      current: job ? { target: job.target, status: job.status, error: job.error } : null,
      active: activeEpisode && processing ? { ...activeEpisode, progress: processing.progress } : null,
      series,
    };
  }

  private checkRepairFile(itemId: string, target: VideoRepairTarget): void {
    const existing = this.repo.listEpisodeRepairs(itemId).find((job) => job.target === target);
    if (existing?.status === 'ready' && (!existing.video || !existsSync(existing.video.path))) {
      this.repo.saveVideoRepair({ ...existing, status: 'failed', error: '修复文件已移除', video: null });
    }
  }

  start(): void {
    if (!this.closed) this.pool.fill();
  }

  pauseRemovedWork(): void {
    for (const task of this.processing.values()) {
      if (!this.repo.getItem(task.itemId)) task.abort.abort();
    }
  }

  dispose(): void {
    this.closed = true;
    this.unregister();
    for (const task of this.processing.values()) task.abort.abort();
  }

  private startNext(): Promise<void> | undefined {
    if (this.closed) return;
    const tools = this.tools();
    if (!tools) return;
    const job = this.repo.getNextVideoRepair(this.preferredItemId);
    if (!job) return;

    const processing: ActiveRepair = {
      itemId: job.itemId, target: job.target, abort: new AbortController(), progress: { phase: 'preparing', percent: null },
    };
    this.repo.saveVideoRepair({ ...job, status: 'running', error: null });
    this.processing.set(job.itemId, processing);
    return this.run(job, tools, processing).catch((error) => {
      if (!this.closed) this.report(error);
    }).finally(() => {
      if (this.processing.get(job.itemId) === processing) this.processing.delete(job.itemId);
    });
  }

  private async run(job: NonNullable<ReturnType<Repository['getNextVideoRepair']>>, tools: VideoRepairTools, processing: ActiveRepair): Promise<void> {
    const signal = processing.abort.signal;
    let result = job;
    try {
      this.update(job.itemId);
      const item = this.repo.getItem(job.itemId);
      const source = item && this.repo.getSource(item.sourceId);
      if (!item || item.missing || !source?.enabled) throw new Error('此视频的片源已移除或停用');
      const progress = (update: VideoRepairProgress) => { processing.progress = update; };
      const cached = job.target === '2k' ? this.repo.listEpisodeRepairs(item.id)
        .find(({ target, status }) => target === '4k' && status === 'ready')?.video : null;
      let video = cached && existsSync(cached.path)
        ? await this.restore(tools, { url: cached.path, headers: {} }, job.target, this.directory(),
          item.id, item.section === 'anime', signal, progress, true).catch(() => {
            signal.throwIfAborted();
            return null;
          })
        : null;
      if (!video) {
        const media = await this.resolve(item, source, signal);
        signal.throwIfAborted();
        const tier = media.dimensions && resolutionLabel(media.dimensions);
        const native = tier === '4K' || (job.target === '2k' && tier === '2K');
        if (!native) video = await this.restore(tools, media, job.target, this.directory(),
          item.id, item.section === 'anime', signal, progress);
      }
      signal.throwIfAborted();
      result = { ...job, status: video ? 'ready' : 'native', video, error: null };
    } catch (error) {
      result = signal.aborted
        ? { ...job, status: 'queued', video: null, error: null }
        : { ...job, status: 'failed', video: null, error: error instanceof Error ? error.message : '视频修复失败' };
    }
    if (this.closed) return;
    if (result.status === 'queued') this.repo.saveVideoRepair(result);
    else this.repo.finishVideoRepair(result);
    this.processing.delete(job.itemId);
    this.update(job.itemId);
  }
}

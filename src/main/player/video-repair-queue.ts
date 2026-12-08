import { existsSync } from 'node:fs';
import type { MediaItem, StorageSource } from '../../shared/types';
import {
  VIDEO_REPAIR_TARGETS, type AutomaticVideoRepair, type VideoRepairOverview,
  type VideoRepairProgress, type VideoRepairTarget,
} from '../../shared/video-repair';
import type { Repository } from '../db';
import type { ResolvedMedia } from '../sources/types';
import { resolutionLabel, type VideoDimensions } from '../sources/stream-quality';
import { restoreVideo, type VideoRepairTools } from './video-repair';

const INITIAL_REPAIR_PRIORITY = 2;
const NEW_EPISODE_PRIORITY = 3;
const MANUAL_REPAIR_PRIORITY = 4;
const PLAYBACK_PRIORITY = 5;

export class VideoRepairQueue {
  private active: AbortController | undefined;
  private preferredItemId: string | undefined;
  private processing: {
    itemId: string;
    target: VideoRepairTarget;
    abort: AbortController;
    progress: VideoRepairProgress;
  } | undefined;
  private closed = false;

  constructor(
    private readonly repo: Repository,
    private readonly tools: () => VideoRepairTools | null,
    private readonly directory: () => string,
    private readonly resolve: (item: MediaItem, source: StorageSource, signal: AbortSignal) => Promise<ResolvedMedia & { dimensions?: VideoDimensions }>,
    private readonly update: (itemId: string) => void,
    private readonly report: (error: unknown) => void,
    private readonly restore = restoreVideo,

  ) {
    repo.recoverVideoRepairs();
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
    this.preferredItemId = item.id;
    if (current?.status === 'queued' || current?.status === 'running') {
      const processing = this.processing;
      if (processing && (processing.itemId !== item.id || processing.target !== '4k')) {
        processing.abort.abort();
      }
    }
    this.update(item.id);
    this.start();
  }

  private queueSeriesFrom(item: MediaItem, priority: number, retry: boolean) {
    this.repo.queueVideoRepair(item.id, '4k', { retry, priority, expandSeries: Boolean(item.seriesKey) });
    const job = this.repo.listVideoRepairs(item.id).find(({ target }) => target === '4k');
    if (job && job.status !== 'queued' && job.status !== 'running') this.repo.finishVideoRepair(job);
    return job;
  }

  getActiveRepair(): { itemId: string; target: VideoRepairTarget; progress: VideoRepairProgress } | undefined {
    const active = this.processing;
    return active && { itemId: active.itemId, target: active.target, progress: active.progress };
  }

  getProgress(item: MediaItem, target: VideoRepairTarget = '4k'): VideoRepairOverview {
    const episodes = this.repo.listVideoRepairEpisodes(item, target);
    const job = this.repo.listVideoRepairs(item.id).find((entry) => entry.target === target);
    const processing = this.processing;
    const activeEpisode = processing?.target === target
      ? episodes.find((episode) => episode.itemId === processing.itemId) ??
        (job && processing.itemId === item.id
          ? { itemId: item.id, season: item.season, episode: item.episode, status: job.status } : null)
      : null;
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
      runningTarget: processing?.target ?? null,
      current: job ? { target: job.target, status: job.status, error: job.error } : null,
      active: activeEpisode && processing ? { ...activeEpisode, progress: processing.progress } : null,
      series,
    };
  }

  private checkRepairFile(itemId: string, target: VideoRepairTarget): void {
    const existing = this.repo.listVideoRepairs(itemId).find((job) => job.target === target);
    if (existing?.status === 'ready' && (!existing.video || !existsSync(existing.video.path))) {
      this.repo.saveVideoRepair({ ...existing, status: 'failed', error: '修复文件已移除', video: null });
    }
  }

  start(): void {
    if (this.closed || this.active) return;
    const tools = this.tools();
    if (!tools || !this.repo.getNextVideoRepair(this.preferredItemId)) return;
    const task = new AbortController();
    this.active = task;
    void this.run(tools, task.signal).then(() => {
      this.active = undefined;
      this.start();
    }, (error) => {
      this.active = undefined;
      if (!task.signal.aborted) this.report(error);
    });
  }

  pauseRemovedWork(): void {
    const processing = this.processing;
    if (processing && !this.repo.getItem(processing.itemId)) processing.abort.abort();
  }

  dispose(): void {
    this.closed = true;
    this.active?.abort();
  }

  private async run(tools: VideoRepairTools, signal: AbortSignal): Promise<void> {
    let job;
    while (!signal.aborted && (job = this.repo.getNextVideoRepair(this.preferredItemId))) {
      const abort = new AbortController();
      const task = AbortSignal.any([signal, abort.signal]);
      const processing: NonNullable<VideoRepairQueue['processing']> = {
        itemId: job.itemId, target: job.target, abort, progress: { phase: 'preparing', percent: null },
      };
      this.processing = processing;
      this.repo.saveVideoRepair({ ...job, status: 'running', error: null });
      this.update(job.itemId);
      let result = job;
      try {
        const item = this.repo.getItem(job.itemId);
        const source = item && this.repo.getSource(item.sourceId);
        if (!item || item.missing || !source?.enabled) throw new Error('此视频的片源已移除或停用');
        const progress = (update: VideoRepairProgress) => { processing.progress = update; };
        const cached = job.target === '2k' ? this.repo.listVideoRepairs(item.id)
          .find(({ target, status }) => target === '4k' && status === 'ready')?.video : null;
        let video = cached && existsSync(cached.path)
          ? await this.restore(tools, { url: cached.path, headers: {} }, job.target, this.directory(),
            item.id, item.section === 'anime', task, progress, true).catch(() => {
              task.throwIfAborted();
              return null;
            })
          : null;
        if (!video) {
          const media = await this.resolve(item, source, task);
          task.throwIfAborted();
          const tier = media.dimensions && resolutionLabel(media.dimensions);
          const native = tier === '4K' || (job.target === '2k' && tier === '2K');
          if (!native) video = await this.restore(tools, media, job.target, this.directory(),
            item.id, item.section === 'anime', task, progress);
        }
        signal.throwIfAborted();
        result = { ...job, status: video ? 'ready' : 'native', video, error: null };
      } catch (error) {
        if (signal.aborted) return;
        result = abort.signal.aborted
          ? { ...job, status: 'queued', video: null, error: null }
          : { ...job, status: 'failed', video: null, error: error instanceof Error ? error.message : '视频修复失败' };
      } finally {
        this.processing = undefined;
      }
      if (result.status === 'queued') this.repo.saveVideoRepair(result);
      else this.repo.finishVideoRepair(result);
      this.update(job.itemId);
    }
  }
}

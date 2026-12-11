import type { Repository } from '../db';
import type { MediaItem, StorageSource } from '../../shared/types';
import { VodTaskPool } from '../vod-task-pool';
import { findNativeVodUpgrade, loadVodRouteLookup, OnlineVideoProvider, type VerifiedVodUpgrade } from './online-video';
import { resolutionLabel } from './stream-quality';

export const VOD_QUALITY_MAX_AGE = 24 * 60 * 60 * 1000;

type Store = Pick<Repository, 'getSource' | 'getItem' | 'listVodQualityItems' | 'saveVodQuality' | 'updateItemMeta'>;
type RouteLookup = ReturnType<typeof loadVodRouteLookup>;

interface SourceCheck {
  sourceId: string;
  urgent: boolean;
  controller: AbortController;
  signal: AbortSignal;
}

export class VodLibraryScraper {
  private readonly sources = new Set<string>();
  private readonly priority = new Map<string, string>();
  private readonly active = new Map<string, SourceCheck>();
  private readonly catalogues = new Map<string, { expires: number; routes: RouteLookup }>();
  private cycle = new AbortController();

  constructor(
    private readonly repo: Store,
    private readonly provider: (source: StorageSource) => OnlineVideoProvider | null,
    private readonly fetcher: typeof fetch,
    private readonly completed: (itemId: string, upgrade: VerifiedVodUpgrade | null) => void,
    private readonly reportError: (error: unknown) => void,
    private readonly pool = new VodTaskPool(),
  ) {
    this.pool.register(() => this.startNext());
  }

  enqueue(sourceId: string, itemId?: string): void {
    this.sources.add(sourceId);
    if (itemId) {
      this.priority.set(sourceId, itemId);
      const current = this.active.get(itemId);
      if (current && !current.signal.aborted) current.urgent = true;
      else if (this.pool.running >= this.pool.limit) {
        [...this.active.values()].find(({ urgent, signal }) => !urgent && !signal.aborted)?.controller.abort();
      }
    }
    this.pool.fill();
  }

  getWorkActivity(): { queuedSources: string[]; activeItemIds: string[] } {
    const queuedSources = new Set(this.sources);
    const activeItemIds = [];
    for (const [itemId, task] of this.active) {
      if (task.signal.aborted) continue;
      activeItemIds.push(itemId);
      queuedSources.add(task.sourceId);
    }
    return { queuedSources: [...queuedSources], activeItemIds };
  }

  cancel(): void {
    this.sources.clear();
    this.priority.clear();
    this.catalogues.clear();
    this.cycle.abort();
    this.cycle = new AbortController();
  }

  private startNext(): Promise<void> | undefined {
    const ordered = new Set([...this.priority.keys(), ...this.sources]);
    const retryBefore = Date.now() - VOD_QUALITY_MAX_AGE;
    for (const sourceId of ordered) {
      const selectedItem = this.priority.get(sourceId);
      this.priority.delete(sourceId);
      this.sources.delete(sourceId);

      const source = this.repo.getSource(sourceId);
      if (!source?.enabled || source.config.kind !== 'online') continue;
      const provider = this.provider(source);
      if (!provider) continue;
      const [item, next] = this.repo.listVodQualityItems(sourceId, retryBefore, selectedItem, [...this.active.keys()]);
      if (!item) {
        if ([...this.active.values()].some((check) => check.sourceId === sourceId)) this.sources.add(sourceId);
        continue;
      }
      if (next) this.sources.add(sourceId);
      const cycle = this.cycle.signal;
      const controller = new AbortController();
      const signal = AbortSignal.any([cycle, controller.signal]);
      this.active.set(item.id, { sourceId, urgent: item.id === selectedItem, controller, signal });
      return this.runCheck(source, provider, item, cycle, signal).finally(() => {
        this.active.delete(item.id);
        if (controller.signal.aborted && !cycle.aborted) this.sources.add(sourceId);
      });
    }
  }

  private async runCheck(
    source: StorageSource,
    provider: OnlineVideoProvider,
    item: MediaItem,
    cycle: AbortSignal,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      const reference = source.config.kind === 'online' ? source.config.vod : undefined;
      const upgrade = await this.scrapeItem(reference, provider, item, cycle, signal);
      signal.throwIfAborted();
      const current = this.repo.getItem(item.id);
      if (current && !current.missing && this.repo.getSource(source.id)?.enabled) {
        this.repo.saveVodQuality(item.id, upgrade);
        this.completed(item.id, upgrade);
      }
    } catch (error) {
      if (signal.aborted) return;
      this.reportError(error);
      this.repo.saveVodQuality(item.id, null);
    }
  }

  private async scrapeItem(
    reference: import('../../shared/vod-search').VodReference | undefined,
    provider: OnlineVideoProvider,
    item: MediaItem,
    cycle: AbortSignal,
    signal: AbortSignal,
  ): Promise<VerifiedVodUpgrade | null> {
    const probe = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
    const original = item.width && item.height ? { width: item.width, height: item.height }
      : (await provider.inspectOriginalRoute(item.path, probe))?.dimensions;
    signal.throwIfAborted();
    if (original && (!item.width || !item.height)) {
      this.repo.updateItemMeta(item.id, { ...original, resolution: resolutionLabel(original) });
    }
    if (original && resolutionLabel(original) === '4K') return null;

    const title = item.seriesTitle ?? item.title;
    const key = JSON.stringify([reference?.source, reference?.id, title]);
    let lookup = this.catalogues.get(key);
    if (!lookup || lookup.expires < Date.now()) {
      this.catalogues.delete(key);
      const oldest = this.catalogues.keys().next().value;
      if (this.catalogues.size >= 128 && oldest) this.catalogues.delete(oldest);
      const routeSignal = AbortSignal.any([cycle, AbortSignal.timeout(6500)]);
      lookup = { expires: Date.now() + 10 * 60 * 1000, routes: loadVodRouteLookup(title, reference, this.fetcher, routeSignal) };
      this.catalogues.set(key, lookup);
    }
    const routes = await lookup.routes;
    signal.throwIfAborted();
    const candidates = routes(item);
    return findNativeVodUpgrade(candidates, provider, original ?? { width: 0, height: 0 },
      AbortSignal.any([signal, AbortSignal.timeout(20_000)]));
  }
}

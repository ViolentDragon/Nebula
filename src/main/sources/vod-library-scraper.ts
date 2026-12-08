import { setTimeout as delay } from 'node:timers/promises';
import type { Repository } from '../db';
import type { MediaItem, StorageSource } from '../../shared/types';
import { findNativeVodUpgrade, loadVodRouteLookup, OnlineVideoProvider, type VerifiedVodUpgrade } from './online-video';
import { resolutionLabel } from './stream-quality';

export const VOD_QUALITY_MAX_AGE = 24 * 60 * 60 * 1000;

type Store = Pick<Repository, 'getSource' | 'getItem' | 'listVodQualityItems' | 'saveVodQuality' | 'updateItemMeta'>;
type RouteLookup = Awaited<ReturnType<typeof loadVodRouteLookup>>;

export class VodLibraryScraper {
  private readonly sources = new Set<string>();
  private readonly priority = new Map<string, string>();
  private active: AbortController | undefined;
  private probing: { sourceId: string; itemId: string; urgent: boolean; controller: AbortController } | undefined;

  constructor(
    private readonly repo: Store,
    private readonly provider: (source: StorageSource) => OnlineVideoProvider | null,
    private readonly fetcher: typeof fetch,
    private readonly completed: (itemId: string, upgrade: VerifiedVodUpgrade | null) => void,
    private readonly reportError: (error: unknown) => void,
  ) {}

  enqueue(sourceId: string, itemId?: string): void {
    this.sources.add(sourceId);
    if (itemId) {
      this.priority.set(sourceId, itemId);
      if (this.probing && !this.probing.urgent && this.probing.itemId !== itemId) {
        this.probing.controller.abort();
      }
    }
    this.start();
  }

  getWorkActivity(): { queuedSources: string[]; activeItemId?: string } {
    const current = this.probing?.controller.signal.aborted ? undefined : this.probing;
    const queuedSources = new Set(this.sources);
    if (current) queuedSources.add(current.sourceId);
    return { queuedSources: [...queuedSources], activeItemId: current?.itemId };
  }

  cancel(): void {
    this.sources.clear();
    this.priority.clear();
    this.active?.abort();
  }

  private start(): void {
    if (this.active || !this.sources.size) return;
    const task = new AbortController();
    this.active = task;
    void this.run(task.signal).catch((error) => {
      if (!task.signal.aborted) this.reportError(error);
    }).finally(() => {
      this.active = undefined;
      this.start();
    });
  }

  private async run(signal: AbortSignal): Promise<void> {
    const catalogues = new Map<string, { expires: number; routes: RouteLookup }>();
    const retryBefore = Date.now() - VOD_QUALITY_MAX_AGE;
    while (this.sources.size && !signal.aborted) {
      const urgent = this.priority.keys().next().value;
      const sourceId = urgent ?? this.sources.values().next().value!;
      const selectedItem = this.priority.get(sourceId);
      this.priority.delete(sourceId);
      this.sources.delete(sourceId);
      const source = this.repo.getSource(sourceId);
      if (!source?.enabled || source.config.kind !== 'online') continue;
      const provider = this.provider(source);
      if (!provider) continue;
      const items = this.repo.listVodQualityItems(sourceId, retryBefore, selectedItem);
      const item = items[0];
      if (!item) continue;

      const controller = new AbortController();
      this.probing = { sourceId, itemId: item.id, urgent: item.id === selectedItem, controller };
      const itemSignal = AbortSignal.any([signal, controller.signal]);
      try {
        const upgrade = await this.scrapeItem(source.config.vod, provider, item, catalogues, itemSignal);
        itemSignal.throwIfAborted();
        const current = this.repo.getItem(item.id);
        if (current && !current.missing && this.repo.getSource(sourceId)?.enabled) {
          this.repo.saveVodQuality(item.id, upgrade);
          this.completed(item.id, upgrade);
        }
      } catch (error) {
        if (signal.aborted) break;
        if (controller.signal.aborted) {
          this.sources.add(sourceId);
          continue;
        }
        this.reportError(error);
        this.repo.saveVodQuality(item.id, null);
      } finally {
        this.probing = undefined;
      }
      if (items.length > 1) this.sources.add(sourceId);
      if (!this.priority.size) await delay(300, undefined, { signal });
    }
  }

  private async scrapeItem(
    reference: import('../../shared/vod-search').VodReference | undefined,
    provider: OnlineVideoProvider,
    item: MediaItem,
    catalogues: Map<string, { expires: number; routes: RouteLookup }>,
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
    let lookup = catalogues.get(key);
    if (!lookup || lookup.expires < Date.now()) {
      const routeSignal = AbortSignal.any([signal, AbortSignal.timeout(6500)]);
      lookup = { expires: Date.now() + 10 * 60 * 1000, routes: await loadVodRouteLookup(title, reference, this.fetcher, routeSignal) };
      catalogues.set(key, lookup);
    }
    const candidates = lookup.routes(item);
    return findNativeVodUpgrade(candidates, provider, original ?? { width: 0, height: 0 },
      AbortSignal.any([signal, AbortSignal.timeout(20_000)]));
  }
}

import { isIP } from 'node:net';
import { splitM3uInfo } from '../../shared/live-streams';
import type { MediaItem, OnlineSourceConfig, OnlineVideoSection } from '../../shared/types';
import { VOD_SEARCH_SOURCES, type VodPlaybackSource, type VodReference, type VodSearchHit, type VodSearchResult } from '../../shared/vod-search';
import { parseMediaFile, seasonFromTitle } from '../scan/namer';
import { isNativeFullHd, listHlsVariants, mp4MetadataOffset, readMp4Dimensions, resolutionLabel, type HlsVariant, type VideoDimensions } from './stream-quality';
import { ProviderError, type ProviderTestResult, type RemoteEntry, type ResolvedMedia, type StorageProvider } from './types';

const PLAYLIST_LIMIT = 4 * 1024 * 1024;
const MANIFEST_LIMIT = 512 * 1024;
const MP4_PROBE_LIMIT = 128 * 1024;
export type OnlineStreamInspector = (media: ResolvedMedia, signal: AbortSignal) => Promise<VideoDimensions | null>;
export const ONLINE_VIDEO_EXTENSIONS = new Set(['m3u8', 'mp4', 'm4v', 'mov', 'webm', 'mkv', 'ts', 'mpd']);

function onlineUrl(value: string, base?: URL): URL | null {
  const url = URL.parse(value, base?.href);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.href.length > 4096) return null;
  const host = url.hostname.replace(/\.$/, '');
  if (!host.includes('.') || isIP(host) || /\.(?:localhost|local|internal|test)$/.test(host)) return null;
  return url;
}

export function normalizeOnlineSourceUrl(value: string): string {
  const url = onlineUrl(value.trim());
  if (!url) throw new ProviderError('请输入公开的 HTTPS 片源地址');
  url.hash = '';
  if (url.hostname === 'github.com') {
    const match = url.pathname.match(/^\/([^/]+)\/([^/]+)\/(?:blob|raw)\/(.+)$/);
    if (!match) throw new ProviderError('请粘贴 GitHub 上 M3U 文件的链接');
    return 'https://raw.githubusercontent.com/' + match.slice(1).join('/');
  }
  return url.href;
}

function mediaExt(url: URL): string | null {
  const ext = url.pathname.split('/').at(-1)?.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
  if (ext && ONLINE_VIDEO_EXTENSIONS.has(ext)) return ext;
  return url.pathname.toLowerCase().endsWith('.m3u8/') ? 'm3u8' : null;
}

function sectionFromGroup(group: string, type: string | undefined): OnlineVideoSection | undefined {
  if (/(动画|動漫|动漫|番剧|anime|animation|cartoon)/i.test(group)) return 'anime';
  if (type === 'series' || /^(电视剧|电视節目|剧集|series\b|tv\b)/i.test(group.trim())) return 'tv';
  if (type === 'movie') return 'movie';
  return undefined;
}

function safeName(value: string): string {
  return value.trim().replace(/[\/\\\u0000-\u001f]+/g, ' ').trim().slice(0, 240);
}

function mediaEntry(
  url: URL, title: string, section?: OnlineVideoSection,
  metadata: { poster?: string; overview?: string; durationSec?: number; publishedAt?: number; alternatives?: string[] } = {},
  ext = mediaExt(url),
): RemoteEntry | null {
  const name = safeName(title);
  return ext && name ? {
    path: url.href, name: name + '.' + ext, isDir: false, size: 0, mtime: metadata.publishedAt ?? 0,
    onlineVideo: { section, ...metadata },
  } : null;
}

function attributesOf(text: string): Record<string, string> {
  return Object.fromEntries([...text.matchAll(/([\w-]+)="([^"]*)"/g)]
    .map((match) => [match[1]!.toLowerCase(), match[2]!]));
}

export function parseOnlinePlaylist(text: string, base: URL, config: OnlineSourceConfig, name: string): RemoteEntry[] {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (!/^#EXTM3U(?:\s|$)/.test(lines[0]?.trim() ?? '')) {
    throw new ProviderError('地址返回的内容不是 M3U 或 HLS 播放列表');
  }
  if (lines.some((line) => /^#EXT-X-(?:STREAM-INF:|I-FRAME-STREAM-INF:|TARGETDURATION:|MEDIA-SEQUENCE:|ENDLIST\s*$)/.test(line.trim()))) {
    if (config.vodOnly) return [];
    const entry = mediaEntry(base, name, config.section, {}, 'm3u8');
    return entry ? [entry] : [];
  }

  const entries = new Map<string, RemoteEntry>();
  let info: ReturnType<typeof splitM3uInfo> = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.length > 4096 || !line) continue;
    if (line.startsWith('#EXTINF:')) {
      info = splitM3uInfo(line);
      continue;
    }
    if (line.startsWith('#')) continue;
    const attributes = attributesOf(info?.metadata ?? '');
    const duration = Number.parseFloat(info?.metadata ?? '');
    const displayTitle = info?.title || attributes['tvg-name'];
    info = null;
    const url = onlineUrl(line, base);
    if (!url) continue;
    const type = (attributes['tvg-type'] ?? attributes['x-type'])?.toLowerCase();
    const group = attributes['group-title'] ?? '';
    if (config.vodOnly && (
      type === 'live' || type === 'radio' || /^(?:live\b|radio\b|直播|电台)/i.test(group.trim())
      || (mediaExt(url) === 'm3u8' && !(duration > 0) && type !== 'movie' && type !== 'series' && !/^(?:series|movies?|动画|番剧)\b/i.test(group.trim()))
    )) continue;
    let title = displayTitle || url.pathname.split('/').at(-1)?.replace(/\.[^.]+$/, '') || '';
    const seriesName = attributes['series-name'];
    const episode = attributes['episode'];
    if (seriesName && episode && /^\d{1,4}$/.test(episode) && !/\bS\d+E\d+\b/i.test(title)) {
      const season = attributes['season'] ?? '1';
      if (/^\d{1,3}$/.test(season)) title = seriesName + ' S' + season.padStart(2, '0') + 'E' + episode.padStart(2, '0');
    }
    const section = config.section ?? sectionFromGroup(group, type);
    const poster = attributes['tvg-logo'];
    const entry = mediaEntry(url, title, section, {
      poster: poster ? onlineUrl(poster, base)?.href : undefined,
      durationSec: duration > 0 ? duration : undefined,
    });
    if (entry && !entries.has(entry.path)) entries.set(entry.path, entry);
  }
  return [...entries.values()];
}

interface RecentProgramme {
  title?: string;
  description?: string;
  timestamp?: number;
  duration?: number;
  url_video_hd?: string;
  url_video?: string;
  url_video_low?: string;
}

async function fetchOnline(url: URL, request: RequestInit, fetcher: typeof fetch): Promise<Response> {
  for (let redirects = 0; redirects <= 4; redirects++) {
    const response = await fetcher(url, { ...request, redirect: 'manual' });
    if (response.ok) return response;
    await response.body?.cancel();
    const location = response.headers.get('location');
    const next = location && [301, 302, 303, 307, 308].includes(response.status) ? onlineUrl(location, url) : null;
    if (!next || (request.method === 'POST' && ![307, 308].includes(response.status))) {
      throw new ProviderError('片源返回 HTTP ' + response.status, response.status);
    }
    url = next;
  }
  throw new ProviderError('片源重定向次数过多');
}

async function readLimited(response: Response, max: number, truncate = false): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const data: Buffer[] = [];
  let size = 0;
  try {
    while (size < max) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(data, size);
      const chunk = value.subarray(0, max - size);
      data.push(Buffer.from(chunk));
      size += chunk.byteLength;
    }
    if (truncate) return Buffer.concat(data, size);
    throw new ProviderError('片源清单过大');
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

const VOD_APIS = new Map(VOD_SEARCH_SOURCES.map((source) => [source.id, source]));

interface VodRecord {
  vod_id?: unknown;
  vod_name?: unknown;
  vod_sub?: unknown;
  type_name?: unknown;
  vod_class?: unknown;
  vod_year?: unknown;
  vod_remarks?: unknown;
  vod_pic?: unknown;
  vod_content?: unknown;
  vod_play_url?: unknown;
  vod_time?: unknown;
}

function vodText(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? value.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLength) : '';
}

function vodSection(record: VodRecord, source: string, count = 1): OnlineVideoSection {
  const category = vodText(record.type_name, 120) + ' ' + vodText(record.vod_class, 120);
  if (/动漫|動漫|动画|動畫|番剧|ANIME/i.test(category)) return 'anime';
  if (/电影|電影|MOVIE|(?:科幻|动作|喜剧|爱情|战争|剧情|动画|恐怖|纪录|悬疑)片/i.test(category)) return 'movie';
  if (/剧|劇|综艺|綜藝|连续|連續|SERIES|TV/i.test(category)) return 'tv';
  if (!category.trim() && VOD_APIS.get(source)?.anime) return 'anime';
  return count > 1 ? 'tv' : 'movie';
}

function vodId(value: unknown): string | null {
  const id = typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value)) ? String(value) : '';
  return /^\d{1,16}$/.test(id) ? id : null;
}

function vodApiUrl(source: string, filter: { id: string } | { keyword: string }): URL {
  const api = VOD_APIS.get(source);
  if (!api) throw new ProviderError('未知的在线点播片源');
  const address = new URL(api.url);
  address.searchParams.set('ac', 'videolist');
  if ('id' in filter) {
    const id = vodId(filter.id);
    if (!id) throw new ProviderError('在线作品编号无效');
    address.searchParams.set('ids', id);
  } else {
    address.searchParams.set('wd', filter.keyword);
  }
  return address;
}

export function vodCatalogUrl(reference: VodReference): string {
  return vodApiUrl(reference?.source, { id: reference?.id }).href;
}

async function readVodCatalog(address: URL, request: RequestInit, fetcher: typeof fetch): Promise<VodRecord[]> {
  const fetchDirectory = () => fetcher(address, { ...request, redirect: 'error' });
  const response = await fetchDirectory().catch(() => {
    request.signal?.throwIfAborted();
    return fetchDirectory();
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new ProviderError('点播片源返回 HTTP ' + response.status, response.status);
  }
  const data = JSON.parse((await readLimited(response, PLAYLIST_LIMIT)).toString('utf8')) as { list?: unknown };
  if (!Array.isArray(data?.list)) throw new ProviderError('点播片源返回的目录格式无效');
  return data.list.filter((value): value is VodRecord => value !== null && typeof value === 'object');
}

function vodSearchKey(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
}

export async function searchVodTitles(keyword: unknown, fetcher: typeof fetch = fetch): Promise<VodSearchResult> {
  if (typeof keyword !== 'string' || !keyword.trim() || keyword.length > 100) throw new ProviderError('请输入 1 到 100 个字符的片名');
  const search = keyword.trim();
  const searchKey = vodSearchKey(search);
  const sources = await Promise.allSettled(Array.from(VOD_APIS, async ([source, api]) => {
    const records = await readVodCatalog(vodApiUrl(source, { keyword: search }), { signal: AbortSignal.timeout(6500) }, fetcher);
    const hits = new Map<string, VodSearchHit>();
    for (const record of records) {
      const title = vodText(record.vod_name, 200);
      const id = vodId(record.vod_id);
      const searchable = vodSearchKey(title + ' ' + vodText(record.vod_sub, 200));
      if (!id || !title || !searchable.includes(searchKey) || typeof record.vod_play_url !== 'string') continue;
      const count = Math.max(0, ...vodLines(record.vod_play_url).map((line) => line.length));
      if (!count) continue;
      hits.set(id, {
        source, id, title, section: vodSection(record, source, count), sourceName: api.name,
        year: vodText(record.vod_year, 12), status: vodText(record.vod_remarks, 70),
      });
    }
    return [...hits.values()].sort((a, b) => Number(vodSearchKey(b.title) === searchKey) - Number(vodSearchKey(a.title) === searchKey)).slice(0, 15);
  }));
  const hits = sources.flatMap((source) => source.status === 'fulfilled' ? source.value : []);
  hits.sort((a, b) => Number(vodSearchKey(b.title) === searchKey) - Number(vodSearchKey(a.title) === searchKey));
  return { hits, unavailable: sources.filter((source) => source.status === 'rejected').length };
}

function vodLines(value: string): Array<Array<{ label: string; url: URL }>> {
  return value.split('$$$').map((line) => line.split('#').flatMap((part) => {
    const separator = part.indexOf('$');
    const label = separator < 0 ? '' : part.slice(0, separator).trim();
    const url = onlineUrl(part.slice(separator + 1).trim());
    return url && mediaExt(url) ? [{ label, url }] : [];
  }));
}

function catalogEntries(records: VodRecord[], reference: VodReference): RemoteEntry[] {
  const record = records.find((item) => vodId(item.vod_id) === reference.id);
  const title = vodText(record?.vod_name, 200);
  if (!record || !title || typeof record.vod_play_url !== 'string') return [];

  const lines = vodLines(record.vod_play_url);
  const line = lines.sort((a, b) => b.length - a.length)[0] ?? [];
  const section = vodSection(record, reference.source, line.length);
  const poster = typeof record.vod_pic === 'string' ? onlineUrl(record.vod_pic)?.href : undefined;
  const metadata = { poster, overview: vodText(record.vod_content, 1200) || undefined };
  const normalizedTitle = title.normalize('NFKC');
  const titleSeason = seasonFromTitle(normalizedTitle).season ?? 1;
  const episodeLabel = (label: string): string | null => {
    const seasonEpisode = label.match(/^S(\d{1,3})E(\d{1,4})(?!\d)/i);
    const episode = seasonEpisode?.[2] ?? label.match(/^(?:第\s*|EP\s*)?(\d{1,4})(?=\s*(?:[集话話期]|$))/i)?.[1];
    if (!episode) return null;
    return normalizedTitle + ' S' + String(seasonEpisode ? Number(seasonEpisode[1]) : titleSeason).padStart(2, '0') +
      'E' + String(Number(episode)).padStart(2, '0');
  };
  const entries = new Map<string, URL[]>();
  const add = (label: string, url: URL) => {
    const choices = entries.get(label) ?? [];
    if (!choices.some((choice) => choice.href === url.href)) choices.push(url);
    entries.set(label, choices);
  };
  const hasNumberedEpisodes = lines.some((episodes) => episodes.some(({ label }) => episodeLabel(label) !== null));
  if (section === 'movie' || (section === 'anime' && line.length === 1 && !hasNumberedEpisodes)) {
    for (const { label, url } of lines.flat()) {
      if (!/预告|預告|花絮|trailer/i.test(label)) add(title, url);
    }
  } else {
    for (const episodes of lines) {
      for (const [index, { label, url }] of episodes.entries()) {
        if (/预告|預告|花絮|trailer/i.test(label)) continue;
        const name = episodeLabel(label) ?? (!hasNumberedEpisodes ? episodeLabel(String(index + 1)) : null);
        if (name) add(name, url);
      }
    }
  }
  return [...entries].flatMap(([label, [first, ...choices]]) => {
    const entry = first && mediaEntry(first, label, section, { ...metadata, alternatives: choices.map((url) => url.href) });
    return entry ? [entry] : [];
  });
}

export interface VodRouteCandidate extends VodPlaybackSource {
  paths: string[];
  confirmedEdition?: boolean;
}

export interface VerifiedVodStream {
  media: ResolvedMedia;
  dimensions: VideoDimensions;
}

export interface VerifiedVodUpgrade extends VerifiedVodStream {
  route: VodRouteCandidate;
}

export async function findNativeVodUpgrade(
  routes: readonly VodRouteCandidate[],
  provider: Pick<OnlineVideoProvider, 'resolveHdRoute'>,
  original: VideoDimensions,
  signal: AbortSignal,
): Promise<VerifiedVodUpgrade | null> {
  const candidates = routes.filter((route) => route.confirmedEdition);
  if (signal.aborted || !candidates.length) return null;

  const stop = new AbortController();
  const probeSignal = AbortSignal.any([signal, stop.signal]);
  let cursor = 0;
  let best: { upgrade: VerifiedVodUpgrade; pixels: number; index: number } | undefined;
  const worker = async () => {
    while (!probeSignal.aborted && cursor < candidates.length) {
      const index = cursor++;
      const route = candidates[index]!;
      const stream = await provider.resolveHdRoute(route.paths, original, probeSignal).catch(() => null);
      if (!stream || probeSignal.aborted) continue;
      const upgrade = { ...stream, route };
      const pixels = stream.dimensions.width * stream.dimensions.height;
      if (!best || pixels > best.pixels || (pixels === best.pixels && index < best.index)) {
        best = { upgrade, pixels, index };
      }
      if (resolutionLabel(stream.dimensions) === '4K') {
        best = { upgrade, pixels, index };
        stop.abort();
      }
    }
  };

  const cancelled = new Promise<void>((resolve) =>
    probeSignal.addEventListener('abort', () => resolve(), { once: true }));
  try {
    await Promise.race([cancelled, Promise.all(Array.from({ length: Math.min(3, candidates.length) }, worker))]);
    return best?.upgrade ?? null;
  } finally {
    stop.abort();
  }
}

export function vodSourceName(reference: VodReference | undefined): string | null {
  return reference ? VOD_APIS.get(reference.source)?.name ?? null : null;
}

function recordYear(record: VodRecord | undefined): number | null {
  const value = String(record?.vod_year ?? '').trim();
  return /^(?:18|19|20|21)\d{2}$/.test(value) ? Number(value) : null;
}

type VodRouteItem = Pick<MediaItem, 'path' | 'title' | 'seriesTitle' | 'section' | 'year' | 'season' | 'episode' | 'episodeEnd'>;

export async function findVodPlaybackRoutes(
  item: VodRouteItem,
  reference: VodReference | undefined,
  fetcher: typeof fetch = fetch,
  signal = AbortSignal.timeout(6500),
): Promise<VodRouteCandidate[]> {
  const lookup = await loadVodRouteLookup(item.seriesTitle ?? item.title, reference, fetcher, signal);
  return lookup(item);
}

export async function loadVodRouteLookup(
  keyword: string,
  reference: VodReference | undefined,
  fetcher: typeof fetch = fetch,
  signal = AbortSignal.timeout(6500),
): Promise<(item: VodRouteItem) => VodRouteCandidate[]> {
  const animeEditionSuffix = /\s*3D(?:动漫|動畫|动画)版$/i;
  const baseKeyword = keyword.replace(animeEditionSuffix, '').trim() || keyword;
  const directories = await Promise.all(Array.from(VOD_APIS, async ([source, api]) => {
    let records: VodRecord[] = [];
    if (reference?.source === source) {
      const detailSignal = AbortSignal.any([signal, AbortSignal.timeout(3500)]);
      records = await readVodCatalog(vodApiUrl(source, { id: reference.id }), { signal: detailSignal }, fetcher).catch(() => []);
    }
    if (!records.some((record) => vodId(record.vod_id) === reference?.id) && !signal.aborted) {
      records = await readVodCatalog(vodApiUrl(source, { keyword: baseKeyword }), { signal }, fetcher).catch(() => []);
    }
    return { source, name: api.name, records };
  }));
  const original = directories.find(({ source }) => source === reference?.source)?.records.find((record) => vodId(record.vod_id) === reference?.id);
  const originalTitle = vodText(original?.vod_name, 200) || keyword;
  const catalogues = new Map<VodRecord, RemoteEntry[]>();
  return (item) => {
    const year = recordYear(original) ?? item.year;
    const section = original ? vodSection(original, reference!.source, item.episode === null ? 1 : 2) : item.section;
    const normalizeTitle = (title: string) => vodSearchKey(section === 'anime'
      ? title.replace(animeEditionSuffix, '') : title);
    const titleKey = normalizeTitle(originalTitle);
    const yearVotes = new Map<number, Set<string>>();
    if (!year) for (const directory of directories) {
      for (const record of directory.records) {
        const released = recordYear(record);
        if (!released || normalizeTitle(vodText(record.vod_name, 200)) !== titleKey) continue;
        const providers = yearVotes.get(released) ?? new Set<string>();
        providers.add(directory.source);
        yearVotes.set(released, providers);
      }
    }
    const inferred = [...yearVotes.entries()][0];
    const confirmedYear = year ?? (yearVotes.size === 1 && inferred && inferred[1].size >= 2 ? inferred[0] : null);
    const usedPaths = new Set([item.path]);

    return directories.flatMap(({ source, name, records }) => {
    const sameSource = source === reference?.source;
    const matching = records.filter((record) => {
      const id = vodId(record.vod_id);
      if (!id) return false;
      if (sameSource) return id === reference.id;
      const matchYear = recordYear(record);
      const title = vodText(record.vod_name, 200);
      return normalizeTitle(title) === titleKey && (!confirmedYear || !matchYear || matchYear === confirmedYear);
    });
    const matches = matching.flatMap((record) => {
      const id = vodId(record.vod_id)!;
      let entries = catalogues.get(record);
      if (!entries) {
        entries = catalogEntries([record], { source, id });
        catalogues.set(record, entries);
      }
      const entry = entries.find((entry) => {
        if (sameSource && (entry.path === item.path || entry.onlineVideo?.alternatives?.includes(item.path))) return true;
        if (entry.onlineVideo?.section !== section) return false;
        const parsed = parseMediaFile({ fullPath: entry.name, fileName: entry.name, sectionHint: entry.onlineVideo.section });
        return parsed.episode === item.episode &&
          (item.episode === null || ((parsed.season ?? 1) === (item.season ?? 1) &&
            (parsed.episodeEnd ?? parsed.episode) === (item.episodeEnd ?? item.episode)));
      });
      return entry ? [{ id, entry, exactYear: confirmedYear !== null && recordYear(record) === confirmedYear }] : [];
    });
    const editions = matches.some(({ exactYear }) => exactYear) ? matches.filter(({ exactYear }) => exactYear) : matches;
    if (editions.length !== 1) return [];
    const { id, entry, exactYear } = editions[0]!;
    const paths = [entry.path, ...(entry.onlineVideo?.alternatives ?? [])].filter((path) => {
      if (usedPaths.has(path)) return false;
      usedPaths.add(path);
      return true;
    });
    return paths.length ? [{
      id: source + ':' + id, name: sameSource ? name + ' · 备用线路' : name, paths,
      confirmedEdition: sameSource || exactYear,
    }] : [];
    });
  };
}

export class OnlineVideoProvider implements StorageProvider {
  readonly kind = 'online';

  constructor(
    private readonly config: OnlineSourceConfig,
    private readonly name: string,
    private readonly fetcher: typeof fetch = fetch,
    private readonly inspectStream?: OnlineStreamInspector,
  ) {}

  async test(): Promise<ProviderTestResult> {
    try {
      const entries = await this.list('/');
      return { ok: true, message: '在线片源可读取，找到 ' + entries.length + ' 个视频', entryCount: entries.length };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  async list(dirPath: string, signal?: AbortSignal): Promise<RemoteEntry[]> {
    if (dirPath !== '/' && dirPath !== '') return [];
    const address = new URL(normalizeOnlineSourceUrl(this.config.url));
    const deadline = AbortSignal.timeout(16000);
    const request: RequestInit = { signal: signal ? AbortSignal.any([signal, deadline]) : deadline };
    if (this.config.vod) {
      const reference = this.config.vod;
      const catalog = new URL(vodCatalogUrl(reference));
      let detailError: unknown;
      try {
        const detailDeadline = AbortSignal.timeout(6500);
        const detailSignal = request.signal ? AbortSignal.any([request.signal, detailDeadline]) : detailDeadline;
        const entries = catalogEntries(await readVodCatalog(catalog, { ...request, signal: detailSignal }, this.fetcher), reference);
        if (entries.length) return entries;
      } catch (error) {
        request.signal?.throwIfAborted();
        detailError = error;
      }

      const title = this.name.trim();
      if (title && title.length <= 200) {
        const search = vodApiUrl(reference.source, { keyword: title });
        try {
          const entries = catalogEntries(await readVodCatalog(search, request, this.fetcher), reference);
          if (entries.length) return entries;
        } catch (error) {
          request.signal?.throwIfAborted();
          detailError ??= error;
        }
      }
      if (detailError) throw new ProviderError('分集清单读取失败：' + (detailError instanceof Error ? detailError.message : String(detailError)));
      throw new ProviderError('该作品暂无可播放的分集');
    }
    if (this.config.query) {
      if (address.href !== 'https://mediathekviewweb.de/api/query') throw new ProviderError('近期节目接口无效');
      request.method = 'POST';
      request.headers = { 'Content-Type': 'application/json' };
      request.body = JSON.stringify({
        queries: [{ fields: ['topic'], query: this.config.query }],
        sortBy: 'timestamp', sortOrder: 'desc', future: false, offset: 0, size: 50, duration_min: 1200,
      });
    }
    const response = await fetchOnline(address, request, this.fetcher);
    const body = (await readLimited(response, PLAYLIST_LIMIT)).toString('utf8');
    const finalUrl = onlineUrl(response.url, address) ?? address;
    let entries: RemoteEntry[];
    if (this.config.query) {
      const result = (JSON.parse(body) as { result?: { results?: RecentProgramme[] } }).result?.results;
      if (!Array.isArray(result)) throw new ProviderError('近期节目目录格式无效');
      entries = result.flatMap((item) => {
        if (!item || typeof item.title !== 'string') return [];
        const variants = [item.url_video_hd, item.url_video, item.url_video_low];
        const url = variants.map((value) => typeof value === 'string' ? onlineUrl(value) : null)
          .find((value) => value && mediaExt(value));
        const entry = url && mediaEntry(url, item.title, this.config.section, {
          durationSec: item.duration,
          overview: typeof item.description === 'string' ? item.description.slice(0, 2000) : undefined,
          publishedAt: item.timestamp && Number.isFinite(item.timestamp) ? item.timestamp * 1000 : undefined,
        });
        return entry ? [entry] : [];
      });
      entries = [...new Map(entries.map((entry) => [entry.path, entry])).values()];
    } else {
      entries = parseOnlinePlaylist(body, finalUrl, this.config, this.name);
    }
    if (!entries.length) throw new ProviderError('在线片源里没有可导入的视频');
    return entries;
  }

  private async hlsVariants(url: URL, signal: AbortSignal): Promise<HlsVariant[]> {
    const response = await fetchOnline(url, { signal }, this.fetcher);
    const text = (await readLimited(response, MANIFEST_LIMIT)).toString('utf8');
    const base = onlineUrl(response.url, url) ?? url;
    return listHlsVariants(text, (value) => onlineUrl(value, base));
  }

  private async playCandidates(url: URL, signal: AbortSignal): Promise<ResolvedMedia[]> {
    const original: ResolvedMedia = { url: url.href, headers: {} };
    if (mediaExt(url) !== 'm3u8') return [original];
    const manifestSignal = AbortSignal.any([signal, AbortSignal.timeout(3500)]);
    const variants = await this.hlsVariants(url, manifestSignal).catch(() => []);
    const candidates = variants.map((variant) => variant.usesMaster
      ? { ...original, hlsBitrate: variant.bitrate || undefined }
      : { url: variant.url, headers: {} });
    return [...candidates, original];
  }

  private async *routeCandidates(paths: readonly string[], signal: AbortSignal): AsyncIterable<ResolvedMedia> {
    const checked = new Set<string>();
    for (const path of paths) {
      if (signal.aborted) return;
      const url = onlineUrl(path);
      if (!url) continue;
      for (const media of await this.playCandidates(url, signal)) {
        if (signal.aborted) return;
        const key = JSON.stringify([media.url, media.hlsBitrate]);
        if (checked.has(key)) continue;
        checked.add(key);
        yield media;
      }
    }
  }

  async resolvePlayableRoute(paths: readonly string[], signal: AbortSignal): Promise<ResolvedMedia | null> {
    for await (const media of this.routeCandidates(paths, signal)) {
      if (!this.inspectStream || await this.inspectStream(media, signal)) return media;
    }
    return null;
  }

  async inspectOriginalRoute(path: string, signal: AbortSignal): Promise<VerifiedVodStream | null> {
    if (!this.inspectStream) return null;
    for await (const media of this.routeCandidates([path], signal)) {
      const dimensions = await this.inspectStream(media, signal);
      if (dimensions) return { media, dimensions };
    }
    return null;
  }

  async resolveHdRoute(
    paths: readonly string[],
    original: VideoDimensions,
    signal: AbortSignal,
  ): Promise<VerifiedVodStream | null> {
    if (!this.inspectStream) return null;
    let best: VerifiedVodStream | null = null;
    let pixels = original.width * original.height;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(7200)]);
    for await (const media of this.routeCandidates(paths.slice(0, 3), deadline)) {
      const dimensions = await this.inspectStream(media, AbortSignal.any([deadline, AbortSignal.timeout(3600)]));
      if (!dimensions || !isNativeFullHd(dimensions) || dimensions.width * dimensions.height <= pixels) continue;
      best = { media, dimensions };
      pixels = dimensions.width * dimensions.height;
      if (Math.max(dimensions.width, dimensions.height) >= 3840) break;
    }
    return best;
  }

  async probeVideo(path: string, signal: AbortSignal): Promise<VideoDimensions | null> {
    const url = onlineUrl(path);
    if (!url) return null;
    signal = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
    const ext = mediaExt(url);
    try {
      if (ext === 'm3u8') return (await this.hlsVariants(url, signal))[0] ?? null;
      if (ext !== 'mp4' && ext !== 'm4v' && ext !== 'mov') return null;
      const first = await fetchOnline(url, { signal, headers: { Range: 'bytes=0-' + (MP4_PROBE_LIMIT - 1) } }, this.fetcher);
      const prefix = await readLimited(first, MP4_PROBE_LIMIT, true);
      const dimensions = readMp4Dimensions(prefix);
      if (dimensions || first.status !== 206) return dimensions;
      const total = Number(first.headers.get('content-range')?.split('/').at(-1));
      if (!Number.isSafeInteger(total) || total <= prefix.length) return null;
      const offset = mp4MetadataOffset(prefix, total);
      const range = offset === null ? 'bytes=-' + MP4_PROBE_LIMIT : 'bytes=' + offset + '-' + (offset + MP4_PROBE_LIMIT - 1);
      const last = await fetchOnline(url, { signal, headers: { Range: range } }, this.fetcher);
      if (last.status === 206) return readMp4Dimensions(await readLimited(last, MP4_PROBE_LIMIT, true), offset === null);
      await last.body?.cancel();
    } catch {
      // A failed inspection does not make an otherwise playable item disappear.
    }
    return null;
  }

  async resolvePlayUrl(path: string): Promise<ResolvedMedia> {
    const url = onlineUrl(path);
    if (!url) throw new ProviderError('在线视频地址无效');
    const candidates = await this.playCandidates(url, AbortSignal.timeout(3500));
    return candidates[0]!;
  }
}

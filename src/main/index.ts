import { normalizeLiveUrl } from '../shared/live-streams';
import { findNativeVodUpgrade, findVodPlaybackRoutes, normalizeOnlineSourceUrl, OnlineVideoProvider, searchVodTitles, vodCatalogUrl, vodSourceName, type VodRouteCandidate, type VerifiedVodUpgrade } from './sources/online-video';
import type { VodPlaybackSources, VodQualityProgress, VodReference, VodSelection, VodSwitchProgress } from '../shared/vod-search';
import { importOnlineSources } from './sources/online-import';
import { ONLINE_VIDEO_EXTENSIONS, type OnlineImportRequest } from '../shared/online-sources';
import type { ResolvedMedia } from './sources/types';
import { app, BrowserWindow, ipcMain, Menu, nativeImage, net, Notification, screen, shell } from 'electron';
import { join, dirname } from 'node:path';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { initLogger, log } from './logger';
import { IPC, type LocalPathMode, type Rpc } from '../shared/ipc-contract';
import { listLocalPaths } from './local-paths';
import { loadLibraryMenuOrder, saveLibraryMenuOrder } from './library-menu';
import { loadUserProfile, saveUserProfile, USER_PROFILE_KEY } from './user-profile';
import { DEFAULT_PLAYER_CONFIG } from '../shared/types';
import type {
  AliyunSourceConfig,
  AppSettings,
  BrowseQuery,
  Genre,
  MediaItem,
  PlayerState,
  PlaybackTarget,
  ScanProgress,
  ScanScope,
  ScanSummary,
  SourceConfig,
  SourceKind,
  StorageSource,
  VideoSurfaceBounds,
} from '../shared/types';
import { createRepository, type Repository } from './db';
import { createFavorites, sourcesDueForRefresh } from './favorites';
import { FAVORITE_REFRESH_INTERVAL, type FavoriteAction } from '../shared/favorites';
import { sourceId as newSourceId } from './db/ids';
import { checkForUpdate, UPDATE_REPO } from './updater';
import { createProvider } from './sources/registry';
import { getDriveInfo, refreshToken, type AliyunToken, type DriveInfo } from './sources/aliyun-auth';
import { decryptSecret, encryptSecret } from './sources/secrets';
import { createTmdbClient, normalizeTmdbCredential, TMDB_CREDENTIAL_KEY } from './metadata/tmdb';
import { TmdbSync } from './metadata/sync';
import { MobileSync } from './mobile-sync';
import type { TmdbStatus } from '../shared/tmdb';
import { createAliyunQrLogin } from './sources/aliyun-qr';
import { parentOf, type StorageProvider } from './sources/types';
import { scanSource } from './scan/scanner';
import { listSourceDirectory, validateScanScope } from './scan/scope';
import { AUDIO_EXTS, IMAGE_EXTS, SUBTITLE_EXTS, VIDEO_EXTS, seasonFromTitle } from './scan/namer';
import { locateMpv } from './player/locate';
import { detectExternalPlayers, migrateLegacyCommand, resolveExternalLaunch, splitArgs } from './player/external';
import { MpvController } from './player/mpv';
import { VideoRepairQueue } from './player/video-repair-queue';
import { VodTaskPool } from './vod-task-pool';
import { DEFAULT_AUTOMATIC_VIDEO_REPAIR, repairSourceId, VIDEO_REPAIR_TARGETS, type VideoRepairTarget, type VodWorkOverviewState } from '../shared/video-repair';
import { bundledAnime4kShader, disposeAnime4kShader } from './player/anime4k';
import type { PlaybackShortcut } from '../shared/playback-shortcuts';
import { WindowsVideoSurface } from './player/windows-video-surface';
import { captureFirstVisibleFrame } from './player/cover';
import { inspectVideoStream } from './player/probe';
import { VodLibraryScraper, VOD_QUALITY_MAX_AGE } from './sources/vod-library-scraper';
import { resolutionLabel, type VideoDimensions } from './sources/stream-quality';
import { VIDEO_ENHANCEMENT_MODES, type VideoEnhancementMode } from '../shared/types';

let win: BrowserWindow | null = null;
let startupError: string | undefined;
let repo: Repository;
let favorites: ReturnType<typeof createFavorites>;
let settings: AppSettings;
let tmdbSync: TmdbSync;
let mobileSync: MobileSync;
let tmdbCredential = '';
let checkingTmdbCredential = false;
let controller: MpvController | null = null;
let videoSurface: WindowsVideoSurface | null = null;
let videoBounds: VideoSurfaceBounds | null = null;
let fullscreenOverlayTop: number | null = null;
let playRequest = 0;
let pendingVodSwitch: AbortController | undefined;
interface VodPlaybackSession {
  request: number;
  item: MediaItem;
  reference?: VodReference;
  currentId: string;
  routes: VodRouteCandidate[];
  verifiedRoutes: Map<string, ResolvedMedia>;
  cancel: AbortController;
  scrape: AbortController;
  scrapeRunning?: AbortSignal;
  manualScrape?: boolean;
  lookup?: Promise<void>;
  routesCheckedAt?: number;
  quality?: VodQualityProgress;
  switching?: VodSwitchProgress;
  failedRoutes: Set<string>;
  stallTimer?: NodeJS.Timeout;
}

let vodPlayback: VodPlaybackSession | undefined;
let vodLibrary: VodLibraryScraper | undefined;
let repairQueue: VideoRepairQueue | undefined;
const vodTaskPool = new VodTaskPool(undefined, (error) => log('[online] 刮削任务中断', error));
let playbackWork = Promise.resolve();

function runPlaybackWork<T>(operation: () => Promise<T>): Promise<T> {
  const result = playbackWork.then(operation);
  playbackWork = result.then(() => undefined, () => undefined);
  return result;
}
let mpvPath: string | null = null;

async function refreshMpvLocation(): ReturnType<typeof locateMpv> {
  const configuredPath = settings.mpvPath;
  const located = await locateMpv(configuredPath);
  if (configuredPath !== settings.mpvPath) return refreshMpvLocation();
  mpvPath = located.path;
  return located;
}

const scanning = new Map<string, AbortController>();
const aliyunProviders = new Map<string, StorageProvider>();
const artworkCache = new Map<string, { expires: number; result: Promise<string | null> }>();
const POSTER_MIME: Record<string, string> = { jpeg: 'image/jpeg', jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp' };
const POSTER_MAX_BYTES = 5_000_000;
const electronFetch: typeof fetch = (input, init) => net.fetch(input instanceof URL ? input.href : input, init);

const DEFAULT_SETTINGS: AppSettings = {
  mpvPath: null,
  player: { ...DEFAULT_PLAYER_CONFIG },
  theme: 'dark',
  ignorePatterns: ['$RECYCLE.BIN', 'System Volume Information', '@eaDir', '#recycle', '.Trash'],
  videoExtensions: [...VIDEO_EXTS],
  hardwareDecode: true,
  autoHdScrape: true,
  automaticVideoRepair: DEFAULT_AUTOMATIC_VIDEO_REPAIR,
  anime4kEnhancement: true,
  autoMetadataScrape: true,
  cacheDir: '',
};

function broadcast(channel: string, payload: unknown): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send(channel, payload);
  }
}

function ok<T>(data: T): Rpc<T> {
  return { ok: true, data };
}

function fail(err: unknown): Rpc<never> {
  return { ok: false, error: err instanceof Error ? err.message : String(err) };
}

function handle<TIn, TOut>(channel: string, fn: (payload: TIn) => Promise<TOut> | TOut): void {
  ipcMain.handle(channel, async (_event, payload: TIn): Promise<Rpc<TOut>> => {
    try {
      return ok(await fn(payload));
    } catch (err) {
      return fail(err);
    }
  });
}

type LegacyPlayerFields = { externalPlayer?: unknown; preferredMode?: unknown };

function loadSettings(): AppSettings {
  const stored = repo.getAllSettings() as Partial<AppSettings> & LegacyPlayerFields;
  const merged: AppSettings = {
    ...DEFAULT_SETTINGS,
    ...stored,
    player: { ...DEFAULT_PLAYER_CONFIG, ...(stored.player ?? {}) },
    cacheDir: stored.cacheDir || join(app.getPath('userData'), 'cache'),
  };

  // 旧版把外部播放器存成一整条命令字符串（externalPlayer），还有一个从未被读取的
  // preferredMode。这里做一次性迁移，避免老用户升级后配置丢失。
  const legacyCommand = typeof stored.externalPlayer === 'string' ? stored.externalPlayer.trim() : '';
  if (!stored.player && (legacyCommand || stored.preferredMode)) {
    const migrated = legacyCommand ? migrateLegacyCommand(legacyCommand) : {};
    merged.player = {
      ...DEFAULT_PLAYER_CONFIG,
      engine: stored.preferredMode === 'external' ? 'external' : 'auto',
      ...migrated,
    };
  }

  const raw = merged as unknown as Record<string, unknown>;
  delete raw['externalPlayer'];
  delete raw['preferredMode'];
  return merged;
}

function requireSource(id: string): StorageSource {
  const s = repo.getSource(id);
  if (!s) throw new Error(`存储源不存在：${id}`);
  return s;
}

function requireItem(id: string): MediaItem {
  const item = repo.getItem(id);
  if (!item) throw new Error(`媒体条目不存在：${id}`);
  return item;
}

function libraryArtwork(id: string): Promise<string | null> {
  const item = requireItem(id);
  if (item.missing) return Promise.resolve(null);
  const key = `${id}:${item.mtime}`;
  const cached = artworkCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.result;
  const result = (async () => {
    const video = isVideo(item);
    if (!video && !IMAGE_EXTS.has(item.ext)) return null;
    const source = requireSource(item.sourceId);
    const provider = providerFor(source);
    const artwork = await provider.getArtwork?.(item.path, video).catch(() => null);
    const image = artwork ? await fetchArtwork(artwork).catch(() => null) : null;
    if (video) {
      if (!item.seriesKey) return image;
      if (image && hasVisibleFrame(image)) return image;
      return mpvPath ? captureFirstVisibleFrame(mpvPath, await provider.resolvePlayUrl(item.path)) : null;
    }
    if (image) return image;
    const type = POSTER_MIME[item.ext];
    if (!type) return null;
    if (source.kind === 'local') {
      if ((await stat(item.path)).size > POSTER_MAX_BYTES) return null;
      return `data:${type};base64,${(await readFile(item.path)).toString('base64')}`;
    }
    if (source.kind === 'webdav') return fetchArtwork(await provider.resolvePlayUrl(item.path), type);
    return null;
  })().catch(() => null);
  if (artworkCache.size >= 80) artworkCache.delete(artworkCache.keys().next().value!);
  artworkCache.set(key, { expires: Date.now() + 5 * 60_000, result });
  return result;
}

function hasVisibleFrame(data: string): boolean {
  const image = nativeImage.createFromDataURL(data);
  if (image.isEmpty()) return false;
  const bitmap = image.resize({ width: 64 }).toBitmap();
  let lit = 0;
  for (let i = 0; i < bitmap.length; i += 4) {
    const luminance = 0.0722 * bitmap[i]! + 0.7152 * bitmap[i + 1]! + 0.2126 * bitmap[i + 2]!;
    if (luminance > 12) lit += 1;
  }
  return lit > bitmap.length / 400;
}

async function fetchArtwork(artwork: { url: string; headers: Record<string, string> }, webdavType?: string): Promise<string | null> {
  const url = new URL(artwork.url);
  if (!webdavType && !/(^|\.)(alipan\.com|aliyundrive\.(com|net)|alicdn\.com|aliyunpds\.com|aliyuncs\.com)$/.test(url.hostname)) return null;
  const response = await fetch(url, { headers: artwork.headers, redirect: 'error', signal: AbortSignal.timeout(10000) });
  const type = webdavType ?? response.headers.get('content-type') ?? '';
  if (!response.ok || !/^image\/(jpeg|png|webp|gif|bmp)$/.test(type) || !response.body) {
    await response.body?.cancel();
    return null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > (webdavType ? POSTER_MAX_BYTES : 600_000)) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return `data:${type};base64,${Buffer.concat(chunks).toString('base64')}`;
}

/** 统一的 provider 工厂：阿里云盘 token 轮换后必须写回数据库，否则重启即失效 */
function providerFor(source: StorageSource, probeMpvPath = mpvPath): ReturnType<typeof createProvider> {
  const cached = aliyunProviders.get(source.id);
  if (cached) return cached;
  const provider = createProvider(source, {
    fetchOnline: electronFetch,
    inspectOnlineStream: (media, signal) => probeMpvPath ? inspectVideoStream(probeMpvPath, media, signal) : Promise.resolve(null),
    onAliyunTokenRefreshed: (sourceId, token) => {
      if (aliyunProviders.get(sourceId) !== provider) return;
      const s = repo.getSource(sourceId);
      if (!s || s.config.kind !== 'aliyun') return;
      const cfg = s.config as AliyunSourceConfig;
      s.config = {
        ...cfg,
        accessToken: encryptSecret(token.accessToken),
        refreshToken: encryptSecret(token.refreshToken),
        expiresAt: token.expiresAt,
      };
      repo.updateSource(s);
      log('[aliyun] access_token 已刷新并写回');
    },
  });
  if (source.kind === 'aliyun') aliyunProviders.set(source.id, provider);
  return provider;
}

/* ----------------------------- 扫描 ----------------------------- */

async function runScan(sourceId: string, background = false): Promise<ScanSummary> {
  const source = requireSource(sourceId);
  if (scanning.has(sourceId)) throw new Error('该源正在扫描中');
  if (source.config.scanScope?.mode === 'pending') throw new Error('请先设置该存储源的扫描范围');
  const provider = providerFor(source);
  const ac = new AbortController();
  scanning.set(sourceId, ac);

  const onProgress = background ? undefined : (p: ScanProgress) => broadcast(IPC.evScan, p);
  log('[scan] 开始', source.name, `(${source.kind})`, 'root=', String((source.config as { root?: unknown }).root ?? ''));
  const newVideos: MediaItem[] = [];
  const online = source.config.kind === 'online' ? source.config : undefined;
  const firstScan = source.lastScanAt === null || (source.lastScanCount === 0 && !source.lastError);
  try {
    const summary = await scanSource({
      source,
      provider,
      repo,
      ignorePatterns: settings.ignorePatterns,
      indexOnly: source.kind === 'online',
      onItemBatch: online ? (_, added) => {
        for (const item of added) {
          if (isVideo(item) && (online.vod || online.vodOnly || online.query || item.ext !== 'm3u8' ||
              item.durationSec || (item.seriesKey && item.episode !== null))) newVideos.push(item);
        }
      } : undefined,
      onProgress,
      signal: ac.signal,
    });
    log('[scan] 完成', source.name, 'found=', summary.found, 'added=', summary.added, 'error=', summary.error ?? '无');
    if (summary.found === 0 && !summary.error) {
      log('[scan] 注意：遍历完成但一个媒体文件都没找到——检查网盘目录是否为空、扩展名是否在支持列表内');
    }
    if (quitting) return summary;
    const current = repo.getSource(sourceId);
    if (current) {
      repo.updateSource({
        ...current,
        lastScanAt: Date.now(),
        lastScanCount: summary.found,
        lastError: summary.error,
      });
    }
    if (current?.enabled && newVideos.length) {
      try {
        const state = controller?.getState();
        const playing = state && vodPlaybackFor(state)?.item;
        repairQueue?.enqueueIndexed(newVideos, settings.automaticVideoRepair ?? DEFAULT_AUTOMATIC_VIDEO_REPAIR,
          firstScan, playing);
      } catch (error) { log('[repair] 无法排入新入库的视频', sourceId, error); }
    }
    broadcast(IPC.evLibrary, { reason: 'scan-done', sourceId, summary });
    if (current && !summary.error && !ac.signal.aborted) {
      try {
        const updates = favorites.recordUpdates(sourceId);
        if (updates.length) {
          broadcast(IPC.evFavorites, updates);
          if (win && !win.isFocused() && Notification.isSupported()) {
            const notification = new Notification({ title: '收藏剧集有更新', body: updates.length === 1
              ? '《' + updates[0]!.title + '》更新了 ' + updates[0]!.episodes + ' 集'
              : updates.length + ' 部收藏剧集有更新' });
            notification.on('click', () => {
              if (win && !win.isDestroyed()) {
                if (win.isMinimized()) win.restore();
                win.focus();
              }
            });
            notification.show();
          }
        }
      } catch (error) { log('[favorites] 更新提醒失败', sourceId, error); }
      if (settings.autoMetadataScrape) tmdbSync.enqueue(sourceId);
      if (current.kind === 'online' && settings.autoHdScrape) vodLibrary?.enqueue(sourceId);
    }
    return summary;
  } finally {
    scanning.delete(sourceId);
  }
}

let quitting = false;
let refreshingSources = false;
const refreshFailures = new Map<string, number>();
const onlineIndexes = new Set<string>();
let importingOnlineSources = false;

async function scanOnlineImports(ids: readonly string[]): Promise<void> {
  ids.forEach((id) => onlineIndexes.add(id));
  if (importingOnlineSources) return;
  importingOnlineSources = true;
  try {
    while (!quitting) {
      const id = onlineIndexes.values().next().value;
      if (id === undefined) break;
      onlineIndexes.delete(id);
      if (scanning.has(id) || !repo.getSource(id)?.enabled) continue;
      try { await runScan(id); }
      catch (error) { log('[online] 批量扫描失败', id, error); }
    }
  } finally {
    importingOnlineSources = false;
  }
}

async function refreshLibrarySources(): Promise<void> {
  if (quitting || refreshingSources || scanning.size || importingOnlineSources) return;
  refreshingSources = true;
  try {
    const now = Date.now();
    const sources = sourcesDueForRefresh(repo.listSources(), favorites.sourceIds(), now);
    for (const source of sources) {
      if (quitting || scanning.size || importingOnlineSources) return;
      if (!repo.getSource(source.id)?.enabled || (refreshFailures.get(source.id) ?? 0) > now - FAVORITE_REFRESH_INTERVAL) continue;
      try {
        await runScan(source.id, true);
        refreshFailures.delete(source.id);
      } catch (error) {
        refreshFailures.set(source.id, Date.now());
        log('[refresh] 刷新失败', source.name, error);
      }
    }
  } catch (error) { log('[refresh] 无法检查片源更新', error); }
  finally { refreshingSources = false; }
}

async function openVodTitle(reference: VodReference, title: string): Promise<VodSelection> {
  const url = vodCatalogUrl(reference);
  if (typeof title !== 'string' || !title.trim() || title.length > 200) throw new Error('在线作品标题无效');
  const existing = repo.listSources().find((entry) => entry.config.kind === 'online' && entry.config.vod && entry.config.url === url);
  if (existing?.enabled === false) throw new Error('此在线片源已停用，请先在存储源中启用');
  const source: StorageSource = existing ?? {
    id: newSourceId(), name: title, kind: 'online',
    config: { kind: 'online', url, vod: reference, scanScope: { mode: 'all' } },
    enabled: true, lastScanAt: null, lastScanCount: 0, lastError: null, createdAt: Date.now(),
  };
  if (!existing) repo.insertSource(source);

  const requestedSeason = seasonFromTitle(title.normalize('NFKC')).season;
  const readEpisodes = () => repo.browse({ sourceId: source.id, group: 'item', limit: 5000, sort: 'episode', order: 'asc' }).items;
  const restoreVisibility = () => {
    if (repo.restoreOnlineSourceWorks(source.id)) {
      repairQueue?.start();
      broadcast(IPC.evLibrary, { reason: 'online-visibility' });
    }
  };
  try {
    if (existing) restoreVisibility();
    let items = existing ? readEpisodes() : [];
    const missingSeason = requestedSeason !== null && items.some((item) => item.seriesKey)
      && !items.some((item) => item.season === requestedSeason);
    if (!scanning.has(source.id) && (missingSeason || Date.now() - (source.lastScanAt ?? 0) > 30_000)) {
      const scan = await runScan(source.id);
      if (scan.error && (!existing || missingSeason)) throw new Error(scan.error);
      restoreVisibility();
      items = readEpisodes();
    }
    const first = items.find((item) => item.season !== null && item.season === requestedSeason) ?? items[0];
    if (!first) throw new Error(scanning.has(source.id) ? '片源正在读取，请稍候重试' : '该片源暂无可播放的分集');
    if (!first.seriesKey) return { kind: 'item', item: first };
    if (requestedSeason !== null && first.season !== requestedSeason) {
      throw new Error(scanning.has(source.id) ? '片源正在读取，请稍候重试' : `该片源未返回第 ${requestedSeason} 季的分集`);
    }
    const series = repo.getSeries(first.seriesKey, true, source.id);
    if (!series) throw new Error('未能读取剧集信息');
    const initialSeason = requestedSeason ?? (items.every((item) => item.season === first.season) ? first.season ?? 1 : undefined);
    return { kind: 'series', ...series, initialSeason };
  } catch (error) {
    if (!existing && !scanning.has(source.id)) {
      repo.deleteSource(source.id);
      broadcast(IPC.evLibrary, { reason: 'scan-done', sourceId: source.id });
    }
    throw error;
  }
}

/* ----------------------------- 播放 ----------------------------- */

function isVideo(item: MediaItem): boolean {
  return VIDEO_EXTS.has(item.ext) || ONLINE_VIDEO_EXTENSIONS.has(item.ext);
}

async function findSubtitles(
  provider: StorageProvider,
  item: MediaItem,
  sourceKind: SourceKind,
): Promise<string[]> {
  if (sourceKind === 'online') return [];
  const local = sourceKind === 'local';
  const stem = item.name.replace(/\.[^.]+$/, '');
  const wanted = new Set<string>();
  for (const ext of SUBTITLE_EXTS) {
    for (const suffix of ['', '.chs', '.cht', '.zh', '.zh-CN', '.sc', '.tc', '.zh-Hans', '.zh-Hant', '.default', '.简体', '.繁体']) {
      wanted.add(`${stem}${suffix}.${ext}`);
    }
  }
  const dir = local ? dirname(item.path) : parentOf(item.path);
  if (!dir) return [];
  try {
    const entries = await provider.list(dir);
    const hits = entries
      .filter((e) => !e.isDir && wanted.has(e.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    const out: string[] = [];
    for (const hit of hits.slice(0, 6)) {
      try {
        const resolved = await provider.resolvePlayUrl(hit.path);
        // mpv 的 sub-add 不接受自定义请求头，远端字幕只能把 URL 带上（含 basic 凭据的服务需注意）
        out.push(Object.keys(resolved.headers).length === 0 ? resolved.url : resolved.url);
      } catch {
        /* 单条字幕解析失败忽略 */
      }
    }
    return out;
  } catch {
    return [];
  }
}

let saveTimer: NodeJS.Timeout | null = null;

function savePlaybackProgress(): void {
  const state = controller?.getState();
  if (!state?.itemId || state.itemId.startsWith('live:') || state.duration <= 0) return;
  const item = repo.getItem(state.itemId);
  if (!item) return;
  repo.savePlayback({
    itemId: state.itemId,
    seriesKey: item.seriesKey,
    position: state.position,
    finished: state.status === 'ended' || state.position / state.duration > 0.95,
    duration: state.duration,
    updatedAt: Date.now(),
  });
}

function scheduleSaveProgress(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    savePlaybackProgress();
  }, 4000);
}

function syncVideoSurface(state = controller?.getState()): void {
  if (videoBounds && state?.itemId && (state.status === 'playing' || state.status === 'paused')) {
    videoSurface?.show(videoBounds, win?.isFullScreen() ? fullscreenOverlayTop : null);
  } else {
    videoSurface?.hide();
  }
}

function trackFullscreenPointer(window: BrowserWindow): () => void {
  // The native mpv child window receives mouse movement over the video.
  const initial = screen.getCursorScreenPoint();
  let previousPoint = initial;
  let previousDistance: number | null = null;
  const timer = setInterval(() => {
    const { x, y } = screen.getCursorScreenPoint();
    const moved = x !== previousPoint.x || y !== previousPoint.y;
    previousPoint = { x, y };
    const bounds = window.getContentBounds();
    const bottom = bounds.y + bounds.height;
    const inside = x >= bounds.x && x < bounds.x + bounds.width && y >= bounds.y && y < bottom;
    if (!inside || !window.isFocused()) {
      if (previousDistance === null) return;
      previousDistance = null;
    } else {
      if (!moved) return;
      previousDistance = bottom - y;
    }
    const distance = previousDistance;
    if (!window.webContents.isDestroyed()) window.webContents.send(IPC.evPlaybackPointer, distance);
  }, 50);
  return () => clearInterval(timer);
}

async function runPlayerCommand(payload: { command: string; value?: number | string }): Promise<{ handled: boolean }> {
  if (!controller) return { handled: false };
  switch (payload.command) {
    case 'toggle-pause':
      await controller.togglePause();
      break;
    case 'seek':
      await controller.seek(Number(payload.value ?? 0));
      break;
    case 'seek-relative':
      await controller.seek(Number(payload.value ?? 0), 'relative');
      break;
    case 'volume':
      await controller.setVolume(Number(payload.value ?? 100));
      break;
    case 'volume-relative': {
      const delta = Number(payload.value);
      if (Number.isFinite(delta)) await controller.adjustVolume(delta);
      break;
    }
    case 'mute':
      await controller.toggleMute();
      break;
    case 'speed':
      await controller.setSpeed(Number(payload.value ?? 1));
      break;
    case 'audio':
      await controller.setAudio(Number(payload.value ?? 0));
      break;
    case 'subtitle':
      await controller.setSubtitle(payload.value === 'no' ? 'no' : Number(payload.value ?? 0));
      break;
    case 'loop-start':
      return { handled: await controller.setLoopStart(Number(payload.value)) };
    case 'loop-end':
      return { handled: await controller.setLoopEnd(Number(payload.value)) };
    case 'loop-clear':
      await controller.clearLoop();
      break;
    case 'frame-back':
    case 'frame-next':
      await controller.stepFrame(payload.command === 'frame-next');
      break;
    case 'video-enhancement': {
      const mode = VIDEO_ENHANCEMENT_MODES.find((value) => value === payload.value);
      if (!mode || !await controller.setVideoEnhancement(mode)) return { handled: false };
      break;
    }
    case 'video-fill':
      if (payload.value !== 'fit' && payload.value !== 'fill') return { handled: false };
      await controller.fillFrame(payload.value === 'fill');
      break;
    case 'fullscreen':
    case 'exit-fullscreen': {
      const exit = payload.command === 'exit-fullscreen';
      if (videoSurface && win && controller.getState().itemId) {
        win.setFullScreen(!exit && !win.isFullScreen());
      } else if (!videoSurface && (!exit || controller.getState().fullscreen)) {
        await controller.toggleFullscreen();
      }
      break;
    }
    default:
      return { handled: false };
  }
  if (controller?.getState().fullscreen) broadcast(IPC.evPlaybackInteraction, null);
  return { handled: true };
}

async function ensureController(): Promise<MpvController> {
  if (controller) return controller;
  if (!mpvPath) throw new Error('未找到 mpv，无法内嵌播放。请在设置中指定 mpv.exe 路径，或改用外部播放器。');
  if (process.platform === 'win32' && !videoSurface) {
    if (!win || win.isDestroyed()) throw new Error('播放窗口已关闭');
    const surfaceWindow = win;
    try {
      videoSurface = new WindowsVideoSurface(surfaceWindow.getNativeWindowHandle(), (code) => {
        if (win !== surfaceWindow || !videoBounds || surfaceWindow.isDestroyed()) return;
        if (code === 'click') surfaceWindow.webContents.focus();
        controller?.handleEmbeddedInput(code);
      });
    } catch (error) {
      log('[player] Windows 内嵌视频窗口初始化失败', error);
      throw new Error('无法初始化 Windows 内嵌视频窗口，请重试播放。', { cause: error });
    }
  }
  const c = new MpvController({
    mpvPath,
    hardwareDecode: settings.hardwareDecode,
    anime4kShader: bundledAnime4kShader,
    autoEnhancement: () => {
      if (!win) return '2k';
      const display = screen.getDisplayMatching(win.getBounds());
      const longSide = Math.max(display.size.width, display.size.height) * display.scaleFactor;
      return longSide >= 3840 ? '4k' : '2k';
    },
    wid: videoSurface?.wid,
    extraArgs: splitArgs(settings.player?.builtinArgs ?? ''),
  });
  let savedDimensions = '';
  c.on('state', (state: PlayerState) => {
    if (controller !== c) return;
    const session = vodPlaybackFor(state);
    const sourceSize = state.videoEnhancement?.source;
    if (session) watchVodPlayback(session, c, state);
    if (session && state.itemId && sourceSize && !pendingVodSwitch && session.currentId === 'original') {
      const key = state.itemId + ':' + sourceSize.width + 'x' + sourceSize.height;
      if (key !== savedDimensions) {
        savedDimensions = key;
        repo.updateItemMeta(state.itemId, { ...sourceSize, resolution: resolutionLabel(sourceSize) });
        broadcast(IPC.evLibrary, { reason: 'video-dimensions' });
      }
    }
    syncVideoSurface(state);
    if (session && session.currentId === 'original' && sourceSize && !pendingVodSwitch) {
      session.routes[0]!.resolution = resolutionLabel(sourceSize);
    }
    sendPlayerState(state);
    if (!state.itemId?.startsWith('live:')) scheduleSaveProgress();
  });
  c.on('finished', (itemId: string | null) => {
    if (!itemId?.startsWith('live:')) scheduleSaveProgress();
  });
  c.on('shortcut', (shortcut: Pick<PlaybackShortcut, 'command' | 'value'>) => {
    if (controller !== c || !videoBounds) return;
    void runPlayerCommand(shortcut).catch(() => undefined);
  });
  controller = c;
  if (win?.isFullScreen()) c.setEmbeddedFullscreen(true);
  return c;
}

type PlayResult = { mode: 'mpv' | 'external' | 'cancelled'; message: string };
const CANCELLED_PLAY: PlayResult = { mode: 'cancelled', message: '' };

async function playWithBuiltin(
  provider: StorageProvider,
  item: MediaItem,
  source: StorageSource,
  resolved: ResolvedMedia,
  startAt: number,
  request: number,
): Promise<PlayResult> {
  const subtitles = await findSubtitles(provider, item, source.kind);
  return runPlaybackWork(async () => {
    if (request !== playRequest) return CANCELLED_PLAY;
    const current = await ensureController();
    if (request !== playRequest) return CANCELLED_PLAY;
    savePlaybackProgress();
    const config = source.config;
    const videoEnhancement: VideoEnhancementMode = '1080p';
    if (config.kind === 'online') {
      vodPlayback = {
        request, item, reference: config.vod, currentId: 'original',
        routes: [{ id: 'original', name: vodSourceName(config.vod) ?? source.name, paths: [item.path], confirmedEdition: true }],
        verifiedRoutes: new Map([['original', resolved]]), failedRoutes: new Set(),
        cancel: new AbortController(), scrape: new AbortController(),
      };
      void loadVodRoutes(vodPlayback).catch(() => undefined);
    }
    const target: PlaybackTarget = {
      itemId: item.id,
      url: resolved.url,
      headers: resolved.headers,
      hlsBitrate: resolved.hlsBitrate,
      videoEnhancement,
      anime4k: config.kind === 'online' && item.section === 'anime' && settings.anime4kEnhancement,
      title: item.seriesTitle ? [item.seriesTitle, fmtEpisode(item)].filter(Boolean).join(' ') : item.title,
      startAt,
      subtitles,
    };
    const session = vodPlayback?.request === request ? vodPlayback : undefined;
    const stored = session && settings.autoHdScrape ? repo.getVodQuality(item.id) : null;
    const preferred = stored && Date.now() - stored.checkedAt <= VOD_QUALITY_MAX_AGE ? stored.upgrade : null;
    const repairedId = repairSourceId('4k');
    if (session) addVideoRepairChoices(session);
    const repaired = session?.verifiedRoutes.get(repairedId);
    const native4k = preferred ? resolutionLabel(preferred.dimensions) === '4K'
      : item.width && item.height && resolutionLabel({ width: item.width, height: item.height }) === '4K';
    let media = preferred?.media ?? resolved;
    if (session && repaired && !native4k) {
      media = repaired;
      session.currentId = repairedId;
    } else if (preferred && session) {
      saveVerifiedVodChoice(session, preferred);
      session.currentId = preferred.route.id;
      session.quality = { phase: 'upgraded', name: preferred.route.name, resolution: resolutionLabel(preferred.dimensions) };
    }
    await current.play({ ...target, ...media, hlsBitrate: media.hlsBitrate });
    return request === playRequest ? { mode: 'mpv', message: '使用内置 mpv 播放' } : CANCELLED_PLAY;
  });
}

/** 交给外部播放器；配置为「系统默认程序」时 cmd 为 null */
async function playWithExternal(
  item: MediaItem,
  resolved: { url: string; headers: Record<string, string> },
  startAt: number,
): Promise<string> {
  const plan = resolveExternalLaunch(settings.player, detectExternalPlayers(), {
    url: resolved.url,
    title: item.seriesTitle ?? item.title,
    start: startAt,
  });
  if (!plan.ok) throw new Error(plan.error);
  if (plan.launch.cmd === null) {
    await shell.openPath(resolved.url);
    return '已用系统默认程序打开';
  }
  const { spawn } = await import('node:child_process');
  spawn(plan.launch.cmd, plan.launch.args, { detached: true, stdio: 'ignore' }).unref();
  return `已交给外部播放器：${plan.launch.cmd}`;
}

function requireOnlinePlayback(itemId: string) {
  const current = controller;
  const state = current?.getState();
  if (!current || !state || state.itemId !== itemId || state.status === 'idle' || state.status === 'ended') {
    throw new Error('请在在线播放中切换片源');
  }
  const session = vodPlaybackFor(state);
  if (!session) throw new Error('当前视频没有在线备用片源');
  return { current, session };
}

function vodPlaybackFor(state: PlayerState): VodPlaybackSession | undefined {
  return vodPlayback?.request === playRequest && vodPlayback.item.id === state.itemId ? vodPlayback : undefined;
}

function sendPlayerState(state: PlayerState): void {
  const session = vodPlaybackFor(state);
  if (!session) {
    broadcast(IPC.evPlayer, state);
    return;
  }
  const videoRepairs = repo.listVideoRepairs(session.item.id).map(({ target, status, error }) => ({ target, status, error }));
  broadcast(IPC.evPlayer, {
    ...state, vodSourceId: session.currentId, vodQuality: session.quality, vodSwitch: session.switching, videoRepairs,
  });
}

function availableRepairTools() {
  const roots = [join(process.resourcesPath, 'repair-tools'), join(process.cwd(), 'vendor', 'repair-tools')];
  for (const root of roots) {
    const video2x = join(root, 'video2x', 'video2x.exe');
    const ffmpeg = join(root, 'ffmpeg.exe');
    if (existsSync(video2x) && existsSync(ffmpeg)) return { video2x, ffmpeg, anime4kShader: bundledAnime4kShader };
  }
  return null;
}

function addVideoRepairChoices(session: VodPlaybackSession): void {
  for (const job of repo.listVideoRepairs(session.item.id)) {
    const id = repairSourceId(job.target);
    if (job.status !== 'ready' || !job.video || !existsSync(job.video.path)) continue;
    const resolution = job.target.toUpperCase();
    if (!session.routes.some((route) => route.id === id)) {
      session.routes.push({ id, name: 'AI 修复', paths: [], resolution, restored: true });
    }
    session.verifiedRoutes.set(id, { url: job.video.path, headers: {} });
  }
}

function saveVerifiedVodChoice(session: VodPlaybackSession, upgrade: VerifiedVodUpgrade): void {
  const route = session.routes.find(({ id }) => id === upgrade.route.id) ?? { ...upgrade.route };
  route.resolution = resolutionLabel(upgrade.dimensions);
  if (!session.routes.includes(route)) session.routes.push(route);
  session.verifiedRoutes.set(route.id, upgrade.media);
}

function onVodLibraryChecked(itemId: string, upgrade: VerifiedVodUpgrade | null): void {
  broadcast(IPC.evLibrary, { reason: 'vod-quality', itemId });
  const state = controller?.getState();
  if (!state || state.itemId !== itemId) return;
  const session = vodPlaybackFor(state);
  if (!session || pendingVodSwitch || session.quality?.phase === 'searching') return;
  if (upgrade) {
    saveVerifiedVodChoice(session, upgrade);
    if (session.currentId !== upgrade.route.id) {
      session.quality = { phase: 'ready', sourceId: upgrade.route.id, name: upgrade.route.name, resolution: resolutionLabel(upgrade.dimensions) };
    }
  } else if (!session.quality) session.quality = { phase: 'unavailable' };
  sendPlayerState(state);
}

function queueExistingVodSources(): void {
  for (const source of repo.listSources()) {
    if (source.enabled && source.kind === 'online') vodLibrary?.enqueue(source.id);
  }
}

function cancelVodPlayback(): void {
  pendingVodSwitch?.abort();
  pendingVodSwitch = undefined;
  clearTimeout(vodPlayback?.stallTimer);
  vodPlayback?.cancel.abort();
  vodPlayback?.scrape.abort();
  vodPlayback = undefined;
}

function loadVodRoutes(session: VodPlaybackSession, refresh = false): Promise<void> {
  if (session.lookup) return session.lookup;
  if (!refresh && session.routesCheckedAt !== undefined && Date.now() - session.routesCheckedAt < 120_000) {
    return Promise.resolve();
  }
  const signal = AbortSignal.any([session.cancel.signal, AbortSignal.timeout(6500)]);
  session.lookup = findVodPlaybackRoutes(session.item, session.reference, electronFetch, signal).then((alternates) => {
    session.cancel.signal.throwIfAborted();
    const [primary] = session.routes;
    const previous = new Map(session.routes.map((route) => [route.id, route]));
    const updated: VodRouteCandidate[] = alternates.map((route) => ({ ...route, resolution: previous.get(route.id)?.resolution }));
    for (const route of previous.values()) {
      if (route !== primary && (route.id === session.currentId || session.verifiedRoutes.has(route.id)) &&
          !updated.some(({ id }) => id === route.id)) updated.push(route);
    }
    session.routes = [primary!, ...updated];
    session.routesCheckedAt = Date.now();
  }).finally(() => { session.lookup = undefined; });
  return session.lookup;
}

function getVodProvider(item: MediaItem, current: MpvController): OnlineVideoProvider {
  const provider = providerFor(requireSource(item.sourceId), current.getState().mpvPath);
  if (!(provider instanceof OnlineVideoProvider)) throw new Error('当前播放器无法核验备用线路');
  return provider;
}

function startVodScrape(session: VodPlaybackSession, current: MpvController, original: VideoDimensions, manual = false): void {
  session.scrape = new AbortController();
  session.manualScrape = manual;
  session.quality = { phase: 'searching' };
  const signal = session.scrape.signal;
  void vodTaskPool.run(signal, async () => {
    session.scrapeRunning = signal;
    try {
      await discoverVodQuality(session, current, original, signal);
    } finally {
      if (session.scrapeRunning === signal) session.scrapeRunning = undefined;
    }
  }).catch((error) => { if (!signal.aborted) log('[online] 高清线路核验未完成', error); });
}

function cancelVodScrape(session: VodPlaybackSession, current: MpvController): boolean {
  if (session.quality?.phase !== 'searching') return false;
  session.scrape.abort();
  session.quality = { phase: 'cancelled' };
  sendPlayerState(current.getState());
  return true;
}

async function discoverVodQuality(
  session: VodPlaybackSession,
  current: MpvController,
  original: VideoDimensions,
  signal: AbortSignal,
): Promise<void> {
  try {
    await loadVodRoutes(session);
    signal.throwIfAborted();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
    const [primary] = session.routes;
    const candidates = session.routes.filter(({ id }) => id !== 'original' && id !== session.currentId);
    const originalVariant = primary?.paths.some((path) => /\.m3u8\/?(?:[?#]|$)/i.test(path));
    if (primary && originalVariant && session.currentId !== 'original:hd' && !candidates.some(({ id }) => id === 'original:hd')) {
      candidates.unshift({ ...primary, id: 'original:hd', name: primary.name + ' · 高清档' });
    }
    const upgrade = await findNativeVodUpgrade(candidates, getVodProvider(session.item, current), original, deadline);
    const state = current.getState();
    if (signal.aborted || controller !== current || vodPlaybackFor(state) !== session ||
        (state.status !== 'playing' && state.status !== 'paused')) return;
    if (!upgrade) {
      if (!repo.getVodQuality(session.item.id)?.upgrade) repo.saveVodQuality(session.item.id, null);
      return;
    }
    const resolution = resolutionLabel(upgrade.dimensions);
    saveVerifiedVodChoice(session, upgrade);
    repo.saveVodQuality(session.item.id, upgrade);
    broadcast(IPC.evLibrary, { reason: 'vod-quality', itemId: session.item.id });
    session.quality = { phase: 'ready', sourceId: upgrade.route.id, name: upgrade.route.name, resolution };
  } catch (error) {
    if (!signal.aborted) log('[online] 高清线路核验未完成', error);
  } finally {
    if (!signal.aborted && controller === current && vodPlaybackFor(current.getState()) === session) {
      if (session.quality?.phase === 'searching') session.quality = { phase: 'unavailable' };
      sendPlayerState(current.getState());
    }
  }
}

async function listVodPlaybackSources(itemId: string, refresh = false): Promise<VodPlaybackSources> {
  const { current, session } = requireOnlinePlayback(itemId);
  await loadVodRoutes(session, refresh);
  if (controller !== current || vodPlaybackFor(current.getState()) !== session) throw new Error('当前播放已更改');
  addVideoRepairChoices(session);
  return { currentId: session.currentId, choices: session.routes.map(({ id, name, resolution, restored }) => ({ id, name, resolution, restored })) };
}

const VOD_STALL_TIMEOUT = 15_000;

function vodPlaybackStalled(state: PlayerState): boolean {
  return state.status === 'loading' || (state.status === 'playing' && state.pausedForCache);
}

function watchVodPlayback(session: VodPlaybackSession, current: MpvController, state: PlayerState): void {
  const stalled = vodPlaybackStalled(state);
  const exhausted = session.switching?.phase === 'exhausted';
  if (pendingVodSwitch || exhausted || !stalled) {
    clearTimeout(session.stallTimer);
    session.stallTimer = undefined;
  }
  if (pendingVodSwitch) return;
  if (exhausted) {
    if ((state.status === 'playing' || state.status === 'paused') && !state.pausedForCache) {
      session.switching = undefined;
      session.failedRoutes.delete(session.currentId);
    }
    return;
  }
  if (state.status === 'error') {
    void recoverVodPlayback(session, current, state.position);
  } else if (stalled && !session.stallTimer) {
    session.stallTimer = setTimeout(() => {
      session.stallTimer = undefined;
      const latest = current.getState();
      if (controller === current && vodPlaybackFor(latest) === session && !pendingVodSwitch && vodPlaybackStalled(latest)) {
        void recoverVodPlayback(session, current, latest.position);
      }
    }, VOD_STALL_TIMEOUT);
  }
}

function beginVodSwitch(session: VodPlaybackSession, current: MpvController, automatic: boolean, name?: string): AbortController {
  pendingVodSwitch?.abort();
  const cancel = new AbortController();
  pendingVodSwitch = cancel;
  clearTimeout(session.stallTimer);
  session.stallTimer = undefined;
  session.scrape.abort();
  if (session.quality?.phase === 'searching') session.quality = { phase: 'cancelled' };
  session.switching = { phase: 'switching', automatic, name };
  sendPlayerState(current.getState());
  return cancel;
}

function endVodSwitch(session: VodPlaybackSession, current: MpvController, cancel: AbortController): void {
  if (pendingVodSwitch !== cancel) return;
  pendingVodSwitch = undefined;
  const state = current.getState();
  if (controller !== current || vodPlaybackFor(state) !== session) return;
  watchVodPlayback(session, current, state);
  sendPlayerState(state);
}

function markVodRouteFailed(session: VodPlaybackSession, sourceId: string): void {
  session.failedRoutes.add(sourceId);
  session.verifiedRoutes.delete(sourceId);
  const route = session.routes.find(({ id }) => id === sourceId);
  if (route && !route.restored) route.resolution = undefined;
  if (repo.getVodQuality(session.item.id)?.upgrade?.route.id === sourceId) repo.invalidateVodQuality(session.item.id);
  if (session.quality?.phase === 'ready' && session.quality.sourceId === sourceId) session.quality = { phase: 'unavailable' };
}

async function resolveVodRoute(
  session: VodPlaybackSession, current: MpvController, route: VodRouteCandidate, signal: AbortSignal,
): Promise<ResolvedMedia> {
  const resolved = session.verifiedRoutes.get(route.id) ??
    await getVodProvider(session.item, current).resolvePlayableRoute(route.paths, signal);
  if (!resolved) throw new Error(route.name + '暂无可播放的本集线路');
  return resolved;
}

async function playVodRoute(
  session: VodPlaybackSession, current: MpvController, route: VodRouteCandidate,
  media: ResolvedMedia, signal: AbortSignal, recoveryPosition?: number,
): Promise<void> {
  await runPlaybackWork(async () => {
    signal.throwIfAborted();
    if (controller !== current || vodPlaybackFor(current.getState()) !== session) throw new Error('当前播放已更改');
    savePlaybackProgress();
    await current.replaceSource(media, signal, { startAt: recoveryPosition, restoreOnFailure: recoveryPosition === undefined });
    signal.throwIfAborted();
    session.currentId = route.id;
    if (route.restored) await current.setVideoEnhancement('off');
    if (route.resolution && !route.restored) {
      session.quality = { phase: 'upgraded', name: route.name, resolution: route.resolution };
    } else if (session.quality?.phase === 'upgraded') {
      session.quality = undefined;
    }
  });
}

async function recoverVodPlayback(session: VodPlaybackSession, current: MpvController, position: number): Promise<void> {
  const failedId = session.currentId;
  const cancel = beginVodSwitch(session, current, true);
  const { signal } = cancel;
  let attempted = false;
  const recovered = () => {
    const latest = current.getState();
    return !attempted && (latest.status === 'paused' || (latest.status === 'playing' && !latest.pausedForCache));
  };
  try {
    await loadVodRoutes(session);
    signal.throwIfAborted();
    if (recovered()) return;
    for (const route of session.routes) {
      if (route.id === failedId || route.restored || !route.confirmedEdition || session.failedRoutes.has(route.id)) continue;
      try {
        const media = await resolveVodRoute(session, current, route, AbortSignal.any([signal, AbortSignal.timeout(9_000)]));
        signal.throwIfAborted();
        if (recovered()) return;
        if (!attempted) markVodRouteFailed(session, failedId);
        attempted = true;
        session.switching = { phase: 'switching', automatic: true, name: route.name, replacing: true };
        sendPlayerState(current.getState());
        await playVodRoute(session, current, route, media, signal, position);
        session.switching = { phase: 'switched', automatic: true, name: route.name };
        return;
      } catch {
        signal.throwIfAborted();
        markVodRouteFailed(session, route.id);
        session.switching = { phase: 'switching', automatic: true };
        sendPlayerState(current.getState());
      }
    }
    if (!recovered()) {
      markVodRouteFailed(session, failedId);
      session.switching = { phase: 'exhausted' };
    }
  } catch (error) {
    if (!signal.aborted) {
      session.switching = { phase: 'exhausted' };
      log('[online] 自动换源失败', error);
    }
  } finally {
    if (pendingVodSwitch === cancel && session.switching?.phase === 'switching') session.switching = undefined;
    endVodSwitch(session, current, cancel);
  }
}

async function switchVodPlaybackSource(itemId: string, sourceId: string): Promise<{ currentId: string }> {
  const { current, session } = requireOnlinePlayback(itemId);
  const switchState = session.switching;
  if (pendingVodSwitch && !(switchState?.phase === 'switching' && switchState.automatic && !switchState.replacing)) {
    throw new Error('正在切换片源，请稍候');
  }
  addVideoRepairChoices(session);
  const route = session.routes.find(({ id }) => id === sourceId);
  if (!route) throw new Error('该片源已不在当前分集列表中');
  const state = current.getState();
  if (sourceId === session.currentId && state.status !== 'error' && !state.pausedForCache && !vodPlaybackStalled(state)) {
    return { currentId: sourceId };
  }
  const previousSwitch = session.switching;
  const cancel = beginVodSwitch(session, current, false, route.name);
  try {
    const media = await resolveVodRoute(session, current, route, AbortSignal.any([cancel.signal, AbortSignal.timeout(15_000)]));
    await playVodRoute(session, current, route, media, cancel.signal);
    session.failedRoutes.delete(route.id);
    session.switching = { phase: 'switched', automatic: false, name: route.name };
    return { currentId: route.id };
  } catch (error) {
    if (!cancel.signal.aborted) {
      markVodRouteFailed(session, route.id);
      session.switching = previousSwitch?.phase === 'exhausted' ? previousSwitch : undefined;
    }
    throw error;
  } finally {
    endVodSwitch(session, current, cancel);
  }
}

async function handlePlay(itemId: string, restart = false): Promise<PlayResult> {
  cancelVodPlayback();
  const request = ++playRequest;
  const item = requireItem(itemId);
  const source = requireSource(item.sourceId);
  const provider = providerFor(source);
  if (source.kind === 'online' && settings.autoHdScrape) vodLibrary?.enqueue(source.id, item.id);
  const resolved = await provider.resolvePlayUrl(item.path);
  if (request !== playRequest) return CANCELLED_PLAY;
  const record = repo.getPlayback(item.id);
  const startAt = !restart && record && !record.finished && record.position > 5 ? record.position : 0;

  const engine = settings.player?.engine ?? 'auto';

  // 音频/图片不进 mpv 的播放流程，始终交给外部程序
  if (!isVideo(item)) {
    if (AUDIO_EXTS.has(item.ext) || IMAGE_EXTS.has(item.ext)) {
      return { mode: 'external', message: await playWithExternal(item, resolved, startAt) };
    }
    throw new Error(`不支持的媒体类型：.${item.ext}`);
  }

  if (source.kind === 'online' && item.seriesKey) {
    try { repairQueue?.enqueuePlayback(item); }
    catch (error) { log('[repair] 无法排入当前播放的分集', error); }
  }

  if (engine === 'builtin') {
    if (!mpvPath) {
      throw new Error(
        '播放方式设为「仅内置 mpv」，但没找到 mpv。请在设置里指定 mpv.exe 路径，或把播放方式改成「外部播放器」/「自动」。',
      );
    }
    return playWithBuiltin(provider, item, source, resolved, startAt, request);
  }

  if (engine === 'external') {
    return { mode: 'external', message: await playWithExternal(item, resolved, startAt) };
  }

  // auto：内置优先，不可用再回落外部
  if (mpvPath) {
    return playWithBuiltin(provider, item, source, resolved, startAt, request);
  }
  return { mode: 'external', message: `未找到 mpv，${await playWithExternal(item, resolved, startAt)}` };
}

async function handleLive(payload: { id: string; name: string; url: string }): Promise<PlayResult> {
  const url = normalizeLiveUrl(payload?.url);
  if (!url || typeof payload?.id !== 'string' || !/^live:[a-f0-9-]{36}$/i.test(payload.id)) {
    throw new Error('请输入有效的 HTTP 或 HTTPS 直播直链。');
  }
  const title = typeof payload.name === 'string' ? payload.name.trim().slice(0, 80) : '';
  cancelVodPlayback();
  const request = ++playRequest;
  return runPlaybackWork(async () => {
    if (request !== playRequest) return CANCELLED_PLAY;
    const current = await ensureController();
    if (request !== playRequest) return CANCELLED_PLAY;
    savePlaybackProgress();
    await current.play({
      itemId: payload.id, url, title: title || new URL(url).hostname,
      headers: {}, startAt: 0, subtitles: [], live: true,
    });
    return request === playRequest ? { mode: 'mpv', message: '' } : CANCELLED_PLAY;
  });
}

function fmtEpisode(item: MediaItem): string {
  if (item.episode === null) return '';
  const s = item.season !== null ? `S${String(item.season).padStart(2, '0')}` : '';
  const e = `E${String(item.episode).padStart(2, '0')}`;
  const end = item.episodeEnd !== null && item.episodeEnd !== item.episode ? `-E${String(item.episodeEnd).padStart(2, '0')}` : '';
  return `${s}${e}${end}`;
}

/* ----------------------------- 窗口 ----------------------------- */

function createWindow(): void {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 720,
    minHeight: 560,
    backgroundColor: '#10181c',
    show: false,
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#10181c', symbolColor: '#c3d4d6', height: 36 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: true,
    },
  });

  win.once('ready-to-show', () => {
    win?.show();
    log('[window] ready-to-show');
  });
  const playbackWindow = win;
  let stopTrackingPointer: (() => void) | undefined;
  win.on('enter-full-screen', () => {
    controller?.setEmbeddedFullscreen(true);
    stopTrackingPointer?.();
    if (videoSurface) stopTrackingPointer = trackFullscreenPointer(playbackWindow);
  });
  win.on('leave-full-screen', () => {
    stopTrackingPointer?.();
    stopTrackingPointer = undefined;
    fullscreenOverlayTop = null;
    controller?.setEmbeddedFullscreen(false);
    syncVideoSurface();
  });
  win.webContents.on('did-start-navigation', (details) => {
    if (!details.isMainFrame || details.isSameDocument) return;
    fullscreenOverlayTop = null;
    videoBounds = null;
    videoSurface?.hide();
  });
  win.webContents.on('render-process-gone', () => {
    fullscreenOverlayTop = null;
    videoBounds = null;
    videoSurface?.hide();
  });
  win.on('closed', () => {
    stopTrackingPointer?.();
    cancelVodPlayback();
    log('[window] closed');
    win = null;
    fullscreenOverlayTop = null;
    videoBounds = null;
    videoSurface = null;
    controller?.dispose();
    controller = null;
  });

  // 渲染层错误默认只留在 DevTools 里，打包后等于不可见；接到主进程日志才能诊断白屏
  win.webContents.on('did-finish-load', () => log('[renderer] 页面加载完成'));
  win.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error(`[renderer] 加载失败 code=${code} ${desc} url=${url}`);
  });
  win.webContents.on('console-message', (...args: unknown[]) => {
    // Electron 45 起为事件对象形式，旧版为 (event, level, message, line, sourceId)
    const first = args[0] as { level?: unknown; message?: unknown; lineNumber?: unknown; sourceId?: unknown } | undefined;
    if (first && typeof first === 'object' && 'message' in first) {
      console.log(`[renderer:${String(first.level)}] ${String(first.message)} (${String(first.sourceId)}:${String(first.lineNumber)})`);
      return;
    }
    console.log(`[renderer] ${args.slice(1).map(String).join(' ')}`);
  });
  win.webContents.on('render-process-gone', (_e, details) => {
    log('[crash] render-process-gone', details.reason, details.exitCode);
  });
  win.webContents.on('preload-error', (_e, path, err) => {
    console.error(`[preload] 加载失败 ${path}: ${err.message}`);
  });

  // 调试能力（已文档化，不属于临时探针）：
  //   NEBULA_CAPTURE=<png路径>            加载后截图
  //   NEBULA_CAPTURE_VIEW=<导航文字>     截图前先切到该页面（如「设置」）
  // 用途：打包后的 GUI 没有 DevTools，这是确认 UI 真实渲染的唯一可靠途径。
  const captureTarget = process.env['NEBULA_CAPTURE'];
  if (captureTarget) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(() => {
        const view = process.env['NEBULA_CAPTURE_VIEW'];
        // 支持逗号分隔的多步点击：先按文本找可点元素逐个点，再截图。
        // 例：NEBULA_CAPTURE_VIEW="添加存储源,阿里云盘,生成二维码"
        const steps = (view ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const clickStep = async (text: string): Promise<void> => {
          if (!win) return;
          await win.webContents
            .executeJavaScript(
              `(() => {
                const nodes = [...document.querySelectorAll('button, [role="button"], label, .nav__item, .tab')];
                const T = ${JSON.stringify('__TEXT__')};
                // 精确匹配优先：否则「存储源」会被「+ 添加存储源」按钮抢走
                const labelOf = (el) => (el.getAttribute('aria-label') || el.textContent || '').trim();
                const exact = nodes.find((el) => labelOf(el) === T);
                if (exact) { exact.click(); return true; }
                // 其次取最短的包含项（最贴近目标，避免命中包裹性容器）
                const partial = nodes
                  .filter((el) => labelOf(el).includes(T))
                  .sort((a, b) => labelOf(a).length - labelOf(b).length);
                if (partial.length > 0) { partial[0].click(); return true; }
                return false;
              })()`.replace(JSON.stringify('__TEXT__'), JSON.stringify(text)),
            )
            .catch(() => false);
          await new Promise((r) => setTimeout(r, 450));
        };
        const switchView = (async () => {
          for (const text of steps) await clickStep(text);
          return steps.length > 0;
        })();
        void switchView.then(() => {
          // 有些区块在滚动容器底部，截图前先滚到底，否则截不到
          void win?.webContents
            .executeJavaScript(
              `(() => {
                document.querySelectorAll('.panel, .main, main, body').forEach((el) => {
                  if (el && typeof el.scrollTop === 'number') el.scrollTop = el.scrollHeight;
                });
                return true;
              })()`,
            )
            .catch(() => false);
          setTimeout(() => {
            void win?.webContents
              .capturePage()
              .then((img) => {
                writeFileSync(captureTarget, img.toPNG());
                log('[ui] 截图已保存', captureTarget);
              })
              .catch((err: unknown) => log('[ui] 截图失败', err));
          }, 700);
        });
      }, 2200);
    });
  }


  const devUrl = process.env['VITE_DEV_SERVER_URL'];
  if (startupError) {
    if (devUrl) {
      const url = new URL(devUrl);
      url.searchParams.set('startupError', startupError);
      void win.loadURL(url.toString());
    } else {
      void win.loadFile(join(__dirname, '../renderer/index.html'), { query: { startupError } });
    }
  } else if (devUrl) {
    void win.loadURL(devUrl);
    win.webContents.openDevTools({ mode: 'detach' });
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'));
  }

  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: 'deny' };
  });
}

/* ----------------------------- IPC ----------------------------- */

function registerIpc(): void {
  handle(IPC.appInfo, () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    node: process.versions.node,
    platform: process.platform,
    userData: app.getPath('userData'),
    dbPath: join(app.getPath('userData'), 'nebula.db'),
    mpvPath,
  }));

  handle(IPC.settingsGet, () => settings);
  handle(IPC.mobileSyncStatus, () => mobileSync.status());
  handle(IPC.mobileSyncStart, ({ host }: { host: string }) => mobileSync.start(host));
  handle(IPC.mobileSyncStop, () => mobileSync.stop());
  handle(IPC.profileGet, () => loadUserProfile(repo));
  handle(IPC.profileUpdate, (payload: { profile?: unknown }) => saveUserProfile(repo, payload?.profile));
  handle(IPC.libraryMenuGet, () => loadLibraryMenuOrder(repo));
  handle(IPC.libraryMenuUpdate, (payload: { order?: unknown }) => saveLibraryMenuOrder(repo, payload?.order));

  handle(IPC.settingsUpdate, async (patch: Partial<AppSettings>) => {
    if (Object.hasOwn(patch, TMDB_CREDENTIAL_KEY)) throw new Error('请在 TMDB 设置中更新凭据。');
    if (Object.hasOwn(patch, USER_PROFILE_KEY)) throw new Error('请在个人信息中更新资料。');
    for (const value of [patch.autoHdScrape, patch.autoMetadataScrape, patch.anime4kEnhancement]) {
      if (value !== undefined && typeof value !== 'boolean') throw new Error('自动刮削设置无效');
    }
    if (patch.automaticVideoRepair !== undefined && !['off', '2k', '4k', 'both'].includes(patch.automaticVideoRepair)) {
      throw new Error('视频修复设置无效');
    }
    settings = { ...settings, ...patch };
    for (const [k, v] of Object.entries(patch)) repo.setSetting(k, v);
    if (patch.autoHdScrape === false) {
      vodLibrary?.cancel();
      if (controller && vodPlayback && !vodPlayback.manualScrape) cancelVodScrape(vodPlayback, controller);
    } else if (patch.autoHdScrape === true) queueExistingVodSources();
    if (patch.mpvPath !== undefined || patch.hardwareDecode !== undefined || patch.player !== undefined) {
      await refreshMpvLocation();
      // mpv 路径、硬解或内置参数变化后旧进程参数已失效，销毁让下次播放按新配置重建
      if (videoSurface && win?.isFullScreen()) win.setFullScreen(false);
      videoSurface?.hide();
      cancelVodPlayback();
      ++playRequest;
      await controller?.stop();
      controller = null;
    }
    return settings;
  });

  const tmdbStatus = (): TmdbStatus => ({ configured: Boolean(tmdbCredential), sync: tmdbSync.status });
  handle(IPC.tmdbStatus, tmdbStatus);
  handle(IPC.tmdbConfigure, async (payload: { credential: string | null }) => {
    if (checkingTmdbCredential) throw new Error('正在验证 TMDB 凭据，请稍候。');
    if (payload.credential !== null && typeof payload.credential !== 'string') throw new Error('请填写 TMDB 凭据。');
    const credential = payload.credential === null ? '' : normalizeTmdbCredential(payload.credential);
    checkingTmdbCredential = true;
    try {
      if (credential) await createTmdbClient(credential, electronFetch).test();
      repo.setSetting(TMDB_CREDENTIAL_KEY, encryptSecret(credential));
      if (credential !== tmdbCredential) tmdbSync.cancel();
      tmdbCredential = credential;
      return tmdbStatus();
    } finally {
      checkingTmdbCredential = false;
    }
  });
  handle(IPC.tmdbSyncStart, () => {
    if (!tmdbCredential) throw new Error('请先保存 TMDB 凭据。');
    tmdbSync.enqueue();
    return tmdbStatus();
  });
  handle(IPC.tmdbSyncCancel, () => tmdbSync.cancel());

  handle(IPC.mpvLocate, refreshMpvLocation);

  handle(IPC.playersDetect, async () => {
    const mpv = await refreshMpvLocation();
    return { mpv, external: detectExternalPlayers(), player: settings.player };
  });

  // 只做「能否解析到可执行文件」的校验，不真的开播放器：测试按钮不应该弹窗
  handle(IPC.playersTest, async () => {
    const engine = settings.player?.engine ?? 'auto';
    const mpv = await refreshMpvLocation();
    if (engine === 'builtin' || (engine === 'auto' && mpv.path)) {
      return mpv.path
        ? { ok: true, message: `内置 mpv 可用：${mpv.path}` }
        : { ok: false, message: mpv.message };
    }
    const plan = resolveExternalLaunch(settings.player, detectExternalPlayers(), { url: 'sample.mp4' });
    if (!plan.ok) return { ok: false, message: plan.error };
    return {
      ok: true,
      message: plan.launch.cmd
        ? `外部播放器可用：${plan.launch.cmd}，参数 ${JSON.stringify(plan.launch.args)}`
        : '将交给系统默认程序打开',
    };
  });

  const aliyunQr = createAliyunQrLogin(repo);
  handle(IPC.aliyunQrStart, () => aliyunQr.start());
  handle(IPC.aliyunQrPoll, async (payload: { sessionId: string; name?: string; driveId?: string }) => {
    const result = await aliyunQr.poll(payload);
    if (result.status === 'CONFIRMED') {
      broadcast(IPC.evLibrary, { reason: 'source-added', sourceId: result.source.id });
    }
    return result;
  });

  handle(IPC.updateCheck, async () => checkForUpdate(app.getVersion()));

  handle(IPC.updateOpenRelease, async (payload: { url?: string }) => {
    const url = payload?.url;
    if (!url) throw new Error('没有可打开的发布页地址');
    // 只允许打开本仓库的发布页，避免被拼成任意外链
    if (!url.startsWith(`https://github.com/${UPDATE_REPO}/releases/`)) {
      throw new Error(`拒绝打开非本项目地址：${url}`);
    }
    await shell.openExternal(url);
    return { opened: true };
  });

  handle(IPC.localPaths, (payload: { mode: LocalPathMode; path?: string }) =>
    listLocalPaths(app.getPath('home'), payload.mode, payload.path));

  handle(IPC.sourcesList, () => repo.listSources());

  handle(IPC.onlineSourcesImport, (payload: OnlineImportRequest) => {
    if (!payload || !['github', 'links'].includes(payload.mode)) throw new Error('导入来源无效');
    const result = importOnlineSources(repo, payload);
    if (result.scanIds.length) void scanOnlineImports(result.scanIds);
    return { added: result.added, skipped: result.skipped };
  });

  handle(IPC.sourcesCreate, async (payload: { kind: SourceKind; name: string; config: SourceConfig }) => {
    if (payload.kind !== payload.config.kind) throw new Error('片源类型与配置不一致');
    const config: SourceConfig = { ...payload.config, scanScope: { mode: payload.kind === 'online' ? 'all' : 'pending' } };
    if (config.kind === 'online') {
      config.url = normalizeOnlineSourceUrl(config.url);
      const duplicate = repo.listSources().some((source) => source.config.kind === 'online'
        && source.config.url === config.url && source.config.query === config.query);
      if (duplicate) throw new Error('这个在线片源已在存储源列表中');
    }
    if (config.kind === 'webdav') config.password = encryptSecret(config.password);
    const source: StorageSource = {
      id: newSourceId(),
      kind: payload.kind,
      name: payload.name || payload.kind,
      config,
      enabled: true,
      lastScanAt: null,
      lastScanCount: 0,
      lastError: null,
      createdAt: Date.now(),
    };
    if (config.kind === 'webdav') {
      const result = await providerFor(source).test();
      if (!result.ok) throw new Error(result.message);
    }
    repo.insertSource(source);
    return source;
  });

  handle(IPC.sourcesUpdate, (payload: { id: string; name?: string; config?: SourceConfig; enabled?: boolean }) => {
    const source = requireSource(payload.id);
    if (payload.config) {
      aliyunProviders.delete(source.id);
      const config = { ...payload.config } as SourceConfig;
      // 已加密的密码原样保留，明文才重新加密
      if (config.kind === 'webdav' && !config.password.startsWith('enc:v1:') && !config.password.startsWith('obf:v1:')) {
        config.password = encryptSecret(config.password);
      }
      source.config = config;
    }
    if (payload.name !== undefined) source.name = payload.name;
    if (payload.enabled !== undefined) source.enabled = payload.enabled;
    repo.updateSource(source);
    return source;
  });

  handle(IPC.sourcesRemove, (payload: { id: string }) => {
    aliyunProviders.delete(payload.id);
    repo.deleteSource(payload.id);
    return { removed: payload.id };
  });

  handle(IPC.sourcesTest, async (payload: { id: string }) => {
    const source = requireSource(payload.id);
    const provider = providerFor(source);
    return provider.test();
  });

  handle(IPC.browseList, async (payload: { sourceId: string; parentId?: string }) => {
    const source = requireSource(payload.sourceId);
    return listSourceDirectory(source, providerFor(source), payload.parentId);
  });

  handle(IPC.sourcesScanScope, async (payload: { sourceId: string; scope: ScanScope }) => {
    if (scanning.has(payload.sourceId)) throw new Error('请先结束该源正在进行的扫描');
    const source = requireSource(payload.sourceId);
    const scope = await validateScanScope(source, providerFor(source), payload.scope);
    if (scanning.has(payload.sourceId)) throw new Error('请先结束该源正在进行的扫描');
    const current = requireSource(payload.sourceId);
    const location = (config: SourceConfig) => config.kind === 'local' ? config.roots : config.kind === 'online' ? config.url : config.root;
    if (current.config.kind !== source.config.kind ||
        JSON.stringify(location(current.config)) !== JSON.stringify(location(source.config)) ||
        JSON.stringify(current.config.scanScope) !== JSON.stringify(source.config.scanScope)) {
      throw new Error('扫描范围已更改，请重新打开设置');
    }
    current.config = { ...current.config, scanScope: scope };
    repo.updateSource(current);
    return current;
  });

  handle(IPC.scanStart, async (payload: { sourceId?: string }) => {
    const targets = payload.sourceId
      ? [payload.sourceId]
      : repo.listSources().filter((s) => s.enabled && s.config.scanScope?.mode !== 'pending').map((s) => s.id);
    const summaries: ScanSummary[] = [];
    for (const id of targets) {
      if (!payload.sourceId && scanning.has(id)) continue;
      summaries.push(await runScan(id));
    }
    return summaries;
  });

  handle(IPC.scanCancel, (payload: { sourceId: string }) => {
    const ac = scanning.get(payload.sourceId);
    if (!ac) return { cancelled: false };
    ac.abort();
    return { cancelled: true };
  });

  handle(IPC.onlineVodSearch, (payload: { keyword: string }) => searchVodTitles(payload?.keyword, electronFetch));
  handle(IPC.onlineVodOpen, (payload: VodReference & { title: string }) => {
    return openVodTitle({ source: payload?.source, id: payload?.id }, payload?.title);
  });

  handle(IPC.favoritesList, () => favorites.list());
  handle(IPC.favoritesApply, (action: FavoriteAction) => favorites.apply(action));
  handle(IPC.favoritesOpen, (payload: { workKey: string }) => favorites.select(payload?.workKey));

  handle(IPC.libraryBrowse, (q: BrowseQuery) => repo.browse(q ?? {}));
  handle(IPC.librarySeries, (payload: { key: string; onlineOnly?: boolean }) => repo.getSeries(payload.key, payload.onlineOnly));
  handle(IPC.librarySections, () => repo.sectionCounts());
  handle(IPC.libraryContinue, (payload: { limit?: number }) => repo.continueWatching(payload?.limit ?? 12));
  handle(IPC.libraryItem, (payload: { id: string }) => repo.getItem(payload.id));
  handle(IPC.libraryArtwork, (payload: { id: string }) => libraryArtwork(payload.id));
  handle(IPC.libraryOnlineVisibility, (payload: { action: 'remove' | 'restore'; workKeys: string[] }) => {
    if (!payload || (payload.action !== 'remove' && payload.action !== 'restore') ||
        !Array.isArray(payload.workKeys) || !payload.workKeys.length || payload.workKeys.length > 1000 ||
        payload.workKeys.some((key) => typeof key !== 'string' || !key.trim() || key.length > 2048)) {
      throw new Error('请选择有效的在线作品');
    }
    const changed = payload.action === 'remove' ? repo.removeOnlineWorks(payload.workKeys) : repo.restoreOnlineWorks(payload.workKeys);
    if (changed.length) {
      if (payload.action === 'remove') repairQueue?.pauseRemovedWork();
      else repairQueue?.start();
      broadcast(IPC.evLibrary, { reason: 'online-visibility' });
    }
    return changed;
  });
  handle(IPC.libraryGenresUpdate, (payload: { workKey: string; genres: Genre[] | null }) => {
    if (payload.genres !== null && !Array.isArray(payload.genres)) throw new Error('题材格式无效');
    repo.updateWorkGenres(payload.workKey, payload.genres);
    return { saved: true };
  });

  ipcMain.handle(IPC.playSurface, (event, bounds: VideoSurfaceBounds | null) => {
    if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) return;
    if (bounds !== null && (!bounds || typeof bounds !== 'object' ||
        ![bounds.x, bounds.y, bounds.width, bounds.height, bounds.scale].every(Number.isFinite) ||
        bounds.width <= 0 || bounds.height <= 0 || bounds.scale <= 0)) return;
    videoBounds = bounds;
    syncVideoSurface();
  });

  ipcMain.handle(IPC.playSurfaceOverlay, (event, top: unknown) => {
    if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) return;
    if (top !== null && (typeof top !== 'number' || !Number.isFinite(top) || top < 0 || !win.isFullScreen())) return;
    if (top === fullscreenOverlayTop) return;
    fullscreenOverlayTop = top;
    syncVideoSurface();
  });

  handle(IPC.playItem, (payload: { itemId: string; restart?: boolean }) => handlePlay(payload.itemId, payload.restart === true));

  handle(IPC.playVodSources, (payload: { itemId: string; refresh?: boolean }) =>
    listVodPlaybackSources(payload?.itemId, payload?.refresh === true));
  handle(IPC.playVodSwitch, (payload: { itemId: string; sourceId: string }) =>
    switchVodPlaybackSource(payload?.itemId, payload?.sourceId));
  handle(IPC.playVodScrape, (payload: { itemId: string }) => {
    const { current, session } = requireOnlinePlayback(payload?.itemId);
    if (pendingVodSwitch || session.quality?.phase === 'searching') {
      throw new Error('当前正在处理片源，请稍候');
    }
    const state = current.getState();
    const source = state.videoEnhancement?.source;
    if (!source || state.duration <= 0) throw new Error('请等待播放器读取视频画质');
    startVodScrape(session, current, source, true);
    sendPlayerState(state);
    return { started: true };
  });
  handle(IPC.playVodCancelScrape, (payload: { itemId: string }) => {
    const { current, session } = requireOnlinePlayback(payload?.itemId);
    return { cancelled: cancelVodScrape(session, current) };
  });

  handle(IPC.videoRepairTools, () => ({ available: Boolean(availableRepairTools()) }));
  handle(IPC.vodWorkActivity, (): VodWorkOverviewState => {
    const scrape = vodLibrary?.getWorkActivity();
    const scraping = new Set(scrape?.activeItemIds);
    if (vodPlayback && vodPlayback.scrapeRunning === vodPlayback.scrape.signal && !vodPlayback.scrape.signal.aborted) {
      scraping.add(vodPlayback.item.id);
    }
    const works = repo.listVodWorkActivity([...scraping], scrape?.queuedSources ?? []);
    const byWork = new Map(works.map((work) => [work.workKey, work]));
    for (const active of repairQueue?.getActiveRepairs() ?? []) {
      const item = repo.getItem(active.itemId);
      if (!item?.workKey) continue;
      const task = byWork.get(item.workKey)?.tasks.find(({ kind }) => kind === active.target);
      if (task) {
        (task.activeRepairs ??= []).push({ itemId: item.id, season: item.season, episode: item.episode, progress: active.progress });
      }
    }
    return { works, running: vodTaskPool.running, limit: vodTaskPool.limit };
  });
  handle(IPC.videoRepairProgress, (payload: { itemId: string; target?: VideoRepairTarget }) => {
    const target = payload?.target ?? '4k';
    if (!VIDEO_REPAIR_TARGETS.includes(target)) throw new Error('修复清晰度无效');
    const item = requireItem(payload?.itemId);
    if (requireSource(item.sourceId).kind !== 'online') return null;
    return repairQueue?.getProgress(item, target) ?? null;
  });
  handle(IPC.videoRepairQueue, (payload: { itemId: string; target: VideoRepairTarget }) => {
    const item = requireItem(payload?.itemId);
    if (!VIDEO_REPAIR_TARGETS.includes(payload?.target) || !isVideo(item)) throw new Error('视频修复请求无效');
    if (requireSource(item.sourceId).kind !== 'online') throw new Error('请从在线影库选择要修复的剧集');
    if (!repairQueue) throw new Error('视频修复尚未启动');
    repairQueue.enqueue(item.id, payload.target);
    return { queued: true };
  });

  handle(IPC.playCommand, runPlayerCommand);
  handle(IPC.playLive, handleLive);

  handle(IPC.playStop, async () => {
    cancelVodPlayback();
    ++playRequest;
    fullscreenOverlayTop = null;
    videoBounds = null;
    videoSurface?.hide();
    if (videoSurface && win?.isFullScreen()) win.setFullScreen(false);
    await runPlaybackWork(async () => {
      savePlaybackProgress();
      await controller?.stop();
    });
    return { stopped: true };
  });
}

/* ----------------------------- 启动 ----------------------------- */

async function bootstrap(): Promise<void> {
  const userData = app.getPath('userData');
  mkdirSync(userData, { recursive: true });
  repo = createRepository(join(userData, 'nebula.db'));
  favorites = createFavorites(repo);
  repo.scheduleOnlineQualityRefresh();
  settings = loadSettings();
  const storedTmdbCredential = repo.getSetting(TMDB_CREDENTIAL_KEY);
  if (typeof storedTmdbCredential === 'string') tmdbCredential = decryptSecret(storedTmdbCredential);
  tmdbSync = new TmdbSync(repo, () => tmdbCredential, electronFetch, (status) => {
    broadcast(IPC.evTmdbSync, status);
    if (status.phase !== 'running' && status.matched > 0) broadcast(IPC.evLibrary, { reason: 'tmdb-sync' });
  });
  mkdirSync(settings.cacheDir, { recursive: true });

  const located = await refreshMpvLocation();
  log('[nebula] mpv:', located.message);
  vodLibrary = new VodLibraryScraper(repo, (source) => {
    if (!mpvPath) return null;
    const candidate = providerFor(source);
    return candidate instanceof OnlineVideoProvider ? candidate : null;
  }, electronFetch, onVodLibraryChecked, (error) => log('[online] 影库高清核验未完成', error), vodTaskPool);
  repairQueue = new VideoRepairQueue(repo, availableRepairTools, () => join(settings.cacheDir, 'video-repairs'),
    (item, source) => {
      const saved = repo.getVodQuality(item.id);
      return saved?.upgrade && Date.now() - saved.checkedAt <= VOD_QUALITY_MAX_AGE
        ? Promise.resolve({ ...saved.upgrade.media, dimensions: saved.upgrade.dimensions }) : providerFor(source).resolvePlayUrl(item.path);
    }, (itemId) => {
      const state = controller?.getState();
      const session = state && vodPlaybackFor(state);
      if (state && session?.item.id === itemId) {
        addVideoRepairChoices(session);
        sendPlayerState(state);
      }
    }, (error) => log('[repair] 后台视频修复中断', error), undefined, vodTaskPool);
  if (settings.autoHdScrape) queueExistingVodSources();
  repairQueue.start();

  mobileSync = new MobileSync({ repo, providerFor: (id) => providerFor(requireSource(id)), artwork: libraryArtwork, isVideo,
    onProgress: () => broadcast(IPC.evLibrary, { reason: 'mobile-playback' }),
  });
  void mobileSync.resume();
  registerIpc();
  createWindow();
  void refreshLibrarySources();
  setInterval(() => void refreshLibrarySources(), 60_000).unref();
  log('[nebula] bootstrap 完成');
}

try {
  const logPath = initLogger(join(app.getPath('userData'), 'logs'));
  log('[boot] 启动', { electron: process.versions.electron, node: process.versions.node, logPath });
} catch (err) {
  console.error('[boot] 日志初始化失败', err);
}

if (!app.requestSingleInstanceLock()) {
  log('[boot] 未获取单实例锁（已有实例在运行），退出');
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  Menu.setApplicationMenu(null);

  void app.whenReady().then(bootstrap).catch((err) => {
    log('[nebula] 启动失败', err);
    startupError = err instanceof Error ? err.message : String(err);
    createWindow();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}

app.on('window-all-closed', () => {
  log('[app] window-all-closed → 退出');
  if (process.platform !== 'darwin') app.quit();
});

// 关键诊断：GPU / 渲染 / utility 子进程崩溃会让窗口消失，进而连带整个应用退出
app.on('child-process-gone', (_event, details) => {
  log('[crash] child-process-gone', {
    type: details.type,
    reason: details.reason,
    exitCode: details.exitCode,
    serviceName: (details as { serviceName?: string }).serviceName ?? null,
  });
});

process.on('uncaughtException', (err) => {
  log('[crash] uncaughtException', err);
});
process.on('unhandledRejection', (reason) => {
  log('[crash] unhandledRejection', reason);
});

app.on('before-quit', () => {
  quitting = true;
  vodLibrary?.cancel();
  repairQueue?.dispose();
  cancelVodPlayback();
  for (const scan of scanning.values()) scan.abort();
  mobileSync?.dispose();
  tmdbSync?.cancel();
  controller?.dispose();
  disposeAnime4kShader();
  repo?.close();
});

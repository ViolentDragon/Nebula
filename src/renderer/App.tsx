import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import {
  DEFAULT_PLAYER_CONFIG,
  GENRES,
  SECTION_LABEL,
  SOURCE_KIND_LABEL,
  type AppSettings,
  type BrowseQuery,
  type BrowseResult,
  type CatalogEntry,
  type ExternalPlayerInfo,
  type Genre,
  type MediaItem,
  type PlayerConfig,
  type PlayerEngine,
  type PlayerState,
  type ScanProgress,
  type SeriesSummary,
  type SourceConfig,
  type SourceKind,
  type StorageSource,
  type UpdateInfo,
} from '../shared/types';
import { CLOUD_DRIVES, type CloudDriveId } from '../shared/drives';
import { IPC } from '../shared/ipc-contract';
import { PLAYBACK_SHORTCUTS } from '../shared/playback-shortcuts';
import { call, Icon, PageHeading, type IconName } from './ui';
import { LocalPathPicker } from './LocalPathPicker';
import { ScanScopePage } from './ScanScopePage';
import { InlineVideo } from './InlineVideo';
import { LivePage } from './LivePage';
import type { LiveStream } from '../shared/live-streams';
import { PlayerControls, PLAYER_STATUS, fmtTime, type PlayerCommand } from './PlayerControls';
import { api, isBrowserPreview } from './api';
import { GitHubPresetList, OnlineSourceForm } from './OnlineSourceForm';
import { OnlineSearchResults } from './OnlineSearchResults';
import { MediaSourceBadges, mediaOrigins } from './MediaSourceBadges';
import { FavoriteButton, FavoritesPage } from './FavoritesPage';
import { Poster } from './Poster';
import { LibraryShowcase } from './LibraryShowcase';
import type { FavoriteAction, FavoriteSelection, FavoriteUpdate, FavoritesState } from '../shared/favorites';
import type { VodSearchHit, VodSelection } from '../shared/vod-search';
import { onlineSourceDisplayName, type OnlineImportResult } from '../shared/online-sources';
import { TmdbAttribution } from './TmdbSettings';
import { ScrapeSettings } from './ScrapeSettings';
import { VodSourceSettings } from './VodSourceSelector';
import { MobileSyncSettings } from './MobileSyncSettings';
import { usePointerMotion } from './motion';
import { DEFAULT_LIBRARY_MENU, type LibraryMenuKey } from '../shared/library-menu';
import { MenuOrderSettings } from './MenuOrderSettings';
import { DEFAULT_USER_PROFILE, type UserProfile } from '../shared/user-profile';
import { ProfileAvatar, ProfileSettings } from './ProfileSettings';

const PAGE_SIZE = 36;
type GenreFilter = Genre | 'untagged' | '';
type GenreEditTarget = { workKey: string; title: string; genres: Genre[] };
type SeriesData = { summary: SeriesSummary; items: MediaItem[] };
type ResumePoint = { item: MediaItem; position: number };
type SeriesPageData = SeriesData & { resume?: ResumePoint; initialSeason?: number };
type WatchSelection = { item: MediaItem; series: SeriesData | null };
type EpisodeOrder = 'asc' | 'desc';
type EpisodeSort = { order: EpisodeOrder; onChange: (order: EpisodeOrder) => void };
type ViewPosition = { top: number; trigger: HTMLElement | null; key?: string };

type NavKey = LibraryMenuKey | 'settings';
type SettingsSection = 'profile' | 'system' | 'sources' | 'playback' | 'vod-sources' | 'tmdb' | 'mobile' | 'updates';
type AddSourceSelection = 'cloud' | 'local' | 'webdav' | 'online' | CloudDriveId;
type Subpage =
  | { kind: 'add'; selection: AddSourceSelection }
  | { kind: 'browse'; source: StorageSource }
  | { kind: 'scan-scope'; source: StorageSource }
  | { kind: 'genre'; target: GenreEditTarget }
  | { kind: 'movie'; item: MediaItem };

function sourceDriveId(source: StorageSource): CloudDriveId | undefined {
  if (source.config.kind === 'aliyun') return 'aliyun';
  if (source.config.kind === 'webdav') return source.config.driveBrand;
}

function sourceKindLabel(source: StorageSource): string {
  return CLOUD_DRIVES.find((drive) => drive.id === sourceDriveId(source))?.name ?? SOURCE_KIND_LABEL[source.kind];
}

const NAV: Record<LibraryMenuKey, { label: string; icon: IconName }> = {
  all: { label: '影库首页', icon: 'home' },
  movie: { label: '电影', icon: 'movie' },
  tv: { label: '电视剧', icon: 'tv' },
  anime: { label: '动漫', icon: 'anime' },
  music: { label: '音乐', icon: 'music' },
  photo: { label: '照片', icon: 'photo' },
  continue: { label: '继续观看', icon: 'continue' },
  favorites: { label: '收藏', icon: 'bookmark' },
  live: { label: '电视直播', icon: 'broadcast' },
  online: { label: '在线片源', icon: 'link' },
};

const SETTINGS_SECTIONS: Array<{ id: SettingsSection; label: string; icon: IconName }> = [
  { id: 'profile', label: '个人信息', icon: 'person' },
  { id: 'system', label: '系统', icon: 'settings' },
  { id: 'sources', label: '存储源', icon: 'sources' },
  { id: 'playback', label: '播放设置', icon: 'play' },
  { id: 'vod-sources', label: '片源与刮削', icon: 'link' },
  { id: 'tmdb', label: '自动刮削', icon: 'scan' },
  { id: 'mobile', label: '手机同步', icon: 'link' },
  { id: 'updates', label: '关于与更新', icon: 'info' },
];

function RailGroup({ order, current, unreadFavorites, onNavigate }: {
  order: readonly LibraryMenuKey[];
  current: NavKey;
  unreadFavorites: number;
  onNavigate: (nav: LibraryMenuKey) => void;
}) {
  const rail = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const selected = rail.current?.querySelector<HTMLElement>('[aria-current="page"]');
    selected?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [current]);
  return <nav className="nav" aria-label="媒体库">
    <div ref={rail} className="nav__items">
      {order.map((key) => <button key={key}
        className={'nav__item' + (current === key ? ' is-active' : '')}
        aria-current={current === key ? 'page' : undefined} title={NAV[key].label} onClick={() => onNavigate(key)}>
        <Icon name={NAV[key].icon} />
        <span className="nav__label">{NAV[key].label}</span>
        {key === 'favorites' && unreadFavorites ? <span className="favorites-nav__count" aria-label={unreadFavorites + ' 部收藏有更新'}>
          {unreadFavorites > 99 ? '99+' : unreadFavorites}
        </span> : null}
      </button>)}
    </div>
  </nav>;
}

const SCAN_STAGE: Record<ScanProgress['phase'], string> = {
  connecting: '正在连接', listing: '正在遍历', parsing: '正在识别媒体',
  saving: '正在写入影库', done: '已完成', error: '失败', cancelled: '已取消',
};

function epLabel(item: MediaItem): string {
  if (item.episode === null) return item.year ? String(item.year) : '';
  const s = item.season !== null ? `S${String(item.season).padStart(2, '0')}` : '';
  const e = `E${String(item.episode).padStart(2, '0')}`;
  return `${s}${e}`;
}

export default function App() {
  const appMotion = usePointerMotion();
  const [nav, setNav] = useState<NavKey>('all');
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('profile');
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [menuOrder, setMenuOrder] = useState<LibraryMenuKey[] | null>(null);
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<'added' | 'title' | 'year' | 'rating'>('added');
  const [genre, setGenre] = useState<GenreFilter>('');
  const [page, setPage] = useState(0);
  const [entries, setEntries] = useState<CatalogEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [sources, setSources] = useState<StorageSource[]>([]);
  const [favorites, setFavorites] = useState<FavoritesState>({ groups: [], entries: [] });
  const [favoriteFilter, setFavoriteFilter] = useState('all');
  const favoriteKeys = useMemo(() => new Set(favorites.entries.map(({ workKey }) => workKey)), [favorites.entries]);
  const favoriteRequest = useRef(0);
  const sourceKinds = useMemo(() => new Map(sources.map(({ id, kind }) => [id, kind])), [sources]);
  const [continueList, setContinueList] = useState<Array<{ item: MediaItem; record: { position: number; duration: number } }>>([]);
  const [detail, setDetail] = useState<SeriesPageData | null>(null);
  const [player, setPlayer] = useState<PlayerState | null>(null);
  const [watch, setWatch] = useState<WatchSelection | null>(null);
  const [watchOpen, setWatchOpen] = useState(false);
  const [lastOnlineItem, setLastOnlineItem] = useState<MediaItem | null>(null);
  const [episodeOrder, setEpisodeOrder] = useState<EpisodeOrder>('desc');
  const episodeSort: EpisodeSort = { order: episodeOrder, onChange: setEpisodeOrder };
  const [scan, setScan] = useState<ScanProgress | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, notify] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [libraryVersion, setLibraryVersion] = useState(0);
  const [loadedBrowseKey, setLoadedBrowseKey] = useState('');
  const [continueVersion, setContinueVersion] = useState(0);
  const [continueLoading, setContinueLoading] = useState(false);
  const [continueError, setContinueError] = useState<string | null>(null);
  const [detailPending, setDetailPending] = useState<string | null>(null);
  const [libraryError, setLibraryError] = useState<string | null>(null);
  const [playError, setPlayError] = useState<{ item: MediaItem; message: string } | null>(null);
  const [subpage, setSubpage] = useState<Subpage | null>(null);
  const inlineVideo = window.nebula?.inlineVideo === true;
  const watching = watchOpen && watch !== null;
  const watchPlayer = watch && player?.itemId === watch.item.id ? player : null;
  const onlineWatch = watch && sourceKinds.get(watch.item.sourceId) === 'online' ? watch : null;
  const onlineItem = onlineWatch?.item ?? lastOnlineItem;
  const backgroundWatch = !watching && watch && (busy === watch.item.id ||
    (watchPlayer && watchPlayer.status !== 'idle' && watchPlayer.status !== 'ended')) ? watch : null;
  const isLive = nav === 'live';
  const livePlayer = isLive && player?.itemId?.startsWith('live:') ? player : null;
  const liveVideo = useRef<HTMLVideoElement>(null);
  const playbackFullscreen = (watching && watchPlayer?.fullscreen === true) || livePlayer?.fullscreen === true;
  const playRequest = useRef(0);
  const playActive = useRef(false);
  const watchReturn = useRef<ViewPosition | null>(null);
  const workspace = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const subpageReturn = useRef<ViewPosition | null>(null);
  const detailReturn = useRef<ViewPosition | null>(null);
  const libraryRequest = useRef(0);
  const detailRequest = useRef(0);

  const refreshLibrary = useCallback(() => setLibraryVersion((value) => value + 1), []);
  const isOnline = nav === 'online';
  const isCatalog = isOnline || nav === 'all' || nav === 'movie' || nav === 'tv' || nav === 'anime';
  const hasLibrary = nav !== 'settings' && nav !== 'continue' && nav !== 'favorites' && !isLive;
  const catalogTools = hasLibrary && !detail && !subpage && !watching;
  const browseKey = JSON.stringify([nav, sort, page, search.trim(), genre]);
  const scanning = scan && !['done', 'cancelled', 'error'].includes(scan.phase);
  const canScan = sources.some((source) => source.enabled && source.config.scanScope?.mode !== 'pending');

  const capturePosition = useCallback((): ViewPosition => {
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return { top: workspace.current?.scrollTop ?? 0, trigger, key: trigger?.dataset.returnKey };
  }, []);

  const restorePosition = useCallback(({ top, trigger, key }: ViewPosition) => {
    workspace.current?.scrollTo({ top, behavior: 'instant' });
    const target = trigger?.isConnected ? trigger : key
      ? workspace.current?.querySelector<HTMLElement>(`[data-return-key="${CSS.escape(key)}"]`)
      : null;
    target?.focus({ preventScroll: true });
  }, []);

  const openSubpage = (next: Subpage) => {
    setWatchOpen(false);
    ++detailRequest.current;
    setDetailPending(null);
    subpageReturn.current = capturePosition();
    setSubpage(next);
  };

  const openAddSource = (selection: AddSourceSelection) => openSubpage({ kind: 'add', selection });

  useLayoutEffect(() => {
    if (subpage) workspace.current?.scrollTo({ top: 0, behavior: 'instant' });
    if (!subpage && subpageReturn.current) {
      restorePosition(subpageReturn.current);
      subpageReturn.current = null;
    }
  }, [subpage, restorePosition]);

  useLayoutEffect(() => {
    if (detail && !subpage) workspace.current?.scrollTo({ top: 0, behavior: 'instant' });
    if (!detail && detailReturn.current) {
      restorePosition(detailReturn.current);
      detailReturn.current = null;
    }
  }, [detail, restorePosition]);

  useLayoutEffect(() => {
    if (watching || !watchReturn.current) return;
    restorePosition(watchReturn.current);
    watchReturn.current = null;
  }, [watching, restorePosition]);

  const loadSources = useCallback(async () => {
    try {
      setSources(await call<StorageSource[]>(IPC.sourcesList));
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err));
    }
  }, [notify]);

  const handleOnlineImport = async (origin: Subpage, result: Pick<OnlineImportResult, 'added' | 'skipped'>) => {
    setSubpage((current) => current === origin ? null : current);
    if (!isOnline) {
      setNav('settings');
      setSettingsSection('sources');
    }
    await loadSources();
    notify(result.added
      ? '已添加 ' + result.added + ' 个在线片源' + (result.skipped ? ' · 跳过已添加的 ' + result.skipped + ' 个' : '')
      : '这些在线片源已添加');
  };

  const handleSourceCreated = async (origin: Subpage, source: StorageSource) => {
    if (source.kind === 'online') {
      setSubpage((current) => current === origin ? null : current);
      if (!isOnline) {
        setNav('settings');
        setSettingsSection('sources');
      }
      await loadSources();
      void startScan(source.id);
      return;
    }
    setSubpage((current) => current === origin ? { kind: 'scan-scope', source } : current);
    await loadSources();
    notify('存储源已连接，请选择扫描范围');
  };

  const loadLibrary = useCallback(async () => {
    if (nav === 'settings' || nav === 'continue' || nav === 'favorites' || nav === 'live') return;
    const request = ++libraryRequest.current;
    setLoading(true);
    setLibraryError(null);
    try {
      const query: BrowseQuery = {
        sort,
        order: sort === 'title' ? 'asc' : 'desc',
        limit: PAGE_SIZE,
        offset: page * PAGE_SIZE,
        group: isCatalog ? 'catalog' : 'item',
      };
      const keyword = search.trim();
      if (nav === 'online') query.onlineCategory = 'all';
      else if (nav !== 'all' && (!isCatalog || !keyword)) query.section = nav;
      if (keyword) query.search = keyword;
      if (isCatalog && nav !== 'online' && genre) query.genre = genre;
      const res = await call<BrowseResult>(IPC.libraryBrowse, query);
      if (request !== libraryRequest.current) return;
      const lastPage = Math.max(0, Math.ceil(res.total / PAGE_SIZE) - 1);
      if (nav === 'online' && page > lastPage) {
        setPage(lastPage);
        return;
      }
      setEntries(res.entries ?? res.items.map((item) => ({ kind: 'item', item })));
      setTotal(res.total);
      setLoadedBrowseKey(browseKey);
    } catch (err) {
      if (request === libraryRequest.current) setLibraryError(err instanceof Error ? err.message : String(err));
    } finally {
      if (request === libraryRequest.current) setLoading(false);
    }
  }, [nav, sort, isCatalog, search, genre, page, browseKey]);

  const loadContinue = useCallback(async () => {
    setContinueLoading(true);
    setContinueError(null);
    try {
      const rows = await call<Array<{ item: MediaItem; record: { position: number; duration: number } }>>(
        IPC.libraryContinue,
        { limit: 24 },
      );
      setContinueList(rows);
    } catch (err) {
      setContinueError(err instanceof Error ? err.message : String(err));
    } finally {
      setContinueLoading(false);
    }
  }, []);

  const loadFavorites = useCallback(async () => {
    const request = ++favoriteRequest.current;
    try {
      const data = await call<FavoritesState>(IPC.favoritesList);
      if (request === favoriteRequest.current) setFavorites(data);
    } catch (error) { notify(error instanceof Error ? error.message : String(error)); }
  }, [notify]);

  const applyFavorite = useCallback(async (action: FavoriteAction) => {
    const request = ++favoriteRequest.current;
    try {
      const data = await call<FavoritesState>(IPC.favoritesApply, action);
      if (request === favoriteRequest.current) setFavorites(data);
      return data;
    } catch (error) {
      void loadFavorites();
      throw error;
    }
  }, [loadFavorites]);

  const toggleFavorite = (workKey: string) => {
    void applyFavorite({ type: favoriteKeys.has(workKey) ? 'remove' : 'add', workKey })
      .catch((error: Error) => notify(error.message));
  };

  const favoriteButton = (workKey: string | undefined, title: string, compact = false) => {
    if (!workKey || isBrowserPreview) return null;
    return <FavoriteButton title={title} saved={favoriteKeys.has(workKey)} compact={compact} onToggle={() => toggleFavorite(workKey)} />;
  };

  useEffect(() => {
    if (isBrowserPreview) return;
    void loadFavorites();
    return api.on<FavoriteUpdate[]>(IPC.evFavorites, (updates) => {
      void loadFavorites();
      const first = updates[0];
      if (first) notify(updates.length === 1 ? '《' + first.title + '》更新了 ' + first.episodes + ' 集'
        : updates.length + ' 部收藏剧集有更新');
    });
  }, [loadFavorites, notify]);

  useEffect(() => {
    if (nav !== 'favorites' || isBrowserPreview) return;
    void loadFavorites();
    return api.on<{ reason: string }>(IPC.evLibrary, ({ reason }) => {
      if (reason === 'scan-done' || reason === 'tmdb-sync' || reason === 'online-visibility') void loadFavorites();
    });
  }, [nav, loadFavorites]);

  useEffect(() => {
    void loadSources();
    void call<AppSettings>(IPC.settingsGet).then(setSettings).catch((err: Error) => notify(err.message));
    void call<UserProfile>(IPC.profileGet).then(setProfile).catch((err: Error) => {
      setProfile(DEFAULT_USER_PROFILE);
      notify(err.message);
    });
    void call<LibraryMenuKey[]>(IPC.libraryMenuGet).then(setMenuOrder).catch((err: Error) => {
      setMenuOrder([...DEFAULT_LIBRARY_MENU]);
      notify(err.message);
    });
    void call<{ mpvPath: string | null }>(IPC.mpvLocate).catch(() => undefined);
    const refreshSources = () => { void loadSources(); };
    window.addEventListener('focus', refreshSources);
    return () => window.removeEventListener('focus', refreshSources);
  }, [loadSources, notify]);

  useEffect(() => {
    if (!hasLibrary) return;
    setLoading(true);
    const timer = setTimeout(() => void loadLibrary(), search.trim() ? 160 : 0);
    return () => {
      clearTimeout(timer);
      ++libraryRequest.current;
    };
  }, [hasLibrary, libraryVersion, loadLibrary, search]);

  useEffect(() => {
    if (nav === 'continue' || nav === 'all') void loadContinue();
  }, [nav, continueVersion, loadContinue]);

  useEffect(() => {
    const off1 = api.on<ScanProgress>(IPC.evScan, (p) => {
      setScan(p);
      if (p.phase === 'done') {
        notify(`扫描完成：发现 ${p.found} 个媒体文件`);
        refreshLibrary();
      } else if (p.phase === 'error') {
        notify(`扫描失败：${p.message ?? '未知错误'}`);
      }
    });
    const off2 = api.on<PlayerState>(IPC.evPlayer, (s) => {
      if (playActive.current) setPlayer(s);
    });
    const off3 = api.on<{ reason: string }>(IPC.evLibrary, ({ reason }) => {
      if (reason === 'mobile-playback') {
        setContinueVersion((v) => v + 1);
        return;
      }
      refreshLibrary();
      if (reason === 'online-visibility') setContinueVersion((v) => v + 1);
      if (reason === 'source-added' || reason === 'scan-done') void loadSources();
    });
    return () => {
      off1();
      off2();
      off3();
    };
  }, [notify, refreshLibrary, loadSources]);

  const stopPlayback = useCallback(() => {
    if (!playActive.current) return;
    playActive.current = false;
    ++playRequest.current;
    setWatch(null);
    setWatchOpen(false);
    setPlayer(null);
    setBusy(null);
    setPlayError(null);
    void call(IPC.playStop).then(() => setContinueVersion((version) => version + 1))
      .catch((error: Error) => notify(error.message));
  }, [notify]);

  const startLive = useCallback(async (channel: LiveStream & { id: string }) => {
    playActive.current = true;
    const request = ++playRequest.current;
    setWatch(null);
    setWatchOpen(false);
    setBusy(null);
    setPlayError(null);
    setPlayer(null);
    try {
      await call(IPC.playLive, channel);
    } catch (error) {
      if (request === playRequest.current) {
        playActive.current = false;
        throw error;
      }
    }
  }, []);

  const leaveWatch = () => {
    setWatchOpen(false);
    detailReturn.current = null;
    subpageReturn.current = null;
    setDetail(null);
    setSubpage(null);
  };

  const continueWatch = useCallback(() => {
    watchReturn.current = capturePosition();
    setWatchOpen(true);
  }, [capturePosition]);

  const play = useCallback(async (item: MediaItem, series: SeriesData | null = null, restart = false) => {
    if (backgroundWatch?.item.id === item.id && !restart && watchPlayer?.status !== 'error') {
      continueWatch();
      return;
    }
    if (watch && !watching && watch.item.id !== item.id) stopPlayback();
    const request = ++playRequest.current;
    playActive.current = true;
    setBusy(item.id);
    setPlayError(null);
    const inApp = inlineVideo && settings?.player.engine !== 'external' &&
      (item.section === 'movie' || item.section === 'tv' || item.section === 'anime');
    if (inApp) {
      watchReturn.current ??= detailReturn.current ?? subpageReturn.current ?? capturePosition();
      setWatch({ item, series });
      setWatchOpen(true);
      if (!series && item.seriesKey) {
        void call<SeriesData | null>(IPC.librarySeries, { key: item.seriesKey, onlineOnly: isOnline }).then((data) => {
          if (data && request === playRequest.current) setWatch({ item, series: data });
        }).catch(() => undefined);
      }
    }
    try {
      const result = await call<{ mode: 'mpv' | 'external' | 'cancelled'; message: string }>(IPC.playItem, { itemId: item.id, restart });
      if (request !== playRequest.current) return;
      if (result.mode === 'external') {
        playActive.current = false;
        watchReturn.current = null;
        setWatch(null);
        setWatchOpen(false);
        setPlayer(null);
        notify(result.message);
      } else if (result.mode === 'mpv') {
        if (inApp && sourceKinds.get(item.sourceId) === 'online') setLastOnlineItem(item);
        if (!inApp) notify(result.message);
      }
    } catch (error) {
      if (request === playRequest.current) {
        setPlayError({ item, message: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      if (request === playRequest.current) setBusy(null);
    }
  }, [backgroundWatch, capturePosition, continueWatch, inlineVideo, isOnline, notify, settings?.player.engine,
    sourceKinds, stopPlayback, watch, watching, watchPlayer?.status]);

  const playerCmd: PlayerCommand = useCallback(async (command: string, value?: number | string) => {
    try {
      return (await call<{ handled: boolean }>(IPC.playCommand, { command, value })).handled;
    } catch {
      return false;
    }
  }, []);

  const canUsePlaybackKeys = (!watch || watching) && (player?.status === 'playing' || player?.status === 'paused');
  const playerFullscreen = (!watch || watching) && player?.fullscreen === true;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
      const shortcut = PLAYBACK_SHORTCUTS.find(({ code }) => code === event.code);
      if (!shortcut) return;
      if (isLive && !watching && shortcut.command === 'seek-relative') return;
      const video = liveVideo.current;
      const exitFullscreen = shortcut.command === "exit-fullscreen";
      const toggleFullscreen = shortcut.command === "fullscreen";
      const fullscreen = video ? document.fullscreenElement === video : playerFullscreen;
      if (exitFullscreen && !fullscreen) return;
      if (video ? !toggleFullscreen && !exitFullscreen && shortcut.command !== "toggle-pause"
        : !canUsePlaybackKeys && !(fullscreen && (toggleFullscreen || exitFullscreen))) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      const playbackKey = shortcut.code === "Space" || shortcut.code === "Enter" || shortcut.code === "NumpadEnter";
      const editing = playbackKey ? "input:not([type=range]), textarea, select" : "input, textarea, select";
      if (!exitFullscreen && (target?.isContentEditable || target?.closest(editing))) return;
      event.preventDefault();
      if (event.repeat && !shortcut.repeat) return;

      if (!video) {
        void playerCmd(shortcut.command, shortcut.value);
      } else if (shortcut.command === "toggle-pause") {
        if (video.paused) void video.play().catch(() => undefined);
        else video.pause();
      } else if (fullscreen) {
        void document.exitFullscreen().catch(() => undefined);
      } else {
        void video.requestFullscreen().catch(() => undefined);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [canUsePlaybackKeys, playerFullscreen, isLive, watching, playerCmd]);

  const startScan = useCallback(
    async (sourceId?: string) => {
      try {
        notify(sourceId ? '开始扫描…' : '开始扫描全部启用的源…');
        const summaries = await call<Array<{ found: number; added: number; error: string | null }>>(IPC.scanStart, {
          sourceId,
        });
        for (const s of summaries) {
          if (s.error) notify(`扫描有问题：${s.error}`);
        }
        refreshLibrary();
        await loadSources();
      } catch (err) {
        notify(err instanceof Error ? err.message : String(err));
      }
    },
    [notify, refreshLibrary, loadSources],
  );

  const openSeries = async (key: string, resume?: ResumePoint) => {
    const origin = capturePosition();
    const request = ++detailRequest.current;
    setDetailPending(key);
    try {
      const res = await call<SeriesData | null>(IPC.librarySeries, { key, onlineOnly: isOnline });
      if (request !== detailRequest.current) return;
      if (!res) throw new Error('该剧集已从影库移除');
      detailReturn.current = origin;
      setDetail({ ...res, resume });
    } catch (err) {
      if (request === detailRequest.current) notify(err instanceof Error ? err.message : String(err));
    } finally {
      if (request === detailRequest.current) setDetailPending(null);
    }
  };

  const openVodResult = async (hit: VodSearchHit) => {
    const origin = capturePosition();
    const request = ++detailRequest.current;
    setDetailPending(hit.source + ':' + hit.id);
    try {
      const result = await call<VodSelection>(IPC.onlineVodOpen, { source: hit.source, id: hit.id, title: hit.title });
      if (request !== detailRequest.current) return;
      if (result.kind === 'series') {
        detailReturn.current = origin;
        setDetail({ summary: result.summary, items: result.items, initialSeason: result.initialSeason });
      } else {
        openSubpage({ kind: 'movie', item: result.item });
      }
    } catch (error) {
      if (request === detailRequest.current) notify(error instanceof Error ? error.message : String(error));
    } finally {
      if (request === detailRequest.current) setDetailPending(null);
    }
  };

  const openFavorite = async (workKey: string) => {
    const origin = capturePosition();
    const request = ++detailRequest.current;
    setDetailPending(workKey);
    try {
      const selected = await call<FavoriteSelection | null>(IPC.favoritesOpen, { workKey });
      if (request !== detailRequest.current) return;
      if (!selected) throw new Error('这部收藏作品暂时无法在影库中找到');
      if (selected.kind === 'series') {
        detailReturn.current = origin;
        setDetail({ summary: selected.summary, items: selected.items });
      } else {
        openSubpage({ kind: 'movie', item: selected.item });
      }
      if (favorites.entries.some((entry) => entry.workKey === workKey && entry.unread > 0)) {
        void applyFavorite({ type: 'read', workKey }).catch((error: Error) => notify(error.message));
      }
    } catch (error) {
      if (request === detailRequest.current) notify(error instanceof Error ? error.message : String(error));
    } finally {
      if (request === detailRequest.current) setDetailPending(null);
    }
  };

  const openItem = (item: MediaItem, position?: number) => {
    if (item.seriesKey) {
      void openSeries(item.seriesKey, position === undefined ? undefined : { item, position });
    } else {
      void play(item);
    }
  };

  const updateSettings = useCallback(
    async (patch: Partial<AppSettings>) => {
      setSettings(await call<AppSettings>(IPC.settingsUpdate, patch));
    },
    [],
  );

  const navLabel = nav === 'settings' ? '设置' : NAV[nav].label;

  const changeNav = (next: NavKey) => {
    watchReturn.current = null;
    if (watch) setWatchOpen(false);
    else stopPlayback();
    ++detailRequest.current;
    subpageReturn.current = null;
    detailReturn.current = null;
    setSubpage(null);
    setNav(next);
    setDetail(null);
    setDetailPending(null);
    setPage(0);
    setGenre('');
    setSearch('');
    setPlayError(null);
    if (next !== nav) {
      setEntries([]);
      setTotal(0);
      setLibraryError(null);
      setLoading(true);
    }
    workspace.current?.scrollTo({ top: 0, behavior: 'instant' });
  };

  const openSettings = (section: SettingsSection) => {
    changeNav('settings');
    setSettingsSection(section);
  };

  const openVodSettings = async () => {
    if (watchPlayer?.fullscreen && !await playerCmd('exit-fullscreen')) return;
    openSettings('vod-sources');
  };

  useEffect(() => {
    if (!catalogTools) return;
    const focusSearch = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        searchInput.current?.focus();
      }
    };
    window.addEventListener('keydown', focusSearch);
    return () => window.removeEventListener('keydown', focusSearch);
  }, [catalogTools]);

  return (
    <div ref={appMotion} className={playbackFullscreen ? "app app--playback-fullscreen" : "app"}>
      <div className="window-drag" aria-hidden="true" />
      <header className="sidebar application-header">
        <button className="brand brand__home" type="button" aria-label="影库首页" onClick={() => changeNav('all')}>
          <ProfileAvatar src={null} className="brand__mark" />
          <span className="brand__identity">
            <strong className="brand__name">Nebula</strong>
            <small className="brand__sub">{isBrowserPreview ? '浏览器版' : '星云影库'}</small>
          </span>
        </button>
        <RailGroup order={(menuOrder ?? DEFAULT_LIBRARY_MENU).filter((key) => !isBrowserPreview || key !== 'favorites')}
          unreadFavorites={favorites.entries.filter(({ unread }) => unread > 0).length} current={nav} onNavigate={changeNav} />
        <button className="brand__button profile-trigger" aria-label="设置" title="设置"
          aria-current={nav === 'settings' ? 'page' : undefined} onClick={() => openSettings('profile')}>
          <span className="profile-trigger__name" title={profile?.name ?? 'Nebula'}>{profile?.name ?? 'Nebula'}</span>
          <ProfileAvatar src={profile?.avatar ?? null} className="profile-trigger__avatar" />
          <Icon name="settings" />
        </button>
      </header>

      <main className="main">
        {watching && watch ? <WatchPage selection={watch} player={watchPlayer} opening={busy === watch.item.id} episodeSort={episodeSort}
          online={Boolean(onlineWatch)} onOpenSettings={onlineWatch ? () => void openVodSettings() : undefined}
          error={playError?.item.id === watch.item.id ? playError.message : null}
          onBack={leaveWatch} onStop={() => { stopPlayback(); leaveWatch(); }}
          onPlay={(item, restart) => void play(item, watch.series, restart)} onCommand={playerCmd} /> : null}

        <header className="topbar" hidden={watching || (isLive && !backgroundWatch) || (!catalogTools && !backgroundWatch)}>
          <div className="topbar__title">
            <Icon name={nav === 'settings' ? 'settings' : NAV[nav].icon} />
            <span key={nav} className="topbar__name">{navLabel}</span>
          </div>
          <div className="topbar__spacer">
            {backgroundWatch ? <BackgroundPlayback selection={backgroundWatch} player={watchPlayer}
              onContinue={continueWatch} onClose={stopPlayback} /> : null}
          </div>
          {catalogTools ? <>
            <label className="catalog-search">
              <Icon name="search" />
              <input ref={searchInput} type="search" className="search" aria-label="搜索媒体" placeholder="搜索片名、剧名…" value={search}
                maxLength={100} onChange={(e) => {
                  ++detailRequest.current;
                  setDetailPending(null);
                  setSearch(e.target.value);
                  setPage(0);
                }} />
              {!search ? <kbd aria-hidden="true">Ctrl K</kbd> : null}
            </label>
            <select aria-label="作品排序" className="select" value={sort} onChange={(e) => { setSort(e.target.value as typeof sort); setPage(0); }}>
              <option value="added">最近添加</option>
              <option value="title">按标题</option>
              <option value="year">按年份</option>
              <option value="rating">按评分</option>
            </select>
          </> : null}
        </header>
        {isLive && !watching ? <LivePage desktop={!isBrowserPreview} videoRef={liveVideo} player={livePlayer}
          playerCmd={playerCmd} onStart={startLive} onStop={stopPlayback} /> : null}

        {!watching && !isLive && scan && scanning ? (
          <div className="scanbar" role="status">
            <span className="spinner" aria-hidden="true" />
            <span>
              {scan.sourceName} · {SCAN_STAGE[scan.phase]} · 已遍历 {scan.scanned} · 发现 {scan.found}
            </span>
            <span className="scanbar__path">{scan.currentPath ?? ''}</span>
            <button className="btn btn--ghost btn--sm" onClick={() => void call(IPC.scanCancel, { sourceId: scan.sourceId })}>
              取消
            </button>
          </div>
        ) : null}

        {playError && !subpage && !watching ? <div className="play-error app-message" role="alert">
          <span>{playError.message}</span>
          <button className="btn btn--ghost btn--sm" onClick={() => void play(playError.item)}>重试播放</button>
          <button className="btn btn--icon" aria-label="关闭播放提示" onClick={() => setPlayError(null)}><Icon name="close" /></button>
        </div> : null}

        <div className="app-status" role="status">
          {notice && !watching ? <div className="app-message">
            <span>{notice}</span>
            <button className="btn btn--icon" aria-label="关闭提示" onClick={() => notify(null)}><Icon name="close" /></button>
          </div> : null}
        </div>

        <div className="workspace-scroll" ref={workspace} hidden={watching || isLive}>
          <div className="workspace-page" hidden={Boolean(subpage)}>
        {nav === 'settings' ? (
          <SettingsPanel settings={settings} onSave={updateSettings}
            section={settingsSection} onSection={setSettingsSection}
            vodSourceSettings={<VodSourceSettings item={onlineItem}
              episode={onlineItem?.episode != null ? episodeDisplayLabel(onlineItem) : null}
              player={onlineWatch ? watchPlayer : null}
              onContinue={onlineWatch && backgroundWatch ? continueWatch : undefined} />}
            profileSettings={<ProfileSettings profile={profile} onSave={async (draft) => {
              setProfile(await call<UserProfile>(IPC.profileUpdate, { profile: draft }));
            }} />}
            menuSettings={<MenuOrderSettings order={menuOrder} items={NAV} onSave={async (order) => {
              setMenuOrder(await call<LibraryMenuKey[]>(IPC.libraryMenuUpdate, { order }));
            }} />}
            sourceSettings={(
              <>
                <SourcesPanel
                  sources={sources}
                  onAdd={() => openAddSource('cloud')}
                  onRemove={async (id) => {
                    await call(IPC.sourcesRemove, { id });
                    await loadSources();
                    refreshLibrary();
                    notify('已移除存储源');
                  }}
                  onTest={(id) => call<{ ok: boolean; message: string }>(IPC.sourcesTest, { id })}
                  onScan={(id) => void startScan(id)}
                  onScanAll={() => void startScan()} canScanAll={canScan && !scanning}
                  scanning={scan && scanning ? scan.sourceId : null}
                  onBrowse={(source) => openSubpage({ kind: 'browse', source })}
                  onScope={(source) => openSubpage({ kind: 'scan-scope', source })}
                />
                <div className="surface settings-section">
                  <CloudDrivePicker sources={sources} onChoose={openAddSource} />
                </div>
              </>
            )} />
        ) : detail ? (
          <SeriesDetail
            key={detail.summary.key + ':' + (detail.initialSeason ?? detail.resume?.item.id ?? '')}
            data={detail}
            episodeSort={episodeSort}
            favoriteAction={favoriteButton('series:' + detail.summary.key, detail.summary.title)}
            origins={mediaOrigins(detail.summary, sourceKinds)}
            onBack={() => { if (!watch) stopPlayback(); setDetail(null); setPlayError(null); }}
            onPlay={(item) => void play(item, detail)}
            onEdit={() => openSubpage({ kind: 'genre', target: { workKey: `series:${detail.summary.key}`, title: detail.summary.title, genres: detail.summary.genres } })}
            busy={busy}
          />
        ) : isLive ? null : nav === 'favorites' ? (
          <FavoritesPage state={favorites} filter={favoriteFilter} pending={detailPending}
            onFilter={setFavoriteFilter} onApply={applyFavorite} onOpen={(workKey) => void openFavorite(workKey)} />
        ) : nav === 'continue' ? (
          <section className="continue-view" aria-busy={continueLoading}>
            <PageHeading title="继续观看" icon="continue" description={continueList.length ? `${continueList.length} 项观看记录` : '从上次的播放位置继续'} />
            {continueError ? <div className="play-error" role="alert"><span>{continueError}</span><button className="btn btn--ghost" onClick={() => void loadContinue()}>重试</button></div>
            : continueLoading && !continueList.length ? <LoadingCards />
            : continueList.length === 0 ? (
              <Empty icon="continue" title="还没有观看记录" text="开始播放影片后，观看进度会保存在这里。"
                action={<button className="btn btn--primary" onClick={() => changeNav('all')}>浏览影库 <Icon name="forward" /></button>} />
            ) : (
              <div className="catalog-grid continue-grid">{continueList.map(({ item, record }) => (
                <button key={item.id} className="card" data-motion="tilt" data-return-key={"continue:" + item.id}
                  disabled={busy === item.id || Boolean(item.seriesKey && detailPending === item.seriesKey)}
                  onClick={() => openItem(item, record.position)}>
                  <div className="catalog-card__image">
                    <Poster item={item} />
                    <div className="catalog-card__labels">
                      <MediaSourceBadges origins={mediaOrigins(item, sourceKinds)} />
                    </div>
                    <span className="card__shine" aria-hidden="true" />
                    <span className="catalog-card__action" aria-hidden="true"><Icon name="play" /></span>
                  </div>
                  <div className="card__body">
                    <div className="card__title">{item.seriesTitle ?? item.title}</div>
                    <div className="card__meta">
                      {epLabel(item) ? `${epLabel(item)} · ` : ''}看到 {fmtTime(record.position)}
                      {record.duration > 0 ? ` / ${fmtTime(record.duration)}` : ''}
                    </div>
                    <div className="progress">
                      <div
                        className="progress__bar"
                        style={{ width: `${record.duration > 0 ? Math.min(100, (record.position / record.duration) * 100) : 0}%` }}
                      />
                    </div>
                  </div>
                </button>
              ))}</div>
            )}
          </section>
        ) : (
          <LibraryView key={nav} home={nav === 'all'} video={isCatalog} label={navLabel} entries={entries} sourceKinds={sourceKinds}
            favoriteButton={favoriteButton}
            recent={continueList} onResume={(item, position) => openItem(item, position)} onHistory={() => changeNav('continue')}
            online={isOnline} selectionScope={loadedBrowseKey === browseKey ? browseKey : null}
            sourceCount={isOnline ? sources.filter((source) => source.kind === 'online' && source.enabled).length : sources.length}
            total={total} loading={loading} error={libraryError} search={search} genre={genre} page={page} busy={busy}
            onlineSearch={!isBrowserPreview && isCatalog && search.trim() ? <OnlineSearchResults key={search.trim()}
              keyword={search.trim()} pending={detailPending} onOpen={(hit) => void openVodResult(hit)} /> : null}
            detailPending={detailPending} onAddSource={() => openAddSource('cloud')} onSources={() => openSettings('sources')}
            onRetry={refreshLibrary} onGenre={(value) => { setGenre(value); setPage(0); }} onClear={() => { setSearch(''); setGenre(''); setPage(0); }}
            onPage={setPage} onOpenSeries={(key) => void openSeries(key)} onOpenItem={openItem}
            onOpenMovie={(item) => openSubpage({ kind: 'movie', item })}
            onEdit={(target) => openSubpage({ kind: 'genre', target })} />
        )}
          </div>
          {subpage?.kind === 'movie' ? <MovieDetail item={subpage.item} origins={mediaOrigins(subpage.item, sourceKinds)}
            favoriteAction={favoriteButton(subpage.item.workKey, subpage.item.title)} busy={busy === subpage.item.id}
            onBack={() => { if (!watch) stopPlayback(); setSubpage(null); }} onPlay={() => void play(subpage.item)}
            error={playError?.item.id === subpage.item.id ? playError.message : null} /> : null}
          {subpage?.kind === 'genre' ? <GenrePage target={subpage.target} onClose={() => setSubpage(null)} onSave={async (genres) => {
            await call(IPC.libraryGenresUpdate, { workKey: subpage.target.workKey, genres });
            if (detail) {
              setDetail((current) => current ? { ...current, summary: { ...current.summary, genres: genres ?? current.summary.genres } } : current);
              if (!genres) {
                const result = await call<SeriesData | null>(IPC.librarySeries, { key: detail.summary.key, onlineOnly: isOnline }).catch(() => null);
                if (result) setDetail((current) => current?.summary.key === result.summary.key ? { ...current, ...result } : current);
              }
            }
            setSubpage((current) => current === subpage ? null : current);
            refreshLibrary();
            notify('题材已更新');
          }} /> : null}
          {subpage?.kind === 'browse' ? <BrowsePage key={subpage.source.id} source={subpage.source} onClose={() => setSubpage(null)}
            onScope={() => setSubpage({ kind: 'scan-scope', source: subpage.source })} /> : null}
          {subpage?.kind === 'scan-scope' ? <ScanScopePage key={subpage.source.id} source={subpage.source}
            allowScan={!isBrowserPreview} onBack={() => setSubpage(null)} onSave={async (scope, scanNow) => {
              const updated = await call<StorageSource>(IPC.sourcesScanScope, { sourceId: subpage.source.id, scope });
              setSubpage((current) => current === subpage ? null : current);
              setNav('settings');
              setSettingsSection('sources');
              await loadSources();
              if (scanNow) void startScan(updated.id);
              else notify('扫描范围已保存');
            }} /> : null}
          {subpage?.kind === 'add' ? <AddSourcePage key={subpage.selection} sources={sources} initialSelection={subpage.selection}
            onClose={() => setSubpage(null)} onCreated={(source) => handleSourceCreated(subpage, source)}
            onImported={(result) => handleOnlineImport(subpage, result)} /> : null}
        </div>

        {!watch && !isLive && player && player.status !== 'idle' ?
          <PlayerControls player={player} playerCmd={playerCmd} onStop={stopPlayback} /> : null}
      </main>
    </div>
  );
}

function BackgroundPlayback({ selection, player, onContinue, onClose }: {
  selection: WatchSelection;
  player: PlayerState | null;
  onContinue: () => void;
  onClose: () => void;
}) {
  const { item, series } = selection;
  const title = series?.summary.title ?? item.seriesTitle ?? item.title;
  const status = player?.vodSwitch?.phase === 'switching' ? '正在切换片源'
    : player?.status === 'playing' && player.pausedForCache ? '正在缓冲' : PLAYER_STATUS[player?.status ?? 'loading'];
  return <section className="topbar-playback" aria-label="后台播放">
    <div className="topbar-playback__program">
      <strong title={title}>{title}</strong>
      <span>{status}{item.episode !== null ? ' · ' + episodeDisplayLabel(item) : ''}</span>
    </div>
    <div className="topbar-playback__actions">
      <button type="button" className="btn btn--ghost btn--sm" onClick={onContinue}>
        <Icon name="play" /> 继续观看
      </button>
      <button type="button" className="btn btn--ghost btn--sm" onClick={onClose}>
        <Icon name="close" /> 关闭播放
      </button>
    </div>
  </section>;
}

function WatchPage({ selection, player, opening, online, error, onBack, onStop, onPlay, onCommand, onOpenSettings, episodeSort }: {
  selection: WatchSelection;
  episodeSort: EpisodeSort;
  online: boolean;
  player: PlayerState | null;
  opening: boolean;
  error: string | null;
  onBack: () => void;
  onStop: () => void;
  onPlay: (item: MediaItem, restart?: boolean) => void;
  onCommand: PlayerCommand;
  onOpenSettings?: () => void;
}) {
  const { item, series } = selection;
  const title = series?.summary.title ?? item.seriesTitle ?? item.title;
  const episode = item.episode !== null ? episodeDisplayLabel(item) : null;
  const orderedEpisodes = useMemo(() => series ? groupSeasons(series.items).flatMap(([, list]) => list) : [], [series]);
  const currentIndex = orderedEpisodes.findIndex(({ id }) => id === item.id);
  const previous = currentIndex > 0 ? orderedEpisodes[currentIndex - 1] : undefined;
  const next = currentIndex >= 0 ? orderedEpisodes[currentIndex + 1] : undefined;
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  const playbackError = error ?? (!opening && player?.status === 'error' && player.vodSwitch?.phase !== 'switching'
    ? player.error ?? '播放失败' : null);
  return (
    <section className="watch-page" aria-labelledby="watch-title">
      <header className="watch-header">
        <button className="btn btn--ghost watch-header__back" onClick={onBack}><Icon name="back" /> 返回影库</button>
        <div className="watch-header__identity">
          <h1 id="watch-title" ref={heading} tabIndex={-1}>{title}</h1>
          {episode || item.year ? <span>{episode ?? item.year}</span> : null}
        </div>
        <div className="watch-header__format">
          {item.resolution ? <span>{item.resolution}</span> : null}
          {item.videoCodec ? <span>{item.videoCodec}</span> : null}
          {player?.status === 'playing' || player?.status === 'paused' ? (
            <span className="watch-header__signal" data-playing={player.status === 'playing'}>{PLAYER_STATUS[player.status]}</span>
          ) : null}
        </div>
      </header>
      <div className={series ? "watch-layout watch-layout--series" : "watch-layout"}>
        <div className="watch-screen">
          <InlineVideo player={player} opening={opening} error={playbackError} onRetry={() => onPlay(item)} />
          {player && (!playbackError || (online && player.vodSourceId)) ?
            <PlayerControls key={item.id} player={player} playerCmd={onCommand} onStop={onStop}
            media={{ title, episode }} onOpenSettings={onOpenSettings} onRestart={player.status === 'ended' ? () => onPlay(item, true) : undefined}
            previous={previous ? { title: episodeDisplayLabel(previous), play: () => onPlay(previous) } : undefined}
            next={next ? { title: episodeDisplayLabel(next), play: () => onPlay(next) } : undefined} /> : null}
        </div>
        {series ? <WatchEpisodes key={series.summary.key + ':' + (item.season ?? 1)} series={series}
          activeItem={item} busy={opening ? item.id : null} onPlay={onPlay} episodeSort={episodeSort} /> : null}
      </div>
    </section>
  );
}

function Empty({ title, text, icon, action }: { title: string; text: string; icon: IconName; action?: ReactNode }) {
  return (
    <div className="empty">
      <span className="empty__mark"><Icon name={icon} /></span>
      <h2>{title}</h2>
      <p>{text}</p>
      {action}
    </div>
  );
}

function LoadingCards({ portrait = false }: { portrait?: boolean }) {
  return <div className="catalog-grid skeleton-grid" data-portrait={portrait} role="status" aria-label="正在加载">
    {Array.from({ length: 6 }, (_, index) => <div key={index} className="skeleton-card" aria-hidden="true"><div /><span /><span /></div>)}
  </div>;
}

function LibraryView({ home, video, online, onlineSearch, selectionScope, label, entries, sourceKinds, favoriteButton, total, loading, error, search, genre, page, busy, sourceCount, detailPending,
  recent, onResume, onHistory, onRetry, onGenre, onClear, onPage, onOpenSeries, onOpenMovie, onOpenItem, onEdit, onAddSource, onSources }: {
  home: boolean;
  recent: Array<{ item: MediaItem; record: { position: number; duration: number } }>;
  onResume: (item: MediaItem, position: number) => void;
  onHistory: () => void;
  video: boolean;
  online: boolean;
  onlineSearch?: ReactNode;
  selectionScope: string | null;
  label: string;
  entries: CatalogEntry[];
  sourceKinds: ReadonlyMap<string, SourceKind>;
  favoriteButton: (key: string | undefined, title: string, compact?: boolean) => ReactNode;
  total: number;
  loading: boolean;
  error: string | null;
  search: string;
  genre: GenreFilter;
  page: number;
  busy: string | null;
  sourceCount: number;
  detailPending: string | null;
  onRetry: () => void;
  onGenre: (value: GenreFilter) => void;
  onClear: () => void;
  onPage: (page: number) => void;
  onOpenSeries: (key: string) => void;
  onOpenMovie: (item: MediaItem) => void;
  onOpenItem: (item: MediaItem) => void;
  onEdit: (target: GenreEditTarget) => void;
  onAddSource: () => void;
  onSources: () => void;
}) {
  const results = useRef<HTMLDivElement>(null);
  const [selection, setSelection] = useState<Set<string> | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [recentlyRemoved, setRecentlyRemoved] = useState<string[]>([]);
  const [batchError, setBatchError] = useState<string | null>(null);
  const allowBatchRemove = online && !isBrowserPreview;
  const selecting = allowBatchRemove && selectionScope !== null && selection !== null;
  const visibleKeys = entries.flatMap(({ workKey }) => workKey ? [workKey] : []);
  const selectedKeys = selecting ? visibleKeys.filter((key) => selection.has(key)) : [];
  const allSelected = visibleKeys.length > 0 && selectedKeys.length === visibleKeys.length;
  const batchDisabled = updating || loading || selectionScope === null || Boolean(error);

  useLayoutEffect(() => {
    setSelection(null);
    setConfirming(false);
    setBatchError(null);
  }, [selectionScope]);

  const toggleWork = (key: string) => {
    setSelection((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const changeVisibility = async (action: 'remove' | 'restore', workKeys: string[]) => {
    setUpdating(true);
    setBatchError(null);
    try {
      const changed = await call<string[]>(IPC.libraryOnlineVisibility, { action, workKeys });
      setRecentlyRemoved(action === 'remove' ? changed : []);
      setConfirming(false);
      setSelection(null);
    } catch (error) {
      setBatchError(error instanceof Error ? error.message : String(error));
    } finally {
      setUpdating(false);
    }
  };

  const popular: Genre[] = ['剧情', '古装', '悬疑', '喜剧', '爱情', '科幻', '动画'];
  const filtered = Boolean(search.trim() || (!online && genre));
  const showHero = home && !filtered && page === 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const goToPage = (value: number) => {
    onPage(value);
    results.current?.scrollIntoView({ block: 'start' });
  };

  return (
    <section className="library-view">
      {showHero ? <LibraryShowcase entries={entries} total={total} sources={sourceCount} loading={loading}
        recent={recent} sourceKinds={sourceKinds} onResume={onResume} onHistory={onHistory}
        onSources={sourceCount ? onSources : onAddSource}
        onOpen={(entry) => entry.kind === 'series' ? onOpenSeries(entry.series.key) : onOpenItem(entry.item)}
        onBrowse={() => { results.current?.focus({ preventScroll: true }); results.current?.scrollIntoView({ block: 'start' }); }} /> : null}

      {!showHero ? <PageHeading
        title={search.trim() ? '搜索结果' : label}
        icon={search.trim() ? 'search' : Object.values(NAV).find((entry) => entry.label === label)?.icon}
        description={search.trim() ? `关键词「${search.trim()}」` : undefined}
      /> : null}

      {onlineSearch}
      <div className="catalog-results" ref={results} tabIndex={-1} aria-busy={loading}>
        <div className="catalog-heading">
          {showHero ? <h2>全部作品</h2> : onlineSearch ? <h2>已收录作品</h2> : null}
          <span>{loading ? '正在加载…' : `${total.toLocaleString('zh-CN')} ${video ? '部作品' : '项'}`}</span>
          {allowBatchRemove && (visibleKeys.length || selecting) ? <div className="catalog-batch" role="group" aria-label="批量移除在线作品">
            {selecting ? <>
              <span role="status">已选 {selectedKeys.length} 部</span>
              <button type="button" className="btn btn--ghost btn--sm" disabled={batchDisabled || confirming || !visibleKeys.length}
                onClick={() => setSelection(new Set(allSelected ? [] : visibleKeys))}>{allSelected ? '取消全选' : '全选本页'}</button>
              <button type="button" className="btn btn--ghost btn--sm" disabled={batchDisabled || confirming || !selectedKeys.length}
                onClick={() => { setBatchError(null); setConfirming(true); }}>移除所选</button>
              <button type="button" className="btn btn--ghost btn--sm" disabled={updating}
                onClick={() => { setConfirming(false); setSelection(null); setBatchError(null); }}>取消</button>
            </> : <button type="button" className="btn btn--ghost btn--sm" disabled={batchDisabled}
              onClick={() => setSelection(new Set())}>批量移除</button>}
          </div> : null}
          {filtered ? <button className="btn btn--ghost btn--sm" onClick={onClear}>清除筛选</button> : null}
        </div>
        {selecting && confirming ? <div className="catalog-batch-notice" role="group" aria-label="确认移除">
          <p>将从在线影库移除 {selectedKeys.length} 部作品，之后刷新也会保持移除。</p>
          <div className="row">
            <button type="button" className="btn btn--ghost btn--sm" disabled={updating} autoFocus
              onClick={() => { setConfirming(false); setBatchError(null); }}>返回选择</button>
            <button type="button" className="btn btn--danger btn--sm" disabled={batchDisabled || !selectedKeys.length}
              onClick={() => void changeVisibility('remove', selectedKeys)}>{updating ? '正在移除…' : '确认移除'}</button>
          </div>
        </div> : null}
        {recentlyRemoved.length > 0 && !selecting ? <div className="catalog-batch-notice">
          <span role="status">已移除 {recentlyRemoved.length} 部在线作品</span>
          <button type="button" className="btn btn--ghost btn--sm" disabled={updating}
            onClick={() => void changeVisibility('restore', recentlyRemoved)}>撤销移除</button>
        </div> : null}
        {batchError ? <div className="play-error" role="alert">{batchError}</div> : null}
        {video && !online && (total > 0 || filtered) ? <div className="catalog-filters" role="group" aria-label="题材筛选">
          <div className="catalog-filters__quick">
            <button className="filter-chip" aria-pressed={genre === ''} onClick={() => onGenre('')}>全部题材</button>
            {popular.map((value) => <button key={value} className="filter-chip" aria-pressed={genre === value} onClick={() => onGenre(value)}>{value}</button>)}
          </div>
          <select className="select genre-select" aria-label="更多题材" value={genre && !popular.includes(genre as Genre) ? genre : ''}
            onChange={(e) => onGenre(e.target.value as GenreFilter)}>
            <option value="">更多题材</option>
            {GENRES.filter((value) => !popular.includes(value)).map((value) => <option key={value} value={value}>{value}</option>)}
            <option value="untagged">未标注</option>
          </select>
        </div> : null}

        {error ? <div className="play-error" role="alert"><span>{error}</span><button className="btn btn--ghost btn--sm" onClick={onRetry}>重新加载</button></div>
          : loading && !entries.length ? <LoadingCards portrait={video} />
          : !entries.length ? <Empty icon={filtered ? 'search' : 'movie'}
            title={filtered ? (onlineSearch ? '影库中没有匹配的作品' : '没有匹配的作品') : online ? '这里还没有在线作品' : '这里还没有媒体'}
            text={filtered ? (online ? '试试其他关键词。' : '试试其他关键词或题材。') : online
              ? (sourceCount ? '可在存储源中查看扫描进度。' : '在桌面版「设置 → 存储源」添加并扫描在线片源后，即可浏览。')
              : '扫描存储源后，符合条件的媒体会自动出现在这里。'}
            action={showHero || filtered || online ? undefined :
              <button className="btn btn--ghost" onClick={sourceCount ? onSources : onAddSource}>
                {sourceCount ? '管理存储源' : '添加存储源'} <Icon name="forward" />
              </button>} />
          : <div className="catalog-grid" data-portrait={video} data-loading={loading}>
            {entries.map((entry, index) => {
              const item = entry.kind === 'series' ? entry.series : entry.item;
              const isSeries = entry.kind === 'series';
              const name = isSeries ? entry.series.title : entry.item.seriesTitle ?? entry.item.title;
              const seriesKey = isSeries ? entry.series.key : entry.item.seriesKey;
              const pending = (entry.kind === "item" && busy === entry.item.id) || Boolean(seriesKey && detailPending === seriesKey);
              const meta = isSeries ? [entry.series.year, `${entry.series.seasonCount} 季 · ${entry.series.episodeCount} 集`, ...entry.series.genres.slice(0, 1)]
                : [entry.item.year, entry.item.resolution, ...(entry.item.genres?.slice(0, 1) ?? [])];
              const workKey = entry.workKey;
              const selected = selecting && workKey !== undefined && selection.has(workKey);
              return <div className="catalog-card" key={isSeries ? entry.series.key : entry.item.id}
                style={{ '--card-order': Math.min(9, index) } as CSSProperties}>
                <button className="card" title={name} type="button"
                  disabled={selecting ? batchDisabled || confirming || !workKey : pending}
                  role={selecting ? 'checkbox' : undefined} aria-checked={selecting ? selected : undefined}
                  aria-label={selecting ? '选择《' + name + '》' : undefined} data-selected={selected || undefined}
                  data-motion={selecting ? undefined : 'tilt'}
                  data-return-key={entry.kind === "series" ? "series:" + entry.series.key : "item:" + entry.item.id}
                  onClick={() => {
                    if (selecting) { if (workKey) toggleWork(workKey); }
                    else if (isSeries) onOpenSeries(entry.series.key);
                    else onOpenItem(entry.item);
                  }}>
                <div className="catalog-card__image">
                  <Poster item={item} />
                  <span className="card__shine" aria-hidden="true" />
                  <div className="catalog-card__labels">
                    <span className="catalog-card__section">{online && item.section === 'anime' && !isSeries ? '动画' : SECTION_LABEL[item.section]}</span>
                    {video ? <MediaSourceBadges origins={mediaOrigins(item, sourceKinds)} /> : null}
                  </div>
                  {item.rating !== null ? <span className="catalog-card__rating" title="TMDB 评分">★ {item.rating.toFixed(1)}</span> : null}
                  {selecting ? <span className="catalog-card__check" aria-hidden="true">{selected ? <Icon name="check" /> : null}</span>
                    : <span className="catalog-card__action" aria-hidden="true"><Icon name="play" /></span>}
                </div>
                <div className="card__body">
                  <div className="card__title">{name}</div>
                  <div className="card__meta">{pending ? '正在打开…' : meta.filter(Boolean).join(' · ')}</div>
                </div>
                </button>
                {!selecting && video ? <div className="catalog-card__commands">
                {entry.kind === 'item' && entry.item.section === 'movie' && (entry.item.overview || entry.item.rating !== null) ?
                  <button className="catalog-card__edit catalog-card__details" data-return-key={"details:" + entry.item.id} title="影片详情" aria-label={'查看《' + name + '》的详情'}
                    onClick={() => onOpenMovie(entry.item)}><Icon name="info" /><span>详情</span></button> : null}
                {favoriteButton(entry.workKey, name, true)}
                {entry.workKey ? <button className="catalog-card__edit" title="修改题材" aria-label={`修改《${name}》的题材`}
                  onClick={() => onEdit({ workKey: entry.workKey!, title: name, genres: item.genres ?? [] })}><Icon name="edit" /><span>题材</span></button> : null}
                </div> : null}
              </div>;
            })}
          </div>}
        {pages > 1 ? <div className="catalog-pages" aria-label="翻页">
          <button className="btn btn--ghost" disabled={page === 0 || loading} onClick={() => goToPage(page - 1)}>上一页</button>
          <span>{page + 1} / {pages}</span>
          <button className="btn btn--ghost" disabled={page >= pages - 1 || loading} onClick={() => goToPage(page + 1)}>下一页</button>
        </div> : null}
      </div>
    </section>
  );
}

function GenrePage({ target, onSave, onClose }: {
  target: GenreEditTarget;
  onSave: (genres: Genre[] | null) => Promise<void>;
  onClose: () => void;
}) {
  const [selected, setSelected] = useState(target.genres);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (genres: Genre[] | null) => {
    setSaving(true);
    setError(null);
    try { await onSave(genres); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setSaving(false); }
  };
  return <section className="subpage">
    <PageHeading title="修改题材" description={target.title} icon="edit" onBack={onClose} backDisabled={saving} />
    <div className="surface form-surface">
      <div className="section-heading"><h2>选择题材</h2><span>已选 {selected.length} 项</span></div>
      <div className="catalog-filters__quick" role="group" aria-label="选择题材">
        {GENRES.map((genre) => <button key={genre} className="filter-chip" disabled={saving} aria-pressed={selected.includes(genre)}
          onClick={() => setSelected((choices) => choices.includes(genre) ? choices.filter((choice) => choice !== genre) : [...choices, genre])}>{genre}</button>)}
      </div>
      {error ? <p className="error" role="alert">{error}</p> : null}
      <div className="page-actions">
        <button className="btn btn--ghost" disabled={saving} onClick={() => void save(null)}>恢复自动分类</button>
        <button className="btn btn--primary" disabled={saving} onClick={() => void save(selected)}>{saving ? '保存中…' : '保存题材'}</button>
      </div>
    </div>
  </section>;
}

function episodeName(item: MediaItem): string {
  if (item.episode === null) return item.name;
  return item.episodeEnd !== null && item.episodeEnd > item.episode
    ? `第 ${item.episode}–${item.episodeEnd} 集`
    : `第 ${item.episode} 集`;
}

function episodeDisplayLabel(item: MediaItem): string {
  const season = item.season === 0 ? "特别篇" : "第 " + (item.season ?? 1) + " 季";
  return season + " · " + episodeName(item);
}

function MovieDetail({ item, origins, favoriteAction, busy, onBack, onPlay, error }: {
  item: MediaItem;
  favoriteAction: ReactNode;
  origins: ReturnType<typeof mediaOrigins>;
  busy: boolean;
  onBack: () => void;
  onPlay: () => void;
  error: string | null;
}) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => { title.current?.focus({ preventScroll: true }); }, []);

  return (
    <section className="detail">
      <button className="btn back-link" onClick={onBack}><Icon name="back" /> 返回影库</button>
      <div className="detail__head">
        {item.backdrop ? <img className="detail__backdrop" src={item.backdrop} alt="" /> : null}
        <Poster item={item} big />
        <div className="detail__identity">
          <div className="detail__labels">
            <span className="detail__kind">电影</span>
            <MediaSourceBadges origins={origins} />
          </div>
          <h1 className="detail__title" ref={title} tabIndex={-1}>{item.title}</h1>
          <div className="detail__meta">
            {[item.year, item.rating === null ? null : 'TMDB ' + item.rating.toFixed(1) + '/10', item.resolution].filter(Boolean).join(' · ')}
          </div>
          {item.genres?.length ? <div className="detail__genres">{item.genres.map((genre) => <span key={genre}>{genre}</span>)}</div> : null}
          <div className="detail__actions">
            <button className="btn btn--primary" disabled={busy} onClick={onPlay}>
              <Icon name="play" /> {busy ? '正在打开…' : '播放'}
            </button>
            {favoriteAction}
          </div>
          {error ? <p className="error" role="alert">{error}</p> : null}
        </div>
      </div>
      {item.overview ? <section className="detail__synopsis"><h2>影片简介</h2><p>{item.overview}</p></section> : null}
    </section>
  );
}

function SeriesDetail({
  data,
  episodeSort,
  origins,
  favoriteAction,
  onBack,
  onPlay,
  onEdit,
  busy,
}: {
  data: SeriesPageData;
  episodeSort: EpisodeSort;
  favoriteAction: ReactNode;
  origins: ReturnType<typeof mediaOrigins>;
  onBack: () => void;
  onPlay: (item: MediaItem) => void;
  onEdit: () => void;
  busy: string | null;
}) {
  const seasons = useMemo(() => groupSeasons(data.items), [data.items]);
  const requestedSeason = data.initialSeason ?? (data.resume ? data.resume.item.season ?? 1 : undefined);
  const defaultSeason = seasons.find(([season]) => season === requestedSeason)?.[0]
    ?? seasons.find(([season]) => season > 0)?.[0] ?? seasons[0]?.[0] ?? 1;
  const [selectedSeason, setSelectedSeason] = useState(defaultSeason);
  const episodes = seasons.find(([season]) => season === selectedSeason)?.[1] ?? [];
  const resume = data.resume && (data.resume.item.season ?? 1) === selectedSeason ? data.resume : undefined;
  const nextItem = resume?.item ?? episodes[0];
  const backdrop = data.items.find((item) => item.backdrop)?.backdrop;
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => { title.current?.focus({ preventScroll: true }); }, []);

  return (
    <section className="detail">
      <button className="btn back-link" onClick={onBack}>
        <Icon name="back" /> 返回影库
      </button>
      <div className="detail__head">
        {backdrop ? <img className="detail__backdrop" src={backdrop} alt="" /> : null}
        <Poster item={data.summary} big />
        <div className="detail__identity">
          <div className="detail__labels">
            <span className="detail__kind">{SECTION_LABEL[data.summary.section]}</span>
            <MediaSourceBadges origins={origins} />
          </div>
          <h1 className="detail__title" ref={title} tabIndex={-1}>{data.summary.title}</h1>
          <div className="detail__meta">
            {data.summary.year ? `${data.summary.year} · ` : ''}
            {data.summary.episodeCount} 集 · {data.summary.seasonCount} 季
            {data.summary.rating !== null ? ' · TMDB ' + data.summary.rating.toFixed(1) + '/10' : ''}
          </div>
          {data.summary.genres.length ? <div className="detail__genres">{data.summary.genres.map((genre) => <span key={genre}>{genre}</span>)}</div> : null}
          <div className="detail__actions">
            {nextItem ? <button className="btn btn--primary" disabled={busy === nextItem.id} onClick={() => onPlay(nextItem)}>
              <Icon name="play" /> {busy === nextItem.id ? "正在打开…" : resume
                ? `续播 ${episodeDisplayLabel(nextItem)}`
                : seasons.length > 1 ? `播放 ${episodeDisplayLabel(nextItem)}` : `播放${episodeName(nextItem)}`}
            </button> : null}
            {favoriteAction}
            <button className="btn btn--ghost" onClick={onEdit}><Icon name="edit" /> 修改题材</button>
            {resume ? <span className="detail__progress">看到 {fmtTime(resume.position)}</span> : null}
          </div>
        </div>
      </div>
      <div className="detail__body">
        <EpisodePicker seasons={seasons} selectedSeason={selectedSeason} onSelectSeason={setSelectedSeason}
          busy={busy} onPlay={onPlay} episodeSort={episodeSort} />
        {data.summary.overview ? <section className="detail__synopsis"><h2>剧情简介</h2><p>{data.summary.overview}</p></section> : null}
      </div>
    </section>
  );
}

function groupSeasons(items: MediaItem[]): Array<[number, MediaItem[]]> {
  const groups = new Map<number, MediaItem[]>();
  for (const item of items) {
    const season = item.season ?? 1;
    const episodes = groups.get(season) ?? [];
    episodes.push(item);
    groups.set(season, episodes);
  }
  return [...groups.entries()].sort(([a], [b]) => a - b);
}

function WatchEpisodes({ series, activeItem, busy, onPlay, episodeSort }: {
  series: SeriesData;
  activeItem: MediaItem;
  episodeSort: EpisodeSort;
  busy: string | null;
  onPlay: (item: MediaItem) => void;
}) {
  const seasons = useMemo(() => groupSeasons(series.items), [series.items]);
  const [selectedSeason, setSelectedSeason] = useState(activeItem.season ?? 1);
  return <aside className="watch-episodes" aria-label="剧集列表">
    <EpisodePicker seasons={seasons} selectedSeason={selectedSeason} onSelectSeason={setSelectedSeason}
      activeId={activeItem.id} busy={busy} onPlay={onPlay} episodeSort={episodeSort} />
  </aside>;
}

function EpisodePicker({ seasons, selectedSeason, onSelectSeason, activeId, busy, onPlay, episodeSort }: {
  seasons: Array<[number, MediaItem[]]>;
  selectedSeason: number;
  onSelectSeason: (season: number) => void;
  activeId?: string;
  busy: string | null;
  onPlay: (item: MediaItem) => void;
  episodeSort: EpisodeSort;
}) {
  const { order, onChange } = episodeSort;
  const episodes = useMemo(() => {
    const items = seasons.find(([season]) => season === selectedSeason)?.[1] ?? [];
    const direction = order === 'asc' ? 1 : -1;
    return [...items].sort((a, b) => {
      if (a.episode === null || b.episode === null) return Number(a.episode === null) - Number(b.episode === null);
      return direction * (a.episode - b.episode || (a.episodeEnd ?? a.episode) - (b.episodeEnd ?? b.episode));
    });
  }, [seasons, selectedSeason, order]);
  return <section className="season">
    <header className="season__heading"><h2 className="season__title">选集</h2><small>{episodes.length.toLocaleString("zh-CN")} 集</small></header>
    <div className="season__controls">
      <div className="season-tabs" role="group" aria-label="选择季度">
        {seasons.map(([season, list]) => <button key={season} className="filter-chip" aria-pressed={season === selectedSeason}
          onClick={() => onSelectSeason(season)}>{season === 0 ? "特别篇" : "第 " + season + " 季"} <span>{list.length} 集</span></button>)}
      </div>
      {episodes.length > 1 ? <div className="season__order" role="group" aria-label="集数排序">
        <button type="button" className="filter-chip" aria-pressed={order === 'asc'} onClick={() => onChange('asc')}>正序</button>
        <button type="button" className="filter-chip" aria-pressed={order === 'desc'} onClick={() => onChange('desc')}>倒序</button>
      </div> : null}
    </div>
    <div className="episodes" key={selectedSeason + ':' + order}>
      {episodes.map((item) => <button key={item.id} className="episode" onClick={() => onPlay(item)}
        disabled={busy === item.id} aria-current={activeId === item.id ? "true" : undefined}>
        <span className="episode__play"><Icon name="play" /></span>
        <span className="episode__name">{episodeName(item)}</span>
        <span className="episode__tag">{busy === item.id ? "正在打开…" : [
          item.verifiedOnlineResolution ? '已核验原生 ' + item.verifiedOnlineResolution : item.resolution, item.quality,
        ].filter(Boolean).join(" · ")}</span>
      </button>)}
    </div>
  </section>;
}

function SourcesPanel({ sources, onAdd, onRemove, onTest, onScan, onBrowse, onScope, scanning, onScanAll, canScanAll }: {
  sources: StorageSource[];
  onAdd: () => void;
  onRemove: (id: string) => Promise<void>;
  onTest: (id: string) => Promise<{ ok: boolean; message: string }>;
  onScan: (id: string) => void;
  onBrowse: (source: StorageSource) => void;
  onScope: (source: StorageSource) => void;
  scanning: string | null;
  onScanAll: () => void;
  canScanAll: boolean;
}) {
  const storage = sources.filter(({ kind }) => kind !== 'online');
  const online = sources.filter(({ kind }) => kind === 'online');
  const renderSource = (source: StorageSource) => <SourceCard key={source.id} source={source} scanning={scanning === source.id}
    onRemove={() => onRemove(source.id)} onTest={() => onTest(source.id)}
    onScan={() => onScan(source.id)} onBrowse={() => onBrowse(source)} onScope={() => onScope(source)} />;

  return (
    <section className="surface settings-section" aria-labelledby="settings-sources">
      <header className="section-heading source-settings__heading">
        <h2 id="settings-sources">存储源</h2>
        <div className="source-settings__actions">
          {!isBrowserPreview && sources.length > 0 ? <button className="btn btn--ghost" disabled={!canScanAll} onClick={onScanAll}>
            <Icon name="scan" /> 扫描全部
          </button> : null}
          <button className="btn btn--primary" onClick={onAdd}><Icon name="plus" /> 添加存储源</button>
        </div>
      </header>
      {sources.length === 0 ? <Empty icon="sources" title="还没有存储源" text="添加网盘、本地目录或在线片源，即可导入媒体。" /> : null}
      {storage.length ? <div className="source-list">{storage.map(renderSource)}</div> : null}
      <GitHubPresetList />
      {online.length ? <details className="online-source__presets">
        <summary>管理已添加的在线连接</summary>
        <div className="source-list">{online.map(renderSource)}</div>
      </details> : null}
    </section>
  );
}

function SourceCard({ source, scanning, onRemove, onTest, onScan, onBrowse, onScope }: {
  source: StorageSource;
  scanning: boolean;
  onRemove: () => Promise<void>;
  onTest: () => Promise<{ ok: boolean; message: string }>;
  onScan: () => void;
  onBrowse: () => void;
  onScope: () => void;
}) {
  const [confirmRemoval, setConfirmRemoval] = useState(false);
  const [pending, setPending] = useState<'test' | 'remove' | null>(null);
  const [feedback, setFeedback] = useState<{ ok: boolean; message: string } | null>(null);
  const confirmation = useRef<HTMLDivElement>(null);
  const removeButton = useRef<HTMLButtonElement>(null);
  const { config } = source;
  const scope = config.scanScope;
  const pendingScope = scope?.mode === 'pending';
  const online = config.kind === 'online';
  const displayName = online ? onlineSourceDisplayName(config, source.name) : source.name;
  const path = config.kind === 'local' ? config.roots.join(' · ')
    : config.kind === 'webdav' ? `${config.url} · ${config.root || '/'}`
    : online ? config.url : '';

  const run = async (action: 'test' | 'remove') => {
    setPending(action);
    setFeedback(null);
    try {
      if (action === 'remove') await onRemove();
      else setFeedback(await onTest());
    } catch (err) {
      setFeedback({ ok: false, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setPending(null);
    }
  };

  useEffect(() => { if (confirmRemoval) confirmation.current?.focus(); }, [confirmRemoval]);

  return <article className="surface source-card">
    <div className="source-card__row">
      <span className="source-card__icon"><Icon name={config.kind === 'local' ? 'disk' : online || (config.kind === 'webdav' && !config.driveBrand) ? 'link' : 'cloud'} /></span>
      <div className="source-card__main">
        <div className="source-card__name"><h2>{displayName}</h2><span className="badge">{sourceKindLabel(source)}</span></div>
        {path ? <div className={online ? 'source-card__meta source-card__address' : 'source-card__meta'} title={path}>{path}</div> : null}
        <div className="source-card__meta">
          <span className={`dot ${source.enabled ? 'dot--on' : ''}`} />
          {source.enabled ? '已启用' : '已停用'} · {source.lastScanAt
            ? `${new Date(source.lastScanAt).toLocaleString('zh-CN')} 扫描 · ${source.lastScanCount} 项` : '尚未扫描'}
        </div>
        <div className="source-card__meta">{online ? '应用打开时每 6 小时检查更新' : pendingScope ? '尚未设置扫描范围' : scope?.mode === 'custom'
          ? '扫描 ' + scope.folders.length + ' 个文件夹' : '扫描全部文件夹'}</div>
        {source.lastError ? <p className="source-card__error">{source.lastError}</p> : null}
      </div>
      <div className="source-card__actions">
        <button className="btn btn--ghost btn--sm" disabled={Boolean(pending)} onClick={() => void run('test')}>
          {pending === 'test' ? '测试中…' : '测试连接'}
        </button>
        {!online ? <>
          <button className="btn btn--ghost btn--sm" onClick={onBrowse}><Icon name="folder" /> 浏览</button>
          <button className={'btn btn--sm ' + (pendingScope ? 'btn--primary' : 'btn--ghost')} disabled={scanning || pending === 'remove'} onClick={onScope}>
            <Icon name="edit" /> 扫描范围
          </button>
        </> : null}
        {!isBrowserPreview ? <>
          <button className="btn btn--primary btn--sm" disabled={!source.enabled || pendingScope || scanning || pending === 'remove'} onClick={onScan}>
            <Icon name="scan" /> {online ? (scanning ? '刷新中…' : '刷新片源') : (scanning ? '扫描中…' : '扫描')}
          </button>
          <button ref={removeButton} className="btn btn--quiet-danger btn--sm" aria-expanded={confirmRemoval}
            disabled={Boolean(pending) || scanning} onClick={() => setConfirmRemoval((show) => !show)}>移除</button>
        </> : null}
      </div>
    </div>
    {confirmRemoval ? <div ref={confirmation} tabIndex={-1} className="source-card__confirm">
      <div><strong>移除「{displayName}」{online ? '的这个片源' : ''}？</strong><p>此连接及其影库条目会移除，源中的文件会保留。</p></div>
      <div className="source-card__actions">
        <button className="btn btn--ghost btn--sm" disabled={pending === 'remove'} onClick={() => {
          setConfirmRemoval(false);
          removeButton.current?.focus();
        }}>取消</button>
        <button className="btn btn--danger btn--sm" disabled={Boolean(pending) || scanning} onClick={() => void run('remove')}>
          {pending === 'remove' ? '移除中…' : '确认移除'}
        </button>
      </div>
    </div> : null}
    {feedback ? <p className={feedback.ok ? 'success' : 'error'} role={feedback.ok ? 'status' : 'alert'}>{feedback.message}</p> : null}
  </article>;
}

type PlayerDetectResult = {
  mpv: { path: string | null; source: string; message: string };
  external: ExternalPlayerInfo[];
  player: PlayerConfig;
};

const ENGINE_OPTIONS: Array<{ value: PlayerEngine; label: string; hint: string }> = [
  { value: 'auto', label: '自动', hint: '内置 mpv 优先，不可用时回落外部播放器' },
  { value: 'builtin', label: '仅内置 mpv', hint: '不可用时明确报错，不静默替换' },
  { value: 'external', label: '仅外部播放器', hint: '始终交给外部程序' },
];

function CloudDrivePicker({
  sources,
  onChoose,
}: {
  sources: StorageSource[];
  onChoose: (id: CloudDriveId) => void;
}) {
  const added = sources.map(sourceDriveId).filter((id) => id !== undefined);
  const drives = [...CLOUD_DRIVES].sort((a, b) => Number(b.id === 'aliyun') - Number(a.id === 'aliyun'));
  return (
    <section className="cloud-picker">
      <div className="cloud-picker__head">
        <h2>网盘连接</h2>
        <span className={`drive-count ${added.length ? 'is-on' : 'is-empty'}`}>
          {added.length ? `已添加 ${added.length} 个网盘` : '未添加网盘'}
        </span>
      </div>
      <p className="panel__lede">选择网盘品牌。阿里云盘可直接扫码，其余网盘通过 WebDAV 接入。</p>
      <div className="drive-grid">
        {drives.map((drive) => {
          const isAdded = added.includes(drive.id);
          return (
            <button
              key={drive.id}
              className={`drive-card${isAdded ? ' is-connected' : ''}`}
              onClick={() => onChoose(drive.id)}
            >
              <span className="drive-card__mark" style={{ backgroundColor: drive.color }} aria-hidden="true">
                {drive.mark}
              </span>
              <span className="drive-card__name">{drive.name}</span>
              <span className="drive-card__auth">
                {isAdded ? '已添加' : drive.id === 'aliyun' ? '扫码登录' : 'WebDAV 接入'}
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

function SettingsPanel({
  settings,
  onSave,
  section,
  onSection,
  profileSettings,
  menuSettings,
  sourceSettings,
  vodSourceSettings,
}: {
  settings: AppSettings | null;
  onSave: (patch: Partial<AppSettings>) => Promise<void>;
  section: SettingsSection;
  onSection: (section: SettingsSection) => void;
  profileSettings: ReactNode;
  menuSettings: ReactNode;
  sourceSettings: ReactNode;
  vodSourceSettings: ReactNode;
}) {
  const [mpvPath, setMpvPath] = useState(settings?.mpvPath ?? '');
  const [hwdec, setHwdec] = useState(settings?.hardwareDecode ?? true);
  const [player, setPlayer] = useState<PlayerConfig>(settings?.player ?? DEFAULT_PLAYER_CONFIG);
  const [detected, setDetected] = useState<PlayerDetectResult | null>(null);
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [version, setVersion] = useState<string>('');
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pickingExecutable, setPickingExecutable] = useState(false);
  const executableTrigger = useRef<HTMLButtonElement>(null);
  const closeExecutablePicker = () => {
    setPickingExecutable(false);
    executableTrigger.current?.focus();
  };

  useEffect(() => {
    void call<{ version: string }>(IPC.appInfo)
      .then((r) => setVersion(r.version))
      .catch(() => undefined);
  }, []);

  const checkUpdate = async () => {
    setCheckingUpdate(true);
    try {
      setUpdate(await call<UpdateInfo>(IPC.updateCheck));
    } catch (err) {
      setUpdate({
        currentVersion: version,
        latestVersion: null,
        hasUpdate: false,
        releaseUrl: null,
        releaseName: null,
        publishedAt: null,
        notes: null,
        assets: [],
        error: err instanceof Error ? err.message : String(err),
        checkedAt: Date.now(),
      });
    } finally {
      setCheckingUpdate(false);
    }
  };

  useEffect(() => {
    setMpvPath(settings?.mpvPath ?? '');
    setHwdec(settings?.hardwareDecode ?? true);
    setPlayer(settings?.player ?? DEFAULT_PLAYER_CONFIG);
  }, [settings]);

  const detect = useCallback(async () => {
    try {
      const r = await call<PlayerDetectResult>(IPC.playersDetect);
      setDetected(r);
    } catch (err) {
      setTestMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    }
  }, []);

  useEffect(() => {
    void detect();
  }, [detect]);

  const save = async (alsoTest: boolean) => {
    setSaving(true);
    setTestMsg(null);
    try {
      await onSave({ mpvPath: mpvPath.trim() || null, hardwareDecode: hwdec, player });
      if (alsoTest) {
        const r = await call<{ ok: boolean; message: string }>(IPC.playersTest);
        setTestMsg({ ok: r.ok, text: r.message });
      } else setTestMsg({ ok: true, text: '设置已保存' });
    } catch (err) {
      setTestMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSaving(false);
    }
  };

  const currentExternal = detected?.external.find((d) => d.id === player.externalId);

  return (
    <section className="panel settings-page">
      <PageHeading title="设置" icon="settings" />
      <div className="settings-workspace">
      <nav className="settings-nav" aria-label="设置分类">
        {SETTINGS_SECTIONS.filter(({ id }) => !isBrowserPreview || (id !== 'tmdb' && id !== 'mobile' && id !== 'vod-sources')).map(({ id, label, icon }) => (
          <button key={id} type="button" aria-pressed={section === id} onClick={() => onSection(id)}>
            <Icon name={icon} /> {label}
          </button>
        ))}
      </nav>

      <div className="settings-body">
      {section === 'profile' ? profileSettings : null}
      {section === 'system' ? menuSettings : null}
      {section === 'sources' ? sourceSettings : null}
      {!isBrowserPreview && section === 'vod-sources' ? vodSourceSettings : null}
      <section className="surface settings-section" id="playback-settings" hidden={section !== 'playback'}>
      <header className="section-heading"><h2>播放设置</h2></header>
      <fieldset className="settings-fields" disabled={!settings || saving}>
      <fieldset className="field engine-field">
        <legend>播放方式</legend>
        <div className="radio-row">
          {ENGINE_OPTIONS.map((opt) => (
            <label key={opt.value} className={`radio ${player.engine === opt.value ? 'is-active' : ''}`}>
              <input
                type="radio"
                name="player-engine"
                checked={player.engine === opt.value}
                onChange={() => setPlayer((p) => ({ ...p, engine: opt.value }))}
              />
              <span className="radio__label">{opt.label}</span>
              <small className="radio__hint">{opt.hint}</small>
            </label>
          ))}
        </div>
      </fieldset>

      <div className="settings-grid">
      <div className="field">
        <label htmlFor="settings-mpv">内置 mpv</label>
        <div className="status-line">
          {detected?.mpv.path ? (
            <span className="status status--ok">✓ {detected.mpv.message}</span>
          ) : (
            <span className="status status--warn">! {detected?.mpv.message ?? '检测中…'}</span>
          )}
        </div>
        <input
          id="settings-mpv"
          className="input"
          placeholder="留空则自动探测（内置 → PATH → 常见安装位置）"
          value={mpvPath}
          onChange={(e) => setMpvPath(e.target.value)}
        />
        <small>打包版已内置 mpv，通常不需要填写。填写后优先于内置版本。</small>
      </div>

      <div className="field">
        <label htmlFor="settings-mpv-args">mpv 附加参数</label>
        <input
          id="settings-mpv-args"
          className="input"
          placeholder="例：--profile=low-latency --hwdec=auto"
          value={player.builtinArgs}
          onChange={(e) => setPlayer((p) => ({ ...p, builtinArgs: e.target.value }))}
        />
        <small>空格分隔，支持引号。修改后下次播放生效。</small>
      </div>

      <div className="field">
        <label htmlFor="settings-external">外部播放器</label>
        <select
          id="settings-external"
          className="select select--full"
          value={player.externalId}
          onChange={(e) => {
            const id = e.target.value;
            const preset = detected?.external.find((d) => d.id === id);
            setPlayer((p) => ({ ...p, externalId: id, externalArgs: preset?.defaultArgs ?? p.externalArgs }));
          }}
        >
          {(detected?.external ?? []).map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
              {d.system ? '' : d.path ? ' ✓ 已安装' : ' （未检测到）'}
            </option>
          ))}
        </select>
        <div className="status-line">
          {currentExternal && !currentExternal.system ? (
            currentExternal.path ? (
              <span className="status status--ok">✓ {currentExternal.path}</span>
            ) : (
              <span className="status status--warn">! 未检测到，可改用「自定义…」手动指定</span>
            )
          ) : (
            <span className="status">交给系统默认程序打开</span>
          )}
        </div>
        {player.externalId === 'custom' ? (
          <div className="row">
            <input
              className="input"
              aria-label="播放器可执行文件路径"
              placeholder="播放器可执行文件完整路径"
              value={player.externalPath}
              onChange={(e) => setPlayer((p) => ({ ...p, externalPath: e.target.value }))}
            />
            <button ref={executableTrigger} className="btn btn--ghost" aria-expanded={pickingExecutable}
              onClick={() => setPickingExecutable((open) => !open)}>
              <Icon name="folder" /> 浏览
            </button>
          </div>
        ) : null}
      </div>

      <div className="field">
        <label htmlFor="settings-external-args">参数模板</label>
        <input
          id="settings-external-args"
          className="input"
          placeholder='"{url}"'
          value={player.externalArgs}
          onChange={(e) => setPlayer((p) => ({ ...p, externalArgs: e.target.value }))}
        />
        <small>
          占位符 <code>{'{url}'}</code> 视频地址、<code>{'{title}'}</code> 标题、<code>{'{start}'}</code> 续播起点秒数。带空格的路径用引号包住。
        </small>
      </div>

      </div>
      {player.externalId === 'custom' && pickingExecutable ? <LocalPathPicker mode="executable" onClose={closeExecutablePicker}
        onSelect={(path) => {
          setPlayer((current) => ({ ...current, externalPath: path }));
          closeExecutablePicker();
        }} /> : null}
      <label className="toggle">
        <input type="checkbox" checked={hwdec} onChange={(e) => setHwdec(e.target.checked)} />
        <span>硬件解码（内置 mpv）</span>
      </label>

      <div className="page-actions page-actions--start">
        <button className="btn btn--primary" onClick={() => void save(false)}>
          <Icon name="check" /> {saving ? '正在保存…' : '保存设置'}
        </button>
        <button className="btn btn--ghost" onClick={() => void save(true)}>
          保存并测试
        </button>
        <button className="btn btn--ghost" onClick={() => void detect()}>
          重新检测
        </button>
      </div>
      </fieldset>

      {testMsg ? (
        <div className={testMsg.ok ? 'success' : 'error'} role={testMsg.ok ? 'status' : 'alert'}>
          {testMsg.text}
        </div>
      ) : null}

      <details className="settings-help">
        <summary>播放器说明</summary>
        <p>安装包自带 mpv。应用可检测 PotPlayer、VLC、MPC-HC、MPC-BE 和系统 mpv。音频与图片由外部程序打开。</p>
      </details>
      </section>

      {!isBrowserPreview && section === 'tmdb' ? <ScrapeSettings settings={settings} onSave={onSave} /> : null}
      {!isBrowserPreview && section === 'mobile' ? <MobileSyncSettings /> : null}

      <section className="surface settings-section" id="update-settings" hidden={section !== 'updates'}>
      <div className="section-heading">
        <h2>关于与更新</h2>
        <span className="drive-count">v{version || '—'}</span>
      </div>
      <div className="page-actions page-actions--start">
        <button className="btn btn--primary" onClick={() => void checkUpdate()} disabled={checkingUpdate}>
          {checkingUpdate ? '检查中…' : '检查更新'}
        </button>
        {update?.releaseUrl ? (
          <button
            className="btn btn--ghost"
            onClick={(e) => {
              e.preventDefault();
              void call(IPC.updateOpenRelease, { url: update.releaseUrl });
            }}
          >
            打开发布页
          </button>
        ) : null}
      </div>
      {!isBrowserPreview ? <TmdbAttribution /> : null}
      {update ? (
        <div className="update-result" role="status">
          {update.error ? (
            <div className="error">{update.error}</div>
          ) : update.hasUpdate ? (
            <div className="status status--warn">
              有新版本 <strong>v{update.latestVersion}</strong>（当前 v{update.currentVersion}）
              {update.assets.length > 0
                ? ` · 可下载：${update.assets.map((a) => a.name).join(' / ')}`
                : ''}
            </div>
          ) : (
            <div className="status status--ok">已是最新版本（v{update.latestVersion ?? update.currentVersion}）</div>
          )}
          {update.publishedAt ? (
            <div className="status" style={{ marginTop: 4 }}>
              远端版本发布于 {new Date(update.publishedAt).toLocaleString()}
            </div>
          ) : null}
        </div>
      ) : null}
      </section>
      </div>
      </div>
    </section>
  );
}

const SOURCE_TABS = ['cloud', 'local', 'webdav', 'online'] as const;

interface BrowseEntry {
  path: string;
  name: string;
  isDir: boolean;
  size: number;
  mtime: number;
}

function fmtSize(n: number): string {
  if (!n) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

/**
 * 浏览网盘目录。扫码后先看清盘里有什么，再决定扫描——而不是只能盲扫。
 */
function BrowsePage({ source, onClose, onScope }: { source: StorageSource; onClose: () => void; onScope: () => void }) {
  const [entries, setEntries] = useState<BrowseEntry[]>([]);
  const [stack, setStack] = useState<Array<{ id: string; name: string }>>([{ id: '', name: '根目录' }]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const parentId = stack.at(-1)?.id ?? '';

  useEffect(() => {
    let live = true;
    setLoading(true);
    setErr(null);
    void call<{ parent: string; entries: BrowseEntry[] }>(IPC.browseList, { sourceId: source.id, parentId })
      .then((result) => { if (live) setEntries(result.entries); })
      .catch((error: Error) => { if (live) setErr(error.message); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [source.id, parentId, retry]);

  const dirs = entries.filter((e) => e.isDir);
  const files = entries.filter((e) => !e.isDir);

  return (
    <section className="subpage">
      <PageHeading title="浏览目录" description={source.name} icon="folder" onBack={onClose}
        action={<button className="btn btn--ghost" onClick={onScope}><Icon name="edit" /> 扫描范围</button>} />
      <div className="surface browse-surface" aria-busy={loading}>

        <nav className="browse-crumb" aria-label="目录路径">
          {stack.map((seg, i) => (
            <span key={`${seg.id}-${i}`}>
              {i > 0 ? <Icon name="chevron" /> : null}
              <button
                aria-current={i === stack.length - 1 ? 'location' : undefined}
                onClick={() => setStack((s) => s.slice(0, i + 1))}
              >
                {seg.name}
              </button>
            </span>
          ))}
        </nav>

        {loading ? <p className="status">正在读取目录…</p> : null}
        {err ? <div className="play-error" role="alert"><span>{err}</span>
          <button className="btn btn--ghost btn--sm" onClick={() => setRetry((n) => n + 1)}>重试</button></div> : null}

        {!loading && !err && entries.length === 0 ? (
          <Empty icon="folder" title="目录为空" text="当前目录没有文件或文件夹。" />
        ) : null}

        {!loading && !err && entries.length ? <>
        <div className="browse-columns"><span>名称</span><span>大小</span></div>
        <ul className="browse-list">
          {dirs.map((d) => (
            <li key={d.path}>
              <button
                className="browse-row browse-row--dir"
                onClick={() => setStack((s) => [...s, { id: d.path, name: d.name }])}
              >
                <Icon name="folder" />
                <span className="browse-row__name" title={d.name}>{d.name}</span>
                <Icon name="chevron" />
              </button>
            </li>
          ))}
          {files.map((f) => (
            <li key={f.path}>
              <div className="browse-row">
                <Icon name="file" />
                <span className="browse-row__name" title={f.name}>{f.name}</span>
                <span className="browse-row__meta">{fmtSize(f.size)}</span>
              </div>
            </li>
          ))}
        </ul>

        <p className="browse-total">{dirs.length} 个文件夹 · {files.length} 个文件</p>
        </> : null}
      </div>
    </section>
  );
}

function AddSourcePage({
  sources,
  initialSelection,
  onClose,
  onCreated,
  onImported,
}: {
  sources: StorageSource[];
  initialSelection: AddSourceSelection;
  onClose: () => void;
  onCreated: (source: StorageSource) => Promise<void>;
  onImported: (result: Pick<OnlineImportResult, 'added' | 'skipped'>) => Promise<void>;
}) {
  const [selection, setSelection] = useState(initialSelection);
  const [submitting, setSubmitting] = useState(false);
  const activeTab = selection === 'local' || selection === 'webdav' || selection === 'online' ? selection : 'cloud';
  const heading = CLOUD_DRIVES.find((drive) => drive.id === selection)?.name;

  const close = () => {
    if (!submitting) onClose();
  };

  return (
    <section className="subpage setup-page">
      <PageHeading title="添加存储源" icon="sources" description="选择媒体文件所在的位置。" onBack={close} backDisabled={submitting} />
      <div className="setup-workspace">
        <div className="source-nav" role="group" aria-label="存储源类型">
          {SOURCE_TABS.filter((tab) => tab !== 'online' || !isBrowserPreview).map((tab) => (
            <button
              key={tab}
              aria-pressed={activeTab === tab}
              disabled={submitting}
              onClick={() => setSelection(tab)}
            >
              <Icon name={tab === 'cloud' ? 'cloud' : tab === 'local' ? 'disk' : 'link'} />
              {tab === 'cloud' ? '网盘' : SOURCE_KIND_LABEL[tab]}
            </button>
          ))}
        </div>
        <div className="setup-body">
        {selection === 'cloud' ? (
          <div className="surface form-surface form-surface--wide">
            <CloudDrivePicker sources={sources} onChoose={setSelection} />
          </div>
        ) : selection === 'online' ? (
          <OnlineSourceForm submitting={submitting} setSubmitting={setSubmitting} onCreated={onCreated} onImported={onImported} />
        ) : (
          <div className="surface form-surface">
            <div className="section-heading">
              <h2>{heading ?? SOURCE_KIND_LABEL[selection === 'local' ? 'local' : 'webdav']}</h2>
              {heading ? <button className="btn btn--ghost btn--sm" disabled={submitting} onClick={() => setSelection('cloud')}>切换网盘</button> : null}
            </div>
            <AddSourceForm
              key={selection}
              selection={selection}
              submitting={submitting}
              setSubmitting={setSubmitting}
              onClose={close}
              onCreated={onCreated}
            />
          </div>
        )}
        </div>
      </div>
    </section>
  );
}

function AddSourceForm({
  selection,
  submitting,
  setSubmitting,
  onClose,
  onCreated,
}: {
  selection: Exclude<AddSourceSelection, 'cloud' | 'online'>;
  submitting: boolean;
  setSubmitting: (submitting: boolean) => void;
  onClose: () => void;
  onCreated: (source: StorageSource) => Promise<void>;
}) {
  const selectedDrive = CLOUD_DRIVES.find((drive) => drive.id === selection);
  const bridge = selectedDrive && 'guideUrl' in selectedDrive ? selectedDrive : undefined;
  const kind = selection === 'local' || selection === 'aliyun' ? selection : 'webdav';
  const [name, setName] = useState('');
  const [roots, setRoots] = useState<string[]>([]);
  const [pickingDirectory, setPickingDirectory] = useState(false);
  const directoryTrigger = useRef<HTMLButtonElement>(null);
  const [url, setUrl] = useState('');
  const [user, setUser] = useState('');
  const [pass, setPass] = useState('');
  const [root, setRoot] = useState(bridge ? '' : '/');
  const [err, setErr] = useState<string | null>(null);

  const [qr, setQr] = useState<{ sessionId: string; dataUrl: string } | null>(null);
  const [qrStatus, setQrStatus] = useState('');
  const [qrError, setQrError] = useState<string | null>(null);
  const [generatingQr, setGeneratingQr] = useState(false);
  const nameRef = useRef(name);
  const createdRef = useRef(onCreated);
  useEffect(() => {
    nameRef.current = name;
    createdRef.current = onCreated;
  }, [name, onCreated]);

  const startQr = useCallback(async () => {
    setGeneratingQr(true);
    setQrError(null);
    setQr(null);
    setQrStatus('正在生成二维码…');
    try {
      const r = await call<{ sessionId: string; qrDataUrl: string }>(IPC.aliyunQrStart);
      setQr({ sessionId: r.sessionId, dataUrl: r.qrDataUrl });
    } catch (e) {
      setQrError(e instanceof Error ? e.message : String(e));
    } finally {
      setGeneratingQr(false);
      setQrStatus('');
    }
  }, []);

  const autoQrDone = useRef(false);
  useEffect(() => {
    if (kind !== 'aliyun' || autoQrDone.current) return;
    autoQrDone.current = true;
    void startQr();
  }, [kind, startQr]);

  // Schedule the next poll only after the previous request has settled.
  useEffect(() => {
    if (!qr) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const tick = async () => {
      try {
        const r = await call<{ status: string; source?: StorageSource }>(IPC.aliyunQrPoll, {
          sessionId: qr.sessionId,
          name: nameRef.current.trim() || undefined,
        });
        if (stopped) return;
        setQrError(null);
        if (r.status === 'NEW') setQrStatus('');
        else if (r.status === 'SCANNED') setQrStatus('已扫码，请在手机上确认登录');
        else if (r.status === 'EXPIRED') {
          setQr(null);
          setQrStatus('');
          setQrError('二维码已过期');
          return;
        } else if (r.status === 'CONFIRMED') {
          setQrStatus('授权成功，正在挂载…');
          if (!r.source) throw new Error('连接已确认，但没有返回存储源');
          await createdRef.current(r.source);
          return;
        }
      } catch (e) {
        if (!stopped) {
          setQrStatus('');
          setQrError(e instanceof Error ? e.message : String(e));
        }
      }
      if (!stopped) timer = setTimeout(() => void tick(), 2000);
    };

    void tick();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [qr]);

  const submit = async () => {
    setSubmitting(true);
    setErr(null);
    try {
      let config: SourceConfig;
      if (kind === 'local') {
        if (roots.length === 0) throw new Error('请先选择至少一个本地目录');
        config = { kind: 'local', roots };
      } else if (kind === 'webdav') {
        if (!url.trim()) throw new Error('请填写 WebDAV 地址');
        const address = URL.parse(url.trim());
        if (!address || !['http:', 'https:'].includes(address.protocol)) throw new Error('请输入以 http:// 或 https:// 开头的 WebDAV 地址');
        const mount = root.trim();
        if (bridge && !mount.startsWith('/')) throw new Error('请填写以 / 开头的网盘挂载路径');
        config = {
          kind: 'webdav',
          url: url.trim(),
          username: user,
          password: pass,
          root: mount || '/',
          ...(bridge ? { driveBrand: bridge.id } : {}),
        };
      } else {
        throw new Error('阿里云盘走扫码授权，不需要手动提交');
      }
      const created = await call<StorageSource>(IPC.sourcesCreate, {
        kind,
        name: name.trim() || bridge?.name || (kind === 'local' ? '本地目录' : 'WebDAV'),
        config,
      });
      await onCreated(created);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form className="source-form" noValidate onSubmit={(event) => {
      event.preventDefault();
      if (kind !== 'aliyun' && !submitting) void submit();
    }}>
      {bridge ? (
        <div className="source-bridge-note">
          <p>在 OpenList 挂载{bridge.name}，为账号开启 WebDAV 读取权限后，填写下方连接信息。</p>
          <a href={bridge.guideUrl} target="_blank" rel="noreferrer">查看配置指南 ↗</a>
        </div>
      ) : null}
      <fieldset className="source-fields" disabled={submitting}>
      <div className="field">
        <label htmlFor="source-name">名称</label>
        <input
          id="source-name"
          className="input"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={bridge?.name ?? '例：我的电影盘'}
        />
      </div>

      {kind === 'local' ? (
        <>
          <div className="field">
            <span className="field__label">媒体目录</span>
            <button ref={directoryTrigger} type="button" className="btn btn--ghost field__action" aria-expanded={pickingDirectory}
              onClick={() => setPickingDirectory((open) => !open)}>
              <Icon name="folder" /> 选择目录
            </button>
            {pickingDirectory ? <LocalPathPicker mode="directory" selected={roots}
              onSelect={(path) => {
                setRoots((current) => current.includes(path) ? current : [...current, path]);
                setErr(null);
              }}
              onClose={() => {
                setPickingDirectory(false);
                directoryTrigger.current?.focus();
              }} /> : null}
            <ul className="pick-list">
              {roots.map((r) => (
                <li key={r}>
                  <span title={r}>{r}</span>
                  <button type="button" className="btn btn--sm btn--ghost" onClick={() => setRoots(roots.filter((x) => x !== r))}>
                    移除
                  </button>
                </li>
              ))}
            </ul>
          </div>
        </>
      ) : kind === 'webdav' ? (
        <>
          <div className="field">
            <label htmlFor="source-url">WebDAV 地址</label>
            <input
              id="source-url"
              className="input"
              type="url"
              required
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={bridge ? 'http://127.0.0.1:5244/dav' : 'https://example.com/dav'}
            />
          </div>
          <div className="field">
            <label htmlFor="source-root">{bridge ? '挂载路径' : '起始路径'}</label>
            <input
              id="source-root"
              className="input"
              value={root}
              onChange={(e) => setRoot(e.target.value)}
              placeholder={bridge ? `/${bridge.name}` : '/'}
            />
            {bridge ? <small>填写网盘在 WebDAV 中的路径。如果网盘就是根目录，填写 /。</small> : null}
          </div>
          <div className="field">
            <label htmlFor="source-user">{bridge ? 'WebDAV 用户名' : '用户名'}</label>
            <input id="source-user" className="input" value={user} onChange={(e) => setUser(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="source-password">{bridge ? 'WebDAV 密码' : '密码'}</label>
            <input id="source-password" className="input" type="password" value={pass} onChange={(e) => setPass(e.target.value)} />
            <small>密码用系统级加密（Windows DPAPI）保存，不落明文。</small>
          </div>
        </>
      ) : (
        <div className="field">
          {qr ? (
            <div className="qr-wrap">
              <img className="qr" src={qr.dataUrl} alt="阿里云盘登录二维码" />
              <p>打开阿里云盘手机客户端扫码，并在手机上确认授权。</p>
            </div>
          ) : null}
          {qrStatus ? <div className="qr-status" role="status">{qrStatus}</div> : null}
          {qrError ? (
            <>
              <div className="error" role="alert">{qrError}</div>
              <button type="button" className="btn btn--ghost" disabled={generatingQr} onClick={() => void startQr()}>
                重新生成二维码
              </button>
            </>
          ) : null}
        </div>
      )}
      </fieldset>

      {err ? <div className="error" role="alert">{err}</div> : null}

      {kind !== 'aliyun' ? <div className="page-actions">
        <button type="button" className="btn btn--ghost" onClick={onClose} disabled={submitting}>
          取消
        </button>
        <button type="submit" className="btn btn--primary" disabled={submitting}>
          <Icon name="plus" /> {submitting ? (bridge ? '正在验证…' : '添加中…') : (bridge ? '连接并添加' : '添加存储源')}
        </button>
      </div> : null}
    </form>
  );
}

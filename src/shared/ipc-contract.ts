/** IPC 通道契约 — preload 与主进程共用，避免字符串各写一遍 */

export const IPC = {
  appInfo: 'app:info',
  settingsGet: 'settings:get',
  settingsUpdate: 'settings:update',
  profileGet: 'settings:profile-get',
  profileUpdate: 'settings:profile-update',
  libraryMenuGet: 'settings:library-menu-get',
  libraryMenuUpdate: 'settings:library-menu-update',
  mobileSyncStatus: 'mobile:status',
  mobileSyncStart: 'mobile:start',
  mobileSyncStop: 'mobile:stop',
  tmdbStatus: 'tmdb:status',
  tmdbConfigure: 'tmdb:configure',
  tmdbSyncStart: 'tmdb:sync-start',
  tmdbSyncCancel: 'tmdb:sync-cancel',
  mpvLocate: 'mpv:locate',
  localPaths: 'app:local-paths',

  playersDetect: 'players:detect',
  playersTest: 'players:test',

  aliyunQrStart: 'aliyun:qr-start',
  aliyunQrPoll: 'aliyun:qr-poll',

  browseList: 'browse:list',

  updateCheck: 'update:check',
  updateOpenRelease: 'update:open-release',

  sourcesList: 'sources:list',
  sourcesCreate: 'sources:create',
  onlineSourcesImport: 'sources:online-import',
  onlineVodSearch: 'online:vod-search',
  onlineVodOpen: 'online:vod-open',
  sourcesUpdate: 'sources:update',
  sourcesScanScope: 'sources:scan-scope',
  sourcesRemove: 'sources:remove',
  sourcesTest: 'sources:test',

  scanStart: 'scan:start',
  scanCancel: 'scan:cancel',

  libraryBrowse: 'library:browse',
  librarySeries: 'library:series',
  librarySections: 'library:sections',
  libraryContinue: 'library:continue',
  libraryItem: 'library:item',
  libraryArtwork: 'library:artwork',
  libraryGenresUpdate: 'library:genres-update',
  libraryOnlineVisibility: 'library:online-visibility',
  favoritesList: 'favorites:list',
  favoritesApply: 'favorites:apply',
  favoritesOpen: 'favorites:open',

  playItem: 'play:item',
  playCommand: 'play:command',
  playLive: 'play:live',
  playStop: 'play:stop',
  playSurface: 'play:surface',
  playSurfaceOverlay: 'play:surface-overlay',
  playVodSources: 'play:vod-sources',
  playVodSwitch: 'play:vod-switch',
  playVodScrape: 'play:vod-scrape',
  playVodCancelScrape: 'play:vod-cancel-scrape',
  videoRepairQueue: 'video-repair:queue',
  videoRepairTools: 'video-repair:tools',
  videoRepairProgress: 'video-repair:progress',
  vodWorkActivity: 'video-repair:work-activity',

  evScan: 'ev:scan',
  evPlayer: 'ev:player',
  evPlaybackPointer: 'ev:playback-pointer',
  evPlaybackInteraction: 'ev:playback-interaction',
  evLibrary: 'ev:library',
  evFavorites: 'ev:favorites',
  evTmdbSync: 'ev:tmdb-sync',
} as const;

export type Rpc<T> = { ok: true; data: T } | { ok: false; error: string };

export type LocalPathMode = 'directory' | 'executable';
export interface LocalPathListing {
  path: string;
  parent: string;
  entries: Array<{ name: string; path: string; directory: boolean }>;
}

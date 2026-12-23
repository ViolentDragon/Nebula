import { openDatabase, type SqliteHandle, type SqlValue } from './sqlite';
import { seriesKey } from './ids';
import { USER_PROFILE_KEY } from '../user-profile';
import type { RepairedVideo } from '../player/video-repair';
import type { VideoRepairEpisodeStatus, VideoRepairStatus, VideoRepairTarget, VodWorkActivity, VideoRepairProgress } from '../../shared/video-repair';
import type { VerifiedVodUpgrade } from '../sources/online-video';
import { resolutionLabel } from '../sources/stream-quality';
import { DDL_V1, DDL_V2, DDL_V3, DDL_V4, DDL_V5, DDL_V6, DDL_V7, DDL_V8, DDL_V9, DDL_V10, SCHEMA_VERSION, WORK_KEY } from './schema';
import { TMDB_CREDENTIAL_KEY, type TmdbMetadata, type TmdbWork } from '../metadata/tmdb';
import { NUMBERED_TITLE_PREFIX, parseMediaFile } from '../scan/namer';
import type {
  AppSettings,
  BrowseQuery,
  BrowseResult,
  CatalogEntry,
  Genre,
  LibrarySection,
  MediaItem,
  PlaybackRecord,
  SeriesSummary,
  SourceConfig,
  SourceKind,
  StorageSource,
} from '../../shared/types';
import { GENRES } from '../../shared/types';

type Row = Record<string, unknown>;

const str = (v: unknown): string | null => (typeof v === 'string' ? v : v === null || v === undefined ? null : String(v));
const mustStr = (v: unknown, fallback = ''): string => str(v) ?? fallback;
const num = (v: unknown): number | null => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'bigint') return Number(v);
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const mustNum = (v: unknown, fallback = 0): number => num(v) ?? fallback;
const bool = (v: unknown): boolean => mustNum(v) === 1;
const ONLINE_SOURCE_SCOPE = "source_id IN (SELECT id FROM sources WHERE kind = 'online' AND enabled = 1)";
const ONLINE_CATALOG_SCOPE = {
  all: "section IN ('movie', 'tv', 'anime')",
  animation: "section = 'anime' AND series_key IS NULL",
  anime: "section = 'anime' AND series_key IS NOT NULL",
  tv: "section = 'tv'",
  movie: "section = 'movie'",
};
const EPISODE_KEY = 'COALESCE(season, 1), COALESCE(episode, -1), COALESCE(episode_end, episode, -1)';
const FILE_PREFERENCE = `CASE resolution WHEN '4K' THEN 5 WHEN '2160p' THEN 5 WHEN '2K' THEN 4 WHEN '1440p' THEN 4 WHEN '1080p' THEN 3 WHEN '720p' THEN 2 ELSE 1 END DESC,
                         size DESC, id`;
const FIRST_EPISODE_ORDER = 'CASE WHEN season = 0 THEN 1 ELSE 0 END, COALESCE(season, 1), episode IS NULL, episode, episode_end, id';

function readGenres(value: unknown): Genre[] {
  const entries: unknown = JSON.parse(mustStr(value, '[]'));
  return Array.isArray(entries) ? GENRES.filter((genre) => entries.includes(genre)) : [];
}

function rowToItem(row: Row): MediaItem {
  return {
    id: mustStr(row['id']),
    workKey: str(row['work_key']) ?? undefined,
    sourceId: mustStr(row['source_id']),
    path: mustStr(row['path']),
    name: mustStr(row['name']),
    ext: mustStr(row['ext']),
    size: mustNum(row['size']),
    mtime: mustNum(row['mtime']),
    section: (mustStr(row['section'], 'other') as LibrarySection) || 'other',
    title: mustStr(row['title']),
    year: num(row['display_year']),
    season: num(row['season']),
    episode: num(row['episode']),
    episodeEnd: num(row['episode_end']),
    seriesKey: str(row['series_key']),
    seriesTitle: str(row['series_title']),
    genres: readGenres(row['genres']),
    resolution: str(row['resolution']),
    verifiedOnlineResolution: str(row['verified_online_resolution']),
    quality: str(row['quality']),
    videoCodec: str(row['video_codec']),
    audioCodec: str(row['audio_codec']),
    releaseGroup: str(row['release_group']),
    confidence: mustNum(row['confidence']),
    poster: str(row['display_poster']),
    posterItemId: str(row['poster_item_id']),
    searchAlias: str(row['search_alias']),
    backdrop: str(row['display_backdrop']),
    overview: str(row['display_overview']),
    rating: num(row['display_rating']),
    durationSec: num(row['duration_sec']),
    width: num(row['width']),
    height: num(row['height']),
    addedAt: mustNum(row['added_at']),
    updatedAt: mustNum(row['updated_at']),
    missing: bool(row['missing']),
  };
}

function rowToSource(row: Row): StorageSource {
  let config: SourceConfig;
  try {
    config = JSON.parse(mustStr(row['config'], '{}')) as SourceConfig;
  } catch {
    config = { kind: 'local', roots: [] };
  }
  return {
    id: mustStr(row['id']),
    kind: (mustStr(row['kind'], 'local') as SourceKind) || 'local',
    name: mustStr(row['name']),
    config,
    enabled: bool(row['enabled']),
    lastScanAt: num(row['last_scan_at']),
    lastScanCount: mustNum(row['last_scan_count']),
    lastError: str(row['last_error']),
    createdAt: mustNum(row['created_at']),
  };
}

const ITEM_COLUMNS = [
  'id',
  'source_id',
  'path',
  'name',
  'ext',
  'size',
  'mtime',
  'section',
  'title',
  'year',
  'season',
  'episode',
  'episode_end',
  'series_key',
  'series_title',
  'search_alias',
  'genres',
  'resolution',
  'quality',
  'video_codec',
  'audio_codec',
  'release_group',
  'confidence',
  'poster',
  'poster_item_id',
  'backdrop',
  'overview',
  'rating',
  'duration_sec',
  'width',
  'height',
  'added_at',
  'updated_at',
  'missing',
] as const;

function itemValues(it: MediaItem): SqlValue[] {
  return [
    it.id,
    it.sourceId,
    it.path,
    it.name,
    it.ext,
    it.size,
    it.mtime,
    it.section,
    it.title,
    it.year,
    it.season,
    it.episode,
    it.episodeEnd,
    it.seriesKey,
    it.seriesTitle,
    it.searchAlias ?? null,
    JSON.stringify(it.genres ?? []),
    it.resolution,
    it.quality,
    it.videoCodec,
    it.audioCodec,
    it.releaseGroup,
    it.confidence,
    it.poster,
    it.posterItemId ?? null,
    it.backdrop,
    it.overview,
    it.rating,
    it.durationSec,
    it.width,
    it.height,
    it.addedAt,
    it.updatedAt,
    it.missing ? 1 : 0,
  ];
}

/**
 * 元数据字段（poster/overview/rating/duration/宽高）在重扫时不由扫描器覆盖，
 * 否则每次扫描都会清空已抓取的封面。
 */
const UPSERT_ITEM_SQL = `
INSERT INTO items (${ITEM_COLUMNS.join(', ')})
VALUES (${ITEM_COLUMNS.map(() => '?').join(', ')})
ON CONFLICT(source_id, path) DO UPDATE SET
  name = excluded.name,
  ext = excluded.ext,
  size = excluded.size,
  mtime = excluded.mtime,
  section = excluded.section,
  title = excluded.title,
  year = excluded.year,
  season = excluded.season,
  episode = excluded.episode,
  episode_end = excluded.episode_end,
  series_key = excluded.series_key,
  series_title = excluded.series_title,
  search_alias = COALESCE(excluded.search_alias, items.search_alias),
  genres = excluded.genres,
  resolution = excluded.resolution,
  quality = excluded.quality,
  video_codec = excluded.video_codec,
  audio_codec = excluded.audio_codec,
  release_group = excluded.release_group,
  confidence = excluded.confidence,
  poster = COALESCE(items.poster, excluded.poster),
  poster_item_id = excluded.poster_item_id,
  backdrop = COALESCE(items.backdrop, excluded.backdrop),
  overview = COALESCE(items.overview, excluded.overview),
  rating = COALESCE(items.rating, excluded.rating),
  duration_sec = COALESCE(items.duration_sec, excluded.duration_sec),
  width = COALESCE(excluded.width, items.width),
  height = COALESCE(excluded.height, items.height),
  missing = 0,
  updated_at = excluded.updated_at
`;

type StoredRepair = VideoRepairStatus & { itemId: string; video: RepairedVideo | null };

function rowToRepair(row: Row): StoredRepair {
  const path = str(row['path']);
  return {
    itemId: mustStr(row['item_id']),
    target: mustStr(row['target']) as VideoRepairTarget,
    status: mustStr(row['status']) as VideoRepairStatus['status'],
    error: str(row['error']),
    video: path ? { path, width: mustNum(row['width']), height: mustNum(row['height']) } : null,
  };
}

export interface Repository {
  readonly db: SqliteHandle;
  close(): void;

  listSources(): StorageSource[];
  getSource(id: string): StorageSource | null;
  insertSource(source: StorageSource): void;
  insertSources(sources: readonly StorageSource[]): void;
  updateSource(source: StorageSource): void;
  deleteSource(id: string): void;
  clearSourceItems(sourceId: string): void;
  removeOnlineWorks(workKeys: readonly string[]): string[];
  restoreOnlineWorks(workKeys: readonly string[]): string[];
  restoreOnlineSourceWorks(sourceId: string): boolean;
  scheduleOnlineQualityRefresh(): void;
  listVodQualityItems(sourceId: string, retryBefore: number, preferredItemId?: string, excludedItems?: readonly string[]): MediaItem[];
  getVodQuality(itemId: string): { checkedAt: number; upgrade: VerifiedVodUpgrade | null } | null;
  saveVodQuality(itemId: string, upgrade: VerifiedVodUpgrade | null): void;
  invalidateVodQuality(itemId: string): void;
  queueVideoRepair(itemId: string, target: VideoRepairTarget,
    options?: { retry?: boolean; priority?: number; expandSeries?: boolean }): void;
  getNextVideoRepair(preferredItemId?: string): StoredRepair | null;
  listVideoRepairEpisodes(item: MediaItem, target?: VideoRepairTarget): VideoRepairEpisodeStatus[];
  listVodWorkActivity(activeScrapes: readonly string[], queuedSources: readonly string[],
    activeRepairs?: readonly { itemId: string; target: VideoRepairTarget; progress: VideoRepairProgress }[]): VodWorkActivity[];
  finishVideoRepair(job: StoredRepair): void;
  listVideoRepairs(itemId: string): StoredRepair[];
  listEpisodeRepairs(itemId: string): StoredRepair[];
  sameVodEpisode(firstId: string, secondId: string): boolean;
  saveVideoRepair(job: StoredRepair): void;
  recoverVideoRepairs(): void;

  beginScan(sourceId: string): void;
  finishScan(sourceId: string, seenItemIds: ReadonlySet<string>): void;
  upsertItems(items: MediaItem[]): { added: number; updated: number; addedItems: MediaItem[] };
  getItem(id: string): MediaItem | null;
  getItemsByIds(ids: string[]): MediaItem[];
  browse(query: BrowseQuery, workKeys?: readonly string[]): BrowseResult;
  getSeries(key: string, onlineOnly?: boolean, preferredSourceId?: string): { summary: SeriesSummary; items: MediaItem[] } | null;
  updateWorkGenres(workKey: string, genres: Genre[] | null): void;
  sectionCounts(): Array<{ section: LibrarySection; count: number }>;
  countItems(): number;
  updateItemMeta(id: string, meta: Partial<Pick<MediaItem, 'poster' | 'backdrop' | 'overview' | 'rating' | 'durationSec' | 'width' | 'height' | 'resolution' | 'year' | 'title'>>): void;

  savePlayback(record: PlaybackRecord): void;
  getPlayback(itemId: string): PlaybackRecord | null;
  clearPlayback(itemId: string): void;
  continueWatching(limit: number): Array<{ item: MediaItem; record: PlaybackRecord }>;

  listTmdbWorks(sourceIds: string[] | null, retryBefore: number): TmdbWork[];
  saveTmdbMetadata(workKey: string, metadata: TmdbMetadata | null): void;

  getAllSettings(): Partial<AppSettings>;
  getSetting(key: string): unknown;
  setSetting(key: string, value: unknown): void;
}

function searchWords(value: string): string[] {
  return value.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function matchesLibrarySearch(query: SqlValue, title: SqlValue, series: SqlValue, name: SqlValue, alias: SqlValue): number {
  const fields = [title, series, name, alias].filter((field): field is string => typeof field === 'string');
  const keys = fields.map((field) => searchWords(field).join(''));
  return Number(String(query).split(' ').every((word) => keys.some((key) => key.includes(word))));
}

function repairNumberedMovieTitles(db: SqliteHandle): void {
  const candidates = db.prepare("SELECT id, name, path, title, episode, series_key FROM items WHERE series_key IS NOT NULL AND name GLOB '[1-9]*'").all();
  const update = db.prepare(`UPDATE items SET section = 'movie', title = ?, year = ?, search_alias = ?,
    season = NULL, episode = NULL, episode_end = NULL, series_key = NULL, series_title = NULL WHERE id = ?`);
  const updatePlayback = db.prepare('UPDATE playback SET series_key = NULL WHERE item_id = ?');
  const copyGenres = db.prepare(`INSERT OR IGNORE INTO work_genres (work_key, genres)
    SELECT (${WORK_KEY}), work_genres.genres FROM items JOIN work_genres ON work_genres.work_key = ?
    WHERE items.id = ?`);

  for (const row of candidates) {
    const name = mustStr(row['name']);
    const prefix = name.match(NUMBERED_TITLE_PREFIX)?.[0];
    if (!prefix || Number(prefix) !== num(row['episode'])) continue;

    const parsed = parseMediaFile({ fullPath: mustStr(row['path']), fileName: name });
    if (parsed.section !== 'movie' || parsed.year === null || (!parsed.quality && !parsed.resolution)) continue;

    const id = mustStr(row['id']);
    const previousTitle = str(row['title']);
    update.run(parsed.title, parsed.year, previousTitle !== parsed.title ? previousTitle : null, id);
    updatePlayback.run(id);
    copyGenres.run('series:' + mustStr(row['series_key']), id);
  }
}

export function createRepository(file: string): Repository {
  const db = openDatabase(file);
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.function('library_search', { deterministic: true }, matchesLibrarySearch);

  const version = mustNum(db.prepare('PRAGMA user_version').get()?.['user_version'], 0);
  if (version < SCHEMA_VERSION) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const currentVersion = mustNum(db.prepare('PRAGMA user_version').get()?.['user_version'], 0);
      if (currentVersion < 1) db.exec(DDL_V1);
      if (currentVersion < 2) db.exec(DDL_V2);
      if (currentVersion < 3) db.exec(DDL_V3);
      if (currentVersion < 4) {
        db.exec(DDL_V4);
        repairNumberedMovieTitles(db);
      }
      if (currentVersion < 5) db.exec(DDL_V5);
      if (currentVersion < 6) db.exec(DDL_V6);
      if (currentVersion < 7) db.exec(DDL_V7);
      if (currentVersion < 8) db.exec(DDL_V8);
      if (currentVersion < 9) db.exec(DDL_V9);
      if (currentVersion < 10) db.exec(DDL_V10);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  // Group online tasks independently of the library's source-specific item IDs.
  // Keep the original IDs for playback, switching sources and saved repair files.
  db.function('vod_title_key', { deterministic: true }, (title, year) =>
    seriesKey(mustStr(title).normalize('NFKC'), num(year)));
  db.exec(`
    CREATE TEMP VIEW vod_task_items AS
      WITH grouped AS (
        SELECT id, source_id, section, title, series_title, season, episode, episode_end, resolution, size, added_at,
          CASE WHEN series_key IS NOT NULL THEN 'series:' ||
            CASE WHEN series_key LIKE 'anime:%' THEN substr(series_key, 7)
                 WHEN series_key LIKE 'tv:%' THEN substr(series_key, 4) ELSE series_key END
            WHEN trim(title) <> '' THEN 'movie:' || vod_title_key(title, year)
            ELSE id END AS task_work_key
        FROM library_items WHERE missing = 0 AND ${ONLINE_SOURCE_SCOPE}
      )
      SELECT grouped.*, json_array(task_work_key, ${EPISODE_KEY}) AS episode_key FROM grouped;

    CREATE TEMP VIEW vod_episode_repairs AS
      SELECT * FROM (
        SELECT r.*, i.task_work_key, i.episode_key, i.season, i.episode, i.episode_end,
          ROW_NUMBER() OVER (
            PARTITION BY i.episode_key, r.target
            ORDER BY CASE r.status WHEN 'running' THEN 1 WHEN 'ready' THEN 2 WHEN 'native' THEN 3
                      WHEN 'queued' THEN 4 ELSE 5 END, r.priority DESC, r.updated_at, r.item_id
          ) AS preference
        FROM video_repairs r JOIN vod_task_items i ON i.id = r.item_id
      ) WHERE preference = 1;
  `);

  // Bind the episode key directly so SQLite can filter before ranking all repair jobs.
  const episodeKey = db.prepare('SELECT episode_key FROM vod_task_items WHERE id = ?');
  const episodeRepairs = db.prepare('SELECT * FROM vod_episode_repairs WHERE episode_key = ? ORDER BY target');
  const upsertStmt = db.prepare(UPSERT_ITEM_SQL);
  const saveTmdbMetadataStmt = db.prepare(`
    INSERT INTO tmdb_metadata VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (tmdb_work_key) DO UPDATE SET tmdb_id = excluded.tmdb_id, tmdb_year = excluded.tmdb_year,
      tmdb_poster = excluded.tmdb_poster, tmdb_backdrop = excluded.tmdb_backdrop,
      tmdb_overview = excluded.tmdb_overview, tmdb_rating = excluded.tmdb_rating, checked_at = excluded.checked_at
    WHERE tmdb_metadata.tmdb_id IS NULL
  `);

  const tx = <T>(fn: () => T): T => {
    db.exec('BEGIN');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* rollback on closed tx */
      }
      throw err;
    }
  };

  const repo: Repository = {
    db,
    close: () => db.close(),

    listSources() {
      return db.prepare('SELECT * FROM sources ORDER BY created_at ASC').all().map(rowToSource);
    },
    getSource(id) {
      const row = db.prepare('SELECT * FROM sources WHERE id = ?').get(id);
      return row ? rowToSource(row) : null;
    },
    insertSource(source) {
      db.prepare(
        `INSERT INTO sources (id, kind, name, config, enabled, last_scan_at, last_scan_count, last_error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        source.id,
        source.kind,
        source.name,
        JSON.stringify(source.config),
        source.enabled ? 1 : 0,
        source.lastScanAt,
        source.lastScanCount,
        source.lastError,
        source.createdAt,
      );
    },
    insertSources(sources) {
      tx(() => sources.forEach((source) => repo.insertSource(source)));
    },
    updateSource(source) {
      db.prepare(
        `UPDATE sources SET kind = ?, name = ?, config = ?, enabled = ?, last_scan_at = ?, last_scan_count = ?, last_error = ? WHERE id = ?`,
      ).run(
        source.kind,
        source.name,
        JSON.stringify(source.config),
        source.enabled ? 1 : 0,
        source.lastScanAt,
        source.lastScanCount,
        source.lastError,
        source.id,
      );
    },
    deleteSource(id) {
      tx(() => {
        db.prepare('DELETE FROM items WHERE source_id = ?').run(id);
        db.prepare('DELETE FROM sources WHERE id = ?').run(id);
      });
    },
    clearSourceItems(sourceId) {
      db.prepare('DELETE FROM items WHERE source_id = ?').run(sourceId);
    },

    removeOnlineWorks(workKeys) {
      return db.prepare(`
        INSERT OR IGNORE INTO removed_online_works(work_key)
        SELECT DISTINCT work_key FROM library_items WHERE missing = 0 AND ${ONLINE_SOURCE_SCOPE}
          AND ${ONLINE_CATALOG_SCOPE.all} AND work_key IN (SELECT value FROM json_each(?))
        RETURNING work_key
      `).all(JSON.stringify(workKeys)).map(({ work_key }) => mustStr(work_key));
    },

    restoreOnlineWorks(workKeys) {
      return db.prepare(`
        DELETE FROM removed_online_works WHERE work_key IN (SELECT value FROM json_each(?)) RETURNING work_key
      `).all(JSON.stringify(workKeys)).map(({ work_key }) => mustStr(work_key));
    },

    restoreOnlineSourceWorks(sourceId) {
      return db.prepare(`
        DELETE FROM removed_online_works WHERE work_key IN (
          SELECT (${WORK_KEY}) FROM items WHERE source_id = ? AND missing = 0 AND ${ONLINE_SOURCE_SCOPE}
        )
        RETURNING work_key
      `).all(sourceId).length > 0;
    },

    scheduleOnlineQualityRefresh() {
      const key = 'onlineResolutionPolicyVersion';
      if (repo.getSetting(key) === 3) return;
      tx(() => {
        db.prepare("UPDATE sources SET last_scan_at = NULL WHERE kind = 'online' AND enabled = 1").run();
        repo.setSetting(key, 3);
      });
    },

    listVodQualityItems(sourceId, retryBefore, preferredItemId, excludedItems = []) {
      return db.prepare(`
        WITH unavailable AS (
          SELECT episode_key FROM vod_task_items JOIN vod_quality ON item_id = id WHERE checked_at >= ?
          UNION SELECT episode_key FROM vod_task_items WHERE id IN (SELECT value FROM json_each(?))
        )
        SELECT library_items.* FROM library_items JOIN vod_task_items AS task USING (id)
        WHERE task.source_id = ? AND task.episode_key NOT IN (SELECT episode_key FROM unavailable)
        ORDER BY (task.id = ?) DESC, COALESCE(task.season, 0) DESC, COALESCE(task.episode, 0) DESC, task.added_at DESC LIMIT 2
      `).all(retryBefore, JSON.stringify(excludedItems), sourceId, preferredItemId ?? '').map(rowToItem);
    },

    getVodQuality(itemId) {
      const row = db.prepare('SELECT * FROM vod_quality WHERE item_id = ?').get(itemId);
      if (!row) return null;
      const stream = str(row['stream']);
      return { checkedAt: mustNum(row['checked_at']), upgrade: stream ? JSON.parse(stream) as VerifiedVodUpgrade : null };
    },

    saveVodQuality(itemId, upgrade) {
      db.prepare(`
        INSERT INTO vod_quality(item_id, checked_at, verified_resolution, stream)
          SELECT id, ?, ?, ? FROM library_items WHERE id = ? AND missing = 0
        ON CONFLICT(item_id) DO UPDATE SET checked_at = excluded.checked_at, verified_resolution = excluded.verified_resolution,
          stream = excluded.stream
      `).run(Date.now(), upgrade ? resolutionLabel(upgrade.dimensions) : null, upgrade ? JSON.stringify(upgrade) : null, itemId);
    },

    invalidateVodQuality(itemId) {
      db.prepare('DELETE FROM vod_quality WHERE item_id = ?').run(itemId);
    },

    queueVideoRepair(itemId, target, { retry = false, priority = 0, expandSeries = false } = {}) {
      db.prepare(`
        INSERT INTO video_repairs(item_id, target, status, updated_at, priority, expand_series)
          SELECT id, ?, 'queued', ?, ?, ? FROM library_items WHERE id = ? AND missing = 0
        ON CONFLICT(item_id, target) DO UPDATE SET
          status = CASE WHEN ? AND video_repairs.status = 'failed' THEN 'queued' ELSE video_repairs.status END,
          error = CASE WHEN ? AND video_repairs.status = 'failed' THEN NULL ELSE video_repairs.error END,
          priority = MAX(video_repairs.priority, excluded.priority),
          expand_series = MAX(video_repairs.expand_series, excluded.expand_series)
        WHERE excluded.priority > video_repairs.priority OR excluded.expand_series > video_repairs.expand_series
          OR (? AND video_repairs.status = 'failed')
      `).run(target, Date.now(), priority, Number(expandSeries), itemId, Number(retry), Number(retry), Number(retry));
    },

    getNextVideoRepair(preferredItemId) {
      const row = db.prepare(`
        WITH jobs AS MATERIALIZED (SELECT * FROM vod_episode_repairs)
        SELECT * FROM jobs
        WHERE status = 'queued'
          AND episode_key NOT IN (SELECT episode_key FROM jobs WHERE status = 'running')
          AND (target = '4k' OR episode_key NOT IN (SELECT episode_key FROM jobs WHERE target = '4k' AND status = 'queued'))
        ORDER BY (episode_key = ?) DESC, priority DESC, updated_at, COALESCE(season, 1) DESC, episode DESC, item_id LIMIT 1
      `).get(preferredItemId ? mustStr(episodeKey.get(preferredItemId)?.['episode_key']) : '');
      return row ? rowToRepair(row) : null;
    },

    listVodWorkActivity(activeScrapes, queuedSources, activeRepairs = []) {
      const rows = db.prepare(`
        WITH online AS MATERIALIZED (
          SELECT id, source_id, task_work_key AS work_key, COALESCE(series_title, title) AS title, episode_key
          FROM vod_task_items WHERE ${ONLINE_CATALOG_SCOPE.all}
        ), active_scrapes AS (SELECT value AS id FROM json_each(?)),
        queued_sources AS (SELECT value AS id FROM json_each(?)),
        activity AS (
          SELECT online.work_key, online.episode_key, 'scrape' AS kind,
                 CASE WHEN active_scrapes.id IS NOT NULL THEN 4
                      WHEN vod_quality.item_id IS NOT NULL THEN 3
                      ELSE 2 END AS state,
                 vod_quality.item_id IS NOT NULL AS done, COALESCE(vod_quality.checked_at, 0) AS updated_at
          FROM online
          LEFT JOIN vod_quality ON vod_quality.item_id = online.id
          LEFT JOIN active_scrapes ON active_scrapes.id = online.id
          LEFT JOIN queued_sources ON queued_sources.id = online.source_id
          WHERE active_scrapes.id IS NOT NULL OR vod_quality.item_id IS NOT NULL OR queued_sources.id IS NOT NULL
          UNION ALL
          SELECT online.work_key, online.episode_key, target,
                 CASE status WHEN 'running' THEN 4 WHEN 'queued' THEN 2 WHEN 'failed' THEN 1 ELSE 3 END,
                 status IN ('ready', 'native') AS done, video_repairs.updated_at
          FROM online JOIN video_repairs ON video_repairs.item_id = online.id
          WHERE target IN ('2k', '4k') AND status IN ('running', 'queued', 'ready', 'native', 'failed')
        ), episode_tasks AS (
          SELECT work_key, kind, MAX(state) AS state, MAX(done) AS done, MAX(updated_at) AS updated_at
          FROM activity GROUP BY work_key, kind, episode_key
        ), totals AS (
          SELECT work_key, MAX(title) AS title, COUNT(DISTINCT episode_key) AS total
          FROM online GROUP BY work_key
        )
        SELECT work_key, title, kind, total,
               SUM(state = 4) AS running, SUM(state = 2) AS queued,
               SUM(CASE WHEN kind = 'scrape' THEN done ELSE state = 3 END) AS completed,
               SUM(state = 1) AS failed, MAX(updated_at) AS updated_at
        FROM episode_tasks JOIN totals USING (work_key)
        GROUP BY work_key, kind
        ORDER BY work_key, kind = 'scrape' DESC, kind
      `).all(JSON.stringify(activeScrapes), JSON.stringify(queuedSources));
      const works = new Map<string, VodWorkActivity>();
      for (const row of rows) {
        const workKey = mustStr(row['work_key']);
        let work = works.get(workKey);
        if (!work) {
          work = { workKey, title: mustStr(row['title']), tasks: [] };
          works.set(workKey, work);
        }
        work.tasks.push({
          kind: row['kind'] as VodWorkActivity['tasks'][number]['kind'],
          total: mustNum(row['total']),
          running: mustNum(row['running']),
          queued: mustNum(row['queued']),
          completed: mustNum(row['completed']),
          failed: mustNum(row['failed']),
          updatedAt: mustNum(row['updated_at']),
        });
      }
      if (activeRepairs.length) {
        const progress = new Map(activeRepairs.map((repair) => [repair.itemId, repair]));
        const activeRows = db.prepare(`
          SELECT item_id, task_work_key, season, episode, target FROM vod_episode_repairs
          WHERE status = 'running' AND item_id IN (SELECT value FROM json_each(?))
          ORDER BY season, episode, episode_end
        `).all(JSON.stringify([...progress.keys()]));
        for (const row of activeRows) {
          const itemId = mustStr(row['item_id']);
          const active = progress.get(itemId);
          const task = works.get(mustStr(row['task_work_key']))?.tasks.find(({ kind }) => kind === row['target']);
          if (!task || !active || task.kind !== active.target) continue;
          (task.activeRepairs ??= []).push({
            itemId, season: num(row['season']), episode: num(row['episode']), progress: active.progress,
          });
        }
      }
      return [...works.values()];
    },

    listVideoRepairEpisodes(item, target = '4k') {
      if (!item.seriesKey) return [];
      return db.prepare(`
        WITH ranked AS (
          SELECT id, season, episode, episode_end, episode_key, ROW_NUMBER() OVER (
            PARTITION BY episode_key ORDER BY (id = ?) DESC, ${FILE_PREFERENCE}
          ) AS preference
          FROM vod_task_items WHERE task_work_key = (SELECT task_work_key FROM vod_task_items WHERE id = ?)
        ), episodes AS (
          SELECT COALESCE(jobs.item_id, ranked.id) AS id, ranked.season, ranked.episode, ranked.episode_end,
                 COALESCE(jobs.status, 'waiting') AS status
          FROM ranked LEFT JOIN vod_episode_repairs AS jobs ON jobs.episode_key = ranked.episode_key AND jobs.target = ?
          WHERE ranked.preference = 1
        )
        SELECT * FROM episodes ORDER BY ${FIRST_EPISODE_ORDER}
      `).all(item.id, item.id, target).map((row) => ({
        itemId: mustStr(row['id']),
        season: num(row['season']),
        episode: num(row['episode']),
        status: mustStr(row['status']) as VideoRepairEpisodeStatus['status'],
      }));
    },

    finishVideoRepair(job) {
      tx(() => {
        repo.saveVideoRepair(job);
        const expanded = db.prepare(`
          UPDATE video_repairs SET expand_series = 0
          WHERE target = ? AND expand_series = 1 AND item_id IN (
            SELECT id FROM vod_task_items WHERE episode_key = (SELECT episode_key FROM vod_task_items WHERE id = ?)
          )
        `).run(job.target, job.itemId);
        if (!expanded.changes) return;
        const item = repo.getItem(job.itemId);
        if (item && !item.missing) {
          for (const episode of repo.listVideoRepairEpisodes(item)) {
            if (episode.itemId !== job.itemId) repo.queueVideoRepair(episode.itemId, '4k', { priority: 1 });
          }
        }
      });
    },

    listEpisodeRepairs(itemId) {
      const key = str(episodeKey.get(itemId)?.['episode_key']);
      return key ? episodeRepairs.all(key).map(rowToRepair) : [];
    },

    sameVodEpisode(firstId, secondId) {
      if (firstId === secondId) return true;
      const key = episodeKey.get(firstId)?.['episode_key'];
      return key !== undefined && key === episodeKey.get(secondId)?.['episode_key'];
    },

    listVideoRepairs(itemId) {
      return db.prepare('SELECT * FROM video_repairs WHERE item_id = ? ORDER BY target').all(itemId).map(rowToRepair);
    },

    saveVideoRepair(job) {
      db.prepare(`
        UPDATE video_repairs SET status=?, path=?, width=?, height=?, error=?, updated_at=? WHERE item_id=? AND target=?
      `).run(job.status, job.video?.path ?? null, job.video?.width ?? null, job.video?.height ?? null,
        job.error, Date.now(), job.itemId, job.target);
    },

    recoverVideoRepairs() {
      db.prepare("UPDATE video_repairs SET status = 'queued' WHERE status = 'running'").run();
    },

    beginScan(sourceId) {
      db.prepare('UPDATE items SET missing = 1 WHERE source_id = ?').run(sourceId);
    },

    finishScan(sourceId, seenItemIds) {
      db.prepare(
        `UPDATE items SET missing = 1
         WHERE source_id = ? AND missing = 0 AND id NOT IN (SELECT value FROM json_each(?))`,
      ).run(sourceId, JSON.stringify([...seenItemIds]));
    },

    upsertItems(items) {
      if (items.length === 0) return { added: 0, updated: 0, addedItems: [] };
      const existing = new Set<string>();
      const chunkSize = 400;
      const ids = items.map((i) => i.id);
      for (let i = 0; i < ids.length; i += chunkSize) {
        const slice = ids.slice(i, i + chunkSize);
        const placeholders = slice.map(() => '?').join(', ');
        const rows = db
          .prepare(`SELECT id FROM items WHERE id IN (${placeholders})`)
          .all(...(slice as SqlValue[]));
        for (const r of rows) existing.add(mustStr(r['id']));
      }
      const addedItems: MediaItem[] = [];
      let updated = 0;
      tx(() => {
        for (const item of items) {
          upsertStmt.run(...itemValues(item));
          if (existing.has(item.id)) updated += 1;
          else {
            existing.add(item.id);
            addedItems.push(item);
          }
        }
      });
      return { added: addedItems.length, updated, addedItems };
    },

    getItem(id) {
      const row = db.prepare('SELECT * FROM library_items WHERE id = ?').get(id);
      return row ? rowToItem(row) : null;
    },

    getItemsByIds(ids) {
      if (ids.length === 0) return [];
      const placeholders = ids.map(() => '?').join(', ');
      return db
        .prepare(`SELECT * FROM library_items WHERE id IN (${placeholders})`)
        .all(...(ids as SqlValue[]))
        .map(rowToItem);
    },

    browse(query, workKeys) {
      const search = [...new Set(searchWords(query.search ?? ''))].join(' ');
      const videoSearch = Boolean(search) && (!query.section || ['movie', 'tv', 'anime'].includes(query.section));
      const group = videoSearch && query.group !== 'series' ? 'catalog' : (query.group ?? 'item');
      const scope = ['missing = 0'];
      const scopeParams: SqlValue[] = [];
      const category = query.onlineCategory;
      const online = category !== undefined;
      if (category !== undefined) {
        scope.push(ONLINE_SOURCE_SCOPE, Object.hasOwn(ONLINE_CATALOG_SCOPE, category)
          ? ONLINE_CATALOG_SCOPE[category] : ONLINE_CATALOG_SCOPE.all);
      }
      if (query.section) {
        scope.push('section = ?');
        scopeParams.push(query.section);
      }
      if (query.sourceId) {
        scope.push('source_id = ?');
        scopeParams.push(query.sourceId);
      }
      if (query.workKey) {
        scope.push('work_key = ?');
        scopeParams.push(query.workKey);
      }
      if (workKeys) {
        scope.push('work_key IN (SELECT value FROM json_each(?))');
        scopeParams.push(JSON.stringify(workKeys));
      }
      if (group === 'series') scope.push('series_key IS NOT NULL');
      // 首页的片库独立于音乐和照片分区。
      if (group === 'catalog' && !query.section && !online) scope.push("section IN ('movie', 'tv', 'anime')");

      const filters: string[] = [];
      const filterParams: SqlValue[] = [];
      if (search) {
        filters.push('library_search(?, title, series_title, name, search_alias) = 1');
        filterParams.push(search);
      } else if (query.search?.trim()) {
        filters.push('instr(name, ?) > 0');
        filterParams.push(query.search.trim());
      }
      const genreColumn = group === 'item' ? 'genres' : 'effective_genres';
      if (query.genre === 'untagged') {
        filters.push(`json_array_length(${genreColumn}) = 0`);
      } else if (query.genre) {
        filters.push(`EXISTS (SELECT 1 FROM json_each(${genreColumn}) WHERE value = ?)`);
        filterParams.push(query.genre);
      }
      const orderCol = {
        added: 'added_at',
        title: 'title',
        year: 'display_year',
        rating: 'display_rating',
        episode: 'episode',
      }[query.sort ?? 'added'];
      const order = query.order === 'asc' ? 'ASC' : 'DESC';
      const limit = query.limit ?? 200;
      const offset = query.offset ?? 0;
      const params = [...scopeParams, ...filterParams];
      if (group !== 'item') {
        const matchingFilter = query.genre === 'untagged'
          ? [...filters.slice(0, -1), 'work_key NOT IN (SELECT work_key FROM scoped WHERE json_array_length(effective_genres) > 0)']
          : filters;
        const cte = `WITH candidates AS (
          SELECT * FROM library_items WHERE ${scope.join(' AND ')}
        ), scoped AS (
          SELECT candidates.*, COALESCE(work_genres.genres, candidates.genres) AS effective_genres
          FROM candidates LEFT JOIN work_genres USING (work_key)
        ), matches AS (
          SELECT DISTINCT work_key FROM scoped ${matchingFilter.length ? `WHERE ${matchingFilter.join(' AND ')}` : ''}
        )`;
        const total = mustNum(db.prepare(`${cte} SELECT COUNT(*) AS c FROM matches`).get(...params)?.['c']);
        const rows = db.prepare(`${cte}, ranked AS (
          SELECT scoped.*, ROW_NUMBER() OVER (
            PARTITION BY work_key, ${EPISODE_KEY} ORDER BY ${FILE_PREFERENCE}
          ) AS preference
          FROM scoped JOIN matches USING (work_key)
        ), preferred AS (
          SELECT ranked.*, ROW_NUMBER() OVER (PARTITION BY work_key ORDER BY ${FIRST_EPISODE_ORDER}) AS cover_rank
          FROM ranked WHERE preference = 1
        ), cards AS (
          SELECT work_key, MAX(series_key) AS sk, MAX(CASE WHEN cover_rank = 1 THEN id END) AS artwork_id,
                 COALESCE(MAX(series_title), MAX(title)) AS title,
                 MIN(display_year) AS display_year, MAX(section) AS section,
                 GROUP_CONCAT(DISTINCT source_id) AS source_ids,
                 COUNT(*) AS episode_count, COUNT(DISTINCT COALESCE(season, 1)) AS season_count,
                 GROUP_CONCAT(DISTINCT COALESCE(season, 1)) AS seasons,
                 MAX(added_at) AS added_at, MAX(display_rating) AS display_rating, MIN(episode) AS episode,
                 MAX(display_poster) AS poster, MAX(display_overview) AS overview
          FROM preferred GROUP BY work_key
          ORDER BY ${orderCol} ${order}, title ASC, work_key ASC LIMIT ? OFFSET ?
        ) SELECT cards.*,
          (SELECT MAX(i.episode) FROM library_items i JOIN playback p ON p.item_id = i.id
           WHERE i.series_key = cards.sk AND i.missing = 0 AND p.finished = 0${online ? ' AND ' + ONLINE_SOURCE_SCOPE : ''}) AS last_watched_episode,
          (SELECT s.poster_item_id FROM scoped s
           WHERE s.work_key = cards.work_key AND s.poster_item_id IS NOT NULL
           ORDER BY CASE WHEN s.id = cards.artwork_id THEN 0 ELSE 1 END, s.poster_item_id LIMIT 1) AS poster_item_id,
          (SELECT json_group_array(DISTINCT value) FROM scoped JOIN json_each(scoped.effective_genres)
           WHERE scoped.work_key = cards.work_key) AS genres
        FROM cards ORDER BY ${orderCol} ${order}, title ASC, work_key ASC`).all(...params, limit, offset);

        const itemById = new Map(repo.getItemsByIds(rows.filter((row) => row['sk'] === null).map((row) => mustStr(row['artwork_id'])))
          .map((item) => [item.id, item]));
        const entries: CatalogEntry[] = [];
        const series: SeriesSummary[] = [];
        const items: MediaItem[] = [];
        for (const row of rows) {
          if (row['sk'] !== null) {
            const summary = rowToSeries(row);
            series.push(summary);
            entries.push({ kind: 'series', series: summary, workKey: mustStr(row['work_key']) });
          } else {
            const item = itemById.get(mustStr(row['artwork_id']));
            if (!item) continue;
            item.genres = readGenres(row['genres']);
            item.posterItemId = str(row['poster_item_id']);
            items.push(item);
            entries.push({ kind: 'item', item, workKey: mustStr(row['work_key']) });
          }
        }
        return { total, entries, series, items };
      }

      const whereSql = [...scope, ...filters].join(' AND ');
      const total = mustNum(db.prepare(`SELECT COUNT(*) AS c FROM library_items WHERE ${whereSql}`).get(...params)?.['c']);
      const items = db
        .prepare(
          `SELECT * FROM library_items WHERE ${whereSql} ORDER BY ${orderCol} ${order}, title ASC LIMIT ? OFFSET ?`,
        )
        .all(...params, limit, offset)
        .map(rowToItem);
      return { total, items, series: [] };
    },

    getSeries(key, onlineOnly, preferredSourceId) {
      const scope = 'series_key = ? AND missing = 0' + (onlineOnly === true ? ' AND ' + ONLINE_SOURCE_SCOPE : '');
      const sourcePreference = preferredSourceId ? '(source_id = ?) DESC, ' : '';
      const rows = db
        .prepare(
          `WITH ranked AS (
             SELECT library_items.*, ROW_NUMBER() OVER (PARTITION BY ${EPISODE_KEY} ORDER BY ${sourcePreference}${FILE_PREFERENCE}) AS preference
             FROM library_items WHERE ${scope}
           ) SELECT * FROM ranked WHERE preference = 1 ORDER BY ${FIRST_EPISODE_ORDER}`,
        )
        .all(...(preferredSourceId ? [preferredSourceId, key] : [key]))
        .map(rowToItem);
      if (rows.length === 0) return null;
      const first = rows[0]!;
      const seasons = [...new Set(rows.map((r) => r.season ?? 1))].sort((a, b) => a - b);
      const info = db.prepare(`SELECT MIN(display_year) AS year, MAX(display_poster) AS poster,
                               MAX(display_overview) AS overview, MAX(display_rating) AS rating,
                               MAX(added_at) AS added_at, GROUP_CONCAT(DISTINCT source_id) AS source_ids
                               FROM library_items WHERE ${scope}`).get(key);
      const posterItemId = db.prepare(`SELECT poster_item_id FROM library_items
        WHERE ${scope} AND poster_item_id IS NOT NULL
        ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, poster_item_id LIMIT 1`).get(key, first.id);
      const genres = db.prepare(`SELECT DISTINCT value FROM library_items JOIN json_each(library_items.genres)
                                 WHERE ${scope}`).all(key).map((row) => row['value']);
      const override = db.prepare('SELECT genres FROM work_genres WHERE work_key = ?').get(`series:${key}`);
      const summary: SeriesSummary = {
        key,
        title: first.seriesTitle ?? first.title,
        year: num(info?.['year']),
        section: first.section,
        sourceIds: mustStr(info?.['source_ids']).split(',').filter(Boolean),
        episodeCount: rows.length,
        seasonCount: seasons.length,
        seasons,
        poster: str(info?.['poster']),
        overview: str(info?.['overview']),
        rating: num(info?.['rating']),
        posterItemId: str(posterItemId?.['poster_item_id']),
        artworkId: first.id,
        genres: override ? readGenres(override['genres']) : GENRES.filter((genre) => genres.includes(genre)),
        latestAddedAt: mustNum(info?.['added_at']),
        lastWatchedEpisode: null,
      };
      return { summary, items: rows };
    },

    updateWorkGenres(workKey, genres) {
      if (!db.prepare(`SELECT 1 FROM library_items WHERE missing = 0 AND work_key = ? LIMIT 1`).get(workKey)) {
        throw new Error('作品已移除或尚未入库');
      }
      if (genres === null) {
        db.prepare('DELETE FROM work_genres WHERE work_key = ?').run(workKey);
      } else {
        db.prepare(`INSERT INTO work_genres (work_key, genres) VALUES (?, ?)
                    ON CONFLICT (work_key) DO UPDATE SET genres = excluded.genres`)
          .run(workKey, JSON.stringify(GENRES.filter((genre) => genres.includes(genre))));
      }
    },

    sectionCounts() {
      return db
        .prepare('SELECT section, COUNT(*) AS c FROM library_items WHERE missing = 0 GROUP BY section')
        .all()
        .map((r) => ({ section: mustStr(r['section'], 'other') as LibrarySection, count: mustNum(r['c']) }));
    },

    countItems() {
      return mustNum(db.prepare('SELECT COUNT(*) AS c FROM library_items WHERE missing = 0').get()?.['c']);
    },

    updateItemMeta(id, meta) {
      const sets: string[] = [];
      const params: SqlValue[] = [];
      const push = (col: string, value: SqlValue) => {
        sets.push(`${col} = ?`);
        params.push(value);
      };
      if (meta.poster !== undefined) push('poster', meta.poster);
      if (meta.backdrop !== undefined) push('backdrop', meta.backdrop);
      if (meta.overview !== undefined) push('overview', meta.overview);
      if (meta.rating !== undefined) push('rating', meta.rating);
      if (meta.durationSec !== undefined) push('duration_sec', meta.durationSec);
      if (meta.width !== undefined) push('width', meta.width);
      if (meta.height !== undefined) push('height', meta.height);
      if (meta.resolution !== undefined) push('resolution', meta.resolution);
      if (meta.year !== undefined) push('year', meta.year);
      if (meta.title !== undefined) push('title', meta.title);
      if (sets.length === 0) return;
      push('updated_at', Date.now());
      params.push(id);
      db.prepare(`UPDATE items SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    },

    savePlayback(record) {
      db.prepare(
        `INSERT INTO playback (item_id, series_key, position, duration, finished, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(item_id) DO UPDATE SET position = excluded.position, duration = excluded.duration,
           finished = excluded.finished, updated_at = excluded.updated_at, series_key = excluded.series_key`,
      ).run(
        record.itemId,
        record.seriesKey,
        record.position,
        record.duration,
        record.finished ? 1 : 0,
        record.updatedAt,
      );
    },

    getPlayback(itemId) {
      const row = db.prepare('SELECT * FROM playback WHERE item_id = ?').get(itemId);
      if (!row) return null;
      return {
        itemId: mustStr(row['item_id']),
        seriesKey: str(row['series_key']),
        position: mustNum(row['position']),
        duration: mustNum(row['duration']),
        finished: bool(row['finished']),
        updatedAt: mustNum(row['updated_at']),
      };
    },

    clearPlayback(itemId) {
      db.prepare('DELETE FROM playback WHERE item_id = ?').run(itemId);
    },

    continueWatching(limit) {
      const rows = db
        .prepare(
          `SELECT * FROM (
             SELECT p.*, ROW_NUMBER() OVER (PARTITION BY COALESCE(i.series_key, i.id) ORDER BY p.updated_at DESC) AS preference
             FROM playback p JOIN library_items i ON i.id = p.item_id
             WHERE p.finished = 0 AND p.position > 20 AND i.missing = 0
           ) WHERE preference = 1 ORDER BY updated_at DESC LIMIT ?`,
        )
        .all(limit);
      const out: Array<{ item: MediaItem; record: PlaybackRecord }> = [];
      for (const row of rows) {
        const item = repo.getItem(mustStr(row['item_id']));
        if (!item) continue;
        out.push({
          item,
          record: {
            itemId: item.id,
            seriesKey: str(row['series_key']),
            position: mustNum(row['position']),
            duration: mustNum(row['duration']),
            finished: bool(row['finished']),
            updatedAt: mustNum(row['updated_at']),
          },
        });
      }
      return out;
    },

    listTmdbWorks(sourceIds, retryBefore) {
      return db.prepare(`
        WITH works AS (
          SELECT work_key, series_key, MIN(COALESCE(series_title, title)) AS title, MIN(year) AS year
          FROM library_items
          WHERE missing = 0 AND section IN ('movie', 'tv', 'anime') AND (
            ? IS NULL OR source_id IN (SELECT value FROM json_each(?))
          )
          GROUP BY work_key, series_key
        )
        SELECT works.* FROM works LEFT JOIN tmdb_metadata ON tmdb_work_key = work_key
        WHERE tmdb_work_key IS NULL OR (tmdb_id IS NULL AND checked_at < ?)
        ORDER BY work_key
      `).all(sourceIds === null ? null : 1, JSON.stringify(sourceIds), retryBefore).map((row) => {
        const seriesKey = str(row['series_key']);
        return {
          workKey: mustStr(row['work_key']),
          kind: seriesKey ? 'tv' : 'movie',
          title: mustStr(row['title']),
          year: seriesKey ? num(seriesKey.slice(seriesKey.lastIndexOf('#') + 1)) : num(row['year']),
        };
      });
    },

    saveTmdbMetadata(workKey, metadata) {
      saveTmdbMetadataStmt.run(workKey, metadata?.id ?? null, metadata?.year ?? null, metadata?.poster ?? null, metadata?.backdrop ?? null,
        metadata?.overview ?? null, metadata?.rating ?? null, Date.now());
    },

    getSetting(key) {
      const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
      return row ? JSON.parse(mustStr(row['value'], 'null')) as unknown : undefined;
    },

    getAllSettings() {
      const out: Record<string, unknown> = {};
      for (const row of db.prepare('SELECT key, value FROM settings WHERE key NOT IN (?, ?)').all(TMDB_CREDENTIAL_KEY, USER_PROFILE_KEY)) {
        try {
          out[mustStr(row['key'])] = JSON.parse(mustStr(row['value'], 'null'));
        } catch {
          /* ignore corrupt row */
        }
      }
      return out as Partial<AppSettings>;
    },

    setSetting(key, value) {
      db.prepare(
        `INSERT INTO settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run(key, JSON.stringify(value ?? null));
    },
  };

  return repo;
}

function rowToSeries(row: Row): SeriesSummary {
  const seasonsRaw = str(row['seasons']) ?? '';
  const seasons = seasonsRaw
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => a - b);
  return {
    key: mustStr(row['sk']),
    title: mustStr(row['title']),
    year: num(row['display_year']),
    section: (mustStr(row['section'], 'tv') as LibrarySection) || 'tv',
    sourceIds: (str(row['source_ids']) ?? '').split(',').filter(Boolean),
    episodeCount: mustNum(row['episode_count']),
    seasonCount: mustNum(row['season_count']),
    seasons,
    poster: str(row['poster']),
    overview: str(row['overview']),
    rating: num(row['display_rating']),
    posterItemId: str(row['poster_item_id']),
    artworkId: mustStr(row['artwork_id']),
    genres: readGenres(row['genres']),
    latestAddedAt: mustNum(row['added_at']),
    lastWatchedEpisode: num(row['last_watched_episode']),
  };
}

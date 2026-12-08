/** SQLite DDL — 迁移通过 PRAGMA user_version 递增执行 */

export const SCHEMA_VERSION = 10;

export const DDL_V1 = `
CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  config TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_scan_at INTEGER,
  last_scan_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  ext TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime INTEGER NOT NULL,
  section TEXT NOT NULL,
  title TEXT NOT NULL,
  year INTEGER,
  season INTEGER,
  episode INTEGER,
  episode_end INTEGER,
  series_key TEXT,
  series_title TEXT,
  resolution TEXT,
  quality TEXT,
  video_codec TEXT,
  audio_codec TEXT,
  release_group TEXT,
  confidence REAL NOT NULL DEFAULT 0,
  poster TEXT,
  backdrop TEXT,
  overview TEXT,
  rating REAL,
  duration_sec REAL,
  width INTEGER,
  height INTEGER,
  added_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  missing INTEGER NOT NULL DEFAULT 0,
  UNIQUE(source_id, path)
);

CREATE INDEX IF NOT EXISTS idx_items_section ON items(section, missing);
CREATE INDEX IF NOT EXISTS idx_items_source ON items(source_id, missing);
CREATE INDEX IF NOT EXISTS idx_items_series ON items(series_key);
CREATE INDEX IF NOT EXISTS idx_items_updated ON items(updated_at);

CREATE TABLE IF NOT EXISTS playback (
  item_id TEXT PRIMARY KEY,
  series_key TEXT,
  position REAL NOT NULL,
  duration REAL NOT NULL,
  finished INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_playback_updated ON playback(updated_at);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export const DDL_V2 = `
ALTER TABLE items ADD COLUMN genres TEXT NOT NULL DEFAULT '[]';
CREATE TABLE work_genres (
  work_key TEXT PRIMARY KEY,
  genres TEXT NOT NULL
);
`;

export const DDL_V3 = `ALTER TABLE items ADD COLUMN poster_item_id TEXT;`;

export const WORK_KEY = `CASE
  WHEN series_key IS NOT NULL THEN 'series:' || series_key
  WHEN section = 'movie' THEN 'movie:' || lower(replace(replace(trim(title), ' ', ''), '·', '')) || '#' || COALESCE(year, '')
  ELSE id END`;

export const DDL_V4 = `ALTER TABLE items ADD COLUMN search_alias TEXT;`;

function libraryItemsView(extraColumns = '', where = ''): string {
  return `
CREATE VIEW library_items AS
  SELECT items.*, ${WORK_KEY} AS work_key, ${extraColumns}
         COALESCE(poster, tmdb_poster) AS display_poster,
         COALESCE(backdrop, tmdb_backdrop) AS display_backdrop,
         COALESCE(overview, tmdb_overview) AS display_overview,
         COALESCE(rating, tmdb_rating) AS display_rating,
         CASE WHEN series_key IS NULL THEN COALESCE(year, tmdb_year)
           ELSE COALESCE(tmdb_year, year) END AS display_year
  FROM items LEFT JOIN tmdb_metadata ON tmdb_work_key = (${WORK_KEY}) ${where};
`;
}

export const DDL_V5 = `
CREATE TABLE tmdb_metadata (
  tmdb_work_key TEXT PRIMARY KEY,
  tmdb_id INTEGER,
  tmdb_year INTEGER,
  tmdb_poster TEXT,
  tmdb_backdrop TEXT,
  tmdb_overview TEXT,
  tmdb_rating REAL,
  checked_at INTEGER NOT NULL
);
${libraryItemsView()}
`;

export const DDL_V6 = `
CREATE TABLE favorite_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE
);

CREATE TABLE favorites (
  work_key TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  group_id TEXT REFERENCES favorite_groups(id) ON DELETE SET NULL,
  seen_episodes TEXT NOT NULL DEFAULT '[]',
  unread INTEGER NOT NULL DEFAULT 0,
  added_at INTEGER NOT NULL,
  updated_at INTEGER
);
`;

const VERIFIED_ONLINE_RESOLUTION = '(SELECT verified_resolution FROM vod_quality WHERE item_id = items.id) AS verified_online_resolution,';

export const DDL_V7 = `
CREATE TABLE vod_quality (
  item_id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  checked_at INTEGER NOT NULL,
  verified_resolution TEXT,
  stream TEXT
);

DROP VIEW library_items;
${libraryItemsView(VERIFIED_ONLINE_RESOLUTION)}
`;

export const DDL_V8 = `
CREATE TABLE video_repairs (
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  target TEXT NOT NULL,
  status TEXT NOT NULL,
  path TEXT,
  width INTEGER,
  height INTEGER,
  error TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (item_id, target)
);
`;

export const DDL_V9 = `
ALTER TABLE video_repairs ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
ALTER TABLE video_repairs ADD COLUMN expand_series INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS video_repairs_pending_idx ON video_repairs(priority DESC, updated_at) WHERE status = 'queued';
`;

export const DDL_V10 = `
CREATE TABLE removed_online_works (
  work_key TEXT PRIMARY KEY
);

DROP VIEW library_items;
${libraryItemsView(VERIFIED_ONLINE_RESOLUTION, `WHERE NOT (
  items.source_id IN (SELECT id FROM sources WHERE kind = 'online')
  AND (${WORK_KEY}) IN (SELECT work_key FROM removed_online_works)
)`)}
`;

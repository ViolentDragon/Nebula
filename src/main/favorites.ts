import { randomUUID } from 'node:crypto';
import type { Repository } from './db';
import { FAVORITE_REFRESH_INTERVAL, type FavoriteAction, type FavoriteEntry, type FavoriteSelection, type FavoritesState, type FavoriteUpdate } from '../shared/favorites';
import type { StorageSource } from '../shared/types';

type EpisodeRange = { season: number; first: number; last: number };

function episodeRanges(rows: Record<string, unknown>[]): EpisodeRange[] {
  return rows.flatMap(({ season, episode, episode_end }) => {
    if (typeof season !== 'number' || !Number.isSafeInteger(season) || season < 0 ||
        typeof episode !== 'number' || !Number.isSafeInteger(episode) || episode < 0) return [];
    const last = typeof episode_end === 'number' && Number.isSafeInteger(episode_end) ? Math.max(episode, episode_end) : episode;
    return [{ season, first: episode, last }];
  });
}

function mergeRanges(ranges: EpisodeRange[]): EpisodeRange[] {
  const merged: EpisodeRange[] = [];
  for (const range of ranges.sort((a, b) => a.season - b.season || a.first - b.first || a.last - b.last)) {
    const previous = merged.at(-1);
    if (previous?.season === range.season && range.first <= previous.last + 1) {
      previous.last = Math.max(previous.last, range.last);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

const episodeCount = (ranges: EpisodeRange[]) => ranges.reduce((total, { first, last }) => total + last - first + 1, 0);

export function sourcesDueForRefresh(sources: readonly StorageSource[], followed: ReadonlySet<string>, now: number): StorageSource[] {
  const cutoff = now - FAVORITE_REFRESH_INTERVAL;
  return sources.filter((source) =>
    (source.kind === 'online' || followed.has(source.id)) && source.enabled &&
    source.config.scanScope?.mode !== 'pending' && (source.lastScanAt === null || source.lastScanAt <= cutoff));
}

export function createFavorites(repo: Pick<Repository, 'db' | 'browse' | 'getSeries'>) {
  const { db } = repo;
  const getGroup = db.prepare('SELECT id FROM favorite_groups WHERE id = ?');
  const getFavorite = db.prepare('SELECT work_key FROM favorites WHERE work_key = ?');
  const getEpisodes = db.prepare(
    'SELECT COALESCE(season, 1) AS season, episode, episode_end FROM library_items WHERE series_key = ? AND episode IS NOT NULL',
  );
  const observe = db.prepare(
    "SELECT favorites.work_key, favorites.title, favorites.seen_episodes, COALESCE(i.season, 1) AS season, " +
    "i.episode, i.episode_end FROM favorites JOIN library_items i ON favorites.work_key = 'series:' || i.series_key " +
    'WHERE i.source_id = ? AND i.missing = 0 AND i.episode IS NOT NULL',
  );
  const writeEpisodes = db.prepare(
    'UPDATE favorites SET seen_episodes = ?, unread = unread + ?, updated_at = ? WHERE work_key = ?',
  );

  function list(): FavoritesState {
    const groups = db.prepare('SELECT id, name FROM favorite_groups ORDER BY name COLLATE NOCASE, id').all()
      .map(({ id, name }) => ({ id: String(id), name: String(name) }));
    const rows = db.prepare(
      'SELECT work_key, title, group_id, unread, updated_at FROM favorites ORDER BY added_at DESC, work_key',
    ).all();
    const keys = rows.map(({ work_key }) => String(work_key));
    const cards = keys.length ? repo.browse({ group: 'catalog', limit: keys.length }, keys).entries ?? [] : [];
    const artwork = new Map<string, FavoriteEntry['artwork']>();
    for (const card of cards) {
      if (!card.workKey) continue;
      const item = card.kind === 'series' ? card.series : card.item;
      artwork.set(card.workKey, {
        id: 'artworkId' in item ? item.artworkId : item.id,
        poster: item.poster,
        posterItemId: item.posterItemId ?? null,
      });
    }
    const entries: FavoriteEntry[] = rows.map((row) => {
      const workKey = String(row.work_key);
      const image = artwork.get(workKey);
      return {
        workKey,
        title: String(row.title),
        groupId: typeof row.group_id === 'string' ? row.group_id : null,
        unread: Number(row.unread),
        updatedAt: typeof row.updated_at === 'number' ? row.updated_at : null,
        ...(image ? { artwork: image } : {}),
      };
    });
    return { groups, entries };
  }

  function select(workKey: string): FavoriteSelection | null {
    if (typeof workKey !== 'string' || !workKey || workKey.length > 1024) return null;
    if (workKey.startsWith('series:')) {
      const result = repo.getSeries(workKey.slice('series:'.length));
      return result ? { kind: 'series', ...result } : null;
    }
    const item = repo.browse({ workKey, group: 'catalog', limit: 1 }).items[0];
    return item ? { kind: 'item', item } : null;
  }

  function requireGroup(id: string) {
    if (typeof id !== 'string' || !getGroup.get(id)) throw new Error('该收藏分组已不存在');
  }

  function groupName(value: string, groupId?: string): string {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > 40) {
      throw new Error('请输入 1 到 40 个字符的分组名称');
    }
    const name = value.trim();
    if (db.prepare('SELECT id FROM favorite_groups WHERE name = ? COLLATE NOCASE AND id <> ?').get(name, groupId ?? '')) {
      throw new Error('已有同名分组');
    }
    return name;
  }

  function apply(action: FavoriteAction): FavoritesState {
    switch (action?.type) {
      case 'add': {
        if (typeof action.workKey !== 'string') throw new Error('收藏作品无效');
        if (getFavorite.get(action.workKey)) break;
        const selected = select(action.workKey);
        if (!selected) throw new Error('这部作品已无法在影库中找到');
        const title = selected.kind === 'series' ? selected.summary.title : selected.item.title;
        const baseline = selected.kind === 'series'
          ? mergeRanges(episodeRanges(getEpisodes.all(selected.summary.key)))
          : [];
        db.prepare('INSERT INTO favorites (work_key, title, seen_episodes, added_at) VALUES (?, ?, ?, ?)')
          .run(action.workKey, title, JSON.stringify(baseline), Date.now());
        break;
      }
      case 'remove':
        if (typeof action.workKey !== 'string') throw new Error('收藏作品无效');
        db.prepare('DELETE FROM favorites WHERE work_key = ?').run(action.workKey);
        break;
      case 'move':
        if (action.groupId !== null) requireGroup(action.groupId);
        if (typeof action.workKey !== 'string' || !getFavorite.get(action.workKey)) throw new Error('该收藏已不存在');
        db.prepare('UPDATE favorites SET group_id = ? WHERE work_key = ?').run(action.groupId, action.workKey);
        break;
      case 'read':
        if (typeof action.workKey !== 'string') throw new Error('收藏作品无效');
        db.prepare('UPDATE favorites SET unread = 0 WHERE work_key = ? AND unread > 0').run(action.workKey);
        break;
      case 'read-all':
        db.prepare('UPDATE favorites SET unread = 0 WHERE unread > 0').run();
        break;
      case 'group-create':
        db.prepare('INSERT INTO favorite_groups (id, name) VALUES (?, ?)').run(randomUUID(), groupName(action.name));
        break;
      case 'group-rename':
        requireGroup(action.groupId);
        db.prepare('UPDATE favorite_groups SET name = ? WHERE id = ?').run(groupName(action.name, action.groupId), action.groupId);
        break;
      case 'group-remove':
        requireGroup(action.groupId);
        db.prepare('DELETE FROM favorite_groups WHERE id = ?').run(action.groupId);
        break;
      default:
        throw new Error('未知的收藏操作');
    }
    return list();
  }

  function sourceIds(): Set<string> {
    return new Set(db.prepare(
      "SELECT DISTINCT i.source_id FROM favorites JOIN library_items i ON i.series_key = substr(favorites.work_key, 8) " +
      "WHERE favorites.work_key LIKE 'series:%'",
    ).all().map(({ source_id }) => String(source_id)));
  }

  function recordUpdates(sourceId: string, now = Date.now()): FavoriteUpdate[] {
    const found = new Map<string, { title: string; baseline: EpisodeRange[]; rows: Record<string, unknown>[] }>();
    for (const row of observe.all(sourceId)) {
      const key = String(row.work_key);
      let work = found.get(key);
      if (!work) {
        work = { title: String(row.title), baseline: JSON.parse(String(row.seen_episodes)) as EpisodeRange[], rows: [] };
        found.set(key, work);
      }
      work.rows.push(row);
    }
    if (!found.size) return [];

    const updates: FavoriteUpdate[] = [];
    db.exec('BEGIN');
    try {
      for (const [key, { title, baseline, rows }] of found) {
        const merged = mergeRanges([...baseline, ...episodeRanges(rows)]);
        const episodes = episodeCount(merged) - episodeCount(baseline);
        if (episodes <= 0) continue;
        writeEpisodes.run(JSON.stringify(merged), episodes, now, key);
        updates.push({ title, episodes });
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return updates;
  }

  return { list, select, apply, sourceIds, recordUpdates };
}

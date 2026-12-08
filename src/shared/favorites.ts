import type { MediaItem, SeriesSummary } from './types';

export const FAVORITE_REFRESH_INTERVAL = 6 * 60 * 60_000;

export interface FavoriteGroup {
  id: string;
  name: string;
}

export interface FavoriteEntry {
  workKey: string;
  title: string;
  groupId: string | null;
  unread: number;
  updatedAt: number | null;
  artwork?: { id: string; poster: string | null; posterItemId: string | null };
}

export interface FavoritesState {
  groups: FavoriteGroup[];
  entries: FavoriteEntry[];
}

export interface FavoriteUpdate {
  title: string;
  episodes: number;
}

export type FavoriteSelection =
  | { kind: 'item'; item: MediaItem }
  | { kind: 'series'; summary: SeriesSummary; items: MediaItem[] };

export type FavoriteAction =
  | { type: 'add' | 'remove' | 'read'; workKey: string }
  | { type: 'move'; workKey: string; groupId: string | null }
  | { type: 'group-create'; name: string }
  | { type: 'group-rename'; groupId: string; name: string }
  | { type: 'group-remove'; groupId: string }
  | { type: 'read-all' };

export const DEFAULT_LIBRARY_MENU = ['all', 'movie', 'tv', 'anime', 'online', 'music', 'photo', 'favorites', 'continue', 'live'] as const;
export type LibraryMenuKey = (typeof DEFAULT_LIBRARY_MENU)[number];

export function normalizeLibraryMenuOrder(value: unknown): LibraryMenuKey[] {
  const stored = Array.isArray(value) ? value.filter((key): key is LibraryMenuKey =>
    DEFAULT_LIBRARY_MENU.includes(key as LibraryMenuKey)) : [];
  return [...new Set([...stored, ...DEFAULT_LIBRARY_MENU])];
}

export interface LiveStream {
  name: string;
  url: string;
}

export const MAX_LIVE_STREAMS = 200;

export function normalizeLiveUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const url = new URL(value.trim());
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

export function splitM3uInfo(line: string): { metadata: string; title: string } | null {
  const title = line.match(/,(?=(?:[^"]*"[^"]*")*[^"]*$)(.+)$/);
  if (!title || title.index === undefined) return null;
  return { metadata: line.slice('#EXTINF:'.length, title.index), title: title[1]!.trim() };
}

export function parseLivePlaylist(text: string): LiveStream[] {
  if (/^#EXT-X-/m.test(text)) return [];
  const entries = new Map<string, LiveStream>();
  let name = '';
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#EXTINF:')) {
      name = splitM3uInfo(trimmed)?.title.slice(0, 80) ?? '';
    } else if (!trimmed.startsWith('#')) {
      const url = normalizeLiveUrl(trimmed);
      if (url && !entries.has(url)) entries.set(url, { url, name: name || new URL(url).hostname });
      name = '';
    }
    if (entries.size === MAX_LIVE_STREAMS) break;
  }
  return [...entries.values()];
}

import type { OnlineCatalogCategory, OnlineSourceConfig, OnlineVideoSection } from './types';
import { VOD_SEARCH_SOURCES } from './vod-search';

export const ONLINE_VIDEO_EXTENSIONS = new Set(['m3u8', 'mp4', 'm4v', 'mov', 'webm', 'mkv', 'ts', 'mpd']);

function sourceHostname(url: URL | null): string {
  return url?.hostname.replace(/^www\./, '').replace(/\.$/, '') ?? '';
}

export function onlineSourceDisplayName(config: OnlineSourceConfig, savedName: string): string {
  const declared = VOD_SEARCH_SOURCES.find(({ id }) => id === config.vod?.source);
  if (declared) return declared.name;

  const address = URL.parse(config.url);
  const hostname = sourceHostname(address);
  const known = hostname && VOD_SEARCH_SOURCES.find(({ url, streamHosts }) =>
    hostname === sourceHostname(URL.parse(url)) || streamHosts?.includes(hostname));
  if (known) return known.name;

  const extension = address?.pathname.split('.').pop()?.toLowerCase() ?? '';
  if (config.vod || (!config.vodOnly && ONLINE_VIDEO_EXTENSIONS.has(extension))) {
    return hostname || '在线片源';
  }
  return savedName;
}

export const ONLINE_CATALOG_LABELS: Record<OnlineCatalogCategory, string> = {
  all: '全部',
  animation: '动画',
  anime: '动漫',
  tv: '电视剧',
  movie: '电影',
};

const nexonic = 'https://raw.githubusercontent.com/nexonic-technologies/nexonic-iptv/main/playlists/vod';
const nexus = 'https://dearbulut.github.io/iptv/playlists/vod';
const publicDomain = 'https://raw.githubusercontent.com/OnlineM3U/publicdomainm3u/main';
const bitinfinitus = 'https://raw.githubusercontent.com/bitinfinitus/public-domain-catalog/main/catalog/en';

export const ONLINE_PRESETS = [
  {
    id: 'animation',
    name: '开放动画',
    description: 'Nexonic IPTV · 动画短片及公开授权动画',
    config: { kind: 'online', url: nexonic + '/genres/animation.m3u', section: 'anime' },
  },
  {
    id: 'series',
    name: '经典剧集',
    description: 'Nexonic IPTV · 公版及开放授权电视剧',
    config: { kind: 'online', url: nexonic + '/series.m3u', section: 'tv' },
  },
  {
    id: 'recent',
    name: '近期电视剧',
    description: 'MediathekViewWeb · 德国公共电视台近期更新的《Tatort》',
    config: { kind: 'online', url: 'https://mediathekviewweb.de/api/query', query: 'Tatort', section: 'tv' },
  },
] satisfies Array<{ id: string; name: string; description: string; config: OnlineSourceConfig }>;

export const GITHUB_VOD_PRESETS = [
  { name: 'Nexonic IPTV · 动画', config: ONLINE_PRESETS[0]!.config },
  { name: 'Nexonic IPTV · 剧集', config: ONLINE_PRESETS[1]!.config },
  { name: 'Nexonic IPTV · 电影', config: { kind: 'online', url: nexonic + '/movies.m3u', vodOnly: true } },
  { name: 'IPTV Nexus · 电影', config: { kind: 'online', url: nexus + '/movies.m3u', vodOnly: true } },
  { name: 'IPTV Nexus · 剧集', config: { kind: 'online', url: nexus + '/series.m3u', vodOnly: true } },
  { name: 'PublicDomainM3U · 电影', config: { kind: 'online', url: publicDomain + '/movies.m3u', vodOnly: true } },
  { name: 'PublicDomainM3U · 剧集', config: { kind: 'online', url: publicDomain + '/series.m3u', section: 'tv', vodOnly: true } },
  { name: 'Legal Free IPTV · 点播', config: { kind: 'online', url: 'https://biskyt.github.io/legalFreeIPTVplaylist/vod.m3u', vodOnly: true } },
  { name: 'Public Domain Catalog · 电影与剧集', config: { kind: 'online', url: bitinfinitus + '/public_domain_master_en.m3u8', vodOnly: true } },
] satisfies Array<{ name: string; config: OnlineSourceConfig }>;

export type OnlineImportRequest =
  | { mode: 'github' }
  | { mode: 'links'; links: string[]; name?: string; section?: OnlineVideoSection };

export interface OnlineImportResult {
  added: number;
  skipped: number;
  scanIds: string[];
}

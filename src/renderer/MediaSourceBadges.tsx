import type { MediaItem, SeriesSummary, SourceKind } from '../shared/types';

const SOURCE_ORIGIN = {
  online: 'online',
  aliyun: 'cloud',
  baidu: 'cloud',
  webdav: 'cloud',
  local: 'local',
} as const satisfies Record<SourceKind, string>;

const LABELS = { online: '在线', cloud: '云盘', local: '本地' } as const;
type MediaOrigin = keyof typeof LABELS;
const ORDER: MediaOrigin[] = ['online', 'cloud', 'local'];

export function mediaOrigins(
  media: Pick<MediaItem, 'sourceId'> | Pick<SeriesSummary, 'sourceIds'>,
  sourceKinds: ReadonlyMap<string, SourceKind>,
): MediaOrigin[] {
  const ids = 'sourceIds' in media ? media.sourceIds : [media.sourceId];
  const origins = new Set<MediaOrigin>();
  for (const id of ids) {
    const kind = sourceKinds.get(id);
    if (kind) origins.add(SOURCE_ORIGIN[kind]);
  }
  return ORDER.filter((origin) => origins.has(origin));
}

export function MediaSourceBadges({ origins }: { origins: readonly MediaOrigin[] }) {
  if (origins.length === 0) return null;
  return <span className="media-source-badges" role="group" aria-label="影片来源">
    {origins.map((origin) => <span className="media-source-badge" data-origin={origin} key={origin}>{LABELS[origin]}</span>)}
  </span>;
}

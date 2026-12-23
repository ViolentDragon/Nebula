import type { CatalogEntry, MediaItem, SourceKind } from '../shared/types';
import { SECTION_LABEL } from '../shared/types';
import { Poster } from './Poster';
import { Icon } from './ui';
import { fmtTime } from './PlayerControls';
import { MediaSourceBadges, mediaOrigins } from './MediaSourceBadges';

type Resume = { item: MediaItem; record: { position: number; duration: number } };

export function LibraryShowcase({ entries, total, sources, loading, recent, sourceKinds, onOpen, onResume, onHistory, onSources, onBrowse }: {
  entries: CatalogEntry[];
  total: number;
  sources: number;
  loading: boolean;
  recent: Resume[];
  sourceKinds: ReadonlyMap<string, SourceKind>;
  onOpen: (entry: CatalogEntry) => void;
  onResume: (item: MediaItem, position: number) => void;
  onHistory: () => void;
  onSources: () => void;
  onBrowse: () => void;
}) {
  const featured = entries.find((entry) => (entry.kind === 'series' ? entry.series : entry.item).poster)
    ?? entries.find((entry) => ['movie', 'tv', 'anime'].includes((entry.kind === 'series' ? entry.series : entry.item).section));
  const item = featured?.kind === 'series' ? featured.series : featured?.item;
  const backdrop = featured?.kind === 'item' ? featured.item.backdrop : null;
  const title = item?.title;
  const meta = item ? [SECTION_LABEL[item.section], item.year, item.rating !== null ? '★ ' + item.rating.toFixed(1) : null].filter(Boolean).join('  ·  ') : '';
  return <section className="showcase" aria-label="影库精选">
    <div className="showcase__feature" data-empty={!item}>
      {backdrop ? <img className="showcase__backdrop" src={backdrop} alt="" /> : null}
      <div className="showcase__information">
        <div className="showcase__label"><Icon name={item ? 'movie' : 'home'} /> {item ? '影库精选' : '星云影库'}</div>
        <h1>{title ?? '今晚，想看什么？'}</h1>
        {item ? <div className="showcase__meta">{meta}<MediaSourceBadges origins={mediaOrigins(item, sourceKinds)} /></div>
          : <p className="showcase__intro">{loading ? '正在读取你的媒体收藏…' : '将电影、剧集和动画收纳在一个影库。'}</p>}
        {item?.overview ? <p className="showcase__intro">{item.overview}</p> : null}
        <div className="showcase__actions">
          {featured ? <button className="btn btn--primary" onClick={() => onOpen(featured)}><Icon name="play" /> {featured.kind === 'series' ? '查看剧集' : '立即观看'}</button>
            : <button className="btn btn--primary" onClick={onSources}><Icon name="plus" /> {sources ? '管理存储源' : '添加存储源'}</button>}
          {item ? <button className="btn btn--ghost" onClick={onBrowse}>全部作品 <Icon name="down" /></button> : null}
        </div>
      </div>
      {item ? <div className="showcase__poster"><Poster item={item} big /></div> : null}
    </div>
    <aside className="showcase__side">
      {recent.length ? <>
        <header className="showcase__side-head">
          <h2>继续观看</h2><button className="btn btn--ghost btn--sm" onClick={onHistory}>全部 <Icon name="forward" /></button>
        </header>
        <div className="showcase__history">
          {recent.slice(0, 3).map(({ item: media, record }) => <button key={media.id} className="resume-row" onClick={() => onResume(media, record.position)}>
            <Poster item={media} />
            <div className="resume-row__body">
              <strong>{media.seriesTitle ?? media.title}</strong>
              <small>{media.episode != null ? '第 ' + media.episode + ' 集 · ' : ''}看到 {fmtTime(record.position)}</small>
              <span className="progress"><span className="progress__bar" style={{ width: (record.duration > 0 ? Math.min(100, record.position / record.duration * 100) : 0) + '%' }} /></span>
            </div>
            <Icon name="play" />
          </button>)}
        </div>
      </> : <div className="showcase__welcome">
        <span className="showcase__welcome-icon"><Icon name="continue" /></span>
        <h2>继续观看</h2>
        <p>从影库打开影片后，观看进度会在这里出现。</p>
      </div>}
      <div className="showcase__collection">
        <dl><div><dd>{loading && !total ? '—' : total.toLocaleString('zh-CN')}</dd><dt>部作品</dt></div>
          <div><dd>{sources.toLocaleString('zh-CN')}</dd><dt>个存储源</dt></div></dl>
        <button className="btn btn--icon btn--ghost" title="管理存储源" aria-label="管理存储源" onClick={onSources}><Icon name="sources" /></button>
      </div>
    </aside>
  </section>;
}

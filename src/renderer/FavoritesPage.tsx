import { useState } from 'react';
import type { FavoriteAction, FavoritesState } from '../shared/favorites';
import { Icon, PageHeading } from './ui';
import { Poster } from './Poster';

export function FavoriteButton({ title, saved, compact, onToggle }: {
  title: string;
  saved: boolean;
  compact?: boolean;
  onToggle: () => void;
}) {
  const label = saved ? '取消收藏' : '收藏';
  return <button type="button" className={compact ? 'favorite-toggle favorite-toggle--card' : 'btn btn--ghost favorite-toggle'}
    title={label} aria-label={label + '《' + title + '》'} aria-pressed={saved} onClick={onToggle}>
    <Icon name="bookmark" />
    <span>{saved ? '已收藏' : '收藏'}</span>
  </button>;
}

const NAV_FILTERS = [
  { id: 'all', name: '全部收藏' },
  { id: 'updates', name: '有更新' },
];

export function FavoritesPage({ state, filter, pending, onFilter, onApply, onOpen }: {
  state: FavoritesState;
  filter: string;
  pending: string | null;
  onFilter: (filter: string) => void;
  onApply: (action: FavoriteAction) => Promise<FavoritesState>;
  onOpen: (workKey: string) => void;
}) {
  const [editor, setEditor] = useState<{ groupId?: string; name: string } | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const group = state.groups.find(({ id }) => id === filter);
  const unread = state.entries.filter(({ unread: count }) => count > 0).length;
  const entries = state.entries.filter((entry) => group ? entry.groupId === group.id
    : filter !== 'updates' || entry.unread > 0);
  if (filter === 'updates') entries.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));

  const apply = async (action: FavoriteAction, onDone?: (next: FavoritesState) => void) => {
    setWorking(true);
    setError(null);
    try {
      const next = await onApply(action);
      onDone?.(next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setWorking(false);
    }
  };

  return <section className="favorites-page">
    <PageHeading title="收藏" icon="bookmark" description="每 6 小时检查收藏剧集的更新"
      action={<button type="button" className="btn btn--ghost" disabled={working} onClick={() => { setEditor({ name: '' }); setError(null); }}>
        <Icon name="plus" /> 新建分组
      </button>} />
    <div className="favorites-workspace">
    <aside className="favorites-page__filters" aria-label="收藏分组">
      <h2>我的分组</h2>
      {[...NAV_FILTERS, ...state.groups].map(({ id, name }) => (
        <button type="button" className="filter-chip" aria-pressed={filter === id} key={id} onClick={() => onFilter(id)}>
          <Icon name={id === 'updates' ? 'continue' : 'bookmark'} /><span>{name}</span>
          <small>{id === 'updates' ? unread : id === 'all' ? state.entries.length : state.entries.filter((entry) => entry.groupId === id).length}</small>
        </button>
      ))}
    </aside>
    <div className="favorites-page__collection">
    <header className="catalog-heading"><h2>{group?.name ?? (filter === 'updates' ? '剧集更新' : '全部收藏')}</h2><span>{entries.length} 部作品</span></header>
    {group ? <div className="favorites-page__actions">
      <button type="button" className="btn btn--ghost btn--sm" disabled={working}
        onClick={() => setEditor({ groupId: group.id, name: group.name })}><Icon name="edit" /> 重命名</button>
      <button type="button" className="btn btn--ghost btn--sm" disabled={working}
        onClick={() => void apply({ type: 'group-remove', groupId: group.id }, () => { setEditor(null); onFilter('all'); })}>
        删除分组
      </button>
    </div> : null}
    {filter === 'updates' && unread ? <div className="favorites-page__actions">
      <button type="button" className="btn btn--ghost btn--sm" disabled={working}
        onClick={() => void apply({ type: 'read-all' })}>全部标为已读</button>
    </div> : null}
    {editor ? <form className="favorites-page__actions" onSubmit={(event) => {
      event.preventDefault();
      const action: FavoriteAction = editor.groupId
        ? { type: 'group-rename', groupId: editor.groupId, name: editor.name }
        : { type: 'group-create', name: editor.name };
      void apply(action, (next) => {
        if (!editor.groupId) {
          const created = next.groups.find(({ id }) => !state.groups.some((group) => group.id === id));
          if (created) onFilter(created.id);
        }
        setEditor(null);
      });
    }}>
      <input autoFocus className="input" type="text" aria-label="分组名称" placeholder="分组名称" maxLength={40}
        value={editor.name} onChange={(event) => setEditor({ ...editor, name: event.target.value })} required />
      <button type="submit" className="btn btn--primary" disabled={working || !editor.name.trim()}>保存</button>
      <button type="button" className="btn btn--ghost" disabled={working} onClick={() => setEditor(null)}>取消</button>
    </form> : null}
    {error ? <p className="error" role="alert">{error}</p> : null}
    {entries.length === 0 ? <p className="favorites-page__empty">
      {!state.entries.length ? '点影片卡片上的收藏图标，即可加入收藏。'
        : filter === 'updates' ? '没有未读的剧集更新。' : '这个分组还没有收藏。'}
    </p> : <ul className="catalog-grid favorites-page__grid" data-portrait="true" role="list">
      {entries.map((entry) => (
        <li key={entry.workKey} className="catalog-card favorites-card">
          <button type="button" className="card favorites-card__open" data-return-key={'favorite:' + entry.workKey}
            disabled={pending === entry.workKey} title={entry.title} onClick={() => onOpen(entry.workKey)}>
            <div className="catalog-card__image">
              <Poster item={{ ...entry.artwork, title: entry.title }} />
              {entry.unread ? <small className="favorites-card__unread">新 {entry.unread} 集</small> : null}
              <span className="catalog-card__action" aria-hidden="true"><Icon name="forward" /></span>
            </div>
            <div className="card__body">
              <span className="card__title">{entry.title}</span>
            </div>
          </button>
          {entry.unread ? <button type="button" className="catalog-card__edit favorites-card__read"
            disabled={working} aria-label={'将《' + entry.title + '》标为已读'}
            onClick={() => void apply({ type: 'read', workKey: entry.workKey })}>标为已读</button> : null}
          <div className="favorites-card__actions">
            <select className="select" value={entry.groupId ?? ''} disabled={working}
              aria-label={'《' + entry.title + '》的分组'}
              onChange={(event) => void apply({ type: 'move', workKey: entry.workKey, groupId: event.target.value || null })}>
              <option value="">仅收藏</option>
              {state.groups.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select>
            <button type="button" className="btn btn--icon" disabled={working} title="取消收藏"
              aria-label={'取消收藏《' + entry.title + '》'}
              onClick={() => void apply({ type: 'remove', workKey: entry.workKey })}>
              <Icon name="close" />
            </button>
          </div>
        </li>
      ))}
    </ul>}
    </div>
    </div>
  </section>;
}

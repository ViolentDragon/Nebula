import { useState, type DragEvent } from 'react';
import { DEFAULT_LIBRARY_MENU, type LibraryMenuKey } from '../shared/library-menu';
import { Icon, type IconName } from './ui';

export function MenuOrderSettings({ order, items, onSave }: {
  order: readonly LibraryMenuKey[] | null;
  items: Record<LibraryMenuKey, { label: string; icon: IconName }>;
  onSave: (order: LibraryMenuKey[]) => Promise<void>;
}) {
  const [dragged, setDragged] = useState<LibraryMenuKey | null>(null);
  const [dropMarker, setDropMarker] = useState<{ key: LibraryMenuKey; after: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null);
  const itemsInOrder = order ?? DEFAULT_LIBRARY_MENU;
  const locked = saving || !order;

  const resetDrag = () => {
    setDragged(null);
    setDropMarker(null);
  };

  const save = async (next: LibraryMenuKey[]) => {
    if (locked || itemsInOrder.every((item, index) => item === next[index])) return;
    setSaving(true);
    setMessage(null);
    try {
      await onSave(next);
      setMessage({ text: '菜单顺序已保存' });
    } catch (err) {
      setMessage({ text: err instanceof Error ? err.message : String(err), error: true });
    } finally {
      setSaving(false);
    }
  };

  const move = (from: number, to: number) => {
    if (locked || from === to || from < 0 || to < 0 || to >= itemsInOrder.length) return;
    const next = [...itemsInOrder];
    next.splice(to, 0, ...next.splice(from, 1));
    void save(next);
  };

  const isAfter = (event: DragEvent<HTMLLIElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return event.clientY > rect.top + rect.height / 2;
  };

  return <section className="surface settings-section menu-settings" aria-labelledby="menu-settings-title">
    <header className="section-heading">
      <h2 id="menu-settings-title">菜单</h2>
      <button className="btn btn--ghost btn--sm" onClick={() => void save([...DEFAULT_LIBRARY_MENU])}
        disabled={locked || itemsInOrder.every((key, index) => key === DEFAULT_LIBRARY_MENU[index])}>
        恢复默认
      </button>
    </header>
    <p className="panel__lede">拖动左侧手柄，或用上下箭头调整栏目。排序后自动保存。</p>
    <ol className="menu-order" aria-label="侧栏栏目顺序">
      {itemsInOrder.map((key, index) => {
        const { label, icon } = items[key];
        return <li className="menu-order__item" key={key} data-dragging={dragged === key}
          data-drop={dropMarker?.key === key ? (dropMarker.after ? 'after' : 'before') : undefined}
          onDragOver={(event) => {
            if (locked || !dragged || dragged === key) { setDropMarker(null); return; }
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
            const after = isAfter(event);
            if (dropMarker?.key !== key || dropMarker.after !== after) setDropMarker({ key, after });
          }}
          onDragLeave={(event) => {
            if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
              setDropMarker((current) => current?.key === key ? null : current);
            }
          }}
          onDrop={(event) => {
            event.preventDefault();
            const from = dragged ? itemsInOrder.indexOf(dragged) : -1;
            if (from >= 0 && from !== index) move(from, index + Number(isAfter(event)) - Number(from < index));
            resetDrag();
          }}>
          <span className="menu-order__handle" draggable={!locked} aria-hidden="true"
            onDragStart={(event) => {
              if (locked) { event.preventDefault(); return; }
              event.dataTransfer.effectAllowed = 'move';
              event.dataTransfer.setData('text/plain', key);
              event.dataTransfer.setDragImage(event.currentTarget.parentElement!, 18, 18);
              setDragged(key);
            }} onDragEnd={resetDrag}><Icon name="grip" /></span>
          <Icon name={icon} />
          <span className="menu-order__label">{label}</span>
          <button className="btn btn--icon menu-order__move" aria-label={'上移 ' + label}
            aria-disabled={locked || index === 0} onClick={() => move(index, index - 1)}><Icon name="up" /></button>
          <button className="btn btn--icon menu-order__move" aria-label={'下移 ' + label}
            aria-disabled={locked || index === itemsInOrder.length - 1} onClick={() => move(index, index + 1)}><Icon name="down" /></button>
        </li>;
      })}
    </ol>
    <p className={message?.error ? 'error' : 'menu-settings__status'} role={message?.error ? 'alert' : 'status'}>
      {saving ? '正在保存…' : !order ? '正在读取菜单顺序…' : message?.text}
    </p>
  </section>;
}

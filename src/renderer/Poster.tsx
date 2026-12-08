import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { IPC } from '../shared/ipc-contract';
import { call } from './ui';

interface PosterItem {
  id?: string;
  artworkId?: string;
  title: string;
  poster?: string | null;
  posterItemId?: string | null;
}

export function Poster({ item, big }: { item: PosterItem | null; big?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [loaded, setLoaded] = useState<{ owner: string; posterId: string | null; url: string; poster: boolean } | null>(null);
  const [invalid, setInvalid] = useState<string | null>(null);
  const [invalidPosterItem, setInvalidPosterItem] = useState<string | null>(null);
  const id = item?.artworkId ?? item?.id ?? null;
  const poster = item?.poster !== invalid ? item?.poster : null;
  const posterId = item?.posterItemId !== invalidPosterItem ? item?.posterItemId ?? null : null;
  const title = item?.title ?? '';
  const hue = [...title].reduce((sum, char) => (sum * 11 + (char.codePointAt(0) ?? 0)) % 360, 42);
  useEffect(() => {
    if (!id || (poster && !posterId) || !ref.current) return;
    let live = true;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return;
      observer.disconnect();
      const load = (key: string) => call<string | null>(IPC.libraryArtwork, { id: key }).catch(() => null);
      void (async () => {
        const sidecar = posterId ? await load(posterId) : null;
        if (!live) return;
        const url = sidecar ?? (poster ? null : await load(id));
        if (live && url) setLoaded({ owner: id, posterId, url, poster: Boolean(sidecar) });
      })();
    }, { rootMargin: '120px' });
    observer.observe(ref.current);
    return () => {
      live = false;
      observer.disconnect();
    };
  }, [id, poster, posterId]);
  const remote = loaded?.owner === id && loaded.posterId === posterId && loaded.url !== invalid ? loaded : null;
  const src = (remote?.poster ? remote.url : poster) || remote?.url;
  const promotional = Boolean(poster || remote?.poster);
  return (
    <div ref={ref} className={`poster ${big ? 'poster--big' : ''} ${promotional ? 'poster--artwork' : ''}`} style={{ '--poster-hue': hue } as CSSProperties} aria-hidden="true">
      {src ? <img src={src} alt="" loading="lazy" onError={() => {
        setInvalid(src);
        if (remote?.poster && posterId) setInvalidPosterItem(posterId);
      }} /> : (
        <span className="poster__initial">{title}</span>
      )}
    </div>
  );
}

import { useEffect, useState } from 'react';
import { IPC } from '../shared/ipc-contract';
import { SECTION_LABEL } from '../shared/types';
import { VOD_SEARCH_SOURCES, type VodSearchHit, type VodSearchResult } from '../shared/vod-search';
import { call, Icon } from './ui';
import { MediaSourceBadges } from './MediaSourceBadges';

export function OnlineSearchResults({ keyword, pending, onOpen }: {
  keyword: string;
  pending: string | null;
  onOpen: (hit: VodSearchHit) => void;
}) {
  const [result, setResult] = useState<VodSearchResult | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let current = true;
    const timer = setTimeout(() => {
      void call<VodSearchResult>(IPC.onlineVodSearch, { keyword }).then((data) => {
        if (current) setResult(data);
      }).catch(() => {
        if (current) setError(true);
      });
    }, 380);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [keyword, attempt]);

  const retry = () => {
    setResult(null);
    setError(false);
    setAttempt((value) => value + 1);
  };

  // Titles, release years and media types keep seasons and separate editions distinct.
  const groups = new Map<string, VodSearchHit[]>();
  for (const hit of result?.hits ?? []) {
    const key = JSON.stringify([hit.title.normalize('NFKC').trim(), hit.year ?? null, hit.section]);
    const matches = groups.get(key) ?? [];
    matches.push(hit);
    groups.set(key, matches);
  }

  return <section className="catalog-vod" aria-label="在线搜索结果" aria-busy={!result && !error}>
    <div className="catalog-heading">
      <h2>在线搜索结果</h2>{result ? <span>{groups.size} 部作品 · {result.hits.length} 条线路</span> : null}
      {result?.unavailable || error ? <button className="btn btn--ghost btn--sm" onClick={retry}>重试在线搜索</button> : null}
    </div>
    <details className="catalog-vod__sources">
      <summary>{VOD_SEARCH_SOURCES.length} 个内置点播源</summary>
      <small>{VOD_SEARCH_SOURCES.map(({ name }) => name).join(' · ')}</small>
    </details>
    {!result && !error ? <small role="status">正在搜索在线片源…</small> : null}
    {error ? <small role="status">在线搜索暂时无法使用。</small> : null}
    {result && !result.hits.length ? <small role="status">可连接的在线片源没有匹配结果。</small> : null}
    {result?.unavailable ? <small role="status">{result.unavailable} 个片源暂时无法连接。</small> : null}
    {groups.size ? <ul className="catalog-vod__results">
      {[...groups].map(([groupKey, hits]) => {
        const first = hits[0]!;
        return <li key={groupKey} className="catalog-vod__work">
          <header className="catalog-vod__work-heading">
            <div className="catalog-vod__title">
              <h3>{first.title}</h3><MediaSourceBadges origins={['online']} />
            </div>
            <small>{[SECTION_LABEL[first.section], first.year, hits.length + ' 条线路'].filter(Boolean).join(' · ')}</small>
          </header>
          <div className="catalog-vod__routes">
            {hits.map((hit) => {
              const key = hit.source + ':' + hit.id;
              return <button key={key} className="catalog-vod__hit" data-return-key={'vod:' + key}
                disabled={pending === key} onClick={() => onOpen(hit)}>
                <span><strong>{hit.sourceName}</strong><small>{pending === key ? '正在读取分集…' : hit.status || '可查看'}</small></span>
                <Icon name="forward" />
              </button>;
            })}
          </div>
        </li>;
      })}
    </ul> : null}
  </section>;
}

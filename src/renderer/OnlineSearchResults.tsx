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

  return <section className="catalog-vod" aria-label="在线搜索结果" aria-busy={!result && !error}>
    <div className="catalog-heading">
      <h2>在线搜索结果</h2>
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
    {result?.hits.length ? <ul className="catalog-vod__results">
      {result.hits.map((hit) => {
        const key = hit.source + ':' + hit.id;
        return <li key={key}>
          <button className="btn btn--ghost catalog-vod__hit" data-return-key={'vod:' + key}
            disabled={pending === key} onClick={() => onOpen(hit)}>
            <span className="catalog-vod__title">
              <MediaSourceBadges origins={['online']} />
              <strong>{hit.title}</strong>
            </span>
            <small>{pending === key ? '正在读取分集…'
              : [SECTION_LABEL[hit.section], hit.year, hit.status, hit.sourceName].filter(Boolean).join(' · ')}</small>
            <Icon name="forward" />
          </button>
        </li>;
      })}
    </ul> : null}
  </section>;
}

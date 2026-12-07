import { useEffect, useRef, useState } from 'react';
import { IPC } from '../shared/ipc-contract';
import type { VodPlaybackSources, VodQualityProgress } from '../shared/vod-search';
import { call } from './ui';

export function VodSourceSelector({ id, itemId, enabled, currentSourceId, quality }: {
  id: string;
  itemId: string;
  enabled: boolean;
  currentSourceId?: string;
  quality?: VodQualityProgress;
}) {
  const [routes, setRoutes] = useState<VodPlaybackSources | null>(null);
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [attempt, setAttempt] = useState(0);
  const lastAttempt = useRef(0);
  const readySource = quality?.phase === 'ready' ? quality.sourceId : undefined;
  const searching = quality?.phase === 'searching';
  const switching = quality?.phase === 'switching';

  useEffect(() => {
    let current = true;
    const refresh = attempt !== lastAttempt.current;
    lastAttempt.current = attempt;
    void call<VodPlaybackSources>(IPC.playVodSources, { itemId, refresh })
      .then((result) => { if (current) setRoutes(result); })
      .catch((error: unknown) => { if (current) setFeedback(error instanceof Error ? error.message : '无法读取备用片源'); });
    return () => { current = false; };
  }, [itemId, currentSourceId, readySource, attempt]);

  const switchSource = async (sourceId: string) => {
    setPending(true);
    setFeedback('');
    try {
      const result = await call<{ currentId: string }>(IPC.playVodSwitch, { itemId, sourceId });
      setRoutes((previous) => previous ? { ...previous, currentId: result.currentId } : null);
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : '切换片源失败');
    } finally {
      setPending(false);
    }
  };

  const retry = () => {
    setRoutes(null);
    setFeedback('');
    setAttempt((value) => value + 1);
  };

  const scrape = async () => {
    setPending(true);
    setFeedback('');
    try {
      await call(searching ? IPC.playVodCancelScrape : IPC.playVodScrape, { itemId });
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : '无法处理刮削请求');
    } finally {
      setPending(false);
    }
  };

  return <div id={id} className="deck-sources" aria-label="片源与刮削">
    {routes ? <label className="deck-field">
      <span>播放片源</span>
      <select className="select" aria-label="播放片源" value={routes.currentId}
        disabled={!enabled || pending || switching || routes.choices.length < 2}
        onChange={(event) => void switchSource(event.currentTarget.value)}>
        {routes.choices.map(({ id, name, resolution }) => <option key={id} value={id}>
          {resolution ? name + ' · ' + resolution : name}
        </option>)}
      </select>
    </label> : null}
    <small role="status">{pending ? '正在检查备用片源…' : feedback ||
      (quality?.phase === 'searching' ? '正在后台核验这一集的高清源…' :
        quality?.phase === 'switching' ? '正在从当前进度切换高清源…' :
        quality?.phase === 'ready' ? '已核验 ' + quality.name + ' · 原生 ' + quality.resolution + '，可按当前进度切换。' :
        quality?.phase === 'upgraded' ? '已切换到 ' + quality.name + ' · ' + quality.resolution :
        quality?.phase === 'unavailable' ? '暂未找到更清晰的同集片源，继续播放当前片源。' :
        quality?.phase === 'cancelled' ? '已取消刮削，继续播放当前片源。' :
        routes ? (routes.choices.length > 1 ? '切换后从当前进度继续播放。' : '暂未找到这一集的备用片源。') :
        '正在查找这一集的备用片源…')}</small>
    <div className="row">
      {quality?.phase === 'ready' ? <button type="button" className="btn btn--primary btn--sm" disabled={!enabled || pending}
        onClick={() => void switchSource(quality.sourceId)}>切换到原生 {quality.resolution}</button> : null}
      <button type="button" className="btn btn--ghost btn--sm" disabled={!enabled || pending || switching}
        onClick={() => void scrape()}>{searching ? '取消刮削' : '刮削高清源'}</button>
      {!searching && !switching && ((!routes && feedback) || routes?.choices.length === 1) ?
        <button type="button" className="btn btn--ghost btn--sm" disabled={!enabled || pending} onClick={retry}>刷新片源列表</button> : null}
    </div>
  </div>;
}

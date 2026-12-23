import { useEffect, useRef, useState } from 'react';
import { IPC } from '../shared/ipc-contract';
import type { VodPlaybackSources, VodQualityProgress } from '../shared/vod-search';
import type { MediaItem, PlayerState } from '../shared/types';
import { call, Icon } from './ui';
import { VodWorkOverview } from './VodWorkOverview';
import { repairSourceId, VIDEO_REPAIR_PHASE_LABELS, VIDEO_REPAIR_TARGETS, type VideoRepairOverview, type VideoRepairStatus, type VideoRepairTarget } from '../shared/video-repair';

const repairStatuses = {
  queued: '本集已排队',
  running: '本集正在处理',
  ready: '本集修复已完成',
  native: '本集已达到目标画质',
  failed: '本集修复失败',
};

function RepairProgress({ target, overview, itemId }: {
  target: VideoRepairTarget;
  overview: VideoRepairOverview;
  itemId: string;
}) {
  const { available, active, current, runningTarget, series } = overview;
  const title = target.toUpperCase() + ' 修复进度';
  const phase = active?.progress.phase;
  const percent = active?.progress.percent;
  const activeLabel = active?.itemId === itemId ? '本集' : active?.episode == null ? '其他分集'
    : '第 ' + (active.season ?? 1) + ' 季 · 第 ' + active.episode + ' 集';
  const waitingFor = current?.status === 'queued' && runningTarget && runningTarget !== target
    ? ' · 当前正在处理 ' + runningTarget.toUpperCase() : '';
  return <section className="vod-settings__repair" aria-label={title}>
    <strong>{title}</strong>
    <small>{current ? repairStatuses[current.status] : '本集待处理'}{waitingFor}
      {current?.error ? ' · ' + current.error : ''}</small>
    {available && phase ? <div className="vod-settings__metric">
      <small>{activeLabel} · {VIDEO_REPAIR_PHASE_LABELS[phase]}{percent != null ? ' · ' + percent + '%' : ''}</small>
      <progress max={100} value={percent ?? undefined} aria-label={title + ' · ' + activeLabel + ' · ' + VIDEO_REPAIR_PHASE_LABELS[phase]} />
    </div> : null}
    {series && (target === '4k' || series.waiting < series.total) ? <div className="vod-settings__metric">
      <small>整剧已完成 {series.completed}/{series.total} 集
        {series.queued ? ' · 排队 ' + series.queued + ' 集' : ''}
        {series.waiting ? ' · 待排队 ' + series.waiting + ' 集' : ''}
        {series.failed ? ' · 失败 ' + series.failed + ' 集' : ''}
      </small>
      <progress max={series.total} value={series.completed} aria-label={'整剧 ' + title} />
    </div> : null}
  </section>;
}

function VodSourceSelector({ itemId, playing, switching, controlsLocked, canRetryCurrent, currentSourceId, quality, repairs }: {
  itemId: string;
  playing: boolean;
  switching: boolean;
  controlsLocked: boolean;
  canRetryCurrent: boolean;
  currentSourceId?: string;
  quality?: VodQualityProgress;
  repairs?: VideoRepairStatus[];
}) {
  const [routes, setRoutes] = useState<VodPlaybackSources | null>(null);
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [attempt, setAttempt] = useState(0);
  const lastAttempt = useRef(0);
  const readyRepairs = repairs?.filter((job) => job.status === 'ready').map((job) => job.target).join(',');
  const readySource = quality?.phase === 'ready' ? quality.sourceId : undefined;
  const searching = quality?.phase === 'searching';

  useEffect(() => {
    let current = true;
    const refresh = attempt !== lastAttempt.current;
    lastAttempt.current = attempt;
    void call<VodPlaybackSources>(IPC.playVodSources, { itemId, refresh })
      .then((result) => { if (current) setRoutes(result); })
      .catch((error: unknown) => { if (current) setFeedback(error instanceof Error ? error.message : '无法读取备用片源'); });
    return () => { current = false; };
  }, [itemId, currentSourceId, readySource, readyRepairs, attempt]);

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

  const repair = async (target: VideoRepairTarget) => {
    const job = repairs?.find((entry) => entry.target === target);
    if (job?.status === 'ready') return switchSource(repairSourceId(target));
    setPending(true);
    setFeedback('');
    try {
      await call(IPC.videoRepairQueue, { itemId, target });
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : '无法开始 AI 修复');
    } finally { setPending(false); }
  };

  const currentId = currentSourceId ?? routes?.currentId;
  return <div className="vod-settings__sources">
    {routes ? <div className="vod-settings__choices" role="group" aria-label="本集播放片源">
      {routes.choices.map(({ id: sourceId, name, resolution, restored }) => {
        const current = sourceId === currentId;
        return <button key={sourceId} type="button" className="btn btn--ghost btn--sm"
          aria-pressed={current} disabled={pending || controlsLocked || (current && !canRetryCurrent)}
          onClick={() => void switchSource(sourceId)}>
          {name}{resolution ? (restored ? ' · ' : ' · 原生 ') + resolution : ''}{current ? (canRetryCurrent ? ' · 重试' : ' · 当前') : ''}
        </button>;
      })}
    </div> : null}
    <small role="status">{pending ? '正在检查备用片源…' : feedback ||
      (quality?.phase === 'searching' ? '正在后台核验这一集的高清源…' :
        quality?.phase === 'ready' ? '已核验 ' + quality.name + ' · 原生 ' + quality.resolution + '，已保存到影库，可按当前进度切换。' :
        quality?.phase === 'unavailable' ? '本次未核验到更高分辨率的同集片源。' :
        routes ? (routes.choices.length > 1 ? '切换后从当前进度继续播放。' : '暂未找到这一集的备用片源。') :
        '正在查找这一集的备用片源…')}</small>
    <div className="row">
      {quality?.phase === 'ready' ? <button type="button" className="btn btn--primary btn--sm" disabled={pending || controlsLocked}
        onClick={() => void switchSource(quality.sourceId)}>切换到原生 {quality.resolution}</button> : null}
      <button type="button" className="btn btn--ghost btn--sm" disabled={!playing || pending || switching}
        onClick={() => void scrape()}>{searching ? '取消刮削' : '刮削高清源'}</button>
      <button type="button" className="btn btn--ghost btn--sm" disabled={pending || switching || (!routes && !feedback)}
        onClick={retry}>刷新片源列表</button>
      {VIDEO_REPAIR_TARGETS.map((target) => {
        const job = repairs?.find((entry) => entry.target === target);
        const label = target.toUpperCase();
        const text = job?.status === 'ready' ? '播放 AI 修复 ' + label
          : job?.status === 'native' ? '已有原生 ' + label
          : job?.status === 'queued' ? label + ' 修复已排队'
          : job?.status === 'running' ? '正在生成 ' + label + ' 文件'
          : job?.status === 'failed' ? '重试 ' + label + ' 修复' : '生成 ' + label + ' 修复文件';
        return <button key={target} type="button" className="btn btn--ghost btn--sm"
          title={job?.error ?? undefined} disabled={pending || controlsLocked || job?.status === 'queued' || job?.status === 'running' || job?.status === 'native'}
          onClick={() => void repair(target)}>{text}</button>;
      })}
    </div>
  </div>;
}

type VodSourceSettingsProps = {
  item: MediaItem | null;
  episode: string | null;
  player: PlayerState | null;
  onContinue?: () => void;
};

export function VodSourceSettings({ item, episode, player, onContinue }: VodSourceSettingsProps) {
  const [view, setView] = useState<'tasks' | 'current'>('tasks');
  return <section className="surface settings-section" aria-labelledby="vod-source-heading">
    <header className="section-heading">
      <h2 id="vod-source-heading">片源与刮削</h2>
      {onContinue ? <button type="button" className="btn btn--ghost btn--sm" onClick={onContinue}>
        <Icon name="play" /> 返回播放
      </button> : null}
    </header>
    <div className="row vod-settings__views segmented-control" role="group" aria-label="片源与刮削视图">
      <button type="button" className="filter-chip" aria-pressed={view === 'tasks'} onClick={() => setView('tasks')}>任务总览</button>
      <button type="button" className="filter-chip" aria-pressed={view === 'current'} onClick={() => setView('current')}>当前影片</button>
    </div>
    {view === 'tasks' ? <VodWorkOverview /> : item ? <CurrentVodSource key={item.id} item={item} episode={episode} player={player} />
      : <p className="muted">播放在线影片后，可在这里切换片源和刮削高清源。</p>}
  </section>;
}

function CurrentVodSource({ item, episode, player }: Omit<VodSourceSettingsProps, 'item' | 'onContinue'> & { item: MediaItem }) {
  const itemId = item.id;
  const [progress, setProgress] = useState<Record<VideoRepairTarget, VideoRepairOverview | null> | null>(null);
  const [progressError, setProgressError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const [twoK, fourK] = await Promise.all([
          call<VideoRepairOverview | null>(IPC.videoRepairProgress, { itemId, target: '2k' }),
          call<VideoRepairOverview | null>(IPC.videoRepairProgress, { itemId, target: '4k' }),
        ]);
        if (cancelled) return;
        setProgress({ '2k': twoK, '4k': fourK });
        setProgressError(false);
      } catch {
        if (cancelled) return;
        setProgressError(true);
      }
      timer = window.setTimeout(poll, 1000);
    };
    void poll();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [itemId]);

  const switchState = player?.vodSwitch;
  const canSwitch = player?.vodSourceId && player.status !== 'idle' && player.status !== 'ended';

  return <div className="vod-settings">
      <div className="vod-settings__item">
        <strong>{item.seriesTitle ?? item.title}</strong>
        {episode ? <small>{episode}</small> : null}
      </div>
      {canSwitch ? <VodSourceSelector itemId={item.id}
        playing={player.status === 'playing' || player.status === 'paused'}
        switching={switchState?.phase === 'switching'}
        controlsLocked={switchState?.phase === 'switching' && (!switchState.automatic || Boolean(switchState.replacing))}
        canRetryCurrent={player.status === 'error' || player.pausedForCache || player.status === 'loading'}
        currentSourceId={player.vodSourceId} quality={player.vodQuality} repairs={player.videoRepairs} /> :
        <p className="muted">播放此影片时可以切换片源、刮削或生成修复文件。</p>}
      {progressError ? <p className="muted" role="status">暂时无法读取修复进度。</p> : null}
      {progress ? VIDEO_REPAIR_TARGETS.map((target) => {
        const overview = progress[target];
        return overview ? <RepairProgress key={target} target={target} overview={overview} itemId={item.id} /> : null;
      }) : null}
      {progress?.['2k']?.available === false ? <small>需要 Video2X 和 FFmpeg 才能开始修复。</small> : null}
  </div>;
}

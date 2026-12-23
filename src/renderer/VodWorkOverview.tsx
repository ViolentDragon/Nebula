import { useEffect, useState } from 'react';
import { IPC } from '../shared/ipc-contract';
import { VIDEO_REPAIR_PHASE_LABELS, type VodWorkTask, type VodWorkActivity, type VodWorkOverviewState } from '../shared/video-repair';
import { call } from './ui';

const pageSize = 20;
const filters = [
  ['all', '全部'],
  ['active', '进行中'],
  ['completed', '已完成记录'],
] as const;
type Filter = typeof filters[number][0];

function isActive({ tasks }: VodWorkActivity): boolean {
  return tasks.some(({ running, queued }) => running > 0 || queued > 0);
}

function hasCompleted({ tasks }: VodWorkActivity): boolean {
  return tasks.some(({ completed }) => completed > 0);
}

function lastUpdate({ tasks }: VodWorkActivity): number {
  return Math.max(...tasks.map(({ updatedAt }) => updatedAt));
}

function activeEpisodeLabel(active: NonNullable<VodWorkTask['activeRepairs']>[number]): string {
  const position = active.episode === null ? ''
    : active.season === 0 ? `特别篇 · 第 ${active.episode} 集 · `
    : `第 ${active.season ?? 1} 季 · 第 ${active.episode} 集 · `;
  const { phase, percent } = active.progress;
  return position + (VIDEO_REPAIR_PHASE_LABELS[phase] ?? '处理中') + (percent === null ? '' : ' · ' + percent.toLocaleString('zh-CN', { maximumFractionDigits: 1 }) + '%');
}

function WorkTask({ task }: { task: VodWorkTask }) {
  const isScrape = task.kind === 'scrape';
  const label = isScrape ? '高清片源核验' : task.kind.toUpperCase() + ' 修复';
  const complete = task.total > 0 && task.completed === task.total;
  return <div className="vod-task__line" data-complete={complete}>
    <strong>{label}</strong>
    <div className="vod-task__count">
      <b>{task.completed.toLocaleString('zh-CN')}</b><span>/{task.total.toLocaleString('zh-CN')} 集</span>
    </div>
    <progress max={task.total} value={task.completed} aria-label={label + '的分集完成进度'} />
    <div className="vod-task__status">
      {complete ? <small className="vod-task__done">{isScrape ? '核验完成' : '修复完成'}</small> : null}
      {task.running > 0 ? <small className="vod-task__running">处理中 {task.running} 集</small> : null}
      {task.queued > 0 ? <small>排队 {task.queued} 集</small> : null}
      {task.failed > 0 ? <small className="vod-task__failed">失败 {task.failed} 集</small> : null}
      {!complete && !task.running && !task.queued && !task.failed ? <small>等待处理</small> : null}
    </div>
  </div>;
}

function ActiveEpisodes({ tasks }: { tasks: VodWorkTask[] }) {
  const activeEpisodes = tasks.flatMap((task) => (task.activeRepairs ?? []).map((episode) => ({ kind: task.kind, episode })));
  if (!activeEpisodes.length) return null;
  return <ul className="vod-task__episodes" aria-label="正在处理的分集">
    {activeEpisodes.map(({ kind, episode }) => <li key={kind + ':' + episode.itemId}>
      <small><strong>{kind.toUpperCase()}</strong> · {activeEpisodeLabel(episode)}</small>
      <progress max={100} value={episode.progress.percent ?? undefined} aria-label={activeEpisodeLabel(episode)} />
    </li>)}
  </ul>;
}

export function VodWorkOverview() {
  const [overview, setOverview] = useState<VodWorkOverviewState | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [filter, setFilter] = useState<Filter>('all');
  const [limit, setLimit] = useState(pageSize);

  useEffect(() => {
    let alive = true;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const data = await call<VodWorkOverviewState>(IPC.vodWorkActivity);
        if (!alive) return;
        const works = data.works.sort((a, b) => Number(isActive(b)) - Number(isActive(a))
          || (isActive(a) && isActive(b) ? a.title.localeCompare(b.title, 'zh-CN') : lastUpdate(b) - lastUpdate(a))
          || a.title.localeCompare(b.title, 'zh-CN'));
        setOverview({ ...data, works });
        setError(false);
      } catch {
        if (!alive) return;
        setError(true);
      }
      timer = window.setTimeout(poll, 2000);
    };
    void poll();
    return () => { alive = false; window.clearTimeout(timer); };
  }, [attempt]);

  const all = overview?.works ?? [];
  const active = all.filter(isActive);
  const completed = all.filter(hasCompleted);
  const groups = { all, active, completed };
  const visible = groups[filter];
  return <div className="vod-task-overview">
    <div className="task-dashboard" aria-label="任务统计">
      <div><span>正在处理</span><strong>{overview ? active.length : '—'}<small> 部</small></strong></div>
      <div><span>已完成记录</span><strong>{overview ? completed.length : '—'}<small> 部</small></strong></div>
      <div><span>并行任务</span><strong>{overview ? overview.running : '—'}<small> / {overview?.limit ?? '—'}</small></strong>
        {overview ? <progress max={overview.limit} value={overview.running} aria-label="并行任务占用情况" /> : null}</div>
    </div>
    <div className="row vod-task-overview__toolbar">
      <div className="row" role="group" aria-label="筛选任务状态">
        {filters.map(([key, label]) => <button key={key} type="button" className="filter-chip" aria-pressed={key === filter}
          onClick={() => { setFilter(key); setLimit(pageSize); }}>
          {label}{overview ? <span className="vod-task-overview__filter-count">{groups[key].length}</span> : null}
        </button>)}
      </div>
    </div>
    {error ? <div className="row" role="status">
      <small>暂时无法刷新任务进度。</small>
      <button type="button" className="btn btn--ghost btn--sm" onClick={() => setAttempt((value) => value + 1)}>重试</button>
    </div> : null}
    {!overview && !error ? <p className="muted" role="status">正在读取任务进度…</p> : null}
    {overview && visible.length === 0 ? <p className="muted" role="status">{
      filter === 'active' ? '暂无正在处理或排队的剧集。' :
        filter === 'completed' ? '暂无完成记录。' : '暂无片源核验或修复任务。'
    }</p> : null}
    {visible.length ? <ul className="vod-task-list" aria-label="全影库任务">
      {visible.slice(0, limit).map((work) => <li className="vod-task" key={work.workKey}>
        <div className="vod-task__summary">
          <header className="vod-task__header">
            <h3>{work.title}</h3>
            <small>{Math.max(...work.tasks.map(({ total }) => total)).toLocaleString('zh-CN')} 集</small>
            {isActive(work) ? <span className="vod-task__state" data-active="true">进行中</span> : <span className="vod-task__state">任务记录</span>}
          </header>
          <div className="vod-task__metrics">
            {work.tasks.map((task) => <WorkTask key={task.kind} task={task} />)}
          </div>
        </div>
        <ActiveEpisodes tasks={work.tasks} />
      </li>)}
    </ul> : null}
    {visible.length > limit ? <button type="button" className="btn btn--ghost btn--sm vod-task-overview__more"
      onClick={() => setLimit((count) => count + pageSize)}>显示更多 · 已显示 {limit}/{visible.length} 部</button> : null}
  </div>;
}

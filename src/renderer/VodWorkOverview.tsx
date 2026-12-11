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
  return position + VIDEO_REPAIR_PHASE_LABELS[phase] + (percent === null ? '' : ' · ' + percent + '%');
}

function WorkTask({ task }: { task: VodWorkTask }) {
  const isScrape = task.kind === 'scrape';
  const label = isScrape ? '高清片源核验' : task.kind.toUpperCase() + ' 修复';
  return <div className="vod-task__line">
    <div className="vod-task__status">
      <strong>{label}</strong>
      <small>{isScrape ? '已核验' : '已完成'} {task.completed}/{task.total} 集
        {task.running > 0 ? ' · 处理中 ' + task.running + ' 集' : ''}
        {task.queued > 0 ? ' · 排队 ' + task.queued + ' 集' : ''}
        {task.failed > 0 ? ' · 失败 ' + task.failed + ' 集' : ''}
      </small>
    </div>
    <progress max={task.total} value={task.completed} aria-label={label + '的分集完成进度'} />
    {task.activeRepairs?.map((active) => <small key={active.itemId}>{activeEpisodeLabel(active)}</small>)}
  </div>;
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
          || lastUpdate(b) - lastUpdate(a) || a.title.localeCompare(b.title, 'zh-CN'));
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
    <div className="row vod-task-overview__toolbar">
      <div className="row" role="group" aria-label="筛选任务状态">
        {filters.map(([key, label]) => <button key={key} type="button" className="filter-chip" aria-pressed={key === filter}
          onClick={() => { setFilter(key); setLimit(pageSize); }}>
          {label}{overview ? ' ' + groups[key].length : ''}
        </button>)}
      </div>
      {overview ? <small>并行任务 {overview.running}/{overview.limit}</small> : null}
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
        <h3>{work.title}</h3>
        {work.tasks.map((task) => <WorkTask key={task.kind} task={task} />)}
      </li>)}
    </ul> : null}
    {visible.length > limit ? <button type="button" className="btn btn--ghost btn--sm vod-task-overview__more"
      onClick={() => setLimit((count) => count + pageSize)}>显示更多 · 已显示 {limit}/{visible.length} 部</button> : null}
  </div>;
}

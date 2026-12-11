export const MAX_CONCURRENT_VOD_TASKS = 10;
export const VIDEO_REPAIR_TARGETS = ['2k', '4k'] as const;
export type VideoRepairTarget = typeof VIDEO_REPAIR_TARGETS[number];
export type AutomaticVideoRepair = 'off' | VideoRepairTarget | 'both';
export const DEFAULT_AUTOMATIC_VIDEO_REPAIR: AutomaticVideoRepair = '4k';

export interface VideoRepairStatus {
  target: VideoRepairTarget;
  status: 'queued' | 'running' | 'ready' | 'native' | 'failed';
  error: string | null;
}

export interface VideoRepairProgress {
  phase: 'preparing' | 'downloading' | 'enhancing' | 'encoding' | 'verifying';
  percent: number | null;
}

export interface VideoRepairEpisodeStatus {
  itemId: string;
  season: number | null;
  episode: number | null;
  status: VideoRepairStatus['status'] | 'waiting';
}

export interface VideoRepairOverview {
  available: boolean;
  runningTarget: VideoRepairTarget | null;
  current: VideoRepairStatus | null;
  active: (VideoRepairEpisodeStatus & { progress: VideoRepairProgress }) | null;
  series: { total: number; completed: number; queued: number; waiting: number; failed: number } | null;
}


export const VIDEO_REPAIR_PHASE_LABELS: Record<VideoRepairProgress['phase'], string> = {
  preparing: '正在检查片源',
  downloading: '正在读取完整视频',
  enhancing: '正在进行 AI 修复',
  encoding: '正在生成修复文件',
  verifying: '正在核验输出文件',
};

export interface VodWorkTask {
  kind: 'scrape' | VideoRepairTarget;
  total: number;
  running: number;
  queued: number;
  completed: number;
  failed: number;
  updatedAt: number;
  activeRepairs?: Array<Pick<VideoRepairEpisodeStatus, 'itemId' | 'season' | 'episode'> & { progress: VideoRepairProgress }>;
}

export interface VodWorkActivity {
  workKey: string;
  title: string;
  tasks: VodWorkTask[];
}

export interface VodWorkOverviewState {
  works: VodWorkActivity[];
  running: number;
  limit: number;
}

export function repairSourceId(target: VideoRepairTarget): string {
  return 'repair:' + target;
}

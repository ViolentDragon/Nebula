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

export function repairSourceId(target: VideoRepairTarget): string {
  return 'repair:' + target;
}

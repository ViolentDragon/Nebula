import builtInSources from './vod-sources.json';
import type { MediaItem, OnlineVideoSection, SeriesSummary } from './types';

export const VOD_SEARCH_SOURCES: readonly {
  id: string;
  name: string;
  url: string;
  anime?: boolean;
  streamHosts?: readonly string[];
}[] = builtInSources;

export interface VodReference {
  source: string;
  id: string;
}

export interface VodSearchHit extends VodReference {
  sourceName: string;
  title: string;
  section: OnlineVideoSection;
  year: string;
  status: string;
}

export interface VodSearchResult {
  hits: VodSearchHit[];
  unavailable: number;
}

export interface VodPlaybackSource {
  id: string;
  name: string;
  resolution?: string;
  restored?: boolean;
}

export type VodQualityProgress =
  | { phase: 'searching' | 'unavailable' | 'cancelled' }
  | { phase: 'ready'; sourceId: string; name: string; resolution: string }
  | { phase: 'upgraded'; name: string; resolution: string };

export type VodSwitchProgress =
  | { phase: 'switching'; automatic: boolean; name?: string; replacing?: boolean }
  | { phase: 'switched'; automatic: boolean; name: string }
  | { phase: 'exhausted' };

export interface VodPlaybackSources {
  currentId: string;
  choices: VodPlaybackSource[];
}

export type VodSelection =
  | { kind: 'item'; item: MediaItem }
  | { kind: 'series'; summary: SeriesSummary; items: MediaItem[]; initialSeason?: number };

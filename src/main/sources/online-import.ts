import type { Repository } from '../db';
import { sourceId as newSourceId } from '../db/ids';
import { GITHUB_VOD_PRESETS, type OnlineImportRequest, type OnlineImportResult } from '../../shared/online-sources';
import type { OnlineSourceConfig, StorageSource } from '../../shared/types';
import { normalizeOnlineSourceUrl } from './online-video';

type Candidate = { name: string; config: OnlineSourceConfig };

function customCandidates(input: Extract<OnlineImportRequest, { mode: 'links' }>): Candidate[] {
  if (!Array.isArray(input.links) || !input.links.length) throw new Error('请至少填写一个播放列表地址');
  if (input.section !== undefined && !['anime', 'tv', 'movie'].includes(input.section)) {
    throw new Error('请重新选择影库分区');
  }
  const name = input.name?.trim() || '在线片源';
  return input.links.map((link, index) => {
    if (typeof link !== 'string') throw new Error('播放列表地址格式无效');
    let url: string;
    try { url = normalizeOnlineSourceUrl(link); }
    catch (error) { throw new Error('第 ' + (index + 1) + ' 个地址有误 · ' + (error instanceof Error ? error.message : String(error))); }
    const label = new URL(url).pathname.split('/').at(-1)?.replace(/\.m3u8?$/i, '') || new URL(url).hostname;
    return {
      name: input.links.length === 1 ? name : name + ' · ' + label,
      config: { kind: 'online', url, section: input.section },
    };
  });
}

export function importOnlineSources(repo: Repository, input: OnlineImportRequest): OnlineImportResult {
  const candidates = input.mode === 'github' ? GITHUB_VOD_PRESETS : customCandidates(input);
  const key = (config: OnlineSourceConfig) => normalizeOnlineSourceUrl(config.url) + '\\u0000' + (config.query ?? '');
  const existing = new Map(repo.listSources().filter(({ config }) => config.kind === 'online').map((source) => {
    const config = source.config as OnlineSourceConfig;
    return [key(config), source];
  }));
  const sources: StorageSource[] = [];
  const scanIds = new Set<string>();
  let skipped = 0;
  for (const candidate of candidates) {
    const { name } = candidate;
    const url = normalizeOnlineSourceUrl(candidate.config.url);
    const identity = key(candidate.config);
    const found = existing.get(identity);
    if (found) {
      skipped++;
      if (found.enabled && !found.lastScanAt) scanIds.add(found.id);
      continue;
    }
    const source: StorageSource = {
      id: newSourceId(),
      kind: 'online',
      name,
      config: { ...candidate.config, url, scanScope: { mode: 'all' } },
      enabled: true,
      lastScanAt: null,
      lastScanCount: 0,
      lastError: null,
      createdAt: Date.now(),
    };
    sources.push(source);
    existing.set(identity, source);
    scanIds.add(source.id);
  }
  if (sources.length) repo.insertSources(sources);
  return { added: sources.length, skipped, scanIds: [...scanIds] };
}

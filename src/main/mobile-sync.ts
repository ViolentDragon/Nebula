import { createHash, randomBytes, timingSafeEqual, X509Certificate } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer, type Server } from 'node:https';
import { networkInterfaces } from 'node:os';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { generate } from 'selfsigned';
import type { MobileSyncStatus } from '../shared/mobile-sync';
import { GENRES, type Genre, type LibrarySection, type MediaItem, type SeriesSummary } from '../shared/types';
import type { Repository } from './db';
import { decryptSecret, encryptSecret } from './sources/secrets';
import type { ResolvedMedia, StorageProvider } from './sources/types';

const CONFIG_KEY = 'mobileSync';
const VIDEO_SECTIONS = ['movie', 'tv', 'anime'] as const;
const VIDEO_TYPES: Record<string, string> = {
  mp4: 'video/mp4', m4v: 'video/mp4', mkv: 'video/x-matroska', webm: 'video/webm',
  mov: 'video/quicktime', ts: 'video/mp2t', avi: 'video/x-msvideo',
};

interface Pairing {
  enabled: boolean;
  host: string;
  port: number;
  cert: string;
  key: string;
  token: string;
}

interface MobileSyncOptions {
  repo: Repository;
  providerFor: (id: string) => StorageProvider;
  artwork: (id: string) => Promise<string | null>;
  isVideo: (item: MediaItem) => boolean;
  onProgress: () => void;
}

class SyncError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255) ||
    parts.join('.') !== ip) return false;
  return parts[0] === 10 || (parts[0] === 192 && parts[1] === 168) ||
    (parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31);
}

function localAddresses(): string[] {
  return [...new Set(Object.values(networkInterfaces()).flatMap((interfaces) =>
    (interfaces ?? []).filter((ip) => ip.family === 'IPv4' && !ip.internal && isPrivateIpv4(ip.address))
      .map((ip) => ip.address)))];
}

function itemData(item: MediaItem) {
  return {
    id: item.id, title: item.seriesTitle ?? item.title, section: item.section, year: item.year,
    seriesKey: item.seriesKey, season: item.season, episode: item.episode, episodeEnd: item.episodeEnd,
    genres: item.genres ?? [], overview: item.overview, rating: item.rating,
    artworkId: item.posterItemId ?? item.id, poster: safePoster(item.poster),
  };
}

function seriesData(series: SeriesSummary) {
  return {
    seriesKey: series.key, title: series.title, section: series.section, year: series.year,
    genres: series.genres, overview: series.overview, rating: series.rating,
    episodeCount: series.episodeCount, seasonCount: series.seasonCount,
    artworkId: series.posterItemId ?? series.artworkId, poster: safePoster(series.poster),
  };
}

function safePoster(url: string | null): string | null {
  return url && /^https:\/\/image\.tmdb\.org\//.test(url) ? url : null;
}

function json(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 4096) throw new SyncError(413, '请求过大');
    chunks.push(chunk);
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch { /* invalid request */ }
  throw new SyncError(400, '请求格式无效');
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

class MobileSync {
  private server: Server | null = null;
  private pairing: Pairing | null = null;
  private transition = Promise.resolve();
  private error: string | null = null;
  private stopping = false;

  constructor(private readonly options: MobileSyncOptions) {}

  status(): MobileSyncStatus {
    const addresses = localAddresses();
    const pair = this.pairing;
    const active = Boolean(this.server?.listening && pair);
    const url = active && pair ? 'https://' + pair.host + ':' + pair.port : null;
    const code = url && pair ? 'nebula://pair/' + Buffer.from(JSON.stringify({
      v: 1, url, token: pair.token, sha256: createHash('sha256').update(new X509Certificate(pair.cert).raw).digest('hex'),
    }), 'utf8').toString('base64url') : null;
    return { enabled: active, addresses, url, code, error: this.error };
  }

  async resume(): Promise<void> {
    const stored = this.readPairing();
    if (!stored?.enabled) return;
    try { await this.start(stored.host); }
    catch { /* status retains the failure for Settings */ }
  }

  start(host: string): Promise<MobileSyncStatus> {
    return this.serialize(async () => {
      if (this.stopping) return this.status();
      if (host !== '127.0.0.1' && !localAddresses().includes(host)) throw new Error('请选择电脑当前的局域网地址');
      if (this.server && this.pairing?.host === host) return this.status();
      await this.close();
      this.error = null;
      try {
        const stored = this.readPairing();
        let pair = stored?.host === host ? stored : null;
        if (!pair || Date.parse(new X509Certificate(pair.cert).validTo) < Date.now() + 24 * 60 * 60 * 1000) {
          const certificate = await generate([{ name: 'commonName', value: host }], {
            algorithm: 'sha256',
            notBeforeDate: new Date(Date.now() - 60 * 60 * 1000),
            extensions: [
              { name: 'basicConstraints', cA: false },
              { name: 'extKeyUsage', serverAuth: true },
              { name: 'subjectAltName', altNames: [{ type: 7, ip: host }] },
            ],
          });
          pair = { enabled: false, host, port: 0, cert: certificate.cert, key: certificate.private, token: '' };
        }
        if (this.stopping) return this.status();
        pair.token ||= randomBytes(32).toString('base64url');
        const server = createServer({ key: pair.key, cert: pair.cert, minVersion: 'TLSv1.2' }, (req, res) => {
          void this.handle(req, res).catch((error: unknown) => {
            if (res.destroyed) return;
            if (res.headersSent) res.destroy();
            else if (error instanceof SyncError) json(res, error.status, { error: error.message });
            else json(res, 500, { error: '电脑暂时无法读取此媒体，请稍后重试' });
          });
        });
        server.headersTimeout = 12_000;
        server.requestTimeout = 20_000;
        server.maxConnections = 24;
        this.server = server;
        this.pairing = pair;
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(pair.port, host, () => {
            server.off('error', reject);
            resolve();
          });
        });
        if (this.stopping) return this.status();
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('获取同步地址失败');
        pair.port = address.port;
        pair.enabled = true;
        this.persist(pair);
        return this.status();
      } catch {
        await this.close();
        this.error = '启动同步失败。请确认电脑网络已连接，或换一个局域网地址后重试。';
        throw new Error(this.error);
      }
    });
  }

  stop(): Promise<MobileSyncStatus> {
    return this.serialize(async () => {
      const pair = this.pairing ?? this.readPairing();
      await this.close();
      this.error = null;
      if (pair) this.persist({ ...pair, enabled: false, token: '' });
      return this.status();
    });
  }

  dispose(): void {
    this.stopping = true;
    void this.close();
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.transition.then(operation);
    this.transition = result.then(() => undefined, () => undefined);
    return result;
  }

  private readPairing(): Pairing | null {
    const stored = this.options.repo.getSetting(CONFIG_KEY);
    if (typeof stored !== 'string') return null;
    try {
      return JSON.parse(decryptSecret(stored)) as Pairing;
    } catch { return null; }
  }

  private persist(pairing: Pairing): void {
    this.options.repo.setSetting(CONFIG_KEY, encryptSecret(JSON.stringify(pairing)));
  }

  private async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.pairing = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  private getItem(id: string | null): MediaItem {
    const item = id ? this.options.repo.getItem(id) : null;
    if (!item || item.missing) throw new SyncError(404, '影库中没有此媒体');
    return item;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const token = this.pairing?.token;
    const received = Buffer.from(req.headers.authorization ?? '');
    const expected = Buffer.from('Bearer ' + (token ?? ''));
    if (!token || received.length !== expected.length || !timingSafeEqual(received, expected)) {
      json(res, 401, { error: '配对失效，请在电脑上重新获取连接码' });
      return;
    }
    if (!req.url?.startsWith('/v1/')) throw new SyncError(404, '接口不存在');
    const url = new URL(req.url, 'https://sync.nebula.invalid');
    const q = url.searchParams;
    const repo = this.options.repo;
    if (req.method === 'POST' && url.pathname === '/v1/progress') {
      const progress = await readJson(req);
      const item = this.getItem(typeof progress['id'] === 'string' ? progress['id'] : null);
      const position = progress['position'];
      const duration = progress['duration'];
      if (!this.options.isVideo(item) || !finiteNumber(position) || !finiteNumber(duration) ||
        position < 0 || duration <= 0 || duration > 7 * 24 * 3600 || position > duration + 2) {
        throw new SyncError(400, '播放进度无效');
      }
      const previous = repo.getPlayback(item.id);
      if (previous && position < 1 && progress['finished'] !== true) {
        json(res, 200, { saved: false });
        return;
      }
      repo.savePlayback({
        itemId: item.id, seriesKey: item.seriesKey, position: Math.min(position, duration), duration,
        finished: progress['finished'] === true || position / duration > 0.95, updatedAt: Date.now(),
      });
      this.options.onProgress();
      json(res, 200, { saved: true });
      return;
    }

    if (req.method !== 'GET') throw new SyncError(405, '请求方式不受支持');
    switch (url.pathname) {
      case '/v1/info':
        json(res, 200, { name: '星云影库', version: 1, genres: GENRES });
        return;
      case '/v1/catalog': {
        const section = q.get('section');
        const genre = q.get('genre');
        const offset = Number(q.get('offset') ?? 0);
        const result = repo.browse({
          group: 'catalog',
          section: VIDEO_SECTIONS.includes(section as typeof VIDEO_SECTIONS[number]) ? section as LibrarySection : undefined,
          genre: GENRES.includes(genre as Genre) ? genre as Genre : undefined,
          search: q.get('search')?.slice(0, 120),
          limit: 40,
          offset: Number.isSafeInteger(offset) && offset > 0 ? offset : 0,
        });
        json(res, 200, { total: result.total, items: (result.entries ?? []).map((entry) =>
          entry.kind === 'series' ? seriesData(entry.series) : itemData(entry.item)) });
        return;
      }
      case '/v1/series': {
        const data = repo.getSeries(q.get('key') ?? '');
        if (!data) throw new SyncError(404, '影库中没有此剧集');
        json(res, 200, { summary: seriesData(data.summary), items: data.items.map(itemData) });
        return;
      }
      case '/v1/continue':
        json(res, 200, { items: repo.continueWatching(40).filter(({ item }) => this.options.isVideo(item))
          .map(({ item, record }) => ({ ...itemData(item), position: record.position, duration: record.duration })) });
        return;
      case '/v1/artwork': {
        const id = q.get('id');
        if (!id) throw new SyncError(404, '暂无封面');
        const image = await this.options.artwork(this.getItem(id).id);
        const match = /^data:(image\/(?:jpeg|png|webp|gif|bmp));base64,([A-Za-z0-9+/=]+)$/.exec(image ?? '');
        if (!match) throw new SyncError(404, '暂无封面');
        const bytes = Buffer.from(match[2]!, 'base64');
        res.writeHead(200, { 'Content-Type': match[1]!, 'Content-Length': bytes.length, 'Cache-Control': 'private, max-age=300' });
        res.end(bytes);
        return;
      }
      case '/v1/play': {
        const item = this.getItem(q.get('id'));
        if (!this.options.isVideo(item)) throw new SyncError(415, '此文件无法作为视频播放');
        const provider = this.options.providerFor(item.sourceId);
        const record = repo.getPlayback(item.id);
        const position = record && !record.finished && record.position > 5 ? record.position : 0;
        if (provider.kind === 'aliyun' || provider.kind === 'online') {
          const media = await provider.resolvePlayUrl(item.path);
          if (!/^https:\/\//i.test(media.url)) throw new SyncError(502, '存储源没有返回安全的播放地址');
          const headers = Object.fromEntries(Object.entries(media.headers)
            .filter(([key]) => ['referer', 'origin', 'user-agent'].includes(key.toLowerCase())));
          json(res, 200, { position, url: media.url, headers });
        } else {
          json(res, 200, { position, stream: '/v1/stream?id=' + encodeURIComponent(item.id) });
        }
        return;
      }
      case '/v1/stream': {
        const item = this.getItem(q.get('id'));
        if (!this.options.isVideo(item)) throw new SyncError(415, '此文件无法作为视频播放');
        const provider = this.options.providerFor(item.sourceId);
        const target = await provider.resolvePlayUrl(item.path);
        const type = VIDEO_TYPES[item.ext] ?? 'application/octet-stream';
        if (provider.kind === 'local') await streamLocal(target.url, type, req, res);
        else if (provider.kind === 'webdav') await streamRemote(target, type, req, res);
        else throw new SyncError(415, '此存储源请直接获取播放地址');
        return;
      }
      default:
        throw new SyncError(404, '接口不存在');
    }
  }
}

async function streamLocal(path: string, type: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const file = await stat(path);
  if (!file.isFile()) throw new SyncError(404, '媒体文件不存在');
  const { size } = file;
  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes' };
  const range = req.headers.range;
  if (!range) {
    res.writeHead(200, { ...headers, 'Content-Length': size });
    await pipeline(createReadStream(path), res);
    return;
  }
  const bounds = /^bytes=(\d*)-(\d*)$/.exec(range);
  const first = bounds?.[1];
  const last = bounds?.[2];
  const start = first ? Number(first) : Math.max(0, size - Number(last));
  const end = first && last ? Math.min(size - 1, Number(last)) : size - 1;
  if ((!first && !last) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || start > end) {
    res.writeHead(416, { 'Content-Range': 'bytes */' + size });
    res.end();
    return;
  }
  res.writeHead(206, { ...headers, 'Content-Length': end - start + 1, 'Content-Range': 'bytes ' + start + '-' + end + '/' + size });
  await pipeline(createReadStream(path, { start, end }), res);
}

async function streamRemote(media: ResolvedMedia, type: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const cancel = new AbortController();
  res.once('close', () => cancel.abort());
  const headers = new Headers(media.headers);
  headers.set('Accept-Encoding', 'identity');
  if (req.headers.range) headers.set('Range', req.headers.range);
  const response = await fetch(media.url, { headers, redirect: 'error', signal: cancel.signal });
  if (response.status === 416) {
    const range = response.headers.get('content-range');
    res.writeHead(416, range ? { 'Content-Range': range } : {});
    res.end();
    await response.body?.cancel();
    return;
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new SyncError(502, '存储源无法提供视频');
  }
  const outgoing: Record<string, string> = { 'Content-Type': type };
  for (const key of ['content-length', 'content-range', 'accept-ranges']) {
    const value = response.headers.get(key);
    if (value) outgoing[key] = value;
  }
  res.writeHead(response.status, outgoing);
  await pipeline(Readable.fromWeb(response.body), res);
}

export { MobileSync };

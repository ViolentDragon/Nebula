import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRepository } from '../src/main/db';
import { scanSource } from '../src/main/scan/scanner';
import { enhancementDimensions } from '../src/main/player/enhancement';
import { findNativeVodUpgrade, findVodPlaybackRoutes, normalizeOnlineSourceUrl, OnlineVideoProvider, searchVodTitles, vodCatalogUrl } from '../src/main/sources/online-video';
import { mp4MetadataOffset, readMp4Dimensions, resolutionLabel } from '../src/main/sources/stream-quality';
import type { OnlineSourceConfig, StorageSource } from '../src/shared/types';

const config: OnlineSourceConfig = { kind: 'online', url: 'https://catalog.example.com/demo.m3u', section: 'anime' };
const master = '#EXTM3U\n'
  + '#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=2560x1440\n1440/index.m3u8\n'
  + '#EXT-X-STREAM-INF:BANDWIDTH=7000000,RESOLUTION=3840x2160\n2160/index.m3u8\n'
  + '#EXT-X-STREAM-INF:BANDWIDTH=9000000,RESOLUTION=1920x1080\n1080/index.m3u8\n';

test('在线 M3U 导入后使用真实分辨率，最高质量优先并保留剧集聚合', async () => {
  const source: StorageSource = {
    id: 'online', kind: 'online', name: '测试目录', config, enabled: true,
    createdAt: Date.now(), lastScanAt: null, lastScanCount: 0, lastError: null,
  };
  const repo = createRepository(':memory:');
  let offline = false;
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === 'catalog.example.com') {
      if (offline) return new Response(null, { status: 503 });
      return new Response(`#EXTM3U
#EXTINF:1500 tvg-logo="https://cdn.example.com/cover,a.jpg" group-title="动漫",测试番剧 S01E01
https://cdn.example.com/master.m3u8
#EXTINF:1500,测试番剧 S01E02 4K
https://cdn.example.com/other.m3u8
#EXTINF:-1,本地文件
file:///C:/media/hidden.mp4
`);
    }
    return new Response(url.pathname.includes('other') ? '#EXTM3U\n#EXT-X-TARGETDURATION:4\n' : master);
  };
  const provider = new OnlineVideoProvider(config, source.name, fetcher);
  try {
    repo.insertSource(source);
    let result = await scanSource({ source, provider, repo, ignorePatterns: [] });
    assert.equal(result.found, 2);
    assert.equal(result.error, null);
    const show = repo.browse({ section: 'anime', group: 'catalog' }).series[0];
    assert.ok(show);
    const items = repo.getSeries(show.key)!.items;
    assert.equal(items[0]?.resolution, '4K');
    assert.equal(items[0]?.width, 3840);
    assert.equal(items[0]?.height, 2160);
    assert.equal(items[0]?.poster, 'https://cdn.example.com/cover,a.jpg');
    assert.equal(items[1]?.resolution, null);
    assert.equal((await provider.resolvePlayUrl(items[0]!.path)).url, 'https://cdn.example.com/2160/index.m3u8');

    offline = true;
    result = await scanSource({ source, provider, repo, ignorePatterns: [] });
    assert.match(result.error ?? '', /503/);
    assert.equal(repo.getSeries(show.key)!.items.length, 2);
  } finally {
    repo.close();
  }
});

test('HLS 独立音轨保留主清单，最高只有 2K 时选择实际提供的 2K', async () => {
  const text = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=2560x1440,AUDIO="stereo"\n1440.m3u8\n';
  const provider = new OnlineVideoProvider(config, '测试', async () => new Response(text));
  const path = 'https://cdn.example.com/master.m3u8';
  const dimensions = await provider.probeVideo(path, new AbortController().signal);
  assert.equal(resolutionLabel(dimensions!), '2K');
  assert.deepEqual(await provider.resolvePlayUrl(path), { url: path, headers: {}, hlsBitrate: 8000000 });
});

test('GitHub 文件链接可转为 Raw 地址，MP4 分辨率从视频轨道读取', () => {
  assert.equal(normalizeOnlineSourceUrl('https://github.com/a/b/blob/main/show.m3u'), 'https://raw.githubusercontent.com/a/b/main/show.m3u');
  assert.throws(() => normalizeOnlineSourceUrl('file:///C:/shows.m3u'), /HTTPS/);

  const box = (kind: string, payload: Buffer) => {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(payload.length + header.length);
    header.write(kind, 4);
    return Buffer.concat([header, payload]);
  };
  const tkhd = Buffer.alloc(84);
  tkhd.writeUInt32BE(2048 * 65536, 76);
  tkhd.writeUInt32BE(1080 * 65536, 80);
  const handler = Buffer.alloc(12);
  handler.write('vide', 8);
  const movie = box('moov', box('trak', Buffer.concat([box('tkhd', tkhd), box('mdia', box('hdlr', handler))])));
  const dimensions = { width: 2048, height: 1080 };
  assert.deepEqual(readMp4Dimensions(movie), dimensions);
  assert.deepEqual(readMp4Dimensions(Buffer.concat([Buffer.alloc(31, 0x50), movie]), true), dimensions);
  assert.equal(resolutionLabel(dimensions), '2K');

  const truncated = Buffer.from(movie);
  truncated.writeUInt32BE(movie.length + 256 * 1024);
  assert.deepEqual(readMp4Dimensions(truncated), dimensions);

  const mediaData = Buffer.alloc(16);
  mediaData.writeUInt32BE(600_000);
  mediaData.write('mdat', 4);
  assert.equal(mp4MetadataOffset(mediaData, 800_000), 600_000);
});

test('在线片名检索保留可播放的匹配结果并报告部分片源离线', async () => {
  const records = [
    { vod_id: 41, vod_name: '测试剧', type_name: '国产剧', vod_play_url: '第1集$https://media.example.com/1.m3u8' },
    { vod_id: 42, vod_name: '测试剧预告', vod_play_url: '预告$https://example.com/watch' },
    { vod_id: 43, vod_name: '其他作品', vod_play_url: '正片$https://media.example.com/film.mp4' },
  ];
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    assert.equal(url.searchParams.get('wd'), '测试剧');
    assert.equal(url.searchParams.get('ac'), 'videolist');
    if (url.hostname === '360zy.com') return Response.json({ list: records });
    if (url.hostname === 'jyzyapi.com') return new Response(null, { status: 503 });
    return Response.json({ list: [] });
  };
  const result = await searchVodTitles(' 测试剧 ', fetcher);
  assert.equal(result.unavailable, 1);
  assert.deepEqual(result.hits.map(({ id, title, section }) => ({ id, title, section })), [
    { id: '41', title: '测试剧', section: 'tv' },
  ]);
});

test('在线剧集目录按集入库，保留原集号并跳过附加短片', async () => {
  const vod = { source: '360', id: '41' };
  const source: StorageSource = {
    id: 'vod', kind: 'online', name: '测试剧',
    config: { kind: 'online', url: vodCatalogUrl(vod), vod },
    enabled: true, lastScanAt: null, lastScanCount: 0, lastError: null, createdAt: Date.now(),
  };
  const provider = new OnlineVideoProvider(source.config as OnlineSourceConfig, source.name, async (input) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, '360zy.com');
    assert.equal(url.searchParams.get('ids'), '41');
    return Response.json({ list: [{
      vod_id: 41, vod_name: '测试剧', type_name: '国产剧',
      vod_play_url: '第01集$https://media.example.com/1.m3u8#第108集完结$https://media.example.com/108.m3u8'
        + '#花絮$https://media.example.com/extra.mp4#第109集$http://127.0.0.1/unsafe.m3u8',
    }] });
  });
  const repo = createRepository(':memory:');
  try {
    repo.insertSource(source);
    const result = await scanSource({ source, provider, repo, ignorePatterns: [], indexOnly: true });
    assert.equal(result.error, null);
    const series = repo.browse({ sourceId: source.id, group: 'series' }).series[0];
    assert.equal(series?.title, '测试剧');
    assert.deepEqual(repo.getSeries(series!.key)?.items.map(({ episode }) => episode), [1, 108]);
    assert.throws(() => vodCatalogUrl({ source: 'https://untrusted.example.com', id: '41' }), /未知/);
    assert.throws(() => vodCatalogUrl({ source: '360', id: '41&wd=evil' }), /无效/);
  } finally {
    repo.close();
  }
});


test('已有点播分集重扫后归到标题指定的季，保留续播和所选线路', async () => {
  const repo = createRepository(':memory:');
  try {
    const addSeason = async (id: string, name: string, delivery: string) => {
      const vod = { source: '360', id };
      const config: OnlineSourceConfig = { kind: 'online', url: vodCatalogUrl(vod), vod };
      const source: StorageSource = {
        id, kind: 'online', name, config, enabled: true, createdAt: Date.now(),
        lastScanAt: null, lastScanCount: 0, lastError: null,
      };
      repo.insertSource(source);
      let label = delivery;
      const provider = new OnlineVideoProvider(config, name, async () => Response.json({ list: [{
        vod_id: Number(id), vod_name: name, type_name: '国产剧',
        vod_play_url: label + '$https://media.example.com/' + id + '.mp4',
      }] }));
      const scan = async () => {
        const result = await scanSource({ source, provider, repo, ignorePatterns: [], indexOnly: true });
        assert.equal(result.error, null);
        return repo.browse({ sourceId: id, group: 'item' }).items[0]!;
      };
      return { scan, relabel(next: string) { label = next; } };
    };

    await (await addSeason('41', '庆余年第一季', '第1集')).scan();
    const source = await addSeason('42', '庆余年第二季', 'S01E01');
    const stale = await source.scan();
    assert.equal(stale.season, 1);
    repo.savePlayback({ itemId: stale.id, seriesKey: stale.seriesKey, position: 75, duration: 600, finished: false, updatedAt: Date.now() });

    source.relabel('第1集');
    const second = await source.scan();
    assert.equal(second.id, stale.id);
    assert.equal(second.season, 2);
    assert.equal(repo.getPlayback(second.id)?.position, 75);

    const alternate = await (await addSeason('43', '庆余年 第２季', '第1集')).scan();
    repo.updateItemMeta(alternate.id, { resolution: '4K', width: 3840, height: 2160 });
    const show = repo.getSeries(second.seriesKey!, true, '42');
    assert.deepEqual(show?.summary.seasons, [1, 2]);
    assert.deepEqual(show?.items.map(({ season, episode, sourceId }) => [season, episode, sourceId]), [[1, 1, '41'], [2, 1, '42']]);
  } finally {
    repo.close();
  }
});

test('在线目录接受低清分集，换源仍优先使用原生高分变体', async () => {
  const vod = { source: '360', id: '42' };
  const source: StorageSource = {
    id: 'mixed-vod', kind: 'online', name: '测试剧',
    config: { kind: 'online', url: vodCatalogUrl(vod), vod },
    enabled: true, lastScanAt: null, lastScanCount: 0, lastError: null, createdAt: Date.now(),
  };
  const inspected: string[] = [];
  const provider = new OnlineVideoProvider(source.config as OnlineSourceConfig, source.name, async (input) => {
    const url = new URL(String(input));
    if (url.hostname === '360zy.com') {
      return Response.json({ list: [{
        vod_id: 42, vod_name: '测试剧', type_name: '国产剧',
        vod_play_url: '第1集$https://video.example.com/uhd/master.m3u8#第2集$https://video.example.com/hd/index.m3u8',
      }] });
    }
    return new Response(url.pathname.endsWith('master.m3u8') ? master : '#EXTM3U\n#EXT-X-TARGETDURATION:6\n');
  }, async ({ url }) => {
    inspected.push(new URL(url).pathname);
    return url.includes('/uhd/') ? { width: 3840, height: 2160 } : { width: 1920, height: 1080 };
  });
  const repo = createRepository(':memory:');
  try {
    repo.insertSource(source);
    const result = await scanSource({ source, provider, repo, ignorePatterns: [], indexOnly: true });
    assert.equal(result.error, null);
    assert.equal(result.found, 2);
    assert.deepEqual(inspected, []);
    const items = repo.browse({ sourceId: source.id, group: 'item', sort: 'episode', order: 'asc' }).items;
    assert.deepEqual(items.map(({ episode, resolution }) => ({ episode, resolution })), [
      { episode: 1, resolution: null },
      { episode: 2, resolution: null },
    ]);
    assert.deepEqual(await provider.resolvePlayUrl(items[0]!.path), {
      url: 'https://video.example.com/uhd/2160/index.m3u8', headers: {},
    });
    assert.deepEqual(await provider.resolvePlayableRoute([items[1]!.path], AbortSignal.timeout(3000)), {
      url: 'https://video.example.com/hd/index.m3u8', headers: {},
    });
    assert.deepEqual(inspected, ['/hd/index.m3u8']);

    repo.updateSource({ ...source, lastScanAt: 100, lastScanCount: 2 });
    repo.setSetting('onlineResolutionPolicyVersion', 2);
    repo.scheduleOnlineQualityRefresh();
    assert.equal(repo.getSource(source.id)?.lastScanAt, null);
    assert.equal(repo.getItem(items[1]!.id)?.missing, false);
    repo.updateItemMeta(items[1]!.id, { width: 1920, height: 1080, resolution: '1080p' });
    repo.finishScan(source.id, new Set([items[0]!.id]));
    assert.equal(repo.getItem(items[1]!.id)?.missing, true);
    await scanSource({ source, provider, repo, ignorePatterns: [], indexOnly: true });
    assert.equal(repo.getItem(items[1]!.id)?.missing, false);
    assert.equal(repo.getItem(items[1]!.id)?.resolution, '1080p');
  } finally {
    repo.close();
  }
});

test('详情接口失败时，从同源搜索结果收录正确编号的分集', async () => {
  const vod = { source: '360', id: '106' };
  const provider = new OnlineVideoProvider({ kind: 'online', url: vodCatalogUrl(vod), vod }, '测试动漫', async (input) => {
    const url = new URL(String(input));
    if (url.searchParams.has('ids')) throw new TypeError('fetch failed');
    assert.equal(url.searchParams.get('wd'), '测试动漫');
    return Response.json({ list: [
      { vod_id: 41, vod_name: '测试动漫', type_name: '动漫', vod_play_url: '第106集$https://media.example.com/wrong.m3u8' },
      { vod_id: 106, vod_name: '测试动漫', type_name: '动漫',
        vod_play_url: '第104集$https://media.example.com/104.m3u8#第105集$https://media.example.com/105.m3u8' +
          '$$$第106集$https://media.example.com/106.m3u8#预告$https://media.example.com/preview.m3u8' },
    ] });
  });
  const entries = await provider.list('/');
  assert.deepEqual(entries.map(({ name }) => name), ['测试动漫 S01E104.m3u8', '测试动漫 S01E105.m3u8', '测试动漫 S01E106.m3u8']);
});

test('播放换源只返回同一版本的同一集，并保留内置片源的备用线路', async () => {
  const current = 'https://media.example.com/current.m3u8';
  const ownBackup = 'https://media.example.com/current-backup.m3u8';
  const alternate = 'https://media.example.com/modu-s02e02.m3u8';
  const title = '测试剧';
  const record = (id: number, year: string, vod_play_url: string) => ({
    vod_id: id, vod_name: title, vod_year: year, type_name: '国产剧', vod_play_url,
  });
  const visited = new Set<string>();
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    visited.add(url.hostname);
    if (url.hostname === '360zy.com') {
      assert.equal(url.searchParams.get('ids'), '42');
      return Response.json({ list: [record(42, '2026', 'S02E02$' + current + '$$$S02E02$' + ownBackup)] });
    }
    assert.equal(url.searchParams.get('wd'), title);
    if (url.hostname === 'caiji.moduapi.cc') return Response.json({ list: [record(190, '2026', 'S02E02$' + alternate)] });
    if (url.hostname === 'jyzyapi.com') return Response.json({ list: [record(5, '2005', 'S02E02$https://media.example.com/remake.m3u8')] });
    if (url.hostname === 'www.hongniuzy2.com') return Response.json({ list: [record(45, '2026', 'S01E02$https://media.example.com/wrong-season.m3u8')] });
    if (url.hostname === 'ikunzyapi.com') return Response.json({ list: [record(46, '2026', 'S02E03$https://media.example.com/wrong-episode.m3u8')] });
    return Response.json({ list: [record(47, '2026', 'S02E02$' + alternate)] });
  };
  const routes = await findVodPlaybackRoutes({
    path: current, title, seriesTitle: title, section: 'tv', year: null, season: 2, episode: 2, episodeEnd: null,
  }, { source: '360', id: '42' }, fetcher);
  assert.equal(visited.size, 6);
  assert.deepEqual(routes, [
    { id: '360:42', name: '360 新 · 备用线路', paths: [ownBackup], confirmedEdition: true },
    { id: 'modu:190', name: '魔都动漫', paths: [alternate], confirmedEdition: true },
  ]);
});

test('换源按基础片名查找点播商，并排除剧场版、单季版和集数不足的结果', async () => {
  const title = '测试星空';
  const itemPath = 'https://media.example.com/original-253.mp4';
  const record = (vod_id: number, vod_name: string, episodes: string) => ({
    vod_id, vod_name, type_name: '动漫', vod_year: '2020', vod_play_url: episodes,
  });
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === 'jyzyapi.com') {
      assert.equal(url.searchParams.get('ids'), '13');
      return Response.json({ list: [record(13, title + '3D动漫版', '第253集$' + itemPath)] });
    }
    assert.equal(url.searchParams.get('wd'), title);
    if (url.hostname === 'caiji.moduapi.cc') return Response.json({ list: [
      record(25, title, '第253集$https://media.example.com/modu-253.mp4'),
      record(26, title + '剧场版', '正片$https://media.example.com/movie.mp4'),
    ] });
    if (url.hostname === 'www.hongniuzy2.com') return Response.json({ list: [
      record(39, title, '第253集$https://media.example.com/hongniu-253.mp4'),
      record(40, title + '第二季', '第253集$https://media.example.com/other-season.mp4'),
    ] });
    return Response.json({ list: [record(54, title, '第26集$https://media.example.com/episode-26.mp4')] });
  };
  const routes = await findVodPlaybackRoutes({
    path: itemPath, title: title + '3D动漫版', seriesTitle: title + '3D动漫版', section: 'anime',
    year: 2020, season: 1, episode: 253, episodeEnd: null,
  }, { source: 'jinying', id: '13' }, fetcher);
  assert.deepEqual(routes.map(({ name, paths, confirmedEdition }) => ({ name, paths, confirmedEdition })), [
    { name: '魔都动漫', paths: ['https://media.example.com/modu-253.mp4'], confirmedEdition: true },
    { name: '红牛', paths: ['https://media.example.com/hongniu-253.mp4'], confirmedEdition: true },
  ]);
});

test('后台高清查找跳过版本未确认和实际低清的线路，选取验证成功的原生高清', async () => {
  const original = { width: 854, height: 480 };
  const paths = ['wrong', 'low', 'hd', 'uhd'].map((name) => 'https://video.example.com/' + name + '.mp4');
  const probes: string[] = [];
  const provider = new OnlineVideoProvider({ kind: 'online', url: paths[1]! }, '测试源',
    async () => { throw new Error('直链不需要请求目录'); }, async ({ url }) => {
      probes.push(url);
      if (url === paths[1]) return { width: 1280, height: 720 };
      if (url === paths[2]) return { width: 1920, height: 888 };
      return { width: 3840, height: 2160 };
    });
  const routes = paths.map((path, index) => ({
    id: String(index), name: '源 ' + index, paths: [path], confirmedEdition: index !== 0,
  }));
  const signal = AbortSignal.timeout(3000);
  const best = await findNativeVodUpgrade(routes, provider, original, signal);
  assert.equal(best?.route.id, '3');
  assert.deepEqual(best?.dimensions, { width: 3840, height: 2160 });
  assert.deepEqual(probes, paths.slice(1));
  const fullHd = { width: 1920, height: 1080 };
  assert.equal((await findNativeVodUpgrade(routes, provider, fullHd, signal))?.route.id, '3');
  assert.equal(enhancementDimensions({ width: 3840, height: 2160 }, '1080p'), null);
  assert.deepEqual(enhancementDimensions({ width: 3840, height: 2160 }, '1080p', true), fullHd);
  assert.equal(await findNativeVodUpgrade(routes.slice(0, 2), provider, original, signal), null);
  const cancel = new AbortController();
  cancel.abort();
  const count = probes.length;
  assert.equal(await findNativeVodUpgrade(routes, provider, original, cancel.signal), null);
  assert.equal(probes.length, count);
});

test('有原生 4K 时立即返回并取消还在等待的片源', async () => {
  const routes = ['slow-one', 'fast-4k', 'slow-two', 'not-started'].map((id) => ({
    id, name: id, paths: [id], confirmedEdition: true,
  }));
  const started: string[] = [];
  let cancelled = 0;
  const deadline = AbortSignal.timeout(1500);
  const result = await findNativeVodUpgrade(routes, {
    async resolveHdRoute(paths, _original, signal) {
      const id = paths[0]!;
      started.push(id);
      if (id === 'fast-4k') {
        return { media: { url: id, headers: {} }, dimensions: { width: 3840, height: 2160 } };
      }
      return new Promise((resolve) => signal.addEventListener('abort', () => {
        cancelled += 1;
        resolve(null);
      }, { once: true }));
    },
  }, { width: 1280, height: 720 }, deadline);
  assert.equal(result?.route.id, 'fast-4k');
  assert.deepEqual(started, ['slow-one', 'fast-4k', 'slow-two']);
  assert.equal(cancelled, 2);
  assert.equal(deadline.aborted, false);
});

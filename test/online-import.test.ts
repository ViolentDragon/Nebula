import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRepository } from '../src/main/db';
import { scanSource } from '../src/main/scan/scanner';
import { importOnlineSources } from '../src/main/sources/online-import';
import { OnlineVideoProvider, parseOnlinePlaylist } from '../src/main/sources/online-video';
import { GITHUB_VOD_PRESETS, onlineSourceDisplayName } from '../src/shared/online-sources';
import type { OnlineSourceConfig } from '../src/shared/types';

test('在线存储源使用供应商名称，未知直链显示主机名', () => {
  const name = (url: string, extra: Partial<OnlineSourceConfig> = {}) =>
    onlineSourceDisplayName({ kind: 'online', url, ...extra }, '旧剧名 S01E30');
  assert.equal(name('https://jyzyapi.com/provide/vod/from/jinyingm3u8/?ac=detail&ids=1'), '金鹰');
  assert.equal(name('https://another.example.com/vod/1', { vod: { source: 'jinying', id: '1' } }), '金鹰');
  assert.equal(name('https://vod1.maowushi.com/example/index.m3u8'), '360 新');
  assert.equal(name('https://play.modujx10.com/example/index.m3u8'), '魔都动漫');
  assert.equal(name('https://vod1.maowushi.com.example.com/example/index.m3u8'), 'vod1.maowushi.com.example.com');
  const preset = GITHUB_VOD_PRESETS[0]!;
  assert.equal(onlineSourceDisplayName(preset.config, preset.name), preset.name);
});

test('批量添加全部预设并去重，保留之前添加的在线片源', () => {
  const repo = createRepository(':memory:');
  try {
    const existing = GITHUB_VOD_PRESETS[0]!;
    const addedFirst = importOnlineSources(repo, { mode: 'links', links: [existing.config.url], name: '我的动画' });
    const result = importOnlineSources(repo, { mode: 'github' });
    assert.equal(result.added, GITHUB_VOD_PRESETS.length - 1);
    assert.equal(result.skipped, 1);
    assert.ok(result.scanIds.includes(addedFirst.scanIds[0]!));
    assert.equal(repo.listSources().filter(({ kind }) => kind === 'online').length, GITHUB_VOD_PRESETS.length);
    assert.equal(repo.getSource(addedFirst.scanIds[0]!)?.name, '我的动画');
    assert.equal(importOnlineSources(repo, { mode: 'github' }).added, 0);
  } finally { repo.close(); }
});

test('无效的批量地址不提交部分片源，GitHub Raw 与文件页识别为同一个地址', () => {
  const repo = createRepository(':memory:');
  const file = 'https://github.com/example/videos/blob/main/example.m3u';
  const raw = 'https://raw.githubusercontent.com/example/videos/main/example.m3u';
  try {
    assert.throws(() => importOnlineSources(repo, { mode: 'links', links: [file, 'file:///bad.m3u'] }), /第 2 个地址/);
    assert.equal(repo.listSources().length, 0);
    assert.equal(importOnlineSources(repo, { mode: 'links', links: [file, raw] }).added, 1);
  } finally { repo.close(); }
});

test('含 EXT-X-VERSION 的外部点播目录逐条识别，并过滤混在其中的直播', () => {
  const url = new URL('https://feeds.github.io/playlist/main.m3u8');
  const entries = parseOnlinePlaylist(`#EXTM3U
#EXT-X-VERSION:3
#EXTINF:-1 group-title="Live Channels - World",Live
https://media.example.com/live.m3u8
#EXTINF:-1 group-title="Series | Drama",Film S01E01
https://media.example.com/episode.mp4
#EXTINF:500 tvg-type="series" series-name="Other" season="2" episode="3",Episode title
https://media.example.com/other.m3u8
`, url, { kind: 'online', url: url.href, vodOnly: true }, 'Catalog');
  assert.deepEqual(entries.map(({ name, onlineVideo }) => [name, onlineVideo?.section]), [
    ['Film S01E01.mp4', 'tv'],
    ['Other S02E03.m3u8', 'tv'],
  ]);
});

test('批量目录先可浏览，随后自动探测并保存清晰度，之后快速索引保留结果', async () => {
  const repo = createRepository(':memory:');
  const config: OnlineSourceConfig = { kind: 'online', url: 'https://feeds.github.io/example/videos.m3u' };
  const { scanIds } = importOnlineSources(repo, { mode: 'links', links: [config.url] });
  const source = repo.getSource(scanIds[0]!)!;
  let manifestRequests = 0;
  const provider = new OnlineVideoProvider(config, '目录', async (input) => {
    if (String(input) === config.url) return new Response('#EXTM3U\n#EXTINF:100,Film\nhttps://media.example.com/stream.m3u8\n');
    manifestRequests++;
    return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=9000000,RESOLUTION=3840x2160\n4k.m3u8\n');
  });
  const scan = (indexOnly: boolean) => scanSource({ repo, source, provider, ignorePatterns: [], indexOnly });
  try {
    assert.equal((await scan(true)).found, 1);
    assert.equal(manifestRequests, 0);
    assert.equal(repo.browse({ sourceId: source.id }).items[0]?.resolution, null);
    assert.equal((await scan(false)).found, 1);
    assert.equal(manifestRequests, 1);
    assert.equal(repo.browse({ sourceId: source.id }).items[0]?.resolution, '4K');
    await scan(true);
    assert.equal(manifestRequests, 1);
    assert.equal(repo.browse({ sourceId: source.id }).items[0]?.resolution, '4K');
  } finally { repo.close(); }
});

test('在线片源按分类筛选，剧集详情只选择在线版本', async () => {
  const repo = createRepository(':memory:');
  const { scanIds } = importOnlineSources(repo, {
    mode: 'links',
    links: ['https://feeds.github.io/example/categories.m3u'],
  });
  const online = repo.getSource(scanIds[0]!)!;
  const provider = new OnlineVideoProvider(online.config as OnlineSourceConfig, '分类测试', async () => new Response(`#EXTM3U
#EXTINF:600 group-title="Animation",纸飞机
https://media.example.com/short.mp4
#EXTINF:1500 group-title="Anime",海岸物语 S01E01
https://media.example.com/anime.mp4
#EXTINF:1700 tvg-type="series",长街 S01E01
https://media.example.com/tv.mp4
#EXTINF:5400 tvg-type="movie",夏日电影
https://media.example.com/film.mp4
`));
  try {
    await scanSource({ repo, source: online, provider, ignorePatterns: [], indexOnly: true });
    const show = repo.browse({ group: 'catalog', onlineCategory: 'anime' }).series[0]!;
    const episode = repo.getSeries(show.key)?.items[0]!;
    const local = { ...online, id: 'local', kind: 'local' as const, config: { kind: 'local' as const, roots: [] } };
    repo.insertSource(local);
    repo.upsertItems([
      { ...episode, id: 'local-4k', sourceId: local.id, resolution: '4K' },
      { ...episode, id: 'local-next-episode', sourceId: local.id, path: '/local/next.mp4', episode: 2 },
    ]);

    assert.equal(repo.browse({ group: 'catalog', onlineCategory: 'all' }).total, 4);
    assert.deepEqual(repo.browse({ group: 'catalog', onlineCategory: 'animation' }).items.map((item) => item.title), ['纸飞机']);
    assert.equal(repo.browse({ group: 'catalog', onlineCategory: 'anime', search: '海岸' }).series[0]?.episodeCount, 1);
    assert.deepEqual(repo.browse({ group: 'catalog', onlineCategory: 'tv' }).series.map((item) => item.title), ['长街']);
    assert.deepEqual(repo.browse({ group: 'catalog', onlineCategory: 'movie' }).items.map((item) => item.title), ['夏日电影']);
    assert.equal(repo.browse({ group: 'catalog', onlineCategory: 'movie', search: '纸飞机' }).total, 0);
    assert.equal(repo.getSeries(show.key)?.items[0]?.id, 'local-4k');
    assert.deepEqual(repo.getSeries(show.key, true)?.items.map((item) => item.id), [episode.id]);
    assert.deepEqual(repo.getSeries(show.key, true)?.summary.sourceIds, [online.id]);

    repo.updateSource({ ...online, enabled: false });
    assert.equal(repo.browse({ group: 'catalog', onlineCategory: 'all' }).total, 0);
    assert.equal(repo.getSeries(show.key, true), null);
  } finally { repo.close(); }
});

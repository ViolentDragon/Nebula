import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeLiveUrl, parseLivePlaylist } from '../src/shared/live-streams';

test('M3U 导入保留频道名、去重并拒绝本地路径和非 HTTP 地址', () => {
  const playlist = [
    '#EXTM3U', '#EXTINF:-1 group-title="新闻,直播",频道一', 'https://example.com/live.m3u8',
    '#EXTINF:-1,重复', 'https://example.com/live.m3u8',
    '#EXTINF:-1,无效', 'file:///C:/secret.mp4',
    'http://example.net/tv.webm',
  ].join('\n');
  assert.deepEqual(parseLivePlaylist(playlist), [
    { name: '频道一', url: 'https://example.com/live.m3u8' },
    { name: 'example.net', url: 'http://example.net/tv.webm' },
  ]);
  assert.equal(normalizeLiveUrl('https://user:pass@example.com/'), null);
  assert.equal(normalizeLiveUrl('javascript:void(0)'), null);
  assert.deepEqual(parseLivePlaylist('#EXTM3U\n#EXT-X-VERSION:3\nhttps://example.com/segment.ts'), []);
});

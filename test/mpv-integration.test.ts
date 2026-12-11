import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MpvController } from '../src/main/player/mpv';
import { captureFirstVisibleFrame } from '../src/main/player/cover';

/**
 * 真实 mpv 集成测试：不 mock IPC、不 mock 进程。
 * 用 vendor/mpv 里的 mpv.exe 静默解码（--vo=null），验证
 * 启动 → loadfile → 属性回传 → seek → 暂停 → 结束 的完整链路。
 *
 * 没有 vendor/mpv 时 skip（先跑 npm run vendor:mpv）。
 */

const MPV = join(process.cwd(), 'vendor', 'mpv', 'mpv.exe');
const SAMPLES = [
  'C:\\Windows\\SystemApps\\Microsoft.Windows.CloudExperienceHost_cw5n1h2txyewy\\media\\oobe-intro.mp4',
  'C:\\Windows\\WinSxS\\amd64_microsoft-windows-c..st.appxmain.desktop_31bf3856ad364e35_10.0.26100.1591_none_24d501a973fa7371\\oobe-intro.mp4',
];

function findSample(): string | null {
  return SAMPLES.find((p) => existsSync(p)) ?? null;
}

test('Windows 原生视频窗口初始化可重试，全屏底栏只裁剪可见区域', async (t) => {
  if (process.platform !== 'win32') return t.skip('需要 Win32 窗口');
  const [{ load, struct }, { WindowsVideoSurface }] = await Promise.all([
    import('koffi'), import('../src/main/player/windows-video-surface'),
  ]);
  const user32 = load('user32.dll');
  const createWindow = user32.func('uintptr_t __stdcall CreateWindowExW(uint32_t, str16, str16, uint32_t, int, int, int, int, uintptr_t, uintptr_t, uintptr_t, uintptr_t)');
  const destroyWindow = user32.func('int __stdcall DestroyWindow(uintptr_t)');
  struct('NebulaTestRect', { left: 'int32', top: 'int32', right: 'int32', bottom: 'int32' });
  const getWindowRect = user32.func('int __stdcall GetWindowRect(uintptr_t, _Out_ NebulaTestRect *)');
  const getRegionBox = user32.func('int __stdcall GetWindowRgnBox(uintptr_t, _Out_ NebulaTestRect *)');
  const parent = createWindow(0, 'Static', '', 0x80000000, 0, 0, 800, 600, 0, 0, 0, 0);
  assert.ok(parent);
  try {
    const handle = Buffer.alloc(8);
    handle.writeBigUInt64LE(BigInt(parent));
    const koffi = require('koffi') as typeof import('koffi');
    const initialLoad = koffi.load;
    const temporaryError = new Error('模拟原生组件暂时无法加载');
    const mockedLoad = t.mock.method(koffi, 'load', (library: string | null) => {
      if (library === 'gdi32.dll') throw temporaryError;
      return initialLoad(library);
    });
    try {
      assert.throws(() => new WindowsVideoSurface(handle, () => undefined), temporaryError);
    } finally {
      mockedLoad.mock.restore();
    }
    const surface = new WindowsVideoSurface(handle, () => undefined);
    const child = BigInt(surface.wid);
    const bounds = { x: 10, y: 20, width: 320, height: 180, scale: 1.25 };
    const rect = () => ({ left: 0, top: 0, right: 0, bottom: 0 });
    surface.show(bounds);
    const original = rect();
    assert.ok(getWindowRect(child, original));
    assert.equal(original.right - original.left, 400);
    assert.equal(original.bottom - original.top, 225);

    for (const panelTop of [120, 96, 120]) {
      surface.show(bounds, panelTop);
      const visible = rect();
      assert.equal(getRegionBox(child, visible), 2);
      assert.deepEqual(visible, { left: 0, top: 0, right: 400, bottom: Math.floor(panelTop * 1.25) - 25 });
      const actual = rect();
      assert.ok(getWindowRect(child, actual));
      assert.deepEqual(actual, original);
    }

    surface.show(bounds);
    assert.equal(getRegionBox(child, rect()), 0);
    const restored = rect();
    assert.ok(getWindowRect(child, restored));
    assert.deepEqual(restored, original);
  } finally {
    destroyWindow(parent);
  }
});

test('真实 mpv：跳过片头黑屏并截取第一张有画面的帧', async (t) => {
  if (!existsSync(MPV)) return t.skip('缺少 mpv');
  const red = 'av://lavfi:color=c=red:s=64x64:r=1:d=1';
  const clip = 'av://lavfi:color=c=black:s=64x64:r=1:d=1[a];color=c=red:s=64x64:r=1:d=1[b];color=c=blue:s=64x64:r=1:d=1[c];[a][b][c]concat=n=3:v=1:a=0';
  const expected = await captureFirstVisibleFrame(MPV, { url: red, headers: {} });
  const artwork = await captureFirstVisibleFrame(MPV, { url: clip, headers: {} });
  assert.ok(expected?.startsWith('data:image/jpeg;base64,/9j/'));
  assert.equal(artwork, expected);
});

async function waitFor<T>(fn: () => T | null | Promise<T | null>, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== null && v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await new Promise((r) => setTimeout(r, 120));
  }
}

test('真实 mpv：启动 → 加载 → 时长 → seek → 暂停 → 结束', async (t) => {
  if (!existsSync(MPV)) {
    t.skip(`缺少 ${MPV}，先执行 npm run vendor:mpv`);
    return;
  }
  const sample = findSample();
  if (!sample) {
    t.skip('系统里找不到可用的测试视频');
    return;
  }

  const dir = mkdtempSync(join(tmpdir(), 'nebula-mpv-'));
  const video = join(dir, 'sample.mp4');
  copyFileSync(sample, video);

  const seen: Array<{ status: string; position: number }> = [];
  const c = new MpvController({
    mpvPath: MPV,
    hardwareDecode: false,
    extraArgs: ['--vo=null', '--audio=no', '--no-osc', '--no-config'],
  });
  c.on('state', (s: { status: string; position: number }) => {
    seen.push({ status: s.status, position: s.position });
  });

  try {
    await c.play({
      itemId: 'test-item',
      url: video,
      headers: {},
      title: 'sample',
      startAt: 0,
      subtitles: [],
    });

    const duration = await waitFor(
      () => (c.getState().duration > 0 ? c.getState().duration : null),
      20000,
      'mpv 报告 duration',
    );
    assert.ok(duration > 0, `duration 应大于 0，实际 ${duration}`);

    // 播放状态应推进到 playing
    await waitFor(
      () => (c.getState().status === 'playing' ? true : null),
      10000,
      '状态变为 playing',
    );

    // position 应随时间增长（证明真的在解码推进，而不是只拿到了元数据）
    const p0 = c.getState().position;
    const advanced = await waitFor(
      () => (c.getState().position > p0 + 0.3 ? c.getState().position : null),
      12000,
      'position 增长',
    );
    assert.ok(advanced > p0, `position 应增长：${p0} → ${advanced}`);

    // seek 到中段
    const mid = Math.max(1, Math.floor(duration / 2));
    await c.seek(mid);
    const afterSeek = await waitFor(
      () => (c.getState().position >= mid - 1 ? c.getState().position : null),
      12000,
      'seek 生效',
    );
    assert.ok(afterSeek >= mid - 1, `seek 到 ${mid} 后位置应接近，实际 ${afterSeek}`);

    // 暂停 → 状态回传
    await c.togglePause();
    await waitFor(() => (c.getState().status === 'paused' ? true : null), 8000, '状态变为 paused');
    const pausedAt = c.getState().position;
    await new Promise((r) => setTimeout(r, 700));
    assert.ok(
      Math.abs(c.getState().position - pausedAt) < 0.6,
      `暂停后位置不应继续推进：${pausedAt} → ${c.getState().position}`,
    );

    assert.equal(await c.setLoopStart(0), true);
    await waitFor(() => c.getState().loopStart, 4000, 'A 点读回为零');
    assert.equal(await c.setLoopEnd(Math.min(2, duration)), true);
    await waitFor(() => c.getState().loopEnd, 4000, 'B 点回传');
    await c.clearLoop();
    await waitFor(() => c.getState().loopStart === null && c.getState().loopEnd === null ? true : null, 4000, '清除循环');
    await c.fillFrame(true);
    await waitFor(() => c.getState().fillVideo ? true : null, 4000, '裁边填满');
    await c.stepFrame(true);
    await waitFor(() => c.getState().position > pausedAt ? true : null, 4000, '暂停时逐帧前进');
    await c.setProperty('chapter-list', [{ time: 1, title: '测试章节' }]);
    const chapters = await waitFor(() => c.getState().chapters.length ? c.getState().chapters : null, 4000, '章节回传');
    assert.deepEqual(chapters, [{ start: 1, title: '测试章节' }]);

    // 至少收到过 playing 与 paused 两个状态
    const statuses = new Set(seen.map((s) => s.status));
    assert.ok(statuses.has('playing'), `状态序列应包含 playing，实际 ${[...statuses].join(',')}`);
    assert.ok(statuses.has('paused'), `状态序列应包含 paused，实际 ${[...statuses].join(',')}`);
  } finally {
    await c.stop();
    c.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('真实 mpv：直播使用正常速度，退出直播后恢复点播速度', async (t) => {
  const sample = findSample();
  if (!sample || !existsSync(MPV)) return t.skip('缺少测试视频或 mpv');
  const controller = new MpvController({
    mpvPath: MPV, hardwareDecode: false,
    extraArgs: ['--vo=null', '--ao=null', '--no-config', '--speed=1.25'],
  });
  const target = { url: sample, headers: {}, title: 'sample', startAt: 0, subtitles: [] };
  try {
    await controller.play({ ...target, itemId: 'live', live: true });
    await waitFor(() => {
      const state = controller.getState();
      return state.speed === 1 && state.position > 0.2 ? true : null;
    }, 12000, '直播以正常速度播放');
    await controller.play({ ...target, itemId: 'vod' });
    await waitFor(() => {
      const state = controller.getState();
      return state.status === 'playing' && state.speed === 1.25 ? true : null;
    }, 12000, '点播速度恢复');
  } finally {
    await controller.stop();
  }
});

test('真实 mpv：全屏默认等比例填满，退出后恢复窗口画面模式', async (t) => {
  if (!existsSync(MPV)) return t.skip('缺少 mpv');
  const c = new MpvController({
    mpvPath: MPV,
    hardwareDecode: false,
    extraArgs: ['--vo=null', '--audio=no', '--no-config', '--keepaspect=no',
      '--video-aspect-override=2.4', '--video-scale-x=2', '--video-scale-y=0.5', '--panscan=0'],
  });
  try {
    for (const [width, height, sar, aspect] of [
      [640, 360, '1/1', 16 / 9],
      [320, 240, '1/1', 4 / 3],
      [240, 320, '1/1', 3 / 4],
      [720, 480, '32/27', 16 / 9],
    ] as const) {
      const name = width + 'x' + height;
      await c.play({
        itemId: name, title: name, headers: {}, startAt: 0, subtitles: [],
        url: 'av://lavfi:color=c=red:s=' + name + ':r=10:d=20,setsar=' + sar,
      });
      await waitFor(() => c.getState().status === 'playing' ? true : null, 5000, name);
      const outputAspect = await c['send'](['get_property', 'video-params/aspect']);
      assert.ok(typeof outputAspect === 'number' && Math.abs(outputAspect - aspect) < 0.002, name + ' 采用原始显示比例');
    }
    assert.equal(await c['send'](['get_property', 'keepaspect']), true);
    assert.equal(await c['send'](['get_property', 'video-scale-x']), 1);
    assert.equal(await c['send'](['get_property', 'video-scale-y']), 1);

    await c.toggleFullscreen();
    await waitFor(() => c.getState().fullscreen && c.getState().fillVideo ? true : null, 5000, '全屏默认填满');
    assert.equal(await c['send'](['get_property', 'panscan']), 1);
    await c.toggleFullscreen();
    await waitFor(() => !c.getState().fullscreen && !c.getState().fillVideo ? true : null, 5000, '恢复窗口适配');
    assert.equal(await c['send'](['get_property', 'panscan']), 0);

    await c.toggleFullscreen();
    await waitFor(() => c.getState().fullscreen && c.getState().fillVideo ? true : null, 5000, '再次全屏');
    await c.fillFrame(false);
    await waitFor(() => !c.getState().fillVideo ? true : null, 5000, '全屏完整画面');
    assert.equal(await c['send'](['get_property', 'panscan']), 0);
  } finally {
    await c.stop();
  }
});

test('真实 mpv：直播全屏默认等比例适应屏幕，点播和窗口恢复各自的画面模式', async (t) => {
  if (!existsSync(MPV)) return t.skip('缺少 mpv');
  const c = new MpvController({
    mpvPath: MPV, hardwareDecode: false,
    extraArgs: ['--vo=null', '--audio=no', '--no-config', '--panscan=1'],
  });
  const target = {
    title: '640x360', headers: {}, startAt: 0, subtitles: [],
    url: 'av://lavfi:color=c=red:s=640x360:r=10:d=20',
  };
  const assertFrameMode = async (panscan: number) => {
    assert.equal(await c['send'](['get_property', 'video-unscaled']), false);
    assert.equal(await c['send'](['get_property', 'panscan']), panscan);
  };
  try {
    await c.play({ ...target, itemId: 'live', live: true });
    await waitFor(() => c.getState().status === 'playing' && c.getState().fillVideo ? true : null, 5000, '直播窗口');
    await assertFrameMode(1);

    await c.toggleFullscreen();
    await waitFor(() => c.getState().fullscreen && !c.getState().fillVideo ? true : null, 5000, '直播全屏适应大小');
    await assertFrameMode(0);

    await c.fillFrame(true);
    await assertFrameMode(1);
    await c.fillFrame(false);
    await assertFrameMode(0);

    await c.play({ ...target, itemId: 'vod' });
    await waitFor(() => c.getState().status === 'playing' && c.getState().fillVideo ? true : null, 5000, '全屏切换到点播');
    await assertFrameMode(1);

    await c.play({ ...target, itemId: 'live', live: true });
    await waitFor(() => c.getState().status === 'playing' && !c.getState().fillVideo ? true : null, 5000, '全屏切回直播');
    await assertFrameMode(0);

    await c.toggleFullscreen();
    await waitFor(() => !c.getState().fullscreen && c.getState().fillVideo ? true : null, 5000, '退出全屏');
    await assertFrameMode(1);
  } finally {
    await c.stop();
  }
});

test('真实 mpv：打开不存在的文件应进入 error 而不是挂死', async (t) => {
  if (!existsSync(MPV)) {
    t.skip(`缺少 ${MPV}`);
    return;
  }
  const c = new MpvController({
    mpvPath: MPV,
    hardwareDecode: false,
    extraArgs: ['--vo=null', '--audio=no', '--no-config'],
  });
  try {
    await c.play({
      itemId: 'bad',
      url: join(tmpdir(), 'definitely-not-exists-abc123.mkv'),
      headers: {},
      title: 'bad',
      startAt: 0,
      subtitles: [],
    });
    await waitFor(
      () => (c.getState().status === 'error' ? true : null),
      15000,
      '状态变为 error',
    );
    assert.ok(c.getState().error, 'error 状态下应有错误说明');
  } finally {
    await c.stop();
    c.dispose();
  }
});

test('真实 mpv：切换同集片源保留暂停位置，支持从失败线路续播', async (t) => {
  const sample = findSample();
  if (!sample || !existsSync(MPV)) return t.skip('缺少测试视频或 mpv');
  const dir = mkdtempSync(join(tmpdir(), 'nebula-mpv-route-'));
  const first = join(dir, 'first.mp4');
  const second = join(dir, 'second.mp4');
  copyFileSync(sample, first);
  copyFileSync(sample, second);
  const player = new MpvController({
    mpvPath: MPV, hardwareDecode: false,
    extraArgs: ['--vo=null', '--ao=null', '--no-config', '--pause=yes'],
  });
  try {
    await player.play({ itemId: 'same-episode', url: first, headers: {}, title: '测试视频', startAt: 0, subtitles: [] });
    await waitFor(() => player.getState().status === 'paused' && player.getState().duration > 3 ? true : null, 8000, '原线路已暂停');
    await player.seek(2);
    const position = await waitFor(() => {
      const value = player.getState().position;
      return value > 1.5 ? value : null;
    }, 5000, '切换前位置');
    await player.replaceSource({ url: second, headers: {} }, AbortSignal.timeout(15_000));
    assert.equal(player.getState().itemId, 'same-episode');
    assert.equal(player.getState().status, 'paused');
    assert.ok(Math.abs(player.getState().position - position) < 0.5);
    const missing = { url: join(dir, 'missing.mp4'), headers: {} };
    await assert.rejects(() => player.replaceSource(missing, AbortSignal.timeout(20_000)), /已恢复原片源/);
    assert.equal(player.getState().itemId, 'same-episode');
    assert.equal(player.getState().status, 'paused');
    assert.ok(Math.abs(player.getState().position - position) < 0.5);

    const recovery = { startAt: position, restoreOnFailure: false };
    await assert.rejects(() => player.replaceSource(missing, AbortSignal.timeout(15_000), recovery), /备用片源加载失败/);
    assert.equal(player.getState().status, 'error');
    await player.replaceSource({ url: first, headers: {} }, AbortSignal.timeout(15_000), recovery);
    assert.equal(player.getState().itemId, 'same-episode');
    assert.equal(player.getState().status, 'paused');
    assert.ok(Math.abs(player.getState().position - position) < 0.5);
  } finally {
    await player.stop();
    player.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('真实 mpv：在线播放可应用 2K 和 4K 增强，并恢复原始尺寸', async (t) => {
  if (!existsSync(MPV)) return t.skip('缺少 mpv');
  const player = new MpvController({
    mpvPath: MPV, hardwareDecode: false,
    extraArgs: ['--vo=null', '--ao=null', '--no-config', '--pause=yes'],
  });
  try {
    await player.play({
      itemId: 'enhance-video', url: 'av://lavfi:testsrc2=s=640x360:r=12:d=10', headers: {},
      title: '增强测试', startAt: 0, subtitles: [], videoEnhancement: 'auto',
    });
    await waitFor(() => player.getState().videoEnhancement?.output?.width === 2560 ? true : null, 8000, '自动 2K 增强');
    assert.deepEqual(player.getState().videoEnhancement?.source, { width: 640, height: 360 });
    assert.deepEqual(player.getState().videoEnhancement?.output, { width: 2560, height: 1440 });
    const outputSize = async () => {
      const { w, h } = await player['send'](['get_property', 'video-out-params']) as { w: number; h: number };
      return { width: w, height: h };
    };
    assert.deepEqual(await outputSize(), { width: 2560, height: 1440 });
    assert.equal(await player.setVideoEnhancement('4k'), true);
    await waitFor(() => player.getState().videoEnhancement?.output?.width === 3840 ? true : null, 8000, '手动 4K 增强');
    assert.deepEqual(player.getState().videoEnhancement?.output, { width: 3840, height: 2160 });
    assert.deepEqual(await outputSize(), { width: 3840, height: 2160 });
    assert.equal(await player.setVideoEnhancement('off'), true);
    assert.equal(player.getState().videoEnhancement?.output, null);
    const originalSize = await waitFor(async () => {
      const size = await outputSize();
      return size.width === 640 ? size : null;
    }, 8000, '恢复原画');
    assert.deepEqual(originalSize, { width: 640, height: 360 });
    assert.deepEqual(player.getState().videoEnhancement?.source, { width: 640, height: 360 });
    assert.equal(player.getState().status, 'paused');
  } finally {
    await player.stop();
    player.dispose();
  }
});

test('真实 mpv：Anime4K 着色器无法加载时以标准画质增强继续播放', async (t) => {
  if (!existsSync(MPV)) return t.skip('缺少 mpv');
  const dir = mkdtempSync(join(tmpdir(), 'nebula-anime4k-fallback-'));
  const player = new MpvController({
    mpvPath: MPV, hardwareDecode: false,
    anime4kShader: () => join(dir, 'missing.glsl'),
    extraArgs: ['--vo=null', '--ao=null', '--no-config', '--pause=yes'],
  });
  try {
    await player.play({
      itemId: 'anime', url: 'av://lavfi:testsrc2=s=640x360:r=12:d=12', headers: {},
      title: 'Anime4K 回退测试', startAt: 0, subtitles: [], videoEnhancement: 'auto', anime4k: true,
    });
    const state = await waitFor(() => {
      const quality = player.getState().videoEnhancement;
      return quality?.engine === 'standard' && quality.output?.width === 2560 ? quality : null;
    }, 12_000, '标准增强回退');
    assert.deepEqual(state.source, { width: 640, height: 360 });
    assert.deepEqual(state.output, { width: 2560, height: 1440 });
    assert.equal(player.getState().status, 'paused');
  } finally {
    await player.stop();
    player.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

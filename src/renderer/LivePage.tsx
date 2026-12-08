import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type Ref } from 'react';
import type { PlayerState } from '../shared/types';
import { MAX_LIVE_STREAMS, normalizeLiveUrl, parseLivePlaylist, type LiveStream } from '../shared/live-streams';
import { LIVE_CHANNEL_GROUPS, type LiveChannel } from './live-channels';
import { InlineVideo } from './InlineVideo';
import { PlayerControls, PLAYER_STATUS, type PlayerCommand } from './PlayerControls';
import { Icon } from './ui';

const STORAGE_KEY = 'nebula-live-streams';
const LIVE_CONNECT_MS = 24000;
const LIVE_STALL_MS = 12000;
const REBUFFER_WINDOW_MS = 30000;
const REBUFFER_LIMIT_MS = 7000;

function savedStreams(): LiveStream[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
    if (!Array.isArray(saved)) return [];
    return saved.slice(0, MAX_LIVE_STREAMS).flatMap((entry) => {
      const url = normalizeLiveUrl(entry?.url);
      return url && typeof entry.name === 'string' ? [{ name: entry.name.slice(0, 80), url }] : [];
    });
  } catch {
    return [];
  }
}

type StreamEngine = 'mpv' | 'chromium';

interface ActiveStream extends LiveStream {
  id: string;
  engine: StreamEngine;
  channel?: LiveChannel;
  line: number;
  remaining: number;
  recovering: boolean;
}

export function LivePage({ desktop, videoRef, player, playerCmd, onStart, onStop }: {
  desktop: boolean;
  videoRef: Ref<HTMLVideoElement>;
  player: PlayerState | null;
  playerCmd: PlayerCommand;
  onStart: (channel: LiveStream & { id: string }) => Promise<void>;
  onStop: () => void;
}) {
  const [active, setActive] = useState<ActiveStream | null>(null);
  const [engine, setEngine] = useState<StreamEngine>(desktop ? 'mpv' : 'chromium');
  const [streams, setStreams] = useState(savedStreams);
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [nativeState, setNativeState] = useState('正在连接');
  const request = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const current = active && player?.itemId === active.id ? player : null;
  const latest = useRef(current);
  useEffect(() => { latest.current = current; }, [current]);
  const selectedChannel = active?.channel;
  const line = active?.line ?? 0;
  const keyword = query.trim().toLowerCase();
  const savedMatches = useMemo(() => streams.filter((stream) => stream.name.toLowerCase().includes(keyword)), [streams, keyword]);
  const channelGroups = useMemo(() => LIVE_CHANNEL_GROUPS.map(({ title, channels }) => ({
    title,
    channels: channels.filter(({ name, subtitle, aliases }) =>
      [name, subtitle, title, ...(aliases ?? [])].join(' ').toLowerCase().includes(keyword)),
  })).filter(({ channels }) => channels.length > 0), [keyword]);
  const watchedError = error || (current?.status === 'error' ? current.error ?? PLAYER_STATUS.error
    : active?.channel && current?.status === 'ended' ? '直播线路已断开。' : '');
  const state = watchedError ? '连接失败' : active?.engine === 'chromium' ? nativeState
    : active?.recovering && (!current || current.status === 'loading' || current.pausedForCache) ? '正在恢复直播'
    : current?.pausedForCache && current.status !== 'paused' ? '正在缓冲'
    : current ? PLAYER_STATUS[current.status] : active ? '正在连接' : '';

  const save = (next: LiveStream[]) => {
    const limited = next.slice(0, MAX_LIVE_STREAMS);
    setStreams(limited);
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(limited)); }
    catch { setNotice('当前窗口无法保存频道。'); }
  };
  const start = useCallback(async (
    stream: LiveStream,
    channel?: LiveChannel,
    line = 0,
    remaining = Math.max(1, (channel?.urls.length ?? 1) - 1),
    recovering = false,
  ) => {
    const playbackEngine = channel && desktop ? 'mpv' : engine;
    const attempt = ++request.current;
    if (active?.engine === 'mpv' || playbackEngine === 'chromium') onStop();
    const id = 'live:' + crypto.randomUUID();
    setError('');
    setNativeState('正在连接');
    setActive({ ...stream, id, engine: playbackEngine, channel, line, remaining, recovering });
    if (playbackEngine === 'chromium') {
      setBusy(false);
      return;
    }
    setBusy(true);
    try { await onStart({ ...stream, id }); }
    catch (problem) {
      if (attempt === request.current) setError(problem instanceof Error ? problem.message : '连接直播源失败。');
    } finally {
      if (attempt === request.current) setBusy(false);
    }
  }, [active?.engine, desktop, engine, onStart, onStop]);

  const playChannel = useCallback((channel: LiveChannel, line = 0) => {
    const url = channel.urls[line];
    if (url) void start({ name: channel.name, url }, channel, line);
  }, [start]);

  useEffect(() => {
    if (!active || active.engine !== 'mpv' || watchedError) return;
    const attempt = request.current;
    let openedAt = performance.now();
    let lastSample = openedAt;
    let lastAdvance = openedAt;
    let lastPosition: number | undefined;
    let outputStarted = false;
    let rebuffering = false;
    let recentBuffers: { start: number; elapsed: number }[] = [];

    const watchdog = window.setInterval(() => {
      if (attempt !== request.current) return;
      const player = latest.current;
      if (player?.status === 'ended' || player?.status === 'error') return;
      const now = performance.now();
      const elapsed = now - lastSample;
      lastSample = now;
      if (player?.status === 'paused' || elapsed > 3000) {
        lastAdvance = now;
        if (!outputStarted) openedAt = now;
        rebuffering = false;
        recentBuffers = [];
        return;
      }

      if (player?.status === 'playing' && !player.pausedForCache && player.position !== lastPosition) {
        if (lastPosition !== undefined) outputStarted = true;
        lastPosition = player.position;
        lastAdvance = now;
      }

      const waiting = outputStarted && player?.pausedForCache === true;
      if (waiting && !rebuffering) recentBuffers.push({ start: now, elapsed: 0 });
      if (waiting && rebuffering) {
        const buffer = recentBuffers.at(-1);
        if (buffer) buffer.elapsed += elapsed;
      }
      rebuffering = waiting;
      recentBuffers = recentBuffers.filter(({ start }) => start >= now - REBUFFER_WINDOW_MS);
      const repeatedStalls = active.remaining > 0 && recentBuffers.length >= 2
        && recentBuffers.reduce((total, buffer) => total + buffer.elapsed, 0) >= REBUFFER_LIMIT_MS;

      const timeout = now - (outputStarted ? lastAdvance : openedAt) >= (outputStarted ? LIVE_STALL_MS : LIVE_CONNECT_MS);
      if (!timeout && !repeatedStalls) return;
      window.clearInterval(watchdog);
      onStop();
      setError(outputStarted ? '直播数据长时间未能稳定送达。' : '直播线路连接超时。');
    }, 1000);

    return () => window.clearInterval(watchdog);
  }, [active, onStop, watchedError]);

  useEffect(() => {
    if (!watchedError || !active || active.engine !== 'mpv' || active.remaining <= 0) return;
    const channel = active.channel;
    const nextLine = channel ? (active.line + 1) % channel.urls.length : 0;
    const url = channel?.urls[nextLine] ?? active.url;
    void start({ name: active.name, url }, channel, nextLine, active.remaining - 1, true);
  }, [active, start, watchedError]);
  const retry = () => {
    if (!active) return;
    if (active.channel) void playChannel(active.channel);
    else void start(active);
  };

  const stop = () => {
    ++request.current;
    onStop();
    setActive(null);
    setError('');
    setBusy(false);
  };
  const add = (event: FormEvent) => {
    event.preventDefault();
    const url = normalizeLiveUrl(address);
    if (!url) { setNotice('请输入有效的 HTTP 或 HTTPS 直播直链。'); return; }
    const stream = { name: name.trim().slice(0, 80) || new URL(url).hostname, url };
    save([stream, ...streams.filter((entry) => entry.url !== url)]);
    setNotice('');
    setAddress('');
    setName('');
    void start(stream);
  };

  return <section className="live-page" aria-labelledby="live-heading">
    <header className="live-header">
      <div className="live-header__title"><span className="live-beacon"><Icon name="broadcast" /></span><h1 id="live-heading">电视直播</h1></div>
      <label className="live-engine"><span>直链播放内核</span>
        <select className="select" value={engine} onChange={(event) => setEngine(event.currentTarget.value as StreamEngine)}>
          {desktop ? <option value="mpv">内置 mpv · HLS / 网络流</option> : null}
          <option value="chromium">内置 Chromium · MP4 / WebM</option>
        </select>
      </label>
    </header>
    <div className="live-layout">
      <div className="live-screen">
        <div className="live-screen__heading">
          <strong>{active?.name ?? '直播画面'}</strong>
          {state ? <span className="live-screen__state" role="status">{state}</span> : null}
          {selectedChannel && selectedChannel.urls.length > 1 ? <button type="button" className="btn btn--ghost btn--sm"
            title="切换直播线路" onClick={() => void playChannel(selectedChannel, (line + 1) % selectedChannel.urls.length)}>
            线路 {line + 1} / {selectedChannel.urls.length} · 切换
          </button> : null}
          {active && !watchedError && (active.engine === 'chromium' || !current || current.status === 'loading')
            ? <button type="button" className="btn btn--ghost btn--sm" onClick={stop}>停止</button> : null}
        </div>
        {active?.engine === 'mpv' ? <>
          <InlineVideo player={current} opening={busy} error={watchedError || null} onRetry={retry} />
          {current && !watchedError ? <PlayerControls key={active.id} player={current} playerCmd={playerCmd} onStop={stop} live /> : null}
        </> : active ? (
          <div className="live-native">
            <video ref={videoRef} key={active.id} src={active.url} controls autoPlay playsInline aria-label={active.name}
              onPlaying={() => setNativeState('正在播放')} onPause={() => setNativeState('已暂停')}
              onWaiting={() => setNativeState('正在缓冲')} onEnded={() => setNativeState('播放结束')}
              onError={() => setError(desktop ? 'Chromium 无法解码此地址，可切换到 mpv 重试。' : '此地址无法在 Chromium 播放。')} />
            {watchedError ? <p className="error" role="alert">{watchedError}</p> : null}
          </div>
        ) : <div className="live-placeholder">
          <span className="live-placeholder__orb"><Icon name="broadcast" /></span>
          <strong>选择频道，或播放直播直链</strong>
        </div>}
        {watchedError && active ? <div className="live-retry">
          <button className="btn btn--ghost btn--sm" onClick={retry}>重新连接</button>
          <button className="btn btn--ghost btn--sm" onClick={stop}>停止</button>
        </div> : null}
        <form className="live-input" onSubmit={add}>
          <label className="live-input__name"><span>频道名</span><input className="input" maxLength={80} value={name} onChange={(event) => setName(event.target.value)} placeholder="可选" /></label>
          <label className="live-input__url"><span>播放直链</span><input className="input" value={address} maxLength={4096} onChange={(event) => setAddress(event.target.value)} placeholder="https://…/index.m3u8" required /></label>
          <button className="btn btn--primary"><Icon name="play" /> 保存并播放</button>
          {notice ? <small role="status">{notice}</small> : null}
        </form>
      </div>
      <aside className="live-channels" aria-label="频道列表">
        <div className="live-channels__header">
          <input className="input" type="search" aria-label="搜索频道" placeholder="搜索频道…" value={query} onChange={(event) => setQuery(event.target.value)} />
          <button className="btn btn--ghost btn--sm" onClick={() => fileInput.current?.click()}>导入 M3U</button>
          <input ref={fileInput} hidden type="file" accept=".m3u,.m3u8" onChange={async (event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (!file) return;
            if (file.size > 1024 * 1024) { setNotice('播放列表大小上限为 1 MB。'); return; }
            try {
              const imported = parseLivePlaylist(await file.text());
              if (!imported.length) { setNotice('列表里没有可用的 HTTP / HTTPS 频道。'); return; }
              const all = new Map([...streams, ...imported].map((entry) => [entry.url, entry]));
              save([...all.values()]);
              setNotice('播放列表已导入。');
            } catch {
              setNotice('读取播放列表失败。');
            }
          }} />
        </div>
        {savedMatches.length ? <div className="live-channels__group"><h2>我的频道</h2>
          {savedMatches.map((stream) => <div className="live-channel live-channel--saved" key={stream.url} data-current={active?.url === stream.url}>
            <button type="button" className="live-channel__play" onClick={() => void start(stream)}>
              <Icon name="play" /><span>{stream.name}</span>
            </button>
            <button type="button" className="btn btn--icon" title="移除频道" aria-label={'移除 ' + stream.name}
              onClick={() => save(streams.filter((entry) => entry.url !== stream.url))}><Icon name="close" /></button>
          </div>)}
        </div> : null}
        {!desktop ? <p className="live-channels__hint">预置直播频道由 Windows 版内置 mpv 播放。</p> : null}
        {channelGroups.map(({ title, channels }) => <div className="live-channels__group" key={title}><h2>{title}</h2>
          {channels.map((channel) => (
            <button type="button" className="live-channel live-channel--preset" key={channel.name}
              disabled={!desktop} aria-current={active?.channel === channel ? 'true' : undefined}
              data-current={active?.channel === channel} onClick={() => void playChannel(channel)}>
              <span className="live-channel__mark"><Icon name="broadcast" /></span>
              <span className="live-channel__name">{channel.name}{channel.subtitle ? <small>{channel.subtitle}</small> : null}</span>
              <span className="live-channel__action"><Icon name="play" /></span>
            </button>
          ))}
        </div>)}
        {query.trim() && !channelGroups.length && !savedMatches.length
          ? <p className="live-channels__hint" role="status">没有匹配的频道</p> : null}
      </aside>
    </div>
  </section>;
}

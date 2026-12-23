import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { IPC } from '../shared/ipc-contract';
import { VIDEO_ENHANCEMENT_MODES, type PlayerState } from '../shared/types';
import { Icon, type IconName } from './ui';

export type PlayerCommand = (command: string, value?: number | string) => Promise<boolean>;

export const PLAYER_STATUS: Record<PlayerState['status'], string> = {
  idle: '空闲', resolving: '正在获取播放地址', loading: '正在加载', playing: '正在播放',
  paused: '已暂停', ended: '播放结束', error: '播放错误',
};

export function fmtTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const s = Math.floor(sec % 60);
  const m = Math.floor((sec / 60) % 60);
  const h = Math.floor(sec / 3600);
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? h + ':' + pad(m) + ':' + pad(s) : pad(m) + ':' + pad(s);
}

type AdjacentEpisode = { title: string; play: () => void };

function ControlButton({ icon, label, shortcut, pressed, primary, disabled, onClick }: {
  icon: IconName;
  label: string;
  shortcut?: string;
  pressed?: boolean;
  primary?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return <button className={'btn btn--icon deck-control' + (primary ? ' btn--play' : '')} type="button"
    aria-label={label} title={label} aria-keyshortcuts={shortcut} aria-pressed={pressed} disabled={disabled} onClick={onClick}>
    <Icon name={icon} />
  </button>;
}

function Timeline({ player, seek, live }: { player: PlayerState; seek: (position: number) => void; live: boolean }) {
  const [hover, setHover] = useState<number | null>(null);
  const [draft, setDraft] = useState<number | null>(null);
  const scrubbing = useRef(false);
  const duration = !live && Number.isFinite(player.duration) ? Math.max(0, player.duration) : 0;
  const position = Math.max(0, Math.min(draft ?? player.position, duration));
  const running = player.status === 'playing' || player.status === 'paused';
  const active = running && duration > 0;
  const percent = (time: number) => duration ? Math.max(0, Math.min(100, time / duration * 100)) : 0;
  const start = player.loopStart;
  const end = player.loopEnd;
  const preview = draft !== null ? percent(draft) : hover;
  const reset = () => {
    scrubbing.current = false;
    setDraft(null);
  };
  return <div className="player__timeline">
    <span className="player__time player__time--current">{fmtTime(player.position)}</span>
    <div className="deck-scrubber" style={{ '--deck-progress': percent(position) + '%' } as CSSProperties}>
      <div className="deck-scrubber__track" aria-hidden="true">
        <div className="deck-scrubber__fill" />
        {start !== null && end !== null && duration ? <span className="deck-scrubber__loop"
          style={{ left: percent(start) + '%', width: (percent(end) - percent(start)) + '%' }} /> : null}
        {duration ? (player.chapters ?? []).map((chapter, index) => (
          <span className="deck-scrubber__chapter" key={index} style={{ left: percent(chapter.start) + '%' }} />
        )) : null}
        {duration ? [start, end].map((point, index) => point === null ? null : (
          <span className="deck-scrubber__point" key={index} style={{ left: percent(point) + '%' }}>{index === 0 ? 'A' : 'B'}</span>
        )) : null}
      </div>
      {active && preview !== null ? <span className="deck-scrubber__preview" aria-hidden="true"
        style={{ left: 'clamp(28px, ' + preview + '%, 100% - 28px)' }}>{fmtTime(preview / 100 * duration)}</span> : null}
      <input className="deck-scrubber__input" type="range" min={0} max={duration || 1} step={0.1} value={position}
        disabled={!active} aria-label="播放进度" aria-valuetext={fmtTime(position) + ' / ' + fmtTime(duration)}
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0) return;
          scrubbing.current = true;
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (!active || event.pointerType !== 'mouse') return;
          const bounds = event.currentTarget.getBoundingClientRect();
          setHover(Math.min(100, Math.max(0, (event.clientX - bounds.left) / bounds.width * 100)));
        }}
        onPointerLeave={() => setHover(null)}
        onPointerUp={(event) => {
          if (!scrubbing.current) return;
          seek(event.currentTarget.valueAsNumber);
          reset();
        }}
        onPointerCancel={reset} onLostPointerCapture={reset}
        onChange={(event) => {
          const value = event.currentTarget.valueAsNumber;
          if (scrubbing.current) setDraft(value);
          else seek(value);
        }} />
    </div>
    <span className="player__time">{live ? '直播' : fmtTime(duration)}</span>
  </div>;
}

function parseTime(input: string): number | null {
  const fields = input.trim().split(':');
  if (fields.length > 3 || fields.some((field) => !/^\d+(\.\d+)?$/.test(field))) return null;
  if (fields.length > 1 && fields.slice(1).some((field) => Number(field) >= 60)) return null;
  const seconds = fields.reduce((total, field) => total * 60 + Number(field), 0);
  return Number.isFinite(seconds) ? seconds : null;
}

function PlaybackTools({ player, run, id, enabled, live }: {
  player: PlayerState;
  run: (command: string, value?: number | string, report?: boolean) => void;
  id: string;
  enabled: boolean;
  live: boolean;
}) {
  const [time, setTime] = useState('');
  const [timeError, setTimeError] = useState(false);
  const timed = enabled && !live && player.duration > 0;
  const canEnd = timed && player.loopStart !== null && player.position > player.loopStart + 0.05;
  const audios = player.tracks.filter((track) => track.type === 'audio');
  const subtitles = player.tracks.filter((track) => track.type === 'sub');
  const chapters = player.chapters ?? [];
  const jump = (event: FormEvent) => {
    event.preventDefault();
    const seconds = parseTime(time);
    if (seconds === null || seconds > player.duration) {
      setTimeError(true);
      return;
    }
    setTimeError(false);
    run('seek', seconds, true);
  };

  return <div id={id} className="deck-tools" aria-label="高级播放调校">
    {!live ? <div className="deck-tools__block">
      <h2><Icon name="repeat" /> 片段循环</h2>
      <div className="deck-tools__row">
        <button type="button" className="btn btn--ghost btn--sm" disabled={!timed}
          onClick={() => run('loop-start', player.position, true)}>{player.loopStart === null ? '设为 A 点' : 'A · ' + fmtTime(player.loopStart)}</button>
        <button type="button" className="btn btn--ghost btn--sm" disabled={!canEnd}
          onClick={() => run('loop-end', player.position, true)}>{player.loopEnd === null ? '设为 B 点' : 'B · ' + fmtTime(player.loopEnd)}</button>
        <button type="button" className="btn btn--ghost btn--sm" disabled={!enabled || (player.loopStart === null && player.loopEnd === null)}
          onClick={() => run('loop-clear', undefined, true)}>清除</button>
      </div>
      <small>{player.loopEnd !== null ? '循环播放 A 到 B' : '选定起点，再前往结束位置设 B 点。'}</small>
    </div> : null}
    <div className="deck-tools__block">
      <h2><Icon name="frameNext" /> 定位与逐帧</h2>
      <form className="deck-tools__row" onSubmit={jump}>
        <input className="input" aria-label="跳转时间" aria-invalid={timeError} placeholder="分:秒" value={time} disabled={!timed}
          onChange={(event) => { setTime(event.target.value); setTimeError(false); }} />
        <button className="btn btn--ghost btn--sm" disabled={!timed || !time.trim()}>跳转</button>
        <ControlButton icon="frameBack" label="上一帧" disabled={!enabled} onClick={() => run('frame-back', undefined, true)} />
        <ControlButton icon="frameNext" label="下一帧" disabled={!enabled} onClick={() => run('frame-next', undefined, true)} />
      </form>
      {timeError ? <small role="alert">请输入视频时长内的时间，例如 01:25。</small> : null}
      {chapters.length ? <label className="deck-field">
        <span>章节</span>
        <select className="select" value="" disabled={!timed} onChange={(event) => run('seek', Number(event.currentTarget.value), true)}>
          <option value="" disabled>选择章节</option>
          {chapters.map(({ start, title }, index) => <option key={index} value={start}>{fmtTime(start)} · {title}</option>)}
        </select>
      </label> : null}
    </div>
    <div className="deck-tools__block">
      <h2><Icon name="sliders" /> 画面与轨道</h2>
      <label className="deck-field">
        <span>画面适配</span>
        <select className="select" disabled={!enabled} value={player.fillVideo ? 'fill' : 'fit'}
          onChange={(event) => run('video-fill', event.currentTarget.value, true)}>
          <option value="fit">{live && player.fullscreen ? '适应大小' : '完整画面'}</option>
          <option value="fill">裁边填满</option>
        </select>
      </label>
      {audios.length ? <label className="deck-field">
        <span>音轨</span>
        <select className="select" disabled={!enabled} value={player.activeAudioId ?? audios.find((track) => track.selected)?.id ?? ''}
          onChange={(event) => run('audio', Number(event.currentTarget.value), true)}>
          <option disabled value="">选择音轨</option>
          {audios.map((track) => <option key={track.id} value={track.id}>{track.title}</option>)}
        </select>
      </label> : null}
      {subtitles.length ? <label className="deck-field">
        <span>字幕</span>
        <select className="select" disabled={!enabled} value={player.activeSubId ?? 'no'}
          onChange={(event) => run('subtitle', event.currentTarget.value, true)}>
          <option value="no">关闭字幕</option>
          {subtitles.map((track) => <option key={track.id} value={track.id}>{track.title}</option>)}
        </select>
      </label> : null}
    </div>
  </div>;
}

const speeds = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const enhancementLabels = { '1080p': '输出 · 1080p', auto: '输出 · 自动', '2k': '输出 · 2K', '4k': '输出 · 4K', off: '原画' };

export function PlayerControls({ player, playerCmd, onStop, media, onRestart, previous, next, live = false, onOpenSettings }: {
  player: PlayerState;
  playerCmd: PlayerCommand;
  onStop: () => void;
  media?: { title: string; episode: string | null };
  onRestart?: () => void;
  previous?: AdjacentEpisode;
  next?: AdjacentEpisode;
  live?: boolean;
  onOpenSettings?: () => void;
}) {
  const [tools, setTools] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [fullscreenControlsVisible, setFullscreenControlsVisible] = useState(false);
  const controls = useRef<HTMLElement>(null);
  const hideTimer = useRef<number | undefined>(undefined);

  useLayoutEffect(() => {
    const panel = controls.current;
    if (!window.nebula?.inlineVideo || !player.fullscreen || !fullscreenControlsVisible || !panel) return;

    let lastTop: number | undefined;
    const update = () => {
      const top = Math.max(0, panel.getBoundingClientRect().top);
      if (top === lastTop) return;
      lastTop = top;
      void window.nebula.invoke(IPC.playSurfaceOverlay, top).catch(() => undefined);
    };
    const observer = new ResizeObserver(update);
    observer.observe(panel);
    window.addEventListener('resize', update);
    update();
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', update);
      void window.nebula.invoke(IPC.playSurfaceOverlay, null).catch(() => undefined);
    };
  }, [player.fullscreen, fullscreenControlsVisible]);
  const toolId = useId();

  const scheduleHide = useCallback((delay = 1000) => {
    if (!player.fullscreen) return;
    window.clearTimeout(hideTimer.current);
    const hide = () => {
      const panel = controls.current;
      if (panel?.querySelector(':active, select:open')) {
        hideTimer.current = window.setTimeout(hide, 250);
        return;
      }
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && panel?.contains(focused)) focused.blur();
      setFullscreenControlsVisible(false);
    };
    hideTimer.current = window.setTimeout(hide, delay);
  }, [player.fullscreen]);

  const showControls = (delay: number) => {
    if (!player.fullscreen) return;
    setFullscreenControlsVisible(true);
    scheduleHide(delay);
  };

  const browseDelay = tools ? 6000 : 2200;
  useEffect(() => {
    if (!player.fullscreen) {
      setFullscreenControlsVisible(false);
      return;
    }
    const pointer = window.nebula.on<number | null>(IPC.evPlaybackPointer, (distance) => {
      const panel = controls.current;
      if (!panel) return;
      const visible = panel.dataset.fullscreenControlsVisible === 'true';
      if (distance !== null && distance <= (visible ? panel.offsetHeight : Math.min(100, panel.offsetHeight))) {
        setFullscreenControlsVisible(true);
        scheduleHide(browseDelay);
      } else {
        scheduleHide(visible ? 140 : 0);
      }
    });
    const nativeCommand = window.nebula.on(IPC.evPlaybackInteraction, () => scheduleHide());
    return () => { pointer(); nativeCommand(); };
  }, [player.fullscreen, browseDelay, scheduleHide]);

  useEffect(() => () => window.clearTimeout(hideTimer.current), [player.fullscreen]);
  const active = player.status === 'playing' || player.status === 'paused';
  const vodSwitch = player.vodSwitch;
  const stateLabel = vodSwitch?.phase === 'switching' ? (vodSwitch.automatic ? '正在自动换源' : '正在切换片源')
    : player.status === 'error' ? player.error ?? PLAYER_STATUS.error
    : player.pausedForCache ? '正在缓冲' : PLAYER_STATUS[player.status];
  const paused = player.status !== 'playing';
  const enhancement = player.videoEnhancement;
  const sourceSize = enhancement?.source;
  const outputSize = enhancement?.output;
  const repairSource = player.vodSourceId?.startsWith('repair:');
  const pictureLabel = enhancement?.engine === 'anime4k' ? 'Anime4K 输出' : '缩放输出';
  const run = (command: string, value?: number | string, report = false) => {
    if (report) setFeedback('');
    void playerCmd(command, value).then((handled) => {
      if (!handled && report) setFeedback('当前视频无法执行这项操作。');
    }).finally(() => scheduleHide());
  };
  const vodQuality = player.vodQuality;
  const qualityStatus = vodQuality?.phase === 'searching' ? ' · 正在查找高清源' :
    vodQuality?.phase === 'ready' ? ' · 原生 ' + vodQuality.resolution + ' 可切换' :
    vodQuality?.phase === 'upgraded' ? ' · 高清源 ' + vodQuality.name + ' ' + vodQuality.resolution : '';
  const speedOptions = speeds.includes(player.speed) ? speeds : [...speeds, player.speed].sort((a, b) => a - b);

  return <section ref={controls} className="player" aria-label="播放控制"
    data-fullscreen-controls-visible={fullscreenControlsVisible}
    onPointerMove={() => showControls(browseDelay)}
    onPointerUpCapture={() => scheduleHide()}
    onClickCapture={() => scheduleHide()}
    onChangeCapture={() => scheduleHide()}
    onSubmitCapture={() => scheduleHide()}
    onKeyUpCapture={() => scheduleHide()}
    onFocusCapture={(event) => {
      if (event.target.matches(':focus-visible')) showControls(browseDelay);
    }}
    data-playing={player.status === 'playing' && !player.pausedForCache}>
    <div className="player__info">
        <span className="deck-meter" aria-hidden="true"><i /><i /><i /><i /></span>
        <div className="player__identity">
          <div className="player__title" title={media?.title ?? player.title ?? undefined}>{media?.title ?? player.title ?? '未知'}</div>
          <div className="player__sub">{media?.episode ? media.episode + ' · ' : ''}{stateLabel}
            {sourceSize ? (repairSource ? ' · AI 修复文件 ' : ' · 片源 ') + sourceSize.width + '×' + sourceSize.height : ''}
            {outputSize ? ' · ' + pictureLabel + ' ' + outputSize.width + '×' + outputSize.height : ''}
            {qualityStatus}
          </div>
        </div>
    </div>
    <Timeline player={player} live={live} seek={(position) => run('seek', position)} />
    <div className="deck-console">
      <div className="player__controls deck-transport">
        {previous ? <ControlButton icon="previous" label={'上一集 · ' + previous.title} onClick={previous.play} /> : null}
        <ControlButton icon="rewind" label="后退 10 秒" shortcut="ArrowLeft" onClick={() => run('seek-relative', -10)} disabled={!active || live} />
        <ControlButton primary icon={paused ? 'play' : 'pause'} label={onRestart ? '重新播放' : paused ? '播放' : '暂停'}
          shortcut="Space K" disabled={!active && !onRestart} onClick={onRestart ?? (() => run('toggle-pause'))} />
        <ControlButton icon="skip" label="前进 10 秒" shortcut="ArrowRight" onClick={() => run('seek-relative', 10)} disabled={!active || live} />
        {next ? <ControlButton icon="next" label={'下一集 · ' + next.title} onClick={next.play} /> : null}
      </div>
      <div className="player__controls deck-utilities">
        <div className="deck-volume">
          <ControlButton icon={player.muted ? 'mute' : 'volume'} label={player.muted ? '取消静音' : '静音'} shortcut="M"
            pressed={player.muted} onClick={() => run('mute')} disabled={!active} />
          <input className="slider slider--vol" aria-label="音量" type="range" min={0} max={150} value={player.volume}
            disabled={!active} onChange={(event) => run('volume', event.target.valueAsNumber)} />
        </div>
        <select className="select deck-speed" aria-label="播放倍速" value={player.speed} disabled={!active}
          onChange={(event) => run('speed', Number(event.currentTarget.value))}>
          {speedOptions.map((value) => <option key={value} value={value}>{value}×</option>)}
        </select>
        {enhancement ? <select className="select deck-enhancement" aria-label="画质增强" value={enhancement.mode} disabled={!active}
          onChange={(event) => run('video-enhancement', event.currentTarget.value, true)}>
          {VIDEO_ENHANCEMENT_MODES.map((mode) => <option key={mode} value={mode}>{enhancementLabels[mode]}</option>)}
        </select> : null}
        {onOpenSettings ? <button type="button" className="btn btn--ghost btn--sm deck-tools-toggle" onClick={onOpenSettings}><Icon name="link" /> 片源与刮削</button> : null}
        <button className="btn btn--ghost btn--sm deck-tools-toggle" type="button" aria-expanded={tools}
          aria-controls={tools ? toolId : undefined}
          onClick={() => { setTools(!tools); scheduleHide(tools ? 1000 : 6000); }}>
          <Icon name="sliders" /> 调校
        </button>
        <ControlButton icon={player.fullscreen ? 'shrink' : 'fullscreen'} label={player.fullscreen ? '退出全屏' : '全屏'}
          shortcut={player.fullscreen ? 'Enter F Escape' : 'Enter F'} onClick={() => run('fullscreen')} />
        <ControlButton icon="close" label="停止播放" onClick={onStop} />
      </div>
    </div>
    {feedback || enhancement?.error ? <p className="deck-feedback" role="status">{feedback || enhancement?.error}</p> : null}
    {vodSwitch ? <p className="deck-source-status" role="status">
      {vodSwitch.phase === 'switching' ? (vodSwitch.name ? '正在尝试 ' + vodSwitch.name + '…' : '正在查找备用片源…')
        : vodSwitch.phase === 'exhausted' ? '没有可自动切换的线路，可在「设置 → 片源与刮削」中手动重试。'
        : (vodSwitch.automatic ? '已自动切换到 ' : '已切换到 ') + vodSwitch.name}
    </p> : null}
    {tools ? <PlaybackTools player={player} run={run} enabled={active} id={toolId} live={live} /> : null}
  </section>;
}

import { spawn, type ChildProcess } from 'node:child_process';
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PLAYBACK_SHORTCUTS } from '../../shared/playback-shortcuts';
import type { PlaybackChapter, PlaybackTarget, PlayerState, TrackInfo, VideoEnhancementEngine, VideoEnhancementMode } from '../../shared/types';
import { enhancementDimensions, mpvAnime4kFilter, mpvVideoEnhancementFilter, readMpvVideoDimensions, VIDEO_ENHANCEMENT_FILTER } from './enhancement';
import type { VideoDimensions } from '../sources/stream-quality';

export interface MpvOptions {
  mpvPath: string;
  /** 目标窗口句柄（十进制字符串）；给出时用 --wid 嵌入 */
  wid?: string | null;
  hardwareDecode: boolean;
  autoEnhancement?: () => '2k' | '4k';
  anime4kShader?: () => string | undefined;
  /** 附加命令行参数：测试用 --vo=null 静默解码，用户也可自定义 */
  extraArgs?: string[];
}

const INITIAL_STATE: PlayerState = {
  status: 'idle',
  itemId: null,
  title: null,
  position: 0,
  duration: 0,
  volume: 100,
  muted: false,
  speed: 1,
  pausedForCache: false,
  fullscreen: false,
  mode: 'embedded',
  mpvAvailable: true,
  mpvPath: null,
  error: null,
  tracks: [],
  activeAudioId: null,
  activeSubId: null,
  chapters: [],
  loopStart: null,
  loopEnd: null,
  fillVideo: false,
};

const OBSERVED = ['pause', 'time-pos', 'duration', 'volume', 'mute', 'speed', 'track-list', 'fullscreen', 'aid', 'sid', 'chapter-list', 'ab-loop-a', 'ab-loop-b', 'panscan', 'paused-for-cache', 'video-dec-params', 'video-out-params'];

// Options on loadfile are scoped to this stream and are restored on the next file.
const LIVE_OPTIONS = {
  cache: 'yes',
  'cache-pause': 'yes',
  'cache-pause-initial': 'yes',
  'cache-pause-wait': '5',
  'cache-secs': '25',
  'demuxer-max-bytes': '64MiB',
  'demuxer-max-back-bytes': '8MiB',
  'network-timeout': '8',
  'demuxer-lavf-o': 'live_start_index=-5',
  'hls-bitrate': '4500000',
  'video-sync': 'audio',
  'speed': '1',
  'pause': 'no',
};
const LIVE_POSITION_EVENT_MS = 250;

const CLICK_INTERVAL_MS = 300;
const CONTROL_MESSAGE = 'nebula-playback-input';

export class MpvController extends EventEmitter {
  private state: PlayerState = { ...INITIAL_STATE };
  private proc: ChildProcess | null = null;
  private sock: Socket | null = null;
  private buffer = '';
  private reqId = 0;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private starting: Promise<void> | null = null;
  private stopping = false;
  private paused = false;
  private windowedPanscan = 0;
  private fullscreenPanscan = 1;
  private liveFullscreenPanscan = 0;
  private livePositionSentAt = 0;
  private pendingClick: NodeJS.Timeout | null = null;
  private pendingSubtitles: string[] = [];
  private lastTarget: PlaybackTarget | null = null;
  private decodedVideo: VideoDimensions | null = null;
  private observedVideoOutput: VideoDimensions | null = null;
  private expectedEnhancement: VideoDimensions | null = null;
  private enhancementFilter: string | null = null;
  private anime4kUnavailable = false;
  private enhancementWatch: NodeJS.Timeout | undefined;
  private enhancementWork = Promise.resolve();
  private enhancementRevision = 0;
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(private readonly opts: MpvOptions) {
    super();
    this.state.mpvPath = opts.mpvPath;
  }

  getState(): PlayerState {
    return { ...this.state, tracks: [...this.state.tracks], chapters: [...this.state.chapters] };
  }

  private patch(p: Partial<PlayerState>): void {
    this.state = { ...this.state, ...p };
    this.emit('state', this.getState());
  }

  private get running(): boolean {
    return this.proc !== null && !this.proc.killed;
  }

  async ensureStarted(): Promise<void> {
    if (this.sock) return;
    if (this.starting) return this.starting;
    this.starting = this.doStart().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async doStart(): Promise<void> {
    const name = `nebula-mpv-${process.pid}-${randomBytes(4).toString('hex')}`;
    const pipePath = process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : join(tmpdir(), `${name}.sock`);
    const args = [
      `--input-ipc-server=${pipePath}`,
      '--idle=yes',
      '--no-terminal',
      '--keep-open=no',
      '--sub-auto=fuzzy',
      '--audio-file-auto=fuzzy',
      '--msg-level=all=warn',
      `--hwdec=${this.opts.hardwareDecode ? 'auto-safe' : 'no'}`,
    ];
    if (this.lastTarget?.live) {
      args.push('--volume=' + this.state.volume, '--mute=' + (this.state.muted ? 'yes' : 'no'));
    }
    if (this.opts.extraArgs?.length) args.push(...this.opts.extraArgs);
    // Keep the declared display aspect even if an mpv config or extra arguments request stretching.
    args.push('--keepaspect=yes', '--video-aspect-override=no', '--video-aspect-method=container',
      '--video-scale-x=1', '--video-scale-y=1', '--monitoraspect=0', '--monitorpixelaspect=1',
      '--video-zoom=0', '--video-unscaled=no');
    if (this.opts.wid) {
      args.push(`--wid=${this.opts.wid}`, "--osc=no", "--fullscreen=no", "--force-window=no", "--window-dragging=no",
        "--input-vo-keyboard=yes", "--input-cursor=yes", "--input-default-bindings=no", "--input-doubleclick-time=0");
    }

    this.stopping = false;
    this.anime4kUnavailable = false;
    const proc = spawn(this.opts.mpvPath, args, {
      windowsHide: Boolean(this.opts.wid),
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    this.proc = proc;

    let stderrTail = '';
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-2000);
    });
    proc.on('error', (err) => {
      this.patch({ status: 'error', error: `无法启动 mpv：${err.message}` });
    });
    proc.on('exit', (code) => {
      if (this.proc !== proc) return;
      this.clearPendingClick();
      this.proc = null;
      this.enhancementFilter = null;
      this.clearEnhancementWatch();
      this.sock?.destroy();
      this.sock = null;
      if (!this.stopping) {
        this.patch({
          status: code === 0 ? 'ended' : 'error',
          error: code === 0 ? null : `mpv 退出（code=${code}）${stderrTail ? `：${stderrTail.trim().split('\n').pop()}` : ''}`,
        });
      }
    });

    await this.connectWithRetry(proc, pipePath, 20);
  }

  private async connectWithRetry(proc: ChildProcess, pipePath: string, attempts: number): Promise<void> {
    let lastErr: Error | null = null;
    for (let i = 0; i < attempts; i += 1) {
      if (proc.exitCode !== null) {
        throw new Error(`mpv 提前退出（code=${proc.exitCode}）`);
      }
      try {
        await this.connectOnce(pipePath);
        const panscan = await this.send(['get_property', 'panscan'], 2000).catch(() => undefined);
        if (typeof panscan === 'number') this.windowedPanscan = panscan;
        if (this.state.fullscreen) await this.applyFrameMode().catch(() => undefined);
        await this.attachObservers();
        if (this.opts.wid) await this.bindEmbeddedControls();
        return;
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    throw new Error(`连接 mpv IPC 失败：${lastErr?.message ?? '未知原因'}`);
  }

  private connectOnce(pipePath: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const sock = connect(pipePath);
      const onError = (err: Error) => {
        sock.destroy();
        reject(err);
      };
      sock.once('error', onError);
      sock.once('connect', () => {
        sock.off('error', onError);
        sock.on('error', (err) => this.patch({ error: `mpv IPC 错误：${err.message}` }));
        sock.on('data', (chunk: Buffer) => this.onData(chunk));
        sock.on('close', () => {
          if (this.sock === sock) this.sock = null;
        });
        this.sock = sock;
        resolve();
      });
    });
  }

  private async attachObservers(): Promise<void> {
    for (const name of OBSERVED) {
      const id = 2;
      try {
        await this.send([`observe_property`, id + OBSERVED.indexOf(name), name], 3000);
      } catch {
        /* 单个属性观察失败不致命 */
      }
    }
    try {
      await this.send(['set_property', 'keep-open', 'no'], 2000);
    } catch {
      /* ignore */
    }
  }

  private async bindEmbeddedControls(): Promise<void> {
    const bindings = PLAYBACK_SHORTCUTS.flatMap(({ code, mpv, repeat }) => {
      const command = (repeat ? "repeatable " : "") + "script-message " + CONTROL_MESSAGE + " " + code;
      const letter = mpv.length === 1;
      return (letter ? [mpv, mpv.toUpperCase()] : [mpv]).map((key) => ["keybind", key, command]);
    });
    bindings.push(
      ["keybind", "MBTN_LEFT", "script-message " + CONTROL_MESSAGE + " click"],
      ["keybind", "WHEEL_UP", "script-message " + CONTROL_MESSAGE + " ArrowUp"],
      ["keybind", "WHEEL_DOWN", "script-message " + CONTROL_MESSAGE + " ArrowDown"],
    );
    await Promise.allSettled(bindings.map((binding) => this.send(binding, 2000)));
  }

  private clearPendingClick(): void {
    if (this.pendingClick) clearTimeout(this.pendingClick);
    this.pendingClick = null;
  }

  handleEmbeddedInput(code: unknown): void {
    if (!this.opts.wid || this.stopping || (this.state.status !== "playing" && this.state.status !== "paused")) return;
    if (code === "click") {
      if (this.pendingClick) {
        this.clearPendingClick();
        this.emit("shortcut", { command: "fullscreen" });
      } else {
        this.pendingClick = setTimeout(() => {
          this.pendingClick = null;
          if (this.state.status === "playing" || this.state.status === "paused") this.emit("shortcut", { command: "toggle-pause" });
        }, CLICK_INTERVAL_MS);
      }
      return;
    }
    const shortcut = PLAYBACK_SHORTCUTS.find((entry) => entry.code === code);
    if (shortcut) this.emit("shortcut", shortcut);
  }

  private onData(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8');
    let idx = this.buffer.indexOf('\n');
    while (idx >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (line) this.handleMessage(line);
      idx = this.buffer.indexOf('\n');
    }
  }

  private handleMessage(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const requestId = msg['request_id'];
    if (typeof requestId === 'number') {
      const waiter = this.pending.get(requestId);
      if (waiter) {
        this.pending.delete(requestId);
        const err = msg['error'];
        if (err === 'success' || err === undefined) waiter.resolve(msg['data']);
        else waiter.reject(new Error(String(err)));
      }
      return;
    }
    const event = msg['event'];
    if (typeof event !== 'string') return;

    switch (event) {
      case 'client-message': {
        const args = msg['args'];
        if (Array.isArray(args) && args[0] === CONTROL_MESSAGE) this.handleEmbeddedInput(args[1]);
        break;
      }
      case 'property-change': {
        const name = String(msg['name']);
        const data = msg['data'];
        if (name === 'time-pos' && typeof data === 'number') {
          if (!this.lastTarget?.live || Date.now() - this.livePositionSentAt >= LIVE_POSITION_EVENT_MS) {
            if (this.lastTarget?.live) this.livePositionSentAt = Date.now();
            this.patch({ position: data });
          } else {
            this.state.position = data;
          }
        } else if (name === 'duration' && typeof data === 'number') this.patch({ duration: data });
        else if (name === 'paused-for-cache' && typeof data === 'boolean') this.patch({ pausedForCache: data });
        else if (name === 'video-dec-params') {
          const dimensions = readMpvVideoDimensions(data);
          if (dimensions && (dimensions.width !== this.decodedVideo?.width || dimensions.height !== this.decodedVideo?.height)) {
            this.decodedVideo = dimensions;
            void this.updateEnhancement();
          }
        } else if (name === 'video-out-params') {
          this.observedVideoOutput = readMpvVideoDimensions(data);
          const videoEnhancement = this.state.videoEnhancement;
          const output = this.confirmedEnhancementOutput();
          if (videoEnhancement && videoEnhancement.output !== output) this.patch({ videoEnhancement: { ...videoEnhancement, output } });
          if (output) this.clearEnhancementWatch();
        } else if (name === 'pause' && typeof data === 'boolean') {
          this.paused = data;
          if (this.state.status === 'playing' || this.state.status === 'paused') {
            this.patch({ status: data ? 'paused' : 'playing' });
          }
        } else if (name === 'volume' && typeof data === 'number') this.patch({ volume: data });
        else if (name === 'mute' && typeof data === 'boolean') this.patch({ muted: data });
        else if (name === 'speed' && typeof data === 'number') this.patch({ speed: data });
        else if (name === 'fullscreen' && typeof data === 'boolean' && !this.opts.wid) this.updateFullscreen(data);
        else if (name === 'track-list' && Array.isArray(data)) this.patch({ tracks: toTracks(data) });
        else if (name === 'aid' && (typeof data === 'number' || data === null)) {
          this.patch({ activeAudioId: typeof data === 'number' ? data : null });
        } else if (name === 'sid') {
          this.patch({ activeSubId: typeof data === 'number' ? data : null });
        } else if (name === 'chapter-list') {
          this.patch({ chapters: Array.isArray(data) ? toChapters(data) : [] });
        } else if (name === 'ab-loop-a') {
          this.patch({ loopStart: readLoopPoint(data) });
        } else if (name === 'ab-loop-b') {
          this.patch({ loopEnd: readLoopPoint(data) });
        } else if (name === 'panscan' && typeof data === 'number') {
          this.patch({ fillVideo: data > 0 });
        }
        break;
      }
      case 'file-loaded': {
        this.patch({ status: this.paused ? 'paused' : 'playing', error: null });
        void this.applySubtitles();
        void this.updateEnhancement();
        break;
      }
      case 'end-file': {
        const reason = String(msg['reason'] ?? '');
        if (reason === 'eof') {
          this.patch({ status: 'ended', position: this.state.duration });
          this.emit('finished', this.state.itemId);
        } else if (reason === 'error') {
          this.patch({ status: 'error', error: '播放失败（解码或地址不可达）' });
        } else if (reason === 'stop' && this.state.status !== 'loading') {
          this.patch({ status: 'idle', itemId: null });
        }
        break;
      }
      default:
        break;
    }
  }

  private async applySubtitles(): Promise<void> {
    if (this.pendingSubtitles.length === 0) return;
    for (const sub of this.pendingSubtitles.splice(0)) {
      try {
        await this.send(['sub-add', sub, 'select'], 5000);
      } catch {
        /* 字幕加载失败不应影响播放 */
      }
    }
  }

  private send(command: unknown[], timeoutMs = 8000): Promise<unknown> {
    if (!this.sock) return Promise.reject(new Error('mpv IPC 未连接'));
    const id = ++this.reqId;
    const payload = `${JSON.stringify({ command, request_id: id })}\n`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`mpv 命令超时：${JSON.stringify(command)}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.sock!.write(payload, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  setProperty(name: string, value: unknown): Promise<unknown> {
    return this.send(['set_property', name, value]);
  }

  async play(target: PlaybackTarget, preserveStart = false): Promise<void> {
    await this.ensureStarted();
    this.clearPendingClick();
    if (this.lastTarget && (this.state.loopStart !== null || this.state.loopEnd !== null)) {
      await this.clearLoop();
    }
    ++this.enhancementRevision;
    this.clearEnhancementWatch();
    this.lastTarget = null;
    this.expectedEnhancement = null;
    await this.enhancementWork;
    await this.removeEnhancementFilter().catch(() => undefined);
    this.decodedVideo = null;
    this.observedVideoOutput = null;
    this.lastTarget = target;
    this.livePositionSentAt = 0;
    this.patch({ status: 'loading', itemId: target.itemId, title: target.title, error: null,
      position: target.startAt, duration: 0, chapters: [], pausedForCache: false,
      videoEnhancement: target.videoEnhancement ? { mode: target.videoEnhancement, source: null, output: null } : undefined });
    const headerField = Object.entries(target.headers)
      .map(([k, v]) => `${k}: ${v}`)
      .join(',');
    try {
      await this.setProperty('http-header-fields', headerField);
    } catch {
      /* 无请求头时忽略 */
    }
    this.pendingSubtitles = [...target.subtitles];
    try {
      await this.setProperty('start', preserveStart || target.startAt > 5 ? String(target.startAt) : '0');
      if (this.state.fullscreen) await this.applyFrameMode();
      const command = ['loadfile', target.url, 'replace'];
      const options = target.live ? LIVE_OPTIONS : {
        ...(target.hlsBitrate ? { 'hls-bitrate': String(target.hlsBitrate) } : {}),
        ...(target.videoEnhancement && this.opts.hardwareDecode ? { hwdec: 'auto-copy' } : {}),
      };
      await this.send(Object.keys(options).length ? [...command, -1, options] : command);
    } catch (err) {
      this.patch({ status: 'error', error: err instanceof Error ? err.message : String(err) });
    }
  }

  private async removeEnhancementFilter(): Promise<void> {
    if (!this.enhancementFilter) return;
    await this.send(['vf', 'remove', VIDEO_ENHANCEMENT_FILTER], 3000);
    this.enhancementFilter = null;
  }

  private async applyEnhancementFilter(filter: string | null): Promise<void> {
    if (filter === this.enhancementFilter) return;
    this.expectedEnhancement = null;
    await this.removeEnhancementFilter();
    if (filter) {
      await this.send(['vf', 'add', filter], 4000);
      this.enhancementFilter = filter;
    }
  }

  private clearEnhancementWatch(): void {
    clearTimeout(this.enhancementWatch);
    this.enhancementWatch = undefined;
  }

  private watchAnime4kOutput(revision: number): void {
    this.enhancementWatch = setTimeout(() => {
      this.enhancementWatch = undefined;
      if (revision !== this.enhancementRevision || this.confirmedEnhancementOutput()) return;
      // mpv can accept the filter command, then disable it when the GPU graph starts.
      this.anime4kUnavailable = true;
      void this.updateEnhancement();
    }, 3500);
    this.enhancementWatch.unref();
  }

  private confirmedEnhancementOutput(): VideoDimensions | null {
    const output = this.expectedEnhancement;
    return output && output.width === this.observedVideoOutput?.width && output.height === this.observedVideoOutput.height
      ? output : null;
  }

  async setVideoEnhancement(mode: VideoEnhancementMode): Promise<boolean> {
    if (!this.lastTarget?.videoEnhancement || !this.state.videoEnhancement) return false;
    this.lastTarget.videoEnhancement = mode;
    this.patch({ videoEnhancement: { ...this.state.videoEnhancement, mode, error: undefined } });
    await this.updateEnhancement();
    return true;
  }

  private updateEnhancement(): Promise<void> {
    const mode = this.lastTarget?.videoEnhancement;
    if (!mode || (this.state.status !== 'playing' && this.state.status !== 'paused')) return Promise.resolve();
    const revision = ++this.enhancementRevision;
    this.clearEnhancementWatch();
    const automatic = this.state.fullscreen ? this.opts.autoEnhancement?.() ?? '2k' : '2k';
    this.enhancementWork = this.enhancementWork.then(async () => {
      if (revision !== this.enhancementRevision || !this.sock) return;
      const source = this.decodedVideo ?? readMpvVideoDimensions(
        await this.send(['get_property', 'video-dec-params'], 2500).catch(() => null));
      if (!source || revision !== this.enhancementRevision) return;
      const output = mode === 'off' ? null : enhancementDimensions(source, mode === 'auto' ? automatic : mode, mode !== 'auto');
      let engine: VideoEnhancementEngine | undefined;
      try {
        if (output && output.width * output.height > source.width * source.height &&
            this.lastTarget?.anime4k && !this.anime4kUnavailable) {
          const shader = this.opts.anime4kShader?.();
          if (shader) {
            try {
              await this.applyEnhancementFilter(mpvAnime4kFilter(output, shader));
              engine = 'anime4k';
            } catch {
              this.anime4kUnavailable = true;
            }
          }
        }
        if (!engine) {
          await this.applyEnhancementFilter(output ? mpvVideoEnhancementFilter(output) : null);
          if (output) engine = 'standard';
        }
        if (revision === this.enhancementRevision) {
          this.expectedEnhancement = output;
          const confirmed = this.confirmedEnhancementOutput();
          this.patch({ videoEnhancement: { mode, engine, source, output: confirmed } });
          if (engine === 'anime4k' && !confirmed) this.watchAnime4kOutput(revision);
        }
      } catch {
        if (revision === this.enhancementRevision) {
          this.expectedEnhancement = null;
          this.patch({ videoEnhancement: { mode, source, output: null, error: '画质增强不可用，正在播放原画' } });
        }
      }
    });
    return this.enhancementWork;
  }

  async replaceSource(
    media: Pick<PlaybackTarget, 'url' | 'headers' | 'hlsBitrate'>,
    signal: AbortSignal,
    { startAt = this.state.position, restoreOnFailure = true }: { startAt?: number; restoreOnFailure?: boolean } = {},
  ): Promise<void> {
    const { status } = this.state;
    const canRestore = status === 'playing' || status === 'paused';
    if (!this.lastTarget || this.lastTarget.live || (!canRestore && status !== 'loading' && status !== 'error')) {
      throw new Error('当前视频未在播放');
    }
    const previous = { ...this.lastTarget, startAt: Math.max(0, startAt) };
    signal.throwIfAborted();
    await this.play({ ...previous, ...media, hlsBitrate: media.hlsBitrate }, true);
    if (await this.waitForReplacement(signal)) return;
    signal.throwIfAborted();
    if (!restoreOnFailure || !canRestore) {
      const error = '备用片源加载失败';
      this.patch({ status: 'error', error });
      throw new Error(error);
    }
    await this.play(previous, true);
    if (!await this.waitForReplacement(signal)) {
      signal.throwIfAborted();
      throw new Error('备用片源与原片源均无法重新加载');
    }
    throw new Error('备用片源加载失败，已恢复原片源');
  }

  private waitForReplacement(signal: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      const finish = (loaded: boolean) => {
        clearTimeout(timer);
        this.off('state', check);
        signal.removeEventListener('abort', abort);
        resolve(loaded);
      };
      const abort = () => finish(false);
      const check = () => {
        const { status } = this.state;
        if (signal.aborted) return finish(false);
        if (status === 'playing' || status === 'paused') finish(true);
        if (status === 'error' || status === 'idle' || status === 'ended') finish(false);
      };
      const timer = setTimeout(abort, 9_000);
      this.on('state', check);
      signal.addEventListener('abort', abort, { once: true });
      check();
    });
  }

  async togglePause(): Promise<void> {
    if (!this.sock) return;
    try {
      await this.send(['cycle', 'pause']);
    } catch {
      /* ignore */
    }
  }

  async seek(seconds: number, mode: 'absolute' | 'relative' = 'absolute'): Promise<void> {
    try {
      await this.send(['seek', seconds, mode === 'relative' ? 'relative+exact' : mode]);
    } catch {
      /* ignore */
    }
  }

  async setVolume(v: number): Promise<void> {
    try {
      await this.setProperty('volume', Math.max(0, Math.min(150, v)));
    } catch {
      /* ignore */
    }
  }

  async adjustVolume(delta: number): Promise<void> {
    try {
      await this.send(['add', 'volume', delta]);
    } catch {
      /* ignore */
    }
  }

  async toggleMute(): Promise<void> {
    try {
      await this.send(['cycle', 'mute']);
    } catch {
      /* ignore */
    }
  }

  async setSpeed(v: number): Promise<void> {
    try {
      await this.setProperty('speed', v);
    } catch {
      /* ignore */
    }
  }

  async setAudio(id: number): Promise<void> {
    try {
      await this.setProperty('aid', id);
    } catch {
      /* ignore */
    }
  }

  async setSubtitle(id: number | 'no'): Promise<void> {
    try {
      await this.setProperty('sid', id);
    } catch {
      /* ignore */
    }
  }

  async setLoopStart(position: number): Promise<boolean> {
    const at = this.loopPosition(position);
    if (at === null) return false;
    if (this.state.loopEnd !== null && this.state.loopEnd <= at) {
      await this.setProperty('ab-loop-b', 'no');
    }
    await this.setProperty('ab-loop-a', at);
    return true;
  }

  async setLoopEnd(position: number): Promise<boolean> {
    const at = this.loopPosition(position);
    if (at === null || this.state.loopStart === null || at <= this.state.loopStart) return false;
    await this.setProperty('ab-loop-b', at);
    return true;
  }

  private loopPosition(position: number): number | null {
    if (!Number.isFinite(position) || this.state.duration <= 0) return null;
    return Math.max(0, Math.min(position, this.state.duration));
  }

  async clearLoop(): Promise<void> {
    await this.setProperty('ab-loop-b', 'no');
    await this.setProperty('ab-loop-a', 'no');
  }

  async stepFrame(forward: boolean): Promise<void> {
    await this.send([forward ? 'frame-step' : 'frame-back-step']);
  }

  private async applyFrameMode(): Promise<void> {
    const { fullscreen } = this.state;
    const liveFullscreen = fullscreen && this.lastTarget?.live;
    const fullscreenPanscan = liveFullscreen ? this.liveFullscreenPanscan : this.fullscreenPanscan;
    const panscan = fullscreen ? fullscreenPanscan : this.windowedPanscan;
    await Promise.all([
      this.setProperty('video-unscaled', liveFullscreen && panscan === 0 ? 'downscale-big' : 'no'),
      this.setProperty('panscan', panscan),
    ]);
  }

  async fillFrame(fill: boolean): Promise<void> {
    const panscan = fill ? 1 : 0;
    if (!this.state.fullscreen) this.windowedPanscan = panscan;
    else if (this.lastTarget?.live) this.liveFullscreenPanscan = panscan;
    else this.fullscreenPanscan = panscan;
    await this.applyFrameMode();
  }

  async addSubtitle(path: string): Promise<void> {
    try {
      await this.send(['sub-add', path, 'select']);
    } catch {
      /* ignore */
    }
  }

  async toggleFullscreen(): Promise<void> {
    try {
      const fs = await this.send(['get_property', 'fullscreen']);
      await this.setProperty('fullscreen', !fs);
    } catch {
      /* ignore */
    }
  }

  private updateFullscreen(fullscreen: boolean): void {
    if (this.state.fullscreen === fullscreen) return;
    this.patch({ fullscreen });
    if (this.sock) void this.applyFrameMode().catch(() => undefined);
    void this.updateEnhancement();
  }

  setEmbeddedFullscreen(fullscreen: boolean): void {
    if (this.opts.wid) this.updateFullscreen(fullscreen);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    ++this.enhancementRevision;
    this.clearEnhancementWatch();
    this.lastTarget = null;
    this.decodedVideo = null;
    this.observedVideoOutput = null;
    this.expectedEnhancement = null;
    this.enhancementFilter = null;
    this.clearPendingClick();
    this.pendingSubtitles = [];
    if (this.sock) {
      try {
        await this.send(['quit'], 3000);
      } catch {
        /* ignore */
      }
      this.sock?.destroy();
      this.sock = null;
    }
    this.proc?.kill();
    this.proc = null;
    this.paused = false;
    this.patch({ status: 'idle', itemId: null, title: null, position: 0, duration: 0, tracks: [], chapters: [], loopStart: null, loopEnd: null, fullscreen: false, fillVideo: false, videoEnhancement: undefined });
  }

  dispose(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    void this.stop();
  }
}

function readLoopPoint(data: unknown): number | null {
  return typeof data === 'number' && Number.isFinite(data) ? data : null;
}

function toChapters(raw: unknown[]): PlaybackChapter[] {
  return raw.flatMap((entry, index) => {
    if (!entry || typeof entry !== 'object') return [];
    const { time, title } = entry as { time?: unknown; title?: unknown };
    if (typeof time !== 'number' || !Number.isFinite(time) || time < 0) return [];
    return [{ start: time, title: typeof title === 'string' && title.trim() ? title : '章节 ' + (index + 1) }];
  });
}

function toTracks(raw: unknown[]): TrackInfo[] {
  const out: TrackInfo[] = [];
  for (const t of raw) {
    if (typeof t !== 'object' || t === null) continue;
    const rec = t as Record<string, unknown>;
    const type = String(rec['type'] ?? '');
    if (type !== 'audio' && type !== 'sub' && type !== 'video') continue;
    out.push({
      id: Number(rec['id'] ?? 0),
      type,
      title: String(rec['title'] ?? rec['lang'] ?? `#${rec['id']}`),
      lang: rec['lang'] ? String(rec['lang']) : null,
      selected: rec['selected'] === true,
      external: rec['external'] === true,
    });
  }
  return out;
}

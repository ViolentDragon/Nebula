import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, stat, statfs } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { VideoRepairProgress, VideoRepairTarget } from '../../shared/video-repair';
import { resolutionLabel } from '../sources/stream-quality';
import type { ResolvedMedia } from '../sources/types';

export interface VideoRepairTools {
  video2x: string;
  ffmpeg: string;
  anime4kShader?: () => string | undefined;
}

export interface RepairedVideo {
  path: string;
  width: number;
  height: number;
}

interface VideoInfo {
  width: number;
  height: number;
  duration: number;
  audio: boolean;
  sampleAspect: number;
}

function run(
  file: string, args: string[], signal: AbortSignal, label: string,
  options: { onLine?: (line: string) => void; allowCompletedGpuExit?: boolean } = {},
): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolveRun, reject) => {
    const child = spawn(file, args, { cwd: dirname(file), windowsHide: true, signal, stdio: ['ignore', 'pipe', 'pipe'] });
    let tail = '';
    let spawnError: NodeJS.ErrnoException | undefined;
    for (const stream of [child.stdout, child.stderr]) {
      let partial = '';
      stream.setEncoding('utf8').on('data', (chunk: string) => {
        tail = (tail + chunk).slice(-32_768);
        if (!options.onLine) return;
        const lines = (partial + chunk).split(/[\r\n]+/);
        partial = lines.pop()?.slice(-4096) ?? '';
        for (const line of lines) options.onLine(line);
      });
    }
    child.once('error', (error: NodeJS.ErrnoException) => { spawnError = error; });
    child.once('close', (code) => {
      if (signal.aborted) return reject(signal.reason);
      if (spawnError) return reject(new Error(label + '：' + spawnError.code));
      const completedGpuExit = options.allowCompletedGpuExit && (code === 0xc0000005 || code === -1073741819) &&
        tail.includes('Video processed successfully') && /Total frames processed:\s*[1-9]\d*/.test(tail);
      if (code === 0 || completedGpuExit) resolveRun(tail);
      else reject(new Error(label + '（退出码 ' + String(code) + '）'));
    });
  });
}

const FFMPEG_PROGRESS = ['-progress', 'pipe:1', '-nostats', '-stats_period', '1'];

function readDuration(output: string): number {
  const time = output.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  return time ? Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]) : 0;
}

async function inspect(ffmpeg: string, file: string, signal: AbortSignal): Promise<VideoInfo> {
  const output = await run(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'info', '-xerror',
    '-i', file, '-map', '0:V:0', '-frames:v', '1', '-f', 'null', '-'], signal, '无法解码修复文件');
  const dimension = output.match(/Stream #0:\d+(?:\[[^\]]+\])?(?:\([^)]+\))?: Video:[^\r\n]*?\b(\d{2,5})x(\d{2,5})\b[^\r\n]*/);
  if (!dimension) throw new Error('无法读取视频尺寸');
  const duration = readDuration(output);
  if (!duration) throw new Error('只支持时长完整的点播视频');
  const sar = dimension[0].match(/\bSAR ([1-9]\d*):([1-9]\d*)\b/);
  return {
    width: Number(dimension[1]), height: Number(dimension[2]), duration,
    audio: /Stream #0:\d+(?:\[[^\]]+\])?(?:\([^)]+\))?: Audio:/.test(output),
    sampleAspect: sar ? Number(sar[1]) / Number(sar[2]) : 1,
  };
}

export async function restoreVideo(
  tools: VideoRepairTools,
  media: ResolvedMedia,
  target: VideoRepairTarget,
  directory: string,
  itemId: string,
  anime: boolean,
  signal: AbortSignal,
  onProgress: (progress: VideoRepairProgress) => void = () => undefined,
  useRepaired4k = false,
): Promise<RepairedVideo | null> {
  if (useRepaired4k && (target !== '2k' || !isAbsolute(media.url))) throw new Error('修复缓存路径无效');
  await mkdir(directory, { recursive: true });
  const root = resolve(directory);
  const free = async () => { const space = await statfs(root); return space.bsize * space.bavail; };
  if (await free() < 1_000_000_000) throw new Error('视频修复缓存的可用磁盘空间不足');
  const work = await mkdtemp(join(root, '.repair-'));
  const input = useRepaired4k ? media.url : join(work, 'input.mkv');
  const neural = useRepaired4k ? input : join(work, 'neural.mkv');
  const temporaryOutput = join(work, 'result.mkv');
  try {
    const headers = Object.entries(media.headers).map(([name, value]) => name + ': ' + value + '\r\n').join('');
    const remote = /^https?:\/\//i.test(media.url);
    const remoteOptions = remote ? ['-rw_timeout', '15000000', '-protocol_whitelist', 'http,https,tcp,tls,crypto'] : [];
    let sourceDuration = 0;
    const report = (phase: VideoRepairProgress['phase'], completed?: number, total?: number) => {
      const percent = completed !== undefined && total && total > 0
        ? Math.min(99, Math.max(0, Math.floor(completed / total * 10_000) / 100)) : null;
      onProgress({ phase, percent });
    };
    const reportTime = (line: string, phase: 'downloading' | 'encoding', duration: number) => {
      const time = line.match(/^out_time_us=(\d+)$/);
      if (time) report(phase, Number(time[1]) / 1_000_000, duration);
    };

    if (!useRepaired4k) {
      report('downloading');
      await run(tools.ffmpeg, ['-hide_banner', '-nostdin', '-loglevel', 'info', ...FFMPEG_PROGRESS, ...remoteOptions,
        ...(remote && headers ? ['-headers', headers] : []), '-i', media.url,
        '-map', '0:V:0', '-map', '0:a?', '-map', '0:s?', '-c', 'copy', input], signal, '无法读取完整点播视频',
      { onLine: (line) => {
        if (!sourceDuration) sourceDuration = readDuration(line);
        reportTime(line, 'downloading', sourceDuration);
      } });
    }
    const source = await inspect(tools.ffmpeg, input, signal);
    const tier = resolutionLabel(source);
    if (useRepaired4k && tier !== '4K') throw new Error('已修复的 4K 文件无法复用');
    if (!useRepaired4k && (tier === '4K' || (target === '2k' && tier === '2K'))) return null;
    const displayAspect = source.width * source.sampleAspect / source.height;
    const wide = displayAspect >= 1;
    const width = target === '4k' ? (wide ? 3840 : 2160) : (wide ? 2560 : 1440);
    const height = target === '4k' ? (wide ? 2160 : 3840) : (wide ? 1440 : 2560);
    const fitWidth = Math.max(2, Math.round(Math.min(width, height * displayAspect) / 2) * 2);
    const fitHeight = Math.max(2, Math.round(Math.min(height, width / displayAspect) / 2) * 2);
    const tolerance = Math.min(2, Math.max(0.35, source.duration * 0.01));
    let enhanced = source;
    if (!useRepaired4k) {
      if (await free() < Math.max(1_000_000_000, (await stat(input)).size * 3)) {
        throw new Error('视频修复缓存的可用磁盘空间不足');
      }

      const enhance = async (processor: string[]) => {
        report('enhancing');
        await run(tools.video2x, ['-i', input, '-o', neural, ...processor,
          '--no-copy-streams', '--no-progress', '--log-level', 'debug', '-c', 'libx264', '-e', 'preset=veryfast',
          '-e', 'crf=17', '--pix-fmt', 'yuv420p'], signal, '视频增强未能处理完整视频',
        { allowCompletedGpuExit: true, onLine: (line) => {
          const frames = line.match(/Processed frame (\d+)\/(\d+)/i);
          if (frames) report('enhancing', Number(frames[1]), Number(frames[2]));
        } });
        const info = await inspect(tools.ffmpeg, neural, signal);
        if (Math.abs(info.duration - source.duration) > tolerance) throw new Error('视频增强输出时长不完整');
        return info;
      };

      const shader = anime ? tools.anime4kShader?.() : undefined;
      let fastResult: VideoInfo | undefined;
      if (shader) {
        try {
          fastResult = await enhance(['-p', 'libplacebo', '-w', String(fitWidth), '-h', String(fitHeight),
            '--libplacebo-shader', shader]);
        } catch {
          signal.throwIfAborted();
          await rm(neural, { force: true });
        }
      }

      const scale = anime ? Math.max(2, Math.min(4, Math.ceil(Math.min(fitWidth / source.width, fitHeight / source.height)))) : 4;
      enhanced = fastResult ?? await enhance(['-p', 'realesrgan', '-s', String(scale),
        '--realesrgan-model', anime ? 'realesr-animevideov3' : 'realesrgan-plus']);
    }
    const filters = [];
    const fits = enhanced.width === fitWidth && enhanced.height === fitHeight;
    if (!fits) filters.push('scale=' + fitWidth + ':' + fitHeight + ':flags=lanczos');
    if (!fits || enhanced.sampleAspect !== 1) filters.push('setsar=1');
    if (fitWidth !== width || fitHeight !== height) filters.push('pad=' + width + ':' + height + ':(ow-iw)/2:(oh-ih)/2');
    const encode = filters.length
      ? ['-vf', filters.join(','), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '17']
      : ['-c:v', 'copy'];
    const tracks = useRepaired4k ? '0' : '1';
    report('encoding');
    await run(tools.ffmpeg, ['-hide_banner', '-nostdin', '-loglevel', 'error', ...FFMPEG_PROGRESS, '-xerror',
      '-i', neural, ...(useRepaired4k ? [] : ['-i', input]),
      '-map', '0:V:0', '-map', tracks + ':a?', '-map', tracks + ':s?', ...encode,
      '-c:a', 'copy', '-c:s', 'copy', temporaryOutput], signal, '无法生成修复视频',
    { onLine: (line) => reportTime(line, 'encoding', source.duration) });
    report('verifying');
    const result = await inspect(tools.ffmpeg, temporaryOutput, signal);
    if (result.width !== width || result.height !== height || source.audio && !result.audio ||
        Math.abs(result.duration - source.duration) > tolerance) {
      throw new Error('修复文件的尺寸、音轨或时长未通过校验');
    }
    signal.throwIfAborted();
    const key = createHash('sha256').update(itemId + ':' + target).digest('hex');
    const path = join(root, key + '-' + target + '.mkv');
    await rename(temporaryOutput, path);
    return { path, width, height };
  } finally {
    if (dirname(work) === root) await rm(work, { recursive: true, force: true });
  }
}

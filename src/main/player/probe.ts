import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ResolvedMedia } from '../sources/types';
import type { VideoDimensions } from '../sources/stream-quality';

const run = promisify(execFile);

export async function inspectVideoStream(mpv: string, media: ResolvedMedia, signal: AbortSignal): Promise<VideoDimensions | null> {
  try {
    const { stdout, stderr } = await run(mpv, [
      '--no-config', '--load-scripts=no', '--ytdl=no', '--no-resume-playback',
      '--terminal=yes', '--msg-level=all=warn,cplayer=info', '--no-audio', '--no-sub',
      '--vo=null', '--frames=1', '--network-timeout=5',
      '--cache=no', '--cache-pause=no', '--demuxer-readahead-secs=0',
      ...Object.entries(media.headers).map(([key, value]) => '--http-header-fields-append=' + key + ': ' + value),
      ...(media.hlsBitrate ? ['--hls-bitrate=' + media.hlsBitrate] : []),
      '--', media.url,
    ], { signal, timeout: 10_000, windowsHide: true, maxBuffer: 128 * 1024 });
    const size = (stdout + '\n' + stderr).match(/^VO: \[null\] (\d{2,5})x(\d{2,5})/m);
    if (!size) return null;
    const width = Number(size[1]);
    const height = Number(size[2]);
    return width <= 16384 && height <= 16384 ? { width, height } : null;
  } catch {
    return null;
  }
}

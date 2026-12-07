import type { VideoDimensions } from '../sources/stream-quality';

export const VIDEO_ENHANCEMENT_FILTER = '@nebula-enhance';

export function enhancementDimensions(source: VideoDimensions, target: '1080p' | '2k' | '4k', downscale = false): VideoDimensions | null {
  const shortSide = target === '1080p' ? 1080 : target === '2k' ? 1440 : 2160;
  const longSide = target === '1080p' ? 1920 : target === '2k' ? 2560 : 3840;
  const portrait = source.height > source.width;
  const factor = Math.min((portrait ? shortSide : longSide) / source.width, (portrait ? longSide : shortSide) / source.height);
  if (factor === 1 || (factor < 1 && !downscale)) return null;
  return {
    width: Math.max(2, Math.floor(source.width * factor / 2) * 2),
    height: Math.max(2, Math.floor(source.height * factor / 2) * 2),
  };
}

export function readMpvVideoDimensions(value: unknown): VideoDimensions | null {
  if (!value || typeof value !== 'object') return null;
  const { w, h } = value as { w?: number; h?: number };
  return typeof w === 'number' && typeof h === 'number' && Number.isInteger(w) && Number.isInteger(h) &&
    w >= 16 && h >= 16 && w <= 16384 && h <= 16384 ? { width: w, height: h } : null;
}

export function mpvVideoEnhancementFilter({ width, height }: VideoDimensions): string {
  return VIDEO_ENHANCEMENT_FILTER + ':lavfi=[unsharp=lx=5:ly=5:la=0.25,scale=' + width + ':' + height + ':flags=lanczos]';
}

export function mpvAnime4kFilter({ width, height }: VideoDimensions, shaderPath: string): string {
  const path = process.platform === 'win32' ? shaderPath.replaceAll('\\', '/') : shaderPath;
  const escaped = path.replace(/[:'\\]/g, '\\$&').replaceAll("'", "'\\''");
  const graph = 'libplacebo=w=' + width + ':h=' + height + ':upscaler=ewa_lanczos:downscaler=ewa_lanczos' +
    ":custom_shader_path='" + escaped + "'";
  return VIDEO_ENHANCEMENT_FILTER + ':lavfi=graph=%' + Buffer.byteLength(graph) + '%' + graph;
}

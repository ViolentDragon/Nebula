import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import restore from './anime4k/Anime4K_Restore_CNN_Soft_S.glsl';
import upscale from './anime4k/Anime4K_Upscale_CNN_x2_S.glsl';

// Unmodified Anime4K v4.0.1 shaders (MIT), from https://github.com/bloc97/Anime4K/tree/v4.0.1/glsl.
let directory: string | undefined;
let shaderPath: string | undefined;

export function bundledAnime4kShader(): string | undefined {
  if (shaderPath) return shaderPath;
  try {
    directory = mkdtempSync(join(tmpdir(), 'nebula-anime4k-'));
    shaderPath = join(directory, 'Anime4K-v4.0.1.glsl');
    writeFileSync(shaderPath, restore + '\n' + upscale, { flag: 'wx' });
    return shaderPath;
  } catch {
    disposeAnime4kShader();
    return undefined;
  }
}

export function disposeAnime4kShader(): void {
  if (shaderPath) {
    try { unlinkSync(shaderPath); } catch { /* Already removed or still used by mpv. */ }
    shaderPath = undefined;
  }
  if (directory) {
    try { rmdirSync(directory); } catch { /* The directory could not be removed. */ }
    directory = undefined;
  }
}

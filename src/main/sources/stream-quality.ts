export interface VideoDimensions {
  width: number;
  height: number;
}

export interface HlsVariant extends VideoDimensions {
  url: string;
  bitrate: number;
  usesMaster: boolean;
}

export function resolutionLabel({ width, height }: VideoDimensions): string {
  const longSide = Math.max(width, height);
  const shortSide = Math.min(width, height);
  if (longSide >= 3840) return '4K';
  if (longSide >= 2560 || (longSide === 2048 && shortSide >= 858)) return '2K';
  return height + 'p';
}

export function isNativeFullHd({ width, height }: VideoDimensions): boolean {
  const shortSide = Math.min(width, height);
  return shortSide >= 1080 || (shortSide >= 720 && Math.max(width, height) >= 1920);
}

export function qualityRank(dimensions: VideoDimensions): number {
  const resolution = resolutionLabel(dimensions);
  return resolution === '4K' ? 2 : resolution === '2K' ? 1 : 0;
}

export function listHlsVariants(
  text: string, resolveUrl: (value: string) => URL | null,
): HlsVariant[] {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines[0]?.replace(/^\uFEFF/, '') !== '#EXTM3U') return [];
  const variants: HlsVariant[] = [];
  for (const [index, line] of lines.entries()) {
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
    const attributes = line.slice('#EXT-X-STREAM-INF:'.length);
    const size = attributes.match(/(?:^|,)\s*RESOLUTION=(\d{1,5})x(\d{1,5})(?=,|$)/i);
    const uri = lines[index + 1];
    const url = uri && !uri.startsWith('#') ? resolveUrl(uri) : null;
    if (!size || !url) continue;
    const width = Number(size[1]);
    const height = Number(size[2]);
    if (width < 16 || height < 16 || width > 16384 || height > 16384) continue;
    const bitrate = Number(attributes.match(/(?:^|,)\s*BANDWIDTH=(\d{1,10})(?=,|$)/)?.[1] ?? 0);
    variants.push({
      url: url.href, width, height, bitrate,
      usesMaster: /(?:^|,)\s*(?:AUDIO|VIDEO|SUBTITLES|CLOSED-CAPTIONS)="/.test(attributes),
    });
  }
  return variants.sort((a, b) => qualityRank(b) - qualityRank(a)
    || b.width * b.height - a.width * a.height || b.bitrate - a.bitrate);
}

export function selectHlsVariant(text: string, resolveUrl: (value: string) => URL | null): HlsVariant | null {
  return listHlsVariants(text, resolveUrl)[0] ?? null;
}

interface Box {
  kind: string;
  body: number;
  end: number;
}

function* boxes(bytes: Buffer, start = 0, end = bytes.length): Generator<Box> {
  const available = Math.min(end, bytes.length);
  for (let offset = start; offset + 8 <= available;) {
    const shortSize = bytes.readUInt32BE(offset);
    const header = shortSize === 1 ? 16 : 8;
    if (offset + header > available) return;
    const size = shortSize === 1 ? Number(bytes.readBigUInt64BE(offset + 8))
      : shortSize === 0 ? end - offset : shortSize;
    if (!Number.isSafeInteger(size + offset) || size < header) return;
    yield { kind: bytes.toString('ascii', offset + 4, offset + 8), body: offset + header, end: offset + size };
    offset += size;
  }
}

export function mp4MetadataOffset(bytes: Buffer, total: number): number | null {
  for (const box of boxes(bytes, 0, total)) {
    if (box.kind === 'mdat' && box.end >= bytes.length && box.end < total) return box.end;
  }
  return null;
}

function checkedDimensions(width: number, height: number): VideoDimensions | null {
  return width >= 16 && width <= 16384 && height >= 16 && height <= 16384 ? { width, height } : null;
}

function codedDimensions(bytes: Buffer, media: Box): VideoDimensions | null {
  let section: Box | undefined = media;
  for (const type of ['minf', 'stbl', 'stsd']) {
    section = [...boxes(bytes, section.body, section.end)].find(({ kind }) => kind === type);
    if (!section) return null;
  }
  // FullBox version/flags and entry count precede the visual sample description.
  const sample = boxes(bytes, section.body + 8, section.end).next().value;
  if (!sample || sample.body + 28 > Math.min(sample.end, bytes.length)) return null;
  return checkedDimensions(bytes.readUInt16BE(sample.body + 24), bytes.readUInt16BE(sample.body + 26));
}

function movieDimensions(bytes: Buffer, movie: Box): VideoDimensions | null {
  for (const track of boxes(bytes, movie.body, movie.end)) {
    if (track.kind !== 'trak') continue;
    const children = [...boxes(bytes, track.body, track.end)];
    const media = children.find(({ kind }) => kind === 'mdia');
    const header = children.find(({ kind }) => kind === 'tkhd');
    if (!media) continue;
    const video = [...boxes(bytes, media.body, media.end)].some(({ kind, body, end }) =>
      kind === 'hdlr' && Math.min(end, bytes.length) - body >= 12
      && bytes.toString('ascii', body + 8, body + 12) === 'vide');
    if (!video) continue;
    const coded = codedDimensions(bytes, media);
    if (coded) return coded;
    if (!header || header.end > bytes.length || header.end - header.body < 84) continue;
    const dimensions = checkedDimensions(bytes.readUInt32BE(header.end - 8) >>> 16, bytes.readUInt32BE(header.end - 4) >>> 16);
    if (dimensions) return dimensions;
  }
  return null;
}

export function readMp4Dimensions(bytes: Buffer, tail = false): VideoDimensions | null {
  if (!tail) {
    const movie = [...boxes(bytes)].find(({ kind }) => kind === 'moov');
    return movie ? movieDimensions(bytes, movie) : null;
  }
  // A suffix range can start inside mdat. Locate a complete moov and verify its video track.
  for (let offset = bytes.indexOf('moov', 4); offset >= 4; offset = bytes.indexOf('moov', offset + 4)) {
    const movie = boxes(bytes, offset - 4).next().value;
    if (movie?.kind !== 'moov' || movie.end > bytes.length) continue;
    const dimensions = movieDimensions(bytes, movie);
    if (dimensions) return dimensions;
  }
  return null;
}

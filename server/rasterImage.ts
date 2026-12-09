import { AppError } from './filesystem.ts';

type Raster = { mime: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'; width: number; height: number };
const invalid = () => new AppError(415, 'invalid_image', '只支持有效的 PNG、JPEG、WebP 或 GIF 图片。');
const tooLarge = () => new AppError(413, 'image_too_large', '图片尺寸或动画帧数超过上限。');
const MAX_PIXELS = 32_000_000;
const MAX_EDGE = 8192;

function checked(mime: Raster['mime'], width: number, height: number): Raster {
  if (!width || !height) throw invalid();
  if (width > MAX_EDGE || height > MAX_EDGE || width * height > MAX_PIXELS) throw tooLarge();
  return { mime, width, height };
}

function png(bytes: Buffer) {
  if (bytes.length < 33 || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') throw invalid();
  const result = checked('image/png', bytes.readUInt32BE(16), bytes.readUInt32BE(20));
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    if (length > bytes.length - offset - 12) throw invalid();
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if (type === 'acTL') throw tooLarge();
    if (type === 'IEND' && length === 0) return result;
    offset += length + 12;
  }
  throw invalid();
}

function jpeg(bytes: Buffer) {
  let offset = 2;
  const frames = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
  while (offset + 4 <= bytes.length) {
    if (bytes[offset++] !== 0xff) break;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (offset + 2 > bytes.length || marker === 0xda || marker === 0xd9) break;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) break;
    if (frames.has(marker) && length >= 8) return checked('image/jpeg', bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3));
    offset += length;
  }
  throw invalid();
}

function webp(bytes: Buffer) {
  if (bytes.readUInt32LE(4) + 8 !== bytes.length) throw invalid();
  let canvas: Raster | undefined;
  let image: Raster | undefined;
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const format = bytes.toString('ascii', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (size > bytes.length - start) throw invalid();
    if (format === 'ANIM' || format === 'ANMF') throw tooLarge();
    if (format === 'VP8X' && size >= 10) {
      if (bytes[start] & 2) throw tooLarge();
      canvas = checked('image/webp', bytes.readUIntLE(start + 4, 3) + 1, bytes.readUIntLE(start + 7, 3) + 1);
    } else if (format === 'VP8 ' && size >= 10 && bytes.subarray(start + 3, start + 6).equals(Buffer.from([0x9d, 1, 0x2a]))) {
      image = checked('image/webp', bytes.readUInt16LE(start + 6) & 0x3fff, bytes.readUInt16LE(start + 8) & 0x3fff);
    } else if (format === 'VP8L' && size >= 5 && bytes[start] === 0x2f) {
      const packed = bytes.readUInt32LE(start + 1);
      image = checked('image/webp', (packed & 0x3fff) + 1, ((packed >>> 14) & 0x3fff) + 1);
    }
    offset = start + size + (size % 2);
  }
  if (image && (!canvas || (canvas.width === image.width && canvas.height === image.height))) return image;
  throw invalid();
}

function gif(bytes: Buffer) {
  if (bytes.length < 14) throw invalid();
  const raster = checked('image/gif', bytes.readUInt16LE(6), bytes.readUInt16LE(8));
  const paletteSize = (flag: number) => flag & 128 ? 3 * (2 ** ((flag & 7) + 1)) : 0;
  let offset = 13 + paletteSize(bytes[10]);
  let frames = 0;
  let pixels = 0;
  while (offset < bytes.length) {
    const tag = bytes[offset++];
    if (tag === 0x3b && frames) return raster;
    if (tag === 0x21) {
      offset++;
    } else if (tag === 0x2c && offset + 9 < bytes.length) {
      const left = bytes.readUInt16LE(offset);
      const top = bytes.readUInt16LE(offset + 2);
      const width = bytes.readUInt16LE(offset + 4);
      const height = bytes.readUInt16LE(offset + 6);
      if (!width || !height || left + width > raster.width || top + height > raster.height) throw invalid();
      pixels += raster.width * raster.height;
      if (++frames > 120 || pixels > 96_000_000) throw tooLarge();
      offset += 10 + paletteSize(bytes[offset + 8]);
    } else throw invalid();
    while (offset < bytes.length && bytes[offset] !== 0) offset += 1 + bytes[offset];
    if (offset >= bytes.length) throw invalid();
    offset++;
  }
  throw invalid();
}

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export function inspectRasterImage(bytes: Buffer): Raster {
  if (bytes.subarray(0, 8).equals(pngSignature)) return png(bytes);
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return jpeg(bytes);
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return webp(bytes);
  if (/^GIF8[79]a$/u.test(bytes.toString('ascii', 0, 6))) return gif(bytes);
  throw invalid();
}

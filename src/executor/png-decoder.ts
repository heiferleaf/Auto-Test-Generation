import zlib from 'node:zlib';
import { PNG } from 'pngjs';

// These are per-image input/pixel limits, not a promise that decoded RGBA occupies 64MiB.
export const MAX_ENCODED_BYTES = 64 * 1024 * 1024;
const MAX_PIXELS = 64 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

interface Header {
  width: number;
  height: number;
  depth: number;
  colorType: number;
  channels: number;
  interlace: number;
}

interface Envelope extends Header {
  compressed: Buffer;
  decoderInput: Buffer;
  transparentKey?: number[];
}

export interface DecodedPng {
  width: number;
  height: number;
  samples: Buffer | Uint16Array;
  sampleScale: number;
}

// Check every chunk, including ancillary chunks that the pixel decoder legitimately skips.
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit++) crc = (crc & 1) ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  return crc >>> 0;
});

function crc32(data: Buffer, start: number, end: number): number {
  let crc = 0xffffffff;
  for (let at = start; at < end; at++) crc = CRC_TABLE[(crc ^ data[at]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function invalid(reason: string): never { throw new Error(`PNG 结构无效：${reason}`); }

function readHeader(data: Buffer, source: string): Header {
  const width = data.readUInt32BE(16), height = data.readUInt32BE(20);
  if (!width || !height) invalid('尺寸必须大于零');
  if (width > MAX_PIXELS / height) {
    throw new Error(`SCREENSHOT_IMAGE_LIMIT: ${source}超过 PNG 处理预算（64MiB / 64Mi 像素）`);
  }
  const depth = data[24], colorType = data[25];
  const allowedDepths: Record<number, readonly number[]> = {
    0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16],
  };
  if (!allowedDepths[colorType]?.includes(depth) || data[26] !== 0 || data[27] !== 0 || data[28] > 1) {
    invalid('颜色类型、位深或编码方式不合法');
  }
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[colorType];
  return { width, height, depth, colorType, channels, interlace: data[28] };
}

function inspectEnvelope(data: Buffer, source: string): Envelope {
  if (!Buffer.isBuffer(data) || data.length < 33 || !data.subarray(0, 8).equals(PNG_SIGNATURE)
    || data.readUInt32BE(8) !== 13 || data.toString('latin1', 12, 16) !== 'IHDR') {
    invalid('缺少唯一且位于开头的 IHDR');
  }
  if (data.length > MAX_ENCODED_BYTES) {
    throw new Error(`SCREENSHOT_IMAGE_LIMIT: ${source}超过 PNG 处理预算（64MiB / 64Mi 像素）`);
  }
  const header = readHeader(data, source);
  let offset = 8, idatBytes = 0, sawIdat = false, endedIdat = false, sawEnd = false;
  let paletteEntries = 0, sawTransparency = false, sawGamma = false;
  let transparentKey: number[] | undefined;
  let transparencyChunk: { start: number; end: number; encodedKey: number[] } | undefined;
  while (offset < data.length) {
    if (data.length - offset < 12) invalid('chunk 头部或 CRC 被截断');
    const length = data.readUInt32BE(offset), end = offset + 12 + length;
    const type = data.toString('latin1', offset + 4, offset + 8);
    if (length > 0x7fffffff || end > data.length || !/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type)) {
      invalid('chunk 长度或类型不合法');
    }
    if (crc32(data, offset + 4, end - 4) !== data.readUInt32BE(end - 4)) invalid(`${type} CRC 校验失败`);
    const start = offset + 8;
    if (type === 'IHDR') {
      if (offset !== 8 || length !== 13) invalid('IHDR 必须唯一');
    } else if (type === 'IDAT') {
      if (endedIdat || (header.colorType === 3 && !paletteEntries)) invalid('IDAT 次序或调色板缺失');
      sawIdat = true;
      idatBytes += length;
    } else {
      if (sawIdat) endedIdat = true;
      if (type === 'IEND') {
        if (!sawIdat || length !== 0 || end !== data.length) invalid('IEND 必须完整且结束文件');
        sawEnd = true;
      } else if (type === 'PLTE') {
        if (sawIdat || paletteEntries || sawTransparency || header.colorType === 0 || header.colorType === 4
          || !length || length % 3 || length > 768 || (header.colorType === 3 && length / 3 > 2 ** header.depth)) {
          invalid('PLTE 次序、长度或颜色类型不合法');
        }
        paletteEntries = length / 3;
      } else if (type === 'tRNS') {
        if (sawIdat || sawTransparency) invalid('tRNS 必须唯一且位于 IDAT 前');
        sawTransparency = true;
        if (header.colorType === 3) {
          if (!paletteEntries || !length || length > paletteEntries) invalid('tRNS 调色板长度不合法');
        } else if (header.colorType === 0 || header.colorType === 2) {
          if (length !== header.channels * 2) invalid('tRNS 透明键长度不合法');
          const encodedKey = Array.from({ length: header.channels }, (_, index) => data.readUInt16BE(start + index * 2));
          const mask = 2 ** header.depth - 1;
          transparentKey = encodedKey.map(sample => sample & mask);
          transparencyChunk = { start, end, encodedKey };
        } else invalid('带 alpha 的图像不能使用 tRNS');
      } else if (type === 'gAMA') {
        if (sawGamma || sawIdat || paletteEntries || length !== 4 || !data.readUInt32BE(start)) invalid('gAMA 不合法');
        sawGamma = true;
      } else if (!(data[offset + 4] & 0x20)) invalid(`不支持的关键 chunk ${type}`);
    }
    offset = end;
  }
  if (!sawEnd || !idatBytes) invalid('缺少完整图像数据或 IEND');

  let decoderInput = data;
  if (transparencyChunk && transparentKey
    && transparencyChunk.encodedKey.some((sample, index) => sample !== transparentKey[index])) {
    // PNG requires unused tRNS bits to be masked. Give pngjs the same key used for RGB
    // restoration, after validating the original CRC; only a private copy is normalized.
    decoderInput = Buffer.from(data);
    const { start, end } = transparencyChunk;
    transparentKey.forEach((sample, index) => decoderInput.writeUInt16BE(sample, start + index * 2));
    decoderInput.writeUInt32BE(crc32(decoderInput, start - 4, end - 4), end - 4);
  }

  // A second linear walk avoids allocating one retained view per potentially tiny IDAT chunk.
  const compressed = Buffer.allocUnsafe(idatBytes);
  let output = 0;
  for (let at = 8; at < data.length;) {
    const length = data.readUInt32BE(at);
    if (data.toString('latin1', at + 4, at + 8) === 'IDAT') {
      data.copy(compressed, output, at + 8, at + 8 + length);
      output += length;
    }
    at += length + 12;
  }
  return { ...header, compressed, decoderInput, transparentKey };
}

function filteredByteLength(header: Header): number {
  // Adam7 passes partition the pixels; each non-empty row also contains one filter byte.
  const passes = header.interlace
    ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]
    : [[0, 0, 1, 1]];
  let size = 0;
  for (const [x, y, dx, dy] of passes) {
    const width = Math.max(0, Math.ceil((header.width - x) / dx));
    const height = Math.max(0, Math.ceil((header.height - y) / dy));
    if (width && height) size += height * (1 + Math.ceil(width * header.channels * header.depth / 8));
  }
  return size;
}

function validateInflation(envelope: Envelope): void {
  const expected = filteredByteLength(envelope);
  // pngjs's Adam7 sync path has no expansion cap. Verify this exact immutable stream first,
  // including its zlib trailer; only a stream with the exact expected scan bytes reaches it.
  const inflated = zlib.inflateSync(envelope.compressed, { maxOutputLength: expected, info: true }) as unknown as {
    buffer: Buffer; engine: { bytesWritten: number };
  };
  if (inflated.buffer.length !== expected || inflated.engine.bytesWritten !== envelope.compressed.length) {
    invalid('扫描线长度不匹配或压缩流包含多余数据');
  }
}

/** Validate resource bounds before using the public PNG decoder, retaining every source sample. */
export function decodePng(data: Buffer, source: string): DecodedPng {
  try {
    const envelope = inspectEnvelope(data, source);
    validateInflation(envelope);
    const image = PNG.sync.read(envelope.decoderInput, { checkCRC: true, skipRescale: true });
    // The public skipRescale option returns Uint16Array at depth 16; the upstream declaration
    // still calls data a Buffer, so check its actual representation before trusting precision.
    const samples = image.data as Buffer | Uint16Array;
    if (image.width !== envelope.width || image.height !== envelope.height
      || samples.length !== envelope.width * envelope.height * 4
      || (envelope.depth === 16 && !(samples instanceof Uint16Array))) invalid('解码样本与首部不一致');
    const key = envelope.transparentKey;
    if (key) {
      // pngjs zeroes RGB as well as alpha on a tRNS key match. Such images have no alpha
      // channel, so every zero-alpha pixel came from this exact key; restore its original RGB.
      for (let at = 0; at < samples.length; at += 4) {
        if (samples[at + 3] === 0) {
          samples[at] = key[0]; samples[at + 1] = key[1] ?? key[0]; samples[at + 2] = key[2] ?? key[0];
        }
      }
    }
    return { width: image.width, height: image.height, samples, sampleScale: 65535 / (envelope.colorType === 3 ? 255 : 2 ** envelope.depth - 1) };
  } catch (cause) {
    if (cause instanceof Error && cause.message.startsWith('SCREENSHOT_IMAGE_LIMIT:')) throw cause;
    throw new Error(`SCREENSHOT_INVALID_PNG: ${source} PNG 解码失败`, { cause });
  }
}

export function equalPngSamples(first: DecodedPng, second: DecodedPng): boolean {
  if (first.width !== second.width || first.height !== second.height) return false;
  for (let at = 0; at < first.samples.length; at++) {
    if (first.samples[at] * first.sampleScale !== second.samples[at] * second.sampleScale) return false;
  }
  return true;
}

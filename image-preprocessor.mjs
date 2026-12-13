/**
 * image-preprocessor.mjs
 *
 * Standalone, zero-dependency ES module for preprocessing short-code images
 * (e.g., 5-character lowercase alphanumeric codes a-z, 0-9 with thin strokes,
 * background speckle noise, and horizontal strike-through lines).
 *
 * Designed for low memory footprint (8GB RAM friendly) and easy copy-paste
 * reuse into other Node.js projects without any UI/server dependencies.
 */

import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { deflateSync, inflateSync } from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Precomputed CRC32 table for PNG chunk encoding
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const len = data.length;
  const chunk = Buffer.allocUnsafe(12 + len);
  chunk.writeUInt32BE(len, 0);
  typeBytes.copy(chunk, 4);
  if (len > 0) {
    data.copy(chunk, 8);
  }
  const crcInput = chunk.subarray(4, 8 + len);
  chunk.writeUInt32BE(crc32(crcInput), 8 + len);
  return chunk;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilterScanlines(raw, width, height, bpp, bitDepth, channels) {
  const bitsPerPixel = bitDepth * channels;
  const rowBytes = Math.ceil((width * bitsPerPixel) / 8);
  const stride = bpp; // byte offset to previous pixel (>= 1)
  const out = Buffer.allocUnsafe(height * rowBytes);
  let inOffset = 0;

  for (let y = 0; y < height; y++) {
    const filterType = raw[inOffset++];
    const rowStart = y * rowBytes;
    const prevRowStart = (y - 1) * rowBytes;

    for (let x = 0; x < rowBytes; x++) {
      const val = raw[inOffset++];
      const a = x >= stride ? out[rowStart + x - stride] : 0;
      const b = y > 0 ? out[prevRowStart + x] : 0;
      const c = (y > 0 && x >= stride) ? out[prevRowStart + x - stride] : 0;

      let recon;
      switch (filterType) {
        case 0:
          recon = val;
          break;
        case 1:
          recon = (val + a) & 0xff;
          break;
        case 2:
          recon = (val + b) & 0xff;
          break;
        case 3:
          recon = (val + ((a + b) >> 1)) & 0xff;
          break;
        case 4:
          recon = (val + paethPredictor(a, b, c)) & 0xff;
          break;
        default:
          throw new Error(`Unsupported PNG filter type: ${filterType}`);
      }
      out[rowStart + x] = recon;
    }
  }

  return { data: out, rowBytes };
}

function extractSample(row, x, bitDepth, channelIndex, channels) {
  const totalIndex = x * channels + channelIndex;
  if (bitDepth === 8) {
    return row[totalIndex];
  }
  if (bitDepth === 16) {
    // Use high byte for 16-bit -> 8-bit conversion
    return row[totalIndex * 2];
  }
  const samplesPerByte = 8 / bitDepth;
  const byteIndex = Math.floor(totalIndex / samplesPerByte);
  const posInByte = totalIndex % samplesPerByte;
  const shift = 8 - bitDepth * (posInByte + 1);
  const mask = (1 << bitDepth) - 1;
  return (row[byteIndex] >> shift) & mask;
}

function scaleLowBitTo255(value, bitDepth) {
  if (bitDepth === 8 || bitDepth === 16) return value;
  const maxVal = (1 << bitDepth) - 1;
  return Math.round((value * 255) / maxVal);
}

function decodePassToRgba(unfiltered, rowBytes, passW, passH, colorType, bitDepth, palette, trns) {
  const rgba = new Uint8Array(passW * passH * 4);
  const channels = colorType === 0 ? 1
    : colorType === 2 ? 3
    : colorType === 3 ? 1
    : colorType === 4 ? 2
    : 4;

  for (let y = 0; y < passH; y++) {
    const row = unfiltered.subarray(y * rowBytes, (y + 1) * rowBytes);
    for (let x = 0; x < passW; x++) {
      let r = 255;
      let g = 255;
      let b = 255;
      let a = 255;

      if (colorType === 0) {
        const rawGray = extractSample(row, x, bitDepth, 0, channels);
        const gray = scaleLowBitTo255(rawGray, bitDepth);
        r = gray;
        g = gray;
        b = gray;
        if (trns && trns.length >= 2) {
          const tVal = trns.readUInt16BE(0);
          const compareVal = bitDepth === 16 ? (row[x * 2] << 8) | row[x * 2 + 1] : rawGray;
          if (compareVal === tVal) a = 0;
        }
      } else if (colorType === 2) {
        const rRaw = extractSample(row, x, bitDepth, 0, channels);
        const gRaw = extractSample(row, x, bitDepth, 1, channels);
        const bRaw = extractSample(row, x, bitDepth, 2, channels);
        r = scaleLowBitTo255(rRaw, bitDepth);
        g = scaleLowBitTo255(gRaw, bitDepth);
        b = scaleLowBitTo255(bRaw, bitDepth);
        if (trns && trns.length >= 6) {
          const tr = trns.readUInt16BE(0);
          const tg = trns.readUInt16BE(2);
          const tb = trns.readUInt16BE(4);
          if (rRaw === tr && gRaw === tg && bRaw === tb) a = 0;
        }
      } else if (colorType === 3) {
        if (!palette) throw new Error('PNG color type 3 missing PLTE chunk');
        const idx = extractSample(row, x, bitDepth, 0, channels);
        const pOff = idx * 3;
        r = palette[pOff] ?? 0;
        g = palette[pOff + 1] ?? 0;
        b = palette[pOff + 2] ?? 0;
        if (trns && idx < trns.length) {
          a = trns[idx];
        }
      } else if (colorType === 4) {
        const gray = extractSample(row, x, bitDepth, 0, channels);
        const alpha = extractSample(row, x, bitDepth, 1, channels);
        r = gray;
        g = gray;
        b = gray;
        a = alpha;
      } else if (colorType === 6) {
        r = extractSample(row, x, bitDepth, 0, channels);
        g = extractSample(row, x, bitDepth, 1, channels);
        b = extractSample(row, x, bitDepth, 2, channels);
        a = extractSample(row, x, bitDepth, 3, channels);
      }

      // Flatten alpha onto white background (255, 255, 255)
      if (a < 255) {
        const alphaF = a / 255;
        const invAlpha = 1 - alphaF;
        r = Math.round(r * alphaF + 255 * invAlpha);
        g = Math.round(g * alphaF + 255 * invAlpha);
        b = Math.round(b * alphaF + 255 * invAlpha);
      }

      const outIdx = (y * passW + x) * 4;
      rgba[outIdx] = r;
      rgba[outIdx + 1] = g;
      rgba[outIdx + 2] = b;
      rgba[outIdx + 3] = 255;
    }
  }
  return rgba;
}

/**
 * Decode a PNG buffer into flattened 8-bit RGBA on white background.
 */
export function decodePng(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Invalid PNG signature. Only PNG buffers are supported directly by the Node decoder.');
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette = null;
  let trns = null;
  const idatChunks = [];

  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) {
      throw new Error(`Truncated PNG chunk: ${type}`);
    }
    const chunkData = buf.subarray(dataStart, dataEnd);

    if (type === 'IHDR') {
      width = chunkData.readUInt32BE(0);
      height = chunkData.readUInt32BE(4);
      bitDepth = chunkData[8];
      colorType = chunkData[9];
      const compression = chunkData[10];
      const filterMethod = chunkData[11];
      interlace = chunkData[12];
      if (compression !== 0 || filterMethod !== 0) {
        throw new Error('Unsupported PNG compression or filter method');
      }
    } else if (type === 'PLTE') {
      palette = chunkData;
    } else if (type === 'tRNS') {
      trns = chunkData;
    } else if (type === 'IDAT') {
      idatChunks.push(chunkData);
    } else if (type === 'IEND') {
      break;
    }

    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || idatChunks.length === 0) {
    throw new Error('Malformed PNG: missing IHDR or IDAT data');
  }

  const channels = colorType === 0 ? 1
    : colorType === 2 ? 3
    : colorType === 3 ? 1
    : colorType === 4 ? 2
    : colorType === 6 ? 4
    : (() => { throw new Error(`Unsupported PNG color type: ${colorType}`); })();

  const bpp = Math.max(1, Math.ceil((bitDepth * channels) / 8));
  const raw = inflateSync(Buffer.concat(idatChunks));

  if (interlace === 0) {
    const { data, rowBytes } = unfilterScanlines(raw, width, height, bpp, bitDepth, channels);
    const rgba = decodePassToRgba(data, rowBytes, width, height, colorType, bitDepth, palette, trns);
    return { width, height, rgba };
  }

  if (interlace === 1) {
    // Adam7 interlacing
    const xStart = [0, 4, 0, 2, 0, 1, 0];
    const yStart = [0, 0, 4, 0, 2, 0, 1];
    const xStep = [8, 8, 4, 4, 2, 2, 1];
    const yStep = [8, 8, 8, 4, 4, 2, 2];

    const fullRgba = new Uint8Array(width * height * 4);
    let rawOffset = 0;

    for (let pass = 0; pass < 7; pass++) {
      const passW = Math.ceil((width - xStart[pass]) / xStep[pass]);
      const passH = Math.ceil((height - yStart[pass]) / yStep[pass]);
      if (passW <= 0 || passH <= 0) continue;

      const passRowBytes = Math.ceil((passW * bitDepth * channels) / 8);
      const passRawLen = passH * (1 + passRowBytes);
      const passRaw = raw.subarray(rawOffset, rawOffset + passRawLen);
      rawOffset += passRawLen;

      const { data, rowBytes } = unfilterScanlines(passRaw, passW, passH, bpp, bitDepth, channels);
      const passRgba = decodePassToRgba(data, rowBytes, passW, passH, colorType, bitDepth, palette, trns);

      for (let py = 0; py < passH; py++) {
        const destY = yStart[pass] + py * yStep[pass];
        for (let px = 0; px < passW; px++) {
          const destX = xStart[pass] + px * xStep[pass];
          const srcIdx = (py * passW + px) * 4;
          const dstIdx = (destY * width + destX) * 4;
          fullRgba[dstIdx] = passRgba[srcIdx];
          fullRgba[dstIdx + 1] = passRgba[srcIdx + 1];
          fullRgba[dstIdx + 2] = passRgba[srcIdx + 2];
          fullRgba[dstIdx + 3] = passRgba[srcIdx + 3];
        }
      }
    }

    return { width, height, rgba: fullRgba };
  }

  throw new Error(`Unsupported PNG interlace method: ${interlace}`);
}

/**
 * Encode an 8-bit grayscale Uint8Array as a valid PNG Buffer.
 */
export function encodePngGray(gray, width, height) {
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // grayscale
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const scanlines = Buffer.allocUnsafe(height * (1 + width));
  for (let y = 0; y < height; y++) {
    const outRow = y * (1 + width);
    scanlines[outRow] = 0; // filter None
    const inRow = y * width;
    scanlines.set(gray.subarray(inRow, inRow + width), outRow + 1);
  }

  const compressed = deflateSync(scanlines, { level: 6 });
  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Encode an 8-bit RGBA Uint8Array as a valid PNG Buffer.
 */
export function encodePngRgba(rgba, width, height) {
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowBytes = width * 4;
  const scanlines = Buffer.allocUnsafe(height * (1 + rowBytes));
  for (let y = 0; y < height; y++) {
    const outRow = y * (1 + rowBytes);
    scanlines[outRow] = 0;
    const inRow = y * rowBytes;
    scanlines.set(rgba.subarray(inRow, inRow + rowBytes), outRow + 1);
  }

  const compressed = deflateSync(scanlines, { level: 6 });
  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function clampByte(v) {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

function clampInt(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

/**
 * Catmull-Rom cubic interpolation kernel (a = -0.5) for smooth upscaling
 * without jagged staircase artifacts on thin character strokes.
 */
function cubicWeight(t) {
  const x = Math.abs(t);
  if (x <= 1) {
    return 1.5 * x * x * x - 2.5 * x * x + 1;
  }
  if (x < 2) {
    return -0.5 * x * x * x + 2.5 * x * x - 4 * x + 2;
  }
  return 0;
}

/**
 * Upscale RGBA buffer using Catmull-Rom bicubic interpolation.
 */
export function upscaleBicubicRgba(rgba, width, height, scale) {
  if (scale === 1) {
    return {
      width,
      height,
      rgba: new Uint8Array(rgba),
    };
  }

  const dstW = Math.max(1, Math.round(width * scale));
  const dstH = Math.max(1, Math.round(height * scale));
  const out = new Uint8Array(dstW * dstH * 4);

  const srcXCoords = new Float32Array(dstW);
  const xIndices = new Int32Array(dstW * 4);
  const xWeights = new Float32Array(dstW * 4);

  for (let dx = 0; dx < dstW; dx++) {
    const sx = ((dx + 0.5) / scale) - 0.5;
    srcXCoords[dx] = sx;
    const ix = Math.floor(sx);
    const fx = sx - ix;
    for (let k = -1; k <= 2; k++) {
      const idx = dx * 4 + (k + 1);
      xIndices[idx] = clampInt(ix + k, 0, width - 1);
      xWeights[idx] = cubicWeight(fx - k);
    }
  }

  for (let dy = 0; dy < dstH; dy++) {
    const sy = ((dy + 0.5) / scale) - 0.5;
    const iy = Math.floor(sy);
    const fy = sy - iy;
    const wy = [
      cubicWeight(fy + 1),
      cubicWeight(fy),
      cubicWeight(fy - 1),
      cubicWeight(fy - 2),
    ];
    const yIdx = [
      clampInt(iy - 1, 0, height - 1),
      clampInt(iy, 0, height - 1),
      clampInt(iy + 1, 0, height - 1),
      clampInt(iy + 2, 0, height - 1),
    ];

    for (let dx = 0; dx < dstW; dx++) {
      let r = 0;
      let g = 0;
      let b = 0;
      const xBase = dx * 4;

      for (let ky = 0; ky < 4; ky++) {
        const rowOffset = yIdx[ky] * width;
        const wRow = wy[ky];
        for (let kx = 0; kx < 4; kx++) {
          const w = wRow * xWeights[xBase + kx];
          const pIdx = (rowOffset + xIndices[xBase + kx]) * 4;
          r += rgba[pIdx] * w;
          g += rgba[pIdx + 1] * w;
          b += rgba[pIdx + 2] * w;
        }
      }

      const outIdx = (dy * dstW + dx) * 4;
      out[outIdx] = clampByte(r);
      out[outIdx + 1] = clampByte(g);
      out[outIdx + 2] = clampByte(b);
      out[outIdx + 3] = 255;
    }
  }

  return { width: dstW, height: dstH, rgba: out };
}

/**
 * Convert RGBA buffer to 8-bit grayscale using ITU-R BT.601 luminance.
 */
export function toGrayscale(rgba, width, height) {
  const len = width * height;
  const gray = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    const p = i * 4;
    gray[i] = Math.round(0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2]);
  }
  return gray;
}

/**
 * Percentile contrast stretching + gentle 3x3 unsharp mask to sharpen thin strokes.
 */
export function normalizeContrast(gray, width, height, lowPct = 0.01, highPct = 0.98) {
  const len = width * height;
  const hist = new Uint32Array(256);
  for (let i = 0; i < len; i++) {
    hist[gray[i]]++;
  }

  const lowTarget = Math.floor(len * lowPct);
  const highTarget = Math.floor(len * highPct);

  let cum = 0;
  let minVal = 0;
  for (let v = 0; v < 256; v++) {
    cum += hist[v];
    if (cum >= lowTarget) {
      minVal = v;
      break;
    }
  }

  cum = 0;
  let maxVal = 255;
  for (let v = 0; v < 256; v++) {
    cum += hist[v];
    if (cum >= highTarget) {
      maxVal = v;
      break;
    }
  }

  const range = Math.max(1, maxVal - minVal);
  const stretched = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    const norm = ((gray[i] - minVal) * 255) / range;
    stretched[i] = clampByte(norm);
  }

  // Gentle 3x3 unsharp mask (weight = 0.35) to keep thin strokes crisp
  const sharpened = new Uint8Array(len);
  const amount = 0.35;
  for (let y = 0; y < height; y++) {
    const ym1 = Math.max(0, y - 1);
    const yp1 = Math.min(height - 1, y + 1);
    for (let x = 0; x < width; x++) {
      const xm1 = Math.max(0, x - 1);
      const xp1 = Math.min(width - 1, x + 1);

      const blur = (
        stretched[ym1 * width + xm1] +
        2 * stretched[ym1 * width + x] +
        stretched[ym1 * width + xp1] +
        2 * stretched[y * width + xm1] +
        4 * stretched[y * width + x] +
        2 * stretched[y * width + xp1] +
        stretched[yp1 * width + xm1] +
        2 * stretched[yp1 * width + x] +
        stretched[yp1 * width + xp1]
      ) / 16;

      const idx = y * width + x;
      sharpened[idx] = clampByte(stretched[idx] + amount * (stretched[idx] - blur));
    }
  }

  return sharpened;
}

/**
 * Fast allocation-free 3x3 median filter using insertion sort on a 9-element buffer.
 */
export function medianFilter3x3(gray, width, height) {
  const out = new Uint8Array(width * height);
  const win = new Uint8Array(9);

  for (let y = 0; y < height; y++) {
    const ym1 = Math.max(0, y - 1);
    const yp1 = Math.min(height - 1, y + 1);
    for (let x = 0; x < width; x++) {
      const xm1 = Math.max(0, x - 1);
      const xp1 = Math.min(width - 1, x + 1);

      win[0] = gray[ym1 * width + xm1];
      win[1] = gray[ym1 * width + x];
      win[2] = gray[ym1 * width + xp1];
      win[3] = gray[y * width + xm1];
      win[4] = gray[y * width + x];
      win[5] = gray[y * width + xp1];
      win[6] = gray[yp1 * width + xm1];
      win[7] = gray[yp1 * width + x];
      win[8] = gray[yp1 * width + xp1];

      // Insertion sort for 9 elements
      for (let i = 1; i < 9; i++) {
        const key = win[i];
        let j = i - 1;
        while (j >= 0 && win[j] > key) {
          win[j + 1] = win[j];
          j--;
        }
        win[j + 1] = key;
      }

      out[y * width + x] = win[4];
    }
  }

  return out;
}

function computeOtsuThreshold(gray) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < gray.length; i++) {
    hist[gray[i]]++;
  }
  const total = gray.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) {
    sum += i * hist[i];
  }

  let sumB = 0;
  let wB = 0;
  let maxVar = -1;
  let threshold = 128;

  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const varBetween = wB * wF * (mB - mF) * (mB - mF);
    if (varBetween > maxVar) {
      maxVar = varBetween;
      threshold = t;
    }
  }

  return threshold;
}

/**
 * Suppress long thin horizontal strike-through lines while preserving
 * character intersections.
 *
 * Strategy:
 * 1. Identify rows containing long horizontal dark runs (>= 25% of width).
 * 2. For each pixel in a detected horizontal run, sample vertical neighbors
 *    at y - gap and y + gap (above and below the thin line).
 * 3. If both vertical neighbors are light background, replace the pixel with
 *    their average; if either neighbor is dark (character stroke), preserve ink.
 */
export function suppressHorizontalLines(gray, width, height, scale = 3) {
  const out = new Uint8Array(gray);
  const otsu = computeOtsuThreshold(gray);
  const darkCutoff = Math.min(210, Math.max(95, Math.round(otsu * 1.05)));
  const minRunLen = Math.max(16, Math.round(width * 0.25));
  const gap = Math.max(2, Math.round(scale * 1.15));
  const lightThreshold = Math.max(darkCutoff + 18, Math.round(otsu * 1.08));

  // Mark pixels that belong to long horizontal dark runs
  const isLinePixel = new Uint8Array(width * height);

  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    let x = 0;
    while (x < width) {
      if (gray[rowOff + x] <= darkCutoff) {
        const start = x;
        let gapBridge = 0;
        while (x < width) {
          if (gray[rowOff + x] <= darkCutoff) {
            gapBridge = 0;
            x++;
          } else if (gapBridge < 2 && x + 1 < width && gray[rowOff + x + 1] <= darkCutoff) {
            // Allow 1-2px anti-aliased gap inside a strike-through line
            gapBridge++;
            x++;
          } else {
            break;
          }
        }
        const runLen = x - start;
        if (runLen >= minRunLen) {
          for (let rx = start; rx < x; rx++) {
            isLinePixel[rowOff + rx] = 1;
          }
        }
      } else {
        x++;
      }
    }
  }

  // Inpaint only where vertical neighbors indicate background above and below
  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    const yAbove = clampInt(y - gap, 0, height - 1);
    const yBelow = clampInt(y + gap, 0, height - 1);

    for (let x = 0; x < width; x++) {
      if (!isLinePixel[rowOff + x]) continue;

      const aboveVal = gray[yAbove * width + x];
      const belowVal = gray[yBelow * width + x];
      const aboveIsBg = aboveVal >= lightThreshold;
      const belowIsBg = belowVal >= lightThreshold;

      if (aboveIsBg && belowIsBg) {
        out[rowOff + x] = Math.round((aboveVal + belowVal) * 0.5);
      }
    }
  }

  return out;
}

/**
 * O(W*H) integral-image Bradley adaptive threshold combined with a soft
 * global Otsu guard so uniform bright background regions do not produce false speckles.
 * Returns binary Uint8Array (0 = ink, 255 = background).
 */
export function adaptiveThreshold(gray, width, height, windowRadius, bias = 0.12) {
  const len = width * height;
  const integral = new Float64Array(len);

  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      rowSum += gray[rowOff + x];
      integral[rowOff + x] = (y > 0 ? integral[(y - 1) * width + x] : 0) + rowSum;
    }
  }

  const otsu = computeOtsuThreshold(gray);
  const softMaxInk = Math.min(230, Math.round(otsu + 32));
  const out = new Uint8Array(len);
  const factor = 1 - bias;

  for (let y = 0; y < height; y++) {
    const y1 = Math.max(0, y - windowRadius);
    const y2 = Math.min(height - 1, y + windowRadius);
    const rowOff = y * width;

    for (let x = 0; x < width; x++) {
      const x1 = Math.max(0, x - windowRadius);
      const x2 = Math.min(width - 1, x + windowRadius);
      const count = (x2 - x1 + 1) * (y2 - y1 + 1);

      const br = integral[y2 * width + x2];
      const tr = y1 > 0 ? integral[(y1 - 1) * width + x2] : 0;
      const bl = x1 > 0 ? integral[y2 * width + (x1 - 1)] : 0;
      const tl = (x1 > 0 && y1 > 0) ? integral[(y1 - 1) * width + (x1 - 1)] : 0;

      const localMean = (br - tr - bl + tl) / count;
      const val = gray[rowOff + x];
      const isInk = val < localMean * factor && val <= softMaxInk;
      out[rowOff + x] = isInk ? 0 : 255;
    }
  }

  return out;
}

/**
 * 8-connected iterative flood-fill to remove isolated dark noise components
 * smaller than `minArea` pixels.
 */
export function removeSmallComponents(binary, width, height, minArea) {
  if (minArea <= 1) return new Uint8Array(binary);

  const out = new Uint8Array(binary);
  const len = width * height;
  const visited = new Uint8Array(len);
  const stack = new Int32Array(len);
  const component = new Int32Array(len);

  for (let i = 0; i < len; i++) {
    if (out[i] !== 0 || visited[i]) continue;

    let stackTop = 0;
    let compLen = 0;
    stack[stackTop++] = i;
    visited[i] = 1;

    while (stackTop > 0) {
      const idx = stack[--stackTop];
      component[compLen++] = idx;

      const x = idx % width;
      const y = (idx - x) / width;

      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          const nIdx = ny * width + nx;
          if (!visited[nIdx] && out[nIdx] === 0) {
            visited[nIdx] = 1;
            stack[stackTop++] = nIdx;
          }
        }
      }
    }

    if (compLen < minArea) {
      for (let k = 0; k < compLen; k++) {
        out[component[k]] = 255;
      }
    }
  }

  return out;
}

/**
 * Light 3x3 cross morphological closing on dark ink (0) to reconnect 1px
 * micro-breaks without thickening letters or merging adjacent characters.
 */
export function morphClose3x3Cross(binary, width, height) {
  const len = width * height;
  const dilated = new Uint8Array(len);
  dilated.fill(255);

  // Dilate dark (0) using 4-neighborhood cross
  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const idx = rowOff + x;
      if (
        binary[idx] === 0 ||
        (x > 0 && binary[idx - 1] === 0) ||
        (x + 1 < width && binary[idx + 1] === 0) ||
        (y > 0 && binary[idx - width] === 0) ||
        (y + 1 < height && binary[idx + width] === 0)
      ) {
        dilated[idx] = 0;
      }
    }
  }

  // Erode dark (0) using 4-neighborhood cross
  const eroded = new Uint8Array(len);
  eroded.fill(255);
  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const idx = rowOff + x;
      if (
        dilated[idx] === 0 &&
        (x === 0 || dilated[idx - 1] === 0) &&
        (x + 1 >= width || dilated[idx + 1] === 0) &&
        (y === 0 || dilated[idx - width] === 0) &&
        (y + 1 >= height || dilated[idx + width] === 0)
      ) {
        eroded[idx] = 0;
      }
    }
  }

  return eroded;
}

function toDataUrl(pngBuffer) {
  return `data:image/png;base64,${pngBuffer.toString('base64')}`;
}

async function resolveInput(input) {
  if (input && typeof input === 'object' && !Buffer.isBuffer(input) && !(input instanceof Uint8Array)) {
    if (typeof input.width === 'number' && typeof input.height === 'number' && input.rgba) {
      return {
        width: input.width,
        height: input.height,
        rgba: input.rgba instanceof Uint8Array ? input.rgba : new Uint8Array(input.rgba),
      };
    }
    throw new Error('Invalid object input: expected { width, height, rgba }');
  }

  if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
    return decodePng(input);
  }

  if (typeof input === 'string') {
    if (input.startsWith('data:image/')) {
      const commaIdx = input.indexOf(',');
      if (commaIdx === -1) throw new Error('Malformed data URL');
      const b64 = input.slice(commaIdx + 1);
      return decodePng(Buffer.from(b64, 'base64'));
    }
    // Check if it looks like a file path vs raw base64
    if (input.length < 512 && /\.(png)$/i.test(input)) {
      const fileBuf = await readFile(input);
      return decodePng(fileBuf);
    }
    const maybeBuf = Buffer.from(input, 'base64');
    if (maybeBuf.length >= 8 && maybeBuf.subarray(0, 8).equals(PNG_SIGNATURE)) {
      return decodePng(maybeBuf);
    }
    const fileBuf = await readFile(input);
    return decodePng(fileBuf);
  }

  throw new Error('Unsupported input type for preprocessImage');
}

/**
 * Preprocess a short-code image and return intermediate stages + multiple
 * PNG variants for visual comparison or OCR downstream selection.
 */
export async function preprocessImage(input, options = {}) {
  const totalStart = performance.now();
  const scale = clampInt(Math.round(Number(options.scale) || 3), 1, 6);
  const denoiseStrength = clampInt(
    options.denoiseStrength === undefined ? 1 : Math.round(Number(options.denoiseStrength)),
    0,
    2,
  );
  const removeHorizontalLines = options.removeHorizontalLines !== false;
  const thresholdBias = Math.min(0.35, Math.max(0.02, Number(options.thresholdBias) || 0.12));
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;

  const steps = [];
  const stages = [];

  const report = (id, label, startTime, detail) => {
    const durationMs = Number((performance.now() - startTime).toFixed(2));
    const entry = { id, label, durationMs, detail };
    steps.push(entry);
    if (onProgress) onProgress(entry);
    return durationMs;
  };

  // Step 1: Decode input image
  let t0 = performance.now();
  const decoded = await resolveInput(input);
  report(
    'decode',
    'Đọc & giải mã ảnh gốc',
    t0,
    `Kích thước gốc ${decoded.width}×${decoded.height}px`,
  );

  // Step 2: Bicubic upscale
  t0 = performance.now();
  const upscaled = upscaleBicubicRgba(decoded.rgba, decoded.width, decoded.height, scale);
  const upscaledPng = encodePngRgba(upscaled.rgba, upscaled.width, upscaled.height);
  const upscaleMs = report(
    'upscale',
    `Phóng to ảnh ${scale}x (Bicubic)`,
    t0,
    `${decoded.width}×${decoded.height} → ${upscaled.width}×${upscaled.height}px`,
  );
  stages.push({
    id: 'stage_01_upscaled',
    title: `Bước 1: Phóng to ${scale}x (Bicubic)`,
    description: 'Nội suy Catmull-Rom giữ nét mảnh mượt, tránh răng cưa.',
    width: upscaled.width,
    height: upscaled.height,
    durationMs: upscaleMs,
    base64: toDataUrl(upscaledPng),
  });

  // Step 3: Grayscale & contrast normalization
  t0 = performance.now();
  const gray = toGrayscale(upscaled.rgba, upscaled.width, upscaled.height);
  const contrastGray = normalizeContrast(gray, upscaled.width, upscaled.height, 0.01, 0.98);
  const contrastPng = encodePngGray(contrastGray, upscaled.width, upscaled.height);
  const contrastMs = report(
    'grayscale_contrast',
    'Chuyển thang xám & tăng tương phản',
    t0,
    'BT.601 grayscale + percentile stretch + unsharp mask nhẹ',
  );
  stages.push({
    id: 'stage_02_grayscale_contrast',
    title: 'Bước 2: Thang xám & Tăng tương phản',
    description: 'Chuẩn hóa dải sáng và làm rõ biên nét ký tự.',
    width: upscaled.width,
    height: upscaled.height,
    durationMs: contrastMs,
    base64: toDataUrl(contrastPng),
  });

  // Step 4: Denoise (median filter)
  t0 = performance.now();
  let denoisedGray = contrastGray;
  for (let pass = 0; pass < denoiseStrength; pass++) {
    denoisedGray = medianFilter3x3(denoisedGray, upscaled.width, upscaled.height);
  }
  const denoisedPng = encodePngGray(denoisedGray, upscaled.width, upscaled.height);
  const denoiseMs = report(
    'denoise',
    'Khử nhiễu hạt nền (Median 3×3)',
    t0,
    denoiseStrength === 0 ? 'Bỏ qua (cường độ = 0)' : `Lọc median ${denoiseStrength} lượt`,
  );
  stages.push({
    id: 'stage_03_denoised',
    title: 'Bước 3: Khử nhiễu hạt nền',
    description: denoiseStrength === 0
      ? 'Không lọc median (giữ nguyên pixel gốc).'
      : `Lọc median 3×3 (${denoiseStrength} lượt) loại hạt nhiễu mà giữ nét mảnh.`,
    width: upscaled.width,
    height: upscaled.height,
    durationMs: denoiseMs,
    base64: toDataUrl(denoisedPng),
  });

  // Step 5: Optional horizontal strike-through line suppression
  let lineSuppressedGray = denoisedGray;
  let lineSuppressMs = 0;
  if (removeHorizontalLines) {
    t0 = performance.now();
    lineSuppressedGray = suppressHorizontalLines(
      denoisedGray,
      upscaled.width,
      upscaled.height,
      scale,
    );
    const linePng = encodePngGray(lineSuppressedGray, upscaled.width, upscaled.height);
    lineSuppressMs = report(
      'suppress_lines',
      'Giảm đường gạch ngang cắt ký tự',
      t0,
      'Phát hiện đoạn ngang dài & bảo toàn giao điểm nét chữ',
    );
    stages.push({
      id: 'stage_04_line_suppressed',
      title: 'Bước 4: Khử đường gạch ngang',
      description: 'Xóa nền đường gạch ngang ở vùng trống, giữ lại phần giao với nét chữ.',
      width: upscaled.width,
      height: upscaled.height,
      durationMs: lineSuppressMs,
      base64: toDataUrl(linePng),
    });
  }

  // Step 6: Build output variants
  const windowRadius = Math.max(6, Math.round(scale * 4.5));
  const minArea = Math.max(4, Math.round(scale * scale * 1.4));

  // Variant 3: Denoised + adaptive threshold + speckle cleanup (no horizontal line removal)
  t0 = performance.now();
  const threshRaw = adaptiveThreshold(
    denoisedGray,
    upscaled.width,
    upscaled.height,
    windowRadius,
    thresholdBias,
  );
  const threshClean = removeSmallComponents(threshRaw, upscaled.width, upscaled.height, minArea);
  const threshCleanPng = encodePngGray(threshClean, upscaled.width, upscaled.height);
  const threshMs = report(
    'variant_threshold',
    'Ngưỡng thích ứng & lọc nhiễu đốm',
    t0,
    `Cửa sổ bán kính ${windowRadius}px, loại đốm < ${minArea}px`,
  );

  // Variant 4: Line-suppressed + adaptive threshold + speckle cleanup + light closing
  let lineCleanPng = threshCleanPng;
  let lineCleanMs = threshMs;
  if (removeHorizontalLines) {
    t0 = performance.now();
    const lineThresh = adaptiveThreshold(
      lineSuppressedGray,
      upscaled.width,
      upscaled.height,
      windowRadius,
      thresholdBias,
    );
    const lineNoSpeckle = removeSmallComponents(lineThresh, upscaled.width, upscaled.height, minArea);
    const lineClosed = morphClose3x3Cross(lineNoSpeckle, upscaled.width, upscaled.height);
    lineCleanPng = encodePngGray(lineClosed, upscaled.width, upscaled.height);
    lineCleanMs = report(
      'variant_line_clean',
      'Biến thể sạch đường gạch & nối nét mảnh',
      t0,
      'Ngưỡng thích ứng + lọc đốm + đóng hình thái học 3×3 chữ thập',
    );
  }

  const totalDurationMs = Number((performance.now() - totalStart).toFixed(2));

  const variants = [
    {
      id: '01_upscaled',
      title: '01_upscaled',
      description: `Phóng to ${scale}x bằng nội suy Bicubic (giữ màu & nét mảnh mượt).`,
      recommended: false,
      width: upscaled.width,
      height: upscaled.height,
      durationMs: upscaleMs,
      byteLength: upscaledPng.length,
      pngBuffer: upscaledPng,
      base64: toDataUrl(upscaledPng),
    },
    {
      id: '02_contrast_clean',
      title: '02_contrast_clean',
      description: 'Thang xám tăng tương phản + khử nhiễu hạt (giữ anti-aliasing).',
      recommended: false,
      width: upscaled.width,
      height: upscaled.height,
      durationMs: Number((contrastMs + denoiseMs).toFixed(2)),
      byteLength: denoisedPng.length,
      pngBuffer: denoisedPng,
      base64: toDataUrl(denoisedPng),
    },
    {
      id: '03_denoised_threshold',
      title: '03_denoised_threshold',
      description: 'Nhị phân hóa thích ứng + lọc đốm nhiễu (giữ nguyên gạch ngang nếu có).',
      recommended: !removeHorizontalLines,
      width: upscaled.width,
      height: upscaled.height,
      durationMs: threshMs,
      byteLength: threshCleanPng.length,
      pngBuffer: threshCleanPng,
      base64: toDataUrl(threshCleanPng),
    },
    {
      id: '04_line_removed_clean',
      title: '04_line_removed_clean',
      description: removeHorizontalLines
        ? 'Đã khử đường gạch ngang + ngưỡng thích ứng + lọc đốm + nối nét mảnh.'
        : 'Giống 03_denoised_threshold (tùy chọn khử đường gạch ngang đang tắt).',
      recommended: removeHorizontalLines,
      width: upscaled.width,
      height: upscaled.height,
      durationMs: removeHorizontalLines ? Number((lineSuppressMs + lineCleanMs).toFixed(2)) : threshMs,
      byteLength: lineCleanPng.length,
      pngBuffer: lineCleanPng,
      base64: toDataUrl(lineCleanPng),
    },
  ];

  return {
    meta: {
      originalWidth: decoded.width,
      originalHeight: decoded.height,
      scaledWidth: upscaled.width,
      scaledHeight: upscaled.height,
      scale,
      totalDurationMs,
      optionsUsed: {
        scale,
        denoiseStrength,
        removeHorizontalLines,
        thresholdBias,
      },
    },
    steps,
    stages,
    variants,
  };
}

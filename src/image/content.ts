/**
 * The content bits: a few keyed signs of the picture's coarse layout.
 *
 * The picture is reduced to 64×64 brightnesses (as src/image/likeness.ts does), the lowest
 * LOW×LOW coefficients of its cosine transform (without the mean) are taken, each weighted by its
 * frequency so that no single one rules, and projected onto keyed random directions. The sign of
 * a projection is a bit; its size against the others' is how far the bit is from flipping.
 *
 * Keyed: whoever does not hold the key cannot tell which side of a threshold a picture falls on,
 * so a picture cannot be chosen or retouched to share another's bits without asking a detector.
 */
import { pixelKernel, type PixelKernel } from "./kernel.ts";
import type { RgbaImage } from "./mark.ts";

export const SIZE = 64;

/**
 * The picture as 64×64 brightnesses (area average; transparent reads as white), or null for one too
 * small or too uniform. compiled: the pixel loop is run by the compiled kernel where there is one
 * (the same numbers); it gives up whatever the kernel's memory held. Or the picture is already in
 * that kernel's memory at `at` (image.data is not read) and what is there is kept.
 */
export function reduce(image: RgbaImage, compiled: boolean | { kernel: PixelKernel; at: number } = false): Float64Array | null {
  const { width, height } = image;
  const held = typeof compiled === "object" ? compiled : null;
  const data = held ? new Uint8Array(held.kernel.memory.buffer, held.at, 4 * width * height) : image.data;
  if (width < 32 || height < 32) return null;
  // Each pixel is shared between the bins it overlaps (exact area average): a mirrored or resampled
  // copy then reduces to the same grid, which a floor() of the pixel index does not give.
  const spread = (length: number): Spread => {
    const bin: number[] = [];
    const share: number[] = [];
    const from = new Int32Array(length + 1);
    for (let x = 0; x < length; x++) {
      const lo = (x * SIZE) / length;
      const hi = ((x + 1) * SIZE) / length;
      for (let k = Math.floor(lo + 1e-9); k < hi - 1e-9 && k < SIZE; k++) {
        bin.push(k);
        share.push(Math.min(hi, k + 1) - Math.max(lo, k));
      }
      from[x + 1] = bin.length;
    }
    return { bin: Int32Array.from(bin), share: Float64Array.from(share), from };
  };
  const cols = spread(width);
  const rows = spread(height);
  const done = compiled ? reduceInKernel(data, width, height, cols, rows, held) : null;
  const reduced = done ?? new Float64Array(SIZE * SIZE);
  const row = new Float64Array(SIZE);
  // Where the kernel had no room it may still have grown: the picture is read from its memory as it now is.
  const pixels = held && !done ? new Uint8Array(held.kernel.memory.buffer, held.at, 4 * width * height) : data;
  for (let y = 0; y < height && !done; y++) {
    row.fill(0);
    for (let x = 0, p = 4 * y * width; x < width; x++, p += 4) {
      const alpha = pixels[p + 3]! / 255;
      const luma = (0.299 * pixels[p]! + 0.587 * pixels[p + 1]! + 0.114 * pixels[p + 2]!) * alpha + 255 * (1 - alpha);
      for (let k = cols.from[x]!; k < cols.from[x + 1]!; k++) row[cols.bin[k]!]! += luma * cols.share[k]!;
    }
    for (let k = rows.from[y]!; k < rows.from[y + 1]!; k++) {
      const base = rows.bin[k]! * SIZE;
      const s = rows.share[k]!;
      for (let i = 0; i < SIZE; i++) reduced[base + i]! += row[i]! * s;
    }
  }
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < reduced.length; i++) {
    if (reduced[i]! < min) min = reduced[i]!;
    if (reduced[i]! > max) max = reduced[i]!;
  }
  if (max - min < 6) return null;
  return reduced;
}

interface Spread { bin: Int32Array; share: Float64Array; from: Int32Array }

/** The pixel loop of reduce in the compiled kernel; null where there is none or it has no room. held: the picture is in its memory already. */
function reduceInKernel(data: Uint8Array | Uint8ClampedArray, width: number, height: number, cols: Spread, rows: Spread, held: { kernel: PixelKernel; at: number } | null): Float64Array | null {
  if (width * height > 16_000_000) return null;
  const kernel = held ? held.kernel : pixelKernel();
  if (!kernel) return null;
  if (!held) kernel.reset();
  const at = [held ? 0 : 4 * width * height, 4 * cols.bin.length, 8 * cols.share.length, 4 * cols.from.length, 4 * rows.bin.length, 8 * rows.share.length, 4 * rows.from.length, 8 * SIZE, 8 * SIZE * SIZE, 8 * width, 4 * cols.bin.length, 4 * (SIZE + 1)].map((bytes) => kernel.alloc(bytes));
  if (held) at[0] = held.at;
  if (at.some((p) => !p)) return null;
  const [pData, pCbin, pCshare, pCfrom, pRbin, pRshare, pRfrom, pRow, pReduced, pLuma, pKx, pStart] = at as [number, number, number, number, number, number, number, number, number, number, number, number];
  const buffer = kernel.memory.buffer;
  if (!held) new Uint8Array(buffer, pData, 4 * width * height).set(data.subarray(0, 4 * width * height));
  new Int32Array(buffer, pCbin, cols.bin.length).set(cols.bin);
  new Float64Array(buffer, pCshare, cols.share.length).set(cols.share);
  new Int32Array(buffer, pCfrom, cols.from.length).set(cols.from);
  new Int32Array(buffer, pRbin, rows.bin.length).set(rows.bin);
  new Float64Array(buffer, pRshare, rows.share.length).set(rows.share);
  new Int32Array(buffer, pRfrom, rows.from.length).set(rows.from);
  kernel.lightReduce(pData, width, height, pCbin, pCshare, pCfrom, pRbin, pRshare, pRfrom, SIZE, pRow, pReduced, pLuma, pKx, pStart);
  return new Float64Array(buffer, pReduced, SIZE * SIZE).slice();
}

/**
 * reduce from a model of the picture (./large.ts): the brightness of each block of f x f pixels
 * (ws x hs blocks of a width x height picture) and its alpha as a share, each block taken as even
 * all over. The same area average, to within what varies inside a block.
 */
export function reduceFrom(level: Float32Array, alpha: Float32Array, ws: number, hs: number, f: number, width: number, height: number): Float64Array | null {
  if (width < 32 || height < 32) return null;
  const spread = (blocks: number, length: number): { bin: number[]; share: number[]; from: Int32Array } => {
    const bin: number[] = [], share: number[] = [], from = new Int32Array(blocks + 1);
    for (let b = 0; b < blocks; b++) {
      const lo = (b * f * SIZE) / length, hi = (Math.min(length, (b + 1) * f) * SIZE) / length;
      for (let k = Math.floor(lo + 1e-9); k < hi - 1e-9 && k < SIZE; k++) { bin.push(k); share.push(Math.min(hi, k + 1) - Math.max(lo, k)); }
      from[b + 1] = bin.length;
    }
    return { bin, share, from };
  };
  const cols = spread(ws, width), rows = spread(hs, height);
  const reduced = new Float64Array(SIZE * SIZE), row = new Float64Array(SIZE);
  for (let Y = 0; Y < hs; Y++) {
    row.fill(0);
    for (let X = 0; X < ws; X++) {
      const a = alpha[Y * ws + X]!, v = level[Y * ws + X]! * a + 255 * (1 - a);
      for (let k = cols.from[X]!; k < cols.from[X + 1]!; k++) row[cols.bin[k]!]! += v * cols.share[k]!;
    }
    for (let k = rows.from[Y]!; k < rows.from[Y + 1]!; k++) {
      const base = rows.bin[k]! * SIZE, s = rows.share[k]!;
      for (let i = 0; i < SIZE; i++) reduced[base + i]! += row[i]! * s;
    }
  }
  let min = Infinity, max = -Infinity;
  for (let i = 0; i < reduced.length; i++) { if (reduced[i]! < min) min = reduced[i]!; if (reduced[i]! > max) max = reduced[i]!; }
  return max - min < 6 ? null : reduced;
}

/**
 * The eight ways round a picture can lie. orientation o = swap + 2·flipX + 4·flipY: the grid read
 * with its axes swapped and/or its columns and rows reversed. o = 0 is the copy as it is.
 */
export function oriented(reduced: Float64Array, o: number): Float64Array {
  if (o === 0) return reduced;
  const swap = o & 1, flipX = o & 2, flipY = o & 4;
  const grid = new Float64Array(SIZE * SIZE);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const a = swap ? y : x;
      const b = swap ? x : y;
      grid[y * SIZE + x] = reduced[(flipY ? SIZE - 1 - b : b) * SIZE + (flipX ? SIZE - 1 - a : a)]!;
    }
  }
  return grid;
}

const bases = new Map<number, Float64Array>();
function cosines(low: number): Float64Array {
  let basis = bases.get(low);
  if (basis) return basis;
  basis = new Float64Array(low * SIZE);
  for (let k = 0; k < low; k++) for (let n = 0; n < SIZE; n++) basis[k * SIZE + n] = Math.sqrt((k ? 2 : 1) / SIZE) * Math.cos((Math.PI / SIZE) * (n + 0.5) * k);
  bases.set(low, basis);
  return basis;
}

/** The lowest low×low cosine coefficients, [vertical k][horizontal j]; (0,0) is the mean. */
export function lowCoefficients(reduced: Float64Array, low: number): Float64Array {
  const d = cosines(low);
  const rows = new Float64Array(low * SIZE);
  for (let k = 0; k < low; k++) {
    for (let x = 0; x < SIZE; x++) {
      let sum = 0;
      for (let y = 0; y < SIZE; y++) sum += d[k * SIZE + y]! * reduced[y * SIZE + x]!;
      rows[k * SIZE + x] = sum;
    }
  }
  const out = new Float64Array(low * low);
  for (let k = 0; k < low; k++) {
    for (let j = 0; j < low; j++) {
      let sum = 0;
      for (let x = 0; x < SIZE; x++) sum += rows[k * SIZE + x]! * d[j * SIZE + x]!;
      out[k * low + j] = sum;
    }
  }
  return out;
}

export function sfc32(a: number, b: number, c: number, d: number): () => number {
  return () => {
    a |= 0; b |= 0; c |= 0; d |= 0;
    const t = (((a + b) | 0) + d) | 0;
    d = (d + 1) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    c = (c + t) | 0;
    return (t >>> 0) / 4294967296;
  };
}

export interface Directions {
  low: number;
  count: number;
  /** count × low² weights; the mean's is zero. */
  weights: Float64Array;
  /** The frequency weight of each coefficient (for the norm). */
  tilt: Float64Array;
}

/** count keyed directions over the low×low coefficients; tilt: the power of the frequency each coefficient is weighted by. */
export function directions(seed: Uint32Array, low: number, count: number, tilt: number): Directions {
  const random = sfc32(seed[0]!, seed[1]!, seed[2]!, seed[3]!);
  for (let i = 0; i < 16; i++) random();
  const frequency = new Float64Array(low * low);
  for (let k = 0; k < low; k++) for (let j = 0; j < low; j++) frequency[k * low + j] = k + j === 0 ? 0 : Math.hypot(k, j) ** tilt;
  const weights = new Float64Array(count * low * low);
  for (let i = 0; i < count; i++) {
    for (let c = 0; c < low * low; c++) {
      const u = Math.max(random(), 1e-12);
      weights[i * low * low + c] = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * random()) * frequency[c]!;
    }
  }
  return { low, count, weights, tilt: frequency };
}

/** The projections, each over the length of the weighted coefficients: about unit normal over keys. */
export function project(reduced: Float64Array, d: Directions): Float64Array {
  const c = lowCoefficients(reduced, d.low);
  const cells = d.low * d.low;
  let norm = 0;
  for (let i = 0; i < cells; i++) norm += (c[i]! * d.tilt[i]!) ** 2;
  norm = Math.sqrt(norm) + 1e-12;
  const out = new Float64Array(d.count);
  for (let i = 0; i < d.count; i++) {
    let sum = 0;
    for (let k = 0; k < cells; k++) sum += d.weights[i * cells + k]! * c[k]!;
    out[i] = sum / norm;
  }
  return out;
}

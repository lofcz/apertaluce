/**
 * Perceptual fingerprint of a picture: 256 bits from the low frequencies of
 * its luminance (the picture reduced to 64×64, a 16×16 block of its cosine
 * transform, each coefficient compared with their median). Built like PDQ; the
 * bits are not interchangeable with PDQ's own.
 *
 * Copies that keep the whole picture (thumbnails, recompression, colour or
 * brightness changes) land within a few dozen bits; a crop does not, and is
 * the pixel mark's job. Stored with every marked picture and written into its
 * signed statement, so the statement cannot be moved to another picture.
 *
 * The file is not called after what it computes on purpose: content blockers stop
 * scripts named "fingerprint" in a browser, and with them the whole module graph.
 */
import type { RgbaImage } from "./mark.ts";

const SIZE = 64;
const KEPT = 16;

let basis: Float64Array | null = null;
function cosineBasis(): Float64Array {
  if (basis) return basis;
  basis = new Float64Array(KEPT * SIZE);
  for (let k = 0; k < KEPT; k++) {
    for (let n = 0; n < SIZE; n++) basis[k * SIZE + n] = Math.sqrt(2 / SIZE) * Math.cos((Math.PI / SIZE) * (n + 0.5) * (k + 1));
  }
  return basis;
}

/** The picture as 64×64 brightnesses, or `null` for one too small or too uniform to tell apart. */
function reduce(image: RgbaImage): Float64Array | null {
  const { data, width, height } = image;
  if (width < 32 || height < 32) return null;
  // Area average onto 64×64; transparent pixels read as white paper.
  const reduced = new Float64Array(SIZE * SIZE);
  const weights = new Float64Array(SIZE * SIZE);
  const colBin = new Int32Array(width);
  for (let x = 0; x < width; x++) colBin[x] = Math.min(SIZE - 1, Math.floor((x * SIZE) / width));
  for (let y = 0; y < height; y++) {
    const rowBase = Math.min(SIZE - 1, Math.floor((y * SIZE) / height)) * SIZE;
    for (let x = 0; x < width; x++) {
      const p = 4 * (y * width + x);
      const alpha = data[p + 3]! / 255;
      const luma = 0.299 * data[p]! + 0.587 * data[p + 1]! + 0.114 * data[p + 2]!;
      const bin = rowBase + colBin[x]!;
      reduced[bin]! += luma * alpha + 255 * (1 - alpha);
      weights[bin]!++;
    }
  }
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < reduced.length; i++) {
    reduced[i] = weights[i]! ? reduced[i]! / weights[i]! : 255;
    if (reduced[i]! < min) min = reduced[i]!;
    if (reduced[i]! > max) max = reduced[i]!;
  }
  // A blank or near-blank picture has no structure to fingerprint.
  if (max - min < 6) return null;
  return reduced;
}

function hash(reduced: Float64Array): string {
  const d = cosineBasis();
  const rows = new Float64Array(KEPT * SIZE);
  for (let k = 0; k < KEPT; k++) {
    for (let x = 0; x < SIZE; x++) {
      let sum = 0;
      for (let y = 0; y < SIZE; y++) sum += d[k * SIZE + y]! * reduced[y * SIZE + x]!;
      rows[k * SIZE + x] = sum;
    }
  }
  const coefficients = new Float64Array(KEPT * KEPT);
  for (let k = 0; k < KEPT; k++) {
    for (let j = 0; j < KEPT; j++) {
      let sum = 0;
      for (let x = 0; x < SIZE; x++) sum += rows[k * SIZE + x]! * d[j * SIZE + x]!;
      coefficients[k * KEPT + j] = sum;
    }
  }
  const sorted = Float64Array.from(coefficients).sort();
  const median = (sorted[127]! + sorted[128]!) / 2;
  let hex = "";
  for (let i = 0; i < 256; i += 4) {
    let nibble = 0;
    for (let b = 0; b < 4; b++) if (coefficients[i + b]! > median) nibble |= 8 >> b;
    hex += nibble.toString(16);
  }
  return hex;
}

/** 64 hex digits, or `null` for a picture too small or too uniform to tell apart. */
export function pictureFingerprint(image: RgbaImage): string | null {
  const reduced = reduce(image);
  return reduced ? hash(reduced) : null;
}

/**
 * The fingerprints of a copy set upright again, for a copy the pixel mark found mirrored or turned
 * by quarter turns: the mark says whether the copy is a mirror image, not which of the four ways
 * round it lies, so all four of that kind are returned (the copy as it is first, when it is not
 * mirrored). Turning the 64×64 brightnesses stands in for turning the picture.
 * @internal
 */
export function fingerprintsUpright(image: RgbaImage, mirrored: boolean, turned: boolean): string[] {
  const reduced = reduce(image);
  if (!reduced) return [];
  const out: string[] = [];
  const grid = new Float64Array(SIZE * SIZE);
  for (const [swap, flipX, flipY] of [[0, 0, 0], [0, 1, 1], [1, 1, 0], [1, 0, 1], [0, 1, 0], [0, 0, 1], [1, 0, 0], [1, 1, 1]] as const) {
    // A mirror image is an odd number of: axes swapped, left and right swapped, top and bottom swapped.
    if (((swap + flipX + flipY) % 2 === 1) !== mirrored) continue;
    if (!mirrored && !turned && swap + flipX + flipY > 0) continue;
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        const a = swap ? y : x;
        const b = swap ? x : y;
        grid[y * SIZE + x] = reduced[(flipY ? SIZE - 1 - b : b) * SIZE + (flipX ? SIZE - 1 - a : a)]!;
      }
    }
    out.push(hash(grid));
  }
  return out;
}

const BITS = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];

/** Number of differing bits between two fingerprints (0–256). */
export function fingerprintDistance(a: string, b: string): number {
  if (a.length !== 64 || b.length !== 64) return 256;
  let distance = 0;
  for (let i = 0; i < 64; i++) distance += BITS[Number.parseInt(a[i]!, 16) ^ Number.parseInt(b[i]!, 16)]!;
  return distance;
}

/**
 * Two pictures within this many bits are the same picture. Measured in
 * the application this came from, on 477 pictures: 2 of 113,526 pairs of different pictures within it.
 */
export const FINGERPRINT_MATCH_BITS = 40;

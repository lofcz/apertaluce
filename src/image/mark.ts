/**
 * Imperceptible pixel mark for pictures: one keyed, band-limited
 * noise tile repeated across the picture and added to its luminance at about
 * one grey level (more where texture hides it).
 *
 * Why a repeated tile: a copy that was scaled, cropped or pasted into a larger
 * screen capture no longer has the picture's own frame, so the detector cannot
 * line anything up with the picture edges. A periodic pattern needs no frame:
 * the detector folds the suspect at a candidate period and correlates the fold
 * with the key tile over every cyclic shift at once. Scale is the period,
 * a crop is a shift.
 *
 * Rotation and mirroring move the tile grid itself. For those the tile also
 * holds a few plain sinusoids (the synchronisation peaks): in the suspect's
 * Fourier magnitude they are sharp points, untouched by crops and shifts, that
 * turn and scale with the picture. The detector finds the constellation, reads
 * off rotation, scale, mirror and stretch, and folds along the recovered grid.
 * This is the long-established tiled spread-spectrum design with a Fourier
 * synchronisation signal; nothing in it is learned.
 *
 * The tile is derived from a secret key, so reading or forging the mark needs
 * the key; the mark carries one bit (ours / not ours) per key.
 */
import { fft2d, toComplex } from "../fft.ts";
import { pixelKernel } from "./kernel.ts";

export interface RgbaImage {
  data: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
}

/** Bump when the tile layout changes; old keys keep detecting old pictures. */
export const PIXEL_MARK_SCHEME = 3;

/** Canonical tile resolution (cells per side). */
const TILE = 128;
/** Tiles across the picture's shorter side at embed time. */
export const TILES_PER_SHORT_SIDE = 4;
/**
 * The pattern has two parts, by cycles per tile. The coarse part (`BAND_LO` to `BAND_SPLIT`) is
 * what a reduced copy keeps, but nothing in a picture hides a coarse pattern, so it is written
 * faintly. The fine part (`BAND_SPLIT` to `BAND_HI`) has the grain of texture and is written only
 * into texture, where it is as strong as the texture allows.
 */
const BAND_LO = 3;
const BAND_SPLIT = 26;
const BAND_HI = 48;
/** Upper edge of the rings a copy reduced to a quarter and less still holds. */
const BAND_LOW_HI = 12;

/**
 * Synchronisation peaks: plain sinusoids in the tile, sharp points in a copy's spectrum that
 * turn and scale with it. Each part of the mark has its own eight. Those of the coarse part
 * survive a reduction to a third; they hold two thirds of that part's energy
 * (`COARSE_SYNC` each, next to unit-variance noise), because a faint pattern is found by its
 * peaks or not at all. Those of the fine part (`FINE_SYNC` each) sit at the grain of texture
 * and are as strong as the texture lets the fine part be: a copy that is not much reduced is
 * found by them even when the picture is texture all over.
 */
const SYNC_PEAKS = 8;
const COARSE_SYNC = 0.5;
const FINE_SYNC = 0.225;
const FINE_SYNC_RADIUS_MIN = 30;
const FINE_SYNC_RADIUS_MAX = 44;
/**
 * Their radii in cycles per tile: low enough to survive a reduction to a third, high enough to stay
 * clear of picture structure. Measured on textured illustrations (docs/MEASURED.md): at
 * 6–13.5 a quarter-area crop was found in 2 of 10, at 10–18 in 9 of 10; flat pictures do not care.
 */
const SYNC_RADIUS_MIN = 10;
const SYNC_RADIUS_MAX = 18;

export interface PixelKey {
  /** The detector's reference: the coarse and the fine tile added up, TILE×TILE. */
  tile: Float32Array;
  /** The coarse and the fine part, each of unit variance (the embedder scales them separately). */
  coarse: Float32Array;
  fine: Float32Array;
  /** The lowest rings alone (what a thumbnail keeps), unit variance: written where the picture's own shapes carry it. */
  low: Float32Array;
  /** Tile frequencies (cycles per tile) of the synchronisation peaks: the coarse part's eight, then the fine part's. */
  sync: Array<[number, number]>;
  /** conj(FFT(tile)) restricted to the band, per fold size. */
  spectra: Map<number, Float64Array>;
  id: string;
}

function sfc32(a: number, b: number, c: number, d: number): () => number {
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

/** Radial weight of the pattern band (smooth edges, so resampling does not ring). */
function bandWeight(radius: number, lo: number, hi: number): number {
  if (radius < lo - 1 || radius > hi + 2) return 0;
  const rise = Math.min(1, Math.max(0, radius - (lo - 1)));
  const fall = Math.min(1, Math.max(0, (hi + 2 - radius) / 2));
  return rise * fall;
}

/** Derives the tile of a key. `secret` is any byte string with at least 128 bits of entropy. */
export async function derivePixelKey(secret: Uint8Array | string, id = "k1"): Promise<PixelKey> {
  const bytes = typeof secret === "string" ? new TextEncoder().encode(secret) : secret;
  const label = new TextEncoder().encode(`pixel-mark/${PIXEL_MARK_SCHEME}/`);
  const input = new Uint8Array(label.length + bytes.length);
  input.set(label);
  input.set(bytes, label.length);
  const digest = new Uint32Array(await crypto.subtle.digest("SHA-256", input));
  const random = sfc32(digest[0]!, digest[1]!, digest[2]!, digest[3]!);
  for (let i = 0; i < 16; i++) random();

  // White Gaussian noise, band-passed in the frequency domain into the two parts.
  const white = new Float64Array(2 * TILE * TILE);
  for (let i = 0; i < TILE * TILE; i++) {
    const u = Math.max(random(), 1e-12);
    white[2 * i] = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * random());
  }
  fft2d(white, TILE);
  const part = (lo: number, hi: number, slope: number): Float32Array => {
    const grid = white.slice();
    for (let v = 0; v < TILE; v++) {
      const fv = v <= TILE / 2 ? v : v - TILE;
      for (let u = 0; u < TILE; u++) {
        const fu = u <= TILE / 2 ? u : u - TILE;
        const radius = Math.hypot(fu, fv);
        // Coarse part: amplitude falls as 1/r, so every octave carries the same energy and the
        // rings that survive a small thumbnail hold a fair share of the mark (measured on 256 px
        // JPEG thumbnails: 8/8 found, against 7/8 with 1/sqrt(r)). Fine part: flat.
        const w = bandWeight(radius, lo, hi) / Math.max(1, radius) ** slope;
        grid[2 * (v * TILE + u)]! *= w;
        grid[2 * (v * TILE + u) + 1]! *= w;
      }
    }
    fft2d(grid, TILE, true);
    const out = new Float32Array(TILE * TILE);
    for (let i = 0; i < TILE * TILE; i++) out[i] = grid[2 * i]!;
    return out;
  };
  const unit = (values: Float32Array): Float32Array => {
    let sumSq = 0;
    for (let i = 0; i < values.length; i++) sumSq += values[i]! ** 2;
    const norm = 1 / Math.sqrt(sumSq / values.length);
    for (let i = 0; i < values.length; i++) values[i]! *= norm;
    return values;
  };
  const coarse = unit(part(BAND_LO, BAND_SPLIT, 1));
  const fine = unit(part(BAND_SPLIT + 3, BAND_HI, 0));

  // Synchronisation peaks: directions spread over the half-turn (the other half is their mirror
  // image in a real picture's spectrum), every radius different, so one rotation and one scale
  // fit the constellation, and its mirror image fits only a mirrored picture.
  const constellation = (radiusMin: number, radiusMax: number): Array<[number, number]> => {
    const points: Array<[number, number]> = [];
    for (let i = 0; i < SYNC_PEAKS; i++) {
      for (let attempt = 0; attempt < 50; attempt++) {
        const angle = ((i + 0.15 + 0.7 * random()) * Math.PI) / SYNC_PEAKS;
        const radius = radiusMin + ((i * 5) % SYNC_PEAKS + random()) * ((radiusMax - radiusMin) / SYNC_PEAKS);
        const u = Math.round(radius * Math.cos(angle));
        const v = Math.round(radius * Math.sin(angle));
        if (points.some(([pu, pv]) => (pu === u && pv === v) || (pu === -u && pv === -v) || Math.abs(Math.hypot(pu, pv) - Math.hypot(u, v)) < 0.35)) continue;
        points.push([u, v]);
        break;
      }
    }
    return points;
  };
  const addPeaks = (target: Float32Array, points: Array<[number, number]>, amplitude: number) => {
    for (const [u, v] of points) {
      const phase = 2 * Math.PI * random();
      for (let y = 0; y < TILE; y++) {
        for (let x = 0; x < TILE; x++) target[y * TILE + x]! += amplitude * Math.SQRT2 * Math.cos((2 * Math.PI * (u * x + v * y)) / TILE + phase);
      }
    }
  };
  const coarseSync = constellation(SYNC_RADIUS_MIN, SYNC_RADIUS_MAX);
  const fineSync = constellation(FINE_SYNC_RADIUS_MIN, FINE_SYNC_RADIUS_MAX);
  addPeaks(coarse, coarseSync, COARSE_SYNC);
  addPeaks(fine, fineSync, FINE_SYNC);
  const sync = [...coarseSync, ...fineSync];
  unit(coarse);
  unit(fine);
  const low = unit(part(BAND_LO, BAND_LOW_HI, 1));
  const tile = new Float32Array(TILE * TILE);
  for (let i = 0; i < tile.length; i++) tile[i] = coarse[i]! + fine[i]! + low[i]!;
  return { tile, coarse, fine, low, sync, spectra: new Map(), id };
}

/** conj(FFT) of the key tile sampled on an `n`×`n` fold grid, limited to frequencies up to `maxRadius`. */
function keySpectrum(key: PixelKey, n: number): Float64Array {
  const cached = key.spectra.get(n);
  if (cached) return cached;
  const step = TILE / n;
  const sampled = new Float64Array(n * n);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      // Box average of the canonical tile over the fold bin.
      let sum = 0;
      for (let dy = 0; dy < step; dy++) for (let dx = 0; dx < step; dx++) sum += key.tile[(y * step + dy) * TILE + x * step + dx]!;
      sampled[y * n + x] = sum / (step * step);
    }
  }
  const spectrum = toComplex(sampled, n);
  fft2d(spectrum, n);
  for (let v = 0; v < n; v++) {
    const fv = v <= n / 2 ? v : v - n;
    for (let u = 0; u < n; u++) {
      const fu = u <= n / 2 ? u : u - n;
      const i = v * n + u;
      // Outside the band the tile holds rounding noise only.
      if (bandWeight(Math.hypot(fu, fv), BAND_LO, BAND_HI) === 0) spectrum[2 * i] = spectrum[2 * i + 1] = 0;
      else spectrum[2 * i + 1] = -spectrum[2 * i + 1]!;
    }
  }
  key.spectra.set(n, spectrum);
  return spectrum;
}

// ─── Shared image helpers ─────────────────────────────────────────────────────

function luminance(image: RgbaImage): Float32Array {
  const { data, width, height } = image;
  const out = new Float32Array(width * height);
  for (let i = 0, p = 0; i < out.length; i++, p += 4) out[i] = 0.299 * data[p]! + 0.587 * data[p + 1]! + 0.114 * data[p + 2]!;
  return out;
}

/** Separable box blur with edge clamping; `radius` in pixels. */
function boxBlur(src: Float32Array, width: number, height: number, radius: number): Float32Array {
  if (radius < 1) return src.slice();
  const tmp = new Float32Array(src.length);
  const out = new Float32Array(src.length);
  const span = 2 * radius + 1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let sum = 0;
    for (let k = -radius; k <= radius; k++) sum += src[row + Math.min(width - 1, Math.max(0, k))]!;
    for (let x = 0; x < width; x++) {
      tmp[row + x] = sum / span;
      sum += src[row + Math.min(width - 1, x + radius + 1)]! - src[row + Math.max(0, x - radius)]!;
    }
  }
  for (let x = 0; x < width; x++) {
    let sum = 0;
    for (let k = -radius; k <= radius; k++) sum += tmp[Math.min(height - 1, Math.max(0, k)) * width + x]!;
    for (let y = 0; y < height; y++) {
      out[y * width + x] = sum / span;
      sum += tmp[Math.min(height - 1, y + radius + 1) * width + x]! - tmp[Math.max(0, y - radius) * width + x]!;
    }
  }
  return out;
}

// ─── Embedding ────────────────────────────────────────────────────────────────

export interface EmbedOptions {
  /** Multiplies the amplitude; 1 is the tuned default. */
  strength?: number;
  /**
   * Multiplies the part a thumbnail keeps (the lowest rings, written on the strokes of edges
   * and into busy ground); 1 is the tuned default, 0 leaves it out. It is the strongest change
   * the mark makes to a picture, and the only part a copy reduced to a third and less is found by.
   */
  thumbnail?: number;
}

/**
 * How strong each part of the mark is at each place (grey levels, standard
 * deviation), from what the picture itself hides there.
 *
 * The coarse part stays a fraction of a grey level everywhere and is written
 * by dithering: what lands in the file is single-level grain, never a visible
 * blotch or step on flat colour. The fine part is written only where the
 * picture has fine detail of its own, `FINE_SLOPE` grey levels of mark per
 * grey level of detail: noise two fifths as strong as the texture it sits in
 * raises that texture's contrast by about 8 %, under what the eye tells apart.
 * A line or an edge is not texture: the detail is taken as the lowest of its
 * neighbourhood, so flat ground beside a line, and the inside of a drawn
 * shape, stay flat.
 */
const COARSE_FLOOR = 0.44;
const COARSE_SLOPE = 0.05;
const COARSE_CEIL = 0.8;
const FINE_SLOPE = 0.4;
const FINE_CEIL = 4;
/** Detail under this (grey levels) is sensor grain or compression residue, not texture. */
const DETAIL_FREE = 0.8;
/**
 * On the stroke of a line or an edge itself (never beside it): a share of how far the pixels
 * there differ from their surroundings, counted above `EDGE_FREE` grey levels and up to
 * `EDGE_CEIL`. The coarse part gets `EDGE_COARSE` of it.
 */
/**
 * The lowest rings in busy ground: this share of what such ground hides (see the amplitude
 * map), where the picture changes by more than `LOW_FREE` grey levels at that scale, up to
 * `LOW_CEIL`.
 */
const LOW_SLOPE = 0.5;
const LOW_FREE = 1.5;
const LOW_CEIL = 3;
/** The bare threshold of a coarse pattern on flat ground (grey levels), and that to the power 0.3. */
const LOW_BARE_LEVEL = 0.35;
const LOW_BARE = Math.pow(LOW_BARE_LEVEL, 0.3);
/** The amplitude of the lowest rings for ground that changes by 0, 0.25, … grey levels (the rule above, tabulated). */
const LOW_HIDES = Float32Array.from({ length: 256 }, (_, i) => Math.max(0, Math.min(LOW_CEIL, LOW_SLOPE * (Math.pow(i / 4, 0.7) * LOW_BARE - LOW_BARE_LEVEL))));
/** Cells (of four pixels) within which busy ground must be busy throughout. */
const LOW_REACH = 3;
/**
 * The lowest rings on strokes: every pixel of a line or an edge moves by this share of the
 * step across it (the difference of its neighbours), up to `EDGE_LOW_CEIL` grey levels. It is
 * what moving the edge by that fraction of a pixel would do, and a thumbnail keeps it.
 */
const STROKE_TEXTURE_MAX = 1.5;
const EDGE_SHIFT = 0.13;
const EDGE_LOW_CEIL = 8;
const EDGE_SHARE = 0.12;
const EDGE_FREE = 6;
const EDGE_CEIL = 3;
const EDGE_COARSE = 0.8;

/** Lowest value within `radius` cells: the lowest of three neighbours, taken `radius` times along each axis. */
function minFilter(src: Float32Array, width: number, height: number, radius: number): Float32Array {
  let from: Float32Array = src;
  let to: Float32Array = new Float32Array(src.length);
  const spare: Float32Array = new Float32Array(src.length);
  const swap = () => {
    const next = from === src ? spare : from;
    from = to;
    to = next;
  };
  for (let pass = 0; pass < radius && width > 1; pass++) {
    for (let y = 0; y < height; y++) {
      const row = y * width;
      const end = row + width - 1;
      to[row] = from[row]! < from[row + 1]! ? from[row]! : from[row + 1]!;
      for (let i = row + 1; i < end; i++) {
        let low = from[i]!;
        if (from[i - 1]! < low) low = from[i - 1]!;
        if (from[i + 1]! < low) low = from[i + 1]!;
        to[i] = low;
      }
      to[end] = from[end]! < from[end - 1]! ? from[end]! : from[end - 1]!;
    }
    swap();
  }
  for (let pass = 0; pass < radius && height > 1; pass++) {
    for (let y = 0; y < height; y++) {
      const row = y * width;
      const up = (y > 0 ? y - 1 : 0) * width;
      const down = (y < height - 1 ? y + 1 : y) * width;
      for (let x = 0; x < width; x++) {
        let low = from[row + x]!;
        if (from[up + x]! < low) low = from[up + x]!;
        if (from[down + x]! < low) low = from[down + x]!;
        to[row + x] = low;
      }
    }
    swap();
  }
  return from === src ? src.slice() : from;
}

/** 3×3 mean, separable; at the border, of the cells that exist. */
function blur3(src: Float32Array, width: number, height: number): Float32Array {
  const tmp = new Float32Array(src.length);
  const out = new Float32Array(src.length);
  const third = 1 / 3;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    if (width === 1) { tmp[row] = src[row]!; continue; }
    tmp[row] = (src[row]! + src[row + 1]!) * 0.5;
    for (let i = row + 1, end = row + width - 1; i < end; i++) tmp[i] = (src[i - 1]! + src[i]! + src[i + 1]!) * third;
    tmp[row + width - 1] = (src[row + width - 2]! + src[row + width - 1]!) * 0.5;
  }
  if (height === 1) return tmp;
  for (let x = 0; x < width; x++) {
    out[x] = (tmp[x]! + tmp[width + x]!) * 0.5;
    const last = (height - 1) * width + x;
    out[last] = (tmp[last - width]! + tmp[last]!) * 0.5;
  }
  for (let y = 1; y < height - 1; y++) {
    for (let i = y * width, end = i + width; i < end; i++) out[i] = (tmp[i - width]! + tmp[i]! + tmp[i + width]!) * third;
  }
  return out;
}

/**
 * The two amplitude maps on a grid of cells, `factor` pixels a side (the maps
 * are smooth, or follow a stroke cell by cell; every pixel takes its cell's
 * value). `strength` is folded in.
 */
function amplitudeMap(image: RgbaImage, factor: number, strength: number, lowStrength: number): { coarse: Float32Array; fine: Float32Array; low: Float32Array; stroke: Uint8Array; width: number; height: number; small: Float32Array; smallLow: Float32Array; smallWidth: number; smallHeight: number } {
  const { data, width, height } = image;
  const mw = Math.ceil(width / factor);
  const mh = Math.ceil(height / factor);
  const mean = new Float32Array(mw * mh);
  // Detail finer than a cell: mean absolute deviation inside it.
  const fine = new Float32Array(mw * mh);
  const fullW = Math.floor(width / factor);
  const fullH = Math.floor(height / factor);
  if (factor === 2) {
    // The usual case (pictures of about a megapixel), unrolled; brightness in 1024ths.
    const down = 4 * width;
    for (let my = 0; my < fullH; my++) {
      let p = 8 * my * width;
      for (let i = my * mw, end = i + fullW; i < end; i++, p += 8) {
        const a = 306 * data[p]! + 601 * data[p + 1]! + 117 * data[p + 2]!;
        const b = 306 * data[p + 4]! + 601 * data[p + 5]! + 117 * data[p + 6]!;
        const c = 306 * data[p + down]! + 601 * data[p + down + 1]! + 117 * data[p + down + 2]!;
        const d = 306 * data[p + down + 4]! + 601 * data[p + down + 5]! + 117 * data[p + down + 6]!;
        const sum = a + b + c + d;
        mean[i] = sum * (1 / 4096);
        // |4a − sum| is sixteen times the deviation of a in grey levels × 1024 / 4.
        const da = 4 * a - sum;
        const db = 4 * b - sum;
        const dc = 4 * c - sum;
        const dd = 4 * d - sum;
        fine[i] = ((da < 0 ? -da : da) + (db < 0 ? -db : db) + (dc < 0 ? -dc : dc) + (dd < 0 ? -dd : dd)) * (1 / 16384);
      }
    }
  }
  const cell = new Float32Array(factor * factor);
  for (let my = 0; my < mh; my++) {
    const yEnd = Math.min(height, (my + 1) * factor);
    // After the unrolled pass only the cells cut by the right and bottom border are left.
    for (let mx = factor === 2 && my < fullH ? fullW : 0; mx < mw; mx++) {
      const xEnd = Math.min(width, (mx + 1) * factor);
      let sum = 0;
      let n = 0;
      for (let y = my * factor; y < yEnd; y++) {
        let p = 4 * (y * width + mx * factor);
        for (let x = mx * factor; x < xEnd; x++, p += 4) {
          const v = (306 * data[p]! + 601 * data[p + 1]! + 117 * data[p + 2]!) * (1 / 1024);
          cell[n++] = v;
          sum += v;
        }
      }
      const m = sum / n;
      let deviation = 0;
      for (let k = 0; k < n; k++) deviation += Math.abs(cell[k]! - m);
      mean[my * mw + mx] = m;
      fine[my * mw + mx] = deviation / n;
    }
  }
  // Detail of the two finest octaves only: what has the grain of the fine part and can hide it.
  const smooth = blur3(mean, mw, mh);
  for (let i = 0; i < fine.length; i++) fine[i] = fine[i]! + Math.abs(mean[i]! - smooth[i]!);
  // Texture is judged on a grid twice as coarse again. A line answers within two cells of
  // itself; the lowest value within four cells is then that of the flat ground beside it.
  // Texture has no flat ground that near, and keeps its value.
  const pw = Math.ceil(mw / 2);
  const ph = Math.ceil(mh / 2);
  const pooled = new Float32Array(pw * ph);
  for (let py = 0; py < ph; py++) {
    const rowA = 2 * py * mw;
    const rowB = Math.min(mh - 1, 2 * py + 1) * mw;
    for (let px = 0; px < pw; px++) {
      const xa = 2 * px;
      const xb = Math.min(mw - 1, xa + 1);
      pooled[py * pw + px] = (fine[rowA + xa]! + fine[rowA + xb]! + fine[rowB + xa]! + fine[rowB + xb]!) * 0.25;
    }
  }
  const hidden = blur3(minFilter(pooled, pw, ph, 2), pw, ph);
  // Where the picture is busy at the scale of the lowest rings (foliage, a crowd, a cluttered
  // desk; not one outline on flat ground, which the wide minimum removes), those rings hide in it.
  const pooledMean = new Float32Array(pw * ph);
  for (let py = 0; py < ph; py++) {
    const rowA = 2 * py * mw;
    const rowB = Math.min(mh - 1, 2 * py + 1) * mw;
    for (let px = 0; px < pw; px++) {
      const xa = 2 * px;
      const xb = Math.min(mw - 1, xa + 1);
      pooledMean[py * pw + px] = (mean[rowA + xa]! + mean[rowA + xb]! + mean[rowB + xa]! + mean[rowB + xb]!) * 0.25;
    }
  }
  // How much the picture itself changes within a few cells: it answers only next to the change,
  // so the minimum over a few cells is enough to drop a lone outline and keep ground that is
  // busy throughout.
  // (taken against the four cells two away, so that an even slope, which hides nothing, reads as nothing)
  const local = new Float32Array(pw * ph);
  for (let py = 0; py < ph; py++) {
    const up = Math.max(0, py - 2) * pw;
    const down = Math.min(ph - 1, py + 2) * pw;
    for (let px = 0; px < pw; px++) {
      const left = Math.max(0, px - 2);
      const right = Math.min(pw - 1, px + 2);
      const here = py * pw + px;
      local[here] = Math.abs(pooledMean[here]! - (pooledMean[up + px]! + pooledMean[down + px]! + pooledMean[py * pw + left]! + pooledMean[py * pw + right]!) * 0.25);
    }
  }
  const busy = blur3(minFilter(boxBlur(local, pw, ph, 2), pw, ph, LOW_REACH), pw, ph);
  const low = new Float32Array(mw * mh);
  const stroke = new Uint8Array(mw * mh);
  const coarse = new Float32Array(mw * mh);
  // About how strongly the lowest rings will be written in each cell of the small copy.
  const smallLow = new Float32Array(pw * ph);
  for (let my = 0; my < mh; my++) {
    const from = (my >> 1) * pw;
    for (let mx = 0, i = my * mw; mx < mw; mx++, i++) {
      const detail = hidden[from + (mx >> 1)]! - DETAIL_FREE;
      const texture = detail > 0 ? detail : 0;
      // A change far smaller than the step it sits on does not show, and it is what a flat drawing
      // keeps of the mark after lossy compression and reduction.
      const step = fine[i]! - EDGE_FREE;
      const onEdge = step > 0 ? Math.min(EDGE_CEIL, EDGE_SHARE * step) : 0;
      // A stroke has flat ground beside it. In texture every pixel is a step, and the lowest rings
      // would lie over the whole of it as a film.
      const onStroke = step > 0 && texture < STROKE_TEXTURE_MAX;
      if (onStroke) stroke[i] = 1;
      // What ground that changes by c grey levels hides of a pattern at its own scale: about
      // c^0.7 times the bare threshold^0.3 (Watson's rule for a masked coefficient); half of it is used.
      const crowd = busy[from + (mx >> 1)]!;
      low[i] = crowd > LOW_FREE ? lowStrength * LOW_HIDES[crowd >= 64 ? 255 : (crowd * 4) | 0]! : 0;
      smallLow[from + (mx >> 1)]! += 0.25 * (low[i]! + (onStroke ? lowStrength * 0.5 * Math.min(EDGE_LOW_CEIL, 1.25 * EDGE_SHIFT * fine[i]!) : 0));
      coarse[i] = strength * Math.max(Math.min(COARSE_CEIL, COARSE_FLOOR + COARSE_SLOPE * texture), EDGE_COARSE * onEdge);
      fine[i] = strength * Math.min(FINE_CEIL, Math.max(FINE_SLOPE * texture, onEdge));
    }
  }
  return { coarse, fine, low, stroke, width: mw, height: mh, small: pooledMean, smallLow, smallWidth: pw, smallHeight: ph };
}

/**
 * The amplitude of the shaped pattern against the keyed one's (see shapeLow). Measured on 29
 * pictures, thumbnails of 512 to 256 px, under one detector (docs/MEASURED.md): the keyed
 * pattern at 1 was found in 106 of 145, the shaped one in 116 at 1, 103 at 0.8, 85 at 0.7.
 * At 0.8 it finds what the keyed one found, for a fifth less amplitude.
 */
const SHAPED_LEVEL = 0.8;
/**
 * What stands in a ring bin of a small copy besides the picture (the change JPEG and the
 * reduction make), as a share of the picture's mean there. It keeps a bin the picture leaves
 * nearly empty from counting as won by a breath of pattern.
 */
const SHAPED_NOISE = 0.4;
/** The fold of the small copy, bins a side; the rings the pattern may use; the steps it grows in. */
const SHAPED_GRID = 64;
const SHAPED_TOP = 13;
const SHAPED_STEPS = 8;

interface LowSpectrum {
  /** FFT of the whole reference tile; what an inverse transform has to be multiplied by. */
  tile: Float64Array;
  back: number;
  /** Half of the bins a small copy keeps (the other half is their mirror image). */
  fu: Int16Array;
  fv: Int16Array;
  /** Energy of the keyed low tile over those bins. */
  energy: number;
}

const lowSpectra = new WeakMap<PixelKey, LowSpectrum>();

function lowSpectrum(key: PixelKey): LowSpectrum {
  const cached = lowSpectra.get(key);
  if (cached) return cached;
  const low = toComplex(key.low, TILE);
  fft2d(low, TILE);
  const tile = toComplex(key.tile, TILE);
  fft2d(tile, TILE);
  const probe = low.slice();
  fft2d(probe, TILE, true);
  let at = 0;
  for (let i = 1; i < TILE * TILE; i++) if (Math.abs(key.low[i]!) > Math.abs(key.low[at]!)) at = i;
  const back = key.low[at]! / probe[2 * at]!;
  const fu: number[] = [];
  const fv: number[] = [];
  let energy = 0;
  for (let v = 0; v <= SHAPED_TOP; v++) {
    for (let u = -SHAPED_TOP; u <= SHAPED_TOP; u++) {
      if (v === 0 && u <= 0) continue;
      const radius = Math.hypot(u, v);
      if (radius <= BAND_LO - 1 || radius > SHAPED_TOP + 0.9) continue;
      fu.push(u);
      fv.push(v);
      const i = 2 * (v * TILE + ((u + TILE) % TILE));
      energy += low[i]! ** 2 + low[i + 1]! ** 2;
    }
  }
  const made = { tile, back, fu: Int16Array.from(fu), fv: Int16Array.from(fv), energy };
  lowSpectra.set(key, made);
  return made;
}

/** A small copy of the picture, whitened and folded along the tile: `grid` is SHAPED_GRID a side; `reach` is how much of a unit of pattern arrives in it. */
interface SmallFold {
  grid: ArrayLike<number>;
  reach: number;
}

/** Where each column and row of the small copy falls in the fold: its bin and its share of the next one. */
function foldAxes(w: number, h: number, cellPixels: number, short: number, into?: { bin0: Int32Array; share: Float32Array; rowOf: Int32Array; wyOf: Float64Array }) {
  const axes = into ?? { bin0: new Int32Array(w), share: new Float32Array(w), rowOf: new Int32Array(h), wyOf: new Float64Array(h) };
  const G = SHAPED_GRID;
  const unitsPerPixel = (TILES_PER_SHORT_SIDE * TILE) / short;
  for (let x = 0; x < w; x++) {
    const pos = ((((x * cellPixels + (cellPixels - 1) / 2) * unitsPerPixel) % TILE) * G) / TILE;
    axes.bin0[x] = Math.floor(pos) % G;
    axes.share[x] = pos - Math.floor(pos);
  }
  for (let y = 0; y < h; y++) {
    const pos = ((((y * cellPixels + (cellPixels - 1) / 2) * unitsPerPixel) % TILE) * G) / TILE;
    axes.rowOf[y] = Math.floor(pos);
    axes.wyOf[y] = pos - Math.floor(pos);
  }
  return axes;
}

/** The small copy as the detector will see it (the kernel has the same in `fold`). */
function foldSmallCopy(amp: { small: Float32Array; smallLow: Float32Array; smallWidth: number; smallHeight: number }, cellPixels: number, short: number): SmallFold {
  const { small, smallLow, smallWidth: w, smallHeight: h } = amp;
  // The detector's whitening, in cells of the small copy.
  const lowpass = boxBlur(boxBlur(small, w, h, 4), w, h, 4);
  const residual = new Float32Array(w * h);
  const energy = new Float32Array(w * h);
  for (let i = 0; i < residual.length; i++) {
    residual[i] = small[i]! - lowpass[i]!;
    energy[i] = residual[i]! * residual[i]!;
  }
  const local = boxBlur(energy, w, h, 6);
  // Folded along the tile, each cell shared between the bins nearest its centre.
  const G = SHAPED_GRID;
  const sum = new Float64Array(G * G);
  const count = new Float64Array(G * G);
  const { bin0, share, rowOf, wyOf } = foldAxes(w, h, cellPixels, short);
  let reach = 0;
  for (let y = 0; y < h; y++) {
    const rowA = (rowOf[y]! % G) * G;
    const rowB = ((rowOf[y]! + 1) % G) * G;
    const wy = wyOf[y]!;
    for (let x = 0, i = y * w; x < w; x++, i++) {
      const spread = 1 / Math.sqrt(local[i]! + 1.5);
      let v = residual[i]! * spread;
      if (v > 3) v = 3;
      else if (v < -3) v = -3;
      reach += smallLow[i]! * spread;
      const a = bin0[x]!;
      const b = a + 1 === G ? 0 : a + 1;
      const wx = share[x]!;
      sum[rowA + a]! += v * (1 - wx) * (1 - wy);
      count[rowA + a]! += (1 - wx) * (1 - wy);
      sum[rowA + b]! += v * wx * (1 - wy);
      count[rowA + b]! += wx * (1 - wy);
      sum[rowB + a]! += v * (1 - wx) * wy;
      count[rowB + a]! += (1 - wx) * wy;
      sum[rowB + b]! += v * wx * wy;
      count[rowB + b]! += wx * wy;
    }
  }
  const grid = new Float64Array(G * G);
  for (let i = 0; i < G * G; i++) grid[i] = count[i]! > 0 ? sum[i]! / count[i]! : 0;
  return { grid, reach: reach / (w * h) };
}

/** Too small a copy to work on. */
const SHAPED_MIN_CELLS = 48;

function informedLow(key: PixelKey, amp: { small: Float32Array; smallLow: Float32Array; smallWidth: number; smallHeight: number }, cellPixels: number, short: number): Float32Array | null {
  if (amp.smallWidth < SHAPED_MIN_CELLS || amp.smallHeight < SHAPED_MIN_CELLS) return null;
  return shapeLow(key, foldSmallCopy(amp, cellPixels, short), cellPixels, short);
}

/**
 * The lowest rings, shaped for this picture. The detector reads a small copy by the phase of
 * each ring bin of its folded, whitened pixels, and the picture's own content sits in those
 * bins already. A keyed pattern written blind spends most of its energy on bins where the
 * picture is far stronger (nothing moves) or already agrees with the key (nothing to gain).
 * Here the small copy is worked out first (the picture reduced to a quarter, whitened and
 * folded as the detector does it) and each bin gets what turns its phase toward the key's for
 * the least energy: mostly a push across the picture's own component, not along the key's.
 * Returns null where there is too little picture to work on; the keyed pattern is used then.
 */
function shapeLow(key: PixelKey, fold: SmallFold, cellPixels: number, short: number): Float32Array | null {
  const reach = fold.reach;
  if (!(reach > 1e-4)) return null;
  const G = SHAPED_GRID;
  const host = new Float64Array(2 * G * G);
  for (let i = 0; i < G * G; i++) host[2 * i] = fold.grid[i]!;
  fft2d(host, G);

  const low = lowSpectrum(key);
  const bins = low.fu.length;
  const periodCells = short / TILES_PER_SHORT_SIDE / cellPixels;
  const periodPixels = short / TILES_PER_SHORT_SIDE;
  const box = (f: number, n: number) => (Math.abs(f) < 1e-9 ? 1 : Math.sin(n * Math.PI * f) / (n * Math.sin(Math.PI * f)));
  const sinc = (x: number) => (Math.abs(x) < 1e-9 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x));
  // Per bin, turned so that the key's phase is the x axis: the picture's component (hx along
  // the key, hy across), the weight the detector gives the bin, and what one unit of pattern
  // coefficient adds to the fold there.
  const ex = new Float64Array(bins);
  const ey = new Float64Array(bins);
  const weight = new Float64Array(bins);
  const hx = new Float64Array(bins);
  const hy = new Float64Array(bins);
  const gain = new Float64Array(bins);
  let noise = 0;
  for (let k = 0; k < bins; k++) {
    const u = low.fu[k]!;
    const v = low.fv[k]!;
    const tileAt = 2 * (v * TILE + ((u + TILE) % TILE));
    const kr = low.tile[tileAt]!;
    const ki = low.tile[tileAt + 1]!;
    const kappa = Math.hypot(kr, ki) + 1e-30;
    ex[k] = kr / kappa;
    ey[k] = ki / kappa;
    weight[k] = kappa;
    const foldAt = 2 * (v * G + ((u + G) % G));
    const smear = (sinc(u / G) * sinc(v / G)) ** 2;
    const fr = host[foldAt]! / smear;
    const fi = host[foldAt + 1]! / smear;
    hx[k] = fr * ex[k]! + fi * ey[k]!;
    hy[k] = fi * ex[k]! - fr * ey[k]!;
    const highpass = 1 - (box(u / periodCells, 9) * box(v / periodCells, 9)) ** 2;
    gain[k] = (reach * highpass * box(u / periodPixels, cellPixels) * box(v / periodPixels, cellPixels)) / 4;
    noise += fr * fr + fi * fi;
  }
  noise = SHAPED_NOISE * SHAPED_NOISE * (noise / (2 * bins));
  const budget = SHAPED_LEVEL * SHAPED_LEVEL * low.energy;
  // The pattern's coefficients grow along the steepest rise of the predicted reading, a step
  // of the energy at a time.
  const zx = new Float64Array(bins);
  const zy = new Float64Array(bins);
  const dx = new Float64Array(bins);
  const dy = new Float64Array(bins);
  let spent = 0;
  for (let step = 1; step <= SHAPED_STEPS; step++) {
    let a = 0;
    let b = 0;
    for (let k = 0; k < bins; k++) {
      const g = gain[k]!;
      const x = hx[k]! + g * zx[k]!;
      const y = hy[k]! + g * zy[k]!;
      const d2 = x * x + y * y + noise;
      const d3 = d2 * Math.sqrt(d2);
      dx[k] = (g * weight[k]! * (y * y + noise)) / d3;
      dy[k] = (-g * weight[k]! * x * y) / d3;
      a += dx[k]! ** 2 + dy[k]! ** 2;
      b += 2 * (zx[k]! * dx[k]! + zy[k]! * dy[k]!);
    }
    const wanted = budget * (step / SHAPED_STEPS) ** 2;
    const tau = a > 0 ? (-b + Math.sqrt(Math.max(0, b * b - 4 * a * (spent - wanted)))) / (2 * a) : 0;
    spent = 0;
    for (let k = 0; k < bins; k++) {
      let sx = tau * dx[k]!;
      let sy = tau * dy[k]!;
      // No move longer than half of what stands in the bin: past that the slope is no guide.
      const g = gain[k]!;
      const x = hx[k]! + g * zx[k]!;
      const y = hy[k]! + g * zy[k]!;
      const most = (0.5 * Math.sqrt(x * x + y * y + noise)) / (g + 1e-30);
      const length = Math.hypot(sx, sy);
      if (length > most) { sx *= most / length; sy *= most / length; }
      zx[k]! += sx;
      zy[k]! += sy;
      spent += zx[k]! ** 2 + zy[k]! ** 2;
    }
  }
  const grid = new Float64Array(2 * TILE * TILE);
  for (let k = 0; k < bins; k++) {
    const u = low.fu[k]!;
    const v = low.fv[k]!;
    const tileAt = 2 * (v * TILE + ((u + TILE) % TILE));
    const mirrorAt = 2 * (((TILE - v) % TILE) * TILE + ((TILE - u) % TILE));
    // Back from the key's axes to the grid's.
    grid[tileAt] = zx[k]! * ex[k]! - zy[k]! * ey[k]!;
    grid[tileAt + 1] = zx[k]! * ey[k]! + zy[k]! * ex[k]!;
    grid[mirrorAt] = grid[tileAt]!;
    grid[mirrorAt + 1] = -grid[tileAt + 1]!;
  }
  fft2d(grid, TILE, true);
  const tile = new Float32Array(TILE * TILE);
  for (let i = 0; i < tile.length; i++) tile[i] = grid[2 * i]! * low.back;
  return tile;
}

/**
 * Adds the mark to `image` in place. Fully transparent pixels are left alone.
 * Returns the PSNR of the change over the touched pixels.
 */
export function embedPixelMark(image: RgbaImage, key: PixelKey, options: EmbedOptions = {}): { psnr: number } {
  return embedInKernel(image, key, options) ?? embedInScript(image, key, options);
}

/**
 * Columns after which the tile repeats exactly: its period where that is a whole number of
 * pixels (every usual size), the width where it is not.
 */
function tileSpan(short: number, width: number): number {
  const period = short / TILES_PER_SHORT_SIDE;
  return Number.isInteger(period) && period < width ? period : width;
}

/** Where column `x` falls in the tile, in tile cells. Columns a span apart get the very same number. */
function tilePosition(x: number, span: number, width: number, cellsPerPixel: number): number {
  return span < width ? (x % span) * cellsPerPixel : (x * cellsPerPixel) % TILE;
}

/** The constants the kernel takes, in the order of its enum (native/kernel.c). */
const KERNEL_PARAMS = Float64Array.of(COARSE_FLOOR, COARSE_SLOPE, COARSE_CEIL, FINE_SLOPE, FINE_CEIL, DETAIL_FREE, LOW_FREE, LOW_REACH, STROKE_TEXTURE_MAX, EDGE_SHIFT, EDGE_LOW_CEIL, EDGE_SHARE, EDGE_FREE, EDGE_CEIL, EDGE_COARSE);
/** Past this many pixels the script does the work: the kernel's memory, once grown, stays grown. */
const KERNEL_MAX_PIXELS = 16_000_000;

/** The same as {@link embedInScript}, pixel for pixel, with the two long loops run by the compiled kernel. Null when there is none. */
function embedInKernel(image: RgbaImage, key: PixelKey, options: EmbedOptions): { psnr: number } | null {
  const { data, width, height } = image;
  if (width * height > KERNEL_MAX_PIXELS || width < 2 || height < 2) return null;
  const kernel = pixelKernel();
  if (!kernel) return null;
  const short = Math.min(width, height);
  const factor = Math.max(1, Math.round(short / 512));
  const strength = options.strength ?? 1;
  const lowStrength = strength * (options.thumbnail ?? 1);
  const mw = Math.ceil(width / factor);
  const mh = Math.ceil(height / factor);
  const pw = Math.ceil(mw / 2);
  const ph = Math.ceil(mh / 2);
  const span = tileSpan(short, width);
  const G = SHAPED_GRID;
  kernel.reset();
  // Everything the script writes is allocated before the kernel allocates its own.
  const pData = kernel.alloc(4 * width * height);
  const pTiles = kernel.alloc(3 * TILE * TILE * 4);
  const pX0 = kernel.alloc(4 * span);
  const pXw = kernel.alloc(4 * span);
  const pY0 = kernel.alloc(4 * height);
  const pWy = kernel.alloc(8 * height);
  const pRows = kernel.alloc(3 * (TILE + 1) * 4);
  const pPix = kernel.alloc(3 * (span + 1) * 8);
  const pParams = kernel.alloc(8 * KERNEL_PARAMS.length);
  const pHides = kernel.alloc(4 * LOW_HIDES.length);
  const pMaps = kernel.alloc(4 * 8);
  const pResult = kernel.alloc(8 * 2);
  const pBin0 = kernel.alloc(4 * pw);
  const pShare = kernel.alloc(4 * pw);
  const pRowOf = kernel.alloc(4 * ph);
  const pWyOf = kernel.alloc(8 * ph);
  const pGrid = kernel.alloc(8 * G * G);
  if (!pData || !pTiles || !pX0 || !pXw || !pY0 || !pWy || !pRows || !pPix || !pParams || !pHides || !pMaps || !pResult || !pBin0 || !pShare || !pRowOf || !pWyOf || !pGrid) return null;
  let buffer = kernel.memory.buffer;
  new Uint8Array(buffer, pData, 4 * width * height).set(data);
  new Float64Array(buffer, pParams, KERNEL_PARAMS.length).set(KERNEL_PARAMS);
  new Float32Array(buffer, pHides, LOW_HIDES.length).set(LOW_HIDES);
  kernel.amplitude(pData, width, height, factor, strength, lowStrength, pParams, pHides, pMaps);
  // The kernel allocated its maps in there: the memory may have moved, here and after the fold.
  buffer = kernel.memory.buffer;
  let lowTile: Float32Array = key.low;
  if (lowStrength > 0 && pw >= SHAPED_MIN_CELLS && ph >= SHAPED_MIN_CELLS) {
    const maps = new Uint32Array(buffer, pMaps, 8);
    foldAxes(pw, ph, 2 * factor, short, { bin0: new Int32Array(buffer, pBin0, pw), share: new Float32Array(buffer, pShare, pw), rowOf: new Int32Array(buffer, pRowOf, ph), wyOf: new Float64Array(buffer, pWyOf, ph) });
    const reach = kernel.fold(maps[4]!, maps[5]!, pw, ph, pBin0, pShare, pRowOf, pWyOf, G, pGrid) / (pw * ph);
    buffer = kernel.memory.buffer;
    lowTile = shapeLow(key, { grid: new Float64Array(buffer, pGrid, G * G), reach }, 2 * factor, short) ?? key.low;
  }
  const tiles = new Float32Array(buffer, pTiles, 3 * TILE * TILE);
  tiles.set(key.coarse, 0);
  tiles.set(key.fine, TILE * TILE);
  tiles.set(lowTile, 2 * TILE * TILE);
  const cellsPerPixel = (TILES_PER_SHORT_SIDE * TILE) / short;
  const x0 = new Int32Array(buffer, pX0, span);
  const xw = new Float32Array(buffer, pXw, span);
  for (let x = 0; x < span; x++) {
    const pos = tilePosition(x, span, width, cellsPerPixel);
    x0[x] = Math.floor(pos);
    xw[x] = pos - x0[x]!;
  }
  const y0 = new Int32Array(buffer, pY0, height);
  const wy = new Float64Array(buffer, pWy, height);
  for (let y = 0; y < height; y++) {
    const pos = (y * cellsPerPixel) % TILE;
    y0[y] = Math.floor(pos);
    wy[y] = pos - y0[y]!;
  }
  kernel.apply(pData, width, height, factor, pMaps, pTiles, pX0, pXw, span, pY0, pWy, pRows, pPix, EDGE_SHIFT * lowStrength, EDGE_LOW_CEIL * lowStrength, pResult);
  buffer = kernel.memory.buffer;
  data.set(new Uint8Array(buffer, pData, 4 * width * height));
  const result = new Float64Array(buffer, pResult, 2);
  const mse = result[1]! ? result[0]! / result[1]! : 0;
  return { psnr: mse > 0 ? 10 * Math.log10((255 * 255) / mse) : Infinity };
}

/** The embedder in script alone: the reference the kernel is held to, and what runs where there is no kernel. */
function embedInScript(image: RgbaImage, key: PixelKey, options: EmbedOptions = {}): { psnr: number } {
  const { data, width, height } = image;
  const short = Math.min(width, height);
  const factor = Math.max(1, Math.round(short / 512));
  const lowStrength = (options.strength ?? 1) * (options.thumbnail ?? 1);
  const amplitude = amplitudeMap(image, factor, options.strength ?? 1, lowStrength);
  const coarseAmp = amplitude.coarse;
  const fineAmp = amplitude.fine;
  const lowAmp = amplitude.low;
  const onStroke = amplitude.stroke;
  const lowTile = (lowStrength > 0 ? informedLow(key, amplitude, 2 * factor, short) : null) ?? key.low;
  const edgeShift = EDGE_SHIFT * lowStrength;
  const edgeCeil = EDGE_LOW_CEIL * lowStrength;
  const down = 4 * width;

  // Tile phase per column / row: the period is short / TILES_PER_SHORT_SIDE pixels.
  const cellsPerPixel = (TILES_PER_SHORT_SIDE * TILE) / short;
  const span = tileSpan(short, width);
  const x0 = new Int32Array(width);
  const xw = new Float32Array(width);
  // The amplitude cell of each column.
  const cellOf = new Int32Array(width);
  for (let x = 0; x < width; x++) {
    const pos = tilePosition(x, span, width, cellsPerPixel);
    x0[x] = Math.floor(pos);
    xw[x] = pos - x0[x]!;
    cellOf[x] = Math.floor(x / factor);
  }
  const coarseRow = new Float32Array(TILE + 1);
  const fineRow = new Float32Array(TILE + 1);
  const lowRow = new Float32Array(TILE + 1);
  let squared = 0;
  let touched = 0;
  // The dither: one draw per pixel, the same for every run on the same picture.
  let seed = (width * 73856093) ^ (height * 19349663);
  for (let py = 0; py < height; py++) {
    const pos = (py * cellsPerPixel) % TILE;
    const y0 = Math.floor(pos);
    const wy = pos - y0;
    const rowA = y0 * TILE;
    const rowB = ((y0 + 1) % TILE) * TILE;
    for (let c = 0; c < TILE; c++) {
      coarseRow[c] = key.coarse[rowA + c]! * (1 - wy) + key.coarse[rowB + c]! * wy;
      fineRow[c] = key.fine[rowA + c]! * (1 - wy) + key.fine[rowB + c]! * wy;
      lowRow[c] = lowTile[rowA + c]! * (1 - wy) + lowTile[rowB + c]! * wy;
    }
    coarseRow[TILE] = coarseRow[0]!;
    fineRow[TILE] = fineRow[0]!;
    lowRow[TILE] = lowRow[0]!;
    const inner = py > 0 && py < height - 1;
    const cells = Math.floor(py / factor) * amplitude.width;
    let p = 4 * py * width;
    for (let px = 0; px < width; px++, p += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
      if (data[p + 3] === 0) continue;
      touched++;
      const cx = x0[px]!;
      const wx = xw[px]!;
      const at = cells + cellOf[px]!;
      let change =
        coarseAmp[at]! * (coarseRow[cx]! + (coarseRow[cx + 1]! - coarseRow[cx]!) * wx) +
        fineAmp[at]! * (fineRow[cx]! + (fineRow[cx + 1]! - fineRow[cx]!) * wx);
      let lowest = lowAmp[at]!;
      if (edgeShift > 0 && onStroke[at] === 1 && inner && px > 0 && px < width - 1) {
        // The step across this pixel, from its four neighbours (green stands in for brightness).
        const across = data[p + 5]! - data[p - 3]!;
        const along = data[p + 1 + down]! - data[p + 1 - down]!;
        const step = ((across < 0 ? -across : across) + (along < 0 ? -along : along)) * 0.5 * edgeShift;
        lowest += step > edgeCeil ? edgeCeil : step;
      }
      if (lowest > 0) change += lowest * (lowRow[cx]! + (lowRow[cx + 1]! - lowRow[cx]!) * wx);
      // Dithered rounding: the mean change is the wanted one even where that is a fraction of a level.
      // (No branch on the change being nothing: on flat colour that is a coin toss a pixel.)
      const delta = Math.floor(change + (seed >>> 8) * (1 / 16777216));
      const r = data[p]! + delta;
      const g = data[p + 1]! + delta;
      const b = data[p + 2]! + delta;
      const before = data[p + 1]!;
      data[p] = r < 0 ? 0 : r > 255 ? 255 : r;
      data[p + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
      data[p + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
      squared += (data[p + 1]! - before) ** 2;
    }
  }
  const mse = touched ? squared / touched : 0;
  return { psnr: mse > 0 ? 10 * Math.log10((255 * 255) / mse) : Infinity };
}

/**
 * The mark of a `width`×`height` picture as a plane of signed grey levels with
 * unit variance, at the place and scale {@link embedPixelMark} writes it. For
 * pipelines that add the mark themselves (a video encoder blending one plane
 * onto every frame). `tilesPerShortSide` sets the tile size; fewer, larger
 * tiles survive stronger compression and reduction.
 */
export function pixelMarkPlane(width: number, height: number, key: PixelKey, tilesPerShortSide = TILES_PER_SHORT_SIDE): Float32Array {
  const cellsPerPixel = (tilesPerShortSide * TILE) / Math.min(width, height);
  const x0 = new Int32Array(width);
  const xw = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    const pos = (x * cellsPerPixel) % TILE;
    x0[x] = Math.floor(pos);
    xw[x] = pos - x0[x]!;
  }
  const plane = new Float32Array(width * height);
  for (let py = 0; py < height; py++) {
    const pos = (py * cellsPerPixel) % TILE;
    const y0 = Math.floor(pos);
    const wy = pos - y0;
    const rowA = y0 * TILE;
    const rowB = ((y0 + 1) % TILE) * TILE;
    for (let px = 0; px < width; px++) {
      const cx = x0[px]!;
      const cx1 = (cx + 1) % TILE;
      const wx = xw[px]!;
      const top = key.coarse[rowA + cx]! * (1 - wx) + key.coarse[rowA + cx1]! * wx;
      const bottom = key.coarse[rowB + cx]! * (1 - wx) + key.coarse[rowB + cx1]! * wx;
      plane[py * width + px] = top * (1 - wy) + bottom * wy;
    }
  }
  return plane;
}

// ─── Detection ────────────────────────────────────────────────────────────────

export interface PixelMarkResult {
  detected: boolean;
  /** Peak of the fold/key correlation in standard deviations of its own surface. */
  score: number;
  /** `aligned`: the copy kept the picture's frame. `search`: found at an unknown scale, offset, rotation or mirroring. */
  mode: "aligned" | "search" | "none";
  /** Tile period in pixels of the suspect (x, y) at the best score. */
  period?: [number, number];
  /** Rotation of the copy in degrees (0–360) and whether it is mirrored, when the search found them. */
  rotation?: number;
  mirrored?: boolean;
  /** The cut `score` was held against (for a copy that is not found: of the test that came nearest). */
  cut: number;
  keyId: string;
}

/**
 * Decision cuts in standard deviations of the correlation surface. The aligned
 * test looks at 9 shifts of a handful of hypotheses; the search looks at every
 * shift of the grids the synchronisation peaks propose, so its cut is higher.
 *
 * Measured (docs/MEASURED.md) on unmarked pictures, as they are and inside a
 * page. Search: 2,168 scores, no detection, highest 6.33, 99 % under 5.89; an
 * exponential fit to the top tenth puts the chance of passing 7.5 at about 2 in
 * a million per picture and key. Aligned test alone (what a whole picture made
 * small is found by): 1,610 scores, highest 4.86; the same fit gives about 3 in
 * a million for 6.5 and 16 in a million for 6, which is why the cut stays at
 * 6.5. Both are extrapolations, not counts.
 */
export const ALIGNED_CUT = 6.5;
/**
 * The first aligned test, the copy's own frame at its own proportions, is one hypothesis and
 * not fourteen, and it is the one a thumbnail is found by. Measured on unmarked pictures
 * reduced to 512, 400, 320 and 256 px as JPEG, 40 keys: 128,800 scores, highest 5.03, one over
 * 5, 8 over 4.5, 79 over 4; the tail follows a normal one with about 20 looks, which puts
 * passing 5.8 at about 1 in ten million (extrapolated).
 */
export const FRAME_CUT = 5.8;
export const SEARCH_CUT = 7.5;

/** Shorter sides (pixels) pictures are generated in; used when a copy is an unscaled piece of one. */
const USUAL_SHORT_SIDES = [512, 720, 768, 832, 864, 896, 1024, 1080, 1152, 1280, 1344, 1536, 2048];

/** Aspect ratios pictures are generated in; used when a copy was stretched. */
const KNOWN_ASPECTS = [1, 3 / 2, 2 / 3, 4 / 3, 3 / 4, 16 / 9, 9 / 16, 5 / 4, 4 / 5, 21 / 9, 2, 1 / 2, 3, 1 / 3];

interface Whitened {
  values: Float32Array;
  width: number;
  height: number;
}

/** Luminance, reduced by an integer factor, high-passed and normalised by local contrast. */
function whiten(image: RgbaImage, maxShort: number): Whitened & { factor: number } {
  const full = luminance(image);
  const factor = Math.max(1, Math.floor(Math.min(image.width, image.height) / maxShort));
  let width = image.width;
  let height = image.height;
  let y = full;
  if (factor > 1) {
    width = Math.floor(image.width / factor);
    height = Math.floor(image.height / factor);
    y = new Float32Array(width * height);
    const area = factor * factor;
    for (let py = 0; py < height; py++) {
      for (let px = 0; px < width; px++) {
        let sum = 0;
        for (let dy = 0; dy < factor; dy++) {
          const row = (py * factor + dy) * image.width + px * factor;
          for (let dx = 0; dx < factor; dx++) sum += full[row + dx]!;
        }
        y[py * width + px] = sum / area;
      }
    }
  }
  const low = boxBlur(boxBlur(y, width, height, 4), width, height, 4);
  const residual = new Float32Array(y.length);
  const energy = new Float32Array(y.length);
  for (let i = 0; i < y.length; i++) {
    residual[i] = y[i]! - low[i]!;
    energy[i] = residual[i]! * residual[i]!;
  }
  const local = boxBlur(energy, width, height, 6);
  const values = new Float32Array(y.length);
  for (let i = 0; i < y.length; i++) {
    const v = residual[i]! / Math.sqrt(local[i]! + 1.5);
    values[i] = v > 3 ? 3 : v < -3 ? -3 : v;
  }
  return { values, width, height, factor };
}

type Vec = [number, number];

interface FoldPeak {
  /** Best score over the allowed shifts and the nested bands. */
  score: number;
  shift: [number, number];
}

/**
 * Upper edges (cycles per tile) of the nested bands the correlation is read in.
 * A thumbnail keeps only the lowest rings; reading the full band there adds
 * noise from rings that hold no mark any more, so each fold is scored per
 * band and the best band counts.
 */
const NESTED_BANDS = [7, 11, 17, BAND_SPLIT + 2, BAND_HI + 2];

interface BandPlan {
  /** In-band bins of an n×n spectrum, ordered by radius. */
  index: Int32Array;
  fu: Int16Array;
  fv: Int16Array;
  /** For each nested band: how many leading bins belong to it. */
  ends: number[];
  /** The bin ranges a fold is scored on: each nested band from the first bin, and the fine part alone. */
  ranges: Array<[number, number]>;
  /** cos and sin of each bin's phase for a shift of a quarter and of half a bin along x and along y (see scoreAllShifts). */
  quarter: { cx: Float32Array; sx: Float32Array; cy: Float32Array; sy: Float32Array };
  half: { cx: Float32Array; sx: Float32Array; cy: Float32Array; sy: Float32Array };
  /** conj(key spectrum) at those bins. */
  keyRe: Float64Array;
  keyIm: Float64Array;
}

const bandPlans = new WeakMap<PixelKey, Map<number, BandPlan>>();

function bandPlan(key: PixelKey, n: number): BandPlan {
  let plans = bandPlans.get(key);
  if (!plans) bandPlans.set(key, (plans = new Map()));
  const cached = plans.get(n);
  if (cached) return cached;
  const spectrum = keySpectrum(key, n);
  const bins: Array<{ i: number; fu: number; fv: number; r: number }> = [];
  for (let v = 0; v < n; v++) {
    const fv = v < n / 2 ? v : v - n;
    for (let u = 0; u < n; u++) {
      const fu = u < n / 2 ? u : u - n;
      const i = v * n + u;
      // The Nyquist row and column have no mirror bin; leave them out.
      if (u === n / 2 || v === n / 2) continue;
      if (spectrum[2 * i] === 0 && spectrum[2 * i + 1] === 0) continue;
      bins.push({ i, fu, fv, r: Math.hypot(fu, fv) });
    }
  }
  bins.sort((p, q) => p.r - q.r);
  const edges = NESTED_BANDS.filter((edge, at) => edge < n / 2 || at === 0 || NESTED_BANDS[at - 1]! < n / 2 - 1);
  const fineFrom = bins.findIndex((b) => b.r > BAND_SPLIT + 2);
  const steps = (shift: number) => ({
    cx: Float32Array.from(bins, (b) => Math.cos((2 * Math.PI * b.fu * shift) / n)),
    sx: Float32Array.from(bins, (b) => Math.sin((2 * Math.PI * b.fu * shift) / n)),
    cy: Float32Array.from(bins, (b) => Math.cos((2 * Math.PI * b.fv * shift) / n)),
    sy: Float32Array.from(bins, (b) => Math.sin((2 * Math.PI * b.fv * shift) / n)),
  });
  const plan: BandPlan = {
    quarter: steps(0.25),
    half: steps(0.5),
    ranges: [],
    index: Int32Array.from(bins, (b) => b.i),
    fu: Int16Array.from(bins, (b) => b.fu),
    fv: Int16Array.from(bins, (b) => b.fv),
    ends: edges.map((edge) => bins.filter((b) => b.r <= edge).length).filter((end, at, all) => end > 0 && end !== all[at - 1]),
    keyRe: new Float64Array(bins.length),
    keyIm: new Float64Array(bins.length),
  };
  // A fold bin gathers the pixels of one cell, so what it holds sits half a cell further on than
  // the tile sample of that cell. Half a cell is a sixth of a wave at the fine end of the band:
  // the reference is moved to meet it.
  bins.forEach((b, k) => {
    const angle = (-Math.PI * (b.fu + b.fv)) / TILE;
    const re = spectrum[2 * b.i]!;
    const im = spectrum[2 * b.i + 1]!;
    plan.keyRe[k] = re * Math.cos(angle) - im * Math.sin(angle);
    plan.keyIm[k] = re * Math.sin(angle) + im * Math.cos(angle);
  });
  // The narrow nested bands are for reduced copies, which fold on a smaller grid; on the full
  // grid the coarse part, everything, and the fine part alone are read.
  plan.ranges = plan.ends.map((end) => [0, end] as [number, number]);
  if (n === 128 && plan.ends.length > 2) plan.ranges = plan.ranges.slice(-2);
  // In a textured picture the coarse rings hold almost no mark; read with them, the fine part drowns.
  if (fineFrom > 0 && bins.length - fineFrom > 200) plan.ranges.push([fineFrom, bins.length]);
  plans.set(n, plan);
  return plan;
}

/**
 * Folds `w` along the tile axes `fu`, `fv` (cycles per pixel of the whitened
 * image; an upright grid of period p is [1/p, 0], [0, 1/p]) into an n×n grid
 * and returns its whitened cross-spectrum with the key at the plan's bins:
 * each frequency keeps the phase difference and the key's magnitude, so a
 * picture's own coloured spectrum cannot dominate the sum.
 */
function crossSpectrum(w: Whitened, plan: BandPlan, fu: Vec, fv: Vec, n: number, scratch: FoldScratch): void {
  const { acc, count, grid, re, im } = scratch;
  acc.fill(0, 0, n * n);
  count.fill(0, 0, n * n);
  if (fu[1] === 0 && fv[0] === 0) {
    // Upright grid: the bin of a pixel is its column's bin plus its row's.
    const colBin = scratch.colBin;
    for (let x = 0; x < w.width; x++) {
      const phase = x * fu[0];
      colBin[x] = Math.min(n - 1, Math.floor((phase - Math.floor(phase)) * n));
    }
    for (let y = 0; y < w.height; y++) {
      const phase = y * fv[1];
      const rowBase = Math.min(n - 1, Math.floor((phase - Math.floor(phase)) * n)) * n;
      const row = y * w.width;
      for (let x = 0; x < w.width; x++) {
        const bin = rowBase + colBin[x]!;
        acc[bin]! += w.values[row + x]!;
        count[bin]!++;
      }
    }
  } else {
    for (let y = 0; y < w.height; y++) {
      const row = y * w.width;
      let pu = y * fu[1];
      let pv = y * fv[1];
      for (let x = 0; x < w.width; x++) {
        const bu = Math.floor((pu - Math.floor(pu)) * n);
        const bv = Math.floor((pv - Math.floor(pv)) * n);
        const bin = (bv >= n ? n - 1 : bv) * n + (bu >= n ? n - 1 : bu);
        acc[bin]! += w.values[row + x]!;
        count[bin]!++;
        pu += fu[0];
        pv += fv[0];
      }
    }
  }
  for (let i = 0; i < n * n; i++) {
    grid[2 * i] = count[i]! ? acc[i]! / Math.sqrt(count[i]!) : 0;
    grid[2 * i + 1] = 0;
  }
  fft2d(grid.subarray(0, 2 * n * n), n);
  for (let k = 0; k < plan.index.length; k++) {
    const i = plan.index[k]!;
    const fr = grid[2 * i]!;
    const fi = grid[2 * i + 1]!;
    const norm = 1 / (Math.hypot(fr, fi) + 1e-12);
    re[k] = (fr * plan.keyRe[k]! - fi * plan.keyIm[k]!) * norm;
    im[k] = (fr * plan.keyIm[k]! + fi * plan.keyRe[k]!) * norm;
  }
}

interface FoldScratch {
  acc: Float64Array;
  count: Uint32Array;
  grid: Float64Array;
  surface: Float64Array;
  re: Float64Array;
  im: Float64Array;
  re2: Float64Array;
  im2: Float64Array;
  sums: Float64Array;
  energies: Float64Array;
  polishRe: Float64Array;
  polishIm: Float64Array;
  colBin: Int32Array;
}

function foldScratch(width: number): FoldScratch {
  const cells = 128 * 128;
  return {
    acc: new Float64Array(cells),
    count: new Uint32Array(cells),
    grid: new Float64Array(2 * cells),
    surface: new Float64Array(2 * cells),
    re: new Float64Array(cells),
    im: new Float64Array(cells),
    re2: new Float64Array(cells),
    im2: new Float64Array(cells),
    sums: new Float64Array(cells + 1),
    energies: new Float64Array(cells + 1),
    polishRe: new Float64Array(cells),
    polishIm: new Float64Array(cells),
    colBin: new Int32Array(width),
  };
}

/**
 * Score at the shifts within one bin of zero: the copy kept the picture's
 * frame, so the tile grid starts at its corner. No inverse transform: the
 * correlation at a shift is a direct sum over the band, and its spread over
 * all shifts follows from the band's energy.
 */
function scoreNearZero(plan: BandPlan, scratch: FoldScratch, n: number): FoldPeak {
  const { re, im } = scratch;
  let best = -Infinity;
  let bestShift: [number, number] = [0, 0];
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      // Running sums over the bins in order; a range is a difference of two of them.
      const sums = scratch.sums;
      const energies = scratch.energies;
      let sum = 0;
      let energy = 0;
      sums[0] = energies[0] = 0;
      for (let k = 0; k < plan.index.length; k++) {
        if (dx === 0 && dy === 0) sum += re[k]!;
        else {
          const angle = (2 * Math.PI * (plan.fu[k]! * dx + plan.fv[k]! * dy)) / n;
          sum += re[k]! * Math.cos(angle) - im[k]! * Math.sin(angle);
        }
        energy += re[k]! * re[k]! + im[k]! * im[k]!;
        sums[k + 1] = sum;
        energies[k + 1] = energy;
      }
      for (const [from, to] of plan.ranges) {
        const score = (sums[to]! - sums[from]!) / Math.sqrt(energies[to]! - energies[from]! + 1e-30);
        if (score > best) { best = score; bestShift = [dx, dy]; }
      }
    }
  }
  return { score: best, shift: bestShift };
}

/** Score over every cyclic shift: the copy lost its frame (crop, screen capture). */
function scoreAllShifts(plan: BandPlan, scratch: FoldScratch, n: number, bands: number, halfTurn: boolean): FoldPeak {
  const { surface } = scratch;
  let { re, im } = scratch;
  if (halfTurn) {
    // The tile turned by a half-turn has the conjugate spectrum: fold · key instead of fold · conj(key).
    // re/im hold (fold · conj(key)) / |fold|; multiplying by key² / |key|² gives the other product.
    const { re2, im2 } = scratch;
    for (let k = 0; k < plan.index.length; k++) {
      const kr = plan.keyRe[k]!;
      const ki = -plan.keyIm[k]!; // key itself (plan holds its conjugate)
      const mag = kr * kr + ki * ki + 1e-30;
      const sr = (kr * kr - ki * ki) / mag;
      const si = (2 * kr * ki) / mag;
      re2[k] = re[k]! * sr - im[k]! * si;
      im2[k] = re[k]! * si + im[k]! * sr;
    }
    re = re2;
    im = im2;
  }
  let bestScore = -Infinity;
  let bestShift: [number, number] = [0, 0];
  let bestRange: [number, number] = [0, 0];
  const ranges = bands >= plan.ends.length ? plan.ranges : plan.ranges.slice(0, bands);
  for (const [from, end] of ranges) {
    surface.fill(0, 0, 2 * n * n);
    let energy = 0;
    for (let k = from; k < end; k++) {
      surface[2 * plan.index[k]!] = re[k]!;
      surface[2 * plan.index[k]! + 1] = im[k]!;
      energy += re[k]! * re[k]! + im[k]! * im[k]!;
    }
    fft2d(surface.subarray(0, 2 * n * n), n, true);
    // The inverse transform divides by n²; a surface of unit-variance noise has spread sqrt(energy) / n².
    const spread = Math.sqrt(energy + 1e-30) / (n * n);
    let best = -Infinity;
    let at = 0;
    for (let i = 0; i < n * n; i++) {
      if (surface[2 * i]! > best) { best = surface[2 * i]!; at = i; }
    }
    const score = best / spread;
    if (score > bestScore) { bestScore = score; bestShift = [at % n, Math.floor(at / n)]; bestRange = [from, end]; }
  }
  // The surface is known at whole bins; the true offset falls between them, and half a bin is a
  // sixth of a wave at the fine end of the band. Around a peak that could still reach the cut,
  // the correlation is summed directly at quarter-bin steps.
  if (bestScore < POLISH_FROM) return { score: bestScore, shift: bestShift };
  const [from, end] = bestRange;
  const [sx, sy] = bestShift;
  // The spectrum turned to the peak's own shift, once.
  const pr = scratch.polishRe;
  const pi = scratch.polishIm;
  let energy = 0;
  for (let k = from; k < end; k++) {
    const angle = (2 * Math.PI * (plan.fu[k]! * sx + plan.fv[k]! * sy)) / n;
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    pr[k] = re[k]! * c - im[k]! * s;
    pi[k] = re[k]! * s + im[k]! * c;
    energy += re[k]! * re[k]! + im[k]! * im[k]!;
  }
  const norm = 1 / Math.sqrt(energy + 1e-30);
  const tables = [plan.half, plan.quarter];
  for (let iy = -2; iy <= 2; iy++) {
    for (let ix = -2; ix <= 2; ix++) {
      if (ix === 0 && iy === 0) continue;
      // cos and sin of the x and the y part of the extra shift; a negative shift flips the sine.
      const tx = ix === 0 ? null : tables[Math.abs(ix) - 1 === 1 ? 0 : 1]!;
      const ty = iy === 0 ? null : tables[Math.abs(iy) - 1 === 1 ? 0 : 1]!;
      const signX = ix < 0 ? -1 : 1;
      const signY = iy < 0 ? -1 : 1;
      let sum = 0;
      for (let k = from; k < end; k++) {
        const cx = tx ? tx.cx[k]! : 1;
        const sxk = tx ? signX * tx.sx[k]! : 0;
        const cy = ty ? ty.cy[k]! : 1;
        const syk = ty ? signY * ty.sy[k]! : 0;
        // real part of (pr + i·pi) · e^{i(ax + ay)}
        sum += pr[k]! * (cx * cy - sxk * syk) - pi[k]! * (sxk * cy + cx * syk);
      }
      if (sum * norm > bestScore) { bestScore = sum * norm; bestShift = [sx + ix * 0.25, sy + iy * 0.25]; }
    }
  }
  return { score: bestScore, shift: bestShift };
}

export interface DetectOptions {
  /** Skip the scale search (the aligned test only). */
  alignedOnly?: boolean;
  /** No longer has an effect (the slow last pass it skipped is gone); kept so that callers need not change. */
  fast?: boolean;
}

const gridFor = (period: number) => (period >= 96 ? 128 : period >= 40 ? 64 : 32);

/** Looks for the mark of `key` in `image`. */
export function detectPixelMark(image: RgbaImage, key: PixelKey, options: DetectOptions = {}): PixelMarkResult {
  const none: PixelMarkResult = { detected: false, score: 0, mode: "none", cut: SEARCH_CUT, keyId: key.id };
  if (Math.min(image.width, image.height) < 48) return none;

  // 1. The copy kept the frame: the period follows from its size.
  const w = whiten(image, 640);
  const scratch = foldScratch(Math.max(w.width, image.width));
  let aligned: FoldPeak & { period: [number, number] } = { score: -Infinity, shift: [0, 0], period: [0, 0] };
  const tried = new Set<string>();
  let own: typeof aligned | null = null;
  let first = true;
  for (const aspect of [w.width / w.height, ...KNOWN_ASPECTS]) {
    const isOwn = first;
    first = false;
    const px = w.width / (TILES_PER_SHORT_SIDE * Math.max(1, aspect));
    const py = w.height / (TILES_PER_SHORT_SIDE * Math.max(1, 1 / aspect));
    const id = `${px.toFixed(2)}:${py.toFixed(2)}`;
    if (tried.has(id) || Math.min(px, py) < 8) continue;
    tried.add(id);
    const n = gridFor(Math.min(px, py));
    const plan = bandPlan(key, n);
    crossSpectrum(w, plan, [1 / px, 0], [0, 1 / py], n, scratch);
    const peak = scoreNearZero(plan, scratch, n);
    if (isOwn) own = { ...peak, period: [px * w.factor, py * w.factor] };
    if (peak.score > aligned.score) aligned = { ...peak, period: [px * w.factor, py * w.factor] };
  }
  if (own && own.score >= FRAME_CUT) {
    return { detected: true, score: own.score, mode: "aligned", period: own.period, cut: FRAME_CUT, keyId: key.id };
  }
  if (aligned.score >= ALIGNED_CUT) {
    return { detected: true, score: aligned.score, mode: "aligned", period: aligned.period, cut: ALIGNED_CUT, keyId: key.id };
  }
  // Not found: the score reported is that of the test that came nearest its cut.
  const nearest = (...tests: Array<[number, number]>): PixelMarkResult => {
    let best = tests[0]!;
    for (const test of tests) if (test[0] / test[1] > best[0] / best[1]) best = test;
    return { ...none, score: Math.max(0, best[0]), cut: best[1] };
  };
  if (options.alignedOnly) return nearest([own?.score ?? 0, FRAME_CUT], [aligned.score, ALIGNED_CUT]);

  // 1b. A piece cut out of a picture of a usual size and not scaled: the period is the picture's,
  // only the offset is unknown. The fine part of the mark is read in full, which the next two
  // steps (grids found to about a bin) cannot always do.
  let cut = { score: -Infinity, period: 0 };
  for (const short of USUAL_SHORT_SIDES) {
    const period = short / TILES_PER_SHORT_SIDE / w.factor;
    if (period < 96 || period > 2 * Math.max(w.width, w.height)) continue;
    const plan = bandPlan(key, 128);
    crossSpectrum(w, plan, [1 / period, 0], [0, 1 / period], 128, scratch);
    const peak = scoreAllShifts(plan, scratch, 128, plan.ranges.length, false);
    if (peak.score > cut.score) cut = { score: peak.score, period: period * w.factor };
  }
  if (cut.score >= SEARCH_CUT) {
    // A copy reduced to nearly one of those sizes passes here too, with its period a little
    // off: look around for where the mark reads best.
    const plan = bandPlan(key, 128);
    const near = cut.period / w.factor;
    for (let k = -8; k <= 8; k++) {
      if (k === 0) continue;
      const period = near * (1 + 0.002 * k);
      crossSpectrum(w, plan, [1 / period, 0], [0, 1 / period], 128, scratch);
      const peak = scoreAllShifts(plan, scratch, 128, plan.ranges.length, false);
      if (peak.score > cut.score) cut = { score: peak.score, period: period * w.factor };
    }
    return { detected: true, score: cut.score, mode: "search", period: [cut.period, cut.period], rotation: 0, mirrored: false, cut: SEARCH_CUT, keyId: key.id };
  }

  // 2. Unknown geometry (crop, screen capture, rotation, mirror, stretch): the
  // synchronisation peaks give the tile grid, the fold along it gives the verdict.
  const coarse = whiten(image, 448);
  // The peaks are looked for in a reduced picture; the grid they give is then checked on one
  // sharp enough to still hold the fine part of the mark.
  const sharp = w.factor === 1 ? w : whiten(image, 1100);
  const found = searchByPeaks(coarse, key, scratch, sharp.factor < coarse.factor ? sharp : coarse, w);
  if (found && found.score >= SEARCH_CUT) {
    return {
      detected: true,
      score: found.score,
      mode: "search",
      period: [found.period[0] * coarse.factor, found.period[1] * coarse.factor],
      rotation: found.rotation,
      mirrored: found.mirrored,
      cut: SEARCH_CUT,
      keyId: key.id,
    };
  }
  return nearest([own?.score ?? 0, FRAME_CUT], [aligned.score, ALIGNED_CUT], [cut.score, SEARCH_CUT], [found?.score ?? 0, SEARCH_CUT]);
}

// ─── Geometry from the synchronisation peaks ──────────────────────────────────

interface PeakSearchResult {
  score: number;
  /** Height of the synchronisation constellation at this grid (sum of its capped peaks). */
  sync?: number;
  period: [number, number];
  rotation: number;
  mirrored: boolean;
}

interface Spectrum {
  n: number;
  /** Mean and spread of a capped value of `peaks` where there is no mark (taken over the whole spectrum). */
  peakMean: number;
  peakSpread: number;
  /** Power of each bin over the mean power at its radius. */
  power: Float32Array;
  /** The same, each bin replaced by the highest of its 3×3 neighbours. */
  peaks: Float32Array;
}

/** Fourier power of the whitened picture, zero-padded so a peak spans a few bins, flattened over radius. */
function peakSpectrum(w: Whitened): Spectrum {
  const n = 1024;
  const grid = new Float64Array(2 * n * n);
  // A picture longer than the grid contributes its centre.
  const offX = Math.max(0, Math.floor((w.width - n) / 2));
  const offY = Math.max(0, Math.floor((w.height - n) / 2));
  const cw = Math.min(n, w.width);
  const ch = Math.min(n, w.height);
  // Tapered edges (the outer 15 % of each side): without them the frame of the picture and every
  // long line in a page smear across the spectrum and bury faint peaks; a full window would cost
  // the peaks a third of their height.
  const wx = new Float32Array(cw);
  const wy = new Float32Array(ch);
  const taper = (at: number, length: number) => {
    const edge = Math.min(at + 0.5, length - at - 0.5) / (0.15 * length);
    return edge >= 1 ? 1 : 0.5 - 0.5 * Math.cos(Math.PI * edge);
  };
  for (let x = 0; x < cw; x++) wx[x] = taper(x, cw);
  for (let y = 0; y < ch; y++) wy[y] = taper(y, ch);
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) grid[2 * (y * n + x)] = w.values[(y + offY) * w.width + x + offX]! * wx[x]! * wy[y]!;
  }
  fft2d(grid, n);
  const power = new Float32Array(n * n);
  const half = n / 2;
  const sums = new Float64Array(half + 2);
  const counts = new Uint32Array(half + 2);
  const radius = new Uint16Array(n * n);
  for (let v = 0; v < n; v++) {
    const fv = v < half ? v : v - n;
    for (let u = 0; u < n; u++) {
      const fu = u < half ? u : u - n;
      const i = v * n + u;
      const p = grid[2 * i]! ** 2 + grid[2 * i + 1]! ** 2;
      power[i] = p;
      const r = Math.min(half + 1, Math.round(Math.sqrt(fu * fu + fv * fv)));
      radius[i] = r;
      sums[r]! += p;
      counts[r]!++;
    }
  }
  // Mean power per radius, smoothed over neighbouring radii so a peak does not lift its own baseline.
  const baseline = new Float64Array(half + 2);
  for (let r = 0; r < half + 2; r++) {
    let s = 0;
    let c = 0;
    for (let k = Math.max(0, r - 3); k <= Math.min(half + 1, r + 3); k++) {
      s += sums[k]!;
      c += counts[k]!;
    }
    baseline[r] = c ? s / c : 1;
  }
  for (let i = 0; i < n * n; i++) power[i] = power[i]! / (baseline[radius[i]!]! + 1e-30);
  // Then over each bin's own neighbourhood: lines and repeating structure in a picture make
  // streaks and lumps in its spectrum, a synchronisation peak is a single sharp point.
  const reach = 5;
  const span = 2 * reach + 1;
  const rowSums = new Float32Array(n * n);
  for (let v = 0; v < n; v++) {
    const row = v * n;
    let sum = 0;
    for (let k = -reach; k <= reach; k++) sum += power[row + ((k + n) & (n - 1))]!;
    for (let u = 0; u < n; u++) {
      rowSums[row + u] = sum;
      sum += power[row + ((u + reach + 1) & (n - 1))]! - power[row + ((u - reach + n) & (n - 1))]!;
    }
  }
  const local = new Float32Array(n * n);
  for (let u = 0; u < n; u++) {
    let sum = 0;
    for (let k = -reach; k <= reach; k++) sum += rowSums[((k + n) & (n - 1)) * n + u]!;
    for (let v = 0; v < n; v++) {
      local[v * n + u] = sum;
      sum += rowSums[((v + reach + 1) & (n - 1)) * n + u]! - rowSums[((v - reach + n) & (n - 1)) * n + u]!;
    }
  }
  for (let i = 0; i < n * n; i++) {
    // The bin's own power is left out of its neighbourhood mean.
    const around = (local[i]! - power[i]!) / (span * span - 1);
    power[i] = power[i]! / (around + 0.05);
  }
  const peaks = new Float32Array(n * n);
  for (let v = 0; v < n; v++) {
    const up = ((v - 1 + n) % n) * n;
    const mid = v * n;
    const down = ((v + 1) % n) * n;
    for (let u = 0; u < n; u++) {
      const l = (u - 1 + n) % n;
      const r = (u + 1) % n;
      peaks[mid + u] = Math.max(
        power[up + l]!, power[up + u]!, power[up + r]!,
        power[mid + l]!, power[mid + u]!, power[mid + r]!,
        power[down + l]!, power[down + u]!, power[down + r]!,
      );
    }
  }
  // What a point of the spectrum reads by chance: every 37th bin outside the lowest frequencies.
  let count = 0, sum = 0, sumSq = 0;
  for (let i = 0; i < n * n; i += 37) {
    const u = i & (n - 1);
    const v = i >> 10;
    const fu = u < half ? u : u - n;
    const fv = v < half ? v : v - n;
    if (fu * fu + fv * fv < MIN_PEAK_RADIUS_SQ) continue;
    const value = peaks[i]! > PEAK_CAP ? PEAK_CAP : peaks[i]!;
    sum += value;
    sumSq += value * value;
    count++;
  }
  const peakMean = sum / count;
  return { n, power, peaks, peakMean, peakSpread: Math.sqrt(Math.max(1e-6, sumSq / count - peakMean * peakMean)) };
}

/**
 * Bins nearer the centre of the spectrum than this hold what is left of the picture's own slow
 * changes (and of a page's layout) after whitening, not peaks; a constellation point that falls
 * there does not count.
 */
const MIN_PEAK_RADIUS = 24;
const MIN_PEAK_RADIUS_SQ = MIN_PEAK_RADIUS * MIN_PEAK_RADIUS;

/** How many turned grids the search hands on to be checked by folding. */
const SQUARE_GRIDS_KEPT = 12;

/** A peak far above its ring counts no more than this: one line of the picture must not outvote the constellation. */
const PEAK_CAP = 24;

interface GridCandidate {
  score: number;
  /** Tile axes in cycles per pixel of the whitened picture. */
  fu: Vec;
  fv: Vec;
}

function keepBest(list: GridCandidate[], candidate: GridCandidate, limit: number): void {
  if (list.length >= limit && candidate.score <= list[list.length - 1]!.score) return;
  // One entry per neighbourhood of the grid.
  const scale = Math.hypot(candidate.fu[0], candidate.fu[1]) * 0.05;
  const near = list.findIndex((c) => Math.hypot(c.fu[0] - candidate.fu[0], c.fu[1] - candidate.fu[1]) < scale && Math.hypot(c.fv[0] - candidate.fv[0], c.fv[1] - candidate.fv[1]) < scale);
  if (near >= 0) {
    if (list[near]!.score >= candidate.score) return;
    list.splice(near, 1);
  }
  list.push(candidate);
  list.sort((p, q) => q.score - p.score);
  if (list.length > limit) list.length = limit;
}

/**
 * How far a constellation stands out, from the sums of capped peak heights of its two halves
 * (`inside` points of each fell inside the spectrum): each half alone and both together are
 * put on one scale (standard deviations above what chance gives for that many points), and
 * the best counts. A reduced copy has lost the fine half, a picture of texture all over shows
 * little of the coarse half; neither should drag the other down. Returned as an equivalent sum
 * of eight peaks, so that the numbers stay comparable.
 */
function standOut(spectrum: Spectrum, coarseSum: number, coarseInside: number, fineSum: number, fineInside: number): number {
  const { peakMean } = spectrum;
  let best = -Infinity;
  if (coarseInside >= SYNC_PEAKS - 2) best = (coarseSum - coarseInside * peakMean) / Math.sqrt(coarseInside);
  if (fineInside >= SYNC_PEAKS - 2) {
    best = Math.max(best, (fineSum - fineInside * peakMean) / Math.sqrt(fineInside));
    if (coarseInside >= SYNC_PEAKS - 2) best = Math.max(best, (coarseSum + fineSum - (coarseInside + fineInside) * peakMean) / Math.sqrt(coarseInside + fineInside));
  }
  if (best === -Infinity) return 0;
  return Math.max(0.001, SYNC_PEAKS * peakMean + best * Math.sqrt(SYNC_PEAKS));
}

/** How far the constellation stands out for the tile axes (fu, fv); see {@link standOut}. */
function constellationScore(spectrum: Spectrum, sync: Array<[number, number]>, fu: Vec, fv: Vec): number {
  const { n, peaks } = spectrum;
  const half = n / 2;
  const sums = [0, 0];
  const inside = [0, 0];
  for (let i = 0; i < sync.length; i++) {
    const [u, v] = sync[i]!;
    const kx = Math.round(n * (u * fu[0] + v * fv[0]));
    const ky = Math.round(n * (u * fu[1] + v * fv[1]));
    if (kx >= half - 1 || kx <= 1 - half || ky >= half - 1 || ky <= 1 - half || kx * kx + ky * ky < MIN_PEAK_RADIUS_SQ) continue;
    const value = peaks[((ky + n) % n) * n + ((kx + n) % n)]!;
    const part = i < SYNC_PEAKS ? 0 : 1;
    sums[part]! += value > PEAK_CAP ? PEAK_CAP : value;
    inside[part]!++;
  }
  return standOut(spectrum, sums[0]!, inside[0]!, sums[1]!, inside[1]!);
}

/**
 * Every turned, scaled and mirrored square grid: the constellation's points are
 * looked up for each rotation over the half-turn (the other half gives the
 * same constellation), both mirrorings and every period.
 */
function searchSquareGrids(spectrum: Spectrum, key: PixelKey, minPeriod: number, maxPeriod: number): GridCandidate[] {
  const { n, peaks } = spectrum;
  const half = n / 2;
  const count = key.sync.length;
  const radii = key.sync.map(([u, v]) => Math.hypot(u, v));
  const angles = key.sync.map(([u, v]) => Math.atan2(v, u));
  const cos = new Float64Array(count);
  const sin = new Float64Array(count);
  const best: GridCandidate[] = [];
  const step = (0.5 * Math.PI) / 180;
  for (const mirror of [1, -1]) {
    for (let angle = 0; angle < Math.PI; angle += step) {
      for (let i = 0; i < count; i++) {
        cos[i] = Math.cos(mirror * angles[i]! + angle) * radii[i]! * n;
        sin[i] = Math.sin(mirror * angles[i]! + angle) * radii[i]! * n;
      }
      for (let period = minPeriod; period <= maxPeriod; period *= 1.01) {
        const inverse = 1 / period;
        let coarseSum = 0, fineSum = 0, coarseInside = 0, fineInside = 0;
        for (let i = 0; i < count; i++) {
          const kx = Math.round(cos[i]! * inverse);
          const ky = Math.round(sin[i]! * inverse);
          if (kx >= half - 1 || kx <= 1 - half || ky >= half - 1 || ky <= 1 - half || kx * kx + ky * ky < MIN_PEAK_RADIUS_SQ) continue;
          const value = peaks[((ky + n) & (n - 1)) * n + ((kx + n) & (n - 1))]!;
          const capped = value > PEAK_CAP ? PEAK_CAP : value;
          if (i < SYNC_PEAKS) { coarseSum += capped; coarseInside++; } else { fineSum += capped; fineInside++; }
        }
        const score = standOut(spectrum, coarseSum, coarseInside, fineSum, fineInside);
        if (score <= 0) continue;
        if (best.length >= SQUARE_GRIDS_KEPT && score <= best[best.length - 1]!.score) continue;
        const c = Math.cos(angle) * inverse;
        const s = Math.sin(angle) * inverse;
        keepBest(best, { score, fu: [c, s], fv: [-s * mirror, c * mirror] }, SQUARE_GRIDS_KEPT);
      }
    }
  }
  return best;
}

/**
 * Upright grids only (also turned by a quarter and mirrored): what a screen capture, a
 * reduced copy and a crop hold. One unknown, the period, instead of period and angle, so far
 * fewer chance fits and a fainter constellation still stands out.
 */
function searchUprightGrids(spectrum: Spectrum, key: PixelKey, minPeriod: number, maxPeriod: number): GridCandidate[] {
  const best: GridCandidate[] = [];
  for (const [ux, uy] of [[1, 0], [0, 1]] as const) {
    for (const mirror of [1, -1]) {
      for (let period = minPeriod; period <= maxPeriod; period *= 1.003) {
        const f = 1 / period;
        const fu: Vec = [ux * f, uy * f];
        const fv: Vec = [-uy * f * mirror, ux * f * mirror];
        const score = constellationScore(spectrum, key.sync, fu, fv);
        if (score > 0) keepBest(best, { score, fu, fv }, 4);
      }
    }
  }
  return best;
}

/**
 * Any grid, also stretched or sheared: two of the strongest points of the
 * spectrum are taken for two points of the constellation, which fixes the grid;
 * the other points must then fall on peaks too.
 */
function searchAnyGrids(spectrum: Spectrum, key: PixelKey, minPeriod: number, maxPeriod: number): GridCandidate[] {
  const { n, power } = spectrum;
  const half = n / 2;
  // Strongest local maxima of the upper half-plane (the lower half mirrors it).
  const found: Array<{ x: number; y: number; value: number }> = [];
  for (let ky = 0; ky < half - 2; ky++) {
    for (let kx = -half + 2; kx < half - 2; kx++) {
      if (ky === 0 && kx <= 0) continue;
      if (kx * kx + ky * ky < MIN_PEAK_RADIUS_SQ) continue;
      const row = ky * n;
      const col = (kx + n) & (n - 1);
      const value = power[row + col]!;
      if (value < 6) continue;
      const up = ((ky - 1 + n) & (n - 1)) * n;
      const down = (ky + 1) * n;
      const l = (col - 1 + n) & (n - 1);
      const r = (col + 1) & (n - 1);
      if (value < power[row + l]! || value < power[row + r]! || value < power[up + col]! || value < power[down + col]! ||
          value < power[up + l]! || value < power[up + r]! || value < power[down + l]! || value < power[down + r]!) continue;
      found.push({ x: kx / n, y: ky / n, value });
    }
  }
  found.sort((p, q) => q.value - p.value);
  const strong = found.slice(0, 48);
  const best: GridCandidate[] = [];
  const minF = 1 / maxPeriod;
  const maxF = 1 / minPeriod;
  for (let a = 0; a < strong.length; a++) {
    for (let b = 0; b < strong.length; b++) {
      if (a === b) continue;
      for (const sign of [1, -1]) {
        const ax = strong[a]!.x, ay = strong[a]!.y;
        const bx = strong[b]!.x * sign, by = strong[b]!.y * sign;
        for (let i = 0; i < key.sync.length; i++) {
          const [u1, v1] = key.sync[i]!;
          // Both points from the same half: the coarse peaks, or the fine ones.
          const half0 = i < SYNC_PEAKS ? 0 : SYNC_PEAKS;
          for (let j = half0; j < half0 + SYNC_PEAKS; j++) {
            if (i === j) continue;
            const [u2, v2] = key.sync[j]!;
            const det = u1 * v2 - u2 * v1;
            if (det === 0) continue;
            // u1·fu + v1·fv = a, u2·fu + v2·fv = b
            const fu: Vec = [(ax * v2 - bx * v1) / det, (ay * v2 - by * v1) / det];
            const fv: Vec = [(u1 * bx - u2 * ax) / det, (u1 * by - u2 * ay) / det];
            const lu = Math.hypot(fu[0], fu[1]);
            const lv = Math.hypot(fv[0], fv[1]);
            if (lu < minF || lu > maxF || lv < minF || lv > maxF) continue;
            const ratio = lu / lv;
            if (ratio < 0.45 || ratio > 2.2) continue;
            // The axes of a stretched, turned picture stay near a right angle; a strong shear is not a copy we look for.
            const cosine = Math.abs(fu[0] * fv[0] + fu[1] * fv[1]) / (lu * lv);
            if (cosine > 0.5) continue;
            const score = constellationScore(spectrum, key.sync, fu, fv);
            if (score > 0) keepBest(best, { score, fu, fv }, 6);
          }
        }
      }
    }
  }
  return best;
}

/**
 * Sharpens a grid on the measured peak positions: each constellation point is
 * located to a fraction of a bin and the two tile axes are fitted to all of
 * them by least squares. Returns null when too few points stand out.
 */
function fitGrid(spectrum: Spectrum, sync: Array<[number, number]>, start: GridCandidate): GridCandidate | null {
  const { n, power } = spectrum;
  const half = n / 2;
  let fu = start.fu;
  let fv = start.fv;
  for (let pass = 0; pass < 3; pass++) {
    let suu = 0, suv = 0, svv = 0, sux = 0, suy = 0, svx = 0, svy = 0;
    let used = 0;
    const reach = pass === 0 ? 3 : 1;
    for (const [u, v] of sync) {
      const cx = Math.round(n * (u * fu[0] + v * fv[0]));
      const cy = Math.round(n * (u * fu[1] + v * fv[1]));
      if (Math.abs(cx) >= half - 4 || Math.abs(cy) >= half - 4) continue;
      let bestValue = 0, bx = cx, by = cy;
      for (let dy = -reach; dy <= reach; dy++) {
        for (let dx = -reach; dx <= reach; dx++) {
          const value = power[((cy + dy + n) & (n - 1)) * n + ((cx + dx + n) & (n - 1))]!;
          if (value > bestValue) { bestValue = value; bx = cx + dx; by = cy + dy; }
        }
      }
      if (bestValue < 5) continue;
      const at = (x: number, y: number) => Math.log(power[((y + n) & (n - 1)) * n + ((x + n) & (n - 1))]! + 1e-6);
      const c = at(bx, by);
      const parabola = (lo: number, hi: number) => {
        const curve = lo - 2 * c + hi;
        return curve < -1e-9 ? Math.max(-0.5, Math.min(0.5, (0.5 * (lo - hi)) / curve)) : 0;
      };
      const mx = (bx + parabola(at(bx - 1, by), at(bx + 1, by))) / n;
      const my = (by + parabola(at(bx, by - 1), at(bx, by + 1))) / n;
      const weight = Math.min(bestValue, PEAK_CAP);
      suu += weight * u * u; suv += weight * u * v; svv += weight * v * v;
      sux += weight * u * mx; suy += weight * u * my; svx += weight * v * mx; svy += weight * v * my;
      used++;
    }
    const det = suu * svv - suv * suv;
    if (used < 4 || Math.abs(det) < 1e-12) return pass === 0 ? null : { score: start.score, fu, fv };
    fu = [(sux * svv - svx * suv) / det, (suy * svv - svy * suv) / det];
    fv = [(svx * suu - sux * suv) / det, (svy * suu - suy * suv) / det];
  }
  return { score: constellationScore(spectrum, sync, fu, fv), fu, fv };
}

/** Folds along a candidate grid and correlates with the key, the tile upright and turned by a half-turn. */
function verifyGrid(w: Whitened, key: PixelKey, scratch: FoldScratch, grid: GridCandidate): PeakSearchResult {
  const periodU = 1 / Math.hypot(grid.fu[0], grid.fu[1]);
  const periodV = 1 / Math.hypot(grid.fv[0], grid.fv[1]);
  const n = gridFor(Math.min(periodU, periodV));
  const plan = bandPlan(key, n);
  crossSpectrum(w, plan, grid.fu, grid.fv, n, scratch);
  const upright = scoreAllShifts(plan, scratch, n, plan.ends.length, false);
  const turned = scoreAllShifts(plan, scratch, n, plan.ends.length, true);
  const halfTurn = turned.score > upright.score;
  const degrees = (Math.atan2(grid.fu[1], grid.fu[0]) * 180) / Math.PI + (halfTurn ? 180 : 0);
  return {
    score: Math.max(upright.score, turned.score),
    period: [periodU, periodV],
    rotation: ((degrees % 360) + 360) % 360,
    mirrored: grid.fu[0] * grid.fv[1] - grid.fu[1] * grid.fv[0] < 0,
  };
}

/** A grid is worth refining from this score: above what most unmarked pictures reach on any grid. */
const REFINE_FROM = 5.6;
/** A peak is worth polishing between the bins from this score (polishing adds at most about a half to it). */
const POLISH_FROM = 4.6;

function refineGrid(w: Whitened, key: PixelKey, scratch: FoldScratch, start: GridCandidate, first: PeakSearchResult): PeakSearchResult {
  let best = first;
  let grid = start;
  for (const [scaleStep, angleStep] of [[0.003, 0.0025], [0.001, 0.0008]] as const) {
    let improved = true;
    for (let round = 0; round < 3 && improved; round++) {
      improved = false;
      for (const [ds, da] of [[scaleStep, 0], [-scaleStep, 0], [0, angleStep], [0, -angleStep]] as const) {
        const c = Math.cos(da) * (1 + ds);
        const s = Math.sin(da) * (1 + ds);
        const trial: GridCandidate = {
          score: grid.score,
          fu: [grid.fu[0] * c - grid.fu[1] * s, grid.fu[0] * s + grid.fu[1] * c],
          fv: [grid.fv[0] * c - grid.fv[1] * s, grid.fv[0] * s + grid.fv[1] * c],
        };
        const result = verifyGrid(w, key, scratch, trial);
        if (result.score > best.score) { best = result; grid = trial; improved = true; }
      }
    }
  }
  return best;
}

function searchByPeaks(w: Whitened & { factor: number }, key: PixelKey, scratch: FoldScratch, sharp: Whitened & { factor: number } = w, middle?: Whitened & { factor: number }): PeakSearchResult | null {
  if (key.sync.length < 2 * SYNC_PEAKS - 2) return null;
  let spectrum = peakSpectrum(w);
  /** What the spectrum in use was taken from; candidate grids are in its pixels. */
  let from = w;
  const maxPeriod = Math.max(w.width, w.height) * 1.5;
  const minPeriod = 24;
  let best: PeakSearchResult | null = null;
  const consider = (candidates: GridCandidate[]) => {
    for (const candidate of candidates) {
      const fitted = fitGrid(spectrum, key.sync, candidate);
      for (const grid of fitted ? [fitted] : [candidate]) {
        // Cycles per pixel of the picture the spectrum came from, in pixels of the sharp one.
        const ratio = sharp.factor / from.factor;
        const onSharp: GridCandidate = { score: grid.score, fu: [grid.fu[0] * ratio, grid.fu[1] * ratio], fv: [grid.fv[0] * ratio, grid.fv[1] * ratio] };
        let result = verifyGrid(sharp, key, scratch, onSharp);
        // The peaks give the grid to about a bin of the spectrum; the fine part of the mark only
        // adds up when the grid is right to a fraction of a percent. A grid that already shows the
        // mark faintly is nudged in scale and angle to where it shows best.
        if (result.score >= REFINE_FROM) result = refineGrid(sharp, key, scratch, onSharp, result);
        // Reported in pixels of the reduced picture, as the caller expects.
        result.period = [(result.period[0] * sharp.factor) / w.factor, (result.period[1] * sharp.factor) / w.factor];
        result.sync = constellationScore(spectrum, key.sync, grid.fu, grid.fv);
        if (!best || result.score > best.score) best = result;
      }
      if (best && best.score >= SEARCH_CUT + 4) return true;
    }
    return false;
  };
  if (consider(searchUprightGrids(spectrum, key, minPeriod, maxPeriod))) return best;
  const reduced = spectrum;
  if (middle && middle.factor < w.factor) {
    // The reduced picture has lost the fine peaks. An upright copy is looked for once more in a
    // sharper one (its middle, when it is larger than the transform), where they still stand.
    spectrum = peakSpectrum(middle);
    from = middle;
    const found = consider(searchUprightGrids(spectrum, key, minPeriod, Math.max(middle.width, middle.height) * 1.5));
    spectrum = reduced;
    from = w;
    if (found) return best;
  }
  if (consider(searchSquareGrids(spectrum, key, minPeriod, maxPeriod))) return best;
  consider(searchAnyGrids(spectrum, key, minPeriod, maxPeriod).slice(0, 4));
  return best;
}

/** For the robustness bench and tests only. */
export const __internals = { amplitudeMap, informedLow, embedInScript, embedInKernel, searchByPeaks, whiten, peakSpectrum, searchSquareGrids, searchAnyGrids, fitGrid, verifyGrid, constellationScore, foldScratch };

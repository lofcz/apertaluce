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
 * The tile is derived from a secret key: making the mark and reading it need the key. Copying
 * it does not. Every picture of a key carries the same tile, so it can be taken from marked
 * pictures and laid on another, where the detector finds it as it finds the key's own mark;
 * ./record.ts ties a found mark to the picture it was put in. The mark carries one bit
 * (ours / not ours) per key.
 */
import { fft2d, fftPlan, toComplex } from "../fft.ts";
import { pixelKernel, type PixelKernel } from "./kernel.ts";

export interface RgbaImage {
  data: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
}

/**
 * The tile layout {@link derivePixelKey} gives unless told otherwise. A key of one scheme does
 * not read pictures of another. Scheme 4 (see `SYNC_PEAKS`) is there to be asked for; the
 * detector's cuts were measured on scheme 3 and have not been measured again for it.
 */
export const PIXEL_MARK_SCHEME = 3;
export type PixelMarkScheme = 3 | 4;

/** Canonical tile resolution (cells per side). */
const TILE = 128;
/** The same, for those who place the tile: an offset is counted in these cells. */
export const TILE_CELLS = TILE;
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

/**
 * Synchronisation peaks: plain sinusoids in the tile, sharp points in a copy's spectrum that
 * turn and scale with it. Each part of the mark has its own. Those of the coarse part
 * survive a reduction to a third; they hold two thirds of that part's energy
 * (`COARSE_SYNC` each when there are eight, next to unit-variance noise), because a faint
 * pattern is found by its peaks or not at all. Those of the fine part (`FINE_SYNC` each of
 * eight) sit at the grain of texture and are as strong as the texture lets the fine part be:
 * a copy that is not much reduced is found by them even when the picture is texture all over.
 *
 * How many there are is the scheme's. Scheme 3 has eight to a part: eight waves in eight
 * directions add up to a regular lattice, which is what the difference to the original shows
 * on flat colour. Scheme 4 spreads the same energy over sixteen, each half as strong: sixteen
 * waves add up to grain. Measured on the five sample pictures (docs/MEASURED.md,
 * bench/picture.ts): found in 112 of 135 copies against 109, in 74 of 75 turned copies
 * against 74; unmarked pictures score higher under it (600 scores each: 99 % under 5.98
 * against 5.81, the highest 6.35 against 5.98), which is why it is not the default.
 */
const SYNC_PEAKS: Record<PixelMarkScheme, number> = { 3: 8, 4: 16 };
/** The count the amplitudes below and the constellation's score are stated for. */
const SYNC_PEAKS_BASE = 8;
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
  /** Tile frequencies (cycles per tile) of the synchronisation peaks: the coarse part's, then the fine part's. */
  sync: Array<[number, number]>;
  /** How many of `sync` are the coarse part's. */
  coarseSync: number;
  scheme: PixelMarkScheme;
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

/**
 * Derives the tile of a key. `secret` is any byte string with at least 128 bits of entropy.
 * `scheme` is for pictures marked before the scheme changed: the same secret gives each scheme
 * a tile of its own.
 */
export async function derivePixelKey(secret: Uint8Array | string, id = "k1", scheme: PixelMarkScheme = PIXEL_MARK_SCHEME): Promise<PixelKey> {
  const peaks = SYNC_PEAKS[scheme];
  if (!peaks) throw new Error(`pixel mark scheme ${String(scheme)} is not one of ${Object.keys(SYNC_PEAKS).join(", ")}`);
  const bytes = typeof secret === "string" ? new TextEncoder().encode(secret) : secret;
  const label = new TextEncoder().encode(`pixel-mark/${scheme}/`);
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
    // Radii nearer than this are taken for the same; the more points, the less room between them.
    const apart = (0.35 * SYNC_PEAKS_BASE) / peaks;
    for (let i = 0; i < peaks; i++) {
      for (let attempt = 0; attempt < 50; attempt++) {
        const angle = ((i + 0.15 + 0.7 * random()) * Math.PI) / peaks;
        const radius = radiusMin + ((i * 5) % peaks + random()) * ((radiusMax - radiusMin) / peaks);
        const u = Math.round(radius * Math.cos(angle));
        const v = Math.round(radius * Math.sin(angle));
        if (points.some(([pu, pv]) => (pu === u && pv === v) || (pu === -u && pv === -v) || Math.abs(Math.hypot(pu, pv) - Math.hypot(u, v)) < apart)) continue;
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
  // The same energy whatever the count.
  const each = Math.sqrt(SYNC_PEAKS_BASE / peaks);
  addPeaks(coarse, coarseSync, COARSE_SYNC * each);
  addPeaks(fine, fineSync, FINE_SYNC * each);
  const sync = [...coarseSync, ...fineSync];
  unit(coarse);
  unit(fine);
  const tile = new Float32Array(TILE * TILE);
  for (let i = 0; i < tile.length; i++) tile[i] = coarse[i]! + fine[i]!;
  return { tile, coarse, fine, sync, coarseSync: coarseSync.length, scheme, spectra: new Map(), id };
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
  // The kernel's transform is fft2d's, value for value; a key's spectra are made once, and a fresh
  // worker would otherwise make them in script not yet compiled well.
  const kernel = pixelKernel();
  const turns = kernel ? lodge(kernel, turnsFor(n, false)) : 0, rev = kernel && turns ? lodge(kernel, fftPlan(n).rev) : 0;
  const at = kernel && turns && rev ? kernel.alloc(16 * n * n) : 0;
  if (kernel && at) {
    new Float64Array(kernel.memory.buffer, at, 2 * n * n).set(spectrum);
    kernel.fft2(at, n, 0, turns, rev);
    spectrum.set(new Float64Array(kernel.memory.buffer, at, 2 * n * n));
  } else fft2d(spectrum, n);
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
  /** Where the tile grid starts against the picture's corner, in tile cells along x and y (cyclic, 0 to 128). */
  offset?: [number, number];
}

/**
 * How strong each part of the mark is at each place (grey levels, standard
 * deviation). Three kinds of place:
 *
 * Flat colour, lines, edges and text get the two floors and nothing else: the
 * coarse part at `COARSE_FLOOR` and the fine part at `FINE_FLOOR`, both written
 * by dithering, so what lands in the file is single-level grain, the same on an
 * outline as on the ground beside it. Nothing follows a stroke. The fine floor
 * is what an unscaled or mildly reduced copy is read by: flat and soft ground
 * holds nothing of its own at that grain, so a little goes far.
 *
 * Texture gets more, in proportion to its own detail: `FINE_SLOPE` grey levels
 * of fine mark and `COARSE_SLOPE` of coarse mark per grey level of detail. The
 * detail is taken as the lowest of its neighbourhood, so one line on flat
 * ground is not texture.
 *
 * And what is busy only because it is drawn (strokes of strong contrast with
 * flat ground between them: line art, lettering, the outlines of a cartoon)
 * is not texture either, however dense: there the share of flat cells around
 * decides, see `FLAT_SOME` and `FLAT_MANY`.
 */
const COARSE_FLOOR = 0.4;
const COARSE_SLOPE = 0.2;
const COARSE_CEIL = 2;
const FINE_FLOOR = 0.27;
const FINE_SLOPE = 0.6;
const FINE_CEIL = 4;
/** Detail under this (grey levels) is sensor grain or compression residue, not texture. */
const DETAIL_FREE = 0.8;
/**
 * A cell is flat ground when its own detail is under `FLAT_EPS` grey levels, or under
 * `FLAT_REL` of how far the brightness ranges within `FLAT_REACH` cells of four pixels: beside
 * a stroke of strong contrast, the ripple a codec or a soft brush leaves is still ground.
 */
const FLAT_EPS = 0.75;
const FLAT_REL = 0.04;
const FLAT_REACH = 2;
/** Flat cells count toward "this is drawn" only where the brightness ranges this far: not at all under the first, fully from the second. */
const RANGE_LO = 80;
const RANGE_HI = 180;
/** Texture keeps its full strength while under `FLAT_SOME` of the cells around are such flat ground, and has none from `FLAT_MANY`. */
const FLAT_SOME = 0.04;
const FLAT_MANY = 0.16;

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
 * are smooth; every pixel takes its cell's value). `strength` is folded in.
 */
function amplitudeMap(image: RgbaImage, factor: number, strength: number): { coarse: Float32Array; fine: Float32Array; width: number; height: number } {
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
  return amplitudeFrom(mean, fine, mw, mh, strength);
}

/** The amplitude maps from the mean brightness and the mean deviation of each cell of an mw x mh grid (fine becomes the fine map). */
export function amplitudeFrom(mean: Float32Array, fine: Float32Array, mw: number, mh: number, strength: number): { coarse: Float32Array; fine: Float32Array; width: number; height: number } {
  // Detail of the two finest octaves only: what has the grain of the fine part and can hide it.
  const smooth = blur3(mean, mw, mh);
  for (let i = 0; i < fine.length; i++) fine[i] = fine[i]! + Math.abs(mean[i]! - smooth[i]!);
  // Texture is judged on a grid twice as coarse again. A line answers within two cells of
  // itself; the lowest value within four cells is then that of the flat ground beside it.
  // Texture has no flat ground that near, and keeps its value.
  const pw = Math.ceil(mw / 2);
  const ph = Math.ceil(mh / 2);
  const pooled = new Float32Array(pw * ph);
  // The brightest and the darkest of each such cell (the brightest negated, for the minimum filter).
  const highest = new Float32Array(pw * ph);
  const lowest = new Float32Array(pw * ph);
  for (let py = 0; py < ph; py++) {
    const rowA = 2 * py * mw;
    const rowB = Math.min(mh - 1, 2 * py + 1) * mw;
    for (let px = 0; px < pw; px++) {
      const xa = 2 * px;
      const xb = Math.min(mw - 1, xa + 1);
      pooled[py * pw + px] = (fine[rowA + xa]! + fine[rowA + xb]! + fine[rowB + xa]! + fine[rowB + xb]!) * 0.25;
      const a = mean[rowA + xa]!;
      const b = mean[rowA + xb]!;
      const c = mean[rowB + xa]!;
      const d = mean[rowB + xb]!;
      let high = a;
      if (b > high) high = b;
      if (c > high) high = c;
      if (d > high) high = d;
      let low = a;
      if (b < low) low = b;
      if (c < low) low = c;
      if (d < low) low = d;
      highest[py * pw + px] = -high;
      lowest[py * pw + px] = low;
    }
  }
  const hidden = blur3(minFilter(pooled, pw, ph, 2), pw, ph);
  // What is drawn has flat ground in it. Where strokes of strong contrast stand with flat cells
  // around them (the fills of a drawing, the paper between letters), what is busy there is
  // lines, edges and text, and those are left alone.
  const top = minFilter(highest, pw, ph, FLAT_REACH);
  const bottom = minFilter(lowest, pw, ph, FLAT_REACH);
  const flatShare = new Float32Array(pw * ph);
  for (let py = 0; py < ph; py++) {
    const rowA = 2 * py * mw;
    const rowB = Math.min(mh - 1, 2 * py + 1) * mw;
    for (let px = 0; px < pw; px++) {
      const xa = 2 * px;
      const xb = Math.min(mw - 1, xa + 1);
      const range = -top[py * pw + px]! - bottom[py * pw + px]!;
      const eps = FLAT_REL * range > FLAT_EPS ? FLAT_REL * range : FLAT_EPS;
      // Only strong contrast makes lines of what is not flat: soft shading has none and is no drawing.
      const strong = range <= RANGE_LO ? 0 : range >= RANGE_HI ? 1 : (range - RANGE_LO) / (RANGE_HI - RANGE_LO);
      flatShare[py * pw + px] = strong * ((fine[rowA + xa]! < eps ? 1 : 0) + (fine[rowA + xb]! < eps ? 1 : 0) + (fine[rowB + xa]! < eps ? 1 : 0) + (fine[rowB + xb]! < eps ? 1 : 0)) * 0.25;
    }
  }
  const around = boxBlur(flatShare, pw, ph, 2);
  for (let i = 0; i < around.length; i++) {
    const t = (FLAT_MANY - around[i]!) / (FLAT_MANY - FLAT_SOME);
    around[i] = t < 0 ? 0 : t > 1 ? 1 : t;
  }
  const real = blur3(minFilter(around, pw, ph, 1), pw, ph);
  const coarse = new Float32Array(mw * mh);
  for (let my = 0; my < mh; my++) {
    const from = (my >> 1) * pw;
    for (let mx = 0, i = my * mw; mx < mw; mx++, i++) {
      const detail = hidden[from + (mx >> 1)]! - DETAIL_FREE;
      const texture = detail > 0 ? detail * real[from + (mx >> 1)]! : 0;
      const rough = COARSE_FLOOR + COARSE_SLOPE * texture;
      coarse[i] = strength * (rough < COARSE_CEIL ? rough : COARSE_CEIL);
      const grain = FINE_SLOPE * texture > FINE_FLOOR ? FINE_SLOPE * texture : FINE_FLOOR;
      fine[i] = strength * (grain < FINE_CEIL ? grain : FINE_CEIL);
    }
  }
  return { coarse, fine, width: mw, height: mh };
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

/**
 * Where the tile falls on a picture of width x height at an offset: per column of one span (after
 * which it repeats) its tile cell and the weight of the next, per row the same.
 */
export function tilePlace(width: number, height: number, offset: readonly [number, number]): { span: number; x0: Int32Array; xw: Float32Array; y0: Int32Array; wy: Float64Array; factor: number } {
  const short = Math.min(width, height);
  const span = tileSpan(short, width);
  const cellsPerPixel = (TILES_PER_SHORT_SIDE * TILE) / short;
  const [ox, oy] = offset;
  const x0 = new Int32Array(span), xw = new Float32Array(span), y0 = new Int32Array(height), wy = new Float64Array(height);
  for (let x = 0; x < span; x++) {
    const pos = (tilePosition(x, span, width, cellsPerPixel) + ox) % TILE;
    x0[x] = Math.floor(pos);
    xw[x] = pos - x0[x]!;
  }
  for (let y = 0; y < height; y++) {
    const pos = (y * cellsPerPixel + oy) % TILE;
    y0[y] = Math.floor(pos);
    wy[y] = pos - y0[y]!;
  }
  return { span, x0, xw, y0, wy, factor: Math.max(1, Math.round(short / 512)) };
}

/** The constants the kernel takes, in the order of its enum (native/kernel.c). */
export const KERNEL_PARAMS = Float64Array.of(COARSE_FLOOR, COARSE_SLOPE, COARSE_CEIL, FINE_FLOOR, FINE_SLOPE, FINE_CEIL, DETAIL_FREE, FLAT_EPS, FLAT_REL, FLAT_REACH, RANGE_LO, RANGE_HI, FLAT_SOME, FLAT_MANY);
/** Past this many pixels the script does the work: the kernel's memory, once grown, stays grown. */
const KERNEL_MAX_PIXELS = 16_000_000;

/** The same as {@link embedInScript}, pixel for pixel, with the two long loops run by the compiled kernel. Null when there is none. */
function embedInKernel(image: RgbaImage, key: PixelKey, options: EmbedOptions): { psnr: number } | null {
  const { data, width, height } = image;
  if (width * height > KERNEL_MAX_PIXELS || width < 2 || height < 2) return null;
  const kernel = pixelKernel();
  if (!kernel) return null;
  kernel.reset();
  // Everything the script writes is allocated before the kernel allocates its own.
  const pData = kernel.alloc(4 * width * height);
  if (!pData) return null;
  new Uint8Array(kernel.memory.buffer, pData, 4 * width * height).set(data);
  const done = embedInKernelAt(kernel, pData, width, height, key, options);
  if (done) data.set(new Uint8Array(kernel.memory.buffer, pData, 4 * width * height));
  return done;
}

/**
 * embedInKernel on a picture already in the kernel's memory at pData, marked where it is; what it
 * needs besides goes after what the kernel holds. Null when there is no room (the picture is then
 * as it was).
 */
export function embedInKernelAt(kernel: PixelKernel, pData: number, width: number, height: number, key: PixelKey, options: EmbedOptions): { psnr: number } | null {
  if (width * height > KERNEL_MAX_PIXELS || width < 2 || height < 2) return null;
  const short = Math.min(width, height);
  const factor = Math.max(1, Math.round(short / 512));
  const span = tileSpan(short, width);
  const pTiles = kernel.alloc(2 * TILE * TILE * 4);
  const pX0 = kernel.alloc(4 * span);
  const pXw = kernel.alloc(4 * span);
  const pY0 = kernel.alloc(4 * height);
  const pWy = kernel.alloc(8 * height);
  const pRows = kernel.alloc(2 * (TILE + 1) * 4);
  const pPix = kernel.alloc(2 * (span + 1) * 8);
  const pParams = kernel.alloc(8 * KERNEL_PARAMS.length);
  const pMaps = kernel.alloc(4 * 4);
  const pResult = kernel.alloc(8 * 2);
  if (!pTiles || !pX0 || !pXw || !pY0 || !pWy || !pRows || !pPix || !pParams || !pMaps || !pResult) return null;
  let buffer = kernel.memory.buffer;
  new Float64Array(buffer, pParams, KERNEL_PARAMS.length).set(KERNEL_PARAMS);
  kernel.amplitude(pData, width, height, factor, options.strength ?? 1, pParams, pMaps);
  // The kernel allocated its maps in there: the memory may have moved.
  buffer = kernel.memory.buffer;
  const tiles = new Float32Array(buffer, pTiles, 2 * TILE * TILE);
  tiles.set(key.coarse, 0);
  tiles.set(key.fine, TILE * TILE);
  const cellsPerPixel = (TILES_PER_SHORT_SIDE * TILE) / short;
  const [ox, oy] = options.offset ?? [0, 0];
  const x0 = new Int32Array(buffer, pX0, span);
  const xw = new Float32Array(buffer, pXw, span);
  for (let x = 0; x < span; x++) {
    const pos = (tilePosition(x, span, width, cellsPerPixel) + ox) % TILE;
    x0[x] = Math.floor(pos);
    xw[x] = pos - x0[x]!;
  }
  const y0 = new Int32Array(buffer, pY0, height);
  const wy = new Float64Array(buffer, pWy, height);
  for (let y = 0; y < height; y++) {
    const pos = (y * cellsPerPixel + oy) % TILE;
    y0[y] = Math.floor(pos);
    wy[y] = pos - y0[y]!;
  }
  kernel.apply(pData, width, height, factor, pMaps, pTiles, pX0, pXw, span, pY0, pWy, pRows, pPix, pResult);
  buffer = kernel.memory.buffer;
  const result = new Float64Array(buffer, pResult, 2);
  const mse = result[1]! ? result[0]! / result[1]! : 0;
  return { psnr: mse > 0 ? 10 * Math.log10((255 * 255) / mse) : Infinity };
}

/** The embedder in script alone: the reference the kernel is held to, and what runs where there is no kernel. */
function embedInScript(image: RgbaImage, key: PixelKey, options: EmbedOptions = {}): { psnr: number } {
  const { data, width, height } = image;
  const short = Math.min(width, height);
  const factor = Math.max(1, Math.round(short / 512));
  const amplitude = amplitudeMap(image, factor, options.strength ?? 1);
  const coarseAmp = amplitude.coarse;
  const fineAmp = amplitude.fine;

  // Tile phase per column / row: the period is short / TILES_PER_SHORT_SIDE pixels.
  const cellsPerPixel = (TILES_PER_SHORT_SIDE * TILE) / short;
  const span = tileSpan(short, width);
  const [ox, oy] = options.offset ?? [0, 0];
  const x0 = new Int32Array(width);
  const xw = new Float32Array(width);
  // The amplitude cell of each column.
  const cellOf = new Int32Array(width);
  for (let x = 0; x < width; x++) {
    const pos = (tilePosition(x, span, width, cellsPerPixel) + ox) % TILE;
    x0[x] = Math.floor(pos);
    xw[x] = pos - x0[x]!;
    cellOf[x] = Math.floor(x / factor);
  }
  const coarseRow = new Float32Array(TILE + 1);
  const fineRow = new Float32Array(TILE + 1);
  let squared = 0;
  let touched = 0;
  // The dither: one draw per pixel, the same for every run on the same picture.
  let seed = (width * 73856093) ^ (height * 19349663);
  for (let py = 0; py < height; py++) {
    const pos = (py * cellsPerPixel + oy) % TILE;
    const y0 = Math.floor(pos);
    const wy = pos - y0;
    const rowA = y0 * TILE;
    const rowB = ((y0 + 1) % TILE) * TILE;
    for (let c = 0; c < TILE; c++) {
      coarseRow[c] = key.coarse[rowA + c]! * (1 - wy) + key.coarse[rowB + c]! * wy;
      fineRow[c] = key.fine[rowA + c]! * (1 - wy) + key.fine[rowB + c]! * wy;
    }
    coarseRow[TILE] = coarseRow[0]!;
    fineRow[TILE] = fineRow[0]!;
    const cells = Math.floor(py / factor) * amplitude.width;
    let p = 4 * py * width;
    for (let px = 0; px < width; px++, p += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
      if (data[p + 3] === 0) continue;
      touched++;
      const cx = x0[px]!;
      const wx = xw[px]!;
      const at = cells + cellOf[px]!;
      const change =
        coarseAmp[at]! * (coarseRow[cx]! + (coarseRow[cx + 1]! - coarseRow[cx]!) * wx) +
        fineAmp[at]! * (fineRow[cx]! + (fineRow[cx + 1]! - fineRow[cx]!) * wx);
      // Dithered rounding: the mean change is the wanted one even where that is a fraction of a level.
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
 * page. Search: 2,162 scores, no detection, highest 6.38, 99 % under 5.92; an
 * exponential fit to the top tenth puts the chance of passing 7.5 at about 2 in
 * a million per picture and key. Thumbnails of 512, 400 and 256 px, four keys:
 * 9,660 readings, none found, the highest search score 6.78. Aligned tests
 * alone: 1,610 scores, highest 4.86; the fit gives about 3 in a million for 6.5.
 * All of these are extrapolations, not counts.
 */
export const ALIGNED_CUT = 6.5;
/**
 * The first aligned test, the copy's own frame at its own proportions, is one hypothesis and
 * not fourteen. Measured on unmarked pictures reduced to 512, 400, 320 and 256 px as JPEG, 30
 * keys: 96,600 scores, highest 5.03, one over 5, 7 over 4.5, 64 over 4; the tail follows a
 * normal one with about 20 looks, which puts passing 5.8 at about 1 in ten million
 * (extrapolated).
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

/** The whole factor a picture is reduced by to bring its shorter side to maxShort or under. */
const factorFor = (image: RgbaImage, maxShort: number): number => Math.max(1, Math.floor(Math.min(image.width, image.height) / maxShort));

/** Luminance, reduced by an integer factor, high-passed and normalised by local contrast. full: the picture's luminance, when the caller has it. */
function whiten(image: RgbaImage, maxShort: number, full: Float32Array = luminance(image)): Whitened & { factor: number } {
  const factor = factorFor(image, maxShort);
  let width = image.width;
  let height = image.height;
  if (factor > 1) {
    width = Math.floor(image.width / factor);
    height = Math.floor(image.height / factor);
  }
  // The compiled kernel does it all, and keeps what it made for the folds to come.
  const kernel = image.width * image.height <= KERNEL_WHITEN ? pixelKernel() : null;
  if (kernel) {
    const at = lodge(kernel, full), to = at ? kernel.alloc(4 * width * height) : 0;
    if (at && to && to + 4 * width * height <= KERNEL_ROOM && kernel.whiten(at, image.width, image.height, factor, to)) {
      const values = new Float32Array(width * height);
      values.set(new Float32Array(kernel.memory.buffer, to, values.length));
      lodgings.set(values, { epoch: kernel.epoch(), at: to });
      return { values, width, height, factor };
    }
  }
  let y = full;
  if (factor > 1) {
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
  /** The highest frequency along either axis among the bins. */
  reach: number;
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
    reach: bins.reduce((most, b) => Math.max(most, Math.abs(b.fu), Math.abs(b.fv)), 0),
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
 * The length of (a, b), both finite, as Math.hypot works it out in V8: each over the greater, the
 * root of the sum of their squares, times the greater. Written out because the builtin, which takes
 * any number of arguments, is many times slower, and because the kernel has to work it out the same way.
 */
function length2(a: number, b: number): number {
  a = Math.abs(a); b = Math.abs(b);
  const most = a > b ? a : b;
  if (most === 0) return 0;
  a /= most; b /= most;
  return Math.sqrt(a * a + b * b) * most;
}

/**
 * The detector's use of the compiled kernel (native/kernel.c). What the kernel reads (a whitened
 * picture, a plan's tables) is put in its memory once and found again by the epoch it was put
 * there in: when the memory has been given up since, by this detector or by another user of the
 * kernel, it is put there again.
 */
interface Lodged { epoch: number; at: number }
const lodgings = new WeakMap<object, Lodged>();
/** Bytes of the kernel's memory the detector lodges things in at most. */
const KERNEL_ROOM = 1 << 29;
/** The kernel whitens pictures of this many pixels at most: it works in five times their room. */
const KERNEL_WHITEN = 4_000_000;
/** The epoch in which something found no room: the next detection that asks for room gives the memory up first. */
let crowded = -1;

/** Where a copy of `values` lies in the kernel's memory, put there now if it is not there: 0 when there is no room. Views of the memory made before may be detached. */
function lodge(kernel: PixelKernel, values: Float32Array | Float64Array | Int32Array | Uint32Array): number {
  const epoch = kernel.epoch();
  const known = lodgings.get(values);
  if (known && known.epoch === epoch) return known.at;
  const at = kernel.alloc(values.byteLength);
  // A detection begins in fresh memory; whoever lodges without one is not given the whole of it.
  if (!at || at + values.byteLength > KERNEL_ROOM) { crowded = epoch; return 0; }
  new Uint8Array(kernel.memory.buffer, at, values.byteLength).set(new Uint8Array(values.buffer, values.byteOffset, values.byteLength));
  lodgings.set(values, { epoch, at });
  return at;
}

/** The turns of a transform of n values as the kernel takes them: for k under n / 2, (wr, wr) and (-wi, wi). */
const kernelTurns = new Map<number, Float64Array>();
function turnsFor(n: number, inverse: boolean): Float64Array {
  let turns = kernelTurns.get(inverse ? -n : n);
  if (!turns) {
    const { cos, sin } = fftPlan(n);
    turns = new Float64Array(2 * n);
    for (let k = 0; k < n >> 1; k++) {
      const wi = inverse ? sin[k]! : -sin[k]!;
      turns[4 * k] = cos[k]!; turns[4 * k + 1] = cos[k]!; turns[4 * k + 2] = -wi; turns[4 * k + 3] = wi;
    }
    kernelTurns.set(inverse ? -n : n, turns);
  }
  return turns;
}

/** The kernel and the room a scratch has in its memory (made now if the memory was given up since), or null: no kernel, or no room. */
function roomOf(scratch: FoldScratch): { kernel: PixelKernel; room: NonNullable<FoldScratch["room"]> } | null {
  const kernel = pixelKernel();
  if (!kernel) return null;
  if (!scratch.room || scratch.room.epoch !== kernel.epoch()) {
    // Whoever gave the memory up has done with it. Where something found no room since, this detection starts in it afresh.
    if (scratch.room || crowded === kernel.epoch()) kernel.reset();
    const cells = 128 * 128;
    const room = { epoch: kernel.epoch(), acc: kernel.alloc(8 * cells), count: kernel.alloc(4 * cells), grid: kernel.alloc(16 * cells), bins: kernel.alloc(4 * scratch.colBin.length), re: kernel.alloc(8 * cells), im: kernel.alloc(8 * cells), peak: 0, near: kernel.alloc(8 * (2 * cells + 2) + 8 * 32 + 4 * 9 * cells), crossed: false };
    if (!room.acc || !room.count || !room.grid || !room.bins || !room.re || !room.im || !room.near) return null;
    scratch.room = room;
  }
  return { kernel, room: scratch.room };
}

/** crossSpectrum in the kernel: the fold, the transform and the product with the key, the same numbers as the script's. False when it could not be done there. */
function crossInKernel(w: Whitened, plan: BandPlan, fu: Vec, fv: Vec, n: number, scratch: FoldScratch): boolean {
  if (w.values.length > KERNEL_MAX_PIXELS || w.width > scratch.colBin.length) return false;
  const held = roomOf(scratch);
  if (!held) return false;
  const { kernel, room } = held;
  const values = lodge(kernel, w.values), index = lodge(kernel, plan.index), keyRe = lodge(kernel, plan.keyRe), keyIm = lodge(kernel, plan.keyIm), turns = lodge(kernel, turnsFor(n, false)), rev = lodge(kernel, fftPlan(n).rev);
  if (!values || !index || !keyRe || !keyIm || !turns || !rev) return false;
  const bins = plan.index.length;
  kernel.fold(values, w.width, w.height, fu[0], fu[1], fv[0], fv[1], n, room.acc, room.count, room.grid, room.bins);
  kernel.fft2(room.grid, n, 0, turns, rev);
  kernel.cross(room.grid, index, keyRe, keyIm, bins, room.re, room.im);
  scratch.re.set(new Float64Array(kernel.memory.buffer, room.re, bins));
  scratch.im.set(new Float64Array(kernel.memory.buffer, room.im, bins));
  room.crossed = true;
  return true;
}

/**
 * Folds `w` along the tile axes `fu`, `fv` (cycles per pixel of the whitened
 * image; an upright grid of period p is [1/p, 0], [0, 1/p]) into an n×n grid
 * and returns its whitened cross-spectrum with the key at the plan's bins:
 * each frequency keeps the phase difference and the key's magnitude, so a
 * picture's own coloured spectrum cannot dominate the sum.
 */
function crossSpectrum(w: Whitened, plan: BandPlan, fu: Vec, fv: Vec, n: number, scratch: FoldScratch): void {
  if (crossInKernel(w, plan, fu, fv, n, scratch)) return;
  if (scratch.room) scratch.room.crossed = false;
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
    const norm = 1 / (length2(fr, fi) + 1e-12);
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
  /** Where the kernel has its own room for this scratch (see roomOf): the fold's bins, the grid, the cross-spectrum, and the large grid of peakSpectrum once it was asked for. */
  room?: { epoch: number; acc: number; count: number; grid: number; bins: number; re: number; im: number; peak: number; /** Room for scoreNearZero: running sums, energies, nine shifts and the answer, the turns missing. */ near: number; /** Whether re and im hold the cross-spectrum the scratch holds. */ crossed: boolean };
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
function scoreNearZero(plan: BandPlan, scratch: FoldScratch, n: number, cx = 0, cy = 0): FoldPeak {
  const near = nearInKernel(plan, scratch, n, cx, cy);
  if (near) return near;
  const { re, im, sums, energies } = scratch;
  const { fu, fv } = plan;
  const bins = plan.index.length;
  let best = -Infinity;
  let bestShift: [number, number] = [0, 0];
  // Running sums over the bins in order; a range is a difference of two of them. The energy is the same at every shift.
  let energy = 0;
  sums[0] = energies[0] = 0;
  for (let k = 0; k < bins; k++) {
    energy += re[k]! * re[k]! + im[k]! * im[k]!;
    energies[k + 1] = energy;
  }
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      let sum = 0;
      // The shift in 512ths of the grid: whole when the tile's offset is a whole number of cells, as the picture mark's is.
      const qx = ((dx + cx) * 512) / n, qy = ((dy + cy) * 512) / n;
      if (dx === 0 && dy === 0 && cx === 0 && cy === 0) {
        for (let k = 0; k < bins; k++) { sum += re[k]!; sums[k + 1] = sum; }
      } else if (Number.isInteger(qx) && Number.isInteger(qy) && plan.reach * (Math.abs(qx) + Math.abs(qy)) < TURNS) {
        // A bin's turn is then (2 pi q) / 512 for a whole q, the very number the sum below works
        // out, and its cos and sin are kept from the first time they were asked for: there are
        // not many such q, and every picture and every offset asks for the same ones.
        const turns = (turnsKept ??= new Float64Array(4 * TURNS).fill(Number.NaN));
        for (let k = 0; k < bins; k++) {
          const q = fu[k]! * qx + fv[k]! * qy, at = 2 * (q + TURNS);
          let cos = turns[at]!;
          if (cos !== cos) {
            const angle = (2 * Math.PI * q) / 512;
            turns[at] = cos = Math.cos(angle); turns[at + 1] = Math.sin(angle);
          }
          sum += re[k]! * cos - im[k]! * turns[at + 1]!;
          sums[k + 1] = sum;
        }
      } else {
        for (let k = 0; k < bins; k++) {
          const angle = (2 * Math.PI * (fu[k]! * (dx + cx) + fv[k]! * (dy + cy))) / n;
          sum += re[k]! * Math.cos(angle) - im[k]! * Math.sin(angle);
          sums[k + 1] = sum;
        }
      }
      for (const [from, to] of plan.ranges) {
        const score = (sums[to]! - sums[from]!) / Math.sqrt(energies[to]! - energies[from]! + 1e-30);
        if (score > best) { best = score; bestShift = [dx + cx, dy + cy]; }
      }
    }
  }
  return { score: best, shift: bestShift };
}

/** How far either side of nought the whole turns of scoreNearZero are kept (in 512ths of a turn), and their cos and sin in pairs, made when first asked for. */
const TURNS = 1 << 16;
let turnsKept: Float64Array | undefined;

/** What the kernel reads of a plan for scoreNearZero: the frequencies of its bins as whole numbers of 32 bits, and its ranges. */
const nearPlans = new WeakMap<BandPlan, { fu: Int32Array; fv: Int32Array; ranges: Int32Array }>();

/**
 * scoreNearZero in the kernel, where the cross-spectrum is still in its memory and every one of the
 * nine shifts is a whole number of 512ths whose turns are kept (always so for the picture mark's
 * offsets). A turn not worked out yet is worked out here, as the script works it out, and the reading
 * made again. Null when it cannot be done there.
 */
function nearInKernel(plan: BandPlan, scratch: FoldScratch, n: number, cx: number, cy: number): FoldPeak | null {
  const room = scratch.room;
  const kernel = room && room.crossed ? pixelKernel() : null;
  if (!kernel || !room || room.epoch !== kernel.epoch()) return null;
  const shifts = new Float64Array(27);
  for (let dy = -1, s = 0; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++, s++) {
    const qx = ((dx + cx) * 512) / n, qy = ((dy + cy) * 512) / n;
    if (dx === 0 && dy === 0 && cx === 0 && cy === 0) { shifts[3 * s + 2] = 1; continue; }
    if (!Number.isInteger(qx) || !Number.isInteger(qy) || plan.reach * (Math.abs(qx) + Math.abs(qy)) >= TURNS) return null;
    shifts[3 * s] = qx; shifts[3 * s + 1] = qy;
  }
  let runs = nearPlans.get(plan);
  if (!runs) nearPlans.set(plan, (runs = { fu: Int32Array.from(plan.fu), fv: Int32Array.from(plan.fv), ranges: Int32Array.from(plan.ranges.flat()) }));
  const turns = (turnsKept ??= new Float64Array(4 * TURNS).fill(Number.NaN));
  const at = { fu: lodge(kernel, runs.fu), fv: lodge(kernel, runs.fv), ranges: lodge(kernel, runs.ranges), turns: lodge(kernel, turns) };
  if (!at.fu || !at.fv || !at.ranges || !at.turns) return null;
  const cells = 128 * 128, sums = room.near, energies = sums + 8 * (cells + 1), out = energies + 8 * (cells + 1), list = out + 8 * 32;
  new Float64Array(kernel.memory.buffer, out + 16, 27).set(shifts);
  for (;;) {
    const lost = kernel.nearzero(room.re, room.im, at.fu, at.fv, plan.index.length, at.ranges, plan.ranges.length, out + 16, at.turns, TURNS, list, sums, energies, out);
    if (lost === 0) break;
    // The turns not yet known, worked out as the script works them out, here and in the kernel's copy.
    const missing = new Int32Array(kernel.memory.buffer, list, -lost), copy = new Float64Array(kernel.memory.buffer, at.turns, 4 * TURNS);
    for (const q of missing) {
      const i = 2 * (q + TURNS);
      if (turns[i] !== turns[i]) {
        const angle = (2 * Math.PI * q) / 512;
        turns[i] = Math.cos(angle); turns[i + 1] = Math.sin(angle);
      }
      copy[i] = turns[i]!; copy[i + 1] = turns[i + 1]!;
    }
  }
  const answer = new Float64Array(kernel.memory.buffer, out, 2), s = answer[1]!;
  return { score: answer[0]!, shift: [(s % 3) - 1 + cx, Math.floor(s / 3) - 1 + cy] };
}

/** Score over every cyclic shift: the copy lost its frame (crop, screen capture). */
function scoreAllShifts(plan: BandPlan, scratch: FoldScratch, n: number, bands: number, halfTurn: boolean): FoldPeak {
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
  // With the kernel the surface is laid out in its memory (where crossSpectrum had its grid) and transformed there.
  const held = roomOf(scratch);
  const turns = held ? lodge(held.kernel, turnsFor(n, true)) : 0, rev = held ? lodge(held.kernel, fftPlan(n).rev) : 0;
  const compiled = held && turns && rev ? held : null;
  const surface = compiled ? new Float64Array(compiled.kernel.memory.buffer, compiled.room.grid, 2 * n * n) : scratch.surface;
  for (const [from, end] of ranges) {
    surface.fill(0, 0, 2 * n * n);
    let energy = 0;
    for (let k = from; k < end; k++) {
      surface[2 * plan.index[k]!] = re[k]!;
      surface[2 * plan.index[k]! + 1] = im[k]!;
      energy += re[k]! * re[k]! + im[k]! * im[k]!;
    }
    if (compiled) compiled.kernel.fft2(compiled.room.grid, n, 1, turns, rev);
    else fft2d(surface.subarray(0, 2 * n * n), n, true);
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
  pixelKernel()?.reset(); // a detection begins: what the last one put in the kernel's memory is given up
  const full = luminance(image);
  const w = whiten(image, 640, full);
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
  const coarse = factorFor(image, 448) === w.factor ? w : whiten(image, 448, full);
  // The peaks are looked for in a reduced picture; the grid they give is then checked on one
  // sharp enough to still hold the fine part of the mark.
  const sharp = w.factor === 1 ? w : factorFor(image, 1100) === coarse.factor ? coarse : whiten(image, 1100, full);
  const found = searchByPeaks(coarse, key, scratch, sharp.factor < coarse.factor ? sharp : coarse);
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
  /** Where the tile lies in the fold along the grid (bins of an n-grid, counted from the pixel at the corner), when the tile stands upright in it. */
  shift?: [number, number];
  n?: number;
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

/** The ring (whole radius, the outermost taken together) of each bin of the 1024 × 1024 spectrum, and the bins of each ring: the same for every picture, made once. */
let rings: { radius: Uint16Array; counts: Uint32Array } | undefined;
function ringsOf(): { radius: Uint16Array; counts: Uint32Array } {
  if (rings) return rings;
  const n = 1024, half = n / 2;
  const radius = new Uint16Array(n * n), counts = new Uint32Array(half + 2);
  for (let v = 0; v < n; v++) {
    const fv = v < half ? v : v - n;
    for (let u = 0; u < n; u++) {
      const fu = u < half ? u : u - n;
      const r = Math.min(half + 1, Math.round(Math.sqrt(fu * fu + fv * fv)));
      radius[v * n + u] = r;
      counts[r]!++;
    }
  }
  return (rings = { radius, counts });
}

/** Fourier power of the whitened picture, zero-padded so a peak spans a few bins, flattened over radius. */
function peakSpectrum(w: Whitened, scratch?: FoldScratch): Spectrum {
  const n = 1024;
  // With the kernel the grid lies in its memory and is transformed there; the rest reads it where it lies.
  const held = scratch ? roomOf(scratch) : null;
  const turns = held ? lodge(held.kernel, turnsFor(n, false)) : 0, rev = held ? lodge(held.kernel, fftPlan(n).rev) : 0;
  if (held && !held.room.peak) held.room.peak = held.kernel.alloc(16 * n * n);
  const compiled = held && turns && rev && held.room.peak ? held : null;
  let grid = compiled ? new Float64Array(compiled.kernel.memory.buffer, compiled.room.peak, 2 * n * n).fill(0) : new Float64Array(2 * n * n);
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
  if (compiled) {
    const { kernel } = compiled;
    kernel.fft2(compiled.room.peak, n, 0, turns, rev);
    // The kernel flattens it too; what it made is copied out and known to be in its memory, for the searches that read it there.
    const at = { power: kernel.alloc(4 * n * n), peaks: kernel.alloc(4 * n * n), stats: kernel.alloc(16) };
    if (at.power && at.peaks && at.stats && at.peaks + 4 * n * n <= KERNEL_ROOM && kernel.spectrum(compiled.room.peak, n, at.power, at.peaks, at.stats)) {
      const buffer = kernel.memory.buffer, epoch = kernel.epoch();
      const power = new Float32Array(n * n), peaks = new Float32Array(n * n);
      power.set(new Float32Array(buffer, at.power, n * n)); peaks.set(new Float32Array(buffer, at.peaks, n * n));
      lodgings.set(power, { epoch, at: at.power }); lodgings.set(peaks, { epoch, at: at.peaks });
      const stats = new Float64Array(buffer, at.stats, 2);
      return { n, power, peaks, peakMean: stats[0]!, peakSpread: stats[1]! };
    }
    grid = new Float64Array(kernel.memory.buffer, compiled.room.peak, 2 * n * n);
  } else fft2d(grid, n);
  const power = new Float32Array(n * n);
  const half = n / 2;
  const sums = new Float64Array(half + 2);
  const { radius, counts } = ringsOf();
  for (let i = 0; i < n * n; i++) {
    const p = grid[2 * i]! ** 2 + grid[2 * i + 1]! ** 2;
    power[i] = p;
    sums[radius[i]!]! += p;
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
  // Down the columns the same way, every column's running sum kept while the grid is walked along its rows.
  const local = new Float32Array(n * n);
  const running = new Float64Array(n);
  for (let k = -reach; k <= reach; k++) for (let u = 0, row = ((k + n) & (n - 1)) * n; u < n; u++) running[u]! += rowSums[row + u]!;
  for (let v = 0; v < n; v++) {
    const row = v * n, enters = ((v + reach + 1) & (n - 1)) * n, leaves = ((v - reach + n) & (n - 1)) * n;
    for (let u = 0; u < n; u++) {
      local[row + u] = running[u]!;
      running[u] = running[u]! + (rowSums[enters + u]! - rowSums[leaves + u]!);
    }
  }
  for (let i = 0; i < n * n; i++) {
    // The bin's own power is left out of its neighbourhood mean.
    const around = (local[i]! - power[i]!) / (span * span - 1);
    power[i] = power[i]! / (around + 0.05);
  }
  // The highest of nine is the highest of three along the row, of three rows.
  const peaks = new Float32Array(n * n);
  const across = rowSums;
  for (let v = 0; v < n; v++) {
    const mid = v * n;
    for (let u = 0; u < n; u++) {
      const a = power[mid + ((u - 1 + n) & (n - 1))]!, b = power[mid + u]!, c = power[mid + ((u + 1) & (n - 1))]!;
      across[mid + u] = a > b ? (a > c ? a : c) : b > c ? b : c;
    }
  }
  for (let v = 0; v < n; v++) {
    const up = ((v - 1 + n) % n) * n;
    const mid = v * n;
    const down = ((v + 1) % n) * n;
    for (let u = 0; u < n; u++) {
      const a = across[up + u]!, b = across[mid + u]!, c = across[down + u]!;
      peaks[mid + u] = a > b ? (a > c ? a : c) : b > c ? b : c;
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
const SQUARE_GRIDS_KEPT = 4;

/** The shorter side, at most, of the picture the synchronisation peaks of a placed mark are looked for in. */
const PEAKS_SHORT = 400;

/** Degrees between the turns of the constellation searchSquareGrids reads. */
const SQUARE_STEP = 1;

/** How many of the strongest points of the spectrum searchAnyGrids pairs up. */
const STRONG_POINTS = 24;

/** How many grids of searchAnyGrids are checked by folding. */
const ANY_GRIDS_CHECKED = 2;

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
  const scale = length2(candidate.fu[0], candidate.fu[1]) * 0.05;
  const near = list.findIndex((c) => length2(c.fu[0] - candidate.fu[0], c.fu[1] - candidate.fu[1]) < scale && length2(c.fv[0] - candidate.fv[0], c.fv[1] - candidate.fv[1]) < scale);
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
 * little of the coarse half; neither should drag the other down. A half counts when three
 * quarters of its points (`coarseEnough`, `fineEnough`) fell inside. Returned as an equivalent
 * sum of eight peaks, so that the numbers stay comparable.
 */
function standOut(spectrum: Spectrum, coarseSum: number, coarseInside: number, coarseEnough: number, fineSum: number, fineInside: number, fineEnough: number): number {
  const { peakMean } = spectrum;
  let best = -Infinity;
  if (coarseInside >= coarseEnough) best = (coarseSum - coarseInside * peakMean) / Math.sqrt(coarseInside);
  if (fineInside >= fineEnough) {
    best = Math.max(best, (fineSum - fineInside * peakMean) / Math.sqrt(fineInside));
    if (coarseInside >= coarseEnough) best = Math.max(best, (coarseSum + fineSum - (coarseInside + fineInside) * peakMean) / Math.sqrt(coarseInside + fineInside));
  }
  if (best === -Infinity) return 0;
  return Math.max(0.001, SYNC_PEAKS_BASE * peakMean + best * Math.sqrt(SYNC_PEAKS_BASE));
}

/** Points of a half of `count` that must fall inside the spectrum for the half to count: three quarters. */
const enough = (count: number) => count - (count >> 2);

/** How far the constellation stands out for the tile axes (fu, fv); see {@link standOut}. */
function constellationScore(spectrum: Spectrum, key: PixelKey, fu: Vec, fv: Vec): number {
  const { n, peaks } = spectrum;
  const { sync, coarseSync } = key;
  const half = n / 2;
  const fux = fu[0], fuy = fu[1], fvx = fv[0], fvy = fv[1];
  let coarseSum = 0, fineSum = 0, coarseInside = 0, fineInside = 0;
  for (let i = 0; i < sync.length; i++) {
    const point = sync[i]!, u = point[0], v = point[1];
    const kx = Math.round(n * (u * fux + v * fvx));
    const ky = Math.round(n * (u * fuy + v * fvy));
    if (kx >= half - 1 || kx <= 1 - half || ky >= half - 1 || ky <= 1 - half || kx * kx + ky * ky < MIN_PEAK_RADIUS_SQ) continue;
    const value = peaks[((ky + n) % n) * n + ((kx + n) % n)]!;
    const capped = value > PEAK_CAP ? PEAK_CAP : value;
    if (i < coarseSync) { coarseSum += capped; coarseInside++; } else { fineSum += capped; fineInside++; }
  }
  return standOut(spectrum, coarseSum, coarseInside, enough(coarseSync), fineSum, fineInside, enough(sync.length - coarseSync));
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
  let cos = new Float64Array(count), sin = new Float64Array(count);
  const best: GridCandidate[] = [];
  const split = key.coarseSync;
  const coarseEnough = enough(split);
  const fineEnough = enough(count - split);
  const step = (SQUARE_STEP * Math.PI) / 180;
  const inverses: number[] = [];
  for (let period = minPeriod; period <= maxPeriod; period *= 1.01) inverses.push(1 / period);
  const periods = inverses.length, even = periods + (periods & 1);
  // One turn of the constellation at a time, every period of it: each point's heights along its
  // ray go to the sums of the periods. Four runs of periods: the sums of the coarse half and of
  // the fine one, then how many points of each fell inside. The kernel does a turn in one call,
  // with the spectrum in its memory, two periods at a time (hence an even count of them).
  let inverse = new Float64Array(even), sums = new Float64Array(4 * even);
  inverse.set(inverses);
  const kernel = pixelKernel();
  let at: { peaks: number; cos: number; sin: number; inverse: number; sums: number } | null = null;
  if (kernel) {
    at = { peaks: lodge(kernel, peaks), cos: lodge(kernel, cos), sin: lodge(kernel, sin), inverse: lodge(kernel, inverse), sums: lodge(kernel, sums) };
    if (!at.peaks || !at.cos || !at.sin || !at.inverse || !at.sums) at = null;
    else {
      // The turn is written, and the sums are read, where they lie in the kernel's memory.
      const buffer = kernel.memory.buffer;
      cos = new Float64Array(buffer, at.cos, count); sin = new Float64Array(buffer, at.sin, count);
      inverse = new Float64Array(buffer, at.inverse, even); sums = new Float64Array(buffer, at.sums, 4 * even);
    }
  }
  for (const mirror of [1, -1]) {
    for (let angle = 0; angle < Math.PI; angle += step) {
      for (let i = 0; i < count; i++) {
        cos[i] = Math.cos(mirror * angles[i]! + angle) * radii[i]! * n;
        sin[i] = Math.sin(mirror * angles[i]! + angle) * radii[i]! * n;
      }
      if (kernel && at) kernel.rings(at.peaks, n, at.cos, at.sin, count, split, at.inverse, even, MIN_PEAK_RADIUS_SQ, PEAK_CAP, at.sums);
      else {
        sums.fill(0);
        for (let i = 0; i < count; i++) {
          const c = cos[i]!, s = sin[i]!, sum = i < split ? 0 : even, inside = sum + 2 * even;
          for (let p = 0; p < periods; p++) {
            const kx = Math.round(c * inverse[p]!);
            const ky = Math.round(s * inverse[p]!);
            if (kx >= half - 1 || kx <= 1 - half || ky >= half - 1 || ky <= 1 - half || kx * kx + ky * ky < MIN_PEAK_RADIUS_SQ) continue;
            const value = peaks[((ky + n) & (n - 1)) * n + ((kx + n) & (n - 1))]!;
            sums[sum + p]! += value > PEAK_CAP ? PEAK_CAP : value;
            sums[inside + p]!++;
          }
        }
      }
      for (let p = 0; p < periods; p++) {
        const score = standOut(spectrum, sums[p]!, sums[2 * even + p]!, coarseEnough, sums[even + p]!, sums[3 * even + p]!, fineEnough);
        if (score <= 0) continue;
        if (best.length >= SQUARE_GRIDS_KEPT && score <= best[best.length - 1]!.score) continue;
        const c = Math.cos(angle) * inverses[p]!;
        const s = Math.sin(angle) * inverses[p]!;
        keepBest(best, { score, fu: [c, s], fv: [-s * mirror, c * mirror] }, SQUARE_GRIDS_KEPT);
      }
    }
  }
  return best;
}

/** The grids a kernel's search kept: length entries of score, fu, fv at `at` in its memory. */
function gridsAt(kernel: PixelKernel, at: number, length: number): GridCandidate[] {
  const list = new Float64Array(kernel.memory.buffer, at, 5 * length);
  return Array.from({ length }, (_, k) => ({ score: list[5 * k]!, fu: [list[5 * k + 1]!, list[5 * k + 2]!] as Vec, fv: [list[5 * k + 3]!, list[5 * k + 4]!] as Vec }));
}

/** The key's synchronisation points as the kernel reads them: u and v each in a run of their own. */
const syncRuns = new WeakMap<PixelKey, { u: Float64Array; v: Float64Array }>();
function syncOf(key: PixelKey): { u: Float64Array; v: Float64Array } {
  let runs = syncRuns.get(key);
  if (!runs) syncRuns.set(key, (runs = { u: Float64Array.from(key.sync, (p) => p[0]), v: Float64Array.from(key.sync, (p) => p[1]) }));
  return runs;
}

/**
 * Upright grids only (also turned by a quarter and mirrored): what a screen capture, a
 * reduced copy and a crop hold. One unknown, the period, instead of period and angle, so far
 * fewer chance fits and a fainter constellation still stands out.
 */
function searchUprightGrids(spectrum: Spectrum, key: PixelKey, minPeriod: number, maxPeriod: number): GridCandidate[] {
  const kernel = pixelKernel();
  if (kernel) {
    const runs = syncOf(key);
    const at = { peaks: lodge(kernel, spectrum.peaks), u: lodge(kernel, runs.u), v: lodge(kernel, runs.v), best: kernel.alloc(8 * 5 * 4) };
    if (at.peaks && at.u && at.v && at.best) return gridsAt(kernel, at.best, kernel.upgrids(at.peaks, spectrum.n, at.u, at.v, key.sync.length, key.coarseSync, minPeriod, maxPeriod, spectrum.peakMean, MIN_PEAK_RADIUS_SQ, PEAK_CAP, 4, at.best));
  }
  const best: GridCandidate[] = [];
  for (const [ux, uy] of [[1, 0], [0, 1]] as const) {
    for (const mirror of [1, -1]) {
      for (let period = minPeriod; period <= maxPeriod; period *= 1.003) {
        const f = 1 / period;
        const fu: Vec = [ux * f, uy * f];
        const fv: Vec = [-uy * f * mirror, ux * f * mirror];
        const score = constellationScore(spectrum, key, fu, fv);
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
  // The kernel does it all: the strongest points, every pair of them and the best grids kept.
  const kernel = pixelKernel();
  if (kernel) {
    const runs = syncOf(key);
    const at = { power: lodge(kernel, power), peaks: lodge(kernel, spectrum.peaks), u: lodge(kernel, runs.u), v: lodge(kernel, runs.v), strong: kernel.alloc(8 * 3 * STRONG_POINTS), best: kernel.alloc(8 * 5 * 6) };
    if (at.power && at.peaks && at.u && at.v && at.strong && at.best) {
      const split = key.coarseSync;
      const count = kernel.maxima(at.power, n, MIN_PEAK_RADIUS_SQ, 6, STRONG_POINTS, at.strong);
      const length = kernel.anygrids(at.peaks, n, at.strong, count, at.u, at.v, key.sync.length, split, Math.max(1, Math.round(split / SYNC_PEAKS_BASE)), 1 / maxPeriod, 1 / minPeriod, spectrum.peakMean, MIN_PEAK_RADIUS_SQ, PEAK_CAP, 6, at.best);
      return gridsAt(kernel, at.best, length);
    }
  }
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
  const strong = found.slice(0, STRONG_POINTS);
  const best: GridCandidate[] = [];
  const minF = 1 / maxPeriod;
  const maxF = 1 / minPeriod;
  // The pairs tried are eight points of each half, spread over its directions; the grid they give is scored on all.
  const split = key.coarseSync;
  const stride = Math.max(1, Math.round(split / SYNC_PEAKS_BASE));
  const tried = (i: number) => (i < split ? i : i - split) % stride === 0;
  for (let a = 0; a < strong.length; a++) {
    for (let b = 0; b < strong.length; b++) {
      if (a === b) continue;
      for (const sign of [1, -1]) {
        const ax = strong[a]!.x, ay = strong[a]!.y;
        const bx = strong[b]!.x * sign, by = strong[b]!.y * sign;
        for (let i = 0; i < key.sync.length; i++) {
          if (!tried(i)) continue;
          const [u1, v1] = key.sync[i]!;
          // Both points from the same half: the coarse peaks, or the fine ones.
          const from = i < split ? 0 : split;
          const to = i < split ? split : key.sync.length;
          for (let j = from; j < to; j++) {
            if (i === j || !tried(j)) continue;
            const [u2, v2] = key.sync[j]!;
            const det = u1 * v2 - u2 * v1;
            if (det === 0) continue;
            // u1·fu + v1·fv = a, u2·fu + v2·fv = b
            const fu: Vec = [(ax * v2 - bx * v1) / det, (ay * v2 - by * v1) / det];
            const fv: Vec = [(u1 * bx - u2 * ax) / det, (u1 * by - u2 * ay) / det];
            const lu = length2(fu[0], fu[1]);
            const lv = length2(fv[0], fv[1]);
            if (lu < minF || lu > maxF || lv < minF || lv > maxF) continue;
            const ratio = lu / lv;
            if (ratio < 0.45 || ratio > 2.2) continue;
            // The axes of a stretched, turned picture stay near a right angle; a strong shear is not a copy we look for.
            const cosine = Math.abs(fu[0] * fv[0] + fu[1] * fv[1]) / (lu * lv);
            if (cosine > 0.5) continue;
            const score = constellationScore(spectrum, key, fu, fv);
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
function fitGrid(spectrum: Spectrum, key: PixelKey, start: GridCandidate): GridCandidate | null {
  const { sync } = key;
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
  return { score: constellationScore(spectrum, key, fu, fv), fu, fv };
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
    ...(halfTurn ? {} : { shift: upright.shift, n }),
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

function searchByPeaks(w: Whitened & { factor: number }, key: PixelKey, scratch: FoldScratch, sharp: Whitened & { factor: number } = w): PeakSearchResult | null {
  if (key.coarseSync < enough(SYNC_PEAKS_BASE) || key.sync.length - key.coarseSync < enough(SYNC_PEAKS_BASE)) return null;
  const spectrum = peakSpectrum(w, scratch);
  /** What the spectrum in use was taken from; candidate grids are in its pixels. */
  const from = w;
  const maxPeriod = Math.max(w.width, w.height) * 1.5;
  const minPeriod = 24;
  let best: PeakSearchResult | null = null;
  const consider = (candidates: GridCandidate[]) => {
    for (const candidate of candidates) {
      const fitted = fitGrid(spectrum, key, candidate);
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
        result.sync = constellationScore(spectrum, key, grid.fu, grid.fv);
        if (!best || result.score > best.score) best = result;
      }
      if (best && best.score >= SEARCH_CUT + 4) return true;
    }
    return false;
  };
  // (An upright copy is not looked for once more in a sharper picture than the reduced one: a second
  // transform of the spectrum's size, and what an upright copy is read by first is its frame.)
  if (consider(searchUprightGrids(spectrum, key, minPeriod, maxPeriod))) return best;
  if (consider(searchSquareGrids(spectrum, key, minPeriod, maxPeriod))) return best;
  consider(searchAnyGrids(spectrum, key, minPeriod, maxPeriod).slice(0, ANY_GRIDS_CHECKED));
  return best;
}

/** The score of the first aligned test alone (the copy's own frame at its own proportions): what FRAME_CUT is measured on. */
function ownFrameScore(image: RgbaImage, key: PixelKey): number {
  pixelKernel()?.reset();
  const w = whiten(image, 640);
  const scratch = foldScratch(Math.max(w.width, image.width));
  const aspect = w.width / w.height;
  const px = w.width / (TILES_PER_SHORT_SIDE * Math.max(1, aspect));
  const py = w.height / (TILES_PER_SHORT_SIDE * Math.max(1, 1 / aspect));
  if (Math.min(px, py) < 8) return 0;
  const n = gridFor(Math.min(px, py));
  const plan = bandPlan(key, n);
  crossSpectrum(w, plan, [1 / px, 0], [0, 1 / py], n, scratch);
  return scoreNearZero(plan, scratch, n).score;
}

// ─── The mark at an offset its picture decides ────────────────────────────────

export interface PlacedPixelMarkResult extends PixelMarkResult {
  /** Found at the offset the key expects for this copy's own content. */
  bound: boolean;
  /** Where the tile grid was found against the copy's corner (tile cells), when a test that knows the frame found it. */
  offset?: [number, number];
  /** How many offsets the copy's content allowed (1, or more when some of its bits were too close to call). */
  listed?: number;
  /** The way round the copy was read when it bound (see orientImage). */
  orientation?: number;
}

/**
 * What the binding answers for a copy read some way round (0: as it is): the offsets, in tile
 * cells, the key expects for that content. None for a copy with no content to speak of.
 */
export type OffsetsFor = (orientation: number) => Array<[number, number]>;

/** A test that looks at 9·list shifts instead of 9: the cut that keeps the chance of passing it by luck (normal tail). */
const listCut = (cut: number, list: number) => Math.sqrt(cut * cut + 2 * Math.log(Math.max(1, list)));

/**
 * The frame's own fold read at every shift (16,384 on the full grid) instead of nine: for a
 * whole-picture copy whose mark does not lie where its content says (a transplanted mark, or a
 * picture changed too far). The normal tail that puts nine shifts at 5.8 puts every shift at 7.0;
 * measured on unmarked pictures in bench/offsets.ts (1,200 scores: highest 5.38).
 */
export const OWN_ALL_CUT = 7.0;
/** A peak this high somewhere else, and clearly above what stands at the expected offset, is the mark: what stands at the expected offset is then one of its side lobes. */
const ELSEWHERE_FROM = 6.5;
const ELSEWHERE_ABOVE = 1;
/**
 * How far (tile cells) a mark may be read from where its picture's content puts it and still be
 * that picture's. Measured (bench/offsets.ts): on the full grid no reading further than half a
 * cell from the truth, on the 64-grid none further than 1.25.
 */
const offsetSlack = (n: number) => Math.max(1, (1.25 * TILE) / n);

/**
 * The copy read one of the eight ways round: o = swap + 2·flipX + 4·flipY (axes swapped, columns
 * reversed, rows reversed), the same numbering as the content grid's.
 */
export function orientImage(image: RgbaImage, o: number): RgbaImage {
  if (o === 0) return image;
  const swap = o & 1, flipX = o & 2, flipY = o & 4;
  const width = swap ? image.height : image.width;
  const height = swap ? image.width : image.height;
  const out = new Uint8ClampedArray(4 * width * height);
  const from = new Uint32Array(image.data.buffer, image.data.byteOffset, image.width * image.height);
  const to = new Uint32Array(out.buffer);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const a = swap ? y : x;
      const b = swap ? x : y;
      to[y * width + x] = from[(flipY ? image.height - 1 - b : b) * image.width + (flipX ? image.width - 1 - a : a)]!;
    }
  }
  return { data: out, width, height };
}

type Reading = FoldPeak & { period: [number, number]; n: number };

interface FrameReading {
  /** The copy's own proportions, near the expected offsets. */
  own: Reading;
  /** The best of all proportions, near the expected offsets, and the proportions it was read at. */
  aligned: Reading & { aspect: number };
  /** The copy's own proportions, every shift. */
  all: Reading | null;
}

/** One fold at the period the copy's size gives for these proportions: read near each expected offset, and at every shift when asked. */
function readAspect(w: Whitened & { factor: number }, key: PixelKey, scratch: FoldScratch, aspect: number, offsets: Array<[number, number]>, everyShift: boolean): { near: Reading; all: Reading | null } | null {
  const px = w.width / (TILES_PER_SHORT_SIDE * Math.max(1, aspect));
  const py = w.height / (TILES_PER_SHORT_SIDE * Math.max(1, 1 / aspect));
  if (Math.min(px, py) < 8) return null;
  const n = gridFor(Math.min(px, py));
  const plan = bandPlan(key, n);
  crossSpectrum(w, plan, [1 / px, 0], [0, 1 / py], n, scratch);
  const period: [number, number] = [px * w.factor, py * w.factor];
  let near: Reading = { score: -Infinity, shift: [0, 0], period, n };
  for (const [ox, oy] of offsets) {
    // A tile written ox cells on shows in the fold ox cells back.
    const peak = scoreNearZero(plan, scratch, n, (-ox * n) / TILE, (-oy * n) / TILE);
    if (peak.score > near.score) near = { ...peak, period, n };
  }
  return { near, all: everyShift ? { ...scoreAllShifts(plan, scratch, n, plan.ranges.length, false), period, n } : null };
}

/** whiten() of a picture, kept by its luminance for as long as that is kept: a quick reading and the full one after it whiten once. */
const whitenings = new WeakMap<Float32Array, Map<number, Whitened & { factor: number }>>();
function whitenedOf(image: RgbaImage, maxShort: number, full: Float32Array): Whitened & { factor: number } {
  let kept = whitenings.get(full);
  if (!kept) whitenings.set(full, (kept = new Map()));
  let w = kept.get(maxShort);
  if (!w) kept.set(maxShort, (w = whiten(image, maxShort, full)));
  return w;
}

/** The frame tests: the copy's own proportions first, then the usual ones (a stretched copy). */
function readFrame(w: Whitened & { factor: number }, key: PixelKey, scratch: FoldScratch, offsets: Array<[number, number]>, ownOnly = false, others = w): FrameReading {
  const blank: Reading = { score: -Infinity, shift: [0, 0], period: [0, 0], n: 0 };
  const reading: FrameReading = { own: blank, aligned: { ...blank, aspect: 0 }, all: null };
  const tried = new Set<string>();
  let first = true;
  for (const aspect of [w.width / w.height, ...KNOWN_ASPECTS]) {
    const isOwn = first;
    first = false;
    const px = w.width / (TILES_PER_SHORT_SIDE * Math.max(1, aspect));
    const py = w.height / (TILES_PER_SHORT_SIDE * Math.max(1, 1 / aspect));
    const id = `${px.toFixed(2)}:${py.toFixed(2)}`;
    if (tried.has(id)) continue;
    tried.add(id);
    const read = readAspect(isOwn ? w : others, key, scratch, aspect, offsets, isOwn);
    if (!read) continue;
    if (isOwn) {
      reading.own = read.near;
      reading.all = read.all;
    }
    if (read.near.score > reading.aligned.score) reading.aligned = { ...read.near, aspect };
    if (ownOnly) break;
  }
  return reading;
}

/** A shift of the fold (bins of an n-grid) as the offset of the tile grid in cells, 0 to 128. */
const offsetOfShift = (shift: [number, number], n: number): [number, number] => [(((-shift[0] * TILE) / n) % TILE + TILE) % TILE, (((-shift[1] * TILE) / n) % TILE + TILE) % TILE];

/** Is this offset (cells) one the content allows, to within what a reading on an n-grid can be off by? */
function expectedOffset(at: [number, number], offsets: Array<[number, number]>, n: number, extra = 0): boolean {
  const slack = offsetSlack(n) + extra;
  const apart = (a: number, b: number) => { const d = Math.abs(a - b) % TILE; return Math.min(d, TILE - d); };
  return offsets.some((o) => apart(o[0], at[0]) <= slack && apart(o[1], at[1]) <= slack);
}

/** The mark stands somewhere else in this fold: a clear peak, away from every expected offset, above what the expected offsets hold. */
function markElsewhere(all: Reading | null, near: number, offsets: Array<[number, number]>): boolean {
  if (!all || all.score < ELSEWHERE_FROM || all.score <= near + ELSEWHERE_ABOVE) return false;
  return !expectedOffset(offsetOfShift(all.shift, all.n), offsets, all.n);
}

interface FrameVerdict {
  /** The mark is in this frame. */
  found: boolean;
  /** And where the content says. */
  bound: boolean;
  score: number;
  cut: number;
  period: [number, number];
  offset?: [number, number];
  /** What the tests reached, for a copy in which nothing was found: [score, cut]. */
  tests: Array<[number, number]>;
}

/**
 * A copy that kept the whole picture, standing upright: is the mark there, and is it where the
 * copy's content says? `looks`: how many times over the expected offsets are being asked (ways round).
 */
function judgeFrame(w: Whitened & { factor: number }, key: PixelKey, scratch: FoldScratch, offsets: Array<[number, number]>, ways = 1, ownOnly = false, others = w): FrameVerdict {
  const frame = readFrame(w, key, scratch, offsets, ownOnly, others);
  const frameCut = listCut(FRAME_CUT, offsets.length * ways);
  const alignedCut = listCut(ALIGNED_CUT, offsets.length * ways);
  const tests: Array<[number, number]> = [[offsets.length ? frame.own.score : 0, frameCut], [offsets.length ? frame.aligned.score : 0, alignedCut], [frame.all?.score ?? 0, OWN_ALL_CUT]];
  // The content says where the tile grid starts: nine shifts to an offset, as the frame test always looked.
  if (offsets.length && frame.own.score >= frameCut && !markElsewhere(frame.all, frame.own.score, offsets)) {
    return { found: true, bound: true, score: frame.own.score, cut: frameCut, period: frame.own.period, offset: offsetOfShift(frame.own.shift, frame.own.n), tests };
  }
  if (offsets.length && frame.aligned.score >= alignedCut) {
    // A stretched copy: the same question at the proportions it was found at.
    const again = readAspect(w, key, scratch, frame.aligned.aspect, offsets, true);
    if (again && !markElsewhere(again.all, frame.aligned.score, offsets)) {
      return { found: true, bound: true, score: frame.aligned.score, cut: alignedCut, period: frame.aligned.period, offset: offsetOfShift(frame.aligned.shift, frame.aligned.n), tests };
    }
    if (again?.all && again.all.score >= OWN_ALL_CUT) return { found: true, bound: false, score: again.all.score, cut: OWN_ALL_CUT, period: again.all.period, offset: offsetOfShift(again.all.shift, again.all.n), tests };
  }
  // The frame, read at every shift: found wherever it lies, bound when that is where the content says.
  const all = frame.all;
  if (all && all.score >= OWN_ALL_CUT) {
    const offset = offsetOfShift(all.shift, all.n);
    return { found: true, bound: expectedOffset(offset, offsets, all.n), score: all.score, cut: OWN_ALL_CUT, period: all.period, offset, tests };
  }
  return { found: false, bound: false, score: 0, cut: frameCut, period: [0, 0], tests };
}

/**
 * Looks for the mark of `key` in `image`, written at an offset its picture decided, and says
 * whether it lies where this copy's content says it should (`bound`).
 */
export function detectPlacedPixelMark(image: RgbaImage, key: PixelKey, offsetsFor: OffsetsFor, options: { everyOrientation?: boolean; /** The picture's luminance, when the caller has it. */ luma?: Float32Array; /** Only the copy's own frame, at its own proportions: what a copy read as it is binds by. Not bound, the reading is not finished. */ quick?: boolean } = {}): PlacedPixelMarkResult {
  const none: PlacedPixelMarkResult = { detected: false, bound: false, score: 0, mode: "none", cut: SEARCH_CUT, keyId: key.id };
  if (Math.min(image.width, image.height) < 48) return none;

  // 1. The copy kept the frame.
  pixelKernel()?.reset(); // a detection begins: what the last one put in the kernel's memory is given up
  const full = options.luma ?? luminance(image);
  const w = whitenedOf(image, 640, full);
  const scratch = foldScratch(Math.max(w.width, w.height, image.width, image.height));
  const offsets = offsetsFor(0);
  // The copy's own proportions are read on `w`; the usual others (a stretched copy) and the searches
  // after on a picture of a short side of 400 or under, a quarter of the work of a full 832.
  const coarse = factorFor(image, PEAKS_SHORT) === w.factor ? w : whitenedOf(image, PEAKS_SHORT, full);
  const upright = judgeFrame(w, key, scratch, offsets, 1, options.quick, coarse);
  if (options.quick && !upright.bound) return none;
  if (upright.found) {
    return { detected: true, bound: upright.bound, score: upright.score, mode: "aligned", period: upright.period, cut: upright.cut, keyId: key.id, offset: upright.offset, listed: offsets.length, ...(upright.bound ? { orientation: 0 } : {}) };
  }
  const tests = upright.tests;
  const nearest = (): PlacedPixelMarkResult => {
    let best = tests[0]!;
    for (const test of tests) if (test[0] / test[1] > best[0] / best[1]) best = test;
    return { ...none, score: Math.max(0, best[0]), cut: best[1] };
  };

  // 1b. A piece cut out of a picture of a usual size and not scaled (as before: every shift, so the offset costs nothing).
  let cut = { score: -Infinity, period: 0 };
  for (const short of USUAL_SHORT_SIDES) {
    const period = short / TILES_PER_SHORT_SIDE / w.factor;
    // A piece of a picture is no larger than the picture: its short side is the picture's or less.
    if (period < 96 || period > 2 * Math.max(w.width, w.height) || short < Math.min(image.width, image.height)) continue;
    const plan = bandPlan(key, 128);
    crossSpectrum(w, plan, [1 / period, 0], [0, 1 / period], 128, scratch);
    const peak = scoreAllShifts(plan, scratch, 128, plan.ranges.length, false);
    if (peak.score > cut.score) cut = { score: peak.score, period: period * w.factor };
  }
  if (cut.score >= SEARCH_CUT) {
    const plan = bandPlan(key, 128);
    const near = cut.period / w.factor;
    for (let k = -8; k <= 8; k++) {
      if (k === 0) continue;
      const period = near * (1 + 0.002 * k);
      crossSpectrum(w, plan, [1 / period, 0], [0, 1 / period], 128, scratch);
      const peak = scoreAllShifts(plan, scratch, 128, plan.ranges.length, false);
      if (peak.score > cut.score) cut = { score: peak.score, period: period * w.factor };
    }
    return { detected: true, bound: false, score: cut.score, mode: "search", period: [cut.period, cut.period], rotation: 0, mirrored: false, cut: SEARCH_CUT, keyId: key.id };
  }
  tests.push([cut.score, SEARCH_CUT]);

  // 2. Unknown geometry: the synchronisation peaks give the tile grid (as before). A picture
  // reduced by the same factor is the same picture: it is whitened once.
  // The grids the peaks give are checked on the sharper picture, where the fine part of the mark still is.
  const found = searchByPeaks(coarse, key, scratch, w.factor < coarse.factor ? w : coarse);
  tests.push([found?.score ?? 0, SEARCH_CUT]);
  const searched = found !== null && found.score >= SEARCH_CUT;
  // The ways round a whole picture can lie that this copy has not been read in yet.
  let ways: number[] = [];
  let bound = false;
  let listed: number | undefined;
  let orientation: number | undefined;
  if (searched) {
    const off = Math.abs(((found.rotation + 45) % 90) - 45);
    const quarter = Math.round(found.rotation / 90) % 4;
    const parity = (o: number) => ((o & 1) + ((o >> 1) & 1) + ((o >> 2) & 1)) % 2 === 1;
    // A mirror image is an odd number of: axes swapped, columns reversed, rows reversed. A quarter turn swaps the axes.
    if (off <= 3 && (quarter !== 0 || found.mirrored)) ways = [1, 2, 3, 4, 5, 6, 7].filter((o) => parity(o) === found.mirrored && ((o & 1) === 1) === (quarter % 2 === 1));
    else if (off <= 1 && found.shift && found.n && offsets.length) {
      // Upright and found by its peaks only (the frame test fell short, for instance on a
      // thumbnail whose sides were rounded apart). If the grid found is the frame's own, four
      // tiles to the shorter side of the picture, the corner pixel is the picture's corner and the
      // fold's shift is the offset.
      const tilesX = coarse.width / found.period[0];
      const tilesY = coarse.height / found.period[1];
      const fits = (tiles: number) => Math.abs(tiles / TILES_PER_SHORT_SIDE - 1) < 0.02;
      if (fits(Math.min(tilesX, tilesY))) {
        bound = expectedOffset(offsetOfShift(found.shift, found.n), offsets, found.n, 1);
        listed = offsets.length;
        if (bound) orientation = 0;
      }
    }
  } else if (options.everyOrientation) ways = [1, 2, 3, 4, 5, 6, 7];
  // 3. A whole picture mirrored or turned by quarter turns still has its frame: set upright, it is
  // read like any other, at the offset its content says.
  let turned: (FrameVerdict & { orientation: number; listed: number }) | null = null;
  for (const o of ways) {
    const expected = offsetsFor(o);
    if (!expected.length) continue;
    const verdict = judgeFrame(whiten(orientImage(image, o), 640), key, scratch, expected, ways.length);
    if (!searched) tests.push(...verdict.tests);
    if (verdict.found && (!turned || (verdict.bound && !turned.bound) || (verdict.bound === turned.bound && verdict.score > turned.score))) turned = { ...verdict, orientation: o, listed: expected.length };
  }
  if (searched) {
    if (turned?.bound) {
      bound = true;
      listed = turned.listed;
      orientation = turned.orientation;
    }
    return {
      detected: true,
      bound,
      score: found.score,
      mode: "search",
      period: [found.period[0] * coarse.factor, found.period[1] * coarse.factor],
      rotation: found.rotation,
      mirrored: found.mirrored,
      cut: SEARCH_CUT,
      keyId: key.id,
      ...(listed === undefined ? {} : { listed }),
      ...(orientation === undefined ? {} : { orientation }),
    };
  }
  if (turned) {
    const o = turned.orientation;
    return { detected: true, bound: turned.bound, score: turned.score, mode: "aligned", period: turned.period, cut: turned.cut, keyId: key.id, offset: turned.offset, listed: turned.listed, orientation: o, mirrored: ((o & 1) + ((o >> 1) & 1) + ((o >> 2) & 1)) % 2 === 1 };
  }
  return nearest();
}

/** For the robustness bench and tests only. */
export const __internals = { amplitudeMap, embedInScript, embedInKernel, ownFrameScore, searchByPeaks, whiten, peakSpectrum, searchSquareGrids, searchAnyGrids, fitGrid, verifyGrid, constellationScore, foldScratch };

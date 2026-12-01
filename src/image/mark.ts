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

export interface RgbaImage {
  data: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
}

/** Bump when the tile layout changes; old keys keep detecting old pictures. */
export const PIXEL_MARK_SCHEME = 1;

/** Canonical tile resolution (cells per side). */
const TILE = 128;
/** Tiles across the picture's shorter side at embed time. */
export const TILES_PER_SHORT_SIDE = 4;
/** Pattern band in cycles per tile. Below: picture content dominates and the eye sees it. Above: thumbnails erase it. */
const BAND_LO = 3;
const BAND_HI = 26;

/** Synchronisation peaks per tile, and the standard deviation of each next to the unit-variance noise (0.225² ≈ 5% of its energy per peak). */
const SYNC_PEAKS = 8;
const SYNC_AMPLITUDE = 0.225;
/**
 * Their radii in cycles per tile: low enough to survive a reduction to a third, high enough to stay
 * clear of picture structure. Measured on textured illustrations (bench/image.ts): at
 * 6–13.5 a quarter-area crop was found in 2 of 10, at 10–18 in 9 of 10; flat pictures do not care.
 */
const SYNC_RADIUS_MIN = 10;
const SYNC_RADIUS_MAX = 18;

export interface PixelKey {
  /** Unit-variance tile, TILE×TILE. */
  tile: Float32Array;
  /** Tile frequencies (cycles per tile) of the synchronisation peaks. */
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

  // White Gaussian noise, band-passed in the frequency domain.
  const grid = new Float64Array(2 * TILE * TILE);
  for (let i = 0; i < TILE * TILE; i++) {
    const u = Math.max(random(), 1e-12);
    grid[2 * i] = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * random());
  }
  fft2d(grid, TILE);
  for (let v = 0; v < TILE; v++) {
    const fv = v <= TILE / 2 ? v : v - TILE;
    for (let u = 0; u < TILE; u++) {
      const fu = u <= TILE / 2 ? u : u - TILE;
      const radius = Math.hypot(fu, fv);
      // Amplitude falls as 1/r: every octave carries the same energy, so the rings
      // that survive a small thumbnail hold a fair share of the mark. Measured on
      // 256 px JPEG thumbnails (robustness-bench): 8/8 found, against 7/8 with 1/sqrt(r).
      const w = bandWeight(radius, BAND_LO, BAND_HI) / Math.max(1, radius);
      grid[2 * (v * TILE + u)]! *= w;
      grid[2 * (v * TILE + u) + 1]! *= w;
    }
  }
  fft2d(grid, TILE, true);
  const tile = new Float32Array(TILE * TILE);
  let sumSq = 0;
  for (let i = 0; i < TILE * TILE; i++) sumSq += grid[2 * i]! ** 2;
  const norm = 1 / Math.sqrt(sumSq / (TILE * TILE));
  for (let i = 0; i < TILE * TILE; i++) tile[i] = grid[2 * i]! * norm;

  // Synchronisation peaks: directions spread over the half-turn (the other half is their mirror
  // image in a real picture's spectrum), every radius different, so one rotation and one scale
  // fit the constellation, and its mirror image fits only a mirrored picture.
  const sync: Array<[number, number]> = [];
  for (let i = 0; i < SYNC_PEAKS; i++) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const angle = ((i + 0.15 + 0.7 * random()) * Math.PI) / SYNC_PEAKS;
      const radius = SYNC_RADIUS_MIN + ((i * 5) % SYNC_PEAKS + random()) * ((SYNC_RADIUS_MAX - SYNC_RADIUS_MIN) / SYNC_PEAKS);
      const u = Math.round(radius * Math.cos(angle));
      const v = Math.round(radius * Math.sin(angle));
      if (sync.some(([pu, pv]) => (pu === u && pv === v) || (pu === -u && pv === -v) || Math.abs(Math.hypot(pu, pv) - Math.hypot(u, v)) < 0.35)) continue;
      sync.push([u, v]);
      break;
    }
  }
  for (const [u, v] of sync) {
    const phase = 2 * Math.PI * random();
    for (let y = 0; y < TILE; y++) {
      for (let x = 0; x < TILE; x++) tile[y * TILE + x]! += SYNC_AMPLITUDE * Math.SQRT2 * Math.cos((2 * Math.PI * (u * x + v * y)) / TILE + phase);
    }
  }
  sumSq = 0;
  for (let i = 0; i < TILE * TILE; i++) sumSq += tile[i]! ** 2;
  const renorm = 1 / Math.sqrt(sumSq / (TILE * TILE));
  for (let i = 0; i < TILE * TILE; i++) tile[i]! *= renorm;
  return { tile, sync, spectra: new Map(), id };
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
}

/** Amplitude (grey levels, standard deviation) on flat and on fully textured ground. */
const AMP_FLAT = 1.0;
const AMP_TEXTURE = 3.2;
/** Local activity (mean absolute high-pass, grey levels) at which the texture amplitude is reached. */
const ACTIVITY_FULL = 9;

/**
 * Adds the mark to `image` in place. Fully transparent pixels are left alone.
 * Returns the PSNR of the change over the touched pixels.
 */
export function embedPixelMark(image: RgbaImage, key: PixelKey, options: EmbedOptions = {}): { psnr: number } {
  const { data, width, height } = image;
  const short = Math.min(width, height);
  const strength = options.strength ?? 1;
  const y = luminance(image);
  const scale = Math.max(1, Math.round(short / 512));
  const smooth = boxBlur(y, width, height, 2 * scale);
  const detail = new Float32Array(y.length);
  for (let i = 0; i < y.length; i++) detail[i] = Math.abs(y[i]! - smooth[i]!);
  const activity = boxBlur(detail, width, height, 3 * scale);

  // Tile phase per column / row: the period is short / TILES_PER_SHORT_SIDE pixels.
  const cellsPerPixel = (TILES_PER_SHORT_SIDE * TILE) / short;
  const x0 = new Int32Array(width);
  const xw = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    const pos = (x * cellsPerPixel) % TILE;
    x0[x] = Math.floor(pos);
    xw[x] = pos - x0[x]!;
  }
  let squared = 0;
  let touched = 0;
  for (let py = 0; py < height; py++) {
    const pos = (py * cellsPerPixel) % TILE;
    const y0 = Math.floor(pos);
    const wy = pos - y0;
    const rowA = y0 * TILE;
    const rowB = ((y0 + 1) % TILE) * TILE;
    for (let px = 0; px < width; px++) {
      const i = py * width + px;
      const p = 4 * i;
      if (data[p + 3] === 0) continue;
      const cx = x0[px]!;
      const cx1 = (cx + 1) % TILE;
      const wx = xw[px]!;
      const top = key.tile[rowA + cx]! * (1 - wx) + key.tile[rowA + cx1]! * wx;
      const bottom = key.tile[rowB + cx]! * (1 - wx) + key.tile[rowB + cx1]! * wx;
      const pattern = top * (1 - wy) + bottom * wy;
      const amp = AMP_FLAT + (AMP_TEXTURE - AMP_FLAT) * Math.min(1, activity[i]! / ACTIVITY_FULL);
      const delta = Math.round(strength * amp * pattern);
      if (delta === 0) { touched++; continue; }
      for (let c = 0; c < 3; c++) {
        const before = data[p + c]!;
        const after = Math.min(255, Math.max(0, before + delta));
        data[p + c] = after;
        if (c === 1) squared += (after - before) ** 2;
      }
      touched++;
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
      const top = key.tile[rowA + cx]! * (1 - wx) + key.tile[rowA + cx1]! * wx;
      const bottom = key.tile[rowB + cx]! * (1 - wx) + key.tile[rowB + cx1]! * wx;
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
  keyId: string;
}

/**
 * Decision cuts in standard deviations of the correlation surface. The aligned
 * test looks at 9 shifts of a handful of hypotheses; the search looks at every
 * shift of the grids the synchronisation peaks propose, so its cut is higher.
 *
 * Measured with bench/image.ts --null-only on 802
 * unmarked pictures (as they are and inside a page, three keys, 3,204 scores):
 * no detection, highest score 6.61. An exponential fit to the top tenth of
 * those scores puts the chance of an unmarked picture passing the search cut
 * at about 3 in a million per key (an extrapolation, not a count).
 */
export const ALIGNED_CUT = 6.5;
export const SEARCH_CUT = 7.5;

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
const NESTED_BANDS = [7, 11, 17, BAND_HI + 2];

interface BandPlan {
  /** In-band bins of an n×n spectrum, ordered by radius. */
  index: Int32Array;
  fu: Int16Array;
  fv: Int16Array;
  /** For each nested band: how many leading bins belong to it. */
  ends: number[];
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
  const plan: BandPlan = {
    index: Int32Array.from(bins, (b) => b.i),
    fu: Int16Array.from(bins, (b) => b.fu),
    fv: Int16Array.from(bins, (b) => b.fv),
    ends: edges.map((edge) => bins.filter((b) => b.r <= edge).length).filter((end, at, all) => end > 0 && end !== all[at - 1]),
    keyRe: Float64Array.from(bins, (b) => spectrum[2 * b.i]!),
    keyIm: Float64Array.from(bins, (b) => spectrum[2 * b.i + 1]!),
  };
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
      let sum = 0;
      let energy = 0;
      let from = 0;
      for (const end of plan.ends) {
        for (let k = from; k < end; k++) {
          if (dx === 0 && dy === 0) sum += re[k]!;
          else {
            const angle = (2 * Math.PI * (plan.fu[k]! * dx + plan.fv[k]! * dy)) / n;
            sum += re[k]! * Math.cos(angle) - im[k]! * Math.sin(angle);
          }
          energy += re[k]! * re[k]! + im[k]! * im[k]!;
        }
        from = end;
        const score = sum / Math.sqrt(energy + 1e-30);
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
  const ends = plan.ends.slice(0, bands);
  for (const end of ends) {
    surface.fill(0, 0, 2 * n * n);
    let energy = 0;
    for (let k = 0; k < end; k++) {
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
    if (score > bestScore) { bestScore = score; bestShift = [at % n, Math.floor(at / n)]; }
  }
  return { score: bestScore, shift: bestShift };
}

export interface DetectOptions {
  /** Skip the scale search (the aligned test only). */
  alignedOnly?: boolean;
  /** Skip the last, slowest pass (the period scan for weak crops). */
  fast?: boolean;
}

const gridFor = (period: number) => (period >= 96 ? 128 : period >= 40 ? 64 : 32);

/** Looks for the mark of `key` in `image`. */
export function detectPixelMark(image: RgbaImage, key: PixelKey, options: DetectOptions = {}): PixelMarkResult {
  const none: PixelMarkResult = { detected: false, score: 0, mode: "none", keyId: key.id };
  if (Math.min(image.width, image.height) < 48) return none;

  // 1. The copy kept the frame: the period follows from its size.
  const w = whiten(image, 640);
  const scratch = foldScratch(Math.max(w.width, image.width));
  let aligned: FoldPeak & { period: [number, number] } = { score: -Infinity, shift: [0, 0], period: [0, 0] };
  const tried = new Set<string>();
  for (const aspect of [w.width / w.height, ...KNOWN_ASPECTS]) {
    const px = w.width / (TILES_PER_SHORT_SIDE * Math.max(1, aspect));
    const py = w.height / (TILES_PER_SHORT_SIDE * Math.max(1, 1 / aspect));
    const id = `${px.toFixed(2)}:${py.toFixed(2)}`;
    if (tried.has(id) || Math.min(px, py) < 8) continue;
    tried.add(id);
    const n = gridFor(Math.min(px, py));
    const plan = bandPlan(key, n);
    crossSpectrum(w, plan, [1 / px, 0], [0, 1 / py], n, scratch);
    const peak = scoreNearZero(plan, scratch, n);
    if (peak.score > aligned.score) aligned = { ...peak, period: [px * w.factor, py * w.factor] };
  }
  if (aligned.score >= ALIGNED_CUT) {
    return { detected: true, score: aligned.score, mode: "aligned", period: aligned.period, keyId: key.id };
  }
  if (options.alignedOnly) return { ...none, score: Math.max(0, aligned.score) };

  // 2. Unknown geometry (crop, screen capture, rotation, mirror, stretch): the
  // synchronisation peaks give the tile grid, the fold along it gives the verdict.
  const coarse = whiten(image, 448);
  const found = searchByPeaks(coarse, key, scratch);
  if (found && found.score >= SEARCH_CUT) {
    return {
      detected: true,
      score: found.score,
      mode: "search",
      period: [found.period[0] * coarse.factor, found.period[1] * coarse.factor],
      rotation: found.rotation,
      mirrored: found.mirrored,
      keyId: key.id,
    };
  }
  if (options.fast) return { ...none, score: Math.max(0, aligned.score, found?.score ?? 0) };

  // 3. Too weak for the peaks (a small or heavily recompressed crop that was not
  // turned): scan the period on the lowest rings, which gather the whole mark.
  const plan32 = bandPlan(key, 32);
  const candidates: Array<{ score: number; period: number }> = [];
  const maxPeriod = Math.max(coarse.width, coarse.height) * 1.5;
  for (let period = 16; period <= maxPeriod; period *= 1.012) {
    crossSpectrum(coarse, plan32, [1 / period, 0], [0, 1 / period], 32, scratch);
    candidates.push({ score: scoreAllShifts(plan32, scratch, 32, 2, false).score, period });
  }
  candidates.sort((p, q) => q.score - p.score);
  const seeds: number[] = [];
  for (const candidate of candidates) {
    if (seeds.length >= 4) break;
    if (seeds.some((seed) => Math.abs(seed / candidate.period - 1) < 0.03)) continue;
    seeds.push(candidate.period);
  }
  let scanned = { score: -Infinity, period: 0 };
  for (const seed of seeds) {
    for (let k = -8; k <= 8; k++) {
      const period = seed * (1 + k * 0.0015);
      const n = gridFor(period);
      const plan = bandPlan(key, n);
      crossSpectrum(coarse, plan, [1 / period, 0], [0, 1 / period], n, scratch);
      const peak = scoreAllShifts(plan, scratch, n, plan.ends.length, false);
      if (peak.score > scanned.score) scanned = { score: peak.score, period: period * coarse.factor };
    }
  }
  if (scanned.score >= SEARCH_CUT) {
    return { detected: true, score: scanned.score, mode: "search", period: [scanned.period, scanned.period], rotation: 0, mirrored: false, keyId: key.id };
  }
  return { ...none, score: Math.max(0, aligned.score, found?.score ?? 0, scanned.score) };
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
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) grid[2 * (y * n + x)] = w.values[(y + offY) * w.width + x + offX]!;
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
  return { n, power, peaks };
}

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

/** Sum of the capped peak heights where the constellation falls for the tile axes (fu, fv). */
function constellationScore(spectrum: Spectrum, sync: Array<[number, number]>, fu: Vec, fv: Vec): number {
  const { n, peaks } = spectrum;
  const half = n / 2;
  let score = 0;
  let inside = 0;
  for (const [u, v] of sync) {
    const kx = Math.round(n * (u * fu[0] + v * fv[0]));
    const ky = Math.round(n * (u * fu[1] + v * fv[1]));
    if (kx >= half - 1 || kx <= 1 - half || ky >= half - 1 || ky <= 1 - half || kx * kx + ky * ky < 64) continue;
    const value = peaks[((ky + n) % n) * n + ((kx + n) % n)]!;
    score += value > PEAK_CAP ? PEAK_CAP : value;
    inside++;
  }
  return inside >= SYNC_PEAKS - 2 ? score * (SYNC_PEAKS / inside) : 0;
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
        let score = 0;
        let inside = 0;
        for (let i = 0; i < count; i++) {
          const kx = Math.round(cos[i]! * inverse);
          const ky = Math.round(sin[i]! * inverse);
          if (kx >= half - 1 || kx <= 1 - half || ky >= half - 1 || ky <= 1 - half || kx * kx + ky * ky < 64) continue;
          const value = peaks[((ky + n) & (n - 1)) * n + ((kx + n) & (n - 1))]!;
          score += value > PEAK_CAP ? PEAK_CAP : value;
          inside++;
        }
        if (inside < count - 2) continue;
        score *= count / inside;
        if (best.length >= 8 && score <= best[best.length - 1]!.score) continue;
        const c = Math.cos(angle) * inverse;
        const s = Math.sin(angle) * inverse;
        keepBest(best, { score, fu: [c, s], fv: [-s * mirror, c * mirror] }, 8);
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
      if (kx * kx + ky * ky < 64) continue;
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
  const strong = found.slice(0, 64);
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
          for (let j = 0; j < key.sync.length; j++) {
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

function searchByPeaks(w: Whitened, key: PixelKey, scratch: FoldScratch): PeakSearchResult | null {
  if (key.sync.length < SYNC_PEAKS - 1) return null;
  const spectrum = peakSpectrum(w);
  const maxPeriod = Math.max(w.width, w.height) * 1.5;
  const minPeriod = 24;
  let best: PeakSearchResult | null = null;
  const consider = (candidates: GridCandidate[]) => {
    for (const candidate of candidates) {
      const fitted = fitGrid(spectrum, key.sync, candidate);
      for (const grid of fitted ? [fitted] : [candidate]) {
        const result = verifyGrid(w, key, scratch, grid);
        result.sync = constellationScore(spectrum, key.sync, grid.fu, grid.fv);
        if (!best || result.score > best.score) best = result;
      }
      if (best && best.score >= SEARCH_CUT + 4) return true;
    }
    return false;
  };
  if (consider(searchSquareGrids(spectrum, key, minPeriod, maxPeriod).slice(0, 5))) return best;
  consider(searchAnyGrids(spectrum, key, minPeriod, maxPeriod).slice(0, 4));
  return best;
}

/** For the robustness bench and tests only. */
export const __internals = { searchByPeaks, whiten, peakSpectrum, searchSquareGrids, searchAnyGrids, fitGrid, verifyGrid, constellationScore, foldScratch };

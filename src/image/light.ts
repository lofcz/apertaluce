/**
 * The lattice of light: the coarse light of a picture (the mean brightness of each of K x K cells of
 * its frame) is moved onto a keyed lattice by a smooth, multiplicative change of the light alone.
 *
 * Why this and not an added pattern: a copy keeps the mean brightness of a large cell to a fraction of
 * a grey level through any codec and any reduction, but the picture's own coarse light varies by tens of
 * levels from cell to cell, so a pattern added to it would have to be several levels strong to be read
 * against that. The embedder knows the picture: it measures each cell and moves it the short way to the
 * nearest point of that cell's own keyed lattice (step STEP, so at most STEP / 2). The detector measures the
 * cells of the copy and asks whether they sit on the lattice. The picture's own light is not noise
 * to this reading; only what the copy did to the cell means is.
 */
import type { RgbaImage } from "./mark.ts";
import { pixelKernel, type PixelKernel } from "./kernel.ts";
import { sip } from "./sip.ts";

export interface Frame { x0: number; y0: number; x1: number; y1: number }

export interface LightKey {
  K: number;
  step: number;
  /** Per cell, the keyed offset of its lattice as a share of the step. */
  dither: Float32Array;
  /** cos and sin of 2 pi dither, per orientation, in the copy's cell order. */
  cos: Float32Array[];
  sin: Float32Array[];
  /**
   * Bound to the picture: the frame lattice's offsets are not the key's alone but the key's for this
   * picture's own coarse light (see signature). 128 bits of the key: every offset is a keyed
   * function (./sip.ts) of the signature under them.
   */
  bound?: Uint32Array;
  /** The second lattice, for cuts: square cells of a fixed size in pixels, their offsets repeating every P cells. Absent: not written, not read. */
  tile?: TileKey;
  /** Cells of paper white are left as they are by the marking and left out by the reading. */
  spare?: boolean;
  /**
   * The share of the way to its lattice point each cell is moved (one unless set), for the frame's
   * cells and for the small ones. A cell left a little short still reads nearly as well as one
   * on its point, and the change to the picture falls with the square of the share.
   */
  ease?: number;
  cutsEase?: number;
  /**
   * Grey levels by which a flat pixel may be moved (unset: any pixel by as much as the lattices
   * ask). An eye finds a slow change of a level or two on flat colour and finds none of several
   * levels beside an edge or under texture, so the change follows what the picture hides, pixel
   * by pixel (see hidden): a cell goes as far towards its lattice point as its pixels allow.
   */
  quiet?: number;
  /**
   * A small cell (of the lattice for cuts) that could be moved by less than this is left out, and
   * the little that its flat pixels allow is the frame's alone. Unset: no small cell is left out.
   */
  cutsLeast?: number;
  /** The share of a step of brightness that a pixel beside it may be moved by, and the most of it in grey levels (unset: EDGE_SHARE, EDGE_MOST). */
  edge?: readonly [number, number];
}

/**
 * A cell whose mean is this or more is paper white. Under 255 by a level and a half: the picture
 * mark gives white one level of room for the grain before the light is written (./picture.ts).
 */
const PAPER = 253.5;
/** A pixel this light or lighter has no light left to gain. */
const FULL = 252;

export interface TileKey {
  /** Cell side in pixels of the picture as it was marked. */
  cell: number;
  /** The offsets repeat every P cells both ways (a power of two). */
  P: number;
  step: number;
  dither: Float32Array;
  /** Per orientation: the two-dimensional transform of exp(2 pi i dither), real and imaginary. */
  spectra: Array<{ re: Float64Array; im: Float64Array }>;
}

/** Blocks a side of the picture's coarse light that the signature is read from. */
const BLOCKS = 4;
/** Two blocks differ when their means are more than this apart; within DOUBT of that either reading is tried. */
const DIFFER = 4;
const DOUBT = 0.75;
const MAX_DOUBTS = 5;
/** How far from a threshold of the signature a difference of two blocks is kept by the marking. */
const KEEP = 2 * DOUBT;

export function luma(image: RgbaImage): Float32Array {
  const out = new Float32Array(image.width * image.height);
  const d = image.data;
  for (let i = 0, p = 0; i < out.length; i++, p += 4) out[i] = 0.299 * d[p]! + 0.587 * d[p + 1]! + 0.114 * d[p + 2]!;
  return out;
}

/** Summed-area table, (w + 1) x (h + 1). */
export function integral(y: Float32Array, w: number, h: number): Float64Array {
  const s = new Float64Array((w + 1) * (h + 1));
  for (let j = 0; j < h; j++) {
    let row = 0;
    for (let i = 0; i < w; i++) { row += y[j * w + i]!; s[(j + 1) * (w + 1) + i + 1] = s[j * (w + 1) + i + 1]! + row; }
  }
  return s;
}

/** The table at a fractional corner: exact for pixels taken as unit squares. */
function at(s: Float64Array, w: number, h: number, x: number, y: number): number {
  x = x < 0 ? 0 : x > w ? w : x;
  y = y < 0 ? 0 : y > h ? h : y;
  const x0 = Math.min(w - 1, Math.floor(x)), y0 = Math.min(h - 1, Math.floor(y)), fx = x - x0, fy = y - y0, W = w + 1;
  const a = s[y0 * W + x0]!, b = s[y0 * W + x0 + 1]!, c = s[(y0 + 1) * W + x0]!, d = s[(y0 + 1) * W + x0 + 1]!;
  return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
}

/** Mean brightness of each of K x K cells of a frame. A cell that is not wholly inside the copy is NaN. */
export function cellMeans(s: Float64Array, w: number, h: number, K: number, f: Frame, out = new Float64Array(K * K)): Float64Array {
  const cw = (f.x1 - f.x0) / K, ch = (f.y1 - f.y0) / K;
  for (let j = 0; j < K; j++) {
    const y0 = f.y0 + j * ch, y1 = y0 + ch;
    for (let i = 0; i < K; i++) {
      const x0 = f.x0 + i * cw, x1 = x0 + cw;
      out[j * K + i] = x0 < -1e-6 || y0 < -1e-6 || x1 > w + 1e-6 || y1 > h + 1e-6 ? Number.NaN
        : (at(s, w, h, x1, y1) - at(s, w, h, x0, y1) - at(s, w, h, x1, y0) + at(s, w, h, x0, y0)) / (cw * ch);
    }
  }
  return out;
}

/** Control points of the field of light: every GRID pixels, bilinear between. */
const GRID = 16;
const GRID_BITS = 4;

/**
 * Applies the field as a change of light (every channel by the same factor); writes the new luma.
 * here, below (w + 2 floats) and row (gw doubles) are room to work in.
 */
function apply(src: Uint8Array | Uint8ClampedArray, dst: Uint8Array | Uint8ClampedArray, w: number, h: number, c: Float64Array, gw: number, yOut: Float32Array, hide: Float32Array | undefined, here: Float32Array, below: Float32Array, row: Float64Array): void {
  // With hide, the field is a share of what each pixel hides, and each pixel takes a whole number
  // of levels: its share rounded up or down against a threshold that walks the plane (dither). A
  // change of a part of a level then moves the mean by that part, as scattered single levels,
  // where rounding would give nothing up to half a level and a plateau with an edge around it from
  // there on. The thresholds are the plane's R2 sequence, which leaves no pattern of its own and
  // spreads evenly at every scale, so a cell's mean is that of its field; unlike error diffusion
  // no pixel waits for the one before it.
  void here; void below;
  // The field along one row of pixels: its control points first, then between them.
  for (let y = 0; y < h; y++) {
    const v = (y + 0.5) / GRID, jy = Math.floor(v), fy = v - jy;
    const r0 = jy * gw, r1 = r0 + gw;
    for (let i = 0; i < gw; i++) row[i] = c[r0 + i]! * (1 - fy) + c[r1 + i]! * fy;
    const ty = Math.imul(y, R2_Y);
    for (let x = 0; x < w; x++) {
      const i = x >> GRID_BITS, fx = ((x & (GRID - 1)) + 0.5) / GRID;
      let shift = row[i]! * (1 - fx) + row[i + 1]! * fx;
      if (hide) shift = Math.floor(shift * hide[y * w + x]! + ((Math.imul(x, R2_X) + ty) >>> 0) / 4294967296);
      const p = 4 * (y * w + x);
      const r = src[p]!, g = src[p + 1]!, b = src[p + 2]!;
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      if (shift === 0) { dst[p] = r; dst[p + 1] = g; dst[p + 2] = b; yOut[y * w + x] = lum; continue; }
      let R: number, G: number, B: number;
      if (lum > 24) { const k = (lum + shift) / lum; R = r * k; G = g * k; B = b * k; }
      else { R = r + shift; G = g + shift; B = b + shift; }
      R = R < 0 ? 0 : R > 255 ? 255 : Math.floor(R + 0.5);
      G = G < 0 ? 0 : G > 255 ? 255 : Math.floor(G + 0.5);
      B = B < 0 ? 0 : B > 255 ? 255 : Math.floor(B + 0.5);
      dst[p] = R; dst[p + 1] = G; dst[p + 2] = B;
      yOut[y * w + x] = 0.299 * R + 0.587 * G + 0.114 * B;
    }
  }
}

/** The steps of the plane's R2 sequence in 32-bit fixed point (1/phi2 and 1/phi2 squared, phi2 the plastic number). */
const R2_X = 3242174889 | 0;
const R2_Y = 2447445414 | 0;

/** The share of the strongest step of brightness beside a pixel that the pixel may be moved by, over what a flat pixel may, and the most of it. */
const EDGE_SHARE = 0.25;
const EDGE_MOST = 6;
/** How many times the field is solved again to hold it to what the picture hides. */
const HOLDS = 3;

/**
 * How many grey levels each pixel may be moved by without an eye finding it: `quiet` on flat
 * colour, and beside a step of brightness a share of that step more. The step at a pixel is the
 * mean of its two central differences, and the strongest of the pixel's own and its eight
 * neighbours' counts, so both sides of an edge and the pixels of a glyph are in it. Texture is
 * steps all over. What a whole cell can gain is the mean of this over the cell: next to nothing
 * on a clear sky, most of a lattice step on a line of text.
 */
export function hidden(y: Float32Array, w: number, h: number, quiet: number, edge: readonly [number, number] = [EDGE_SHARE, EDGE_MOST], step: Float32Array = new Float32Array(w * h), wide: Float32Array = new Float32Array(w * h), out: Float32Array = new Float32Array(w * h)): Float32Array {
  for (let j = 0; j < h; j++) {
    const up = j > 0 ? -w : 0, down = j < h - 1 ? w : 0;
    for (let i = 0; i < w; i++) {
      const p = j * w + i;
      step[p] = (Math.abs(y[p + (i < w - 1 ? 1 : 0)]! - y[p - (i > 0 ? 1 : 0)]!) + Math.abs(y[p + down]! - y[p + up]!)) / 2;
    }
  }
  // The strongest of three along the row, then of three down the column.
  for (let j = 0; j < h; j++) for (let i = 0, p = j * w; i < w; i++, p++) {
    let m = step[p]!;
    if (i > 0 && step[p - 1]! > m) m = step[p - 1]!;
    if (i < w - 1 && step[p + 1]! > m) m = step[p + 1]!;
    wide[p] = m;
  }
  for (let j = 0; j < h; j++) for (let i = 0, p = j * w; i < w; i++, p++) {
    let m = wide[p]!;
    if (j > 0 && wide[p - w]! > m) m = wide[p - w]!;
    if (j < h - 1 && wide[p + w]! > m) m = wide[p + w]!;
    const more = edge[0] * m;
    out[p] = quiet + (more > edge[1] ? edge[1] : more);
  }
  return out;
}

/** The lattice point of a cell nearest its mean, on the side that can be reached: no light to add to white, none to take from black. */
function latticePoint(mean: number, offset: number, step: number, room = 1, top = 254): number {
  let t = Math.round((mean - offset) / step) * step + offset;
  if (t > top) t -= step;
  if (t < 0.5) t += step;
  // Light can only be added where there is room for it: in a cell that is mostly white, the few
  // pixels that are not would have to take all of it. Such a cell goes down instead when that
  // changes the picture less.
  if (t > mean && room < 1 && t - step >= 0.5) {
    const up = t - mean, down = mean - (t - step);
    if (down * down < (up * up) / Math.max(room, 0.02)) t -= step;
  }
  return t;
}

/** Integral of the control point i's tent (one at i * GRID, nought a GRID away) from x0 to x1. */
function tent(i: number, x0: number, x1: number, grid = GRID): number {
  const area = (x: number): number => {
    const t = Math.max(-1, Math.min(1, x / grid - i));
    return t < 0 ? ((1 + t) * (1 + t)) / 2 : 0.5 + t - (t * t) / 2;
  };
  return grid * (area(x1) - area(x0));
}

/** One cell whose mean is measured: what each control point adds to it (sparse), and what it lacks. */
interface Measure { at: Int32Array; weight: Float64Array; x0: number; y0: number; x1: number; y1: number; target: number; trust: number }

/** The control points a cell's weights through what its pixels hide may fall on: from (i0, j0), cols x rows of them. */
function extent(x0: number, y0: number, x1: number, y1: number, grid = GRID): [i0: number, j0: number, cols: number, rows: number] {
  const i0 = Math.floor((Math.max(0, x0) + 0.5) / grid - 1), j0 = Math.floor((Math.max(0, y0) + 0.5) / grid - 1);
  return [i0, j0, Math.ceil(x1 / grid) - i0 + 2, Math.ceil(y1 / grid) - j0 + 2];
}

/** The most weights a cell can have, either way it is measured. */
function most(x0: number, y0: number, x1: number, y1: number, grid = GRID): number {
  const [, , cols, rows] = extent(x0, y0, x1, y1, grid);
  return Math.max(cols * rows, (Math.ceil(x1 / grid) - Math.floor(x0 / grid) + 1) * (Math.ceil(y1 / grid) - Math.floor(y0 / grid) + 1));
}

function measure(d: Desk, x0: number, y0: number, x1: number, y1: number, target: number, trust: number, hide?: Float32Array): Measure {
  const { w, h, gw, to, weight, grid } = d;
  // The weights go straight to their place in the cells' sparse matrix (see solve): the cells are measured in their order.
  const from = d.used;
  let n = 0;
  const area = (x1 - x0) * (y1 - y0);
  if (hide) {
    // The field counts at each pixel for what the pixel hides: summed pixel by pixel, each for the part of it in the cell.
    const [i0, j0, cols, rows] = extent(x0, y0, x1, y1, grid);
    if (d.kernel && cols * rows <= d.sum.length) n = d.kernel.lightMeasure(d.at.hide!, w, h, x0, y0, x1, y1, i0, j0, cols, rows, d.at.sum!, gw, d.at.to! + 4 * from, d.at.weight! + 8 * from, Math.log2(grid));
    else {
      const sum = cols * rows <= d.sum.length ? d.sum : new Float64Array(cols * rows);
      sum.fill(0, 0, cols * rows);
      for (let py = Math.max(0, Math.floor(y0)); py < Math.min(h, Math.ceil(y1)); py++) {
        const cy = Math.min(py + 1, y1) - Math.max(py, y0);
        if (cy <= 0) continue;
        const v = (py + 0.5) / grid, jy = Math.floor(v), fy = v - jy, r = (jy - j0) * cols;
        for (let px = Math.max(0, Math.floor(x0)); px < Math.min(w, Math.ceil(x1)); px++) {
          const cx = Math.min(px + 1, x1) - Math.max(px, x0);
          if (cx <= 0) continue;
          const u = (px + 0.5) / grid, ix = Math.floor(u), fx = u - ix, q = r + ix - i0;
          const m = hide[py * w + px]! * cx * cy;
          sum[q]! += m * (1 - fx) * (1 - fy); sum[q + 1]! += m * fx * (1 - fy);
          sum[q + cols]! += m * (1 - fx) * fy; sum[q + cols + 1]! += m * fx * fy;
        }
      }
      for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) if (sum[j * cols + i]! > 0) { to[from + n] = (j + j0) * gw + i + i0; weight[from + n] = sum[j * cols + i]! / area; n++; }
    }
  } else {
    for (let j = Math.floor(y0 / grid); j <= Math.ceil(y1 / grid); j++) {
      const wy = tent(j, y0, y1, grid);
      if (wy <= 0) continue;
      for (let i = Math.floor(x0 / grid); i <= Math.ceil(x1 / grid); i++) {
        const wx = tent(i, x0, x1, grid);
        if (wx > 0) { to[from + n] = j * gw + i; weight[from + n] = (wx * wy) / area; n++; }
      }
    }
  }
  d.used = from + n;
  return { at: to.subarray(from, from + n), weight: weight.subarray(from, from + n), x0, y0, x1, y1, target, trust };
}

/**
 * The smallest field (sum of squares of the control values) under which every cell gains what it
 * lacks: least squares with a little weight on the field itself, by conjugate gradients. Two
 * lattices ask for more than one field can always give where their cells nearly coincide; there
 * the weight on the field decides, and both are met in part. dear: how many times the weight on
 * the field counts at each control point. from: the field as it stands is where the steps begin.
 */
function solve(d: Desk, count: number, lack: Float64Array, n: number, slack: number, c: Float64Array, dear?: Float32Array, from = false): void {
  // The cells as rows of a sparse matrix: row m's weights are weight[off[m]] to weight[off[m + 1]], on control points to[...].
  const { off, to, weight, trust } = d;
  if (d.kernel) {
    d.lack.set(lack.subarray(0, count));
    d.kernel.lightSolve(d.at.off!, d.at.to!, d.at.weight!, d.at.trust!, count, d.at.lack!, n, slack, d.at.field!, dear ? d.at.dear! : 0, from ? 1 : 0, d.at.work!);
    return;
  }
  const times = (x: Float64Array, out: Float64Array): void => {
    if (dear) for (let i = 0; i < n; i++) out[i] = slack * dear[i]! * x[i]!;
    else for (let i = 0; i < n; i++) out[i] = slack * x[i]!;
    for (let m = 0; m < count; m++) {
      const t = trust[m]!;
      if (!t) continue;
      const a = off[m]!, b = off[m + 1]!;
      let sum = 0;
      for (let k = a; k < b; k++) sum += weight[k]! * x[to[k]!]!;
      sum *= t;
      for (let k = a; k < b; k++) out[to[k]!]! += weight[k]! * sum;
    }
  };
  // Each control point scaled by its own weight in the equations: the weights on the field differ
  // a thousandfold between a flat part and a busy one, and unscaled the steps would be many.
  const work = d.work, scale = work.subarray(0, n), b = work.subarray(n, 2 * n), r = work.subarray(2 * n, 3 * n), z = work.subarray(3 * n, 4 * n), p = work.subarray(4 * n, 5 * n), q = work.subarray(5 * n, 6 * n);
  for (let i = 0; i < n; i++) { scale[i] = slack * (dear ? dear[i]! : 1); b[i] = 0; }
  for (let m = 0; m < count; m++) for (let k = off[m]!; k < off[m + 1]!; k++) scale[to[k]!]! += trust[m]! * weight[k]! * weight[k]!;
  for (let i = 0; i < n; i++) scale[i] = 1 / scale[i]!;
  for (let m = 0; m < count; m++) for (let k = off[m]!; k < off[m + 1]!; k++) b[to[k]!]! += weight[k]! * trust[m]! * lack[m]!;
  let start = 0;
  for (let i = 0; i < n; i++) start += b[i]! * b[i]! * scale[i]!;
  // From the field as it is (a field solved for nearly the same equations a moment ago), or from nothing.
  if (from) { times(c, q); for (let i = 0; i < n; i++) r[i] = b[i]! - q[i]!; }
  else { c.fill(0, 0, n); r.set(b); }
  let rz = 0;
  for (let i = 0; i < n; i++) { z[i] = r[i]! * scale[i]!; rz += r[i]! * z[i]!; }
  p.set(z);
  for (let round = 0; round < 300 && rz > 1e-9 * start; round++) {
    times(p, q);
    let pq = 0;
    for (let i = 0; i < n; i++) pq += p[i]! * q[i]!;
    const alpha = rz / pq;
    let next = 0;
    for (let i = 0; i < n; i++) { c[i]! += alpha * p[i]!; r[i]! -= alpha * q[i]!; z[i] = r[i]! * scale[i]!; next += r[i]! * z[i]!; }
    const beta = next / rz;
    rz = next;
    for (let i = 0; i < n; i++) p[i] = z[i]! + beta * p[i]!;
  }
}

/**
 * Two lattices on one picture. The tile's cells are small and lie inside the frame's cells, so what
 * the tile cells are asked to gain all but settles what a frame cell gains: left to chance, the two
 * ask for different things of the same light. Each tile cell may go to the lattice point on its
 * other side instead (a longer way, never more than one step): those that have the shortest longer
 * way are sent there until every frame cell's gain, as its tile cells make it, is near a point of the
 * frame's own lattice. The frame cell is then asked for that point.
 */
function agree(cells: Measure[], ask: Float64Array, K: number, w: number, h: number, step: number, tile: TileKey, spared: Uint8Array, held: Uint8Array, cap: Float64Array): void {
  const frames = K * K;
  const wrap = (v: number): number => v - step * Math.round(v / step);
  const made = new Float64Array(frames), share = new Float64Array(frames);
  const over: Array<Array<[number, number]>> = [];
  for (let r = frames; r < cells.length; r++) {
    const m = cells[r]!, list: Array<[number, number]> = [];
    for (let j = Math.floor((m.y0 * K) / h); j <= Math.min(K - 1, Math.floor(((m.y1 - 1e-6) * K) / h)); j++) {
      for (let i = Math.floor((m.x0 * K) / w); i <= Math.min(K - 1, Math.floor(((m.x1 - 1e-6) * K) / w)); i++) {
        const f = cells[j * K + i]!;
        const a = (Math.max(0, Math.min(m.x1, f.x1) - Math.max(m.x0, f.x0)) * Math.max(0, Math.min(m.y1, f.y1) - Math.max(m.y0, f.y0))) / ((f.x1 - f.x0) * (f.y1 - f.y0));
        if (a > 0) { list.push([j * K + i, a]); made[j * K + i]! += a * ask[r]!; share[j * K + i]! += a; }
      }
    }
    over.push(list);
  }
  // A spared frame cell asks for nothing; a held one (the signature needs it where it is) is not free to take its other point.
  for (let f = 0; f < frames; f++) if (spared[f]) share[f] = 0;
  const off = (f: number): number => (share[f]! > 0.6 ? (held[f] ? ask[f]! - made[f]! : wrap(ask[f]! - made[f]!)) : 0);
  const order = over.map((_, k) => k).sort((p, q) => Math.abs(ask[frames + q]!) - Math.abs(ask[frames + p]!));
  const WEIGHT = 8;
  for (let sweep = 0; sweep < 8; sweep++) {
    let moved = 0;
    for (const k of order) {
      const r = frames + k, now = ask[r]!;
      if (spared[r]) continue;
      const other = now - (now >= 0 ? tile.step : -tile.step);
      const there = cells[r]!.target + (other - now);
      if (there > PAPER - 0.5 || there < 0.5 || Math.abs(other) > tile.step || Math.abs(other) > cap[r]!) continue;
      let gain = other * other - now * now;
      for (const [f, a] of over[k]!) {
        if (share[f]! <= 0.6) continue;
        const before = off(f), after = held[f] ? ask[f]! - made[f]! - a * (other - now) : wrap(ask[f]! - made[f]! - a * (other - now));
        gain += WEIGHT * (after * after - before * before);
      }
      if (gain >= -1e-9) continue;
      for (const [f, a] of over[k]!) made[f]! += a * (other - now);
      cells[r]!.target = there;
      ask[r] = other;
      moved++;
    }
    if (!moved) break;
  }
  for (let f = 0; f < frames; f++) {
    if (share[f]! <= 0.6 || held[f]) continue;
    const to = ask[f]! + step * Math.round((made[f]! - ask[f]!) / step);
    cells[f]!.target += to - ask[f]!;
    ask[f] = to;
  }
}


/**
 * The marking must not change the signature it was made for, and should leave no digit where a copy
 * could read it either way. Where two blocks differ by nearly the threshold, their cells are sent
 * to lattice points on the far side (those with the shortest longer way first) until the
 * difference is KEEP clear of it. asks and targets are of the K x K frame cells.
 */
function keep(cells: Measure[], ask: Float64Array, K: number, step: number, digits: Int8Array, spared: Uint8Array, held: Uint8Array, cap: Float64Array): void {
  const per = K / BLOCKS, n = per * per;
  const blocks = new Float64Array(BLOCKS * BLOCKS);
  const members: number[][] = Array.from({ length: BLOCKS * BLOCKS }, () => []);
  for (let j = 0; j < K; j++) for (let i = 0; i < K; i++) {
    const b = Math.floor(j / per) * BLOCKS + Math.floor(i / per);
    blocks[b]! += cells[j * K + i]!.target / n;
    members[b]!.push(j * K + i);
  }
  const move = (b: number, by: number): void => {
    const dir = by > 0 ? 1 : -1;
    let flips = Math.ceil(Math.abs(by) / (step / n) - 1e-9);
    const way = (c: number): number => (ask[c]! + dir * step) ** 2 - ask[c]! ** 2;
    const can = members[b]!.filter((c) => !spared[c] && Math.abs(ask[c]! + dir * step) <= Math.min(1.5 * step, cap[c]!) && cells[c]!.target + dir * step <= PAPER - 0.5 && cells[c]!.target + dir * step >= 0.5).sort((p, q) => way(p) - way(q));
    for (const c of can) {
      if (flips-- <= 0) break;
      ask[c]! += dir * step; cells[c]!.target += dir * step; blocks[b]! += (dir * step) / n; held[c] = 1;
    }
  };
  const pairs: Array<[number, number]> = [];
  for (let j = 0; j < BLOCKS; j++) for (let i = 0; i + 1 < BLOCKS; i++) pairs.push([j * BLOCKS + i, j * BLOCKS + i + 1]);
  for (let j = 0; j + 1 < BLOCKS; j++) for (let i = 0; i < BLOCKS; i++) pairs.push([j * BLOCKS + i, (j + 1) * BLOCKS + i]);
  for (let pass = 0; pass < 12; pass++) {
    let moved = false;
    pairs.forEach(([a, b], p) => {
      const d = blocks[a]! - blocks[b]!, s = digits[p]!;
      let need = 0;
      if (s === 1 && d < DIFFER + KEEP) need = DIFFER + KEEP - d;
      else if (s === -1 && d > -DIFFER - KEEP) need = -DIFFER - KEEP - d;
      else if (s === 0 && Math.abs(d) > DIFFER - KEEP) need = (d > 0 ? DIFFER - KEEP : KEEP - DIFFER) - d;
      if (Math.abs(need) < 1e-6) return;
      move(a, need / 2); move(b, -need / 2); moved = true;
    });
    if (!moved) break;
  }
}

/**
 * Moves the picture's cell means onto the key's lattices, in place. The field of light is solved for
 * as if the picture took any value; what rounding to whole levels and the stops at black and white
 * then leave undone is measured on the picture as written and asked for again, a few rounds (two
 * where the rounding is diffused and leaves little undone: measured on 11 pictures, one round reads
 * as four do).
 * Returns how far the cells are left from their lattice points (root mean square, and the worst).
 */
export function embedLight(image: RgbaImage, key: LightKey, rounds = key.quiet === undefined ? 4 : 2, slack = SLACK, room = false): { left: number; worst: number; tries?: number } {
  const d = deskOf(image.width, image.height, key)!;
  d.src.set(image.data);
  const done = embedDesk(d, key, rounds, slack, room);
  image.data.set(d.dst);
  return done;
}

/**
 * embedLight on a picture already in the kernel's memory at src, w x h pixels (given room there
 * first when room is set), written to memory after what the kernel holds: where it is, or nought
 * when there is no room for the work (the picture is then as it was).
 */
export function embedLightAt(kernel: PixelKernel, src: number, w: number, h: number, key: LightKey, room = false, rounds = key.quiet === undefined ? 4 : 2, slack = SLACK): number {
  const d = deskOf(w, h, key, GRID, kernel, src);
  if (!d) return 0;
  embedDesk(d, key, rounds, slack, room);
  return d.at.dst!;
}

function embedDesk(d: Desk, key: LightKey, rounds: number, slack: number, room: boolean): { left: number; worst: number; tries?: number } {
  const { w, h } = d;
  // makeRoom first, where the picture already is.
  if (room) {
    if (d.kernel) d.kernel.lightRoom(d.at.src!, w * h);
    else makeRoom(d.src);
  }
  shade(d, false);
  if (!key.bound) return embedLattice(d, key, key.dither, rounds, slack);
  // Bound: the lattice is the key's for this picture's signature, and the signature is read from the
  // picture as marked. Marking moves the coarse light a little, so it is marked again with the
  // signature it came out with until that is the one it went in with. The luma and its table of
  // the picture as it came and as written are the embedder's own (shade, apply), not worked out again.
  const { K } = key;
  const frame = { x0: 0, y0: 0, x1: w, y1: h };
  const read = (): Int8Array => signature(cellMeans(d.s, w, h, K, frame), K)!.digits;
  let digits = read();
  const d8 = new Uint8Array(K * K), dither = new Float32Array(K * K);
  for (let tries = 1; ; tries++) {
    boundDither(key.bound, digits, K * K, d8);
    for (let i = 0; i < K * K; i++) dither[i] = d8[i]! / 256;
    if (tries > 1) shade(d, false);
    const done = embedLattice(d, key, dither, rounds, slack, digits);
    const after = read();
    if (tries >= 4 || after.every((v, i) => v === digits[i])) return { ...done, tries };
    digits = after;
  }
}

/**
 * White and black get one level of room. A pixel at the end of the scale can be moved one way
 * only, so half of the grain written on paper white would be lost, and with it half of what the
 * tile is read by there (measured: on six screenshots the tile read about a tenth lower on
 * every copy). The same level all over is nothing an eye can find.
 */
export function makeRoom(d: Uint8Array | Uint8ClampedArray): void {
  for (let p = 0; p < d.length; p += 4) {
    if (d[p + 3] === 0) continue;
    for (let c = 0; c < 3; c++) {
      const v = d[p + c]!;
      if (v === 255) d[p + c] = 254;
      else if (v === 0) d[p + c] = 1;
    }
  }
}

/**
 * Rows of pixels the kernel's apply is given at a time. A runtime first runs compiled code in a
 * plain form and has it optimised when it has run a while, from the next call on: one call for a
 * whole picture would run the plain form throughout the first time.
 */
const BAND = 64;

/**
 * The light of a picture worked out on a model of it (./large.ts): level, the brightness of each
 * of its w x h pixels (each a block of the picture); hide, what the block hides (the mean of what
 * its pixels do); dim, the share of its pixels with light left to gain. The field is solved for as
 * for a picture, and what it gives a pixel is taken as the field times what the pixel hides, as
 * the picture's pixels, rounded against a sequence that leaves no pattern, give it on the mean.
 * The field, and the brightness the model ends with.
 */
export function embedModel(level: Float32Array, hide: Float32Array, dim: Float32Array, w: number, h: number, key: LightKey, grid = GRID, rounds = 2, slack = SLACK, onto?: { kernel: PixelKernel; at: number }): { field: Float64Array; gw: number; gh: number; y: Float32Array } | null {
  // onto: in that kernel's memory after what it holds (at is anything of it; the model reads no picture), else from the start.
  const d = onto ? deskOf(w, h, key, grid, onto.kernel, onto.at) : deskOf(w, h, key, grid);
  if (!d) return null;
  d.model = level;
  // The rooms' table from the shares (worked out where the hide will go), then the hide.
  d.hide.set(dim);
  if (d.kernel) d.kernel.lightIntegral(d.at.hide!, w, h, d.at.rooms!, 0);
  else summed(d.hide, w, h, d.rooms, false);
  d.hide.set(hide);
  const begin = (): void => {
    d.y.set(level);
    if (d.kernel) d.kernel.lightIntegral(d.at.y!, w, h, d.at.s!, 0);
    else summed(d.y, w, h, d.s, false);
  };
  begin();
  if (!key.bound) embedLattice(d, key, key.dither, rounds, slack);
  else {
    const { K } = key;
    const frame = { x0: 0, y0: 0, x1: w, y1: h };
    const read = (): Int8Array => signature(cellMeans(d.s, w, h, K, frame), K)!.digits;
    let digits = read();
    const d8 = new Uint8Array(K * K), dither = new Float32Array(K * K);
    for (let tries = 1; ; tries++) {
      boundDither(key.bound, digits, K * K, d8);
      for (let i = 0; i < K * K; i++) dither[i] = d8[i]! / 256;
      if (tries > 1) begin();
      embedLattice(d, key, dither, rounds, slack, digits);
      const after = read();
      if (tries >= 4 || after.every((v, i) => v === digits[i])) break;
      digits = after;
    }
  }
  return { field: d.field.slice(0, d.gw * d.gh), gw: d.gw, gh: d.gh, y: d.y.slice(0, w * h) };
}

/** The model's picture as written: every pixel moved by the field times what it hides, as far as black and white let it. */
function modelApply(level: Float32Array, y: Float32Array, w: number, h: number, c: Float64Array, gw: number, hide: Float32Array, grid: number): void {
  const row = new Float64Array(gw);
  for (let j = 0; j < h; j++) {
    const v = (j + 0.5) / grid, jy = Math.floor(v), fy = v - jy;
    const r0 = jy * gw, r1 = r0 + gw;
    for (let i = 0; i < gw; i++) row[i] = c[r0 + i]! * (1 - fy) + c[r1 + i]! * fy;
    for (let x = 0, p = j * w; x < w; x++, p++) {
      const i = Math.floor(x / grid), fx = ((x & (grid - 1)) + 0.5) / grid;
      const v = level[p]! + (row[i]! * (1 - fx) + row[i + 1]! * fx) * hide[p]!;
      y[p] = v < 0 ? 0 : v > 255 ? 255 : v;
    }
  }
}

/** Past this many pixels the script does the embedder's work: the kernel's memory, once grown, stays grown (about 40 bytes a pixel). */
export const LIGHT_KERNEL_MAX_PIXELS = 8_000_000;

/**
 * What the embedder works on and with: the picture as it came (src) and as written (dst), the
 * luma and its table, what the pixels hide, the field and the cells as a sparse matrix. In the
 * compiled kernel's memory when there is one, and the long loops run there; in plain arrays
 * where there is not, and the script runs them, to the same numbers.
 */
interface Desk {
  kernel: PixelKernel | null;
  w: number;
  h: number;
  /** Pixels between control points of the field (GRID but on a model). */
  grid: number;
  gw: number;
  gh: number;
  /** Where each array starts in the kernel's memory. */
  at: Partial<Record<DeskName, number>>;
  src: Uint8Array;
  dst: Uint8Array;
  y: Float32Array;
  s: Float64Array;
  rooms: Float64Array;
  hide: Float32Array;
  step: Float32Array;
  wide: Float32Array;
  field: Float64Array;
  dear: Float32Array;
  share: Float32Array;
  row: Float64Array;
  shifts: Float64Array;
  here: Float32Array;
  below: Float32Array;
  /** One cell's weights as they are summed (measure). */
  sum: Float64Array;
  /** How many weights the cells measured so far have (measure). */
  used: number;
  off: Int32Array;
  to: Int32Array;
  weight: Float64Array;
  trust: Float64Array;
  lack: Float64Array;
  /** The solve's six vectors. */
  work: Float64Array;
  /** A model (embedModel): the brightness each pixel starts from; no picture is written, the change is taken as it is asked. */
  model?: Float32Array;
}
type DeskName = "src" | "dst" | "y" | "s" | "rooms" | "hide" | "step" | "wide" | "field" | "dear" | "share" | "row" | "shifts" | "here" | "below" | "sum" | "off" | "to" | "weight" | "trust" | "lack" | "work";
const DESK_KINDS = { u8: Uint8Array, i32: Int32Array, f32: Float32Array, f64: Float64Array } as const;

/** The desk for a picture of w x h. onto: in that kernel's memory after what it holds, the picture at src; null when there is no room. Else in the kernel's memory from its start, or in plain arrays. */
function deskOf(w: number, h: number, key: LightKey, grid?: number): Desk;
function deskOf(w: number, h: number, key: LightKey, grid: number, onto: PixelKernel, src: number): Desk | null;
function deskOf(w: number, h: number, key: LightKey, grid = GRID, onto?: PixelKernel, src?: number): Desk | null {
  const gw = Math.floor(w / grid) + 2, gh = Math.floor(h / grid) + 2, n = gw * gh, N = w * h, S = (w + 1) * (h + 1);
  // As many cells and weights as the marking can ask for: every cell, and its four quarters should it be paper.
  const { K, tile } = key;
  let cells = 0, weights = 0, sum = 0;
  const count = (x0: number, y0: number, x1: number, y1: number): void => { const m = most(x0, y0, x1, y1, grid); cells++; weights += m; if (m > sum) sum = m; };
  for (let j = 0; j < K; j++) for (let i = 0; i < K; i++) {
    const x0 = (i * w) / K, y0 = (j * h) / K, x1 = ((i + 1) * w) / K, y1 = ((j + 1) * h) / K, mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
    count(x0, y0, x1, y1);
    count(x0, y0, mx, my); count(mx, y0, x1, my); count(x0, my, mx, y1); count(mx, my, x1, y1);
  }
  // A small cell of paper has its quarters too.
  if (tile) {
    const c = tile.cell;
    for (let j = 0; j < Math.floor(h / c); j++) for (let i = 0; i < Math.floor(w / c); i++) {
      const x0 = i * c, y0 = j * c, x1 = x0 + c, y1 = y0 + c, mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
      count(x0, y0, x1, y1);
      count(x0, y0, mx, my); count(mx, y0, x1, my); count(x0, my, mx, y1); count(mx, my, x1, y1);
    }
  }
  // The kernel's hidden needs a row of steps and three of their strongest; the script's, all of them.
  const shape = (compiled: boolean): Array<[DeskName, keyof typeof DESK_KINDS, number]> => [
    ["src", "u8", 4 * N], ["dst", "u8", 4 * N], ["y", "f32", N], ["s", "f64", S], ["rooms", "f64", S],
    ["hide", "f32", N], ["step", "f32", compiled ? w : N], ["wide", "f32", compiled ? 3 * w : N], ["field", "f64", n], ["dear", "f32", n], ["share", "f32", n],
    ["row", "f64", gw], ["shifts", "f64", 2 * w], ["here", "f32", w + 2], ["below", "f32", w + 2], ["sum", "f64", sum],
    ["off", "i32", cells + 1], ["to", "i32", weights], ["weight", "f64", weights], ["trust", "f64", cells], ["lack", "f64", cells], ["work", "f64", 6 * n],
  ];
  const d = { kernel: null, w, h, grid, gw, gh, at: {}, used: 0 } as unknown as Desk;
  const kernel = onto ?? (N <= LIGHT_KERNEL_MAX_PIXELS ? pixelKernel() : null);
  if (kernel) {
    if (!onto) kernel.reset();
    let room = true;
    // The picture as written goes where the table of rooms was: that is done with before the first is written.
    for (const [name, kind, length] of shape(true)) if (!(d.at[name] = onto && name === "src" ? src! : name === "dst" ? 1 : kernel.alloc(length * DESK_KINDS[kind].BYTES_PER_ELEMENT))) room = false;
    d.at.dst = d.at.rooms;
    if (room) {
      const buffer = kernel.memory.buffer;
      d.kernel = kernel;
      for (const [name, kind, length] of shape(true)) (d as unknown as Record<string, unknown>)[name] = new DESK_KINDS[kind](buffer, d.at[name]!, length);
      return d;
    }
    if (onto) return null;
    d.at = {};
  }
  for (const [name, kind, length] of shape(false)) (d as unknown as Record<string, unknown>)[name] = new DESK_KINDS[kind](length);
  return d;
}

/** The luma of the picture as it came (or as written) and its summed-area table. */
function shade(d: Desk, written: boolean): void {
  const { w, h } = d;
  if (d.kernel) {
    d.kernel.lightShade(written ? d.at.dst! : d.at.src!, w, h, d.at.y!, d.at.s!);
    return;
  }
  const data = written ? d.dst : d.src, y = d.y;
  for (let i = 0, p = 0; i < w * h; i++, p += 4) y[i] = 0.299 * data[p]! + 0.587 * data[p + 1]! + 0.114 * data[p + 2]!;
  summed(y, w, h, d.s, false);
}

/** integral, into s; with rooms, of whether each pixel has light left to gain (one where it has, nought where it is FULL). */
function summed(y: Float32Array, w: number, h: number, s: Float64Array, rooms: boolean): void {
  s.fill(0, 0, w + 1);
  for (let j = 0; j < h; j++) {
    let row = 0;
    s[(j + 1) * (w + 1)] = 0;
    if (rooms) for (let i = 0; i < w; i++) { row += y[j * w + i]! <= FULL ? 1 : 0; s[(j + 1) * (w + 1) + i + 1] = s[j * (w + 1) + i + 1]! + row; }
    else for (let i = 0; i < w; i++) { row += y[j * w + i]!; s[(j + 1) * (w + 1) + i + 1] = s[j * (w + 1) + i + 1]! + row; }
  }
}

/** Marks the picture in d.src into d.dst; d.y and d.s are of d.src when it starts and of d.dst when it is done. */
function embedLattice(d: Desk, key: LightKey, dither: Float32Array, rounds: number, slack: number, digits?: Int8Array): { left: number; worst: number } {
  const { w, h, gw, gh, kernel } = d;
  const { K, step, tile } = key;
  const y = d.y, s = d.s;
  // The kernel's apply writes every byte; the script's leaves the alpha as it finds it.
  if (!kernel && !d.model) d.dst.set(d.src);
  d.used = 0;
  // What each pixel hides; the field is then a share of it, and a cell's weights are taken through it.
  let hide: Float32Array | undefined;
  if (d.model) hide = d.hide;
  else if (key.quiet !== undefined) {
    const [share, most] = key.edge ?? [EDGE_SHARE, EDGE_MOST];
    if (kernel) kernel.lightHidden(d.at.y!, w, h, key.quiet, share, most, d.at.step!, d.at.wide!, d.at.hide!);
    else hidden(y, w, h, key.quiet, key.edge, d.step, d.wide, d.hide);
    hide = d.hide;
  }
  const mean = (m: Measure): number => (at(s, w, h, m.x1, m.y1) - at(s, w, h, m.x0, m.y1) - at(s, w, h, m.x1, m.y0) + at(s, w, h, m.x0, m.y0)) / ((m.x1 - m.x0) * (m.y1 - m.y0));
  // The share of each cell that has room to gain light.
  const rooms = d.rooms;
  if (d.model) { /* the model's rooms are its own */ } else if (kernel) kernel.lightIntegral(d.at.y!, w, h, d.at.rooms!, 1);
  else summed(y, w, h, rooms, true);
  const room = (m: Measure): number => (at(rooms, w, h, m.x1, m.y1) - at(rooms, w, h, m.x0, m.y1) - at(rooms, w, h, m.x1, m.y0) + at(rooms, w, h, m.x0, m.y0)) / ((m.x1 - m.x0) * (m.y1 - m.y0));
  const cells: Measure[] = [];
  const paper: number[] = [];
  const place = (m: Measure, offset: number, by: number): void => {
    const v = mean(m);
    if (key.spare && v >= PAPER) { m.target = v; paper.push(cells.length); }
    else m.target = latticePoint(v, offset, by, key.spare ? room(m) : 1, key.spare ? PAPER - 0.5 : 254);
    cells.push(m);
  };
  for (let j = 0; j < K; j++) for (let i = 0; i < K; i++) place(measure(d, (i * w) / K, (j * h) / K, ((i + 1) * w) / K, ((j + 1) * h) / K, 0, tile ? FRAME_TRUST : 1, hide), dither[j * K + i]! * step, step);
  if (tile) {
    const c = tile.cell;
    for (let j = 0; j < Math.floor(h / c); j++) for (let i = 0; i < Math.floor(w / c); i++) place(measure(d, i * c, j * c, (i + 1) * c, (j + 1) * c, 0, 1, hide), tile.dither[(j % tile.P) * tile.P + (i % tile.P)]! * tile.step, tile.step);
  }
  const spared = new Uint8Array(cells.length), held = new Uint8Array(cells.length);
  for (const i of paper) spared[i] = 1;
  const asked = new Float64Array(cells.length), field = d.field;
  for (let i = 0; i < cells.length; i++) asked[i] = cells[i]!.target - mean(cells[i]!);
  // What each cell may gain: the mean, over the cell, of what its pixels hide (the field at one all over).
  const cap = new Float64Array(cells.length).fill(Infinity);
  if (hide) cells.forEach((m, i) => { let sum = 0; for (let k = 0; k < m.at.length; k++) sum += m.weight[k]!; cap[i] = sum; });
  const within = (from: number, to: number): void => {
    for (let i = from; i < to; i++) {
      if (held[i] || spared[i] || Math.abs(asked[i]!) <= cap[i]!) continue;
      const most = asked[i]! > 0 ? cap[i]! : -cap[i]!;
      cells[i]!.target += most - asked[i]!;
      asked[i] = most;
    }
  };
  // A small cell with too little room is not asked to stay as it is either: it is left out, and
  // the little its pixels allow is the frame's alone.
  if (hide && key.cutsLeast !== undefined) for (let i = K * K; i < cells.length; i++) if (!spared[i] && cap[i]! < key.cutsLeast) { spared[i] = 1; cells[i]!.trust = 0; cells[i]!.target -= asked[i]!; asked[i] = 0; }
  if (digits) keep(cells, asked, K, step, digits, spared, held, cap);
  // The small cells first: what they may gain is what the frame's cells are then made of.
  within(K * K, cells.length);
  if (tile) agree(cells, asked, K, w, h, step, tile, spared, held, cap);
  within(0, K * K);
  // The field is a share of what the pixels hide and is held to one: where a solution goes past
  // that, the weight on the field there is raised by as much (squared) and it is solved again. The
  // weight starts as the square of what the pixels around a control point hide, so that the field
  // costs there what the same change in grey levels would.
  let dear: Float32Array | undefined;
  if (hide) {
    dear = d.dear;
    if (kernel) kernel.lightDear(d.at.hide!, w, h, gw, gw * gh, key.quiet!, d.at.dear!, d.at.share!, Math.log2(d.grid));
    else {
      const share = d.share;
      dear.fill(0, 0, gw * gh);
      share.fill(0, 0, gw * gh);
      for (let py = 0; py < h; py++) {
        const grid = d.grid, v = (py + 0.5) / grid, jy = Math.floor(v), fy = v - jy;
        for (let px = 0; px < w; px++) {
          const i = Math.floor(px / grid), fx = ((px & (grid - 1)) + 0.5) / grid, q = jy * gw + i, m = hide[py * w + px]!;
          dear[q]! += m * (1 - fx) * (1 - fy); dear[q + 1]! += m * fx * (1 - fy); dear[q + gw]! += m * (1 - fx) * fy; dear[q + gw + 1]! += m * fx * fy;
          share[q]! += (1 - fx) * (1 - fy); share[q + 1]! += fx * (1 - fy); share[q + gw]! += (1 - fx) * fy; share[q + gw + 1]! += fx * fy;
        }
      }
      for (let i = 0; i < gw * gh; i++) { const around = share[i]! > 0 ? dear[i]! / share[i]! : key.quiet!; dear[i] = around * around; }
    }
  }
  // Part of the way: every cell but those the signature holds where they are.
  const frameEase = key.ease ?? 1, cutsEase = key.cutsEase ?? 1;
  for (let i = 0; i < cells.length; i++) {
    const share = i < K * K ? (held[i] ? 1 : frameEase) : cutsEase;
    if (share === 1 || spared[i]) continue;
    cells[i]!.target -= asked[i]! * (1 - share);
    asked[i] = asked[i]! * share;
  }
  // A cell of paper is to stay as it is all over, not on the whole: each quarter of it is held too,
  // so what its neighbours gain or lose ends at its border.
  for (const i of paper) {
    const m = cells[i]!, mx = (m.x0 + m.x1) / 2, my = (m.y0 + m.y1) / 2;
    for (const [x0, y0, x1, y1] of [[m.x0, m.y0, mx, my], [mx, m.y0, m.x1, my], [m.x0, my, mx, m.y1], [mx, my, m.x1, m.y1]] as const) {
      const quarter = measure(d, x0, y0, x1, y1, 0, 1, hide);
      quarter.target = mean(quarter);
      cells.push(quarter);
    }
  }
  // The cells, now all of them, as the rows of a sparse matrix for the solve (their weights are in place already, in order).
  const { off, trust } = d;
  off[0] = 0;
  for (let i = 0; i < cells.length; i++) {
    trust[i] = cells[i]!.trust;
    off[i + 1] = off[i]! + cells[i]!.at.length;
  }
  const first = cells.map(mean);
  const ask = new Float64Array(cells.length);
  ask.set(asked);
  let left = 0, worst = 0;
  for (let round = 0; ; round++) {
    solve(d, cells.length, ask, gw * gh, slack, field, dear, round > 0);
    // Held to the limit before the picture is touched: solved again, a few times, with the weight raised where the field went past it.
    for (let again = 0; dear && again < HOLDS; again++) {
      let past = 0;
      for (let i = 0; i < gw * gh; i++) { const over = Math.abs(field[i]!); if (over > 1) { dear[i] = Math.min(1e4, dear[i]! * over * over); if (over > 1.1) past++; } }
      if (!past) break;
      solve(d, cells.length, ask, gw * gh, slack, field, dear, true);
    }
    // The picture written, its luma and that luma's table (the kernel makes the table as it goes).
    if (d.model) {
      modelApply(d.model, y, w, h, field, gw, hide!, d.grid);
      if (kernel) kernel.lightIntegral(d.at.y!, w, h, d.at.s!, 0);
      else summed(y, w, h, s, false);
    } else if (kernel) for (let from = 0; from < h; from += BAND) kernel.lightApply(d.at.src!, d.at.dst!, w, h, d.at.field!, gw, d.at.y!, d.at.s!, hide ? d.at.hide! : 0, d.at.here!, d.at.below!, d.at.row!, d.at.shifts!, from, Math.min(h, from + BAND));
    else {
      apply(d.src, d.dst, w, h, field, gw, y, hide, d.here, d.below, d.row);
      summed(y, w, h, s, false);
    }
    left = 0; worst = 0;
    const got = cells.map(mean);
    // What the field would have given had the picture taken any value, against what it gave.
    for (let i = 0; i < cells.length; i++) {
      const m = cells[i]!;
      let linear = 0;
      for (let k = 0; k < m.at.length; k++) linear += m.weight[k]! * field[m.at[k]!]!;
      const miss = m.target - got[i]!;
      left += miss * miss; worst = Math.max(worst, Math.abs(miss));
      ask[i] = m.target - first[i]! + (linear - (got[i]! - first[i]!));
    }
    left = Math.sqrt(left / cells.length);
    if (round + 1 >= rounds) break;
  }
  return { left, worst };
}
/**
 * With two lattices, the weight of a frame cell against one of a small cell: where one field
 * cannot give both what they ask, the frame's cells are the ones met. They are what a thumbnail
 * and a WebP are read by and what binds the mark to its picture (measured on six screenshots:
 * the frame reads as without the second lattice, the small cells a tenth lower).
 */
const FRAME_TRUST = 3;
/** The weight on the field itself, against one on what each cell lacks. */
const SLACK = 0.006;

/** The eight ways a frame can lie: turned by quarters, mirrored or not. Cell (i, j) of the copy is cell index[...] of the picture. */
const ORIENTATIONS = 8;
function oriented(K: number, o: number, i: number, j: number): number {
  let a = i, b = j;
  if (o & 4) a = K - 1 - a;                      // mirrored
  for (let t = 0; t < (o & 3); t++) { const na = b, nb = K - 1 - a; a = na; b = nb; } // quarter turns
  return b * K + a;
}

/**
 * How far the cell means of a frame sit on the key's lattice, in standard deviations of a frame that
 * is not marked: |sum of exp(i phase)| / sqrt(n / 2). The modulus forgives one brightness offset of
 * the whole copy. Of the eight orientations the best.
 */
export function readLight(m: Float64Array, key: LightKey, gain = 1): { score: number; orientation: number; cells: number } {
  if (key.bound) return readBound(m, key, gain);
  const { K, step } = key;
  const n2 = K * K;
  const c = new Float64Array(n2), s = new Float64Array(n2);
  let n = 0;
  const k = (2 * Math.PI) / step;
  for (let i = 0; i < n2; i++) {
    const v = m[i]!;
    if (v !== v || (key.spare && v >= PAPER)) { c[i] = 0; s[i] = 0; continue; }
    c[i] = Math.cos(k * gain * v); s[i] = Math.sin(k * gain * v); n++;
  }
  if (n < 24) return { score: 0, orientation: 0, cells: n };
  let best = 0, bestO = 0;
  for (let o = 0; o < ORIENTATIONS; o++) {
    const dc = key.cos[o]!, ds = key.sin[o]!;
    let re = 0, im = 0;
    for (let i = 0; i < n2; i++) { re += c[i]! * dc[i]! + s[i]! * ds[i]!; im += s[i]! * dc[i]! - c[i]! * ds[i]!; }
    const z = re * re + im * im;
    if (z > best) { best = z; bestO = o; }
  }
  return { score: Math.sqrt(best / (n / 2)), orientation: bestO, cells: n };
}


/**
 * The signature of a picture: its frame in BLOCKS x BLOCKS blocks, and for every two blocks side by
 * side whether the first is lighter, darker or neither (24 three-way digits). A copy keeps the mean
 * of a sixteenth of the picture to a small part of a level, so it keeps the digits; another picture
 * has others. cells: the K x K cell means in the picture's own orientation. Null when a cell is missing.
 */
export function signature(cells: Float64Array, K: number): { digits: Int8Array; margin: Float32Array; sign: Int8Array } | null {
  const per = K / BLOCKS;
  const blocks = new Float64Array(BLOCKS * BLOCKS);
  for (let j = 0; j < K; j++) for (let i = 0; i < K; i++) {
    const v = cells[j * K + i]!;
    if (v !== v) return null;
    blocks[Math.floor(j / per) * BLOCKS + Math.floor(i / per)]! += v / (per * per);
  }
  const digits = new Int8Array(2 * BLOCKS * (BLOCKS - 1)), margin = new Float32Array(digits.length), sign = new Int8Array(digits.length);
  let n = 0;
  const pair = (a: number, b: number): void => {
    const d = blocks[a]! - blocks[b]!;
    digits[n] = d > DIFFER ? 1 : d < -DIFFER ? -1 : 0;
    sign[n] = d >= 0 ? 1 : -1;
    margin[n++] = Math.abs(Math.abs(d) - DIFFER);
  };
  for (let j = 0; j < BLOCKS; j++) for (let i = 0; i + 1 < BLOCKS; i++) pair(j * BLOCKS + i, j * BLOCKS + i + 1);
  for (let j = 0; j + 1 < BLOCKS; j++) for (let i = 0; i < BLOCKS; i++) pair(j * BLOCKS + i, (j + 1) * BLOCKS + i);
  return { digits, margin, sign };
}

/** The other reading of a doubtful digit: across the threshold it is near. */
function otherReading(digit: number, d: number): number {
  return digit !== 0 ? 0 : d;
}

const mix = (x: number): number => {
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return (x ^ (x >>> 16)) >>> 0;
};

/** The lattice offsets (in 256ths of a step) of a bound key for a signature. */
function boundDither(bound: Uint32Array, digits: Int8Array, n: number, out: Uint8Array): void {
  // The signature under the key gives 64 bits no one without the key can work out for another
  // signature; they are spread over the cells.
  const message = new Uint8Array(digits.length);
  for (let i = 0; i < digits.length; i++) message[i] = digits[i]! + 1;
  const [h1, h2] = sip(bound, message);
  for (let i = 0; i < n; i++) out[i] = mix(mix(h1 + Math.imul(i + 1, 0x9e3779b1)) ^ h2) >>> 24;
}

const COS256 = Float64Array.from({ length: 256 }, (_, i) => Math.cos((2 * Math.PI * i) / 256));
const SIN256 = Float64Array.from({ length: 256 }, (_, i) => Math.sin((2 * Math.PI * i) / 256));
/** The two in pairs, as the compiled kernel takes them. */
const TURNS256 = Float64Array.from({ length: 512 }, (_, i) => (i & 1 ? SIN256 : COS256)[i >> 1]!);

/**
 * Where readBound has its cells and the turns in the kernel's memory, and the epoch they were put
 * there in; and room for a frame's cells at a gain, where each cell goes for each orientation of
 * a frame of K x K, and the key.
 */
interface BoundRoom { epoch: number; K: number; cs: number; turns: number; share: number; cos: number; sin: number; from: number; block: number; key: number; orientation: number }
let boundAt: BoundRoom | undefined;
function boundRoom(kernel: PixelKernel, K: number): BoundRoom | null {
  const epoch = kernel.epoch(), cells = K * K;
  if (!boundAt || boundAt.epoch !== epoch || boundAt.K !== K) {
    const room = { epoch, K, cs: kernel.alloc(16 * cells), turns: kernel.alloc(8 * TURNS256.length), share: kernel.alloc(8 * cells), cos: kernel.alloc(8 * cells), sin: kernel.alloc(8 * cells), from: kernel.alloc(4 * ORIENTATIONS * cells), block: kernel.alloc(4 * cells), key: kernel.alloc(16), orientation: kernel.alloc(4) };
    if (!room.cs || !room.turns || !room.share || !room.cos || !room.sin || !room.from || !room.block || !room.key || !room.orientation) return null;
    const buffer = kernel.memory.buffer, plan = boundPlan(K);
    new Float64Array(buffer, room.turns, TURNS256.length).set(TURNS256);
    for (let o = 0; o < ORIENTATIONS; o++) new Int32Array(buffer, room.from + 4 * o * cells, cells).set(plan.from[o]!);
    new Int32Array(buffer, room.block, cells).set(plan.block);
    boundAt = room;
  }
  return boundAt;
}

/** What reading a bound frame of K x K cells needs, made once: where the cells go for each orientation, and room to work in. */
interface BoundPlan {
  /** Per orientation: for each cell of the picture's own order, the cell of the copy that is it. */
  from: Int32Array[];
  /** The block of the signature each cell (in the picture's own order) belongs to. */
  block: Int32Array;
  /** Per cell of the copy, at the gain read: what it adds to the mean of its block, and cos and sin of its place on the lattice (nought for paper). */
  share: Float64Array; cos: Float64Array; sin: Float64Array;
  /** The same cos and sin in the picture's own order, for the orientation being read. */
  c: Float64Array; s: Float64Array;
  blocks: Float64Array; digits: Int8Array; read: Int8Array; sign: Int8Array; margin: Float32Array; doubts: Int32Array;
}
const boundPlans = new Map<number, BoundPlan>();
function boundPlan(K: number): BoundPlan {
  let plan = boundPlans.get(K);
  if (plan) return plan;
  const n2 = K * K, per = K / BLOCKS, pairs = 2 * BLOCKS * (BLOCKS - 1);
  const from: Int32Array[] = [];
  for (let o = 0; o < ORIENTATIONS; o++) {
    const f = new Int32Array(n2);
    for (let j = 0; j < K; j++) for (let i = 0; i < K; i++) f[oriented(K, o, i, j)] = j * K + i;
    from.push(f);
  }
  const block = new Int32Array(n2);
  for (let j = 0; j < K; j++) for (let i = 0; i < K; i++) block[j * K + i] = Math.floor(j / per) * BLOCKS + Math.floor(i / per);
  plan = { from, block, share: new Float64Array(n2), cos: new Float64Array(n2), sin: new Float64Array(n2), c: new Float64Array(n2), s: new Float64Array(n2), blocks: new Float64Array(BLOCKS * BLOCKS), digits: new Int8Array(pairs), read: new Int8Array(pairs), sign: new Int8Array(pairs), margin: new Float32Array(pairs), doubts: new Int32Array(pairs) };
  boundPlans.set(K, plan);
  return plan;
}

/** The two blocks of each digit of the signature, in its order: side by side along the rows, then one above the other. */
const PAIRS: Int32Array = (() => {
  const out: number[] = [];
  for (let j = 0; j < BLOCKS; j++) for (let i = 0; i + 1 < BLOCKS; i++) out.push(j * BLOCKS + i, j * BLOCKS + i + 1);
  for (let j = 0; j + 1 < BLOCKS; j++) for (let i = 0; i < BLOCKS; i++) out.push(j * BLOCKS + i, (j + 1) * BLOCKS + i);
  return Int32Array.from(out);
})();

/**
 * boundDither, remembered: the offsets a key has for a signature. A copy is read on hundreds of
 * frames and scales of brightness, and most of them have the signatures of the ones before.
 */
const DITHERS = new WeakMap<Uint32Array, Map<number, Uint8Array>>();
const DITHERS_KEPT = 4096;
/** The signature as the message the key signs: a byte a digit. */
const SIGNED = new Uint8Array(2 * BLOCKS * (BLOCKS - 1));
function ditherOf(bound: Uint32Array, digits: Int8Array, n: number): Uint8Array {
  let kept = DITHERS.get(bound);
  if (!kept) DITHERS.set(bound, (kept = new Map()));
  // The digits as one number in base three (24 of them: under 2^39), with the count of cells.
  let code = n;
  for (let i = 0; i < digits.length; i++) code = code * 3 + digits[i]! + 1;
  let d8 = kept.get(code);
  if (!d8) {
    if (kept.size >= DITHERS_KEPT) kept.clear();
    d8 = new Uint8Array(n);
    // boundDither's numbers, with every word kept a whole number of 32 bits on the way.
    for (let i = 0; i < digits.length; i++) SIGNED[i] = digits[i]! + 1;
    const [h1, h2] = sip(bound, SIGNED);
    for (let i = 0; i < n; i++) {
      let x = (h1 + Math.imul(i + 1, 0x9e3779b1)) | 0;
      x = Math.imul(x ^ (x >>> 16), 0x85ebca6b); x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35); x ^= x >>> 16;
      x ^= h2;
      x = Math.imul(x ^ (x >>> 16), 0x85ebca6b); x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35); x ^= x >>> 16;
      d8[i] = x >>> 24;
    }
    kept.set(code, d8);
  }
  return d8;
}

/**
 * readLight for a bound key: for each orientation the cells are put in the picture's own order, the
 * signature is read from them, and the cells are held against the lattice the key has for that
 * signature (and for the other readings of its doubtful digits). What a cell is at this gain (its
 * share of its block, cos and sin of its place) is worked out once and moved about for each orientation.
 */
function readBound(m: Float64Array, key: LightKey, gain = 1): { score: number; orientation: number; cells: number } {
  const { K, step } = key;
  const n2 = K * K, k = (2 * Math.PI) / step, per = K / BLOCKS;
  const plan = boundPlan(K);
  const { share, cos, sin, c, s, blocks, digits, read, sign, margin, doubts } = plan;
  for (let i = 0; i < n2; i++) if (m[i]! !== m[i]!) return { score: 0, orientation: 0, cells: 0 };
  let cells = 0;
  for (let i = 0; i < n2; i++) {
    const v = m[i]! * gain;
    share[i] = v / (per * per);
    if (key.spare && v >= PAPER * gain) { cos[i] = 0; sin[i] = 0; continue; }
    cos[i] = Math.cos(k * v); sin[i] = Math.sin(k * v); cells++;
  }
  if (cells < 24) return { score: 0, orientation: 0, cells };
  // With the compiled kernel the frame is read there whole: every orientation, its signature and
  // every reading of its doubtful digits.
  const kernel = n2 % 4 === 0 ? pixelKernel() : null;
  const room = kernel && boundRoom(kernel, K);
  if (kernel && room) {
    const buffer = kernel.memory.buffer;
    new Float64Array(buffer, room.share, n2).set(share); new Float64Array(buffer, room.cos, n2).set(cos); new Float64Array(buffer, room.sin, n2).set(sin);
    new Uint32Array(buffer, room.key, 4).set(key.bound!);
    const best = kernel.bounds(room.share, room.cos, room.sin, K, room.from, room.block, room.key, room.cs, room.turns, room.orientation);
    return { score: Math.sqrt(best / (cells / 2)), orientation: new Int32Array(kernel.memory.buffer, room.orientation, 1)[0]!, cells };
  }
  let best = 0, bestO = 0;
  for (let o = 0; o < ORIENTATIONS; o++) {
    const from = plan.from[o]!;
    // signature(), from the shares: the blocks summed in the picture's own order of cells.
    blocks.fill(0);
    for (let i = 0; i < n2; i++) { const f = from[i]!; blocks[plan.block[i]!]! += share[f]!; c[i] = cos[f]!; s[i] = sin[f]!; }
    let doubtful = 0;
    for (let n = 0; n < digits.length; n++) {
      const d = blocks[PAIRS[2 * n]!]! - blocks[PAIRS[2 * n + 1]!]!;
      digits[n] = d > DIFFER ? 1 : d < -DIFFER ? -1 : 0;
      sign[n] = d >= 0 ? 1 : -1;
      margin[n] = Math.abs(Math.abs(d) - DIFFER);
      // The doubtful digits, the nearest to its threshold first (of equals, the first).
      if (margin[n]! < DOUBT) {
        let at = doubtful++;
        for (; at > 0 && margin[doubts[at - 1]!]! > margin[n]!; at--) doubts[at] = doubts[at - 1]!;
        doubts[at] = n;
      }
    }
    doubtful = Math.min(doubtful, MAX_DOUBTS);
    read.set(digits);
    for (let v = 0; v < 1 << doubtful; v++) {
      // The digit's sign when it is not nought is not kept by the three-way digit: both are tried through the block order.
      for (let b = 0; b < doubtful; b++) read[doubts[b]!] = (v >> b) & 1 ? otherReading(digits[doubts[b]!]!, sign[doubts[b]!]!) : digits[doubts[b]!]!;
      const d8 = ditherOf(key.bound!, read, n2);
      let re = 0, im = 0;
      for (let i = 0; i < n2; i++) { const dc = COS256[d8[i]!]!, ds = SIN256[d8[i]!]!; re += c[i]! * dc + s[i]! * ds; im += s[i]! * dc - c[i]! * ds; }
      const z = re * re + im * im;
      if (z > best) { best = z; bestO = o; }
    }
  }
  return { score: Math.sqrt(best / (cells / 2)), orientation: bestO, cells };
}

/** Cell means of a frame from the (K+1)^2 corners of its cells; a cell reaching outside the copy is NaN. cols: only the first so many columns. */
function frameMeans(s: Float64Array, w: number, h: number, K: number, f: Frame, out: Float64Array, corners: Float64Array, cols = K): void {
  const cw = (f.x1 - f.x0) / K, ch = (f.y1 - f.y0) / K;
  for (let j = 0; j <= K; j++) for (let i = 0; i <= cols; i++) corners[j * (K + 1) + i] = at(s, w, h, f.x0 + i * cw, f.y0 + j * ch);
  const area = cw * ch;
  for (let j = 0; j < K; j++) {
    const inY = f.y0 + j * ch >= -1e-6 && f.y0 + (j + 1) * ch <= h + 1e-6;
    for (let i = 0; i < K; i++) {
      const inside = i < cols && inY && f.x0 + i * cw >= -1e-6 && f.x0 + (i + 1) * cw <= w + 1e-6;
      const p = j * (K + 1) + i;
      out[j * K + i] = inside ? (corners[p + K + 2]! - corners[p + K + 1]! - corners[p + 1]! + corners[p]!) / area : Number.NaN;
    }
  }
}

interface Border { at: number; run: number; /** steps[b]: how many of the first b pixels along it step. */ steps: Int32Array }

/** A picture's brightness in the compiled kernel's memory, and the room the kernel's borders() works in. */
interface Held { kernel: PixelKernel; y: number; run: number; mag: number; state: number; sums: number }

/**
 * Straight edges that run far along a boundary between two columns (or rows): the longest stretch
 * along which brightness steps across it by two levels or more (gaps of two pixels forgiven). The
 * border of a picture set in a page is such a stretch as long as the picture; texture steps for a
 * few pixels at a time. The longest few; of close neighbours of like length the one with the larger step.
 */
function borders(y: Float32Array, w: number, h: number, vertical: boolean, count: number, lag = 1, held?: Held): Border[] {
  const n = vertical ? w : h, m = vertical ? h : w;
  let run = new Float32Array(n + 1), mag = new Float32Array(n + 1);
  const stride = vertical ? w : 1, back = (vertical ? 1 : w) * lag;
  if (held) {
    // The stretches are found by the kernel, in the picture as it lies in its memory.
    held.kernel.borders(held.y, w, h, vertical ? 1 : 0, lag, held.run, held.mag, held.state, held.sums);
    run = new Float32Array(held.kernel.memory.buffer, held.run, n + 1); mag = new Float32Array(held.kernel.memory.buffer, held.mag, n + 1);
  } else if (vertical) {
    // Every boundary between columns at once, a row of the picture at a time: the same stretches, read in the order the picture lies in memory.
    const best = new Int32Array(n + 1), length = new Int32Array(n + 1), gap = new Int32Array(n + 1), sum = new Float64Array(n + 1), bestMag = new Float64Array(n + 1);
    for (let b = 0, row = 0; b < m; b++, row += w) for (let a = lag; a <= n - lag; a++) {
      const d = Math.abs(y[row + a]! - y[row + a - lag]!);
      if (d >= 2) {
        const l = length[a]! + gap[a]! + 1;
        length[a] = l; gap[a] = 0; sum[a]! += d;
        if (l > best[a]!) { best[a] = l; bestMag[a] = sum[a]!; }
      } else if (length[a] && gap[a]! < 2) gap[a]!++;
      else if (length[a]) { length[a] = 0; sum[a] = 0; gap[a] = 0; }
    }
    for (let a = lag; a <= n - lag; a++) { run[a] = best[a]!; mag[a] = bestMag[a]!; }
  } else for (let a = lag; a <= n - lag; a++) {
    let best = 0, bestMag = 0, length = 0, sum = 0, gap = 0;
    for (let b = 0, p = a * w; b < m; b++, p++) {
      const d = Math.abs(y[p]! - y[p - back]!);
      if (d >= 2) { length += gap + 1; gap = 0; sum += d; if (length > best) { best = length; bestMag = sum; } }
      else if (length && gap < 2) gap++;
      else { length = 0; sum = 0; gap = 0; }
    }
    run[a] = best; mag[a] = bestMag;
  }
  const lines: Array<[number, number]> = [];
  const reach = lag > 1 ? lag + 1 : 2;
  for (let a = lag; a <= n - lag; a++) {
    if (run[a]! < 40) continue;
    let top = true;
    for (let k = -reach; k <= reach && top; k++) if (k && a + k > 0 && a + k < n && run[a + k]! >= 0.8 * run[a]! && (mag[a + k]! > mag[a]! || (mag[a + k] === mag[a] && k < 0))) top = false;
    if (top) lines.push([run[a]!, a]);
  }
  lines.sort((p, q) => q[0] - p[0]);
  return lines.slice(0, count).map(([r, a]) => {
    const steps = new Int32Array(m + 1);
    let p = vertical ? a : a * w;
    for (let b = 0; b < m; b++, p += stride) steps[b + 1] = steps[b]! + (Math.abs(y[p]! - y[p - back]!) >= 2 ? 1 : 0);
    return { at: a, run: r, steps };
  });
}

/** Means of four pixels onward along rows (or columns): a border a codec has softened into a ramp still steps between two such means. */
function fours(y: Float32Array, w: number, h: number, alongRows: boolean): Float32Array {
  const out = new Float32Array(y.length);
  const stride = alongRows ? 1 : w, n = alongRows ? w : h;
  // Row by row either way; the last three of a line take its end again.
  for (let j = 0, p = 0; j < h; j++) for (let i = 0; i < w; i++, p++) {
    const a = alongRows ? i : j;
    if (a + 3 < n) { out[p] = (y[p]! + y[p + stride]! + y[p + 2 * stride]! + y[p + 3 * stride]!) / 4; continue; }
    let sum = 0;
    for (let k = 0; k < 4; k++) sum += y[p + (Math.min(n - 1, a + k) - a) * stride]!;
    out[p] = sum / 4;
  }
  return out;
}

/** The share of a border between two places along it that steps; the copy's own edge (no table) counts as a border. */
function covered(b: Border | null, from: number, to: number): number {
  if (!b) return 1;
  const a = Math.max(0, Math.round(from)), z = Math.min(b.steps.length - 1, Math.round(to));
  return z > a ? (b.steps[z]! - b.steps[a]!) / (z - a) : 0;
}

export interface LightReading { score: number; frame: Frame; orientation: number; cells: number; frames: number; by: "frame" | "tile"; /** What the copy's brightness was multiplied by to be read, when not one. */ gain?: number }

/** A change of contrast is looked for between these, as what brings the copy's brightness back: in steps a lattice of step 3 still reads across the whole range of brightness. */
const GAIN_LOW = 0.8;
const GAIN_HIGH = 1.25;
const GAIN_STEP = 0.004;

const LINES = 24;
const COVER = 0.6;
/** How many rectangles and how many rectangles open to the right are read at most. */
const RECTANGLES = 250;
const OPEN = 8;

/** A copy as the lattices read it: its brightness and the summed-area table of it. Made once, it serves every reading of the copy. */
export interface Seen { y: Float32Array; s: Float64Array }

export function seenOf(image: RgbaImage): Seen {
  const y = luma(image);
  return { y, s: integral(y, image.width, image.height) };
}

/**
 * Blind reading of a copy. The lattice lives on the picture's frame, so the frame has to be found:
 * the copy as it is (whole pictures at any size, stretched, mirrored, turned by quarters); then every
 * rectangle whose four sides are long straight edges of the copy (a picture set in a page); then such
 * a rectangle that runs off the right edge of the copy, three sides seen (its true width is searched).
 */
export function detectLight(image: RgbaImage, key: LightKey, enough = Infinity, cuts = true, first: Frame[] = [], seen: Seen = seenOf(image), frameOnly = false): LightReading {
  const { width: w, height: h } = image;
  const { K } = key;
  const { y, s } = seen;
  const m = new Float64Array(K * K), corners = new Float64Array((K + 1) * (K + 1));
  let best: LightReading = { score: 0, frame: { x0: 0, y0: 0, x1: w, y1: h }, orientation: 0, cells: 0, frames: 0, by: "frame" };
  let frames = 0;
  const tryFrame = (f: Frame, cols = K): number => {
    frameMeans(s, w, h, K, f, m, corners, cols);
    const r = readLight(m, key);
    frames++;
    if (cols === K && r.score > best.score) best = { score: r.score, frame: { ...f }, orientation: r.orientation, cells: r.cells, frames: 0, by: "frame" };
    return r.score;
  };
  tryFrame(best.frame);
  // Frames the caller has reason to expect, each side moved a little: they are known to a pixel or so.
  for (const f of first) {
    let top: Frame = f, topScore = tryFrame(f);
    for (let pass = 0; pass < 2 && topScore >= 4; pass++) for (const side of ["x0", "y0", "x1", "y1"] as const) {
      const from = top[side];
      for (let d = -2; d <= 2; d += 0.5) { if (!d) continue; const g = { ...top, [side]: from + d }; const z = tryFrame(g); if (z > topScore) { topScore = z; top = g; } }
    }
  }
  // The copy's own frame (and the ones the caller expects) only: what a copy read as it is is found by.
  if (frameOnly) { best.frames = frames; return best; }
  if (best.score < enough && w >= 96 && h >= 96) {
    const edge = (at: number): { at: number; b: Border | null } => ({ at, b: null });
    // With the kernel the brightness is put in its memory, and the means of four are made and kept there.
    let held: Held | undefined, four = 0;
    const kernel = w * h <= KERNEL_MOST ? pixelKernel() : null;
    if (kernel) {
      kernel.reset();
      const most = Math.max(w, h) + 1;
      const at = { kernel, y: kernel.alloc(4 * w * h), run: kernel.alloc(4 * most), mag: kernel.alloc(4 * most), state: kernel.alloc(12 * most), sums: kernel.alloc(16 * most) };
      four = kernel.alloc(4 * w * h);
      if (at.y && at.run && at.mag && at.state && at.sums && four) { new Float32Array(kernel.memory.buffer, at.y, w * h).set(y); held = at; }
    }
    const lines = (vertical: boolean): Array<{ at: number; b: Border | null }> => {
      const sharp = borders(y, w, h, vertical, LINES, 1, held);
      if (held) held.kernel.fours(held.y, w, h, vertical ? 1 : 0, four);
      const means = held ? new Float32Array(held.kernel.memory.buffer, four, w * h) : fours(y, w, h, vertical);
      const soft = borders(means, w, h, vertical, LINES >> 1, 4, held && { ...held, y: four }).filter((s) => sharp.every((b) => Math.abs(b.at - s.at) > 3 || b.run < 0.8 * s.run));
      return [edge(0), ...sharp, ...soft, edge(vertical ? w : h)].map((b) => ("steps" in b ? { at: b.at, b } : b)).sort((p, q) => p.at - q.at);
    };
    const xs = lines(true), ys = lines(false);
    const X = xs.length, Y = ys.length;
    // How far each horizontal line is a border between two of the vertical ones, worked out once for every rectangle that has it for a side.
    const along = new Float64Array(Y * X * X), down = new Float64Array(X);
    for (let c = 0; c < Y; c++) for (let a = 0; a < X - 1; a++) for (let b = a + 1; b < X; b++) along[(c * X + a) * X + b] = covered(ys[c]!.b, xs[a]!.at, xs[b]!.at);
    // Rectangles whose four sides are borders, the best bordered first: of those found, the RECTANGLES
    // with the most of their sides covered are kept as they are found (a heap, the least of them on top).
    const kept = new Float64Array(RECTANGLES), which = new Int32Array(RECTANGLES), came = new Int32Array(RECTANGLES);
    let rectangles = 0, found = 0;
    const under = (i: number, j: number): boolean => kept[i]! < kept[j]! || (kept[i] === kept[j] && came[i]! > came[j]!);
    const sink = (i: number): void => {
      for (;;) {
        let least = i;
        const l = 2 * i + 1, r = l + 1;
        if (l < rectangles && under(l, least)) least = l;
        if (r < rectangles && under(r, least)) least = r;
        if (least === i) return;
        const k = kept[i]!, v = which[i]!, s = came[i]!;
        kept[i] = kept[least]!; which[i] = which[least]!; came[i] = came[least]!;
        kept[least] = k; which[least] = v; came[least] = s;
        i = least;
      }
    };
    const open: Array<{ cover: number; f: Frame }> = [];
    for (let c = 0; c < Y; c++) for (let d = c + 1; d < Y; d++) {
      const y0 = ys[c]!, y1 = ys[d]!;
      if (y1.at - y0.at < 64) continue;
      for (let a = 0; a < X; a++) down[a] = covered(xs[a]!.b, y0.at, y1.at);
      for (let a = 0; a < X - 1; a++) {
        const x0 = xs[a]!;
        const left = down[a]!;
        if (left < COVER) continue;
        for (let b = a + 1; b < X; b++) {
          const x1 = xs[b]!;
          if (x1.at - x0.at < 64 || (!x0.b && !x1.b && !y0.b && !y1.b)) continue;
          let cover = left;
          const right = down[b]!, top = along[(c * X + a) * X + b]!, bottom = along[(d * X + a) * X + b]!;
          if (right < cover) cover = right;
          if (top < cover) cover = top;
          if (bottom < cover) cover = bottom;
          if (cover < COVER) continue;
          cover = cover + (x0.b ? 0 : -0.001) + (x1.b ? 0 : -0.001);
          const nth = found++;
          if (rectangles < RECTANGLES) {
            // A new leaf, moved up while it is less than the one above it.
            let i = rectangles++;
            kept[i] = cover; which[i] = ((c * Y + d) * X + a) * X + b; came[i] = nth;
            while (i > 0) {
              const up = (i - 1) >> 1;
              if (!under(i, up)) break;
              const k = kept[i]!, v = which[i]!, s = came[i]!;
              kept[i] = kept[up]!; which[i] = which[up]!; came[i] = came[up]!;
              kept[up] = k; which[up] = v; came[up] = s;
              i = up;
            }
          } else if (cover > kept[0]!) {
            // Better than the least of those kept (one as good that came later is not): in its place.
            kept[0] = cover; which[0] = ((c * Y + d) * X + a) * X + b; came[0] = nth;
            sink(0);
          }
        }
        // Off the right edge: left, top and bottom are seen, the width is not. A signature needs the whole frame: a bound key does not look.
        if (!key.bound && w - x0.at >= 96 && (x0.b || y0.b || y1.b)) {
          const cover = Math.min(left, covered(y0.b, x0.at, w), covered(y1.b, x0.at, w));
          if (cover >= COVER) open.push({ cover, f: { x0: x0.at, y0: y0.at, x1: w, y1: y1.at } });
        }
      }
    }
    // The best first; of equals, the one found first.
    const order = Array.from({ length: rectangles }, (_, i) => i).sort((p, q) => kept[q]! - kept[p]! || came[p]! - came[q]!);
    for (const i of order) {
      let v = which[i]!;
      const b = v % X; v = (v - b) / X;
      const a = v % X; v = (v - a) / X;
      tryFrame({ x0: xs[a]!.at, y0: ys[(v - (v % Y)) / Y]!.at, x1: xs[b]!.at, y1: ys[v % Y]!.at });
      if (best.score >= enough) break;
    }
    // A soft border is found a pixel or two from where it is: the best rectangle, each side moved a little.
    if (best.score >= 4.5 && best.score < enough && best.by === "frame") {
      for (let pass = 0; pass < 2; pass++) for (const side of ["x0", "y0", "x1", "y1"] as const) {
        const from = best.frame[side];
        for (let d = -2; d <= 2; d += 0.5) if (d) tryFrame({ ...best.frame, [side]: from + d });
      }
    }
    open.sort((p, q) => q.cover - p.cover);
    const coarse = Math.max(4, K >> 2);
    for (const { f } of open.slice(0, OPEN)) {
      if (best.score >= enough) break;
      const seen = w - f.x0;
      let top = 0, topW = 0;
      // The first columns of cells forgive an error of the width three or four times over: a coarse pass on them.
      for (let width = seen + 1; width <= seen * 3; width += 2.5) {
        const z = tryFrame({ x0: f.x0, y0: f.y0, x1: f.x0 + width, y1: f.y1 }, coarse);
        if (z > top) { top = z; topW = width; }
      }
      if (top < 4.5) continue;
      for (let width = topW - 3; width <= topW + 3; width += 0.25) tryFrame({ x0: f.x0, y0: f.y0, x1: f.x0 + width, y1: f.y1 });
    }
  }
  // A change of contrast scales the brightness axis and takes every cell off its lattice. The
  // lattice is known and only the scale is not: it is searched, on the copy's own frame and on
  // the frames the caller expects (a frame found in a page was found by a reading that needs the scale).
  if (best.score < enough) {
    for (const f of [{ x0: 0, y0: 0, x1: w, y1: h }, ...first]) {
      frameMeans(s, w, h, K, f, m, corners);
      let top = 0, topGain = 1, topO = 0, topCells = 0;
      const tryGain = (g: number): void => { const r = readLight(m, key, g); frames++; if (r.score > top) { top = r.score; topGain = g; topO = r.orientation; topCells = r.cells; } };
      for (let g = GAIN_LOW; g <= GAIN_HIGH + 1e-9; g += GAIN_STEP) if (Math.abs(g - 1) > GAIN_STEP / 2) tryGain(g);
      const coarse = topGain;
      if (top >= 4.5) for (let d = -GAIN_STEP; d <= GAIN_STEP; d += GAIN_STEP / 8) if (d) tryGain(coarse + d);
      if (top > best.score) best = { score: top, frame: { ...f }, orientation: topO, cells: topCells, frames: 0, by: "frame", gain: topGain };
    }
  }
  if (cuts && best.score < enough && key.tile) {
    const t = readTile(s, w, h, key.tile, key.spare);
    if (t.score > best.score) best = { score: t.score, frame: { x0: t.x, y0: t.y, x1: w, y1: h }, orientation: t.orientation, cells: t.cells, frames: 0, by: "tile" };
  }
  best.frames = frames;
  return best;
}

/** cos and sin of -2 pi k / P for k under P / 2, by P: numbers of the transform alone. */
const TURNS = new Map<number, { cos: Float64Array; sin: Float64Array }>();

/** In-place transform of P x P complex values (P a power of two), rows then columns. */
function transform(re: Float64Array, im: Float64Array, P: number): void {
  let turns = TURNS.get(P);
  if (!turns) {
    turns = { cos: Float64Array.from({ length: P >> 1 }, (_, k) => Math.cos((-2 * Math.PI * k) / P)), sin: Float64Array.from({ length: P >> 1 }, (_, k) => Math.sin((-2 * Math.PI * k) / P)) };
    TURNS.set(P, turns);
  }
  const { cos, sin } = turns;
  const line = (offset: number, stride: number): void => {
    for (let i = 1, j = 0; i < P; i++) {
      let bit = P >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        const a = offset + i * stride, b = offset + j * stride;
        const tr = re[a]!; re[a] = re[b]!; re[b] = tr;
        const ti = im[a]!; im[a] = im[b]!; im[b] = ti;
      }
    }
    for (let size = 2; size <= P; size <<= 1) {
      const half = size >> 1, every = P / size;
      for (let start = 0; start < P; start += size) for (let k = 0; k < half; k++) {
        const wr = cos[k * every]!, wi = sin[k * every]!;
        const a = offset + (start + k) * stride, b = a + half * stride;
        const xr = re[b]! * wr - im[b]! * wi, xi = re[b]! * wi + im[b]! * wr;
        re[b] = re[a]! - xr; im[b] = im[a]! - xi;
        re[a] = re[a]! + xr; im[a] = im[a]! + xi;
      }
    }
  };
  for (let r = 0; r < P; r++) line(r * P, 1);
  for (let col = 0; col < P; col++) line(col, P);
}

export interface TileReading { score: number; x: number; y: number; orientation: number; cells: number; scale: number }

/**
 * The sizes a cut is tried at, as shares of the size the picture was marked at: as it was, and the
 * round reductions and enlargements people make. A size between them is not read.
 */
export const CUT_SCALES: readonly number[] = [1, 0.5, 0.75, 2 / 3, 2, 0.25];

/** cos and sin, in pairs, of a mean's place on a lattice of this step, to a 64th of a grey level. */
const WAVES = new Map<number, Float32Array>();
function waveOf(step: number): Float32Array {
  let wave = WAVES.get(step);
  if (!wave) {
    const k = (2 * Math.PI) / step;
    wave = new Float32Array(2 * (256 * 64 + 1));
    for (let i = 0; i <= 256 * 64; i++) { wave[2 * i] = Math.cos((k * i) / 64); wave[2 * i + 1] = Math.sin((k * i) / 64); }
    WAVES.set(step, wave);
  }
  return wave;
}

/**
 * What a key's lattice for cuts is read with, made once. The sums over the classes of cells are
 * kept where the transform wants them, rows and columns in bit-reversed order, so that it has
 * nothing to put in order first; the key's spectra are kept in that order too.
 */
interface CutsPlan {
  /** Where the class of row r and column c is kept (index r * P + c). Its own inverse; the first P are the order of one row. */
  place: Int32Array;
  /** Per orientation and place: the key's spectrum at the frequency kept there, as re, im, im, -re. */
  held: Float64Array;
  /** cos and sin of -2 pi k / P for k under P / 2, in pairs. */
  turns: Float64Array;
}
const cutsPlans = new WeakMap<TileKey, CutsPlan>();
function cutsPlan(tile: TileKey): CutsPlan {
  let plan = cutsPlans.get(tile);
  if (plan) return plan;
  const { P } = tile, n2 = P * P;
  const rev = new Int32Array(P);
  for (let i = 1, j = 0; i < P; i++) {
    let bit = P >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    rev[i] = j;
  }
  const place = new Int32Array(n2);
  for (let r = 0; r < P; r++) for (let c = 0; c < P; c++) place[r * P + c] = rev[r]! * P + rev[c]!;
  const held = new Float64Array(ORIENTATIONS * 4 * n2);
  for (let o = 0; o < ORIENTATIONS; o++) {
    const { re, im } = tile.spectra[o]!;
    for (let d = 0, e = o * 4 * n2; d < n2; d++, e += 4) { const k = place[d]!; held[e] = re[k]!; held[e + 1] = im[k]!; held[e + 2] = im[k]!; held[e + 3] = -re[k]!; }
  }
  const turns = new Float64Array(P);
  for (let k = 0; k < P >> 1; k++) { turns[2 * k] = Math.cos((-2 * Math.PI * k) / P); turns[2 * k + 1] = Math.sin((-2 * Math.PI * k) / P); }
  plan = { place, held, turns };
  cutsPlans.set(tile, plan);
  return plan;
}

/**
 * transform() for P x P complex values kept in pairs, their rows and columns in bit-reversed
 * order: the same sums and products, value for value, with nothing to put in order and no
 * product where the turn is one.
 */
function turned(x: Float64Array, P: number, turns: Float64Array): void {
  for (let pass = 0; pass < 2; pass++) {
    // Along the rows, then along the columns: from one value of a line to the next, and from line to line.
    const inner = pass ? 2 * P : 2, outer = pass ? 2 : 2 * P;
    for (let size = 2; size <= P; size <<= 1) {
      const half = size >> 1, every = P / size;
      for (let start = 0; start < P; start += size) for (let k = 0; k < half; k++) {
        let a = (start + k) * inner, b = a + half * inner;
        if (k === 0) {
          for (let line = 0; line < P; line++, a += outer, b += outer) {
            const br = x[b]!, bi = x[b + 1]!;
            x[b] = x[a]! - br; x[b + 1] = x[a + 1]! - bi;
            x[a] = x[a]! + br; x[a + 1] = x[a + 1]! + bi;
          }
          continue;
        }
        const wr = turns[2 * k * every]!, wi = turns[2 * k * every + 1]!;
        for (let line = 0; line < P; line++, a += outer, b += outer) {
          const br = x[b]!, bi = x[b + 1]!;
          const xr = br * wr - bi * wi, xi = br * wi + bi * wr;
          x[b] = x[a]! - xr; x[b + 1] = x[a + 1]! - xi;
          x[a] = x[a]! + xr; x[a + 1] = x[a + 1]! + xi;
        }
      }
    }
  }
}

/**
 * One axis of the corners of the cells at one size. Every start within a cell, and every cell from
 * it, has its corners at start + i cells: all of them, in order, are one row of points (the corner
 * of cell i from start q is point q + i * starts), and cell m lies between point m and point
 * m + starts. Where each point lies in the summed-area table is worked out once.
 */
interface Axis {
  /** Starts within a cell. */
  starts: number;
  /** Cells from each start. */
  count: Int32Array;
  /** Cells of all starts together: point m begins a cell for m under this. */
  cells: number;
  /** The table's row or column at or before each point, and how far past it the point lies. */
  at: Int32Array;
  part: Float64Array;
}

function axisOf(length: number, cell: number, scale: number, whole: boolean, starts = Math.ceil(cell)): Axis {
  const c = cell * scale, apart = c / starts;
  const count = new Int32Array(starts);
  let cells = 0;
  for (let q = 0; q < starts; q++) { count[q] = Math.floor((length - q * apart) / c + 1e-9); cells += count[q]!; }
  // The first start has the most cells, and no start two fewer: the cells of all starts are the points under cells.
  const at = new Int32Array(starts * (count[0]! + 1)), part = new Float64Array(at.length);
  for (let q = 0; q < starts; q++) for (let i = 0; i <= count[q]!; i++) {
    let x = q * apart + i * c;
    // The picture as it was marked: the corners are entries of the table. Else as at() reads between them.
    if (whole) { at[q + i * starts] = x; continue; }
    x = x < 0 ? 0 : x > length ? length : x;
    const x0 = Math.min(length - 1, Math.floor(x));
    at[q + i * starts] = x0; part[q + i * starts] = x - x0;
  }
  return { starts, count, cells, at, part };
}

/** The best reading so far, as the kernel and the script both keep it: score, start along x and along y (in starts), orientation, cells. */
type Found = Float64Array;

/** Past this many pixels the script does the work: the kernel's memory, once grown, stays grown. */
const KERNEL_MOST = 16_000_000;

/**
 * The most starts a side the lattice for cuts is read at: one a pixel of a 32-pixel cell. A cell's
 * mean moves with the picture's own edges as much as with the lattice: one pixel off, a piece with
 * hard edges reads as noise (measured: 13.3 at its start, 5.1 a pixel off).
 */
const MOST_STARTS = 32;

/** The table, the waves and the key's plan in the kernel's memory, for a key the kernel reads (sixteen classes a side). Null when it cannot hold them. */
function cutsInKernel(s: Float64Array, wave: Float32Array, plan: CutsPlan): { kernel: PixelKernel; s: number; wave: number; held: number; turns: number; place: number; found: number } | null {
  const kernel = pixelKernel();
  if (!kernel) return null;
  kernel.reset();
  const at = { kernel, s: kernel.alloc(8 * s.length), wave: kernel.alloc(4 * wave.length), held: kernel.alloc(8 * plan.held.length), turns: kernel.alloc(8 * plan.turns.length), place: kernel.alloc(4 * plan.place.length), found: kernel.alloc(8 * 5) };
  if (!at.s || !at.wave || !at.held || !at.turns || !at.place || !at.found) return null;
  const buffer = kernel.memory.buffer;
  new Float64Array(buffer, at.s, s.length).set(s);
  new Float32Array(buffer, at.wave, wave.length).set(wave);
  new Float64Array(buffer, at.held, plan.held.length).set(plan.held);
  new Float64Array(buffer, at.turns, plan.turns.length).set(plan.turns);
  new Int32Array(buffer, at.place, plan.place.length).set(plan.place);
  return at;
}

/**
 * Reads the tile lattice from a cut: a piece of the picture, the frame gone. The cells are of a
 * known size in the picture as it was marked, so where they begin is not known, and the size only
 * if the piece was not made larger or smaller: every start within one cell, at each of `scales`,
 * and for each every shift of the repeating offsets (all at once, by a transform) and the eight
 * orientations. The score is |sum over the P x P classes of cells| against what a key that is not
 * the picture's gives for the same classes.
 *
 * The starts along x share their rows: the corners of all their cells along one row of the table
 * are worked out together, and each cell's mean goes to the sums of its own start. The compiled
 * kernel (native/kernel.c, cuts) runs one size; the script below it does the same sums in the same order.
 */
export function readTile(s: Float64Array, w: number, h: number, tile: TileKey, spare = false, scales: readonly number[] = [1], enough = Infinity, most = MOST_STARTS): TileReading {
  const { cell, P } = tile;
  const W = w + 1, n2 = P * P, paper = spare ? PAPER : Infinity;
  const best: TileReading = { score: 0, x: 0, y: 0, orientation: 0, cells: 0, scale: 1 };
  const wave = waveOf(tile.step), plan = cutsPlan(tile);
  const { place, held, turns } = plan;
  const found: Found = new Float64Array(5);
  let compiled: ReturnType<typeof cutsInKernel> | undefined;
  let sums: Float64Array | undefined, out: Int32Array | undefined;
  const a = new Float64Array(2 * n2), g = new Float64Array(2 * n2);
  // One size, at `count` starts a side.
  const pass = (scale: number, count: number): void => {
    const c = cell * scale;
    const whole = Number.isInteger(c) && scale === 1 && Number.isInteger(c / count);
    const xs = axisOf(w, cell, scale, whole, count), ys = axisOf(h, cell, scale, whole, count);
    const starts = xs.starts, nx = xs.cells, area = c * c, before = found[0]!, apart = c / starts;
    const rowsOf = Array.from({ length: starts }, (_, q) => q);
    if (compiled === undefined) compiled = P === 16 && w * h <= KERNEL_MOST ? cutsInKernel(s, wave, plan) : null;
    let done = false;
    if (compiled) {
      const { kernel } = compiled;
      const xa = kernel.alloc(4 * xs.at.length), xf = kernel.alloc(8 * xs.part.length), ya = kernel.alloc(4 * ys.at.length), yf = kernel.alloc(8 * ys.part.length), cols = kernel.alloc(4 * starts), rows = kernel.alloc(4 * starts);
      if (xa && xf && ya && yf && cols && rows) {
        const buffer = kernel.memory.buffer;
        new Int32Array(buffer, xa, xs.at.length).set(xs.at); new Float64Array(buffer, xf, xs.part.length).set(xs.part);
        new Int32Array(buffer, ya, ys.at.length).set(ys.at); new Float64Array(buffer, yf, ys.part.length).set(ys.part);
        new Int32Array(buffer, cols, starts).set(xs.count); new Int32Array(buffer, rows, starts).set(ys.count);
        new Float64Array(buffer, compiled.found, 5).set(found);
        done = true;
        // A row of starts a call: the kernel is compiled well only once it has been called a few times.
        for (const qy of rowsOf) if (done && ys.count[qy]! * xs.count[0]! >= 48) done = kernel.cuts(compiled.s, W, xa, xf, ya, yf, cols, rows, starts, qy, nx, area, paper, whole ? 1 : 0, compiled.wave, compiled.held, compiled.turns, compiled.place, compiled.found) !== 0;
        if (done) found.set(new Float64Array(kernel.memory.buffer, compiled.found, 5));
      }
      if (!done) compiled = null;
    }
    if (!done) {
      // Per class, in rows: the sum of every start, side by side; and the cells of each start left out as paper.
      if (!sums || sums.length !== 2 * n2 * starts) { sums = new Float64Array(2 * n2 * starts); out = new Int32Array(starts); }
      // Two rows of points: the corners above and below one row of cells. At the size the picture was marked at they are rows of the table itself.
      let above = whole ? s : new Float64Array(nx + starts), below = whole ? s : new Float64Array(nx + starts);
      const points = (out: Float64Array, n: number): void => {
        const row = ys.at[n]! * W, fy = ys.part[n]!;
        for (let m = 0; m < nx + starts; m++) {
          const p = row + xs.at[m]!, fx = xs.part[m]!;
          const p00 = s[p]!, p01 = s[p + 1]!, p10 = s[p + W]!, p11 = s[p + W + 1]!;
          out[m] = p00 + (p01 - p00) * fx + (p10 - p00) * fy + (p00 - p01 - p10 + p11) * fx * fy;
        }
      };
      for (const qy of rowsOf) {
        const rows = ys.count[qy]!;
        if (rows * xs.count[0]! < 48) continue;
        sums.fill(0); out!.fill(0);
        let top = 0, bottom = 0;
        if (whole) top = ys.at[qy]! * W; else points(above, qy);
        for (let j = 0; j < rows; j++) {
          if (whole) bottom = ys.at[qy + starts * (j + 1)]! * W;
          else points(below, qy + starts * (j + 1));
          for (let i = 0, m = 0; m < nx; i++) {
            const slot = 2 * ((j % P) * P + (i % P)) * starts, end = Math.min(starts, nx - m);
            for (let q = 0; q < end; q++, m++) {
              const mean = (below[bottom + m + starts]! - below[bottom + m]! - above[top + m + starts]! + above[top + m]!) / area;
              if (mean >= paper) { out![q]!++; continue; }
              const at64 = mean <= 0 ? 0 : (mean * 64 + 0.5) | 0;
              sums[slot + 2 * q]! += wave[2 * at64]!; sums[slot + 2 * q + 1]! += wave[2 * at64 + 1]!;
            }
          }
          if (whole) top = bottom; else { const t = above; above = below; below = t; }
        }
        for (let qx = 0; qx < starts; qx++) {
          const n = rows * xs.count[qx]! - out![qx]!;
          if (rows * xs.count[qx]! < 48 || n < 48) continue;
          let energy = 0;
          for (let i = 0, q = 2 * qx; i < n2; i++, q += 2 * starts) {
            const re = sums[q]!, im = sums[q + 1]!, p = 2 * place[i]!;
            energy += re * re + im * im;
            a[p] = re; a[p + 1] = im;
          }
          turned(a, P, turns);
          for (let o = 0; o < ORIENTATIONS; o++) {
            // conj(F(A)) F(E): the transform of sum over cells of conj(A) E shifted, for every shift at once.
            for (let d = 0, e = o * 4 * n2; d < n2; d++, e += 4) {
              const k = 2 * place[d]!, ar = a[k]!, ai = a[k + 1]!, er = held[e]!, ei = held[e + 1]!;
              g[2 * d] = ar * er + ai * ei; g[2 * d + 1] = ar * ei - ai * er;
            }
            turned(g, P, turns);
            let most = 0;
            for (let i = 0; i < 2 * n2; i += 2) { const p = g[i]! * g[i]! + g[i + 1]! * g[i + 1]!; if (p > most) most = p; }
            // The second transform is not scaled back: P * P times the sum.
            const z = Math.sqrt(most / (n2 * n2) / (energy / 2));
            if (z > found[0]!) { found[0] = z; found[1] = qx; found[2] = qy; found[3] = o; found[4] = n; }
          }
        }
      }
    }
    if (found[0]! > before) { best.score = found[0]!; best.x = found[1]! * apart; best.y = found[2]! * apart; best.orientation = found[3]!; best.cells = found[4]!; best.scale = scale; }
  };
  // Two starts a pixel of the copy, and no more than one a pixel of the cell as it was marked: a
  // reduced copy's cells begin anywhere between its pixels, and half a pixel off they still read.
  for (const scale of scales) {
    const c = cell * scale;
    if (c < 6 || Math.floor(w / c) * Math.floor(h / c) < 48) continue;
    pass(scale, Math.min(Math.ceil(cell), Math.ceil(2 * c), most));
    if (best.score >= enough) break;
  }
  return best;
}

/** Blind reading of the lattice for cuts alone. Null when the key has none. */
export function detectCuts(image: RgbaImage, key: LightKey, enough = Infinity, scales: readonly number[] = CUT_SCALES, seen?: Seen): TileReading | null {
  if (!key.tile) return null;
  const { width: w, height: h } = image;
  return readTile((seen ?? seenOf(image)).s, w, h, key.tile, key.spare, scales, enough);
}

export function lightKey(random: () => number, K: number, step: number, tile?: { cell: number; P: number; step: number }, bound = false): LightKey {
  const dither = new Float32Array(K * K);
  for (let i = 0; i < dither.length; i++) dither[i] = random();
  let td: Float32Array | undefined;
  if (tile) { td = new Float32Array(tile.P * tile.P); for (let i = 0; i < td.length; i++) td[i] = random(); }
  const key = lightKeyOf(K, step, dither, tile && { ...tile, dither: td! });
  if (bound) key.bound = Uint32Array.from({ length: 4 }, () => (random() * 4294967296) >>> 0);
  return key;
}

/** A key from its lattice offsets (shares of a step). */
export function lightKeyOf(K: number, step: number, dither: Float32Array, tile?: { cell: number; P: number; step: number; dither: Float32Array }): LightKey {
  const cos: Float32Array[] = [], sin: Float32Array[] = [];
  for (let o = 0; o < ORIENTATIONS; o++) {
    const c = new Float32Array(K * K), s = new Float32Array(K * K);
    for (let j = 0; j < K; j++) for (let i = 0; i < K; i++) {
      const d = 2 * Math.PI * dither[oriented(K, o, i, j)]!;
      c[j * K + i] = Math.cos(d); s[j * K + i] = Math.sin(d);
    }
    cos.push(c); sin.push(s);
  }
  const key: LightKey = { K, step, dither, cos, sin };
  if (tile) {
    const { P } = tile;
    const spectra: Array<{ re: Float64Array; im: Float64Array }> = [];
    for (let o = 0; o < ORIENTATIONS; o++) {
      const re = new Float64Array(P * P), im = new Float64Array(P * P);
      for (let j = 0; j < P; j++) for (let i = 0; i < P; i++) {
        const d = 2 * Math.PI * tile.dither[oriented(P, o, i, j)]!;
        re[j * P + i] = Math.cos(d); im[j * P + i] = Math.sin(d);
      }
      transform(re, im, P);
      spectra.push({ re, im });
    }
    key.tile = { ...tile, spectra };
  }
  return key;
}

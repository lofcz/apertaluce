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

/** Applies the field as a change of light (every channel by the same factor); writes the new luma. */
function apply(src: Uint8Array | Uint8ClampedArray, dst: Uint8Array | Uint8ClampedArray, w: number, h: number, c: Float64Array, gw: number, yOut: Float32Array): void {
  for (let y = 0; y < h; y++) {
    const v = (y + 0.5) / GRID, jy = Math.floor(v), fy = v - jy;
    const r0 = jy * gw, r1 = r0 + gw;
    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) / GRID, i = Math.floor(u), fx = u - i;
      const top = c[r0 + i]! * (1 - fx) + c[r0 + i + 1]! * fx;
      const bottom = c[r1 + i]! * (1 - fx) + c[r1 + i + 1]! * fx;
      const shift = top * (1 - fy) + bottom * fy;
      const p = 4 * (y * w + x);
      const r = src[p]!, g = src[p + 1]!, b = src[p + 2]!;
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      let R: number, G: number, B: number;
      if (lum > 24) { const k = (lum + shift) / lum; R = r * k; G = g * k; B = b * k; }
      else { R = r + shift; G = g + shift; B = b + shift; }
      R = R < 0 ? 0 : R > 255 ? 255 : Math.round(R);
      G = G < 0 ? 0 : G > 255 ? 255 : Math.round(G);
      B = B < 0 ? 0 : B > 255 ? 255 : Math.round(B);
      dst[p] = R; dst[p + 1] = G; dst[p + 2] = B;
      yOut[y * w + x] = 0.299 * R + 0.587 * G + 0.114 * B;
    }
  }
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
function tent(i: number, x0: number, x1: number): number {
  const area = (x: number): number => {
    const t = Math.max(-1, Math.min(1, x / GRID - i));
    return t < 0 ? ((1 + t) * (1 + t)) / 2 : 0.5 + t - (t * t) / 2;
  };
  return GRID * (area(x1) - area(x0));
}

/** One cell whose mean is measured: what each control point adds to it (sparse), and what it lacks. */
interface Measure { at: Int32Array; weight: Float64Array; x0: number; y0: number; x1: number; y1: number; target: number; trust: number }

function measure(x0: number, y0: number, x1: number, y1: number, gw: number, target: number, trust: number): Measure {
  const at: number[] = [], weight: number[] = [];
  const area = (x1 - x0) * (y1 - y0);
  for (let j = Math.floor(y0 / GRID); j <= Math.ceil(y1 / GRID); j++) {
    const wy = tent(j, y0, y1);
    if (wy <= 0) continue;
    for (let i = Math.floor(x0 / GRID); i <= Math.ceil(x1 / GRID); i++) {
      const wx = tent(i, x0, x1);
      if (wx > 0) { at.push(j * gw + i); weight.push((wx * wy) / area); }
    }
  }
  return { at: Int32Array.from(at), weight: Float64Array.from(weight), x0, y0, x1, y1, target, trust };
}

/**
 * The smallest field (sum of squares of the control values) under which every cell gains what it
 * lacks: least squares with a little weight on the field itself, by conjugate gradients. Two
 * lattices ask for more than one field can always give where their cells nearly coincide; there
 * the weight on the field decides, and both are met in part.
 */
function solve(cells: Measure[], lack: Float64Array, n: number, slack: number, c: Float64Array): void {
  const times = (x: Float64Array, out: Float64Array): void => {
    for (let i = 0; i < n; i++) out[i] = slack * x[i]!;
    for (const m of cells) {
      let sum = 0;
      for (let k = 0; k < m.at.length; k++) sum += m.weight[k]! * x[m.at[k]!]!;
      sum *= m.trust;
      for (let k = 0; k < m.at.length; k++) out[m.at[k]!]! += m.weight[k]! * sum;
    }
  };
  const b = new Float64Array(n), r = new Float64Array(n), p = new Float64Array(n), q = new Float64Array(n);
  cells.forEach((m, row) => { for (let k = 0; k < m.at.length; k++) b[m.at[k]!]! += m.weight[k]! * m.trust * lack[row]!; });
  c.fill(0);
  r.set(b); p.set(b);
  let rr = 0;
  for (let i = 0; i < n; i++) rr += r[i]! * r[i]!;
  const start = rr;
  for (let round = 0; round < 300 && rr > 1e-10 * start; round++) {
    times(p, q);
    let pq = 0;
    for (let i = 0; i < n; i++) pq += p[i]! * q[i]!;
    const alpha = rr / pq;
    let next = 0;
    for (let i = 0; i < n; i++) { c[i]! += alpha * p[i]!; r[i]! -= alpha * q[i]!; next += r[i]! * r[i]!; }
    const beta = next / rr;
    rr = next;
    for (let i = 0; i < n; i++) p[i] = r[i]! + beta * p[i]!;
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
function agree(cells: Measure[], ask: Float64Array, K: number, w: number, h: number, step: number, tile: TileKey, spared: Uint8Array, held: Uint8Array): void {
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
      if (there > PAPER - 0.5 || there < 0.5 || Math.abs(other) > tile.step) continue;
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
function keep(cells: Measure[], ask: Float64Array, K: number, step: number, digits: Int8Array, spared: Uint8Array, held: Uint8Array): void {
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
    const can = members[b]!.filter((c) => !spared[c] && Math.abs(ask[c]! + dir * step) <= 1.5 * step && cells[c]!.target + dir * step <= PAPER - 0.5 && cells[c]!.target + dir * step >= 0.5).sort((p, q) => way(p) - way(q));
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
 * then leave undone is measured on the picture as written and asked for again, a few rounds.
 * Returns how far the cells are left from their lattice points (root mean square, and the worst).
 */
export function embedLight(image: RgbaImage, key: LightKey, rounds = 4, slack = SLACK): { left: number; worst: number; tries?: number } {
  if (!key.bound) return embedLattice(image, key, key.dither, rounds, slack);
  // Bound: the lattice is the key's for this picture's signature, and the signature is read from the
  // picture as marked. Marking moves the coarse light a little, so it is marked again with the
  // signature it came out with until that is the one it went in with.
  const { width: w, height: h } = image;
  const { K } = key;
  const plain = image.data.slice();
  const frame = { x0: 0, y0: 0, x1: w, y1: h };
  const read = (): Int8Array => signature(cellMeans(integral(luma(image), w, h), w, h, K, frame), K)!.digits;
  let digits = read();
  const d8 = new Uint8Array(K * K), dither = new Float32Array(K * K);
  for (let tries = 1; ; tries++) {
    boundDither(key.bound, digits, K * K, d8);
    for (let i = 0; i < K * K; i++) dither[i] = d8[i]! / 256;
    image.data.set(plain);
    const done = embedLattice(image, key, dither, rounds, slack, digits);
    const after = read();
    if (tries >= 4 || after.every((d, i) => d === digits[i])) return { ...done, tries };
    digits = after;
  }
}

function embedLattice(image: RgbaImage, key: LightKey, dither: Float32Array, rounds: number, slack: number, digits?: Int8Array): { left: number; worst: number } {
  const { width: w, height: h } = image;
  const { K, step, tile } = key;
  const src = image.data.slice();
  const y = luma(image);
  let s = integral(y, w, h);
  const gw = Math.floor(w / GRID) + 2, gh = Math.floor(h / GRID) + 2;
  const mean = (m: Measure): number => (at(s, w, h, m.x1, m.y1) - at(s, w, h, m.x0, m.y1) - at(s, w, h, m.x1, m.y0) + at(s, w, h, m.x0, m.y0)) / ((m.x1 - m.x0) * (m.y1 - m.y0));
  // The share of each cell that has room to gain light.
  const dim = new Float32Array(w * h);
  for (let i = 0; i < dim.length; i++) dim[i] = y[i]! <= FULL ? 1 : 0;
  const rooms = integral(dim, w, h);
  const room = (m: Measure): number => (at(rooms, w, h, m.x1, m.y1) - at(rooms, w, h, m.x0, m.y1) - at(rooms, w, h, m.x1, m.y0) + at(rooms, w, h, m.x0, m.y0)) / ((m.x1 - m.x0) * (m.y1 - m.y0));
  const cells: Measure[] = [];
  const paper: number[] = [];
  const place = (m: Measure, offset: number, by: number): void => {
    const v = mean(m);
    if (key.spare && v >= PAPER) { m.target = v; paper.push(cells.length); }
    else m.target = latticePoint(v, offset, by, key.spare ? room(m) : 1, key.spare ? PAPER - 0.5 : 254);
    cells.push(m);
  };
  for (let j = 0; j < K; j++) for (let i = 0; i < K; i++) place(measure((i * w) / K, (j * h) / K, ((i + 1) * w) / K, ((j + 1) * h) / K, gw, 0, tile ? FRAME_TRUST : 1), dither[j * K + i]! * step, step);
  if (tile) {
    const c = tile.cell;
    for (let j = 0; j < Math.floor(h / c); j++) for (let i = 0; i < Math.floor(w / c); i++) place(measure(i * c, j * c, (i + 1) * c, (j + 1) * c, gw, 0, 1), tile.dither[(j % tile.P) * tile.P + (i % tile.P)]! * tile.step, tile.step);
  }
  const spared = new Uint8Array(cells.length), held = new Uint8Array(cells.length);
  for (const i of paper) spared[i] = 1;
  const asked = new Float64Array(cells.length), field = new Float64Array(gw * gh);
  for (let i = 0; i < cells.length; i++) asked[i] = cells[i]!.target - mean(cells[i]!);
  if (digits) keep(cells, asked, K, step, digits, spared, held);
  if (tile) agree(cells, asked, K, w, h, step, tile, spared, held);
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
      const quarter = measure(x0, y0, x1, y1, gw, 0, 1);
      quarter.target = mean(quarter);
      cells.push(quarter);
    }
  }
  const first = cells.map(mean);
  const ask = new Float64Array(cells.length);
  ask.set(asked);
  let left = 0, worst = 0;
  for (let round = 0; ; round++) {
    solve(cells, ask, gw * gh, slack, field);
    apply(src, image.data, w, h, field, gw, y);
    s = integral(y, w, h);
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

/**
 * readLight for a bound key: for each orientation the cells are put in the picture's own order, the
 * signature is read from them, and the cells are held against the lattice the key has for that
 * signature (and for the other readings of its doubtful digits).
 */
function readBound(m: Float64Array, key: LightKey, gain = 1): { score: number; orientation: number; cells: number } {
  const { K, step } = key;
  const n2 = K * K, k = (2 * Math.PI) / step;
  const own = new Float64Array(n2), c = new Float64Array(n2), s = new Float64Array(n2), d8 = new Uint8Array(n2);
  for (let i = 0; i < n2; i++) if (m[i]! !== m[i]!) return { score: 0, orientation: 0, cells: 0 };
  let best = 0, bestO = 0, cells = n2;
  for (let o = 0; o < ORIENTATIONS; o++) {
    for (let j = 0; j < K; j++) for (let i = 0; i < K; i++) own[oriented(K, o, i, j)] = m[j * K + i]! * gain;
    const sig = signature(own, K)!;
    cells = 0;
    for (let i = 0; i < n2; i++) {
      if (key.spare && own[i]! >= PAPER * gain) { c[i] = 0; s[i] = 0; continue; }
      c[i] = Math.cos(k * own[i]!); s[i] = Math.sin(k * own[i]!); cells++;
    }
    if (cells < 24) return { score: 0, orientation: 0, cells };
    const doubts: number[] = [];
    for (let i = 0; i < sig.digits.length; i++) if (sig.margin[i]! < DOUBT) doubts.push(i);
    doubts.sort((p, q) => sig.margin[p]! - sig.margin[q]!);
    doubts.length = Math.min(doubts.length, MAX_DOUBTS);
    const digits = sig.digits.slice();
    for (let v = 0; v < 1 << doubts.length; v++) {
      // The digit's sign when it is not nought is not kept by the three-way digit: both are tried through the block order.
      for (let b = 0; b < doubts.length; b++) digits[doubts[b]!] = (v >> b) & 1 ? otherReading(sig.digits[doubts[b]!]!, sig.sign[doubts[b]!]!) : sig.digits[doubts[b]!]!;
      boundDither(key.bound!, digits, n2, d8);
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

/**
 * Straight edges that run far along a boundary between two columns (or rows): the longest stretch
 * along which brightness steps across it by two levels or more (gaps of two pixels forgiven). The
 * border of a picture set in a page is such a stretch as long as the picture; texture steps for a
 * few pixels at a time. The longest few; of close neighbours of like length the one with the larger step.
 */
function borders(y: Float32Array, w: number, h: number, vertical: boolean, count: number, lag = 1): Border[] {
  const n = vertical ? w : h, m = vertical ? h : w;
  const run = new Float32Array(n + 1), mag = new Float32Array(n + 1);
  const stride = vertical ? w : 1, back = (vertical ? 1 : w) * lag;
  for (let a = lag; a <= n - lag; a++) {
    let best = 0, bestMag = 0, length = 0, sum = 0, gap = 0;
    let p = vertical ? a : a * w;
    for (let b = 0; b < m; b++, p += stride) {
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
  const stride = alongRows ? 1 : w, n = alongRows ? w : h, m = alongRows ? h : w, other = alongRows ? w : 1;
  for (let b = 0; b < m; b++) for (let a = 0; a < n; a++) {
    let sum = 0;
    for (let k = 0; k < 4; k++) sum += y[b * other + Math.min(n - 1, a + k) * stride]!;
    out[b * other + a * stride] = sum / 4;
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
const RECTANGLES = 400;
const OPEN = 8;

/**
 * Blind reading of a copy. The lattice lives on the picture's frame, so the frame has to be found:
 * the copy as it is (whole pictures at any size, stretched, mirrored, turned by quarters); then every
 * rectangle whose four sides are long straight edges of the copy (a picture set in a page); then such
 * a rectangle that runs off the right edge of the copy, three sides seen (its true width is searched).
 */
export function detectLight(image: RgbaImage, key: LightKey, enough = Infinity, cuts = true, first: Frame[] = []): LightReading {
  const { width: w, height: h } = image;
  const { K } = key;
  const y = luma(image);
  const s = integral(y, w, h);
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
  if (best.score < enough && w >= 96 && h >= 96) {
    const edge = (at: number): { at: number; b: Border | null } => ({ at, b: null });
    const lines = (vertical: boolean): Array<{ at: number; b: Border | null }> => {
      const sharp = borders(y, w, h, vertical, LINES);
      const soft = borders(fours(y, w, h, vertical), w, h, vertical, LINES >> 1, 4).filter((s) => sharp.every((b) => Math.abs(b.at - s.at) > 3 || b.run < 0.8 * s.run));
      return [edge(0), ...sharp, ...soft, edge(vertical ? w : h)].map((b) => ("steps" in b ? { at: b.at, b } : b)).sort((p, q) => p.at - q.at);
    };
    const xs = lines(true), ys = lines(false);
    // Rectangles whose four sides are borders, the best bordered first.
    const whole: Array<{ cover: number; f: Frame }> = [];
    const open: Array<{ cover: number; f: Frame }> = [];
    for (let c = 0; c < ys.length; c++) for (let d = c + 1; d < ys.length; d++) {
      const y0 = ys[c]!, y1 = ys[d]!;
      if (y1.at - y0.at < 64) continue;
      for (let a = 0; a < xs.length - 1; a++) {
        const x0 = xs[a]!;
        const left = covered(x0.b, y0.at, y1.at);
        if (left < COVER) continue;
        for (let b = a + 1; b < xs.length; b++) {
          const x1 = xs[b]!;
          if (x1.at - x0.at < 64 || (!x0.b && !x1.b && !y0.b && !y1.b)) continue;
          const cover = Math.min(left, covered(x1.b, y0.at, y1.at), covered(y0.b, x0.at, x1.at), covered(y1.b, x0.at, x1.at));
          if (cover >= COVER) whole.push({ cover: cover + (x0.b ? 0 : -0.001) + (x1.b ? 0 : -0.001), f: { x0: x0.at, y0: y0.at, x1: x1.at, y1: y1.at } });
        }
        // Off the right edge: left, top and bottom are seen, the width is not.
        if (w - x0.at >= 96 && (x0.b || y0.b || y1.b)) {
          const cover = Math.min(left, covered(y0.b, x0.at, w), covered(y1.b, x0.at, w));
          if (cover >= COVER) open.push({ cover, f: { x0: x0.at, y0: y0.at, x1: w, y1: y1.at } });
        }
      }
    }
    whole.sort((p, q) => q.cover - p.cover);
    for (const { f } of whole.slice(0, RECTANGLES)) { tryFrame(f); if (best.score >= enough) break; }
    // A soft border is found a pixel or two from where it is: the best rectangle, each side moved a little.
    if (best.score >= 4.5 && best.score < enough && best.by === "frame") {
      for (let pass = 0; pass < 2; pass++) for (const side of ["x0", "y0", "x1", "y1"] as const) {
        const from = best.frame[side];
        for (let d = -2; d <= 2; d += 0.5) if (d) tryFrame({ ...best.frame, [side]: from + d });
      }
    }
    if (key.bound) open.length = 0; // a signature needs the whole frame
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
export const CUT_SCALES: readonly number[] = [1, 0.5, 0.75, 2 / 3, 1.5, 2, 1.25, 0.25];

/**
 * Reads the tile lattice from a cut: a piece of the picture, the frame gone. The cells are of a
 * known size in the picture as it was marked, so where they begin is not known, and the size only
 * if the piece was not made larger or smaller: every start within one cell, at each of `scales`,
 * and for each every shift of the repeating offsets (all at once, by a transform) and the eight
 * orientations. The score is |sum over the P x P classes of cells| against what a key that is not
 * the picture's gives for the same classes.
 */
export function readTile(s: Float64Array, w: number, h: number, tile: TileKey, spare = false, scales: readonly number[] = [1], enough = Infinity): TileReading {
  const { cell, P, step } = tile;
  const W = w + 1, n2 = P * P, k = (2 * Math.PI) / step;
  const are = new Float64Array(n2), aim = new Float64Array(n2), hre = new Float64Array(n2), him = new Float64Array(n2);
  const best: TileReading = { score: 0, x: 0, y: 0, orientation: 0, cells: 0, scale: 1 };
  // cos and sin of a mean's place on the lattice, to a 64th of a grey level.
  const cosOf = new Float32Array(256 * 64 + 1), sinOf = new Float32Array(256 * 64 + 1);
  for (let i = 0; i < cosOf.length; i++) { cosOf[i] = Math.cos((k * i) / 64); sinOf[i] = Math.sin((k * i) / 64); }
  for (const scale of scales) {
    const c = cell * scale;
    if (c < 6) continue;
    const most = (Math.floor(w / c) + 1) * (Math.floor(h / c) + 1);
    if (Math.floor(w / c) * Math.floor(h / c) < 48) continue;
    const whole = Number.isInteger(c) && scale === 1;
    const corners = new Float64Array(most);
    for (let qy = 0; qy < cell; qy++) {
      const py = qy * scale;
      const rows = Math.floor((h - py) / c + 1e-9);
      for (let qx = 0; qx < cell; qx++) {
        const px = qx * scale;
        const cols = Math.floor((w - px) / c + 1e-9);
        if (rows * cols < 48) continue;
        const across = cols + 1;
        for (let j = 0; j <= rows; j++) for (let i = 0; i <= cols; i++) corners[j * across + i] = whole ? s[(py + j * c) * W + px + i * c]! : at(s, w, h, px + i * c, py + j * c);
        are.fill(0); aim.fill(0);
        let n = 0;
        for (let j = 0; j < rows; j++) {
          const cls = (j % P) * P;
          for (let i = 0; i < cols; i++) {
            const p = j * across + i;
            const mean = (corners[p + across + 1]! - corners[p + across]! - corners[p + 1]! + corners[p]!) / (c * c);
            if (spare && mean >= PAPER) continue;
            const at64 = mean <= 0 ? 0 : (mean * 64 + 0.5) | 0;
            are[cls + (i % P)]! += cosOf[at64]!; aim[cls + (i % P)]! += sinOf[at64]!;
            n++;
          }
        }
        if (n < 48) continue;
        let energy = 0;
        for (let i = 0; i < n2; i++) energy += are[i]! * are[i]! + aim[i]! * aim[i]!;
        transform(are, aim, P);
        for (let o = 0; o < ORIENTATIONS; o++) {
          const { re: ere, im: eim } = tile.spectra[o]!;
          // conj(F(A)) F(E): the transform of sum over cells of conj(A) E shifted, for every shift at once.
          for (let i = 0; i < n2; i++) { hre[i] = are[i]! * ere[i]! + aim[i]! * eim[i]!; him[i] = are[i]! * eim[i]! - aim[i]! * ere[i]!; }
          transform(hre, him, P);
          let top = 0;
          for (let i = 0; i < n2; i++) { const p = hre[i]! * hre[i]! + him[i]! * him[i]!; if (p > top) top = p; }
          // The second transform is not scaled back: P * P times the sum.
          const z = Math.sqrt(top / (n2 * n2) / (energy / 2));
          if (z > best.score) { best.score = z; best.x = px; best.y = py; best.orientation = o; best.cells = n; best.scale = scale; }
        }
      }
    }
    if (best.score >= enough) break;
  }
  return best;
}

/** Blind reading of the lattice for cuts alone. Null when the key has none. */
export function detectCuts(image: RgbaImage, key: LightKey, enough = Infinity, scales: readonly number[] = CUT_SCALES): TileReading | null {
  if (!key.tile) return null;
  const { width: w, height: h } = image;
  return readTile(integral(luma(image), w, h), w, h, key.tile, key.spare, scales, enough);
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

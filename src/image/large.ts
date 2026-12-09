/**
 * The picture mark on a large picture. Everything but the writing is worked out at a working size:
 * the picture is gathered once, block by block (f x f pixels, f a power of two), into a model of
 * at most WORK pixels: each block's brightness, what its pixels hide and how many have light left
 * to gain; and, cell by cell, what the tile's amplitude maps are made of. The light's field is
 * solved on the model (./light.ts, embedModel), its control points 16 f pixels apart and the small
 * cells of the lattice for cuts 32 / f of the model's pixels; the content bits are read from the
 * model as it ends (./content.ts); the tile's maps are made from the cells. Then the picture is
 * written in one pass: per pixel the field times what that pixel hides (worked out there, at full
 * size, where edges and text are), rounded against the plane's R2 sequence, every channel scaled
 * by it, and the tile's grain. The time is that of two passes over the pixels and of a model of
 * fixed size, whatever the size of the picture.
 *
 * Both passes go a strip of rows at a time, by the compiled kernel where there is one and by the
 * script to the same numbers where there is not.
 */
import { reduceFrom } from "./content.ts";
import { pixelKernel, type PixelKernel } from "./kernel.ts";
import { embedModel, type LightKey } from "./light.ts";
import { amplitudeFrom, KERNEL_PARAMS, tilePlace, type PixelKey, type RgbaImage } from "./mark.ts";

/** The most pixels of the model; a picture with no more than this is marked as it is (./picture.ts). */
export const WORK = 550_000;
/**
 * The most pixels of a model without the lattice for cuts. Past blocks of 2 pixels the field's
 * control points (8 f apart) are as far apart as the small cells are wide or more, and cannot put
 * those cells on their lattice: the model then has the frame's cells alone, and needs far fewer
 * pixels for them.
 */
const WORK_FRAME = 150_000;
const TILE = 128;
/** Model pixels between control points of the field: 8 f pixels of the picture. */
const MODEL_GRID = 8;
/** Rows of a strip (a multiple of f and of the tile's cell is taken). */
const STRIP = 64;
const R2_X = 3242174889 | 0;
const R2_Y = 2447445414 | 0;

/** The block side for a picture: the smallest power of two that brings it within WORK, or 1 when it is already. */
export function blockOf(width: number, height: number): number {
  const size = (f: number): number => Math.ceil(width / f) * Math.ceil(height / f);
  let f = 1;
  while (size(f) > WORK) f *= 2;
  if (f > 2) while (size(f) > WORK_FRAME) f *= 2;
  return f;
}

/** quiet, share, limit, most of what a pixel hides, in 256ths of a level against steps in 2048ths (see lg_hide in native/kernel.c). */
function hideParams(key: LightKey): Int32Array {
  const [share, most] = key.edge ?? [0.25, 6];
  const a = Math.max(1, Math.round(share * 8192));
  return Int32Array.of(Math.round((key.quiet ?? 0.75) * 256), a, Math.floor(4294967295 / a), Math.round(most * 256));
}

/** Rings of rows, as the kernel keeps them: the brightness of five, the strongest step of three, the hide of one. */
interface Rows { data: Uint8Array | Uint8ClampedArray; w: number; h: number; ya: number; luma: Int32Array; step: Int32Array; wide: Int32Array; hide: Int32Array; lumaNext: number; wideNext: number }

function room1(p: number, data: Uint8Array | Uint8ClampedArray, c: number): number {
  const v = data[p + c]!;
  return data[p + 3] === 0 ? v : v === 255 ? 254 : v === 0 ? 1 : v;
}

function startRows(data: Uint8Array | Uint8ClampedArray, w: number, h: number, y0: number): Rows {
  return { data, w, h, ya: Math.max(0, y0 - 2), luma: new Int32Array(5 * w), step: new Int32Array(w), wide: new Int32Array(3 * w), hide: new Int32Array(w), lumaNext: Math.max(0, y0 - 2), wideNext: Math.max(0, y0 - 1) };
}

function hideRow(g: Rows, j: number, hq: Int32Array): Int32Array {
  const { w, h, luma, step, wide } = g;
  const needWide = Math.min(h - 1, j + 1), needLuma = Math.min(h - 1, needWide + 1);
  while (g.lumaNext <= needLuma) {
    const r = g.lumaNext++, o = (r % 5) * w, base = 4 * (r - g.ya) * w;
    for (let x = 0, p = base; x < w; x++, p += 4) luma[o + x] = 306 * room1(p, g.data, 0) + 601 * room1(p, g.data, 1) + 117 * room1(p, g.data, 2);
  }
  while (g.wideNext <= needWide) {
    const r = g.wideNext++;
    const up = ((r > 0 ? r - 1 : r) % 5) * w, mid = (r % 5) * w, down = ((r + 1 < h ? r + 1 : r) % 5) * w, o = (r % 3) * w;
    for (let x = 0; x < w; x++) {
      const right = x < w - 1 ? luma[mid + x + 1]! : luma[mid + x]!, left = x > 0 ? luma[mid + x - 1]! : luma[mid + x]!;
      step[x] = Math.abs(right - left) + Math.abs(luma[down + x]! - luma[up + x]!);
    }
    for (let x = 0; x < w; x++) {
      let m = step[x]!;
      if (x > 0 && step[x - 1]! > m) m = step[x - 1]!;
      if (x < w - 1 && step[x + 1]! > m) m = step[x + 1]!;
      wide[o + x] = m;
    }
  }
  const a = ((j > 0 ? j - 1 : j) % 3) * w, b = (j % 3) * w, c = ((j + 1 < h ? j + 1 : j) % 3) * w;
  const [quiet, share, limit, most] = hq as unknown as [number, number, number, number];
  for (let x = 0; x < w; x++) {
    let m = wide[b + x]!;
    if (wide[a + x]! > m) m = wide[a + x]!;
    if (wide[c + x]! > m) m = wide[c + x]!;
    const more = Math.floor((Math.min(m, limit) * share) / 65536);
    g.hide[x] = quiet + (more < most ? more : most);
  }
  return g.hide;
}

/** largeGather of native/kernel.c, in script. */
function gather(data: Uint8Array | Uint8ClampedArray, w: number, h: number, y0: number, y1: number, f: number, factor: number, hq: Int32Array, hmap: Uint8Array, bl: Int32Array, bh: Int32Array, bd: Int32Array, ba: Int32Array, mean: Float32Array, fine: Float32Array): void {
  const g = startRows(data, w, h, y0);
  const ws = Math.ceil(w / f), mw = Math.ceil(w / factor);
  const band = new Int32Array(factor * w);
  for (let j = y0; j < y1; j++) {
    const hq32 = hideRow(g, j, hq), lo = (j % 5) * w, row = 4 * (j - g.ya) * w, B = Math.floor(j / f) * ws, hm = j * w;
    for (let x = 0; x < w; x++) hmap[hm + x] = Math.min(255, hq32[x]! >> 3);
    if (j % f === 0) for (let X = 0; X < ws; X++) { bl[B + X] = 0; bh[B + X] = 0; bd[B + X] = 0; ba[B + X] = 0; }
    for (let x = 0; x < w; x++) {
      const X = B + Math.floor(x / f), l = g.luma[lo + x]!;
      bl[X]! += l; bh[X]! += hmap[hm + x]! << 3; bd[X]! += l <= 252 * 1024 ? 1 : 0; ba[X]! += data[row + 4 * x + 3]!;
    }
    const inBand = j % factor;
    band.set(g.luma.subarray(lo, lo + w), inBand * w);
    if (inBand === factor - 1 || j === h - 1) {
      const rows = inBand + 1, my = Math.floor(j / factor);
      for (let mx = 0; mx < mw; mx++) {
        const xa = mx * factor, xb = Math.min(w, xa + factor), n = rows * (xb - xa);
        let sum = 0;
        for (let r = 0; r < rows; r++) for (let x = xa; x < xb; x++) sum += band[r * w + x]!;
        let dev = 0;
        for (let r = 0; r < rows; r++) for (let x = xa; x < xb; x++) dev += Math.abs(n * band[r * w + x]! - sum);
        mean[my * mw + mx] = sum / (1024 * n);
        fine[my * mw + mx] = dev / (1024 * n * n);
      }
    }
  }
}

const f32 = Math.fround;

interface Writing { c: Float64Array; gw: number; /** Pixels between control points. */ f: number; factor: number; ampC: Float32Array; ampF: Float32Array; mw: number; tiles: Float32Array; tx0: Int32Array; txw: Float32Array; span: number; ty0: Int32Array; twy: Float64Array }

/** largeWrite of native/kernel.c, in script: every operation of the kernel's floats rounded as it rounds them. Writes rows y0 to y1 of data in place. */
function writeRows(data: Uint8Array | Uint8ClampedArray, w: number, y0: number, y1: number, hmap: Uint8Array, k: Writing, sums: Float64Array): void {
  const { c, gw, f, factor, ampC, ampF, mw, tiles, tx0, txw, span, ty0, twy } = k;
  const grid = f;
  const fx = new Float32Array(grid);
  for (let i = 0; i < grid; i++) fx[i] = (i + 0.5) / grid;
  const rowc = new Float32Array(gw), cr = new Float32Array(TILE + 1), fr = new Float32Array(TILE + 1), cpix = new Float32Array(span), fpix = new Float32Array(span);
  let squared = 0, touched = 0;
  for (let j = y0; j < y1; j++) {
    const hm = j * w;
    const v = (j + 0.5) / grid, jy = Math.floor(v), fy = v - jy;
    for (let i = 0; i < gw; i++) rowc[i] = c[jy * gw + i]! * (1 - fy) + c[(jy + 1) * gw + i]! * fy;
    const wy = twy[j]!, ta = ty0[j]! * TILE, tb = ((ty0[j]! + 1) % TILE) * TILE;
    for (let q = 0; q < TILE; q++) { cr[q] = tiles[ta + q]! * (1 - wy) + tiles[tb + q]! * wy; fr[q] = tiles[TILE * TILE + ta + q]! * (1 - wy) + tiles[TILE * TILE + tb + q]! * wy; }
    cr[TILE] = cr[0]!; fr[TILE] = fr[0]!;
    for (let t = 0; t < span; t++) {
      const cx = tx0[t]!, wx = txw[t]!;
      cpix[t] = f32(cr[cx]! + f32(f32(cr[cx + 1]! - cr[cx]!) * wx));
      fpix[t] = f32(fr[cx]! + f32(f32(fr[cx + 1]! - fr[cx]!) * wx));
    }
    const ry = Math.imul(j, R2_Y), dy = Math.imul(j, R2_X), arow = Math.floor(j / factor) * mw;
    let t = 0;
    for (let x = 0, p = 4 * j * w; x < w; x++, p += 4) {
      const i = Math.floor(x / grid), xf = fx[x % grid]!;
      const field = f32(f32(rowc[i]! * f32(1 - xf)) + f32(rowc[i + 1]! * xf));
      const hidef = f32(hmap[hm + x]! / 32);
      const r2 = f32((((Math.imul(x, R2_X) + ry) >>> 0) >>> 8) / 16777216);
      const shift = Math.floor(f32(f32(field * hidef) + r2));
      const r = room1(p, data, 0), g = room1(p, data, 1), b = room1(p, data, 2);
      const lum = f32((306 * r + 601 * g + 117 * b) / 1024);
      const bright = lum > 24;
      const m = bright ? f32(shift / lum) : 0, lift = bright ? 0 : shift;
      const dith = f32((((Math.imul(x, R2_Y) + dy) >>> 0) >>> 8) / 16777216);
      const a = Math.floor(x / factor);
      const change = f32(f32(ampC[arow + a]! * cpix[t]!) + f32(ampF[arow + a]! * fpix[t]!));
      const live = data[p + 3] !== 0;
      const lifted = lift + (live ? Math.floor(f32(change + dith)) : 0);
      // To integers as the kernel does (by 1.5 2^23, to nearest and even on a tie), then into 16 bits.
      const mq = clamp16(f32(f32(f32(m * 32768) + 12582912) - 12582912)), bq = clamp16(f32(f32(lifted + 12582912) - 12582912));
      t++; if (t >= span) t -= span;
      const g0 = data[p + 1]!;
      for (let ch = 0; ch < 3; ch++) {
        const c = ch === 0 ? r : ch === 1 ? g : b;
        const v = c + ((c * mq + 16384) >> 15) + bq;
        data[p + ch] = v < 0 ? 0 : v > 255 ? 255 : v;
      }
      if (live) { const dg = data[p + 1]! - g0; squared += dg * dg; touched++; }
    }
  }
  sums[0]! += squared; sums[1]! += touched;
}

const clamp16 = (v: number): number => (v < -32768 ? -32768 : v > 32767 ? 32767 : v);

/** The light's key for a model of blocks of f pixels: the small cells f times smaller, or none past blocks of 2 (see WORK_FRAME). */
function modelKey(key: LightKey, f: number): LightKey {
  if (!key.tile) return key;
  if (f > 2) { const { tile: _, ...frame } = key; return frame; }
  return { ...key, tile: { ...key.tile, cell: key.tile.cell / f } };
}

/**
 * Marks a picture of more than WORK pixels in place (see the top of this file). bits: the tile's
 * offset from the content the model ends with. Returns the squared change of green and how many
 * pixels count.
 */
export function markLarge(image: RgbaImage, light: LightKey, tile: PixelKey, strength: number, offsetOf: (reduced: Float64Array | null) => [number, number]): [number, number] {
  const kernel = pixelKernel();
  return (kernel && markInKernel(kernel, image, light, tile, strength, offsetOf)) || markInScript(image, light, tile, strength, offsetOf);
}

/** What the gathering pass and the model make, and the writing pass takes. */
interface Plan { f: number; factor: number; ws: number; hs: number; mw: number; mh: number; strip: number; hq: Int32Array }

function planOf(w: number, h: number, light: LightKey): Plan {
  const f = blockOf(w, h), factor = Math.max(1, Math.round(Math.min(w, h) / 512));
  const unit = (f * factor) / gcd(f, factor);
  return { f, factor, ws: Math.ceil(w / f), hs: Math.ceil(h / f), mw: Math.ceil(w / factor), mh: Math.ceil(h / factor), strip: Math.max(unit, Math.ceil(STRIP / unit) * unit), hq: hideParams(light) };
}

/** The model from the gathered blocks, the content bits from it, the tile's place: what the writing pass is given (but the tile's maps). */
function modelled(image: RgbaImage, plan: Plan, light: LightKey, tile: PixelKey, offsetOf: (reduced: Float64Array | null) => [number, number], bl: Int32Array, bh: Int32Array, bd: Int32Array, ba: Int32Array, onto?: { kernel: PixelKernel; at: number }): Writing | null {
  const { width: w, height: h } = image, { f, ws, hs, factor, mw } = plan;
  const level = new Float32Array(ws * hs), hide = new Float32Array(ws * hs), dim = new Float32Array(ws * hs), alpha = new Float32Array(ws * hs);
  for (let Y = 0; Y < hs; Y++) {
    const rows = Math.min(h, (Y + 1) * f) - Y * f;
    for (let X = 0; X < ws; X++) {
      const n = (Math.min(w, (X + 1) * f) - X * f) * rows, b = Y * ws + X;
      level[b] = bl[b]! / (1024 * n); hide[b] = bh[b]! / (256 * n); dim[b] = bd[b]! / n; alpha[b] = ba[b]! / (255 * n);
    }
  }
  const model = embedModel(level, hide, dim, ws, hs, modelKey(light, f), MODEL_GRID, undefined, undefined, onto);
  if (!model) return null;
  const offset = offsetOf(reduceFrom(model.y, alpha, ws, hs, f, w, h));
  const place = tilePlace(w, h, offset);
  const tiles = new Float32Array(2 * TILE * TILE);
  tiles.set(tile.coarse, 0);
  tiles.set(tile.fine, TILE * TILE);
  return { c: model.field, gw: model.gw, f: MODEL_GRID * f, factor, ampC: new Float32Array(0), ampF: new Float32Array(0), mw, tiles, tx0: place.x0, txw: place.xw, span: place.span, ty0: place.y0, twy: place.wy };
}

function markInScript(image: RgbaImage, light: LightKey, tile: PixelKey, strength: number, offsetOf: (reduced: Float64Array | null) => [number, number]): [number, number] {
  const { data, width: w, height: h } = image;
  const plan = planOf(w, h, light), { ws, hs, mw, mh, f, factor, hq } = plan;
  const bl = new Int32Array(ws * hs), bh = new Int32Array(ws * hs), bd = new Int32Array(ws * hs), ba = new Int32Array(ws * hs);
  const mean = new Float32Array(mw * mh), fine = new Float32Array(mw * mh), hmap = new Uint8Array(w * h);
  gather(data, w, h, 0, h, f, factor, hq, hmap, bl, bh, bd, ba, mean, fine);
  const writing = modelled(image, plan, light, tile, offsetOf, bl, bh, bd, ba)!;
  const maps = amplitudeFrom(mean, fine, mw, mh, strength);
  writing.ampC = maps.coarse; writing.ampF = maps.fine;
  const sums = new Float64Array(2);
  writeRows(data, w, 0, h, hmap, writing, sums);
  return [sums[0]!, sums[1]!];
}

/**
 * The same with the kernel: what each pixel hides is kept in its memory from the gathering pass to
 * the writing one (a byte a pixel), and the model is worked out after it there. Null where there
 * is no room (the picture is then as it was).
 */
function markInKernel(kernel: PixelKernel, image: RgbaImage, light: LightKey, tile: PixelKey, strength: number, offsetOf: (reduced: Float64Array | null) => [number, number]): [number, number] | null {
  const { data, width: w, height: h } = image;
  const plan = planOf(w, h, light), { ws, hs, mw, mh, f, factor, strip, hq } = plan;
  kernel.reset();
  const pMap = kernel.alloc(w * h);
  if (!pMap) return null;
  // 1. Gathering.
  const at = [4 * w * (strip + 4), 16, 4 * (10 + factor) * w, 4 * ws * hs, 4 * ws * hs, 4 * ws * hs, 4 * ws * hs, 4 * mw * mh, 4 * mw * mh].map((bytes) => kernel.alloc(bytes));
  if (at.some((p) => !p)) return null;
  const [pData, pHq, pRoom, pL, pH, pD, pA, pMean, pFine] = at as [number, number, number, number, number, number, number, number, number];
  new Int32Array(kernel.memory.buffer, pHq, 4).set(hq);
  for (let y0 = 0; y0 < h; y0 += strip) {
    const y1 = Math.min(h, y0 + strip), ya = Math.max(0, y0 - 2), yb = Math.min(h, y1 + 2);
    rowsIn(kernel, pData, data, w, ya, yb);
    kernel.largeGather(pData, w, h, y0, y1, f, factor, pHq, pRoom, pMap, pL, pH, pD, pA, pMean, pFine);
  }
  let buffer = kernel.memory.buffer;
  const blocks = (p: number): Int32Array => new Int32Array(buffer, p, ws * hs).slice();
  const bl = blocks(pL), bh = blocks(pH), bd = blocks(pD), ba = blocks(pA);
  // 2. The model, after what is there.
  const writing = modelled(image, plan, light, tile, offsetOf, bl, bh, bd, ba, { kernel, at: pMap });
  if (!writing) return null;
  // 3. The tile's maps from its cells, and the writing pass.
  const { gw, span } = writing, n = writing.c.length;
  const at2 = [8 * n, 8 * TILE * TILE, 4 * span, 4 * span, 4 * h, 8 * h, 4 * (gw + 2 * (TILE + 1)), 4 * writing.f, 4 * 2 * (span + 4), 4 * 2 * w, 16, 8 * KERNEL_PARAMS.length, 16].map((bytes) => kernel.alloc(bytes));
  if (at2.some((p) => !p)) return null;
  const [pC, pTiles, pTx0, pTxw, pTy0, pTwy, pRows, pFx, pPix, pAmps, pSums, pParams, pMaps] = at2 as [number, number, number, number, number, number, number, number, number, number, number, number, number];
  buffer = kernel.memory.buffer;
  new Float64Array(buffer, pC, n).set(writing.c);
  new Float32Array(buffer, pTiles, 2 * TILE * TILE).set(writing.tiles);
  new Int32Array(buffer, pTx0, span).set(writing.tx0); new Float32Array(buffer, pTxw, span).set(writing.txw);
  new Int32Array(buffer, pTy0, h).set(writing.ty0); new Float64Array(buffer, pTwy, h).set(writing.twy);
  new Float64Array(buffer, pSums, 2).fill(0);
  new Float64Array(buffer, pParams, KERNEL_PARAMS.length).set(KERNEL_PARAMS);
  kernel.amplitudeFrom(pMean, pFine, mw, mh, strength, pParams, pMaps);
  buffer = kernel.memory.buffer;
  const maps = new Uint32Array(buffer, pMaps, 2);
  const pAmpC = maps[0]!, pAmpF = maps[1]!;
  // Each strip in, written where it is, and out: what a pixel needs of its neighbours was taken by the gathering pass.
  const bytes = new Uint8Array(data.buffer, data.byteOffset, data.length);
  for (let y0 = 0; y0 < h; y0 += strip) {
    const y1 = Math.min(h, y0 + strip);
    rowsIn(kernel, pData, data, w, y0, y1);
    kernel.largeWrite(pData, w, y0, y1, writing.f, pMap, pC, gw, factor, pAmpC, pAmpF, mw, pTiles, pTx0, pTxw, span, pTy0, pTwy, pRows, pFx, pPix, pAmps, pSums);
    bytes.set(new Uint8Array(kernel.memory.buffer, pData, 4 * w * (y1 - y0)), 4 * w * y0);
  }
  const out = new Float64Array(kernel.memory.buffer, pSums, 2);
  return [out[0]!, out[1]!];
}

function gcd(a: number, b: number): number { return b ? gcd(b, a % b) : a; }

/** Copies rows from..to of the picture into the kernel's memory at at. */
function rowsIn(kernel: PixelKernel, at: number, data: Uint8Array | Uint8ClampedArray, w: number, from: number, to: number): void {
  // As bytes of one kind both sides: a copy of memory, not of values one by one.
  new Uint8Array(kernel.memory.buffer, at, 4 * w * (to - from)).set(new Uint8Array(data.buffer, data.byteOffset + 4 * w * from, 4 * w * (to - from)));
}



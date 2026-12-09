/**
 * The compiled kernel of the picture mark (native/kernel.c): the embedder's
 * amplitude maps and its pass over the pixels, and the detector's long loops
 * (the lattice for cuts, the tile's fold and transforms, the turn of a copy),
 * several times faster than the same loops in script. Where WebAssembly is
 * missing or may not be compiled (an old runtime, a content security policy, a
 * browser's size limit for compiling on the main thread) there is no kernel and
 * the script does the work, to the same numbers.
 */
import { KERNEL_WASM } from "./kernel.wasm.ts";

export interface PixelKernel {
  memory: { buffer: ArrayBuffer };
  /** Forgets every allocation. */
  reset(): void;
  /** How many times it has: what was put in the memory before the last time is gone. */
  epoch(): number;
  /** Offset of `bytes` fresh bytes in `memory`, or 0 when it cannot grow. Earlier views of `memory.buffer` may be detached. */
  alloc(bytes: number): number;
  amplitude(data: number, width: number, height: number, factor: number, strength: number, params: number, out: number): void;
  apply(data: number, width: number, height: number, factor: number, maps: number, tiles: number, x0: number, xw: number, span: number, y0: number, wy: number, rows: number, pix: number, result: number): void;
  /** whiten of ./mark.ts. Nought when it has no room to work in. */
  whiten(full: number, across: number, down: number, factor: number, values: number): number;
  /** The tile detector's transform, fold and cross-spectrum (fft2d in ../fft.ts, crossSpectrum in ./mark.ts). */
  fft2(grid: number, n: number, inverse: number, turns: number, rev: number): void;
  fold(values: number, width: number, height: number, fu0: number, fu1: number, fv0: number, fv1: number, n: number, acc: number, count: number, grid: number, bins: number): void;
  cross(grid: number, index: number, keyRe: number, keyIm: number, bins: number, re: number, im: number): void;
  /** One turn of the constellation at every period (searchSquareGrids in ./mark.ts). */
  rings(peaks: number, n: number, cos: number, sin: number, count: number, split: number, inverse: number, periods: number, least: number, cap: number, sums: number): void;
  /** One reading of readBound of ./light.ts. */
  bound(cs: number, n: number, h1: number, h2: number, turns: number): number;
  /** One angle of turnOf (./turn.ts). */
  sharp(xs: number, ys: number, gxs: number, gys: number, count: number, c: number, s: number, reach: number, sums: number, lines: number): number;
  /** turnedBack of ./turn.ts. */
  upright(src: number, w: number, h: number, out: number, width: number, height: number, c: number, s: number, paper: number): void;
  /** fours and the first half of borders of ./light.ts. */
  fours(y: number, w: number, h: number, along: number, out: number): void;
  borders(y: number, w: number, h: number, vertical: number, lag: number, run: number, mag: number, state: number, sums: number): void;
  /** The lattice for cuts, one row of starts at one size (readTile in ./light.ts). Nought when it has no room to work in. */
  cuts(s: number, across: number, xa: number, xf: number, ya: number, yf: number, cols: number, rows: number, starts: number, qy: number, nx: number, area: number, paper: number, whole: number, wave: number, held: number, turns: number, place: number, found: number): number;
  /** The light's embedder (./light.ts, ./content.ts): its passes over the pixels and its solve. None of them allocates. */
  lightShade(data: number, w: number, h: number, y: number, s: number): void;
  lightIntegral(y: number, w: number, h: number, s: number, rooms: number): void;
  lightHidden(y: number, w: number, h: number, quiet: number, share: number, most: number, step: number, wide: number, out: number): void;
  lightMeasure(hide: number, w: number, h: number, x0: number, y0: number, x1: number, y1: number, i0: number, j0: number, cols: number, rows: number, sum: number, gw: number, to: number, weight: number, bits: number): number;
  lightDear(hide: number, w: number, h: number, gw: number, n: number, quiet: number, dear: number, share: number, bits: number): void;
  lightSolve(off: number, to: number, weight: number, trust: number, count: number, lack: number, n: number, slack: number, c: number, dear: number, from: number, work: number): number;
  lightApply(src: number, dst: number, w: number, h: number, c: number, gw: number, y: number, s: number, hide: number, here: number, below: number, row: number, shifts: number, from: number, to: number): void;
  lightRoom(data: number, n: number): void;
  lightChange(before: number, after: number, n: number, out: number): void;
  lightReduce(data: number, width: number, height: number, cbin: number, cshare: number, cfrom: number, rbin: number, rshare: number, rfrom: number, size: number, row: number, reduced: number, luma: number, kx: number, start: number): void;
  // The detector's second pass: whole searches in the kernel.
  /** The strongest local maxima of searchAnyGrids (./mark.ts): how many, as (x, y, value) in out. */
  maxima(power: number, n: number, least: number, low: number, most: number, out: number): number;
  /** The pairs of searchAnyGrids, scored and kept as keepBest keeps them: the length of best. */
  anygrids(peaks: number, n: number, strong: number, count: number, u: number, v: number, points: number, split: number, stride: number, minF: number, maxF: number, mean: number, least: number, cap: number, limit: number, best: number): number;
  /** searchUprightGrids (./mark.ts), its grids kept as keepBest keeps them: the length of best. */
  upgrids(peaks: number, n: number, u: number, v: number, points: number, split: number, minPeriod: number, maxPeriod: number, mean: number, least: number, cap: number, limit: number, best: number): number;
  /** peakSpectrum (./mark.ts) after its transform. Nought when it has no room to work in. */
  spectrum(grid: number, n: number, power: number, peaks: number, stats: number): number;
  /** readBound (./light.ts) of one frame: the greatest squared length, its orientation in orientation. */
  bounds(share: number, cos: number, sin: number, K: number, from: number, block: number, key: number, cs: number, turns: number, orientation: number): number;
  /** The brightness and the edges of turnOf (./turn.ts): how many edges. */
  edges(src: number, width: number, by: number, w: number, h: number, y: number, xs: number, ys: number, gxs: number, gys: number): number;
  /** scoreNearZero (./mark.ts) at nine shifts: nought, the best in out; or minus the count of turns not yet known, listed in missing. */
  nearzero(re: number, im: number, fu: number, fv: number, bins: number, ranges: number, count: number, shifts: number, turns: number, half: number, missing: number, sums: number, energies: number, out: number): number;
  /** The large picture (./large.ts): the gathering pass and the writing pass over a strip, and the tile's maps from cells already measured. */
  largeGather(data: number, w: number, h: number, y0: number, y1: number, f: number, factor: number, hq: number, room: number, hmap: number, bl: number, bh: number, bd: number, ba: number, mean: number, fine: number): void;
  largeWrite(data: number, w: number, y0: number, y1: number, spacing: number, hmap: number, c: number, gw: number, factor: number, ampC: number, ampF: number, mw: number, tiles: number, tx0: number, txw: number, span: number, ty0: number, twy: number, rows: number, fx: number, pix: number, amps: number, sums: number): void;
  amplitudeFrom(mean: number, fine: number, mw: number, mh: number, strength: number, params: number, out: number): void;

  /** The working copy of a large picture: every f x f pixels averaged (src/image/picture.ts). */
  shrink(src: number, width: number, height: number, f: number, out: number): void;
}

let kernel: PixelKernel | null | undefined;

/** The kernel, compiled on first use; null where it cannot be had. */
export function pixelKernel(): PixelKernel | null {
  if (kernel !== undefined) return kernel;
  kernel = null;
  try {
    const assembly = (globalThis as { WebAssembly?: { Module: new (bytes: Uint8Array) => object; Instance: new (module: object, imports: object) => { exports: unknown } } }).WebAssembly;
    if (assembly && typeof atob === "function") {
      const text = atob(KERNEL_WASM);
      const bytes = new Uint8Array(text.length);
      for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
      kernel = new assembly.Instance(new assembly.Module(bytes), {}).exports as PixelKernel;
    }
  } catch {
    kernel = null;
  }
  return kernel;
}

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

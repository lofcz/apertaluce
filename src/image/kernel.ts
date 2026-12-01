/**
 * The compiled kernel of the picture mark's embedder (native/kernel.c): the
 * amplitude maps and the pass over the pixels, several times faster than the
 * same loops in script. Where WebAssembly is missing or may not be compiled
 * (an old runtime, a content security policy, a browser's size limit for
 * compiling on the main thread) there is no kernel and the script does the work.
 */
import { KERNEL_WASM } from "./kernel.wasm.ts";

export interface PixelKernel {
  memory: { buffer: ArrayBuffer };
  /** Forgets every allocation. */
  reset(): void;
  /** Offset of `bytes` fresh bytes in `memory`, or 0 when it cannot grow. Earlier views of `memory.buffer` may be detached. */
  alloc(bytes: number): number;
  amplitude(data: number, width: number, height: number, factor: number, strength: number, lowStrength: number, params: number, lowHides: number, out: number): void;
  apply(data: number, width: number, height: number, factor: number, maps: number, tiles: number, x0: number, xw: number, span: number, y0: number, wy: number, rows: number, pix: number, edgeShift: number, edgeCeil: number, result: number): void;
  fold(small: number, smallLow: number, width: number, height: number, bin0: number, share: number, rowOf: number, wyOf: number, bins: number, grid: number): number;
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

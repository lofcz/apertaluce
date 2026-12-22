/**
 * The compiled kernel of the sound mark (native/sound.c): the frames of the
 * embedder's two layers and the detector's transforms, several times faster
 * than the same loops in script. Where WebAssembly is missing or may not be
 * compiled there is no kernel and the script does the work, to the same numbers.
 */
import { fft, fftPlan } from "../fft.ts";
import { SOUND_KERNEL_WASM } from "./kernel.wasm.ts";

export interface SoundKernel {
  memory: { buffer: ArrayBuffer };
  /** Offset of `bytes` fresh bytes in `memory`, or 0 when it cannot grow. Earlier views of `memory.buffer` may be detached. */
  alloc(bytes: number): number;
  /** fft of ../fft.ts, in place; `plan` is what {@link planIn} gives. */
  fft(data: number, plan: number, inverse: number): void;
  /** A frame of the sequence (./mark.ts). */
  sequence(state: number, start: number): void;
  /** A frame of the band balance, and what a cell's gains change in it (./balance.ts). */
  measure(state: number, step: number, measured: number): void;
  rebalance(state: number, step: number): void;
}

interface Assembly {
  Module: new (bytes: Uint8Array) => object;
  Instance: new (module: object, imports: object) => { exports: unknown };
}

let compiled: object | null | undefined;

/** The kernel with a memory of its own, which lives as long as its marker; null where it cannot be had. */
export function soundKernel(): SoundKernel | null {
  const assembly = (globalThis as { WebAssembly?: Assembly }).WebAssembly;
  try {
    if (compiled === undefined) {
      compiled = null;
      if (assembly && typeof atob === "function") compiled = new assembly.Module(Uint8Array.from(atob(SOUND_KERNEL_WASM), (char) => char.charCodeAt(0)));
    }
    return compiled ? (new assembly!.Instance(compiled, {}).exports as SoundKernel) : null;
  } catch {
    return null;
  }
}

type Values = Float32Array | Float64Array | Int32Array | Uint32Array;

/** Room for `bytes` in the kernel's memory; throws when there is none. */
export function room(kernel: SoundKernel, bytes: number): number {
  const at = kernel.alloc(bytes);
  if (!at) throw new Error("sound kernel: out of memory");
  return at;
}

/** Puts values into the kernel's memory and says where. */
export function put(kernel: SoundKernel, values: Values): number {
  const at = room(kernel, values.byteLength);
  new Uint8Array(kernel.memory.buffer, at, values.byteLength).set(new Uint8Array(values.buffer, values.byteOffset, values.byteLength));
  return at;
}

/** A structure of native/sound.c: its doubles, then its whole numbers and offsets. */
export function struct(kernel: SoundKernel, doubles: number[], words: number[]): number {
  const at = room(kernel, 8 * doubles.length + 4 * words.length);
  new Float64Array(kernel.memory.buffer, at, doubles.length).set(doubles);
  new Uint32Array(kernel.memory.buffer, at + 8 * doubles.length, words.length).set(words);
  return at;
}

/** The tables of a transform of `n` values: the four words of a Plan. */
export function planIn(kernel: SoundKernel, n: number): number[] {
  const { cos, sin, rev } = fftPlan(n);
  return [put(kernel, cos), put(kernel, sin), put(kernel, rev), n];
}

/** The longest transform the detector asks for; longer ones, made once per key, stay in script. */
const LONGEST = 32_768;
let shared: SoundKernel | null | undefined;
const transforms = new Map<number, { data: number; plan: number }>();

/** {@link fft} of the script, by the kernel where there is one. `scratch` is the script's. */
export function soundFft(data: Float64Array, n: number, inverse: boolean, scratch: Float64Array): void {
  if (shared === undefined) shared = soundKernel();
  if (!shared || n > LONGEST) return fft(data, n, inverse, scratch);
  let own = transforms.get(n);
  if (!own) {
    try {
      own = { plan: struct(shared, [], planIn(shared, n)), data: room(shared, 16 * n) };
      transforms.set(n, own);
    } catch {
      return fft(data, n, inverse, scratch);
    }
  }
  const values = new Float64Array(shared.memory.buffer, own.data, 2 * n);
  values.set(data.length === 2 * n ? data : data.subarray(0, 2 * n));
  shared.fft(own.data, own.plan, inverse ? 1 : 0);
  data.set(values);
}

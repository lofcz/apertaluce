/**
 * Sample-rate conversion by a Kaiser-windowed sinc, for bringing any sound to
 * the rate the mark is read at. Output sample `n` sits at exactly
 * `n * from / to` input samples, so nothing drifts over a long file.
 */

const ZERO_CROSSINGS = 14;
const PHASES = 512;
const BETA = 9;

function besselI0(x: number): number {
  let sum = 1;
  let term = 1;
  for (let k = 1; k < 32; k++) {
    term *= (x / (2 * k)) ** 2;
    sum += term;
    if (term < 1e-12 * sum) break;
  }
  return sum;
}

const tables = new Map<string, { taps: number; half: number; table: Float32Array }>();

function kernel(from: number, to: number) {
  const id = `${from}:${to}`;
  let cached = tables.get(id);
  if (cached) return cached;
  // Cut-off in cycles per input sample, a little under the lower Nyquist.
  const cutoff = (0.46 * Math.min(from, to)) / from;
  const half = Math.ceil(ZERO_CROSSINGS / (2 * cutoff));
  const taps = 2 * half;
  const table = new Float32Array(PHASES * taps);
  const norm = besselI0(BETA);
  for (let phase = 0; phase < PHASES; phase++) {
    let sum = 0;
    for (let tap = 0; tap < taps; tap++) {
      const distance = tap - half + 1 - phase / PHASES;
      const x = 2 * cutoff * distance;
      const sinc = Math.abs(x) < 1e-9 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      const span = distance / half;
      const window = Math.abs(span) >= 1 ? 0 : besselI0(BETA * Math.sqrt(1 - span * span)) / norm;
      const value = 2 * cutoff * sinc * window;
      table[phase * taps + tap] = value;
      sum += value;
    }
    // Unity gain at every phase, so a steady level stays steady.
    for (let tap = 0; tap < taps; tap++) table[phase * taps + tap]! /= sum;
  }
  cached = { taps, half, table };
  tables.set(id, cached);
  return cached;
}

export function resample(input: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return input;
  const { taps, half, table } = kernel(from, to);
  const ratio = from / to;
  const length = Math.floor(input.length / ratio);
  const output = new Float32Array(length);
  for (let n = 0; n < length; n++) {
    const position = n * ratio;
    let index = Math.floor(position);
    let phase = Math.round((position - index) * PHASES);
    if (phase === PHASES) {
      phase = 0;
      index++;
    }
    const first = index - half + 1;
    const row = phase * taps;
    let sum = 0;
    const from0 = Math.max(0, -first);
    const to0 = Math.min(taps, input.length - first);
    for (let tap = from0; tap < to0; tap++) sum += input[first + tap]! * table[row + tap]!;
    output[n] = sum;
  }
  return output;
}

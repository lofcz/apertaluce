/**
 * Radix-2 complex FFT for the small grids of the marks (one picture tile, one sound frame).
 * Interleaved re/im in a Float64Array; sizes are powers of two.
 */

const twiddles = new Map<number, { cos: Float64Array; sin: Float64Array; rev: Uint32Array }>();

function plan(n: number) {
  let cached = twiddles.get(n);
  if (cached) return cached;
  if (n < 2 || (n & (n - 1)) !== 0) throw new Error(`fft: size ${n} is not a power of two`);
  const cos = new Float64Array(n / 2);
  const sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = Math.sin((2 * Math.PI * i) / n);
  }
  const bits = Math.log2(n);
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b);
    rev[i] = r;
  }
  cached = { cos, sin, rev };
  twiddles.set(n, cached);
  return cached;
}

/** In-place 1-D transform of `n` complex values starting at `offset` with the given `stride` (in complex units). */
function fft1d(data: Float64Array, n: number, offset: number, stride: number, inverse: boolean, scratch: Float64Array): void {
  const { cos, sin, rev } = plan(n);
  for (let i = 0; i < n; i++) {
    const src = 2 * (offset + rev[i]! * stride);
    scratch[2 * i] = data[src]!;
    scratch[2 * i + 1] = data[src + 1]!;
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = n / size;
    for (let start = 0; start < n; start += size) {
      for (let k = 0; k < half; k++) {
        const wr = cos[k * step]!;
        const wi = inverse ? sin[k * step]! : -sin[k * step]!;
        const a = 2 * (start + k);
        const b = 2 * (start + k + half);
        const xr = scratch[b]! * wr - scratch[b + 1]! * wi;
        const xi = scratch[b]! * wi + scratch[b + 1]! * wr;
        scratch[b] = scratch[a]! - xr;
        scratch[b + 1] = scratch[a + 1]! - xi;
        scratch[a] = scratch[a]! + xr;
        scratch[a + 1] = scratch[a + 1]! + xi;
      }
    }
  }
  const scale = inverse ? 1 / n : 1;
  for (let i = 0; i < n; i++) {
    const dst = 2 * (offset + i * stride);
    data[dst] = scratch[2 * i]! * scale;
    data[dst + 1] = scratch[2 * i + 1]! * scale;
  }
}

/** In-place 1-D transform of `n` interleaved complex values. */
export function fft(data: Float64Array, n: number, inverse = false, scratch: Float64Array = new Float64Array(2 * n)): void {
  fft1d(data, n, 0, 1, inverse, scratch);
}

/** cos and sin of 2 pi k / n for k under n / 2, and the bit-reversed order, for a transform of n values. */
export function fftPlan(n: number): { cos: Float64Array; sin: Float64Array; rev: Uint32Array } {
  return plan(n);
}

/**
 * In-place 2-D transform of an `n`×`n` interleaved complex grid: the 1-D transform of every row,
 * then of every column, value for value, done where the values lie. A row is put in order and
 * transformed in place; the columns are transformed all together, two rows of the grid at a time,
 * so that the grid is walked along its rows. No product where the turn is one, and a row of
 * noughts is left as it is.
 */
export function fft2d(data: Float64Array, n: number, inverse = false): void {
  const { cos, sin, rev } = plan(n);
  const across = 2 * n, scale = 1 / n;
  for (let row = 0; row < n; row++) {
    const base = row * across, end = base + across;
    let at = base;
    while (at < end && data[at] === 0) at++;
    if (at === end) continue;
    for (let i = 0; i < n; i++) {
      const j = rev[i]!;
      if (i < j) {
        const a = base + 2 * i, b = base + 2 * j;
        const re = data[a]!, im = data[a + 1]!;
        data[a] = data[b]!; data[a + 1] = data[b + 1]!;
        data[b] = re; data[b + 1] = im;
      }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let start = 0; start < n; start += size) {
        let a = base + 2 * start, b = a + size;
        let xr = data[b]!, xi = data[b + 1]!;
        data[b] = data[a]! - xr; data[b + 1] = data[a + 1]! - xi;
        data[a] = data[a]! + xr; data[a + 1] = data[a + 1]! + xi;
        for (let k = 1; k < half; k++) {
          const wr = cos[k * step]!, wi = inverse ? sin[k * step]! : -sin[k * step]!;
          a += 2; b += 2;
          xr = data[b]! * wr - data[b + 1]! * wi;
          xi = data[b]! * wi + data[b + 1]! * wr;
          data[b] = data[a]! - xr; data[b + 1] = data[a + 1]! - xi;
          data[a] = data[a]! + xr; data[a + 1] = data[a + 1]! + xi;
        }
      }
    }
    if (inverse) for (let i = base; i < end; i++) data[i] = data[i]! * scale;
  }
  for (let i = 0; i < n; i++) {
    const j = rev[i]!;
    if (i < j) for (let a = i * across, b = j * across, end = a + across; a < end; a++, b++) { const v = data[a]!; data[a] = data[b]!; data[b] = v; }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1, step = n / size;
    for (let start = 0; start < n; start += size) for (let k = 0; k < half; k++) {
      let a = (start + k) * across, b = a + half * across;
      const end = a + across;
      if (k === 0) {
        for (; a < end; a += 2, b += 2) {
          const xr = data[b]!, xi = data[b + 1]!;
          data[b] = data[a]! - xr; data[b + 1] = data[a + 1]! - xi;
          data[a] = data[a]! + xr; data[a + 1] = data[a + 1]! + xi;
        }
        continue;
      }
      const wr = cos[k * step]!, wi = inverse ? sin[k * step]! : -sin[k * step]!;
      for (; a < end; a += 2, b += 2) {
        const xr = data[b]! * wr - data[b + 1]! * wi;
        const xi = data[b]! * wi + data[b + 1]! * wr;
        data[b] = data[a]! - xr; data[b + 1] = data[a + 1]! - xi;
        data[a] = data[a]! + xr; data[a + 1] = data[a + 1]! + xi;
      }
    }
  }
  if (inverse) for (let i = 0; i < data.length; i++) data[i] = data[i]! * scale;
}

/** Real grid → interleaved complex grid. */
export function toComplex(real: ArrayLike<number>, n: number): Float64Array {
  const out = new Float64Array(2 * n * n);
  for (let i = 0; i < n * n; i++) out[2 * i] = real[i]!;
  return out;
}

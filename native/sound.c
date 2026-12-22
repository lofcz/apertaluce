/*
 * The long loops of the sound mark's embedder and the transform of its detector, compiled to
 * WebAssembly: a frame of the sequence (advance in src/audio/mark.ts), a frame of the band balance
 * (run and apply in src/audio/balance.ts) and fft (src/fft.ts). A port of the script, operation for
 * operation: every intermediate is a double, and sums are added in the script's order, so both give
 * the same samples. test/marks.test.ts holds them to that.
 *
 * Build: npm run build:kernel (clang with the wasm32 target and wasm-ld).
 */
#include <wasm_simd128.h>

typedef unsigned int u32;
typedef int i32;
typedef float f32;
typedef double f64;

#define EXPORT(name) __attribute__((export_name(#name)))

extern unsigned char __heap_base;
static u32 top = 0;

/* Bump allocation; 0 when the memory cannot grow. Every marker has a memory of its own, so nothing is given back. */
EXPORT(alloc) u32 alloc(u32 bytes) {
  if (!top) top = (u32)&__heap_base;
  u32 at = (top + 15u) & ~15u;
  u32 end = at + bytes;
  if (end < at) return 0;
  u32 have = (u32)__builtin_wasm_memory_size(0) << 16;
  if (end > have && __builtin_wasm_memory_grow(0, (end - have + 65535u) >> 16) == (__SIZE_TYPE__)-1) return 0;
  top = end;
  return at;
}

typedef struct {
  const f64 *cos, *sin;
  const u32 *rev;
  i32 n;
} Plan;

/* b times the turn (wr, wi): (br wr - bi wi, br wi + bi wr). */
static inline v128_t turned(v128_t b, f64 wr, f64 wi) {
  return wasm_f64x2_add(wasm_f64x2_mul(b, wasm_f64x2_splat(wr)), wasm_f64x2_mul(wasm_i64x2_shuffle(b, b, 1, 0), wasm_f64x2_make(-wi, wi)));
}

/*
 * The transform of n interleaved complex values in place. Two of the script's passes at a time: the
 * same sums and products, each value fetched and stored half as often. No product where the turn is one.
 */
static void transform(f64 *data, const Plan *plan, i32 inverse) {
  const i32 n = plan->n;
  const f64 *cs = plan->cos, *sn = plan->sin;
  const f64 sign = inverse ? 1.0 : -1.0;
  for (i32 i = 0; i < n; i++) {
    const i32 j = (i32)plan->rev[i];
    if (i >= j) continue;
    const v128_t a = wasm_v128_load(data + 2 * i);
    wasm_v128_store(data + 2 * i, wasm_v128_load(data + 2 * j));
    wasm_v128_store(data + 2 * j, a);
  }
  i32 quarter = 1;
  /* An odd number of passes: the first one alone. */
  if (__builtin_ctz((u32)n) & 1) {
    for (i32 i = 0; i < n; i += 2) {
      const v128_t a = wasm_v128_load(data + 2 * i), b = wasm_v128_load(data + 2 * i + 2);
      wasm_v128_store(data + 2 * i, wasm_f64x2_add(a, b));
      wasm_v128_store(data + 2 * i + 2, wasm_f64x2_sub(a, b));
    }
    quarter = 2;
  }
  for (; quarter < n; quarter *= 4) {
    const i32 wide = n / (4 * quarter);
    for (i32 k = 0; k < quarter; k++) {
      const f64 r1 = cs[2 * k * wide], i1 = sign * sn[2 * k * wide];
      const f64 r2 = cs[k * wide], i2 = sign * sn[k * wide];
      const f64 r3 = cs[(k + quarter) * wide], i3 = sign * sn[(k + quarter) * wide];
      for (i32 start = k; start < n; start += 4 * quarter) {
        f64 *p0 = data + 2 * start, *p1 = p0 + 2 * quarter, *p2 = p1 + 2 * quarter, *p3 = p2 + 2 * quarter;
        const v128_t a0 = wasm_v128_load(p0), a2 = wasm_v128_load(p2);
        const v128_t t1 = k ? turned(wasm_v128_load(p1), r1, i1) : wasm_v128_load(p1);
        const v128_t t3 = k ? turned(wasm_v128_load(p3), r1, i1) : wasm_v128_load(p3);
        const v128_t b0 = wasm_f64x2_add(a0, t1), b1 = wasm_f64x2_sub(a0, t1);
        const v128_t b2 = wasm_f64x2_add(a2, t3), b3 = wasm_f64x2_sub(a2, t3);
        const v128_t u2 = k ? turned(b2, r2, i2) : b2;
        const v128_t u3 = turned(b3, r3, i3);
        wasm_v128_store(p0, wasm_f64x2_add(b0, u2));
        wasm_v128_store(p2, wasm_f64x2_sub(b0, u2));
        wasm_v128_store(p1, wasm_f64x2_add(b1, u3));
        wasm_v128_store(p3, wasm_f64x2_sub(b1, u3));
      }
    }
  }
  if (!inverse) return;
  const v128_t scale = wasm_f64x2_splat(1.0 / (f64)n);
  for (i32 i = 0; i < n; i++) wasm_v128_store(data + 2 * i, wasm_f64x2_mul(wasm_v128_load(data + 2 * i), scale));
}

EXPORT(fft) void fft(f64 *data, const Plan *plan, i32 inverse) { transform(data, plan, inverse); }

static void clear(f64 *values, i32 n) {
  for (i32 i = 0; i < n; i++) values[i] = 0;
}

typedef struct {
  f64 level, step, oversampling;
  Plan plan;
  i32 hop, first, last, length;
  const f64 *window, *weight;
  const i32 *from, *to;
  const f32 *table;
  /* The samples in the frame, and what they become. */
  f32 *frame;
  f64 *overlap;
  f64 *host, *sequence, *prefix, *power, *previous;
  f32 *next, *out;
} Sequence;

/* The key's sequence at a place in its table, whose length is a power of two: the script's remainder, exactly. */
static f64 sequence_at(const f32 *table, i32 length, f64 place) {
  f64 x = place - (f64)length * __builtin_trunc(place / (f64)length);
  if (x < 0) x += (f64)length;
  const i32 i = (i32)x;
  const f64 t = x - (f64)i;
  const i32 round = length - 1;
  const f64 p0 = (f64)table[(i - 1) & round], p1 = (f64)table[i & round], p2 = (f64)table[(i + 1) & round], p3 = (f64)table[(i + 2) & round];
  return p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)));
}

/* Takes the hop in next, whose frame begins at `start`, and leaves the hop that is complete in out. */
EXPORT(sequence) void sequence(const Sequence *s, f64 start) {
  const i32 size = s->plan.n, hop = s->hop, half = size / 2;
  f64 *host = s->host, *mark = s->sequence, *overlap = s->overlap, *prefix = s->prefix, *previous = s->previous;
  const f64 *window = s->window;
  f32 *frame = s->frame;
  for (i32 i = 0; i < size - hop; i++) frame[i] = frame[i + hop];
  for (i32 i = 0; i < hop; i++) frame[size - hop + i] = s->next[i];
  f64 loud = 0;
  for (i32 i = 0; i < size; i++) {
    const f64 value = (f64)frame[i] * window[i];
    host[2 * i] = value;
    host[2 * i + 1] = 0;
    loud += value * value;
  }
  if (loud > 0) {
    for (i32 i = 0; i < size; i++) {
      mark[2 * i] = sequence_at(s->table, s->length, (start + (f64)i) * s->step * s->oversampling) * window[i];
      mark[2 * i + 1] = 0;
    }
    transform(host, &s->plan, 0);
    transform(mark, &s->plan, 0);
    prefix[0] = 0;
    for (i32 k = 0; k < half; k++) prefix[k + 1] = prefix[k] + host[2 * k] * host[2 * k] + host[2 * k + 1] * host[2 * k + 1];
    f64 reference = 0;
    for (i32 k = s->first; k <= s->last; k++) {
      s->power[k] = (prefix[s->to[k] + 1] - prefix[s->from[k]]) / (f64)(s->to[k] - s->from[k] + 1);
      reference += mark[2 * k] * mark[2 * k] + mark[2 * k + 1] * mark[2 * k + 1];
    }
    reference /= (f64)(s->last - s->first + 1);
    clear(host, 2 * size);
    for (i32 k = s->first; k <= s->last; k++) {
      const f64 gain = s->level * __builtin_sqrt(s->power[k] / reference) * s->weight[k];
      const f64 most = 2 * previous[k];
      const f64 used = gain < most ? gain : most;
      previous[k] = gain;
      const f64 re = used * mark[2 * k], im = used * mark[2 * k + 1];
      host[2 * k] = re;
      host[2 * k + 1] = im;
      host[2 * (size - k)] = re;
      host[2 * (size - k) + 1] = -im;
    }
    transform(host, &s->plan, 1);
    for (i32 i = 0; i < size; i++) overlap[i] += host[2 * i] * window[i] * 0.5;
  } else {
    clear(previous, half);
  }
  for (i32 i = 0; i < hop; i++) s->out[i] = (f32)((f64)frame[i] + overlap[i]);
  for (i32 i = 0; i < size - hop; i++) overlap[i] = overlap[i + hop];
  clear(overlap + size - hop, hop);
}

typedef struct {
  f64 overlap_gain;
  Plan plan;
  i32 length, width, low, bands;
  const f64 *window;
  /* Per band: its first bin, and where its weights begin; one more start than bands. */
  const i32 *first, *starts;
  const f32 *weights;
  /* Per bin: its band, the band it fades into, and how far. */
  const i32 *band, *other;
  const f32 *mix;
  f64 *buffer, *spectra, *energy, *gain;
  f32 *held;
  f64 *change;
} Balance;

/* The spectrum of the frame in held, kept for its step of the cell; its band energies are added where it is measured. */
EXPORT(measure) void measure(const Balance *b, i32 step, i32 measured) {
  f64 *buffer = b->buffer;
  for (i32 n = 0; n < b->length; n++) {
    buffer[2 * n] = (f64)b->held[n] * b->window[n];
    buffer[2 * n + 1] = 0;
  }
  clear(buffer + 2 * b->length, 2 * (b->plan.n - b->length));
  transform(buffer, &b->plan, 0);
  f64 *row = b->spectra + step * 2 * b->width;
  for (i32 i = 0; i < 2 * b->width; i++) row[i] = buffer[2 * b->low + i];
  if (!measured) return;
  for (i32 band = 0; band < b->bands; band++) {
    const f32 *weights = b->weights + b->starts[band];
    const f64 *bins = buffer + 2 * b->first[band];
    f64 sum = 0;
    for (i32 j = 0; j < b->starts[band + 1] - b->starts[band]; j++) sum += (f64)weights[j] * (bins[2 * j] * bins[2 * j] + bins[2 * j + 1] * bins[2 * j + 1]);
    b->energy[band] += sum;
  }
}

/* What the gains of a cell change in the frame of one of its steps, into change. */
EXPORT(rebalance) void rebalance(const Balance *b, i32 step) {
  const i32 size = b->plan.n;
  f64 *buffer = b->buffer;
  const f64 *row = b->spectra + step * 2 * b->width;
  clear(buffer, 2 * size);
  for (i32 i = 0; i < b->width; i++) {
    const i32 band = b->band[i];
    if (band < 0) continue;
    const i32 other = b->other[i];
    const f64 mix = (f64)b->mix[i];
    const f64 factor = b->gain[band] * (1 - mix) + (other < 0 ? 1 : b->gain[other]) * mix - 1;
    if (factor == 0) continue;
    const i32 k = b->low + i;
    const f64 re = row[2 * i] * factor, im = row[2 * i + 1] * factor;
    buffer[2 * k] = re;
    buffer[2 * k + 1] = im;
    buffer[2 * (size - k)] = re;
    buffer[2 * (size - k) + 1] = -im;
  }
  transform(buffer, &b->plan, 1);
  for (i32 n = 0; n < b->length; n++) b->change[n] = buffer[2 * n] * b->window[n] * b->overlap_gain;
}

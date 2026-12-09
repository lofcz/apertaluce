/*
 * The two hot loops of the picture mark's embedder, compiled to WebAssembly:
 * the amplitude maps and the pass over the pixels. A port of amplitudeMap and
 * of the loop in embedPixelMark (src/image/mark.ts), operation for operation:
 * every intermediate is a double and every stored value a float, as in the
 * script, so both give the same pixels. test/marks.test.ts holds them to that.
 *
 * Build: npm run build:kernel (clang with the wasm32 target and wasm-ld).
 */
#include <wasm_simd128.h>

typedef unsigned char u8;
typedef unsigned int u32;
typedef int i32;
typedef float f32;
typedef double f64;
typedef u32 __attribute__((may_alias)) word;

#define EXPORT(name) __attribute__((export_name(#name)))
#define TILE 128

extern u8 __heap_base;
static u32 top = 0;
static u32 resets = 0;

EXPORT(reset) void reset(void) { top = (u32)&__heap_base; resets++; }

/* How many times the memory has been given up: what was put in it before the last time is gone. */
EXPORT(epoch) u32 epoch(void) { return resets; }

/* Bump allocation; 0 when the memory cannot grow. */
EXPORT(alloc) u32 alloc(u32 bytes) {
  if (!top) top = (u32)&__heap_base;
  u32 at = (top + 15u) & ~15u;
  u32 end = at + bytes;
  if (end < at) return 0;
  u32 have = (u32)__builtin_wasm_memory_size(0) << 16;
  if (end > have) {
    u32 pages = (end - have + 65535u) >> 16;
    if (__builtin_wasm_memory_grow(0, pages) == (__SIZE_TYPE__)-1) return 0;
  }
  top = end;
  return at;
}

static f32 *floats(i32 n) { return (f32 *)alloc((u32)n * 4u); }

static f32 *blur3(const f32 *src, i32 w, i32 h) {
  f32 *tmp = floats(w * h);
  f32 *out = floats(w * h);
  const f64 third = 1.0 / 3.0;
  for (i32 y = 0; y < h; y++) {
    i32 row = y * w;
    if (w == 1) { tmp[row] = src[row]; continue; }
    tmp[row] = (f32)(((f64)src[row] + (f64)src[row + 1]) * 0.5);
    for (i32 i = row + 1, end = row + w - 1; i < end; i++) tmp[i] = (f32)(((f64)src[i - 1] + (f64)src[i] + (f64)src[i + 1]) * third);
    tmp[row + w - 1] = (f32)(((f64)src[row + w - 2] + (f64)src[row + w - 1]) * 0.5);
  }
  if (h == 1) return tmp;
  for (i32 x = 0; x < w; x++) {
    out[x] = (f32)(((f64)tmp[x] + (f64)tmp[w + x]) * 0.5);
    i32 last = (h - 1) * w + x;
    out[last] = (f32)(((f64)tmp[last - w] + (f64)tmp[last]) * 0.5);
  }
  for (i32 y = 1; y < h - 1; y++) {
    for (i32 i = y * w, end = i + w; i < end; i++) out[i] = (f32)(((f64)tmp[i - w] + (f64)tmp[i] + (f64)tmp[i + w]) * third);
  }
  return out;
}

static f32 *min_filter(const f32 *src, i32 w, i32 h, i32 radius) {
  f32 *a = floats(w * h);
  f32 *b = floats(w * h);
  for (i32 i = 0; i < w * h; i++) a[i] = src[i];
  for (i32 pass = 0; pass < radius && w > 1; pass++) {
    for (i32 y = 0; y < h; y++) {
      i32 row = y * w;
      i32 end = row + w - 1;
      b[row] = a[row] < a[row + 1] ? a[row] : a[row + 1];
      for (i32 i = row + 1; i < end; i++) {
        f32 low = a[i];
        if (a[i - 1] < low) low = a[i - 1];
        if (a[i + 1] < low) low = a[i + 1];
        b[i] = low;
      }
      b[end] = a[end] < a[end - 1] ? a[end] : a[end - 1];
    }
    f32 *t = a; a = b; b = t;
  }
  for (i32 pass = 0; pass < radius && h > 1; pass++) {
    for (i32 y = 0; y < h; y++) {
      i32 row = y * w;
      i32 up = (y > 0 ? y - 1 : 0) * w;
      i32 down = (y < h - 1 ? y + 1 : y) * w;
      for (i32 x = 0; x < w; x++) {
        f32 low = a[row + x];
        if (a[up + x] < low) low = a[up + x];
        if (a[down + x] < low) low = a[down + x];
        b[row + x] = low;
      }
    }
    f32 *t = a; a = b; b = t;
  }
  return a;
}

static i32 clampi(i32 v, i32 lo, i32 hi) { return v < lo ? lo : v > hi ? hi : v; }

static f32 *box_blur(const f32 *src, i32 w, i32 h, i32 radius) {
  f32 *tmp = floats(w * h);
  f32 *out = floats(w * h);
  const f64 span = (f64)(2 * radius + 1);
  for (i32 y = 0; y < h; y++) {
    i32 row = y * w;
    f64 sum = 0;
    for (i32 k = -radius; k <= radius; k++) sum += (f64)src[row + clampi(k, 0, w - 1)];
    for (i32 x = 0; x < w; x++) {
      tmp[row + x] = (f32)(sum / span);
      i32 in = x + radius + 1; if (in > w - 1) in = w - 1;
      i32 gone = x - radius; if (gone < 0) gone = 0;
      sum += (f64)src[row + in] - (f64)src[row + gone];
    }
  }
  for (i32 x = 0; x < w; x++) {
    f64 sum = 0;
    for (i32 k = -radius; k <= radius; k++) sum += (f64)tmp[clampi(k, 0, h - 1) * w + x];
    for (i32 y = 0; y < h; y++) {
      out[y * w + x] = (f32)(sum / span);
      i32 in = y + radius + 1; if (in > h - 1) in = h - 1;
      i32 gone = y - radius; if (gone < 0) gone = 0;
      sum += (f64)tmp[in * w + x] - (f64)tmp[gone * w + x];
    }
  }
  return out;
}

static f64 absd(f64 v) { return __builtin_fabs(v); }

enum { COARSE_FLOOR, COARSE_SLOPE, COARSE_CEIL, FINE_FLOOR, FINE_SLOPE, FINE_CEIL, DETAIL_FREE, FLAT_EPS, FLAT_REL, FLAT_REACH, RANGE_LO, RANGE_HI, FLAT_SOME, FLAT_MANY };

/* The amplitude maps. out: offsets of coarse and fine (floats, mw*mh), then mw, mh. */
/* The amplitude maps from the mean brightness and the mean deviation of each cell (mean, fine; fine becomes the fine map). */
static void amplitude_tail(f32 *coarse, f32 *fine, const f32 *mean, i32 mw, i32 mh, f64 strength, const f64 *P, u32 *out) {
  const i32 pw = (mw + 1) / 2;
  const i32 ph = (mh + 1) / 2;
  f32 *smooth = blur3(mean, mw, mh);
  for (i32 i = 0; i < mw * mh; i++) fine[i] = (f32)((f64)fine[i] + absd((f64)mean[i] - (f64)smooth[i]));
  f32 *pooled = floats(pw * ph);
  f32 *highest = floats(pw * ph);
  f32 *lowest = floats(pw * ph);
  for (i32 py = 0; py < ph; py++) {
    i32 rowA = 2 * py * mw;
    i32 rowB = (2 * py + 1 < mh - 1 ? 2 * py + 1 : mh - 1) * mw;
    for (i32 px = 0; px < pw; px++) {
      i32 xa = 2 * px;
      i32 xb = xa + 1 < mw - 1 ? xa + 1 : mw - 1;
      pooled[py * pw + px] = (f32)(((f64)fine[rowA + xa] + (f64)fine[rowA + xb] + (f64)fine[rowB + xa] + (f64)fine[rowB + xb]) * 0.25);
      f32 a = mean[rowA + xa], b = mean[rowA + xb], c = mean[rowB + xa], d = mean[rowB + xb];
      f32 high = a;
      if (b > high) high = b;
      if (c > high) high = c;
      if (d > high) high = d;
      f32 low = a;
      if (b < low) low = b;
      if (c < low) low = c;
      if (d < low) low = d;
      highest[py * pw + px] = -high;
      lowest[py * pw + px] = low;
    }
  }
  f32 *hidden = blur3(min_filter(pooled, pw, ph, 2), pw, ph);
  f32 *upper = min_filter(highest, pw, ph, (i32)P[FLAT_REACH]);
  f32 *lower = min_filter(lowest, pw, ph, (i32)P[FLAT_REACH]);
  f32 *flatShare = floats(pw * ph);
  for (i32 py = 0; py < ph; py++) {
    i32 rowA = 2 * py * mw;
    i32 rowB = (2 * py + 1 < mh - 1 ? 2 * py + 1 : mh - 1) * mw;
    for (i32 px = 0; px < pw; px++) {
      i32 xa = 2 * px;
      i32 xb = xa + 1 < mw - 1 ? xa + 1 : mw - 1;
      f64 range = -(f64)upper[py * pw + px] - (f64)lower[py * pw + px];
      f64 eps = P[FLAT_REL] * range > P[FLAT_EPS] ? P[FLAT_REL] * range : P[FLAT_EPS];
      f64 strong = range <= P[RANGE_LO] ? 0 : range >= P[RANGE_HI] ? 1 : (range - P[RANGE_LO]) / (P[RANGE_HI] - P[RANGE_LO]);
      i32 flat = ((f64)fine[rowA + xa] < eps ? 1 : 0) + ((f64)fine[rowA + xb] < eps ? 1 : 0) + ((f64)fine[rowB + xa] < eps ? 1 : 0) + ((f64)fine[rowB + xb] < eps ? 1 : 0);
      flatShare[py * pw + px] = (f32)(strong * (f64)flat * 0.25);
    }
  }
  f32 *around = box_blur(flatShare, pw, ph, 2);
  for (i32 i = 0; i < pw * ph; i++) {
    f64 t = (P[FLAT_MANY] - (f64)around[i]) / (P[FLAT_MANY] - P[FLAT_SOME]);
    around[i] = (f32)(t < 0 ? 0 : t > 1 ? 1 : t);
  }
  f32 *real = blur3(min_filter(around, pw, ph, 1), pw, ph);
  for (i32 my = 0; my < mh; my++) {
    i32 from = (my >> 1) * pw;
    for (i32 mx = 0, i = my * mw; mx < mw; mx++, i++) {
      f64 detail = (f64)hidden[from + (mx >> 1)] - P[DETAIL_FREE];
      f64 texture = detail > 0 ? detail * (f64)real[from + (mx >> 1)] : 0;
      f64 rough = P[COARSE_FLOOR] + P[COARSE_SLOPE] * texture;
      coarse[i] = (f32)(strength * (rough < P[COARSE_CEIL] ? rough : P[COARSE_CEIL]));
      f64 grain = P[FINE_SLOPE] * texture > P[FINE_FLOOR] ? P[FINE_SLOPE] * texture : P[FINE_FLOOR];
      fine[i] = (f32)(strength * (grain < P[FINE_CEIL] ? grain : P[FINE_CEIL]));
    }
  }
  out[0] = (u32)coarse; out[1] = (u32)fine; out[2] = (u32)mw; out[3] = (u32)mh;
}

EXPORT(amplitude) void amplitude(const u8 *data, i32 width, i32 height, i32 factor, f64 strength, const f64 *P, u32 *out) {
  const i32 mw = (width + factor - 1) / factor;
  const i32 mh = (height + factor - 1) / factor;
  /* What is handed back first, what is only worked with after it. */
  f32 *coarse = floats(mw * mh);
  f32 *fine = floats(mw * mh);
  const u32 kept = top;
  f32 *mean = floats(mw * mh);
  const i32 fullW = width / factor;
  const i32 fullH = height / factor;
  if (factor == 2) {
    for (i32 my = 0; my < fullH; my++) {
      const u8 *p = data + 8 * my * width;
      const u8 *q = p + 4 * width;
      i32 i = my * mw;
      const i32 end = i + fullW;
      /* Two cells at a time. Whole numbers under 2^24 throughout, so the floats are exact. */
      const v128_t weights = wasm_i16x8_make(306, 601, 117, 0, 306, 601, 117, 0);
      for (; i + 2 <= end; i += 2, p += 16, q += 16) {
        const v128_t rowP = wasm_v128_load(p);
        const v128_t rowQ = wasm_v128_load(q);
        const v128_t pl = wasm_i32x4_dot_i16x8(wasm_u16x8_extend_low_u8x16(rowP), weights);
        const v128_t ph2 = wasm_i32x4_dot_i16x8(wasm_u16x8_extend_high_u8x16(rowP), weights);
        const v128_t ql = wasm_i32x4_dot_i16x8(wasm_u16x8_extend_low_u8x16(rowQ), weights);
        const v128_t qh = wasm_i32x4_dot_i16x8(wasm_u16x8_extend_high_u8x16(rowQ), weights);
        const v128_t A = wasm_i32x4_add(wasm_i32x4_shuffle(pl, ph2, 0, 2, 4, 6), wasm_i32x4_shuffle(pl, ph2, 1, 3, 5, 7));
        const v128_t B = wasm_i32x4_add(wasm_i32x4_shuffle(ql, qh, 0, 2, 4, 6), wasm_i32x4_shuffle(ql, qh, 1, 3, 5, 7));
        const v128_t pairs = wasm_i32x4_add(A, B);
        const v128_t sum = wasm_i32x4_add(pairs, wasm_i32x4_shuffle(pairs, pairs, 1, 0, 3, 2));
        const v128_t apart = wasm_i32x4_add(wasm_i32x4_abs(wasm_i32x4_sub(wasm_i32x4_shl(A, 2), sum)), wasm_i32x4_abs(wasm_i32x4_sub(wasm_i32x4_shl(B, 2), sum)));
        const v128_t deviation = wasm_i32x4_add(apart, wasm_i32x4_shuffle(apart, apart, 1, 0, 3, 2));
        const v128_t means = wasm_f32x4_mul(wasm_f32x4_convert_i32x4(sum), wasm_f32x4_splat(1.0f / 4096.0f));
        const v128_t fines = wasm_f32x4_mul(wasm_f32x4_convert_i32x4(deviation), wasm_f32x4_splat(1.0f / 16384.0f));
        mean[i] = wasm_f32x4_extract_lane(means, 0);
        mean[i + 1] = wasm_f32x4_extract_lane(means, 2);
        fine[i] = wasm_f32x4_extract_lane(fines, 0);
        fine[i + 1] = wasm_f32x4_extract_lane(fines, 2);
      }
      for (; i < end; i++, p += 8, q += 8) {
        i32 a = 306 * p[0] + 601 * p[1] + 117 * p[2];
        i32 b = 306 * p[4] + 601 * p[5] + 117 * p[6];
        i32 c = 306 * q[0] + 601 * q[1] + 117 * q[2];
        i32 d = 306 * q[4] + 601 * q[5] + 117 * q[6];
        i32 sum = a + b + c + d;
        mean[i] = (f32)((f64)sum * (1.0 / 4096.0));
        i32 da = 4 * a - sum, db = 4 * b - sum, dc = 4 * c - sum, dd = 4 * d - sum;
        fine[i] = (f32)((f64)((da < 0 ? -da : da) + (db < 0 ? -db : db) + (dc < 0 ? -dc : dc) + (dd < 0 ? -dd : dd)) * (1.0 / 16384.0));
      }
    }
  }
  f32 *cell = floats(factor * factor);
  for (i32 my = 0; my < mh; my++) {
    i32 yEnd = (my + 1) * factor; if (yEnd > height) yEnd = height;
    for (i32 mx = factor == 2 && my < fullH ? fullW : 0; mx < mw; mx++) {
      i32 xEnd = (mx + 1) * factor; if (xEnd > width) xEnd = width;
      f64 sum = 0;
      i32 n = 0;
      for (i32 y = my * factor; y < yEnd; y++) {
        const u8 *p = data + 4 * (y * width + mx * factor);
        for (i32 x = mx * factor; x < xEnd; x++, p += 4) {
          f64 v = (f64)(306 * p[0] + 601 * p[1] + 117 * p[2]) * (1.0 / 1024.0);
          cell[n++] = (f32)v;
          sum += v;
        }
      }
      f64 m = sum / (f64)n;
      f64 deviation = 0;
      for (i32 k = 0; k < n; k++) deviation += absd((f64)cell[k] - m);
      mean[my * mw + mx] = (f32)m;
      fine[my * mw + mx] = (f32)(deviation / (f64)n);
    }
  }
  amplitude_tail(coarse, fine, mean, mw, mh, strength, P, out);
  top = kept;

}

/*
 * The pass over the pixels. maps: what amplitude() handed back. tiles: the coarse and the
 * fine tile, TILE*TILE floats each. x0, xw: tile cell and weight of the first span columns,
 * after which the tile repeats (span is the width when it never does exactly). y0, wy: per
 * row. rows: room for 2*(TILE+1) floats; pix: for 2*(span+1) doubles. result: the squared
 * change and the pixels touched.
 */
EXPORT(apply) void apply(u8 *data, i32 width, i32 height, i32 factor, const u32 *maps, const f32 *tiles, const i32 *x0, const f32 *xw, i32 span, const i32 *y0, const f64 *wyOf, f32 *rows, f64 *pix, f64 *result) {
  const f32 *coarseAmp = (const f32 *)maps[0];
  const f32 *fineAmp = (const f32 *)maps[1];
  const i32 mw = (i32)maps[2];
  const f32 *coarseTile = tiles;
  const f32 *fineTile = tiles + TILE * TILE;
  f32 *coarseRow = rows;
  f32 *fineRow = rows + (TILE + 1);
  /* The two parts of this row at every column of one span: what the script works out pixel by pixel. */
  f64 *coarsePix = pix;
  f64 *finePix = pix + (span + 1);
  const v128_t greens = wasm_i16x8_make(0, -1, 0, 0, 0, -1, 0, 0);
  /* Whole numbers, summed a row at a time: the sum is exact either way, as in the script. */
  f64 squared = 0;
  f64 touched = 0;
  u32 seed = ((u32)width * 73856093u) ^ ((u32)height * 19349663u);
  for (i32 py = 0; py < height; py++) {
    const f64 wy = wyOf[py];
    const i32 rowA = y0[py] * TILE;
    const i32 rowB = ((y0[py] + 1) % TILE) * TILE;
    for (i32 c = 0; c < TILE; c++) {
      coarseRow[c] = (f32)((f64)coarseTile[rowA + c] * (1 - wy) + (f64)coarseTile[rowB + c] * wy);
      fineRow[c] = (f32)((f64)fineTile[rowA + c] * (1 - wy) + (f64)fineTile[rowB + c] * wy);
    }
    coarseRow[TILE] = coarseRow[0];
    fineRow[TILE] = fineRow[0];
    for (i32 t = 0; t < span; t++) {
      const i32 cx = x0[t];
      const f64 wx = (f64)xw[t];
      coarsePix[t] = (f64)coarseRow[cx] + ((f64)coarseRow[cx + 1] - (f64)coarseRow[cx]) * wx;
      finePix[t] = (f64)fineRow[cx] + ((f64)fineRow[cx + 1] - (f64)fineRow[cx]) * wx;
    }
    /* One more of each, so that two neighbours can be read across the end of a span. */
    coarsePix[span] = coarsePix[0];
    finePix[span] = finePix[0];
    v128_t squares = wasm_i32x4_splat(0);
    const i32 cells = (py / factor) * mw;
    u8 *p = data + 4 * py * width;
    u32 squaredInt = 0;
    u32 touchedInt = 0;
    i32 px = 0;
    i32 t = 0;
    for (i32 mx = 0; px < width; mx++) {
      const i32 at = cells + mx;
      const f64 coarse = (f64)coarseAmp[at];
      const f64 fine = (f64)fineAmp[at];
      i32 end = px + factor;
      if (end > width) end = width;
      if (factor == 2 && end - px == 2 && (*(const word *)p >> 24) != 0 && (*(const word *)(p + 4) >> 24) != 0) {
        /* The usual cell: two pixels, neither transparent. Both at once, each lane the same sums as below. */
        const u32 first = seed * 1664525u + 1013904223u;
        seed = first * 1664525u + 1013904223u;
        const v128_t change = wasm_f64x2_add(wasm_f64x2_mul(wasm_f64x2_splat(coarse), wasm_v128_load(coarsePix + t)), wasm_f64x2_mul(wasm_f64x2_splat(fine), wasm_v128_load(finePix + t)));
        const v128_t dither = wasm_f64x2_mul(wasm_f64x2_convert_low_i32x4(wasm_i32x4_make((i32)(first >> 8), (i32)(seed >> 8), 0, 0)), wasm_f64x2_splat(1.0 / 16777216.0));
        const v128_t delta = wasm_i32x4_trunc_sat_f64x2_zero(wasm_f64x2_floor(wasm_f64x2_add(change, dither)));
        const v128_t narrow = wasm_i16x8_narrow_i32x4(delta, delta);
        const v128_t before = wasm_u16x8_load8x8(p);
        const v128_t after = wasm_u8x16_narrow_i16x8(wasm_i16x8_add(before, wasm_i16x8_shuffle(narrow, narrow, 0, 0, 0, 2, 1, 1, 1, 2)), before);
        wasm_v128_store64_lane(p, after, 0);
        const v128_t moved = wasm_i16x8_sub(wasm_u16x8_extend_low_u8x16(after), before);
        squares = wasm_i32x4_add(squares, wasm_i32x4_dot_i16x8(wasm_v128_and(moved, greens), moved));
        touchedInt += 2;
        t += 2;
        if (t >= span) t -= span;
        px += 2;
        p += 8;
        continue;
      }
      for (; px < end; px++, p += 4) {
        seed = seed * 1664525u + 1013904223u;
        const i32 here = t;
        t = t + 1 == span ? 0 : t + 1;
        const u32 pixel = *(const word *)p;
        if ((pixel >> 24) == 0) continue;
        touchedInt++;
        const f64 change = coarse * coarsePix[here] + fine * finePix[here];
        /* No branch on the change being nothing: on flat colour that is a coin toss a pixel. */
        const i32 delta = (i32)__builtin_floor(change + (f64)(seed >> 8) * (1.0 / 16777216.0));
        const i32 before = (i32)((pixel >> 8) & 255u);
        i32 r = (i32)(pixel & 255u) + delta, g = before + delta, b = (i32)((pixel >> 16) & 255u) + delta;
        r = r < 0 ? 0 : r; r = r > 255 ? 255 : r;
        g = g < 0 ? 0 : g; g = g > 255 ? 255 : g;
        b = b < 0 ? 0 : b; b = b > 255 ? 255 : b;
        *(word *)p = (pixel & 0xff000000u) | (u32)r | ((u32)g << 8) | ((u32)b << 16);
        squaredInt += (u32)((g - before) * (g - before));
      }
    }
    squared += (f64)squaredInt + (f64)(wasm_i32x4_extract_lane(squares, 0) + wasm_i32x4_extract_lane(squares, 2));
    touched += (f64)touchedInt;
  }
  result[0] = squared;
  result[1] = touched;
}

/*
 * The lattice for cuts, one row of starts at one size: the sweep of readTile
 * (src/image/light.ts), operation for operation, so that both give the same numbers. A complex
 * value is one vector (re, im), and each lane does what the script does to that part. Sixteen
 * classes of cells a side.
 */
#define CLASSES 16
#define CN (CLASSES * CLASSES)

/* b times the turn k: (br wr - bi wi, bi wr + br wi) as b (wr, wr) + (bi, br) (-wi, wi). */
#define TURN(b, k) wasm_f64x2_add(wasm_f64x2_mul(b, u[k]), wasm_f64x2_mul(wasm_i64x2_shuffle(b, b, 1, 0), v[k]))

/*
 * Two steps of the transform on the four values they tie together: a with b and c with d by the
 * turn k1, then a with c by k2 and b with d by k3. The same sums as one step after the other,
 * with the values read and written once. No product where the turn is one (k nought).
 */
#define FOUR(a, b, c, d, k1, k2, k3) do { \
    if (k1) { b = TURN(b, k1); d = TURN(d, k1); } \
    const v128_t a1 = wasm_f64x2_add(a, b), b1 = wasm_f64x2_sub(a, b), c1 = wasm_f64x2_add(c, d), d1 = wasm_f64x2_sub(c, d); \
    const v128_t c2 = (k2) ? TURN(c1, k2) : c1, d2 = TURN(d1, k3); \
    a = wasm_f64x2_add(a1, c2); c = wasm_f64x2_sub(a1, c2); b = wasm_f64x2_add(b1, d2); d = wasm_f64x2_sub(b1, d2); \
  } while (0)

/* The first two steps along every line (values 4g to 4g + 3 of each), then the last two (k, k + 4, k + 8, k + 12): inner is from one value of a line to the next, outer from line to line. */
static inline __attribute__((always_inline)) void low(v128_t *x, const i32 inner, const i32 outer, const v128_t *u, const v128_t *v) {
  for (i32 g = 0; g < 4; g++) for (i32 line = 0; line < CLASSES; line++) {
    v128_t *p = x + 4 * g * inner + line * outer;
    v128_t a = p[0], b = p[inner], c = p[2 * inner], d = p[3 * inner];
    FOUR(a, b, c, d, 0, 0, 4);
    p[0] = a; p[inner] = b; p[2 * inner] = c; p[3 * inner] = d;
  }
}
static inline __attribute__((always_inline)) void high(v128_t *x, const i32 k, const i32 inner, const i32 outer, const v128_t *u, const v128_t *v) {
  for (i32 line = 0; line < CLASSES; line++) {
    v128_t *p = x + k * inner + line * outer;
    v128_t a = p[0], b = p[4 * inner], c = p[8 * inner], d = p[12 * inner];
    FOUR(a, b, c, d, 2 * k, k, k + 4);
    p[0] = a; p[4 * inner] = b; p[8 * inner] = c; p[12 * inner] = d;
  }
}

/* The transform of 16 x 16 values whose rows and columns are in bit-reversed order: along the rows, then along the columns. */
static void turned(v128_t *x, const v128_t *u, const v128_t *v) {
  low(x, 1, CLASSES, u, v);
  high(x, 0, 1, CLASSES, u, v); high(x, 1, 1, CLASSES, u, v); high(x, 2, 1, CLASSES, u, v); high(x, 3, 1, CLASSES, u, v);
  low(x, CLASSES, 1, u, v);
  high(x, 0, CLASSES, 1, u, v); high(x, 1, CLASSES, 1, u, v); high(x, 2, CLASSES, 1, u, v); high(x, 3, CLASSES, 1, u, v);
}

/* (ar er + ai ei, ar ei - ai er) as ar (er, ei) + ai (ei, -er). */
#define HELD(d) wasm_f64x2_add(wasm_f64x2_mul(ar[d], e[2 * (d)]), wasm_f64x2_mul(ai[d], e[2 * (d) + 1]))
/* The squared lengths of two values, side by side. */
#define LENGTHS(a, b) wasm_f64x2_add(wasm_i64x2_shuffle(wasm_f64x2_mul(a, a), wasm_f64x2_mul(b, b), 0, 2), wasm_i64x2_shuffle(wasm_f64x2_mul(a, a), wasm_f64x2_mul(b, b), 1, 3))

/* The last two steps along the columns, the values not kept: the greatest squared length among them. */
static inline __attribute__((always_inline)) v128_t highest(const v128_t *x, const i32 k, v128_t most, const v128_t *u, const v128_t *v) {
  v128_t other = most;
  for (i32 line = 0; line < CLASSES; line++) {
    const v128_t *p = x + k * CLASSES + line;
    v128_t a = p[0], b = p[4 * CLASSES], c = p[8 * CLASSES], d = p[12 * CLASSES];
    FOUR(a, b, c, d, 2 * k, k, k + 4);
    most = wasm_f64x2_pmax(most, LENGTHS(a, b));
    other = wasm_f64x2_pmax(other, LENGTHS(c, d));
  }
  return wasm_f64x2_pmax(most, other);
}

/*
 * conj(F(A)) F(E) for one orientation, transformed, and the greatest squared length of what
 * comes out. ar, ai: the two parts of F(A), each in both lanes; e: the key's spectrum as (re, im)
 * and (im, -re); both in the order the transform wants. x: room for the values on the way.
 */
static f64 shifts(v128_t *x, const v128_t *ar, const v128_t *ai, const v128_t *e, const v128_t *u, const v128_t *v) {
  for (i32 at = 0; at < CN; at += 4) {
    v128_t a = HELD(at), b = HELD(at + 1), c = HELD(at + 2), d = HELD(at + 3);
    FOUR(a, b, c, d, 0, 0, 4);
    x[at] = a; x[at + 1] = b; x[at + 2] = c; x[at + 3] = d;
  }
  high(x, 0, 1, CLASSES, u, v); high(x, 1, 1, CLASSES, u, v); high(x, 2, 1, CLASSES, u, v); high(x, 3, 1, CLASSES, u, v);
  low(x, CLASSES, 1, u, v);
  v128_t most = wasm_f64x2_splat(0);
  most = highest(x, 0, most, u, v); most = highest(x, 1, most, u, v); most = highest(x, 2, most, u, v); most = highest(x, 3, most, u, v);
  const f64 first = wasm_f64x2_extract_lane(most, 0), second = wasm_f64x2_extract_lane(most, 1);
  return first > second ? first : second;
}

/* One row of points: the table read between its entries, as at() of the script reads it. */
static void points(f64 *out, const f64 *row, i32 across, f64 fy, const i32 *xa, const f64 *xf, i32 count) {
  const f64 *next = row + across;
  const v128_t vy = wasm_f64x2_splat(fy);
  i32 m = 0;
  /* On a row of the table itself the row under it adds nought and nought again: it is not read. */
  if (fy == 0) for (; m + 2 <= count; m += 2) {
    const v128_t top0 = wasm_v128_load(row + xa[m]), top1 = wasm_v128_load(row + xa[m + 1]);
    const v128_t a = wasm_i64x2_shuffle(top0, top1, 0, 2), b = wasm_i64x2_shuffle(top0, top1, 1, 3);
    wasm_v128_store(out + m, wasm_f64x2_add(a, wasm_f64x2_mul(wasm_f64x2_sub(b, a), wasm_v128_load(xf + m))));
  }
  for (; m + 2 <= count; m += 2) {
    const v128_t top0 = wasm_v128_load(row + xa[m]), top1 = wasm_v128_load(row + xa[m + 1]);
    const v128_t low0 = wasm_v128_load(next + xa[m]), low1 = wasm_v128_load(next + xa[m + 1]);
    const v128_t a = wasm_i64x2_shuffle(top0, top1, 0, 2), b = wasm_i64x2_shuffle(top0, top1, 1, 3);
    const v128_t c = wasm_i64x2_shuffle(low0, low1, 0, 2), d = wasm_i64x2_shuffle(low0, low1, 1, 3);
    const v128_t fx = wasm_v128_load(xf + m);
    const v128_t along = wasm_f64x2_add(a, wasm_f64x2_mul(wasm_f64x2_sub(b, a), fx));
    const v128_t down = wasm_f64x2_add(along, wasm_f64x2_mul(wasm_f64x2_sub(c, a), vy));
    const v128_t both = wasm_f64x2_mul(wasm_f64x2_mul(wasm_f64x2_add(wasm_f64x2_sub(wasm_f64x2_sub(a, b), c), d), fx), vy);
    wasm_v128_store(out + m, wasm_f64x2_add(down, both));
  }
  for (; m < count; m++) {
    const f64 a = row[xa[m]], b = row[xa[m] + 1], c = next[xa[m]], d = next[xa[m] + 1], fx = xf[m];
    out[m] = a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
  }
}

/*
 * The means of one row of cells as places in the table of waves (64ths of a level, nought for a
 * mean of nought or less, as the script has it), eight bytes a cell with the place in the first
 * four: the whole number is added to 2^52, whose low bits are then the number itself. -1 for a
 * cell of paper. Whether there was one.
 */
static i32 places(i32 *at, const f64 *above, const f64 *below, i32 nx, i32 starts, f64 area, f64 paper) {
  const v128_t vArea = wasm_f64x2_splat(area), vPaper = wasm_f64x2_splat(paper), zero = wasm_f64x2_splat(0);
  v128_t any = zero;
  i32 m = 0;
  for (; m + 2 <= nx; m += 2) {
    const v128_t mean = wasm_f64x2_div(wasm_f64x2_add(wasm_f64x2_sub(wasm_f64x2_sub(wasm_v128_load(below + m + starts), wasm_v128_load(below + m)), wasm_v128_load(above + m + starts)), wasm_v128_load(above + m)), vArea);
    const v128_t left = wasm_f64x2_ge(mean, vPaper);
    const v128_t place = wasm_f64x2_add(wasm_f64x2_floor(wasm_f64x2_add(wasm_f64x2_mul(wasm_f64x2_pmax(zero, mean), wasm_f64x2_splat(64)), wasm_f64x2_splat(0.5))), wasm_f64x2_splat(4503599627370496.0));
    any = wasm_v128_or(any, left);
    wasm_v128_store(at + 2 * m, wasm_v128_or(place, left));
  }
  i32 some = wasm_v128_any_true(any);
  for (; m < nx; m++) {
    const f64 mean = (below[m + starts] - below[m] - above[m + starts] + above[m]) / area;
    if (mean >= paper) { at[2 * m] = -1; some = 1; }
    else at[2 * m] = mean <= 0 ? 0 : (i32)(mean * 64 + 0.5);
  }
  return some;
}

/*
 * s: the summed-area table, across entries a row. xa, xf, ya, yf: where each point of the two
 * axes lies in it. cols, rows: cells from each start. starts: starts within a cell; qy: the start
 * along y. nx: cells of all starts along x. area: of a cell. paper: a mean this high is left
 * out. whole: the points are entries of the table. wave: cos and sin by 64ths of a level. held,
 * turns, place: the key's plan. found: the best reading so far (score, start along x and y,
 * orientation, cells), and after. Nought when there was no room to work in.
 */
EXPORT(cuts) i32 cuts(const f64 *s, i32 across, const i32 *xa, const f64 *xf, const i32 *ya, const f64 *yf, const i32 *cols, const i32 *rows, i32 starts, i32 qy, i32 nx, f64 area, f64 paper, i32 whole, const f32 *wave, const f64 *held, const f64 *turns, const i32 *place, f64 *found) {
  const u32 kept = top;
  /* Per class, in rows: the sum of every start, side by side. */
  v128_t *sums = (v128_t *)alloc((u32)(CN * starts) * 16u);
  i32 *out = (i32 *)alloc((u32)starts * 4u);
  f64 *first = (f64 *)alloc((u32)(nx + starts) * 8u);
  f64 *second = (f64 *)alloc((u32)(nx + starts) * 8u);
  i32 *at = (i32 *)alloc((u32)(nx + 2) * 8u);
  v128_t *a = (v128_t *)alloc(4u * CN * 16u);
  if (!sums || !out || !first || !second || !at || !a) { top = kept; return 0; }
  v128_t *ar = a + CN, *ai = ar + CN, *x = ai + CN;
  v128_t u[CLASSES / 2], v[CLASSES / 2];
  for (i32 k = 0; k < CLASSES / 2; k++) {
    u[k] = wasm_f64x2_splat(turns[2 * k]);
    v[k] = wasm_f64x2_make(-turns[2 * k + 1], turns[2 * k + 1]);
  }
  const v128_t zero = wasm_f64x2_splat(0);
  const i32 high = rows[qy];
  for (i32 i = 0; i < CN * starts; i++) sums[i] = zero;
  for (i32 i = 0; i < starts; i++) out[i] = 0;
  /* Two rows of points: the corners above and below one row of cells. At the size the picture was marked at they are rows of the table itself. */
  const f64 *above = first, *below = second;
  if (whole) above = s + ya[qy] * across;
  else points(first, s + ya[qy] * across, across, yf[qy], xa, xf, nx + starts);
  for (i32 j = 0; j < high; j++) {
    const i32 n = qy + starts * (j + 1);
    if (whole) below = s + ya[n] * across;
    else { f64 *to = above == first ? second : first; points(to, s + ya[n] * across, across, yf[n], xa, xf, nx + starts); below = to; }
    /* Each cell's mean goes to the sums of its class and start, as cos and sin of its place on the lattice; a cell of paper is counted as left out. */
    const i32 some = places(at, above, below, nx, starts, area, paper);
    for (i32 i = 0, m = 0; m < nx; i++) {
      v128_t *slot = sums + ((j % CLASSES) * CLASSES + i % CLASSES) * starts;
      const i32 end = nx - m < starts ? nx - m : starts;
      if (some) {
        for (i32 q = 0; q < end; q++, m++) {
          if (at[2 * m] < 0) out[q]++;
          else slot[q] = wasm_f64x2_add(slot[q], wasm_f64x2_promote_low_f32x4(wasm_v128_load64_zero(wave + 2 * at[2 * m])));
        }
      } else for (i32 q = 0; q < end; q++, m++) slot[q] = wasm_f64x2_add(slot[q], wasm_f64x2_promote_low_f32x4(wasm_v128_load64_zero(wave + 2 * at[2 * m])));
    }
    above = below;
  }
  for (i32 qx = 0; qx < starts; qx++) {
    const i32 n = high * cols[qx] - out[qx];
    if (high * cols[qx] < 48 || n < 48) continue;
    f64 energy = 0;
    for (i32 p = 0; p < CN; p++) {
      const v128_t value = sums[p * starts + qx], square = wasm_f64x2_mul(value, value);
      energy += wasm_f64x2_extract_lane(square, 0) + wasm_f64x2_extract_lane(square, 1);
      a[place[p]] = value;
    }
    turned(a, u, v);
    for (i32 d = 0; d < CN; d++) {
      const v128_t value = a[place[d]];
      ar[d] = wasm_i64x2_shuffle(value, value, 0, 0);
      ai[d] = wasm_i64x2_shuffle(value, value, 1, 1);
    }
    for (i32 o = 0; o < 8; o++) {
      /* The second transform is not scaled back: CN times the sum. */
      const f64 most = shifts(x, ar, ai, (const v128_t *)(held + o * 4 * CN), u, v);
      const f64 z = wasm_f64x2_extract_lane(wasm_f64x2_sqrt(wasm_f64x2_splat(most / (f64)(CN * CN) / (energy / 2))), 0);
      if (z > found[0]) { found[0] = z; found[1] = (f64)qx; found[2] = (f64)qy; found[3] = (f64)o; found[4] = (f64)n; }
    }
  }
  top = kept;
  return 1;
}

/*
 * The transforms and the fold of the tile's detector (src/fft.ts, src/image/mark.ts), operation
 * for operation. A complex value is one vector (re, im).
 */

/* One step of the transform between the values at a and at b, count of them side by side: no product where the turn is one. */
static inline __attribute__((always_inline)) void plain(v128_t *a, v128_t *b, i32 count) {
  for (i32 i = 0; i < count; i++) {
    const v128_t p = a[i], q = b[i];
    b[i] = wasm_f64x2_sub(p, q);
    a[i] = wasm_f64x2_add(p, q);
  }
}
static inline __attribute__((always_inline)) void turning(v128_t *a, v128_t *b, i32 count, v128_t wr, v128_t wi) {
  for (i32 i = 0; i < count; i++) {
    const v128_t p = a[i], q = b[i];
    const v128_t t = wasm_f64x2_add(wasm_f64x2_mul(q, wr), wasm_f64x2_mul(wasm_i64x2_shuffle(q, q, 1, 0), wi));
    b[i] = wasm_f64x2_sub(p, t);
    a[i] = wasm_f64x2_add(p, t);
  }
}

/* Columns transformed together at a time: what they hold stays in the nearer cache through every step. */
#define TOGETHER 64

/*
 * fft2d: n x n values in place. turns: for k under n / 2, (wr, wr) and (-wi, wi) of the turn by
 * k / n, the way of this transform (forward or back); rev: the bit-reversed order.
 */
EXPORT(fft2) void fft2(v128_t *x, i32 n, i32 inverse, const v128_t *turns, const u32 *rev) {
  const v128_t scale = wasm_f64x2_splat(1.0 / (f64)n);
  for (i32 row = 0; row < n; row++) {
    v128_t *p = x + row * n;
    /* A row of noughts stays one. */
    const f64 *values = (const f64 *)p;
    i32 at = 0;
    while (at < 2 * n && values[at] == 0) at++;
    if (at == 2 * n) continue;
    for (i32 i = 0; i < n; i++) {
      const i32 j = (i32)rev[i];
      if (i < j) { const v128_t t = p[i]; p[i] = p[j]; p[j] = t; }
    }
    for (i32 size = 2; size <= n; size <<= 1) {
      const i32 half = size >> 1, step = n / size;
      for (i32 start = 0; start < n; start += size) {
        plain(p + start, p + start + half, 1);
        for (i32 k = 1; k < half; k++) turning(p + start + k, p + start + k + half, 1, turns[2 * k * step], turns[2 * k * step + 1]);
      }
    }
    if (inverse) for (i32 i = 0; i < n; i++) p[i] = wasm_f64x2_mul(p[i], scale);
  }
  for (i32 i = 0; i < n; i++) {
    const i32 j = (i32)rev[i];
    if (i < j) for (i32 c = 0; c < n; c++) { const v128_t t = x[i * n + c]; x[i * n + c] = x[j * n + c]; x[j * n + c] = t; }
  }
  for (i32 from = 0; from < n; from += TOGETHER) {
    const i32 count = n - from < TOGETHER ? n - from : TOGETHER;
    for (i32 size = 2; size <= n; size <<= 1) {
      const i32 half = size >> 1, step = n / size;
      for (i32 start = 0; start < n; start += size) {
        plain(x + start * n + from, x + (start + half) * n + from, count);
        for (i32 k = 1; k < half; k++) turning(x + (start + k) * n + from, x + (start + k + half) * n + from, count, turns[2 * k * step], turns[2 * k * step + 1]);
      }
    }
  }
  if (inverse) for (i32 i = 0; i < n * n; i++) x[i] = wasm_f64x2_mul(x[i], scale);
}

/*
 * crossSpectrum's fold: every pixel of the whitened picture into the bin of an n x n grid its
 * place along the tile axes (fu, fv) falls in, in the order the script adds them; then each bin
 * over the root of its count, as the real part of grid.
 */
EXPORT(fold) void fold(const f32 *values, i32 width, i32 height, f64 fu0, f64 fu1, f64 fv0, f64 fv1, i32 n, f64 *acc, u32 *count, f64 *grid, i32 *bins) {
  for (i32 i = 0; i < n * n; i++) { acc[i] = 0; count[i] = 0; }
  const f64 size = (f64)n;
  if (fu1 == 0 && fv0 == 0) {
    /* Upright grid: the bin of a pixel is its column's bin plus its row's, and a bin holds as many pixels as its row has rows times its column has columns. */
    u32 *across = (u32 *)grid, *down = across + n;
    for (i32 i = 0; i < 2 * n; i++) across[i] = 0;
    for (i32 x = 0; x < width; x++) {
      const f64 phase = (f64)x * fu0;
      const i32 bin = (i32)__builtin_floor((phase - __builtin_floor(phase)) * size);
      bins[x] = bin < n - 1 ? bin : n - 1;
      across[bins[x]]++;
    }
    for (i32 y = 0; y < height; y++) {
      const f64 phase = (f64)y * fv1;
      i32 base = (i32)__builtin_floor((phase - __builtin_floor(phase)) * size);
      base = base < n - 1 ? base : n - 1;
      down[base]++;
      f64 *into = acc + base * n;
      const f32 *row = values + y * width;
      for (i32 x = 0; x < width; x++) into[bins[x]] += (f64)row[x];
    }
    for (i32 v = 0; v < n; v++) for (i32 u = 0; u < n; u++) count[v * n + u] = down[v] * across[u];
  } else {
    /* The two bins of a pixel as doubles (whole numbers this small are exact), the lower of each and n - 1, the two as one number, and that number from the low bits of its sum with 2^52. */
    const v128_t step = wasm_f64x2_make(fu0, fv0), vn = wasm_f64x2_splat(size);
    const v128_t most = wasm_f64x2_splat(size - 1), by = wasm_f64x2_make(1, size), whole = wasm_f64x2_splat(4503599627370496.0);
    for (i32 y = 0; y < height; y++) {
      const f32 *row = values + y * width;
      v128_t p = wasm_f64x2_make((f64)y * fu1, (f64)y * fv1);
      for (i32 x = 0; x < width; x++) {
        const v128_t at = wasm_f64x2_mul(wasm_f64x2_pmin(most, wasm_f64x2_floor(wasm_f64x2_mul(wasm_f64x2_sub(p, wasm_f64x2_floor(p)), vn))), by);
        const i32 bin = wasm_i32x4_extract_lane(wasm_f64x2_add(wasm_f64x2_add(at, wasm_i64x2_shuffle(at, at, 1, 1)), whole), 0);
        acc[bin] += (f64)row[x];
        count[bin]++;
        p = wasm_f64x2_add(p, step);
      }
    }
  }
  for (i32 i = 0; i < n * n; i++) {
    grid[2 * i] = count[i] ? acc[i] / wasm_f64x2_extract_lane(wasm_f64x2_sqrt(wasm_f64x2_splat((f64)count[i])), 0) : 0;
    grid[2 * i + 1] = 0;
  }
}

/*
 * The rest of crossSpectrum: at each of the plan's bins, the grid's value times the key's over
 * the grid's own length (the length worked out as the script works it out: each part over the
 * greater, the root of the sum of their squares, times the greater).
 */
EXPORT(cross) void cross(const f64 *grid, const i32 *index, const f64 *keyRe, const f64 *keyIm, i32 bins, f64 *re, f64 *im) {
  for (i32 k = 0; k < bins; k++) {
    const i32 i = index[k];
    const f64 fr = grid[2 * i], fi = grid[2 * i + 1];
    const f64 a = absd(fr), b = absd(fi);
    const f64 most = a > b ? a : b;
    f64 length = 0;
    if (most > 0) {
      const f64 p = a / most, q = b / most;
      length = wasm_f64x2_extract_lane(wasm_f64x2_sqrt(wasm_f64x2_splat(p * p + q * q)), 0) * most;
    }
    const f64 norm = 1 / (length + 1e-12);
    re[k] = (fr * keyRe[k] - fi * keyIm[k]) * norm;
    im[k] = (fr * keyIm[k] + fi * keyRe[k]) * norm;
  }
}

/*
 * searchSquareGrids for one turn of the constellation: for every period, the capped heights of
 * its points in the spectrum summed (the coarse half, then the fine one) and how many of each
 * fell inside. cos, sin: the points turned, times n; split: the points of the coarse half;
 * inverse: one over each period, an even count of them (nought, which puts every point at the
 * middle and so outside, where one was added to make it even); least: the squared radius under
 * which a point does not count. sums: four runs of periods: the two sums, then the two counts.
 *
 * Two periods at a time, side by side. A point outside is looked up all the same, somewhere in
 * the spectrum, and adds nought. Math.round of the script is the whole number above, less one
 * when that is more than a half away; a whole number in a double is read from the low bits of
 * its sum with 2^52 (and 2^20 more, a whole number of rows, so that one under nought is read too).
 */
EXPORT(rings) void rings(const f32 *peaks, i32 n, const f64 *cos, const f64 *sin, i32 count, i32 split, const f64 *inverse, i32 periods, f64 least, f64 cap, f64 *sums) {
  for (i32 p = 0; p < 4 * periods; p++) sums[p] = 0;
  const v128_t high = wasm_f64x2_splat((f64)(n / 2 - 1)), low = wasm_f64x2_splat((f64)(1 - n / 2)), vleast = wasm_f64x2_splat(least), vcap = wasm_f64x2_splat(cap);
  const v128_t one = wasm_f64x2_splat(1), half = wasm_f64x2_splat(0.5), whole = wasm_f64x2_splat(4503599627370496.0 + 1048576.0);
  const v128_t wrap = wasm_i32x4_splat(n - 1), across = wasm_i32x4_splat(n);
  for (i32 i = 0; i < count; i++) {
    const v128_t c = wasm_f64x2_splat(cos[i]), s = wasm_f64x2_splat(sin[i]);
    f64 *sum = sums + (i < split ? 0 : periods), *inside = sum + 2 * periods;
    for (i32 p = 0; p < periods; p += 2) {
      const v128_t by = wasm_v128_load(inverse + p);
      const v128_t x = wasm_f64x2_mul(c, by), y = wasm_f64x2_mul(s, by);
      const v128_t xu = wasm_f64x2_ceil(x), yu = wasm_f64x2_ceil(y);
      const v128_t kx = wasm_v128_bitselect(wasm_f64x2_sub(xu, one), xu, wasm_f64x2_gt(wasm_f64x2_sub(xu, half), x));
      const v128_t ky = wasm_v128_bitselect(wasm_f64x2_sub(yu, one), yu, wasm_f64x2_gt(wasm_f64x2_sub(yu, half), y));
      const v128_t within = wasm_v128_and(wasm_v128_and(wasm_f64x2_lt(kx, high), wasm_f64x2_gt(kx, low)), wasm_v128_and(wasm_f64x2_lt(ky, high), wasm_f64x2_gt(ky, low)));
      const v128_t counts = wasm_v128_and(within, wasm_f64x2_ge(wasm_f64x2_add(wasm_f64x2_mul(kx, kx), wasm_f64x2_mul(ky, ky)), vleast));
      const v128_t at = wasm_i32x4_add(wasm_i32x4_mul(wasm_v128_and(wasm_f64x2_add(ky, whole), wrap), across), wasm_v128_and(wasm_f64x2_add(kx, whole), wrap));
      const v128_t value = wasm_f64x2_make((f64)peaks[wasm_i32x4_extract_lane(at, 0)], (f64)peaks[wasm_i32x4_extract_lane(at, 2)]);
      wasm_v128_store(sum + p, wasm_f64x2_add(wasm_v128_load(sum + p), wasm_v128_and(wasm_f64x2_pmin(value, vcap), counts)));
      wasm_v128_store(inside + p, wasm_f64x2_add(wasm_v128_load(inside + p), wasm_v128_and(one, counts)));
    }
  }
}

/*
 * turnOf's measure of one angle (src/image/turn.ts): every edge (xs, ys: where it is; gxs, gys:
 * which way the brightness climbs) shared between the two lines of the turned rows or columns it
 * lies between; the sum of the squares of what the lines gathered. c, s: cos and sin of the
 * angle. sums: room for the lines of the columns, then of the rows. count is even: an edge that
 * climbs by nought, added to make it so, adds nought.
 *
 * Two edges at a time, side by side, and nothing decided by a jump: which way an edge runs is as
 * good as chance in a picture of texture. Both of its places are worked out and the one wanted
 * picked out; its line is a whole number in a double, read from the low bits of its sum with 2^52.
 */
EXPORT(sharp) f64 sharp(const f64 *xs, const f64 *ys, const f64 *gxs, const f64 *gys, i32 count, f64 c, f64 s, f64 reach, f64 *sums, i32 lines) {
  for (i32 k = 0; k < 2 * lines; k++) sums[k] = 0;
  const v128_t vc = wasm_f64x2_splat(c), vs = wasm_f64x2_splat(s), vm = wasm_f64x2_splat(-s);
  const v128_t vreach = wasm_f64x2_splat(reach), whole = wasm_f64x2_splat(4503599627370496.0), one = wasm_f64x2_splat(1), rowsAt = wasm_f64x2_splat((f64)lines);
  for (i32 k = 0; k < count; k += 2) {
    const v128_t x = wasm_v128_load(xs + k), y = wasm_v128_load(ys + k), gx = wasm_v128_load(gxs + k), gy = wasm_v128_load(gys + k);
    const v128_t along = wasm_f64x2_abs(wasm_f64x2_add(wasm_f64x2_mul(gx, vc), wasm_f64x2_mul(gy, vs)));
    const v128_t across = wasm_f64x2_abs(wasm_f64x2_add(wasm_f64x2_mul(gy, vc), wasm_f64x2_mul(gx, vm)));
    /* An edge along the turned rows climbs across them. */
    const v128_t isRow = wasm_f64x2_gt(across, along);
    const v128_t onCols = wasm_f64x2_add(wasm_f64x2_mul(x, vc), wasm_f64x2_mul(y, vs));
    const v128_t onRows = wasm_f64x2_add(wasm_f64x2_mul(y, vc), wasm_f64x2_mul(x, vm));
    const v128_t at = wasm_f64x2_add(wasm_v128_bitselect(onRows, onCols, isRow), vreach);
    const v128_t low = wasm_f64x2_floor(at), part = wasm_f64x2_sub(at, low);
    const v128_t weight = wasm_f64x2_pmax(along, across);
    const v128_t first = wasm_f64x2_mul(weight, wasm_f64x2_sub(one, part)), second = wasm_f64x2_mul(weight, part);
    const v128_t where = wasm_f64x2_add(wasm_f64x2_add(low, wasm_v128_and(isRow, rowsAt)), whole);
    /* One number at a time, the first edge before the second: the order the script adds in. */
    f64 *into = sums + wasm_i32x4_extract_lane(where, 0);
    into[0] += wasm_f64x2_extract_lane(first, 0);
    into[1] += wasm_f64x2_extract_lane(second, 0);
    into = sums + wasm_i32x4_extract_lane(where, 2);
    into[0] += wasm_f64x2_extract_lane(first, 1);
    into[1] += wasm_f64x2_extract_lane(second, 1);
  }
  f64 sum = 0;
  for (i32 k = 0; k < lines; k++) sum += sums[lines + k] * sums[lines + k] + sums[k] * sums[k];
  return sum;
}

/* fours of src/image/light.ts: the mean of four pixels onward along the rows (stride 1) or down the columns (stride w), the last three of a line taking its end again. */
EXPORT(fours) void fours(const f32 *y, i32 w, i32 h, i32 along, f32 *out) {
  const i32 stride = along ? 1 : w, n = along ? w : h;
  for (i32 j = 0, p = 0; j < h; j++) {
    /* Where the four are all there: every pixel of the row but its last three, or of every row but the last three. */
    const i32 plain = along ? (w > 3 ? w - 3 : 0) : (j + 3 < h ? w : 0);
    i32 i = 0;
    for (; i < plain; i++, p++) out[p] = (f32)(((f64)y[p] + (f64)y[p + stride] + (f64)y[p + 2 * stride] + (f64)y[p + 3 * stride]) / 4);
    for (; i < w; i++, p++) {
      const i32 a = along ? i : j;
      f64 sum = 0;
      for (i32 k = 0; k < 4; k++) sum += (f64)y[p + ((a + k < n - 1 ? a + k : n - 1) - a) * stride];
      out[p] = (f32)(sum / 4);
    }
  }
}

/*
 * The first half of borders of src/image/light.ts: for every boundary between two columns (or
 * rows) lag apart, the longest stretch along which brightness steps across it by two levels or
 * more (gaps of two forgiven), and the steps summed over it. state: three whole numbers a
 * boundary; sums: two doubles a boundary.
 */
EXPORT(borders) void borders(const f32 *y, i32 w, i32 h, i32 vertical, i32 lag, f32 *run, f32 *mag, i32 *state, f64 *sums) {
  const i32 n = vertical ? w : h, m = vertical ? h : w;
  for (i32 a = 0; a <= n; a++) { run[a] = 0; mag[a] = 0; state[3 * a] = 0; state[3 * a + 1] = 0; state[3 * a + 2] = 0; sums[2 * a] = 0; sums[2 * a + 1] = 0; }
  if (vertical) {
    /* Every boundary at once, a row of the picture at a time. */
    for (i32 b = 0; b < m; b++) {
      const f32 *row = y + b * w;
      for (i32 a = lag; a <= n - lag; a++) {
        const f64 d = absd((f64)row[a] - (f64)row[a - lag]);
        i32 *at = state + 3 * a;
        if (d >= 2) {
          const i32 length = at[1] + at[2] + 1;
          at[1] = length; at[2] = 0; sums[2 * a] += d;
          if (length > at[0]) { at[0] = length; sums[2 * a + 1] = sums[2 * a]; }
        } else if (at[1] && at[2] < 2) at[2]++;
        else if (at[1]) { at[1] = 0; at[2] = 0; sums[2 * a] = 0; }
      }
    }
    for (i32 a = lag; a <= n - lag; a++) { run[a] = (f32)state[3 * a]; mag[a] = (f32)sums[2 * a + 1]; }
  } else {
    const i32 back = w * lag;
    for (i32 a = lag; a <= n - lag; a++) {
      const f32 *row = y + a * w;
      i32 best = 0, length = 0, gap = 0;
      f64 sum = 0, bestMag = 0;
      for (i32 b = 0; b < m; b++) {
        const f64 d = absd((f64)row[b] - (f64)row[b - back]);
        if (d >= 2) { length += gap + 1; gap = 0; sum += d; if (length > best) { best = length; bestMag = sum; } }
        else if (length && gap < 2) gap++;
        else { length = 0; sum = 0; gap = 0; }
      }
      run[a] = (f32)best; mag[a] = (f32)bestMag;
    }
  }
}

/*
 * turnedBack of src/image/turn.ts: the copy turned about its middle onto paper width x height,
 * each pixel read between four of the copy's. c, s: cos and sin of the angle; paper: the pixel
 * that is written where the copy does not reach. The four channels of a pixel side by side as
 * doubles; a byte is the nearest whole number, of two as near the even one, as the script's
 * clamped bytes are.
 */
EXPORT(upright) void upright(const u8 *src, i32 w, i32 h, u8 *out, i32 width, i32 height, f64 c, f64 s, u32 paper) {
  const f64 midX = (f64)(width - 1) / 2, midY = (f64)(height - 1) / 2, fromX = (f64)(w - 1) / 2, fromY = (f64)(h - 1) / 2;
  const f64 right = (f64)(w - 1), bottom = (f64)(h - 1);
  const v128_t whole = wasm_f64x2_splat(4503599627370496.0), solid = wasm_i32x4_splat((i32)0xff000000), colour = wasm_i32x4_splat(0x00ffffff);
  for (i32 j = 0; j < height; j++) {
    const f64 dy = (f64)j - midY, ys = dy * s, yc = dy * c;
    word *to = (word *)(out + 4 * j * width);
    for (i32 i = 0; i < width; i++) {
      const f64 dx = (f64)i - midX;
      const f64 sx = dx * c - ys + fromX, sy = dx * s + yc + fromY;
      const f64 x0 = __builtin_floor(sx), y0 = __builtin_floor(sy);
      if (x0 < 0 || y0 < 0 || x0 >= right || y0 >= bottom) { to[i] = paper; continue; }
      const v128_t at = wasm_f64x2_add(wasm_f64x2_make(x0, y0), whole);
      const u8 *p = src + 4 * (wasm_i32x4_extract_lane(at, 2) * w + wasm_i32x4_extract_lane(at, 0));
      const v128_t fx = wasm_f64x2_splat(sx - x0), fy = wasm_f64x2_splat(sy - y0), one = wasm_f64x2_splat(1);
      const v128_t gx = wasm_f64x2_sub(one, fx), gy = wasm_f64x2_sub(one, fy);
      /* Two pixels of the row and the two under them, a number of 32 bits a channel; red and green side by side, then blue (and alpha, not kept). */
      const v128_t above = wasm_u16x8_extend_low_u8x16(wasm_v128_load64_zero(p)), under = wasm_u16x8_extend_low_u8x16(wasm_v128_load64_zero(p + 4 * w));
      const v128_t a = wasm_u32x4_extend_low_u16x8(above), b = wasm_u32x4_extend_high_u16x8(above), e = wasm_u32x4_extend_low_u16x8(under), f = wasm_u32x4_extend_high_u16x8(under);
      const v128_t top0 = wasm_f64x2_add(wasm_f64x2_mul(wasm_f64x2_convert_low_i32x4(a), gx), wasm_f64x2_mul(wasm_f64x2_convert_low_i32x4(b), fx));
      const v128_t top1 = wasm_f64x2_add(wasm_f64x2_mul(wasm_f64x2_convert_low_i32x4(wasm_i32x4_shuffle(a, a, 2, 3, 2, 3)), gx), wasm_f64x2_mul(wasm_f64x2_convert_low_i32x4(wasm_i32x4_shuffle(b, b, 2, 3, 2, 3)), fx));
      const v128_t low0 = wasm_f64x2_add(wasm_f64x2_mul(wasm_f64x2_convert_low_i32x4(e), gx), wasm_f64x2_mul(wasm_f64x2_convert_low_i32x4(f), fx));
      const v128_t low1 = wasm_f64x2_add(wasm_f64x2_mul(wasm_f64x2_convert_low_i32x4(wasm_i32x4_shuffle(e, e, 2, 3, 2, 3)), gx), wasm_f64x2_mul(wasm_f64x2_convert_low_i32x4(wasm_i32x4_shuffle(f, f, 2, 3, 2, 3)), fx));
      const v128_t rg = wasm_f64x2_add(wasm_f64x2_nearest(wasm_f64x2_add(wasm_f64x2_mul(top0, gy), wasm_f64x2_mul(low0, fy))), whole);
      const v128_t ba = wasm_f64x2_add(wasm_f64x2_nearest(wasm_f64x2_add(wasm_f64x2_mul(top1, gy), wasm_f64x2_mul(low1, fy))), whole);
      const v128_t bytes = wasm_i32x4_shuffle(rg, ba, 0, 2, 4, 6);
      const v128_t narrow = wasm_u16x8_narrow_i32x4(bytes, bytes);
      to[i] = (word)wasm_i32x4_extract_lane(wasm_v128_or(wasm_v128_and(wasm_u8x16_narrow_i16x8(narrow, narrow), colour), solid), 0);
    }
  }
}

/* boxBlur of src/image/mark.ts: along the rows into tmp, then down the columns, every column's running sum (sums) kept while the picture is walked along its rows. */
static void blur(const f32 *src, f32 *tmp, f32 *out, f64 *sums, i32 w, i32 h, i32 radius) {
  const f64 span = (f64)(2 * radius + 1);
  for (i32 y = 0; y < h; y++) {
    const f32 *row = src + y * w;
    f32 *to = tmp + y * w;
    f64 sum = 0;
    for (i32 k = -radius; k <= radius; k++) sum += (f64)row[clampi(k, 0, w - 1)];
    for (i32 x = 0; x < w; x++) {
      to[x] = (f32)(sum / span);
      const i32 in = x + radius + 1 < w - 1 ? x + radius + 1 : w - 1, gone = x - radius > 0 ? x - radius : 0;
      sum += (f64)row[in] - (f64)row[gone];
    }
  }
  for (i32 x = 0; x < w; x++) sums[x] = 0;
  for (i32 k = -radius; k <= radius; k++) {
    const f32 *row = tmp + clampi(k, 0, h - 1) * w;
    for (i32 x = 0; x < w; x++) sums[x] += (f64)row[x];
  }
  for (i32 y = 0; y < h; y++) {
    const f32 *in = tmp + (y + radius + 1 < h - 1 ? y + radius + 1 : h - 1) * w, *gone = tmp + (y - radius > 0 ? y - radius : 0) * w;
    f32 *to = out + y * w;
    for (i32 x = 0; x < w; x++) {
      to[x] = (f32)(sums[x] / span);
      sums[x] += (f64)in[x] - (f64)gone[x];
    }
  }
}

/*
 * whiten of src/image/mark.ts: the luminance (full, of the picture as it is) reduced by a whole
 * factor, high-passed and normalised by local contrast, into values. Nought when there was no
 * room to work in.
 */
EXPORT(whiten) i32 whiten(const f32 *full, i32 across, i32 down, i32 factor, f32 *values) {
  const u32 kept = top;
  const i32 width = factor > 1 ? across / factor : across, height = factor > 1 ? down / factor : down, n = width * height;
  f32 *tmp = floats(n), *a = floats(n), *b = floats(n), *c = floats(n);
  f32 *reduced = factor > 1 ? floats(n) : (f32 *)1;
  f64 *sums = (f64 *)alloc((u32)width * 8u);
  if (!tmp || !a || !b || !c || !reduced || !sums) { top = kept; return 0; }
  const f32 *y = full;
  if (factor > 1) {
    const f64 area = (f64)(factor * factor);
    for (i32 py = 0; py < height; py++) for (i32 px = 0; px < width; px++) {
      f64 sum = 0;
      for (i32 dy = 0; dy < factor; dy++) {
        const f32 *row = full + (py * factor + dy) * across + px * factor;
        for (i32 dx = 0; dx < factor; dx++) sum += (f64)row[dx];
      }
      reduced[py * width + px] = (f32)(sum / area);
    }
    y = reduced;
  }
  blur(y, tmp, a, sums, width, height, 4);
  blur(a, tmp, b, sums, width, height, 4);
  /* a: what is left of the picture without its slow changes; b: its square. */
  for (i32 i = 0; i < n; i++) {
    a[i] = (f32)((f64)y[i] - (f64)b[i]);
    b[i] = (f32)((f64)a[i] * (f64)a[i]);
  }
  blur(b, tmp, c, sums, width, height, 6);
  for (i32 i = 0; i < n; i++) {
    const f64 v = (f64)a[i] / wasm_f64x2_extract_lane(wasm_f64x2_sqrt(wasm_f64x2_splat((f64)c[i] + 1.5)), 0);
    values[i] = (f32)(v > 3 ? 3 : v < -3 ? -3 : v);
  }
  top = kept;
  return 1;
}

/*
 * One reading of readBound of src/image/light.ts: the cells of a frame (cs: cos and sin of each
 * one's place, in pairs, in the picture's own order) held against the lattice a bound key has
 * for a signature. h1, h2: what the key makes of the signature; the offsets are boundDither's,
 * four cells at a time (n is a multiple of four). turns: cos and sin, in pairs, of 256ths of a
 * turn. The squared length of the sum, which is added up a cell at a time as the script adds it.
 */
EXPORT(bound) f64 bound(const f64 *cs, i32 n, u32 h1, u32 h2, const f64 *turns) {
  const v128_t a = wasm_i32x4_splat((i32)0x85ebca6b), b = wasm_i32x4_splat((i32)0xc2b2ae35), second = wasm_i32x4_splat((i32)h2);
  const v128_t flip = wasm_i64x2_make(0, (long long)0x8000000000000000ull);
  v128_t sum = wasm_f64x2_splat(0);
  for (i32 i = 0; i < n; i += 4) {
    v128_t x = wasm_i32x4_add(wasm_i32x4_splat((i32)h1), wasm_i32x4_mul(wasm_i32x4_make(i + 1, i + 2, i + 3, i + 4), wasm_i32x4_splat((i32)0x9e3779b1)));
    x = wasm_i32x4_mul(wasm_v128_xor(x, wasm_u32x4_shr(x, 16)), a);
    x = wasm_i32x4_mul(wasm_v128_xor(x, wasm_u32x4_shr(x, 13)), b);
    x = wasm_v128_xor(wasm_v128_xor(x, wasm_u32x4_shr(x, 16)), second);
    x = wasm_i32x4_mul(wasm_v128_xor(x, wasm_u32x4_shr(x, 16)), a);
    x = wasm_i32x4_mul(wasm_v128_xor(x, wasm_u32x4_shr(x, 13)), b);
    x = wasm_u32x4_shr(wasm_v128_xor(x, wasm_u32x4_shr(x, 16)), 24);
    /* (c dc + s ds, s dc - c ds) as (c, s) (dc, dc) + (s, c) (ds, -ds). */
#define CELL(k) do { \
      const v128_t cell = wasm_v128_load(cs + 2 * (i + k)), turn = wasm_v128_load(turns + 2 * (u32)wasm_i32x4_extract_lane(x, k)); \
      sum = wasm_f64x2_add(sum, wasm_f64x2_add(wasm_f64x2_mul(cell, wasm_i64x2_shuffle(turn, turn, 0, 0)), wasm_f64x2_mul(wasm_i64x2_shuffle(cell, cell, 1, 0), wasm_v128_xor(wasm_i64x2_shuffle(turn, turn, 1, 1), flip)))); \
    } while (0)
    CELL(0); CELL(1); CELL(2); CELL(3);
  }
  const v128_t square = wasm_f64x2_mul(sum, sum);
  return wasm_f64x2_extract_lane(square, 0) + wasm_f64x2_extract_lane(square, 1);
}

/*
 * The embedder of the light (src/image/light.ts and src/image/content.ts): its passes over the
 * pixels and its solve, operation for operation as the script does them (doubles for every
 * intermediate, floats where the script keeps Float32Array storage), so both write the same
 * pixels. None of these allocate: the script hands them all their room.
 */

static f64 floord(f64 v) { return __builtin_floor(v); }

/* The luma of one row of pixels (luma of light.ts), two at a time. */
static void light_luma(const u8 *d, i32 n, f32 *y) {
  const v128_t c299 = wasm_f64x2_splat(0.299), c587 = wasm_f64x2_splat(0.587), c114 = wasm_f64x2_splat(0.114);
  i32 i = 0;
  for (; i + 2 <= n; i += 2) {
    const v128_t wide = wasm_u16x8_extend_low_u8x16(wasm_v128_load64_zero(d + 4 * i));
    const v128_t lo = wasm_u32x4_extend_low_u16x8(wide), hi = wasm_u32x4_extend_high_u16x8(wide);
    const v128_t rg = wasm_i32x4_shuffle(lo, hi, 0, 4, 1, 5), ba = wasm_i32x4_shuffle(lo, hi, 2, 6, 3, 7);
    const v128_t r = wasm_f64x2_convert_low_i32x4(rg), g = wasm_f64x2_convert_low_i32x4(wasm_i32x4_shuffle(rg, rg, 2, 3, 2, 3)), b = wasm_f64x2_convert_low_i32x4(ba);
    const v128_t luma = wasm_f64x2_add(wasm_f64x2_add(wasm_f64x2_mul(c299, r), wasm_f64x2_mul(c587, g)), wasm_f64x2_mul(c114, b));
    wasm_v128_store64_lane(y + i, wasm_f32x4_demote_f64x2_zero(luma), 0);
  }
  for (; i < n; i++) y[i] = (f32)(0.299 * (f64)d[4 * i] + 0.587 * (f64)d[4 * i + 1] + 0.114 * (f64)d[4 * i + 2]);
}

/* One row j of the summed-area table s ((w + 1) x (h + 1)) of y; with rooms, of whether each pixel has light left to gain. Row j - 1 is done. */
static void light_integral_row(const f32 *y, i32 w, i32 j, f64 *s, i32 rooms) {
  const i32 W = w + 1;
  const f32 *v = y + j * w;
  const f64 *above = s + j * W;
  f64 *here = s + (j + 1) * W;
  f64 row = 0;
  here[0] = 0;
  if (rooms) for (i32 i = 0; i < w; i++) { row += (f64)v[i] <= 252.0 ? 1.0 : 0.0; here[i + 1] = above[i + 1] + row; }
  else for (i32 i = 0; i < w; i++) { row += (f64)v[i]; here[i + 1] = above[i + 1] + row; }
}

/*
 * Rows j and j + 1 of the table at once: the running sums along the two rows are two chains that
 * do not wait for each other, and each entry is still the one above it plus its own row's sum.
 */
static void light_integral_rows(const f32 *y, i32 w, i32 j, f64 *s, i32 rooms) {
  const i32 W = w + 1;
  const f32 *v0 = y + j * w, *v1 = v0 + w;
  const f64 *above = s + j * W;
  f64 *h0 = s + (j + 1) * W, *h1 = h0 + W;
  f64 r0 = 0, r1 = 0;
  h0[0] = 0; h1[0] = 0;
  if (rooms) for (i32 i = 0; i < w; i++) {
    r0 += (f64)v0[i] <= 252.0 ? 1.0 : 0.0; r1 += (f64)v1[i] <= 252.0 ? 1.0 : 0.0;
    const f64 a = above[i + 1] + r0;
    h0[i + 1] = a; h1[i + 1] = a + r1;
  }
  else for (i32 i = 0; i < w; i++) {
    r0 += (f64)v0[i]; r1 += (f64)v1[i];
    const f64 a = above[i + 1] + r0;
    h0[i + 1] = a; h1[i + 1] = a + r1;
  }
}

/* The luma of every pixel and its summed-area table (luma and integral of light.ts), two rows at a time. */
EXPORT(lightShade) void lightShade(const u8 *d, i32 w, i32 h, f32 *y, f64 *s) {
  for (i32 i = 0; i <= w; i++) s[i] = 0;
  i32 j = 0;
  for (; j + 2 <= h; j += 2) { light_luma(d + 4 * j * w, 2 * w, y + j * w); light_integral_rows(y, w, j, s, 0); }
  if (j < h) { light_luma(d + 4 * j * w, w, y + j * w); light_integral_row(y, w, j, s, 0); }
}

/* The summed-area table of y, (w + 1) x (h + 1); with rooms, of whether each pixel has light left to gain. */
EXPORT(lightIntegral) void lightIntegral(const f32 *y, i32 w, i32 h, f64 *s, i32 rooms) {
  for (i32 i = 0; i <= w; i++) s[i] = 0;
  i32 j = 0;
  for (; j + 2 <= h; j += 2) light_integral_rows(y, w, j, s, rooms);
  if (j < h) light_integral_row(y, w, j, s, rooms);
}

/*
 * hidden of light.ts, in one pass down the picture: each row's steps (worked out in doubles as the
 * script does, two pixels at a time), at once the strongest of three along that row (exact in
 * floats, four at a time), kept for three rows; and the strongest of three down the column for the
 * row above. step: w floats of room; wide: 3 w.
 */
static f32 light_step(const f32 *y, i32 w, i32 p, i32 i, i32 up, i32 down) {
  return (f32)((absd((f64)y[p + (i < w - 1 ? 1 : 0)] - (f64)y[p - (i > 0 ? 1 : 0)]) + absd((f64)y[p + down] - (f64)y[p + up])) / 2);
}

EXPORT(lightHidden) void lightHidden(const f32 *y, i32 w, i32 h, f64 quiet, f64 share, f64 most, f32 *step, f32 *wide, f32 *out) {
  const v128_t halfv = wasm_f64x2_splat(0.5);
  const v128_t sharev = wasm_f64x2_splat(share), mostv = wasm_f64x2_splat(most), quietv = wasm_f64x2_splat(quiet);
  for (i32 r = 0; r <= h; r++) {
    if (r < h) {
      const i32 up = r > 0 ? -w : 0, down = r < h - 1 ? w : 0, row = r * w;
      i32 i = 0;
      step[0] = light_step(y, w, row, 0, up, down);
      for (i = 1; i + 2 < w; i += 2) {
        const f32 *c = y + row + i;
        const v128_t l = wasm_f64x2_promote_low_f32x4(wasm_v128_load64_zero(c - 1)), rr = wasm_f64x2_promote_low_f32x4(wasm_v128_load64_zero(c + 1));
        const v128_t u = wasm_f64x2_promote_low_f32x4(wasm_v128_load64_zero(c + up)), d = wasm_f64x2_promote_low_f32x4(wasm_v128_load64_zero(c + down));
        const v128_t s = wasm_f64x2_mul(wasm_f64x2_add(wasm_f64x2_abs(wasm_f64x2_sub(rr, l)), wasm_f64x2_abs(wasm_f64x2_sub(d, u))), halfv);
        wasm_v128_store64_lane(step + i, wasm_f32x4_demote_f64x2_zero(s), 0);
      }
      for (; i < w; i++) step[i] = light_step(y, w, row + i, i, up, down);
      /* The strongest of three along the row (the ends with themselves). */
      f32 *wr = wide + (r % 3) * w;
      wr[0] = w > 1 && step[1] > step[0] ? step[1] : step[0];
      for (i = 1; i + 4 < w; i += 4) {
        const f32 *s = step + i;
        wasm_v128_store(wr + i, wasm_f32x4_max(wasm_f32x4_max(wasm_v128_load(s), wasm_v128_load(s - 1)), wasm_v128_load(s + 1)));
      }
      for (; i < w; i++) {
        f32 m = step[i];
        if (step[i - 1] > m) m = step[i - 1];
        if (i < w - 1 && step[i + 1] > m) m = step[i + 1];
        wr[i] = m;
      }
    }
    /* Then of three down the column, for the row above. */
    const i32 j = r - 1;
    if (j < 0) continue;
    const f32 *a = wide + ((j > 0 ? j - 1 : j) % 3) * w, *c = wide + (j % 3) * w, *b = wide + ((j < h - 1 ? j + 1 : j) % 3) * w;
    f32 *o = out + j * w;
    i32 i = 0;
    for (; i + 4 <= w; i += 4) {
      const v128_t m = wasm_f32x4_max(wasm_f32x4_max(wasm_v128_load(c + i), wasm_v128_load(a + i)), wasm_v128_load(b + i));
      const v128_t lo = wasm_f64x2_mul(sharev, wasm_f64x2_promote_low_f32x4(m)), hi = wasm_f64x2_mul(sharev, wasm_f64x2_promote_low_f32x4(wasm_i32x4_shuffle(m, m, 2, 3, 2, 3)));
      const v128_t ol = wasm_f32x4_demote_f64x2_zero(wasm_f64x2_add(quietv, wasm_f64x2_pmin(lo, mostv)));
      const v128_t oh = wasm_f32x4_demote_f64x2_zero(wasm_f64x2_add(quietv, wasm_f64x2_pmin(hi, mostv)));
      wasm_v128_store(o + i, wasm_i32x4_shuffle(ol, oh, 0, 1, 4, 5));
    }
    for (; i < w; i++) {
      f32 m = c[i];
      if (a[i] > m) m = a[i];
      if (b[i] > m) m = b[i];
      const f64 more = share * (f64)m;
      o[i] = (f32)(quiet + (more > most ? most : more));
    }
  }
}

/*
 * The weights of one cell through what its pixels hide (measure of light.ts), into cols x rows
 * control points from (i0, j0). Along a row the sixteen pixels between two control points add to
 * the same four sums: those are kept in registers, two by two (the pair beside each other in one
 * vector), each still added to pixel by pixel in order. fx is the script's u - floor(u), which for
 * a pixel at px is ((px & 15) + 0.5) / 16 exactly; a pixel wholly inside the cell has cx of one,
 * and hide * 1 is hide. The weights that are not nought go to to and weight, as the script
 * gathers them.
 */
EXPORT(lightMeasure) i32 lightMeasure(const f32 *hide, i32 w, i32 h, f64 x0, f64 y0, f64 x1, f64 y1, i32 i0, i32 j0, i32 cols, i32 rows, f64 *sum, i32 gw, i32 *to, f64 *weight, i32 bits) {
  const i32 grid = 1 << bits;
  for (i32 k = 0; k < cols * rows; k++) sum[k] = 0;
  const f64 fy0 = floord(y0), cy1 = __builtin_ceil(y1), fx0 = floord(x0), cx1 = __builtin_ceil(x1), fx1 = floord(x1), cx0 = __builtin_ceil(x0);
  const i32 pyA = fy0 > 0 ? (i32)fy0 : 0, pyB = cy1 < (f64)h ? (i32)cy1 : h;
  const i32 pxA = fx0 > 0 ? (i32)fx0 : 0, pxB = cx1 < (f64)w ? (i32)cx1 : w;
  /* The pixels wholly inside along x: from inA to inB. */
  i32 inA = cx0 > (f64)pxA ? (i32)cx0 : pxA, inB = fx1 < (f64)pxB ? (i32)fx1 : pxB;
  if (inB < inA) inB = inA;
  for (i32 py = pyA; py < pyB; py++) {
    const f64 top = (f64)(py + 1) < y1 ? (f64)(py + 1) : y1, bottom = (f64)py > y0 ? (f64)py : y0;
    const f64 cy = top - bottom;
    if (cy <= 0) continue;
    const f64 v = ((f64)py + 0.5) / (f64)grid, jy = floord(v), fy = v - jy;
    const v128_t above = wasm_f64x2_splat(1 - fy), under = wasm_f64x2_splat(fy);
    const f32 *hy = hide + py * w;
    f64 *at = sum + ((i32)jy - j0) * cols - i0;
    for (i32 px = pxA; px < pxB;) {
      const i32 g = px >> bits, end = (g + 1) * grid < pxB ? (g + 1) * grid : pxB;
      v128_t a = wasm_v128_load(at + g), c = wasm_v128_load(at + g + cols);
#define LIGHT_PIXEL(CX) do { \
        const f64 tx = ((f64)(px & (grid - 1)) + 0.5) / (f64)grid; \
        const v128_t t = wasm_f64x2_mul(wasm_f64x2_splat((f64)hy[px] * (CX) * cy), wasm_f64x2_make(1 - tx, tx)); \
        a = wasm_f64x2_add(a, wasm_f64x2_mul(t, above)); \
        c = wasm_f64x2_add(c, wasm_f64x2_mul(t, under)); \
      } while (0)
      const i32 inside = inB < end ? inB : end;
      for (; px < end && px < inA; px++) {
        const f64 right = (f64)(px + 1) < x1 ? (f64)(px + 1) : x1, left = (f64)px > x0 ? (f64)px : x0;
        const f64 cx = right - left;
        if (cx > 0) LIGHT_PIXEL(cx);
      }
      for (; px < inside; px++) LIGHT_PIXEL(1.0);
      for (; px < end; px++) {
        const f64 right = (f64)(px + 1) < x1 ? (f64)(px + 1) : x1, left = (f64)px > x0 ? (f64)px : x0;
        const f64 cx = right - left;
        if (cx > 0) LIGHT_PIXEL(cx);
      }
#undef LIGHT_PIXEL
      wasm_v128_store(at + g, a); wasm_v128_store(at + g + cols, c);
    }
  }
  /* The control points the cell has weight on, in order, and the weights (as a share of its area): returns how many. */
  const f64 area = (x1 - x0) * (y1 - y0);
  i32 n = 0;
  for (i32 j = 0; j < rows; j++) for (i32 i = 0; i < cols; i++) {
    const f64 v = sum[j * cols + i];
    if (v > 0) { to[n] = (j + j0) * gw + i + i0; weight[n] = v / area; n++; }
  }
  return n;
}

/* One run of up to sixteen pixels of row py for lightDear: from px to end, all between control points q and q + 1. */
static inline void light_dear_run(const f32 *hide, i32 w, i32 py, i32 gw, i32 g, f32 *dear, f32 *share, i32 bits) {
  const i32 grid = 1 << bits;
  const f64 v = ((f64)py + 0.5) / (f64)grid, jy = floord(v), fy = v - jy;
  const v128_t above = wasm_f64x2_splat(1 - fy), under = wasm_f64x2_splat(fy);
  const f32 *hy = hide + py * w;
  const i32 q = (i32)jy * gw + g, end = grid * g + grid < w ? grid * g + grid : w;
  v128_t a = wasm_f64x2_promote_low_f32x4(wasm_v128_load64_zero(dear + q)), c = wasm_f64x2_promote_low_f32x4(wasm_v128_load64_zero(dear + q + gw));
  f64 left = 0, right = 0;
  for (i32 px = grid * g; px < end; px++) {
    const f64 tx = ((f64)(px & (grid - 1)) + 0.5) / (f64)grid;
    const v128_t tent = wasm_f64x2_make(1 - tx, tx);
    const v128_t t = wasm_f64x2_mul(wasm_f64x2_splat((f64)hy[px]), tent);
    a = wasm_f64x2_promote_low_f32x4(wasm_f32x4_demote_f64x2_zero(wasm_f64x2_add(a, wasm_f64x2_mul(t, above))));
    c = wasm_f64x2_promote_low_f32x4(wasm_f32x4_demote_f64x2_zero(wasm_f64x2_add(c, wasm_f64x2_mul(t, under))));
    left += wasm_f64x2_extract_lane(tent, 0); right += wasm_f64x2_extract_lane(tent, 1);
  }
  wasm_v128_store64_lane(dear + q, wasm_f32x4_demote_f64x2_zero(a), 0);
  wasm_v128_store64_lane(dear + q + gw, wasm_f32x4_demote_f64x2_zero(c), 0);
  share[q] = (f32)((f64)share[q] + left * (1 - fy)); share[q + 1] = (f32)((f64)share[q + 1] + right * (1 - fy));
  share[q + gw] = (f32)((f64)share[q + gw] + left * fy); share[q + gw + 1] = (f32)((f64)share[q + gw + 1] + right * fy);
}

/*
 * The weight on the field at each control point: the square of the mean of what the pixels around
 * it hide. The sums a run of sixteen pixels adds to are kept in registers, two by two, each
 * rounded to a float after every addition as the script's Float32Array rounds it: a chain of
 * additions that cannot be reordered. Two rows go side by side to have two such chains in flight:
 * the left half of one row with the right half of the row above, a run of each in turn, the right
 * one first. The one control point both halves add to then still has every row's left run before
 * its right run, and the row above before the row below. The shares need no such care: each term
 * is a multiple of 1 / 1024 and no sum passes 256, so every float on the way is exact and they are
 * added up a run at a time.
 */
EXPORT(lightDear) void lightDear(const f32 *hide, i32 w, i32 h, i32 gw, i32 n, f64 quiet, f32 *dear, f32 *share, i32 bits) {
  for (i32 i = 0; i < n; i++) { dear[i] = 0; share[i] = 0; }
  const i32 runs = (w + (1 << bits) - 1) >> bits, half = runs >> 1, rightRuns = runs - half;
  for (i32 t = 0; t <= h; t++) {
    for (i32 j = 0; j < rightRuns || j < half; j++) {
      if (t > 0 && j < rightRuns) light_dear_run(hide, w, t - 1, gw, half + j, dear, share, bits);
      if (t < h && j < half) light_dear_run(hide, w, t, gw, j, dear, share, bits);
    }
  }
  for (i32 i = 0; i < n; i++) { const f64 around = share[i] > 0 ? (f64)dear[i] / (f64)share[i] : quiet; dear[i] = (f32)(around * around); }
}

static void light_times(const i32 *off, const i32 *to, const f64 *weight, const f64 *trust, i32 count, i32 n, f64 slack, const f32 *dear, const f64 *x, f64 *out) {
  if (dear) for (i32 i = 0; i < n; i++) out[i] = slack * (f64)dear[i] * x[i];
  else for (i32 i = 0; i < n; i++) out[i] = slack * x[i];
  for (i32 m = 0; m < count; m++) {
    const f64 t = trust[m];
    if (t == 0) continue;
    const i32 a = off[m], b = off[m + 1];
    f64 sum = 0;
    for (i32 k = a; k < b; k++) sum += weight[k] * x[to[k]];
    sum *= t;
    for (i32 k = a; k < b; k++) out[to[k]] += weight[k] * sum;
  }
}

/* solve of light.ts, the cells as rows of a sparse matrix (off, to, weight). work: 6 n doubles. Returns the steps taken. */
EXPORT(lightSolve) i32 lightSolve(const i32 *off, const i32 *to, const f64 *weight, const f64 *trust, i32 count, const f64 *lack, i32 n, f64 slack, f64 *c, const f32 *dear, i32 from, f64 *work) {
  f64 *scale = work, *b = work + n, *r = work + 2 * n, *z = work + 3 * n, *p = work + 4 * n, *q = work + 5 * n;
  for (i32 i = 0; i < n; i++) { scale[i] = slack * (dear ? (f64)dear[i] : 1.0); b[i] = 0; }
  for (i32 m = 0; m < count; m++) for (i32 k = off[m]; k < off[m + 1]; k++) scale[to[k]] += trust[m] * weight[k] * weight[k];
  for (i32 i = 0; i < n; i++) scale[i] = 1 / scale[i];
  for (i32 m = 0; m < count; m++) for (i32 k = off[m]; k < off[m + 1]; k++) b[to[k]] += weight[k] * trust[m] * lack[m];
  f64 start = 0;
  for (i32 i = 0; i < n; i++) start += b[i] * b[i] * scale[i];
  if (from) { light_times(off, to, weight, trust, count, n, slack, dear, c, q); for (i32 i = 0; i < n; i++) r[i] = b[i] - q[i]; }
  else for (i32 i = 0; i < n; i++) { c[i] = 0; r[i] = b[i]; }
  f64 rz = 0;
  for (i32 i = 0; i < n; i++) { z[i] = r[i] * scale[i]; rz += r[i] * z[i]; }
  for (i32 i = 0; i < n; i++) p[i] = z[i];
  i32 round = 0;
  for (; round < 300 && rz > 1e-9 * start; round++) {
    light_times(off, to, weight, trust, count, n, slack, dear, p, q);
    f64 pq = 0;
    for (i32 i = 0; i < n; i++) pq += p[i] * q[i];
    const f64 alpha = rz / pq;
    f64 next = 0;
    for (i32 i = 0; i < n; i++) { c[i] += alpha * p[i]; r[i] -= alpha * q[i]; z[i] = r[i] * scale[i]; next += r[i] * z[i]; }
    const f64 beta = next / rz;
    rz = next;
    for (i32 i = 0; i < n; i++) p[i] = z[i] + beta * p[i];
  }
  return round;
}


/*
 * The colours of one row of apply (light.ts) from the shift of each pixel: two pixels at a time,
 * every lane by the script's own arithmetic. A shift of nought needs no branch of its own: (lum +
 * 0) / lum is one and r + 0 is r, so the pixel comes out as it was. The alpha is the source's:
 * every byte of the row is written.
 */
static void light_colours(const u8 *s, u8 *d, f32 *yo, const f64 *shifts, i32 w) {
  const v128_t c299 = wasm_f64x2_splat(0.299), c587 = wasm_f64x2_splat(0.587), c114 = wasm_f64x2_splat(0.114);
  const v128_t c24 = wasm_f64x2_splat(24), c0 = wasm_f64x2_splat(0), c255 = wasm_f64x2_splat(255), half = wasm_f64x2_splat(0.5);
  i32 x = 0;
  for (; x + 2 <= w; x += 2) {
    const v128_t bytes = wasm_v128_load64_zero(s + 4 * x);
    const v128_t wide = wasm_u16x8_extend_low_u8x16(bytes);
    const v128_t lo = wasm_u32x4_extend_low_u16x8(wide), hi = wasm_u32x4_extend_high_u16x8(wide);
    const v128_t rg = wasm_i32x4_shuffle(lo, hi, 0, 4, 1, 5), ba = wasm_i32x4_shuffle(lo, hi, 2, 6, 3, 7);
    const v128_t r = wasm_f64x2_convert_low_i32x4(rg), g = wasm_f64x2_convert_low_i32x4(wasm_i32x4_shuffle(rg, rg, 2, 3, 2, 3)), b = wasm_f64x2_convert_low_i32x4(ba);
    const v128_t shift = wasm_v128_load(shifts + x);
    /* No change to either pixel (most, where the field is a share of a level): the bytes as they are and their luma. */
    if (shifts[x] == 0 && shifts[x + 1] == 0) {
      wasm_v128_store64_lane(d + 4 * x, bytes, 0);
      const v128_t same = wasm_f64x2_add(wasm_f64x2_add(wasm_f64x2_mul(c299, r), wasm_f64x2_mul(c587, g)), wasm_f64x2_mul(c114, b));
      wasm_v128_store64_lane(yo + x, wasm_f32x4_demote_f64x2_zero(same), 0);
      continue;
    }
    const v128_t lum = wasm_f64x2_add(wasm_f64x2_add(wasm_f64x2_mul(c299, r), wasm_f64x2_mul(c587, g)), wasm_f64x2_mul(c114, b));
    const v128_t k = wasm_f64x2_div(wasm_f64x2_add(lum, shift), lum);
    const v128_t scaled = wasm_f64x2_gt(lum, c24);
    v128_t R = wasm_v128_bitselect(wasm_f64x2_mul(r, k), wasm_f64x2_add(r, shift), scaled);
    v128_t G = wasm_v128_bitselect(wasm_f64x2_mul(g, k), wasm_f64x2_add(g, shift), scaled);
    v128_t B = wasm_v128_bitselect(wasm_f64x2_mul(b, k), wasm_f64x2_add(b, shift), scaled);
#define CLAMP(V) V = wasm_v128_bitselect(c0, wasm_v128_bitselect(c255, wasm_f64x2_floor(wasm_f64x2_add(V, half)), wasm_f64x2_gt(V, c255)), wasm_f64x2_lt(V, c0))
    CLAMP(R); CLAMP(G); CLAMP(B);
#undef CLAMP
    const v128_t RI = wasm_i32x4_trunc_sat_f64x2_zero(R), GI = wasm_i32x4_trunc_sat_f64x2_zero(G), BI = wasm_i32x4_trunc_sat_f64x2_zero(B);
    const v128_t RG = wasm_i32x4_shuffle(RI, GI, 0, 4, 1, 5), BA = wasm_i32x4_shuffle(BI, ba, 0, 6, 1, 7);
    const v128_t P0 = wasm_i32x4_shuffle(RG, BA, 0, 1, 4, 5), P1 = wasm_i32x4_shuffle(RG, BA, 2, 3, 6, 7);
    const v128_t n16 = wasm_i16x8_narrow_i32x4(P0, P1);
    wasm_v128_store64_lane(d + 4 * x, wasm_u8x16_narrow_i16x8(n16, n16), 0);
    const v128_t luma = wasm_f64x2_add(wasm_f64x2_add(wasm_f64x2_mul(c299, R), wasm_f64x2_mul(c587, G)), wasm_f64x2_mul(c114, B));
    wasm_v128_store64_lane(yo + x, wasm_f32x4_demote_f64x2_zero(luma), 0);
  }
  for (; x < w; x++) {
    const f64 shift = shifts[x];
    const f64 r = (f64)s[4 * x], g = (f64)s[4 * x + 1], b = (f64)s[4 * x + 2];
    const f64 lum = 0.299 * r + 0.587 * g + 0.114 * b;
    if (shift == 0) { d[4 * x] = s[4 * x]; d[4 * x + 1] = s[4 * x + 1]; d[4 * x + 2] = s[4 * x + 2]; d[4 * x + 3] = s[4 * x + 3]; yo[x] = (f32)lum; continue; }
    f64 R, G, B;
    if (lum > 24) { const f64 k = (lum + shift) / lum; R = r * k; G = g * k; B = b * k; }
    else { R = r + shift; G = g + shift; B = b + shift; }
    R = R < 0 ? 0 : R > 255 ? 255 : floord(R + 0.5);
    G = G < 0 ? 0 : G > 255 ? 255 : floord(G + 0.5);
    B = B < 0 ? 0 : B > 255 ? 255 : floord(B + 0.5);
    d[4 * x] = (u8)(i32)R; d[4 * x + 1] = (u8)(i32)G; d[4 * x + 2] = (u8)(i32)B; d[4 * x + 3] = s[4 * x + 3];
    yo[x] = (f32)(0.299 * R + 0.587 * G + 0.114 * B);
  }
}

/*
 * apply of light.ts: the field as a change of light, where hide is given a whole number of levels
 * at each pixel, its share rounded against the plane's R2 sequence (no pixel waits for another);
 * writes the new luma, and each row of it is added to its summed-area table s as soon as it is done.
 * shifts: w doubles of room; one, other: unused. Rows from to to, which may be all of them; called again for the
 * rows after (a long first call runs its whole length in the runtime's first, plain compilation).
 */
EXPORT(lightApply) void lightApply(const u8 *src, u8 *dst, i32 w, i32 h, const f64 *c, i32 gw, f32 *yOut, f64 *s, const f32 *hide, f32 *one, f32 *other, f64 *row, f64 *shifts, i32 from, i32 to) {
  (void)one; (void)other;
  if (from == 0) for (i32 i = 0; i <= w; i++) s[i] = 0;
  for (i32 y = from; y < to; y++) {
    f64 *cur = shifts;
    const f64 v = ((f64)y + 0.5) / 16, jy = floord(v), fy = v - jy;
    const i32 r0 = (i32)jy * gw, r1 = r0 + gw;
    for (i32 i = 0; i < gw; i++) row[i] = c[r0 + i] * (1 - fy) + c[r1 + i] * fy;
    for (i32 x = 0; x < w; x++) {
      const i32 i = x >> 4;
      const f64 fx = ((f64)(x & 15) + 0.5) / 16;
      cur[x] = row[i] * (1 - fx) + row[i + 1] * fx;
    }
    if (hide) {
      /* Each pixel a whole number of levels, its share rounded against the plane's R2 sequence (apply of light.ts). */
      const f32 *hy = hide + y * w;
      const u32 ty = (u32)y * 2447445414u;
      for (i32 x = 0; x < w; x++) cur[x] = floord(cur[x] * (f64)hy[x] + (f64)((u32)x * 3242174889u + ty) * (1.0 / 4294967296.0));
    }
    light_colours(src + 4 * y * w, dst + 4 * y * w, yOut + y * w, cur, w);
    light_integral_row(yOut, w, y, s, 0);
  }
}

/*
 * The pixel loop of reduce (src/image/content.ts). A row's brightnesses first (doubles, as the
 * script has them), then each bin of the row on its own: the shares of a bin are a run of
 * consecutive entries of cbin (it only grows), so a bin is the same sum, in the same order, as
 * the script's walk along the row makes it, and the bins are sums that do not wait for each
 * other. Then the row is added in. row: SIZE doubles; luma: width doubles; kx: an int per share;
 * start: SIZE + 1 ints.
 */
EXPORT(lightReduce) void lightReduce(const u8 *data, i32 width, i32 height, const i32 *cbin, const f64 *cshare, const i32 *cfrom, const i32 *rbin, const f64 *rshare, const i32 *rfrom, i32 size, f64 *row, f64 *reduced, f64 *luma, i32 *kx, i32 *start) {
  const i32 shares = cfrom[width];
  for (i32 x = 0; x < width; x++) for (i32 k = cfrom[x]; k < cfrom[x + 1]; k++) kx[k] = x;
  for (i32 b = 0, k = 0; b <= size; b++) { while (k < shares && cbin[k] < b) k++; start[b] = k; }
  for (i32 i = 0; i < size * size; i++) reduced[i] = 0;
  const v128_t c299 = wasm_f64x2_splat(0.299), c587 = wasm_f64x2_splat(0.587), c114 = wasm_f64x2_splat(0.114);
  for (i32 y = 0; y < height; y++) {
    const u8 *p = data + 4 * y * width;
    i32 x = 0;
    for (; x + 2 <= width; x += 2) {
      const v128_t wide = wasm_u16x8_extend_low_u8x16(wasm_v128_load64_zero(p + 4 * x));
      const v128_t lo = wasm_u32x4_extend_low_u16x8(wide), hi = wasm_u32x4_extend_high_u16x8(wide);
      const v128_t rg = wasm_i32x4_shuffle(lo, hi, 0, 4, 1, 5), ba = wasm_i32x4_shuffle(lo, hi, 2, 6, 3, 7);
      const v128_t r = wasm_f64x2_convert_low_i32x4(rg), g = wasm_f64x2_convert_low_i32x4(wasm_i32x4_shuffle(rg, rg, 2, 3, 2, 3)), b = wasm_f64x2_convert_low_i32x4(ba);
      wasm_v128_store(luma + x, wasm_f64x2_add(wasm_f64x2_add(wasm_f64x2_mul(c299, r), wasm_f64x2_mul(c587, g)), wasm_f64x2_mul(c114, b)));
    }
    for (; x < width; x++) luma[x] = 0.299 * (f64)p[4 * x] + 0.587 * (f64)p[4 * x + 1] + 0.114 * (f64)p[4 * x + 2];
    /* Not opaque: grey * alpha + 255 * (1 - alpha), alpha a share of 255; opaque, alpha is one and that is grey. */
    for (x = 0; x < width; x++) if (p[4 * x + 3] != 255) { const f64 alpha = (f64)p[4 * x + 3] / 255; luma[x] = luma[x] * alpha + 255 * (1 - alpha); }
    for (i32 b = 0; b < size; b++) {
      f64 s = 0;
      for (i32 k = start[b]; k < start[b + 1]; k++) s += luma[kx[k]] * cshare[k];
      row[b] = s;
    }
    for (i32 k = rfrom[y]; k < rfrom[y + 1]; k++) {
      f64 *base = reduced + rbin[k] * size;
      const f64 s = rshare[k];
      for (i32 i = 0; i < size; i++) base[i] += row[i] * s;
    }
  }
}

/* makeRoom of light.ts: white and black of every pixel that is not wholly transparent moved in by a level. Four pixels at a time. */
EXPORT(lightRoom) void lightRoom(u8 *d, i32 n) {
  const v128_t white = wasm_u8x16_splat(255), black = wasm_u8x16_splat(0), one = wasm_u8x16_splat(1);
  const v128_t colour = wasm_i32x4_splat(0x00ffffff);
  i32 i = 0;
  for (; i + 4 <= n; i += 4) {
    const v128_t v = wasm_v128_load(d + 4 * i);
    /* The colour bytes of the pixels whose alpha is not nought. */
    const v128_t seen = wasm_v128_and(wasm_v128_not(wasm_i32x4_eq(wasm_v128_and(v, wasm_i32x4_splat((i32)0xff000000)), wasm_i32x4_splat(0))), colour);
    const v128_t down = wasm_v128_and(wasm_v128_and(wasm_i8x16_eq(v, white), seen), one);
    const v128_t up = wasm_v128_and(wasm_v128_and(wasm_i8x16_eq(v, black), seen), one);
    wasm_v128_store(d + 4 * i, wasm_i8x16_add(wasm_i8x16_sub(v, down), up));
  }
  for (; i < n; i++) {
    u8 *p = d + 4 * i;
    if (p[3] == 0) continue;
    for (i32 c = 0; c < 3; c++) { const u8 v = p[c]; p[c] = v == 255 ? 254 : v == 0 ? 1 : v; }
  }
}

/* The squared change of the green of every pixel the picture had (alpha not nought), and how many: whole numbers, exact in any order. Four pixels at a time. */
EXPORT(lightChange) void lightChange(const u8 *before, const u8 *after, i32 n, f64 *out) {
  f64 squared = 0, touched = 0;
  const v128_t zero = wasm_i32x4_splat(0), alpha = wasm_i32x4_splat((i32)0xff000000), green = wasm_i32x4_splat(0xff);
  i32 i = 0;
  /* In runs short enough that the integer sums cannot overflow (255^2 * 4 * 4096 < 2^31). */
  while (i + 4 <= n) {
    v128_t sq = zero, cnt = zero;
    for (i32 k = 0; k < 4096 && i + 4 <= n; k++, i += 4) {
      const v128_t b = wasm_v128_load(before + 4 * i), a = wasm_v128_load(after + 4 * i);
      const v128_t seen = wasm_v128_not(wasm_i32x4_eq(wasm_v128_and(b, alpha), zero));
      const v128_t d = wasm_i32x4_sub(wasm_v128_and(wasm_u32x4_shr(a, 8), green), wasm_v128_and(wasm_u32x4_shr(b, 8), green));
      sq = wasm_i32x4_add(sq, wasm_v128_and(wasm_i32x4_mul(d, d), seen));
      cnt = wasm_i32x4_sub(cnt, seen);
    }
    squared += (f64)(wasm_i32x4_extract_lane(sq, 0) + wasm_i32x4_extract_lane(sq, 1)) + (f64)(wasm_i32x4_extract_lane(sq, 2) + wasm_i32x4_extract_lane(sq, 3));
    touched += (f64)(wasm_i32x4_extract_lane(cnt, 0) + wasm_i32x4_extract_lane(cnt, 1) + wasm_i32x4_extract_lane(cnt, 2) + wasm_i32x4_extract_lane(cnt, 3));
  }
  for (; i < n; i++) {
    if (before[4 * i + 3] == 0) continue;
    touched++;
    const i32 d = (i32)after[4 * i + 1] - (i32)before[4 * i + 1];
    squared += (f64)(d * d);
  }
  out[0] = squared; out[1] = touched;
}

/*
 * ─── The detector's second pass: whole searches in the kernel ───────────────────────────────────
 * Each function below is a loop of src/image/mark.ts or src/image/light.ts, operation for
 * operation, so that the script, which does the same where there is no kernel, gives the same numbers.
 */

typedef unsigned long long u64;

static f64 rootd(f64 v) { return wasm_f64x2_extract_lane(wasm_f64x2_sqrt(wasm_f64x2_splat(v)), 0); }

/* Math.round: the whole number above, less one when that is more than a half away. */
static f64 roundd(f64 x) { const f64 up = __builtin_ceil(x); return up - 0.5 > x ? up - 1 : up; }

/* length2 of src/image/mark.ts: each over the greater, the root of the sum of their squares, times the greater. */
static f64 hyp(f64 a, f64 b) {
  a = absd(a); b = absd(b);
  const f64 most = a > b ? a : b;
  if (most == 0) return 0;
  a /= most; b /= most;
  return rootd(a * a + b * b) * most;
}

/* standOut of src/image/mark.ts, eight peaks a half (SYNC_PEAKS_BASE). */
static f64 standout(f64 mean, f64 cs, i32 ci, i32 ce, f64 fs, i32 fi, i32 fe) {
  const f64 none = -1.0 / 0.0;
  f64 best = none;
  if (ci >= ce) best = (cs - (f64)ci * mean) / rootd((f64)ci);
  if (fi >= fe) {
    const f64 fine = (fs - (f64)fi * mean) / rootd((f64)fi);
    best = best > fine ? best : fine;
    if (ci >= ce) { const f64 both = (cs + fs - (f64)(ci + fi) * mean) / rootd((f64)(ci + fi)); best = best > both ? best : both; }
  }
  if (best == none) return 0;
  const f64 out = 8 * mean + best * rootd(8);
  return out > 0.001 ? out : 0.001;
}

/* What constellationScore reads: the spectrum's peaks, the key's points (u, v), the first split of them the coarse half. */
typedef struct { const f32 *peaks; i32 n; const f64 *u; const f64 *v; i32 count; i32 split; f64 least; f64 cap; f64 mean; } Sky;

/* constellationScore of src/image/mark.ts for the tile axes (fux, fuy) and (fvx, fvy). */
static f64 sky(const Sky *k, f64 fux, f64 fuy, f64 fvx, f64 fvy) {
  const i32 n = k->n;
  const f64 size = (f64)n, edge = (f64)(n / 2 - 1);
  f64 cs = 0, fs = 0;
  i32 ci = 0, fi = 0;
  for (i32 i = 0; i < k->count; i++) {
    const f64 u = k->u[i], v = k->v[i];
    const f64 kx = roundd(size * (u * fux + v * fvx)), ky = roundd(size * (u * fuy + v * fvy));
    if (kx >= edge || kx <= -edge || ky >= edge || ky <= -edge || kx * kx + ky * ky < k->least) continue;
    const f64 value = (f64)k->peaks[(((i32)ky + n) % n) * n + ((i32)kx + n) % n];
    const f64 capped = value > k->cap ? k->cap : value;
    if (i < k->split) { cs += capped; ci++; } else { fs += capped; fi++; }
  }
  const i32 coarse = k->split, fine = k->count - k->split;
  return standout(k->mean, cs, ci, coarse - (coarse >> 2), fs, fi, fine - (fine >> 2));
}

/*
 * keepBest of src/image/mark.ts on a list of (score, fu, fv), five doubles an entry, best first:
 * one entry per neighbourhood of the grid, at most limit of them. The list's new length.
 */
static i32 keep(f64 *list, i32 length, i32 limit, f64 score, f64 a, f64 b, f64 c, f64 d) {
  if (length >= limit && score <= list[5 * (length - 1)]) return length;
  const f64 scale = hyp(a, b) * 0.05;
  for (i32 k = 0; k < length; k++) {
    const f64 *e = list + 5 * k;
    if (hyp(e[1] - a, e[2] - b) < scale && hyp(e[3] - c, e[4] - d) < scale) {
      if (e[0] >= score) return length;
      for (i32 m = k; m + 1 < length; m++) for (i32 q = 0; q < 5; q++) list[5 * m + q] = list[5 * m + 5 + q];
      length--;
      break;
    }
  }
  /* Pushed and sorted, best first and of equals the earlier first: after every one at least as good. */
  i32 at = length;
  for (; at > 0 && list[5 * (at - 1)] < score; at--) for (i32 q = 0; q < 5; q++) list[5 * at + q] = list[5 * at - 5 + q];
  list[5 * at] = score; list[5 * at + 1] = a; list[5 * at + 2] = b; list[5 * at + 3] = c; list[5 * at + 4] = d;
  return length + 1 > limit ? limit : length + 1;
}

/*
 * The strongest local maxima of the upper half-plane of the spectrum's power, as searchAnyGrids
 * finds them: at least low, outside the squared radius least, as high as each of the eight
 * around. The most of them, best first and of equals the one found first, as (x, y, value) with
 * x and y in cycles a bin over n. How many.
 */
EXPORT(maxima) i32 maxima(const f32 *power, i32 n, f64 least, f64 low, i32 most, f64 *out) {
  const i32 half = n / 2;
  i32 length = 0;
  for (i32 ky = 0; ky < half - 2; ky++) {
    const i32 row = ky * n, up = ((ky - 1 + n) & (n - 1)) * n, down = (ky + 1) * n;
    for (i32 kx = -half + 2; kx < half - 2; kx++) {
      if (ky == 0 && kx <= 0) continue;
      if ((f64)(kx * kx + ky * ky) < least) continue;
      const i32 col = (kx + n) & (n - 1), l = (col - 1 + n) & (n - 1), r = (col + 1) & (n - 1);
      const f32 value = power[row + col];
      if ((f64)value < low) continue;
      if (value < power[row + l] || value < power[row + r] || value < power[up + col] || value < power[down + col] ||
          value < power[up + l] || value < power[up + r] || value < power[down + l] || value < power[down + r]) continue;
      if (length == most && !(out[3 * (length - 1) + 2] < (f64)value)) continue;
      i32 at = length < most ? length++ : most - 1;
      for (; at > 0 && out[3 * (at - 1) + 2] < (f64)value; at--) { out[3 * at] = out[3 * at - 3]; out[3 * at + 1] = out[3 * at - 2]; out[3 * at + 2] = out[3 * at - 1]; }
      out[3 * at] = (f64)kx / (f64)n; out[3 * at + 1] = (f64)ky / (f64)n; out[3 * at + 2] = (f64)value;
    }
  }
  return length;
}

/*
 * The pairs of searchAnyGrids: two of the strongest points (strong: x, y, value) taken for two
 * points of the constellation (u, v) of one half, which fixes the grid; the grids that are not
 * too stretched, sheared or out of the periods scored on all points and kept as keepBest keeps
 * them (best: limit entries of score, fu, fv). Every stride-th point of each half is tried. The
 * length of best.
 */
EXPORT(anygrids) i32 anygrids(const f32 *peaks, i32 n, const f64 *strong, i32 count, const f64 *u, const f64 *v, i32 points, i32 split, i32 stride, f64 minF, f64 maxF, f64 mean, f64 least, f64 cap, i32 limit, f64 *best) {
  const Sky k = { peaks, n, u, v, points, split, least, cap, mean };
  i32 length = 0;
  for (i32 a = 0; a < count; a++) for (i32 b = 0; b < count; b++) {
    if (a == b) continue;
    for (i32 turn = 0; turn < 2; turn++) {
      const f64 sign = turn ? -1 : 1;
      const f64 ax = strong[3 * a], ay = strong[3 * a + 1], bx = strong[3 * b] * sign, by = strong[3 * b + 1] * sign;
      for (i32 i = 0; i < points; i++) {
        if ((i < split ? i : i - split) % stride != 0) continue;
        const f64 u1 = u[i], v1 = v[i];
        const i32 from = i < split ? 0 : split, to = i < split ? split : points;
        for (i32 j = from; j < to; j++) {
          if (i == j || (j < split ? j : j - split) % stride != 0) continue;
          const f64 u2 = u[j], v2 = v[j];
          const f64 det = u1 * v2 - u2 * v1;
          if (det == 0) continue;
          const f64 fu0 = (ax * v2 - bx * v1) / det, fu1 = (ay * v2 - by * v1) / det;
          const f64 fv0 = (u1 * bx - u2 * ax) / det, fv1 = (u1 * by - u2 * ay) / det;
          const f64 lu = hyp(fu0, fu1), lv = hyp(fv0, fv1);
          if (lu < minF || lu > maxF || lv < minF || lv > maxF) continue;
          const f64 ratio = lu / lv;
          if (ratio < 0.45 || ratio > 2.2) continue;
          if (absd(fu0 * fv0 + fu1 * fv1) / (lu * lv) > 0.5) continue;
          const f64 score = sky(&k, fu0, fu1, fv0, fv1);
          if (score > 0) length = keep(best, length, limit, score, fu0, fu1, fv0, fv1);
        }
      }
    }
  }
  return length;
}

/*
 * peakSpectrum of src/image/mark.ts after its transform (grid: n x n values, re and im): the power
 * of each bin over the mean power at its radius, then over its own neighbourhood (power), and the
 * highest of the nine around each bin (peaks). stats: what a point reads by chance, its mean and
 * spread. Nought when there was no room to work in.
 */
EXPORT(spectrum) i32 spectrum(const f64 *grid, i32 n, f32 *power, f32 *peaks, f64 *stats) {
  const u32 kept = top;
  const i32 half = n / 2, cells = n * n, reach = 5, span = 2 * reach + 1;
  u32 *radius = (u32 *)alloc((u32)cells * 4u);
  f64 *sums = (f64 *)alloc((u32)(half + 2) * 8u), *counts = (f64 *)alloc((u32)(half + 2) * 8u), *baseline = (f64 *)alloc((u32)(half + 2) * 8u);
  f32 *rows = floats(cells), *local = floats(cells);
  f64 *running = (f64 *)alloc((u32)n * 8u);
  if (!radius || !sums || !counts || !baseline || !rows || !local || !running) { top = kept; return 0; }
  for (i32 r = 0; r < half + 2; r++) { sums[r] = 0; counts[r] = 0; }
  /* The ring of each bin (the whole radius, the outermost taken together), as ringsOf makes it. */
  for (i32 v = 0; v < n; v++) {
    const i32 fv = v < half ? v : v - n;
    for (i32 u = 0; u < n; u++) {
      const i32 fu = u < half ? u : u - n;
      const f64 r = roundd(rootd((f64)(fu * fu + fv * fv)));
      const i32 ring = r < (f64)(half + 1) ? (i32)r : half + 1;
      radius[v * n + u] = (u32)ring;
      counts[ring] += 1;
    }
  }
  for (i32 i = 0; i < cells; i++) {
    const f64 p = grid[2 * i] * grid[2 * i] + grid[2 * i + 1] * grid[2 * i + 1];
    power[i] = (f32)p;
    sums[radius[i]] += p;
  }
  for (i32 r = 0; r < half + 2; r++) {
    f64 s = 0, c = 0;
    for (i32 k = r - 3 > 0 ? r - 3 : 0; k <= (r + 3 < half + 1 ? r + 3 : half + 1); k++) { s += sums[k]; c += counts[k]; }
    baseline[r] = c != 0 ? s / c : 1;
  }
  for (i32 i = 0; i < cells; i++) power[i] = (f32)((f64)power[i] / (baseline[radius[i]] + 1e-30));
  for (i32 v = 0; v < n; v++) {
    const f32 *row = power + v * n;
    f32 *to = rows + v * n;
    f64 sum = 0;
    for (i32 k = -reach; k <= reach; k++) sum += (f64)row[(k + n) & (n - 1)];
    for (i32 u = 0; u < n; u++) {
      to[u] = (f32)sum;
      sum += (f64)row[(u + reach + 1) & (n - 1)] - (f64)row[(u - reach + n) & (n - 1)];
    }
  }
  for (i32 u = 0; u < n; u++) running[u] = 0;
  for (i32 k = -reach; k <= reach; k++) { const f32 *row = rows + ((k + n) & (n - 1)) * n; for (i32 u = 0; u < n; u++) running[u] += (f64)row[u]; }
  for (i32 v = 0; v < n; v++) {
    const f32 *enters = rows + ((v + reach + 1) & (n - 1)) * n, *leaves = rows + ((v - reach + n) & (n - 1)) * n;
    f32 *to = local + v * n;
    for (i32 u = 0; u < n; u++) { to[u] = (f32)running[u]; running[u] = running[u] + ((f64)enters[u] - (f64)leaves[u]); }
  }
  const f64 others = (f64)(span * span - 1);
  for (i32 i = 0; i < cells; i++) {
    const f64 around = ((f64)local[i] - (f64)power[i]) / others;
    power[i] = (f32)((f64)power[i] / (around + 0.05));
  }
  /* The highest of nine is the highest of three along the row, of three rows. */
  for (i32 v = 0; v < n; v++) {
    const f32 *mid = power + v * n;
    f32 *to = rows + v * n;
    for (i32 u = 0; u < n; u++) {
      const f32 a = mid[(u - 1 + n) & (n - 1)], b = mid[u], c = mid[(u + 1) & (n - 1)];
      to[u] = a > b ? (a > c ? a : c) : b > c ? b : c;
    }
  }
  for (i32 v = 0; v < n; v++) {
    const f32 *up = rows + ((v - 1 + n) % n) * n, *mid = rows + v * n, *down = rows + ((v + 1) % n) * n;
    f32 *to = peaks + v * n;
    for (i32 u = 0; u < n; u++) {
      const f32 a = up[u], b = mid[u], c = down[u];
      to[u] = a > b ? (a > c ? a : c) : b > c ? b : c;
    }
  }
  /* What a point of the spectrum reads by chance: every 37th bin outside the lowest frequencies. */
  f64 count = 0, sum = 0, square = 0;
  for (i32 i = 0; i < cells; i += 37) {
    const i32 u = i & (n - 1), v = i / n;
    const i32 fu = u < half ? u : u - n, fv = v < half ? v : v - n;
    if (fu * fu + fv * fv < 576) continue;
    const f64 value = peaks[i] > 24 ? 24 : (f64)peaks[i];
    sum += value;
    square += value * value;
    count += 1;
  }
  const f64 mean = sum / count, spread = square / count - mean * mean;
  stats[0] = mean;
  stats[1] = rootd(spread > 1e-6 ? spread : 1e-6);
  top = kept;
  return 1;
}

/* SipHash-2-4 of src/image/sip.ts: the key as four words of 32 bits, low first; the answer as its two halves. */
static u64 rotl(u64 x, i32 b) { return (x << b) | (x >> (64 - b)); }
#define SIPROUND do { \
    v0 += v1; v1 = rotl(v1, 13); v1 ^= v0; v0 = rotl(v0, 32); \
    v2 += v3; v3 = rotl(v3, 16); v3 ^= v2; \
    v0 += v3; v3 = rotl(v3, 21); v3 ^= v0; \
    v2 += v1; v1 = rotl(v1, 17); v1 ^= v2; v2 = rotl(v2, 32); \
  } while (0)
static u64 siphash(const u32 *key, const u8 *m, i32 length) {
  const u64 k0 = (u64)key[0] | ((u64)key[1] << 32), k1 = (u64)key[2] | ((u64)key[3] << 32);
  u64 v0 = k0 ^ 0x736f6d6570736575ull, v1 = k1 ^ 0x646f72616e646f6dull, v2 = k0 ^ 0x6c7967656e657261ull, v3 = k1 ^ 0x7465646279746573ull;
  const i32 whole = length & ~7;
  for (i32 at = 0; at < whole; at += 8) {
    u64 word = 0;
    for (i32 k = 0; k < 8; k++) word |= (u64)m[at + k] << (8 * k);
    v3 ^= word; SIPROUND; SIPROUND; v0 ^= word;
  }
  u64 last = (u64)(length & 255) << 56;
  for (i32 k = 0; k < length - whole; k++) last |= (u64)m[whole + k] << (8 * k);
  v3 ^= last; SIPROUND; SIPROUND; v0 ^= last;
  v2 ^= 0xff; SIPROUND; SIPROUND; SIPROUND; SIPROUND;
  return v0 ^ v1 ^ v2 ^ v3;
}

/*
 * readBound of src/image/light.ts for one frame of K x K cells, its cells worked out at the gain
 * read (share: what each adds to the mean of its block; cos and sin of its place on the lattice):
 * for each orientation the cells put in the picture's own order (from: per orientation, the
 * cell of the copy each one is; block: the block of the signature each is in), the signature
 * read and its doubtful digits, and the cells held against the lattice the key (four words) has
 * for each reading of them. cs: room for the cells in pairs; turns: cos and sin of 256ths of a
 * turn. The greatest squared length, and its orientation in orientation.
 */
#define BLOCKS 4
#define DIGITS (2 * BLOCKS * (BLOCKS - 1))
EXPORT(bounds) f64 bounds(const f64 *share, const f64 *cos, const f64 *sin, i32 K, const i32 *from, const i32 *block, const u32 *key, f64 *cs, const f64 *turns, i32 *orientation) {
  const i32 n2 = K * K;
  i32 first[DIGITS], second[DIGITS], digits[DIGITS], sign[DIGITS], doubts[DIGITS];
  f32 margin[DIGITS];
  u8 read[DIGITS];
  /* The two blocks of each digit: side by side along the rows, then one above the other. */
  i32 at = 0;
  for (i32 j = 0; j < BLOCKS; j++) for (i32 i = 0; i + 1 < BLOCKS; i++) { first[at] = j * BLOCKS + i; second[at++] = j * BLOCKS + i + 1; }
  for (i32 j = 0; j + 1 < BLOCKS; j++) for (i32 i = 0; i < BLOCKS; i++) { first[at] = j * BLOCKS + i; second[at++] = (j + 1) * BLOCKS + i; }
  f64 best = 0;
  i32 bestO = 0;
  for (i32 o = 0; o < 8; o++) {
    const i32 *f = from + o * n2;
    f64 blocks[BLOCKS * BLOCKS];
    for (i32 b = 0; b < BLOCKS * BLOCKS; b++) blocks[b] = 0;
    for (i32 i = 0; i < n2; i++) { const i32 c = f[i]; blocks[block[i]] += share[c]; cs[2 * i] = cos[c]; cs[2 * i + 1] = sin[c]; }
    i32 doubtful = 0;
    for (i32 n = 0; n < DIGITS; n++) {
      const f64 d = blocks[first[n]] - blocks[second[n]];
      digits[n] = d > 4 ? 1 : d < -4 ? -1 : 0;
      sign[n] = d >= 0 ? 1 : -1;
      margin[n] = (f32)absd(absd(d) - 4);
      /* The doubtful digits, the nearest to its threshold first (of equals, the first). */
      if (margin[n] < 0.75) {
        i32 k = doubtful++;
        for (; k > 0 && margin[doubts[k - 1]] > margin[n]; k--) doubts[k] = doubts[k - 1];
        doubts[k] = n;
      }
    }
    if (doubtful > 5) doubtful = 5;
    for (i32 n = 0; n < DIGITS; n++) read[n] = (u8)(digits[n] + 1);
    for (i32 v = 0; v < 1 << doubtful; v++) {
      for (i32 b = 0; b < doubtful; b++) { const i32 d = doubts[b]; read[d] = (u8)(((v >> b) & 1 ? (digits[d] != 0 ? 0 : sign[d]) : digits[d]) + 1); }
      const u64 h = siphash(key, read, DIGITS);
      const f64 z = bound(cs, n2, (u32)h, (u32)(h >> 32), turns);
      if (z > best) { best = z; bestO = o; }
    }
  }
  *orientation = bestO;
  return best;
}


/*
 * The first half of turnOf (src/image/turn.ts): the copy reduced by `by` to w x h, its brightness
 * (y), and its edges: where (xs, ys, from the middle) and which way the brightness climbs (gxs,
 * gys), each in a run of its own. How many.
 */
EXPORT(edges) i32 edges(const u8 *src, i32 width, i32 by, i32 w, i32 h, f32 *y, f64 *xs, f64 *ys, f64 *gxs, f64 *gys) {
  const f64 area = (f64)(by * by);
  for (i32 j = 0; j < h; j++) for (i32 i = 0; i < w; i++) {
    f64 sum = 0;
    for (i32 v = 0; v < by; v++) for (i32 u = 0; u < by; u++) {
      const u8 *p = src + 4 * ((j * by + v) * width + i * by + u);
      sum += 0.299 * (f64)p[0] + 0.587 * (f64)p[1] + 0.114 * (f64)p[2];
    }
    y[j * w + i] = (f32)(sum / area);
  }
  const f64 midX = (f64)w / 2, midY = (f64)h / 2;
  i32 count = 0;
  for (i32 j = 1; j < h - 1; j++) for (i32 i = 1; i < w - 1; i++) {
    const f64 gx = (f64)y[j * w + i + 1] - (f64)y[j * w + i - 1], gy = (f64)y[(j + 1) * w + i] - (f64)y[(j - 1) * w + i];
    if (gx * gx + gy * gy < 576) continue;
    xs[count] = (f64)i - midX; ys[count] = (f64)j - midY; gxs[count] = gx; gys[count] = gy;
    count++;
  }
  return count;
}

/*
 * scoreNearZero of src/image/mark.ts: the fold's cross-spectrum (re, im at the plan's bins, fu
 * and fv their frequencies) summed at each of nine shifts (shifts: qx, qy in 512ths of the grid,
 * and whether it is the shift of nought, which needs no turn), the running sums read over each
 * of the plan's ranges (from, to) against the energy of that range. turns: cos and sin of whole
 * 512ths of a turn from -TURNS on, as the script keeps them; one not yet worked out (not a
 * number) is listed in missing and the reading is not made: the count of them, as a number under
 * nought. Else nought, with the best score and the shift it was read at in out.
 */
EXPORT(nearzero) i32 nearzero(const f64 *re, const f64 *im, const i32 *fu, const i32 *fv, i32 bins, const i32 *ranges, i32 count, const f64 *shifts, const f64 *turns, i32 half, i32 *missing, f64 *sums, f64 *energies, f64 *out) {
  f64 energy = 0;
  sums[0] = energies[0] = 0;
  for (i32 k = 0; k < bins; k++) { energy += re[k] * re[k] + im[k] * im[k]; energies[k + 1] = energy; }
  i32 lost = 0;
  /* Every turn first: a reading is made only when all of them are known. */
  for (i32 s = 0; s < 9; s++) {
    if (shifts[3 * s + 2] != 0) continue;
    const i32 qx = (i32)shifts[3 * s], qy = (i32)shifts[3 * s + 1];
    for (i32 k = 0; k < bins; k++) {
      const i32 q = fu[k] * qx + fv[k] * qy;
      const f64 c = turns[2 * (q + half)];
      if (c != c) missing[lost++] = q;
    }
  }
  if (lost) return -lost;
  f64 best = -1.0 / 0.0;
  i32 at = 0;
  for (i32 s = 0; s < 9; s++) {
    f64 sum = 0;
    if (shifts[3 * s + 2] != 0) for (i32 k = 0; k < bins; k++) { sum += re[k]; sums[k + 1] = sum; }
    else {
      const i32 qx = (i32)shifts[3 * s], qy = (i32)shifts[3 * s + 1];
      for (i32 k = 0; k < bins; k++) {
        const f64 *turn = turns + 2 * (fu[k] * qx + fv[k] * qy + half);
        sum += re[k] * turn[0] - im[k] * turn[1];
        sums[k + 1] = sum;
      }
    }
    for (i32 r = 0; r < count; r++) {
      const i32 from = ranges[2 * r], to = ranges[2 * r + 1];
      const f64 score = (sums[to] - sums[from]) / rootd(energies[to] - energies[from] + 1e-30);
      if (score > best) { best = score; at = s; }
    }
  }
  out[0] = best;
  out[1] = (f64)at;
  return 0;
}

/* searchUprightGrids of src/image/mark.ts: upright grids only, every period by steps of 0.3 %, along both axes and mirrored or not, kept as keepBest keeps them. The length of best. */
EXPORT(upgrids) i32 upgrids(const f32 *peaks, i32 n, const f64 *u, const f64 *v, i32 points, i32 split, f64 minPeriod, f64 maxPeriod, f64 mean, f64 least, f64 cap, i32 limit, f64 *best) {
  const Sky k = { peaks, n, u, v, points, split, least, cap, mean };
  i32 length = 0;
  for (i32 axis = 0; axis < 2; axis++) {
    const f64 ux = axis ? 0 : 1, uy = axis ? 1 : 0;
    for (i32 turn = 0; turn < 2; turn++) {
      const f64 mirror = turn ? -1 : 1;
      for (f64 period = minPeriod; period <= maxPeriod; period *= 1.003) {
        const f64 f = 1 / period;
        const f64 a = ux * f, b = uy * f, c = -uy * f * mirror, d = ux * f * mirror;
        const f64 score = sky(&k, a, b, c, d);
        if (score > 0) length = keep(best, length, limit, score, a, b, c, d);
      }
    }
  }
  return length;
}


/* ======== The large picture (src/image/large.ts): worked out at a working size, written in one pass at full size. ======== */

/* makeRoom on four pixels: white and black of a pixel that is not wholly transparent moved in by a level. */
static inline v128_t lg_room(v128_t v) {
  const v128_t seen = wasm_v128_and(wasm_v128_not(wasm_i32x4_eq(wasm_v128_and(v, wasm_i32x4_splat((i32)0xff000000)), wasm_i32x4_splat(0))), wasm_i32x4_splat(0x00ffffff));
  const v128_t one = wasm_u8x16_splat(1);
  const v128_t down = wasm_v128_and(wasm_v128_and(wasm_i8x16_eq(v, wasm_u8x16_splat(255)), seen), one);
  const v128_t up = wasm_v128_and(wasm_v128_and(wasm_i8x16_eq(v, wasm_u8x16_splat(0)), seen), one);
  return wasm_i8x16_add(wasm_i8x16_sub(v, down), up);
}
static inline u32 lg_room1(u32 p) {
  if (!(p >> 24)) return p;
  for (i32 c = 0; c < 3; c++) { const u32 v = (p >> (8 * c)) & 255u; if (v == 255) p -= 1u << (8 * c); else if (v == 0) p += 1u << (8 * c); }
  return p;
}

/* The brightness of a row (after makeRoom) in 1024ths of a level: 306 r + 601 g + 117 b. */
static void lg_luma(const u8 *row, i32 w, i32 *out) {
  const v128_t weights = wasm_i16x8_make(306, 601, 117, 0, 306, 601, 117, 0);
  i32 x = 0;
  for (; x + 4 <= w; x += 4) {
    const v128_t v = lg_room(wasm_v128_load(row + 4 * x));
    const v128_t dl = wasm_i32x4_dot_i16x8(wasm_u16x8_extend_low_u8x16(v), weights), dh = wasm_i32x4_dot_i16x8(wasm_u16x8_extend_high_u8x16(v), weights);
    wasm_v128_store(out + x, wasm_i32x4_add(wasm_i32x4_shuffle(dl, dh, 0, 2, 4, 6), wasm_i32x4_shuffle(dl, dh, 1, 3, 5, 7)));
  }
  for (; x < w; x++) { const u32 p = lg_room1(*(const word *)(row + 4 * x)); out[x] = 306 * (i32)(p & 255u) + 601 * (i32)((p >> 8) & 255u) + 117 * (i32)((p >> 16) & 255u); }
}

/* Twice the step of brightness at each pixel of row mid (|right - left| + |down - up|, the ends with themselves), then the strongest of three along the row. */
static void lg_step(const i32 *up, const i32 *mid, const i32 *down, i32 w, i32 *step, i32 *wide) {
  step[0] = (w > 1 ? (mid[1] > mid[0] ? mid[1] - mid[0] : mid[0] - mid[1]) : 0) + (down[0] > up[0] ? down[0] - up[0] : up[0] - down[0]);
  i32 x = 1;
  for (; x + 4 < w; x += 4) {
    const v128_t dx = wasm_i32x4_abs(wasm_i32x4_sub(wasm_v128_load(mid + x + 1), wasm_v128_load(mid + x - 1)));
    const v128_t dy = wasm_i32x4_abs(wasm_i32x4_sub(wasm_v128_load(down + x), wasm_v128_load(up + x)));
    wasm_v128_store(step + x, wasm_i32x4_add(dx, dy));
  }
  for (; x < w; x++) {
    const i32 r = x < w - 1 ? mid[x + 1] : mid[x], l = mid[x - 1];
    step[x] = (r > l ? r - l : l - r) + (down[x] > up[x] ? down[x] - up[x] : up[x] - down[x]);
  }
  wide[0] = w > 1 && step[1] > step[0] ? step[1] : step[0];
  x = 1;
  for (; x + 4 < w; x += 4) wasm_v128_store(wide + x, wasm_i32x4_max(wasm_i32x4_max(wasm_v128_load(step + x - 1), wasm_v128_load(step + x)), wasm_v128_load(step + x + 1)));
  for (; x < w; x++) { i32 m = step[x]; if (step[x - 1] > m) m = step[x - 1]; if (x < w - 1 && step[x + 1] > m) m = step[x + 1]; wide[x] = m; }
}

/* What each pixel of a row hides, in 256ths of a level: quiet + min(share * strongest step, most), from the strongest of three rows of wide. */
static void lg_hide(const i32 *a, const i32 *b, const i32 *c, i32 w, i32 quiet, u32 share, u32 limit, i32 most, i32 *out) {
  const v128_t lim = wasm_i32x4_splat((i32)limit), sh = wasm_i32x4_splat((i32)share), mo = wasm_i32x4_splat(most), q = wasm_i32x4_splat(quiet);
  i32 x = 0;
  for (; x + 4 <= w; x += 4) {
    const v128_t m = wasm_u32x4_min(wasm_i32x4_max(wasm_i32x4_max(wasm_v128_load(a + x), wasm_v128_load(b + x)), wasm_v128_load(c + x)), lim);
    wasm_v128_store(out + x, wasm_i32x4_add(q, wasm_i32x4_min(wasm_u32x4_shr(wasm_i32x4_mul(m, sh), 16), mo)));
  }
  for (; x < w; x++) {
    i32 m = b[x]; if (a[x] > m) m = a[x]; if (c[x] > m) m = c[x];
    const u32 mc = (u32)m < limit ? (u32)m : limit;
    const i32 more = (i32)((mc * share) >> 16);
    out[x] = quiet + (more < most ? more : most);
  }
}

static inline i32 lg_sum(v128_t v) { return wasm_i32x4_extract_lane(v, 0) + wasm_i32x4_extract_lane(v, 1) + wasm_i32x4_extract_lane(v, 2) + wasm_i32x4_extract_lane(v, 3); }

/* Rings of rows for one strip: brightness of five rows, steps and their strongest of three. */
typedef struct { const u8 *data; i32 w, h, ya; i32 *luma, *step, *wide, *hide; i32 lumaNext, wideNext; } LgRows;

static const i32 *lg_luma_row(LgRows *g, i32 r) { return g->luma + (r % 5) * g->w; }
static const i32 *lg_wide_row(LgRows *g, i32 r) { return g->wide + (r % 3) * g->w; }

/* The hide of row j: every row it needs worked out first, in order. */
static const i32 *lg_hide_row(LgRows *g, i32 j, i32 quiet, u32 share, u32 limit, i32 most) {
  const i32 h = g->h, w = g->w;
  const i32 needWide = j + 1 < h ? j + 1 : h - 1;
  const i32 needLuma = needWide + 1 < h ? needWide + 1 : h - 1;
  while (g->lumaNext <= needLuma) { const i32 r = g->lumaNext++; lg_luma(g->data + 4 * (r - g->ya) * w, w, g->luma + (r % 5) * w); }
  while (g->wideNext <= needWide) {
    const i32 r = g->wideNext++;
    lg_step(lg_luma_row(g, r > 0 ? r - 1 : r), lg_luma_row(g, r), lg_luma_row(g, r + 1 < h ? r + 1 : r), w, g->step, g->wide + (r % 3) * w);
  }
  lg_hide(lg_wide_row(g, j > 0 ? j - 1 : j), lg_wide_row(g, j), lg_wide_row(g, j + 1 < h ? j + 1 : j), w, quiet, share, limit, most, g->hide);
  return g->hide;
}

static void lg_start(LgRows *g, const u8 *data, i32 w, i32 h, i32 y0, i32 *room) {
  g->data = data; g->w = w; g->h = h; g->ya = y0 > 2 ? y0 - 2 : 0;
  g->luma = room; g->step = room + 5 * w; g->wide = room + 6 * w; g->hide = room + 9 * w;
  g->lumaNext = g->ya; g->wideNext = y0 > 1 ? y0 - 1 : 0;
}

/*
 * The gathering pass over rows y0 to y1 of a strip (data: its rows from max(0, y0 - 2) on, two more
 * after y1 where the picture has them). Per block of f x f pixels, added in: the brightness, what
 * the pixels hide, how many have light left to gain, the alpha. Per cell of the tile's amplitude
 * maps (factor a side), when its last row is done: the mean brightness and the mean deviation
 * from it. y0 is a multiple of f and of factor. hq: quiet, share, limit, most of the hide in
 * 256ths of a level. room: 10 w + factor w ints.
 */
EXPORT(largeGather) void largeGather(const u8 *data, i32 w, i32 h, i32 y0, i32 y1, i32 f, i32 factor, const i32 *hq, i32 *room, u8 *hmap, i32 *bl, i32 *bh, i32 *bd, i32 *ba, f32 *mean, f32 *fine) {
  LgRows g; lg_start(&g, data, w, h, y0, room);
  i32 *band = room + 10 * w;
  const i32 ws = (w + f - 1) / f, mw = (w + factor - 1) / factor;
  for (i32 j = y0; j < y1; j++) {
    const i32 *hq32 = lg_hide_row(&g, j, hq[0], (u32)hq[1], (u32)hq[2], hq[3]);
    const i32 *luma = lg_luma_row(&g, j);
    const u8 *row = data + 4 * (j - g.ya) * w;
    /* What each pixel hides, kept for the writing pass in 32nds of a level (a byte). */
    u8 *hide = hmap + (u32)j * (u32)w;
    {
      i32 x = 0;
      for (; x + 4 <= w; x += 4) {
        const v128_t q = wasm_i32x4_shr(wasm_v128_load(hq32 + x), 3);
        const v128_t n16 = wasm_i16x8_narrow_i32x4(q, q);
        wasm_v128_store32_lane(hide + x, wasm_u8x16_narrow_i16x8(n16, n16), 0);
      }
      for (; x < w; x++) { const i32 q = hq32[x] >> 3; hide[x] = (u8)(q > 255 ? 255 : q); }
    }
    i32 *L = bl + (j / f) * ws, *H = bh + (j / f) * ws, *D = bd + (j / f) * ws, *A = ba + (j / f) * ws;
    if (j % f == 0) for (i32 X = 0; X < ws; X++) { L[X] = 0; H[X] = 0; D[X] = 0; A[X] = 0; }
    for (i32 X = 0, x = 0; X < ws; X++) {
      const i32 end = x + f < w ? x + f : w;
      i32 sl = 0, sh = 0, sd = 0, sa = 0;
      if (end - x >= 4) {
        /* Four pixels at a time, the sums of a block in lanes. */
        v128_t vl = wasm_i32x4_splat(0), vh = vl, vd = vl, va = vl;
        const v128_t full = wasm_i32x4_splat(252 * 1024);
        for (; x + 4 <= end; x += 4) {
          const v128_t l = wasm_v128_load(luma + x);
          vl = wasm_i32x4_add(vl, l); vh = wasm_i32x4_add(vh, wasm_u32x4_extend_low_u16x8(wasm_u16x8_extend_low_u8x16(wasm_v128_load32_zero(hide + x))));
          vd = wasm_i32x4_sub(vd, wasm_i32x4_le(l, full)); va = wasm_i32x4_add(va, wasm_u32x4_shr(wasm_v128_load(row + 4 * x), 24));
        }
        sl = lg_sum(vl); sh = lg_sum(vh) << 3; sd = lg_sum(vd); sa = lg_sum(va);
      }
      for (; x < end; x++) { sl += luma[x]; sh += (i32)hide[x] << 3; sd += luma[x] <= 252 * 1024; sa += row[4 * x + 3]; }
      L[X] += sl; H[X] += sh; D[X] += sd; A[X] += sa;
    }
    /* The tile's cells: their rows kept until the last, then the mean and the deviation from it. */
    const i32 in = j % factor;
    for (i32 x = 0; x < w; x++) band[in * w + x] = luma[x];
    if (in == factor - 1 || j == h - 1) {
      const i32 rows = in + 1, my = j / factor;
      for (i32 mx = 0; mx < mw; mx++) {
        const i32 xa = mx * factor, xb = xa + factor < w ? xa + factor : w, n = rows * (xb - xa);
        i32 sum = 0;
        f64 dev = 0;
        if (xb - xa == factor && (factor & 3) == 0 && factor <= 16) {
          /* Whole cells four pixels at a time; no lane's sum of deviations passes 2^32 (each under 2^26, at most 64 of them). */
          v128_t vs = wasm_i32x4_splat(0);
          for (i32 r = 0; r < rows; r++) for (i32 x = xa; x < xb; x += 4) vs = wasm_i32x4_add(vs, wasm_v128_load(band + r * w + x));
          sum = lg_sum(vs);
          const v128_t vn = wasm_i32x4_splat(n), vS = wasm_i32x4_splat(sum);
          v128_t vd = wasm_i32x4_splat(0);
          for (i32 r = 0; r < rows; r++) for (i32 x = xa; x < xb; x += 4) vd = wasm_i32x4_add(vd, wasm_i32x4_abs(wasm_i32x4_sub(wasm_i32x4_mul(vn, wasm_v128_load(band + r * w + x)), vS)));
          dev = (f64)(u32)wasm_i32x4_extract_lane(vd, 0) + (f64)(u32)wasm_i32x4_extract_lane(vd, 1) + (f64)(u32)wasm_i32x4_extract_lane(vd, 2) + (f64)(u32)wasm_i32x4_extract_lane(vd, 3);
        } else {
          for (i32 r = 0; r < rows; r++) for (i32 x = xa; x < xb; x++) sum += band[r * w + x];
          for (i32 r = 0; r < rows; r++) for (i32 x = xa; x < xb; x++) { const i32 d = n * band[r * w + x] - sum; dev += (f64)(d < 0 ? -d : d); }
        }
        mean[my * mw + mx] = (f32)((f64)sum / (1024.0 * (f64)n));
        fine[my * mw + mx] = (f32)(dev / (1024.0 * (f64)n * (f64)n));
      }
    }
  }
}

static inline f32 lg_floor(f32 v) { return __builtin_floorf(v); }

/*
 * The writing pass over rows y0 to y1 of a strip (data as for largeGather; out: rows y0 to y1).
 * Per pixel, after makeRoom: the field (bilinear between control points 16 f pixels apart) times
 * what the pixel hides, rounded against the plane's R2 sequence; every channel scaled by it (or
 * moved by it, in the dark); then the tile's grain, rounded against the same sequence with its two
 * steps swapped (a pattern of its own, as free of structure, that does not follow the light's). All in
 * floats, as the script rounds them. sums: the squared change of green and the pixels counted.
 */
EXPORT(largeWrite) void largeWrite(u8 *data, i32 w, i32 y0, i32 y1, i32 f, const u8 *hmap, const f64 *c, i32 gw,
    i32 factor, const f32 *ampC, const f32 *ampF, i32 mw, const f32 *tiles, const i32 *tx0, const f32 *txw, i32 span, const i32 *ty0, const f64 *twy,
    f32 *rows, f32 *fx, f32 *pix, f32 *amps, f64 *sums) {
  const i32 grid = f, bits = __builtin_ctz((u32)f);
  for (i32 k = 0; k < grid; k++) fx[k] = (f32)(((f64)k + 0.5) / (f64)grid);
  f32 *rowc = rows, *coarseRow = rows + gw, *fineRow = coarseRow + TILE + 1;
  f32 *cpix = pix, *fpix = pix + span + 4, *ac = amps, *af = amps + w;
  const v128_t weights = wasm_i16x8_make(306, 601, 117, 0, 306, 601, 117, 0);
  i32 band = -1;
  f64 squared = 0, touched = 0;
  for (i32 j = y0; j < y1; j++) {
    const u8 *hide = hmap + (u32)j * (u32)w;
    const u8 *src = data + 4 * (j - y0) * w;
    u8 *dst = data + 4 * (j - y0) * w;
    /* The field along the row. */
    const f64 v = ((f64)j + 0.5) / (f64)grid, jy = floord(v), fy = v - jy;
    const f64 *c0 = c + (i32)jy * gw, *c1 = c0 + gw;
    for (i32 i = 0; i < gw; i++) rowc[i] = (f32)(c0[i] * (1 - fy) + c1[i] * fy);
    /* The tile along the row, per column of one span (and four more, wrapped). */
    const f64 wy = twy[j];
    const f32 *ta = tiles + ty0[j] * TILE, *tb = tiles + ((ty0[j] + 1) % TILE) * TILE;
    const f32 *fa = ta + TILE * TILE, *fb = tb + TILE * TILE;
    for (i32 k = 0; k < TILE; k++) { coarseRow[k] = (f32)((f64)ta[k] * (1 - wy) + (f64)tb[k] * wy); fineRow[k] = (f32)((f64)fa[k] * (1 - wy) + (f64)fb[k] * wy); }
    coarseRow[TILE] = coarseRow[0]; fineRow[TILE] = fineRow[0];
    for (i32 t = 0; t < span; t++) {
      const i32 cx = tx0[t]; const f32 wx = txw[t];
      cpix[t] = coarseRow[cx] + (coarseRow[cx + 1] - coarseRow[cx]) * wx;
      fpix[t] = fineRow[cx] + (fineRow[cx + 1] - fineRow[cx]) * wx;
    }
    for (i32 k = 0; k < 4; k++) { cpix[span + k] = cpix[k % span]; fpix[span + k] = fpix[k % span]; }
    if (j / factor != band) {
      band = j / factor;
      for (i32 x = 0; x < w; x++) { ac[x] = ampC[band * mw + x / factor]; af[x] = ampF[band * mw + x / factor]; }
    }
    const u32 ry = (u32)j * 2447445414u, dy = (u32)j * 3242174889u;
    i32 t = 0, sq = 0, seen = 0;
    i32 x = 0;
    const v128_t c299 = wasm_f32x4_splat(1.0f / 1024.0f), c24 = wasm_f32x4_splat(24.0f), z = wasm_f32x4_splat(0);
    const v128_t unit = wasm_f32x4_splat(1.0f / 16777216.0f), q32 = wasm_f32x4_splat(1.0f / 32.0f), magic = wasm_f32x4_splat(12582912.0f), q15 = wasm_f32x4_splat(32768.0f);
    /* The light's thresholds walk the R2 sequence (x a1 + y a2), the grain's the same sequence with the steps swapped (x a2 + y a1). */
    v128_t r2i = wasm_i32x4_add(wasm_i32x4_splat((i32)ry), wasm_i32x4_make(0, (i32)3242174889u, (i32)(2u * 3242174889u), (i32)(3u * 3242174889u)));
    v128_t dgi = wasm_i32x4_add(wasm_i32x4_splat((i32)dy), wasm_i32x4_make(0, (i32)2447445414u, (i32)(2u * 2447445414u), (i32)(3u * 2447445414u)));
    const v128_t r2step = wasm_i32x4_splat((i32)(4u * 3242174889u)), dgstep = wasm_i32x4_splat((i32)(4u * 2447445414u));
    v128_t sqv = wasm_i32x4_splat(0), cntv = wasm_i16x8_splat(0);
    /*
     * Eight pixels at a time. Per pixel, in floats: the light's shift (the field times what the pixel
     * hides, rounded against R2), its part of each colour m = shift / brightness where that is
     * above 24 (colours scaled) and else a lift by the shift itself, and the grain. Then per
     * colour in 16 bits: c + round(c m) + lift + grain, m in 32768ths.
     */
    for (; x + 8 <= w; x += 8) {
      const i32 i = x >> bits, k = x & (grid - 1);
      const v128_t a0 = wasm_f32x4_splat(rowc[i]), a1 = wasm_f32x4_splat(rowc[i + 1]);
      const v128_t raw0 = wasm_v128_load(src + 4 * x), raw1 = wasm_v128_load(src + 4 * x + 16);
      const v128_t p0 = lg_room(raw0), p1 = lg_room(raw1);
      const v128_t hide16 = wasm_u16x8_extend_low_u8x16(wasm_v128_load64_zero(hide + x));
      v128_t mq[2], bq[2];
      for (i32 hf = 0; hf < 2; hf++) {
        const v128_t px = hf ? p1 : p0, raw = hf ? raw1 : raw0;
        const v128_t xf = wasm_v128_load(fx + k + 4 * hf);
        const v128_t field = wasm_f32x4_add(wasm_f32x4_mul(a0, wasm_f32x4_sub(wasm_f32x4_splat(1.0f), xf)), wasm_f32x4_mul(a1, xf));
        const v128_t hidef = wasm_f32x4_mul(wasm_f32x4_convert_i32x4(hf ? wasm_u32x4_extend_high_u16x8(hide16) : wasm_u32x4_extend_low_u16x8(hide16)), q32);
        const v128_t dl = wasm_i32x4_dot_i16x8(wasm_u16x8_extend_low_u8x16(px), weights), dh = wasm_i32x4_dot_i16x8(wasm_u16x8_extend_high_u8x16(px), weights);
        const v128_t lum = wasm_f32x4_mul(wasm_f32x4_convert_i32x4(wasm_i32x4_add(wasm_i32x4_shuffle(dl, dh, 0, 2, 4, 6), wasm_i32x4_shuffle(dl, dh, 1, 3, 5, 7))), c299);
        const v128_t r2 = wasm_f32x4_mul(wasm_f32x4_convert_i32x4(wasm_u32x4_shr(r2i, 8)), unit);
        const v128_t shift = wasm_f32x4_floor(wasm_f32x4_add(wasm_f32x4_mul(field, hidef), r2));
        const v128_t bright = wasm_f32x4_gt(lum, c24);
        const v128_t m = wasm_v128_and(wasm_f32x4_div(shift, lum), bright);
        const v128_t lift = wasm_v128_andnot(shift, bright);
        const v128_t dith = wasm_f32x4_mul(wasm_f32x4_convert_i32x4(wasm_u32x4_shr(dgi, 8)), unit);
        const v128_t change = wasm_f32x4_add(wasm_f32x4_mul(wasm_v128_load(ac + x + 4 * hf), wasm_v128_load(cpix + t)), wasm_f32x4_mul(wasm_v128_load(af + x + 4 * hf), wasm_v128_load(fpix + t)));
        t += 4; if (t >= span) t -= span;
        const v128_t live = wasm_v128_not(wasm_i32x4_eq(wasm_u32x4_shr(raw, 24), wasm_i32x4_splat(0)));
        const v128_t b = wasm_f32x4_add(lift, wasm_v128_and(wasm_f32x4_floor(wasm_f32x4_add(change, dith)), live));
        /* To integers by the float of 1.5 2^23 (to nearest, even on a tie). */
        mq[hf] = wasm_i32x4_sub(wasm_f32x4_add(wasm_f32x4_mul(m, q15), magic), magic);
        bq[hf] = wasm_i32x4_sub(wasm_f32x4_add(b, magic), magic);
        r2i = wasm_i32x4_add(r2i, r2step); dgi = wasm_i32x4_add(dgi, dgstep);
      }
      const v128_t m16 = wasm_i16x8_narrow_i32x4(mq[0], mq[1]), b16 = wasm_i16x8_narrow_i32x4(bq[0], bq[1]);
      /* Colour by colour: r of the eight pixels then g, b then a. */
      const v128_t rg = wasm_i8x16_shuffle(p0, p1, 0, 4, 8, 12, 16, 20, 24, 28, 1, 5, 9, 13, 17, 21, 25, 29);
      const v128_t ba = wasm_i8x16_shuffle(p0, p1, 2, 6, 10, 14, 18, 22, 26, 30, 3, 7, 11, 15, 19, 23, 27, 31);
      const v128_t R = wasm_u16x8_extend_low_u8x16(rg), G = wasm_u16x8_extend_high_u8x16(rg), B = wasm_u16x8_extend_low_u8x16(ba), A = wasm_u16x8_extend_high_u8x16(ba);
      const v128_t Ro = wasm_i16x8_add(wasm_i16x8_add(R, wasm_i16x8_q15mulr_sat(R, m16)), b16);
      const v128_t Go = wasm_i16x8_add(wasm_i16x8_add(G, wasm_i16x8_q15mulr_sat(G, m16)), b16);
      const v128_t Bo = wasm_i16x8_add(wasm_i16x8_add(B, wasm_i16x8_q15mulr_sat(B, m16)), b16);
      const v128_t rgo = wasm_u8x16_narrow_i16x8(Ro, Go), bao = wasm_u8x16_narrow_i16x8(Bo, A);
      wasm_v128_store(dst + 4 * x, wasm_i8x16_shuffle(rgo, bao, 0, 8, 16, 24, 1, 9, 17, 25, 2, 10, 18, 26, 3, 11, 19, 27));
      wasm_v128_store(dst + 4 * x + 16, wasm_i8x16_shuffle(rgo, bao, 4, 12, 20, 28, 5, 13, 21, 29, 6, 14, 22, 30, 7, 15, 23, 31));
      /* The squared change of green against the picture as it came, where it is not transparent. */
      const v128_t G0 = wasm_u16x8_extend_low_u8x16(wasm_i8x16_shuffle(raw0, raw1, 1, 5, 9, 13, 17, 21, 25, 29, 1, 5, 9, 13, 17, 21, 25, 29));
      const v128_t live16 = wasm_v128_not(wasm_i16x8_eq(A, wasm_i16x8_splat(0)));
      const v128_t dg = wasm_v128_and(wasm_i16x8_sub(wasm_u16x8_extend_high_u8x16(rgo), G0), live16);
      sqv = wasm_i32x4_add(sqv, wasm_i32x4_dot_i16x8(dg, dg));
      cntv = wasm_i16x8_sub(cntv, live16);
    }
    (void)z;
    sq = lg_sum(sqv);
    seen = lg_sum(wasm_i32x4_extadd_pairwise_i16x8(cntv));
    for (; x < w; x++) {
      const u32 raw = *(const word *)(src + 4 * x), p = lg_room1(raw);
      const i32 i = x / grid, k = x % grid;
      const f32 field = rowc[i] * (1.0f - fx[k]) + rowc[i + 1] * fx[k];
      const f32 hidef = (f32)hide[x] * (1.0f / 32.0f);
      const f32 r2 = (f32)(((u32)x * 3242174889u + ry) >> 8) * (1.0f / 16777216.0f);
      const f32 shift = lg_floor(field * hidef + r2);
      const f32 lum = (f32)(306 * (i32)(p & 255u) + 601 * (i32)((p >> 8) & 255u) + 117 * (i32)((p >> 16) & 255u)) * (1.0f / 1024.0f);
      const i32 bright = lum > 24.0f;
      const f32 m = bright ? shift / lum : 0.0f, lift = bright ? 0.0f : shift;
      const f32 dith = (f32)(((u32)x * 2447445414u + dy) >> 8) * (1.0f / 16777216.0f);
      const f32 change = ac[x] * cpix[t] + af[x] * fpix[t];
      const i32 live = (p >> 24) != 0;
      const f32 b = lift + (live ? lg_floor(change + dith) : 0.0f);
      i32 mq = (i32)((m * 32768.0f + 12582912.0f) - 12582912.0f), bq = (i32)((b + 12582912.0f) - 12582912.0f);
      mq = mq < -32768 ? -32768 : mq > 32767 ? 32767 : mq;
      bq = bq < -32768 ? -32768 : bq > 32767 ? 32767 : bq;
      t++; if (t >= span) t -= span;
      u32 o = p & 0xff000000u;
      for (i32 ch = 0; ch < 3; ch++) {
        const i32 c = (i32)((p >> (8 * ch)) & 255u);
        i32 v = c + ((c * mq + 16384) >> 15) + bq;
        v = v < 0 ? 0 : v > 255 ? 255 : v;
        o |= (u32)v << (8 * ch);
      }
      if (live) { const i32 dg = (i32)((o >> 8) & 255u) - (i32)((raw >> 8) & 255u); sq += dg * dg; seen++; }
      *(word *)(dst + 4 * x) = o;
    }
    squared += (f64)sq; touched += (f64)seen;
  }
  sums[0] += squared; sums[1] += touched;
}

/* The amplitude maps of the tile from cells already measured (largeGather): mean and fine, mw x mh; fine becomes the fine map. out as for amplitude. */
EXPORT(amplitudeFrom) void amplitudeFrom(const f32 *mean, f32 *fine, i32 mw, i32 mh, f64 strength, const f64 *P, u32 *out) {
  f32 *coarse = floats(mw * mh);
  const u32 kept = top;
  amplitude_tail(coarse, fine, mean, mw, mh, strength, P, out);
  top = kept;
}

/*
 * The working copy of a large picture (src/image/picture.ts, shrink): every f x f pixels (f a
 * power of two up to 16) averaged, each channel the nearest whole number to the mean, a half
 * rounded up.
 */
EXPORT(shrink) void shrink(const u8 *src, i32 width, i32 height, i32 f, u8 *out) {
  const i32 w = width / f, h = height / f;
  i32 shift = 0;
  while ((1 << shift) < f * f) shift++;
  const v128_t half = wasm_i32x4_splat((f * f) >> 1);
  for (i32 y = 0; y < h; y++) {
    u8 *to = out + 4 * y * w;
    for (i32 x = 0; x < w; x++) {
      v128_t acc = wasm_i16x8_splat(0);
      for (i32 v = 0; v < f; v++) {
        const u8 *p = src + 4 * ((y * f + v) * width + x * f);
        for (i32 u = 0; u < f; u += 2) acc = wasm_i16x8_add(acc, wasm_u16x8_extend_low_u8x16(wasm_v128_load64_zero(p + 4 * u)));
      }
      const v128_t sum = wasm_i32x4_add(wasm_u32x4_extend_low_u16x8(acc), wasm_u32x4_extend_high_u16x8(acc));
      const v128_t mean = wasm_u32x4_shr(wasm_i32x4_add(sum, half), shift);
      const v128_t narrow = wasm_u16x8_narrow_i32x4(mean, mean);
      *(word *)(to + 4 * x) = (word)wasm_i32x4_extract_lane(wasm_u8x16_narrow_i16x8(narrow, narrow), 0);
    }
  }
}

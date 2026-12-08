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
EXPORT(amplitude) void amplitude(const u8 *data, i32 width, i32 height, i32 factor, f64 strength, const f64 *P, u32 *out) {
  const i32 mw = (width + factor - 1) / factor;
  const i32 mh = (height + factor - 1) / factor;
  const i32 pw = (mw + 1) / 2;
  const i32 ph = (mh + 1) / 2;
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

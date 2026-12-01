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

EXPORT(reset) void reset(void) { top = (u32)&__heap_base; }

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

static f64 mind(f64 a, f64 b) { return a < b ? a : b; }
static f64 maxd(f64 a, f64 b) { return a > b ? a : b; }
static f64 absd(f64 v) { return __builtin_fabs(v); }

enum { COARSE_FLOOR, COARSE_SLOPE, COARSE_CEIL, FINE_SLOPE, FINE_CEIL, DETAIL_FREE, LOW_FREE, LOW_REACH, STROKE_TEXTURE_MAX, EDGE_SHIFT, EDGE_LOW_CEIL, EDGE_SHARE, EDGE_FREE, EDGE_CEIL, EDGE_COARSE };

/*
 * The amplitude maps. out: offsets of coarse, fine, low (floats, mw*mh), stroke (bytes, mw*mh),
 * small and smallLow (floats, pw*ph), then mw, mh.
 */
EXPORT(amplitude) void amplitude(const u8 *data, i32 width, i32 height, i32 factor, f64 strength, f64 lowStrength, const f64 *P, const f32 *lowHides, u32 *out) {
  const i32 mw = (width + factor - 1) / factor;
  const i32 mh = (height + factor - 1) / factor;
  const i32 pw = (mw + 1) / 2;
  const i32 ph = (mh + 1) / 2;
  /* What is handed back first, what is only worked with after it. */
  f32 *coarse = floats(mw * mh);
  f32 *fine = floats(mw * mh);
  f32 *low = floats(mw * mh);
  u8 *stroke = (u8 *)alloc((u32)(mw * mh));
  f32 *pooledMean = floats(pw * ph);
  f32 *smallLow = floats(pw * ph);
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
        const v128_t ph = wasm_i32x4_dot_i16x8(wasm_u16x8_extend_high_u8x16(rowP), weights);
        const v128_t ql = wasm_i32x4_dot_i16x8(wasm_u16x8_extend_low_u8x16(rowQ), weights);
        const v128_t qh = wasm_i32x4_dot_i16x8(wasm_u16x8_extend_high_u8x16(rowQ), weights);
        const v128_t P = wasm_i32x4_add(wasm_i32x4_shuffle(pl, ph, 0, 2, 4, 6), wasm_i32x4_shuffle(pl, ph, 1, 3, 5, 7));
        const v128_t Q = wasm_i32x4_add(wasm_i32x4_shuffle(ql, qh, 0, 2, 4, 6), wasm_i32x4_shuffle(ql, qh, 1, 3, 5, 7));
        const v128_t pairs = wasm_i32x4_add(P, Q);
        const v128_t sum = wasm_i32x4_add(pairs, wasm_i32x4_shuffle(pairs, pairs, 1, 0, 3, 2));
        const v128_t apart = wasm_i32x4_add(wasm_i32x4_abs(wasm_i32x4_sub(wasm_i32x4_shl(P, 2), sum)), wasm_i32x4_abs(wasm_i32x4_sub(wasm_i32x4_shl(Q, 2), sum)));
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
  for (i32 py = 0; py < ph; py++) {
    i32 rowA = 2 * py * mw;
    i32 rowB = (2 * py + 1 < mh - 1 ? 2 * py + 1 : mh - 1) * mw;
    for (i32 px = 0; px < pw; px++) {
      i32 xa = 2 * px;
      i32 xb = xa + 1 < mw - 1 ? xa + 1 : mw - 1;
      pooled[py * pw + px] = (f32)(((f64)fine[rowA + xa] + (f64)fine[rowA + xb] + (f64)fine[rowB + xa] + (f64)fine[rowB + xb]) * 0.25);
      pooledMean[py * pw + px] = (f32)(((f64)mean[rowA + xa] + (f64)mean[rowA + xb] + (f64)mean[rowB + xa] + (f64)mean[rowB + xb]) * 0.25);
    }
  }
  f32 *hidden = blur3(min_filter(pooled, pw, ph, 2), pw, ph);
  f32 *local = floats(pw * ph);
  for (i32 py = 0; py < ph; py++) {
    i32 up = (py - 2 > 0 ? py - 2 : 0) * pw;
    i32 down = (py + 2 < ph - 1 ? py + 2 : ph - 1) * pw;
    for (i32 px = 0; px < pw; px++) {
      i32 left = px - 2 > 0 ? px - 2 : 0;
      i32 right = px + 2 < pw - 1 ? px + 2 : pw - 1;
      i32 here = py * pw + px;
      local[here] = (f32)absd((f64)pooledMean[here] - ((f64)pooledMean[up + px] + (f64)pooledMean[down + px] + (f64)pooledMean[py * pw + left] + (f64)pooledMean[py * pw + right]) * 0.25);
    }
  }
  f32 *busy = blur3(min_filter(box_blur(local, pw, ph, 2), pw, ph, (i32)P[LOW_REACH]), pw, ph);
  for (i32 i = 0; i < pw * ph; i++) smallLow[i] = 0;
  for (i32 my = 0; my < mh; my++) {
    i32 from = (my >> 1) * pw;
    for (i32 mx = 0, i = my * mw; mx < mw; mx++, i++) {
      f64 detail = (f64)hidden[from + (mx >> 1)] - P[DETAIL_FREE];
      f64 texture = detail > 0 ? detail : 0;
      f64 step = (f64)fine[i] - P[EDGE_FREE];
      f64 onEdge = step > 0 ? mind(P[EDGE_CEIL], P[EDGE_SHARE] * step) : 0;
      i32 onStroke = step > 0 && texture < P[STROKE_TEXTURE_MAX];
      stroke[i] = onStroke ? 1 : 0;
      f64 crowd = (f64)busy[from + (mx >> 1)];
      low[i] = crowd > P[LOW_FREE] ? (f32)(lowStrength * (f64)lowHides[crowd >= 64 ? 255 : (i32)(crowd * 4.0)]) : 0;
      smallLow[from + (mx >> 1)] = (f32)((f64)smallLow[from + (mx >> 1)] + 0.25 * ((f64)low[i] + (onStroke ? lowStrength * 0.5 * mind(P[EDGE_LOW_CEIL], 1.25 * P[EDGE_SHIFT] * (f64)fine[i]) : 0)));
      coarse[i] = (f32)(strength * maxd(mind(P[COARSE_CEIL], P[COARSE_FLOOR] + P[COARSE_SLOPE] * texture), P[EDGE_COARSE] * onEdge));
      fine[i] = (f32)(strength * mind(P[FINE_CEIL], maxd(P[FINE_SLOPE] * texture, onEdge)));
    }
  }
  out[0] = (u32)coarse; out[1] = (u32)fine; out[2] = (u32)low; out[3] = (u32)stroke;
  out[4] = (u32)pooledMean; out[5] = (u32)smallLow; out[6] = (u32)mw; out[7] = (u32)mh;
  top = kept;
}

/*
 * The pass over the pixels. maps: what amplitude() handed back. tiles: the coarse, the fine
 * and the low tile, TILE*TILE floats each. x0, xw: tile cell and weight of the first span
 * columns, after which the tile repeats (span is the width when it never does exactly).
 * y0, wy: per row. rows: room for 3*(TILE+1) floats; pix: for 3*(span+1) doubles.
 * result: the squared change and the pixels touched.
 */
EXPORT(apply) void apply(u8 *data, i32 width, i32 height, i32 factor, const u32 *maps, const f32 *tiles, const i32 *x0, const f32 *xw, i32 span, const i32 *y0, const f64 *wyOf, f32 *rows, f64 *pix, f64 edgeShift, f64 edgeCeil, f64 *result) {
  const f32 *coarseAmp = (const f32 *)maps[0];
  const f32 *fineAmp = (const f32 *)maps[1];
  const f32 *lowAmp = (const f32 *)maps[2];
  const u8 *onStroke = (const u8 *)maps[3];
  const i32 mw = (i32)maps[6];
  const f32 *coarseTile = tiles;
  const f32 *fineTile = tiles + TILE * TILE;
  const f32 *lowTile = tiles + 2 * TILE * TILE;
  f32 *coarseRow = rows;
  f32 *fineRow = rows + (TILE + 1);
  f32 *lowRow = rows + 2 * (TILE + 1);
  /* The three parts of this row at every column of one span: what the script works out pixel by pixel. */
  f64 *coarsePix = pix;
  f64 *finePix = pix + (span + 1);
  f64 *lowPix = pix + 2 * (span + 1);
  const v128_t greens = wasm_i16x8_make(0, -1, 0, 0, 0, -1, 0, 0);
  const i32 down = 4 * width;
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
      lowRow[c] = (f32)((f64)lowTile[rowA + c] * (1 - wy) + (f64)lowTile[rowB + c] * wy);
    }
    coarseRow[TILE] = coarseRow[0];
    fineRow[TILE] = fineRow[0];
    lowRow[TILE] = lowRow[0];
    for (i32 t = 0; t < span; t++) {
      const i32 cx = x0[t];
      const f64 wx = (f64)xw[t];
      coarsePix[t] = (f64)coarseRow[cx] + ((f64)coarseRow[cx + 1] - (f64)coarseRow[cx]) * wx;
      finePix[t] = (f64)fineRow[cx] + ((f64)fineRow[cx + 1] - (f64)fineRow[cx]) * wx;
      lowPix[t] = (f64)lowRow[cx] + ((f64)lowRow[cx + 1] - (f64)lowRow[cx]) * wx;
    }
    /* One more of each, so that two neighbours can be read across the end of a span. */
    coarsePix[span] = coarsePix[0];
    finePix[span] = finePix[0];
    lowPix[span] = lowPix[0];
    v128_t squares = wasm_i32x4_splat(0);
    const i32 inner = edgeShift > 0 && py > 0 && py < height - 1;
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
      const f64 low = (f64)lowAmp[at];
      const i32 stroke = inner && onStroke[at] == 1;
      i32 end = px + factor;
      if (end > width) end = width;
      if (factor == 2 && end - px == 2 && !stroke && (*(const word *)p >> 24) != 0 && (*(const word *)(p + 4) >> 24) != 0) {
        /* The usual cell: two pixels, neither transparent, no stroke. Both at once, each lane the same sums as below. */
        const u32 first = seed * 1664525u + 1013904223u;
        seed = first * 1664525u + 1013904223u;
        v128_t change = wasm_f64x2_mul(wasm_f64x2_splat(coarse), wasm_v128_load(coarsePix + t));
        if (fine != 0) change = wasm_f64x2_add(change, wasm_f64x2_mul(wasm_f64x2_splat(fine), wasm_v128_load(finePix + t)));
        if (low > 0) change = wasm_f64x2_add(change, wasm_f64x2_mul(wasm_f64x2_splat(low), wasm_v128_load(lowPix + t)));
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
        /* A part whose amplitude is nothing adds nothing: leaving it out gives the same number. */
        f64 change = coarse * coarsePix[here];
        if (fine != 0) change += fine * finePix[here];
        f64 lowest = low;
        if (stroke && px > 0 && px < width - 1) {
          i32 across = (i32)p[5] - (i32)p[-3];
          i32 along = (i32)p[1 + down] - (i32)p[1 - down];
          f64 step = (f64)((across < 0 ? -across : across) + (along < 0 ? -along : along)) * 0.5 * edgeShift;
          lowest += step > edgeCeil ? edgeCeil : step;
        }
        if (lowest > 0) change += lowest * lowPix[here];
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
 * The small copy as the detector will see it: whitened and folded along the tile (the first
 * half of informedLow in the script). bin0, share: fold bin and weight of each column; rowOf,
 * wyOf: of each row. grid: bins*bins doubles, the fold. Returns how much of a unit of pattern
 * arrives in the whitened copy, summed over the cells.
 */
EXPORT(fold) f64 fold(const f32 *small, const f32 *smallLow, i32 w, i32 h, const i32 *bin0, const f32 *share, const i32 *rowOf, const f64 *wyOf, i32 bins, f64 *grid) {
  const u32 kept = top;
  f32 *lowpass = box_blur(box_blur(small, w, h, 4), w, h, 4);
  f32 *residual = floats(w * h);
  f32 *energy = floats(w * h);
  for (i32 i = 0; i < w * h; i++) {
    residual[i] = (f32)((f64)small[i] - (f64)lowpass[i]);
    energy[i] = (f32)((f64)residual[i] * (f64)residual[i]);
  }
  f32 *local = box_blur(energy, w, h, 6);
  f64 *sum = (f64 *)alloc((u32)(bins * bins) * 8u);
  f64 *count = (f64 *)alloc((u32)(bins * bins) * 8u);
  for (i32 i = 0; i < bins * bins; i++) { sum[i] = 0; count[i] = 0; }
  f64 reach = 0;
  for (i32 y = 0; y < h; y++) {
    const i32 rowA = (rowOf[y] % bins) * bins;
    const i32 rowB = ((rowOf[y] + 1) % bins) * bins;
    const f64 wy = wyOf[y];
    for (i32 x = 0, i = y * w; x < w; x++, i++) {
      const f64 spread = 1.0 / __builtin_sqrt((f64)local[i] + 1.5);
      f64 v = (f64)residual[i] * spread;
      if (v > 3) v = 3;
      else if (v < -3) v = -3;
      reach += (f64)smallLow[i] * spread;
      const i32 a = bin0[x];
      const i32 b = a + 1 == bins ? 0 : a + 1;
      const f64 wx = (f64)share[x];
      sum[rowA + a] += v * (1 - wx) * (1 - wy);
      count[rowA + a] += (1 - wx) * (1 - wy);
      sum[rowA + b] += v * wx * (1 - wy);
      count[rowA + b] += wx * (1 - wy);
      sum[rowB + a] += v * (1 - wx) * wy;
      count[rowB + a] += (1 - wx) * wy;
      sum[rowB + b] += v * wx * wy;
      count[rowB + b] += wx * wy;
    }
  }
  for (i32 i = 0; i < bins * bins; i++) grid[i] = count[i] > 0 ? sum[i] / count[i] : 0;
  top = kept;
  return reach;
}

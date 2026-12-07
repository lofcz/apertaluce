/**
 * A turned copy, set upright by its own straight lines.
 *
 * The light of a picture is read on its frame, and a frame is looked for along rows and columns.
 * A copy turned by an odd angle has neither. But a picture's long straight edges (its border
 * against the paper, the lines of a page, of text, of a building) lie along two directions a
 * quarter turn apart, and a turn moves both by the same angle: the gradients of the copy say by
 * how much. The copy is turned back by that and read as any other.
 */
import type { RgbaImage } from "./mark.ts";

/** Longer side of the reduced picture the angle is measured on. */
const WORK = 640;
/** A gradient weaker than this (grey levels across two pixels) is not an edge. */
const EDGE = 24;
/** Under this many degrees the copy is upright. */
const UPRIGHT = 0.15;

/**
 * The angle in degrees, within 45 either way, by which the copy's straight edges are turned from
 * the rows and columns. Null when they are not turned, or when the copy has no two such directions.
 */
export function turnOf(image: RgbaImage): number | null {
  const by = Math.max(1, Math.ceil(Math.max(image.width, image.height) / WORK));
  const w = Math.floor(image.width / by), h = Math.floor(image.height / by);
  if (w < 48 || h < 48) return null;
  const y = new Float32Array(w * h);
  const d = image.data;
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    let sum = 0;
    for (let v = 0; v < by; v++) for (let u = 0; u < by; u++) {
      const p = 4 * ((j * by + v) * image.width + i * by + u);
      sum += 0.299 * d[p]! + 0.587 * d[p + 1]! + 0.114 * d[p + 2]!;
    }
    y[j * w + i] = sum / (by * by);
  }
  // Edges: where, and which way the brightness climbs.
  const xs: number[] = [], ys: number[] = [], gxs: number[] = [], gys: number[] = [];
  for (let j = 1; j < h - 1; j++) for (let i = 1; i < w - 1; i++) {
    const gx = y[j * w + i + 1]! - y[j * w + i - 1]!, gy = y[(j + 1) * w + i]! - y[(j - 1) * w + i]!;
    if (gx * gx + gy * gy < EDGE * EDGE) continue;
    xs.push(i - w / 2); ys.push(j - h / 2); gxs.push(gx); gys.push(gy);
  }
  if (xs.length < 200) return null;
  // The edges summed along rows and columns turned by an angle pile up sharpest at the copy's own.
  // Each edge is shared between the two lines it lies between: rounded to one, lines at a slope of
  // small whole numbers (2 in 5, 1 in 3) would pile up by the grid alone.
  const reach = Math.ceil(Math.hypot(w, h) / 2) + 3;
  const rows = new Float64Array(2 * reach), cols = new Float64Array(2 * reach);
  const sharp = (angle: number): number => {
    const c = Math.cos(angle), s = Math.sin(angle);
    rows.fill(0); cols.fill(0);
    for (let k = 0; k < xs.length; k++) {
      const x = xs[k]!, yy = ys[k]!, gx = gxs[k]!, gy = gys[k]!;
      const along = gx * c + gy * s, across = -gx * s + gy * c;
      // An edge along the turned rows climbs across them.
      const row = Math.abs(across) > Math.abs(along);
      const at = (row ? -x * s + yy * c : x * c + yy * s) + reach, low = Math.floor(at), part = at - low;
      const weight = row ? Math.abs(across) : Math.abs(along), into = row ? rows : cols;
      into[low]! += weight * (1 - part); into[low + 1]! += weight * part;
    }
    let sum = 0;
    for (let k = 0; k < rows.length; k++) sum += rows[k]! * rows[k]! + cols[k]! * cols[k]!;
    return sum;
  };
  const radians = Math.PI / 180;
  let best = -1, coarse = 0;
  for (let a = -45; a < 45; a += 0.5) { const v = sharp(a * radians); if (v > best) { best = v; coarse = a; } }
  const fine = new Map<number, number>();
  let bestK = 0;
  best = -1;
  for (let k = -12; k <= 12; k++) { const v = sharp((coarse + k * 0.05) * radians); fine.set(k, v); if (v > best) { best = v; bestK = k; } }
  const before = fine.get(bestK - 1) ?? best, after = fine.get(bestK + 1) ?? best;
  const bend = before - 2 * best + after;
  let degrees = coarse + (bestK + (bend < 0 ? (0.5 * (before - after)) / bend : 0)) * 0.05;
  degrees -= 90 * Math.round(degrees / 90);
  return Math.abs(degrees) < UPRIGHT ? null : degrees;
}

export interface Upright {
  image: RgbaImage;
  /** Where a picture that fills the copy but for its turn lies in `image`: the frame of a picture turned on paper just large enough to hold it. Null when the sizes do not allow one. */
  frame: { x0: number; y0: number; x1: number; y1: number } | null;
}

/** The copy turned back by `degrees` about its middle, on paper of the colour of its corners, large enough to hold it. */
export function turnedBack(image: RgbaImage, degrees: number): Upright {
  const angle = (degrees * Math.PI) / 180;
  const c = Math.cos(angle), s = Math.sin(angle);
  const { width: w, height: h, data: d } = image;
  const width = Math.ceil(Math.abs(w * c) + Math.abs(h * s)), height = Math.ceil(Math.abs(w * s) + Math.abs(h * c));
  const paper = [0, 0, 0];
  for (const p of [0, w - 1, (h - 1) * w, h * w - 1]) for (let k = 0; k < 3; k++) paper[k]! += d[4 * p + k]! / 4;
  const out = new Uint8ClampedArray(width * height * 4);
  for (let j = 0; j < height; j++) {
    const dy = j - (height - 1) / 2;
    for (let i = 0; i < width; i++) {
      const dx = i - (width - 1) / 2;
      const sx = dx * c - dy * s + (w - 1) / 2, sy = dx * s + dy * c + (h - 1) / 2;
      const x0 = Math.floor(sx), y0 = Math.floor(sy);
      const q = 4 * (j * width + i);
      out[q + 3] = 255;
      if (x0 < 0 || y0 < 0 || x0 >= w - 1 || y0 >= h - 1) { out[q] = paper[0]!; out[q + 1] = paper[1]!; out[q + 2] = paper[2]!; continue; }
      const fx = sx - x0, fy = sy - y0, p = 4 * (y0 * w + x0);
      for (let k = 0; k < 3; k++) {
        const top = d[p + k]! * (1 - fx) + d[p + 4 + k]! * fx, bottom = d[p + 4 * w + k]! * (1 - fx) + d[p + 4 * w + 4 + k]! * fx;
        out[q + k] = top * (1 - fy) + bottom * fy;
      }
    }
  }
  // A picture pw x ph turned by the angle needs paper pw |c| + ph |s| wide and pw |s| + ph |c| high.
  const ac = Math.abs(c), as = Math.abs(s), det = ac * ac - as * as;
  let frame: Upright["frame"] = null;
  if (Math.abs(det) > 0.2) {
    const pw = (w * ac - h * as) / det, ph = (h * ac - w * as) / det;
    if (pw >= 64 && ph >= 64) frame = { x0: (width - pw) / 2, y0: (height - ph) / 2, x1: (width + pw) / 2, y1: (height + ph) / 2 };
  }
  return { image: { data: out, width, height }, frame };
}

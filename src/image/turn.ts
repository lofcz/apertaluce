/**
 * A turned copy, set upright by its own straight lines.
 *
 * The light of a picture is read on its frame, and a frame is looked for along rows and columns.
 * A copy turned by an odd angle has neither. But a picture's long straight edges (its border
 * against the paper, the lines of a page, of text, of a building) lie along two directions a
 * quarter turn apart, and a turn moves both by the same angle: the gradients of the copy say by
 * how much. The copy is turned back by that and read as any other.
 */
import { pixelKernel } from "./kernel.ts";
import type { RgbaImage } from "./mark.ts";

/** Longer side of the reduced picture the angle is measured on. */
const WORK = 640;
/** A gradient weaker than this (grey levels across two pixels) is not an edge. */
const EDGE = 24;
/** Degrees between the angles tried first; the twentieths about the best reach 0.6 either way. */
const COARSE = 1;
/** Under this many degrees the copy is upright. */
const UPRIGHT = 0.15;
/** Past this many pixels the script does the work: the kernel's memory, once grown, stays grown. */
const KERNEL_MOST = 16_000_000;

/**
 * The angle in degrees, within 45 either way, by which the copy's straight edges are turned from
 * the rows and columns. Null when they are not turned, or when the copy has no two such directions.
 */
export function turnOf(image: RgbaImage): number | null {
  const by = Math.max(1, Math.ceil(Math.max(image.width, image.height) / WORK));
  const w = Math.floor(image.width / by), h = Math.floor(image.height / by);
  if (w < 48 || h < 48) return null;
  const reach = Math.ceil(Math.hypot(w, h) / 2) + 3;
  // With the compiled kernel the brightness and the edges are found there too, each of their four
  // numbers in a run of its own, the runs as long as the most edges there can be.
  const kernel = image.width * image.height <= KERNEL_MOST ? pixelKernel() : null;
  if (kernel) {
    kernel.reset();
    const most = (w - 2) * (h - 2) + 1;
    const at = { src: kernel.alloc(4 * image.width * image.height), y: kernel.alloc(4 * w * h), edges: kernel.alloc(32 * most), sums: kernel.alloc(32 * reach) };
    if (at.src && at.y && at.edges && at.sums) {
      new Uint8Array(kernel.memory.buffer, at.src, 4 * image.width * image.height).set(image.data);
      const count = kernel.edges(at.src, image.width, by, w, h, at.y, at.edges, at.edges + 8 * most, at.edges + 16 * most, at.edges + 24 * most);
      if (count < 200) return null;
      // An edge of no climb at the end where their count is odd.
      if (count & 1) for (let part = 0; part < 4; part++) new Float64Array(kernel.memory.buffer, at.edges + 8 * (part * most + count), 1)[0] = 0;
      const even = count + (count & 1);
      return angleOf((angle) => kernel.sharp(at.edges, at.edges + 8 * most, at.edges + 16 * most, at.edges + 24 * most, even, Math.cos(angle), Math.sin(angle), reach, at.sums, 2 * reach));
    }
  }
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
  // Edges: where, and which way the brightness climbs. Four numbers an edge.
  let edges = new Float64Array(4 * 16384), count = 0;
  for (let j = 1; j < h - 1; j++) for (let i = 1; i < w - 1; i++) {
    const gx = y[j * w + i + 1]! - y[j * w + i - 1]!, gy = y[(j + 1) * w + i]! - y[(j - 1) * w + i]!;
    if (gx * gx + gy * gy < EDGE * EDGE) continue;
    if (4 * count === edges.length) { const more = new Float64Array(2 * edges.length); more.set(edges); edges = more; }
    edges[4 * count] = i - w / 2; edges[4 * count + 1] = j - h / 2; edges[4 * count + 2] = gx; edges[4 * count + 3] = gy;
    count++;
  }
  if (count < 200) return null;
  // The edges summed along rows and columns turned by an angle pile up sharpest at the copy's own.
  // Each edge is shared between the two lines it lies between: rounded to one, lines at a slope of
  // small whole numbers (2 in 5, 1 in 3) would pile up by the grid alone.
  const rows = new Float64Array(2 * reach), cols = new Float64Array(2 * reach);
  const sharp = (angle: number): number => {
    const c = Math.cos(angle), s = Math.sin(angle);
    rows.fill(0); cols.fill(0);
    for (let k = 0; k < 4 * count; k += 4) {
      const x = edges[k]!, yy = edges[k + 1]!, gx = edges[k + 2]!, gy = edges[k + 3]!;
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
  return angleOf(sharp);
}

/** The angle at which sharp() of the edges is highest: by halves of a degree, then by twentieths about the best, between them by a parabola. */
function angleOf(sharp: (angle: number) => number): number | null {
  const radians = Math.PI / 180;
  let best = -1, coarse = 0;
  for (let a = -45; a < 45; a += COARSE) { const v = sharp(a * radians); if (v > best) { best = v; coarse = a; } }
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
  // A picture pw x ph turned by the angle needs paper pw |c| + ph |s| wide and pw |s| + ph |c| high.
  const ac = Math.abs(c), as = Math.abs(s), det = ac * ac - as * as;
  let frame: Upright["frame"] = null;
  if (Math.abs(det) > 0.2) {
    const pw = (w * ac - h * as) / det, ph = (h * ac - w * as) / det;
    if (pw >= 64 && ph >= 64) frame = { x0: (width - pw) / 2, y0: (height - ph) / 2, x1: (width + pw) / 2, y1: (height + ph) / 2 };
  }
  // The compiled kernel writes the same bytes, several times faster.
  const kernel = w * h <= KERNEL_MOST && width * height <= KERNEL_MOST ? pixelKernel() : null;
  if (kernel) {
    kernel.reset();
    const pSrc = kernel.alloc(4 * w * h + 16), pOut = kernel.alloc(4 * width * height);
    if (pSrc && pOut) {
      new Uint8Array(kernel.memory.buffer, pSrc, 4 * w * h).set(d);
      const sheet = Uint8ClampedArray.of(paper[0]!, paper[1]!, paper[2]!, 255);
      kernel.upright(pSrc, w, h, pOut, width, height, c, s, new Uint32Array(sheet.buffer)[0]!);
      out.set(new Uint8Array(kernel.memory.buffer, pOut, out.length));
      return { image: { data: out, width, height }, frame };
    }
  }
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
  return { image: { data: out, width, height }, frame };
}

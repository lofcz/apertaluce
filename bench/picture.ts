/**
 * Robustness of the picture mark on real pictures: marks every picture of a folder, puts the
 * marked copy through what a copy of a picture meets (recompression, reduction, cuts, a page
 * around it, turning, mirroring, pen strokes) and reports how often the detector finds the mark
 * and how often the found mark is bound to the picture's record. Then two things a found mark
 * must not do: bind on a picture that has no record (the key's own tile written onto it, which
 * no copy of the tile can better), and show up in the same pictures unmarked.
 *
 * The pages are drawn here (a header, a side column, lines standing in for text), the geometry
 * is done here, the codecs are ImageMagick's.
 *
 *   node bench/picture.ts [--dir demo/pictures] [--short 1024] [--scheme 4] [--only "jpeg 50,turned"]
 *   node bench/picture.ts --stack            # the picture mark (light, cuts and tile, read together) instead of the tile and the host's records
 *   node bench/picture.ts --stack --tune cutsStep=2,cuts=0   # the picture mark with its light layer varied: step, cuts (cell in pixels, 0 for none), cutsStep, spare, scales (0.5/1/2)
 *   node bench/picture.ts --unmarked 40      # unmarked pictures alone, with that many keys
 *   node bench/picture.ts --dir <many> --shard 3/16 --json out/3.json   # one of sixteen processes, counts and scores to a file
 */
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { derivePictureKey, derivePixelKey, detectPictureMark, detectPixelMark, embedPictureMark, embedPixelMark, PIXEL_MARK_SCHEME, pixelMarkRecord, verifyPixelMark, type PixelMarkRecord, type PixelMarkScheme, type RgbaImage } from "../src/index.ts";
import { ffmpeg, median, options, probe, walk } from "./media.ts";

const args = options({ dir: "demo/pictures" });
const only = args.only?.split(",");
const scheme = Number(args.scheme ?? PIXEL_MARK_SCHEME) as PixelMarkScheme;
const key = await derivePixelKey("bench-key-0123456789abcdef0123456789abcdef", "k1", scheme);
/** --tune step=2,cuts=32,cutsStep=2,spare=1,scales=1: the picture mark's light layer, varied. */
const tune: Record<string, number | boolean | number[]> = {};
for (const part of (args.tune ?? "").split(",").filter(Boolean)) {
  const [name, value] = part.split("=") as [string, string];
  tune[name] = name === "spare" ? value !== "0" : name === "scales" || name === "edge" ? value.split("/").map(Number) : Number(value);
}

/** What is under test, for one secret: the tile alone, or (--stack) the picture mark. */
interface Marker {
  /** Marks in place; the PSNR. */
  embed(image: RgbaImage): number;
  detect(image: RgbaImage): { detected: boolean; bound: boolean; score: number; by: string[]; layers?: number[] };
}
async function marker(secret: string): Promise<Marker> {
  if (args.stack) {
    const k = await derivePictureKey(secret, "k1", tune);
    return {
      embed: (image) => embedPictureMark(image, k).psnr,
      detect: (image) => {
        const r = detectPictureMark(image, k);
        return { detected: r.detected, bound: r.detected && r.bound, score: r.score, by: r.together ? ["together"] : [r.layers.light.detected ? "light" : "", r.layers.tile.detected ? "tile" : "", r.layers.cuts?.detected ? "cuts" : ""].filter(Boolean), layers: [r.layers.light.score, r.layers.tile.score, r.layers.cuts?.score ?? 0] };
      },
    };
  }
  const k = await derivePixelKey(secret, "k1", scheme);
  return { embed: (image) => embedPixelMark(image, k).psnr, detect: (image) => ({ ...detectPixelMark(image, k), bound: false, by: [] }) };
}
const main = await marker("bench-key-0123456789abcdef0123456789abcdef");
const other = await marker("another-key-0123456789abcdef0123456789abcdef");

function load(file: string): RgbaImage {
  const { width, height } = probe(file);
  const raw = ffmpeg(["-i", file, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "-"]);
  return { data: new Uint8ClampedArray(raw.buffer.slice(raw.byteOffset, raw.byteOffset + width * height * 4)), width, height };
}

function magick(args: string[], input: Uint8Array | Uint8ClampedArray): Buffer {
  const run = spawnSync("magick", args, { input, maxBuffer: 1 << 30 });
  if (run.status !== 0) throw new Error("magick " + args.join(" ") + "\n" + run.stderr.toString().slice(-600));
  return run.stdout;
}

/** The picture saved in a lossy format at a quality and read back. */
function saved(image: RgbaImage, format: "jpg" | "webp", quality: number): RgbaImage {
  const file = magick(["-size", image.width + "x" + image.height, "-depth", "8", "rgba:-", "-quality", String(quality), format + ":-"], image.data);
  const raw = magick([format + ":-", "-depth", "8", "rgba:-"], file);
  return { data: new Uint8ClampedArray(raw.buffer.slice(raw.byteOffset, raw.byteOffset + image.width * image.height * 4)), width: image.width, height: image.height };
}

/**
 * What an eye finds first of a mark: a slow change of brightness where the picture is flat. The
 * change of luma averaged over 12 x 12 pixels, at every third pixel around which the picture steps
 * by under half a grey level a pixel (over 24 x 24) and is not paper white (which the mark lowers
 * by one level all over, and no eye finds that).
 */
function slowChange(plain: RgbaImage, copy: RgbaImage): { share: number; rms: number; p99: number; max: number } {
  const W = plain.width, H = plain.height;
  const lumaOf = (i: RgbaImage): Float32Array => { const o = new Float32Array(W * H); for (let k = 0, p = 0; k < o.length; k++, p += 4) o[k] = 0.299 * i.data[p]! + 0.587 * i.data[p + 1]! + 0.114 * i.data[p + 2]!; return o; };
  const table = (v: Float32Array): Float64Array => { const s = new Float64Array((W + 1) * (H + 1)); for (let j = 0; j < H; j++) { let row = 0; for (let i = 0; i < W; i++) { row += v[j * W + i]!; s[(j + 1) * (W + 1) + i + 1] = s[j * (W + 1) + i + 1]! + row; } } return s; };
  const box = (s: Float64Array, x: number, y: number, r: number): number => { const x0 = Math.max(0, x - r), x1 = Math.min(W, x + r), y0 = Math.max(0, y - r), y1 = Math.min(H, y + r); return (s[y1 * (W + 1) + x1]! - s[y1 * (W + 1) + x0]! - s[y0 * (W + 1) + x1]! + s[y0 * (W + 1) + x0]!) / ((x1 - x0) * (y1 - y0)); };
  const before = lumaOf(plain), after = lumaOf(copy);
  const steps = new Float32Array(W * H), change = new Float32Array(W * H);
  for (let j = 1; j < H - 1; j++) for (let i = 1; i < W - 1; i++) { const p = j * W + i; steps[p] = Math.min(8, (Math.abs(before[p + 1]! - before[p - 1]!) + Math.abs(before[p + W]! - before[p - W]!)) / 2); }
  for (let p = 0; p < W * H; p++) change[p] = after[p]! - before[p]!;
  const ss = table(steps), cs = table(change), os = table(before);
  const slow: number[] = [];
  for (let j = 6; j < H - 6; j += 3) for (let i = 6; i < W - 6; i += 3) if (box(ss, i, j, 12) < 0.5 && box(os, i, j, 6) < 253.5) slow.push(Math.abs(box(cs, i, j, 6)));
  if (!slow.length) return { share: 0, rms: 0, p99: 0, max: 0 };
  slow.sort((a, b) => a - b);
  return { share: (9 * slow.length) / (W * H), rms: Math.sqrt(slow.reduce((p, q) => p + q * q, 0) / slow.length), p99: slow[Math.floor(slow.length * 0.99)]!, max: slow.at(-1)! };
}

const blank = (width: number, height: number, grey = 255): RgbaImage => ({ data: new Uint8ClampedArray(width * height * 4).fill(grey), width, height });
const clone = (image: RgbaImage): RgbaImage => ({ data: image.data.slice(), width: image.width, height: image.height });

/** For each of to positions along one axis: the first source position and the weights of the ones from it on. */
function taps(from: number, to: number, averaged: boolean): Array<{ start: number; weights: number[] }> {
  const scale = from / to;
  // A reduction averages over what each new pixel covers; a canvas takes the two nearest whatever the scale.
  const reach = averaged ? Math.max(1, scale) : 1;
  const out: Array<{ start: number; weights: number[] }> = [];
  for (let i = 0; i < to; i++) {
    const centre = (i + 0.5) * scale - 0.5;
    const start = Math.ceil(centre - reach);
    const weights: number[] = [];
    let sum = 0;
    for (let j = start; j <= Math.floor(centre + reach); j++) {
      const weight = Math.max(0, 1 - Math.abs(j - centre) / reach);
      weights.push(weight);
      sum += weight;
    }
    out.push({ start, weights: weights.map((weight) => weight / sum) });
  }
  return out;
}

/** The picture at another size. averaged: as an image tool reduces; not: as a browser canvas draws (the four nearest pixels). */
function resized(image: RgbaImage, width: number, height: number, averaged = true): RgbaImage {
  const across = taps(image.width, width, averaged);
  const rows = new Float32Array(width * image.height * 4);
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < width; x++) {
      const { start, weights } = across[x]!;
      for (let k = 0; k < weights.length; k++) {
        const from = 4 * (y * image.width + Math.min(image.width - 1, Math.max(0, start + k)));
        for (let c = 0; c < 4; c++) rows[4 * (y * width + x) + c]! += weights[k]! * image.data[from + c]!;
      }
    }
  }
  const down = taps(image.height, height, averaged);
  const out = blank(width, height, 0);
  const sums = new Float32Array(4);
  for (let y = 0; y < height; y++) {
    const { start, weights } = down[y]!;
    for (let x = 0; x < width; x++) {
      sums.fill(0);
      for (let k = 0; k < weights.length; k++) {
        const from = 4 * (Math.min(image.height - 1, Math.max(0, start + k)) * width + x);
        for (let c = 0; c < 4; c++) sums[c]! += weights[k]! * rows[from + c]!;
      }
      for (let c = 0; c < 4; c++) out.data[4 * (y * width + x) + c] = Math.round(sums[c]!);
    }
  }
  return out;
}

const scaled = (image: RgbaImage, by: number, averaged = true) => resized(image, Math.round(image.width * by), Math.round(image.height * by), averaged);

function cut(image: RgbaImage, left: number, top: number, width: number, height: number): RgbaImage {
  const out = blank(width, height);
  for (let y = 0; y < height; y++) out.data.set(image.data.subarray(4 * ((y + top) * image.width + left), 4 * ((y + top) * image.width + left + width)), 4 * y * width);
  return out;
}

/** A piece holding share of the area, off the corner and off the tile grid. */
function piece(image: RgbaImage, share: number): RgbaImage {
  const side = Math.sqrt(share);
  const width = Math.round(image.width * side);
  const height = Math.round(image.height * side);
  return cut(image, Math.round((image.width - width) * 0.37), Math.round((image.height - height) * 0.61), width, height);
}

function mirrored(image: RgbaImage): RgbaImage {
  const out = blank(image.width, image.height);
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const from = 4 * (y * image.width + x);
      out.data.set(image.data.subarray(from, from + 4), 4 * (y * image.width + image.width - 1 - x));
    }
  }
  return out;
}

function quarterTurned(image: RgbaImage): RgbaImage {
  const out = blank(image.height, image.width);
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const from = 4 * (y * image.width + x);
      out.data.set(image.data.subarray(from, from + 4), 4 * (x * out.width + image.height - 1 - y));
    }
  }
  return out;
}

/** The picture turned about its middle on white paper large enough to hold it. */
function turned(image: RgbaImage, degrees: number): RgbaImage {
  const angle = (degrees * Math.PI) / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const width = Math.ceil(Math.abs(image.width * cos) + Math.abs(image.height * sin));
  const height = Math.ceil(Math.abs(image.width * sin) + Math.abs(image.height * cos));
  const out = blank(width, height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = x - (width - 1) / 2;
      const dy = y - (height - 1) / 2;
      const sx = dx * cos + dy * sin + (image.width - 1) / 2;
      const sy = -dx * sin + dy * cos + (image.height - 1) / 2;
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      if (x0 < 0 || y0 < 0 || x0 >= image.width - 1 || y0 >= image.height - 1) continue;
      const fx = sx - x0;
      const fy = sy - y0;
      const at = 4 * (y0 * image.width + x0);
      for (let c = 0; c < 3; c++) {
        const top = image.data[at + c]! * (1 - fx) + image.data[at + 4 + c]! * fx;
        const bottom = image.data[at + 4 * image.width + c]! * (1 - fx) + image.data[at + 4 * image.width + 4 + c]! * fx;
        out.data[4 * (y * width + x) + c] = Math.round(top * (1 - fy) + bottom * fy);
      }
    }
  }
  return out;
}

/** The same draws for every run. */
function dice(seed: number): () => number {
  return () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
}

function fill(image: RgbaImage, left: number, top: number, width: number, height: number, [r, g, b]: [number, number, number]): void {
  for (let y = Math.max(0, top); y < Math.min(image.height, top + height); y++) {
    for (let x = Math.max(0, left); x < Math.min(image.width, left + width); x++) {
      const p = 4 * (y * image.width + x);
      image.data[p] = r;
      image.data[p + 1] = g;
      image.data[p + 2] = b;
    }
  }
}

/** A line of text, as far as a detector cares: dark words with gaps. */
function words(image: RgbaImage, left: number, top: number, width: number, size: number, random: () => number, colour: [number, number, number]): void {
  for (let x = left; x < left + width * (0.6 + 0.4 * random()); ) {
    const word = Math.round(size * (1.5 + 5 * random()));
    fill(image, x, top, word, size, colour);
    x += word + Math.round(size * 0.7);
  }
}

/**
 * The picture set into a 1440 px page with a header, a side column and lines of text, as a
 * screen capture holds it. off: the share of the picture's width that lies beyond the page's edge.
 */
function inPage(picture: RgbaImage, off = 0): RgbaImage {
  const random = dice(7);
  const left = off ? Math.round(1440 - picture.width * (1 - off)) : 348;
  const page = blank(1440, Math.max(900, picture.height + 330));
  fill(page, 0, 0, 1440, 64, [31, 41, 55]);
  words(page, 24, 24, 400, 16, random, [229, 231, 235]);
  fill(page, 0, 64, 300, page.height, [243, 244, 246]);
  for (let y = 96; y < page.height - 24; y += 30) words(page, 24, y, 240, 11, random, [107, 114, 128]);
  words(page, 348, 92, 700, 22, random, [17, 24, 39]);
  for (let y = 0; y < picture.height; y++) {
    const row = picture.data.subarray(4 * y * picture.width, 4 * (y * picture.width + Math.min(picture.width, 1440 - left)));
    page.data.set(row, 4 * ((y + 140) * 1440 + left));
  }
  for (let y = picture.height + 172; y < page.height - 20; y += 26) words(page, 348, y, 1040, 12, random, [55, 65, 81]);
  return page;
}

/** Ten strokes of a pen, six pixels wide, from edge to edge of the picture. */
function penned(image: RgbaImage): RgbaImage {
  const out = clone(image);
  const random = dice(11);
  for (let stroke = 0; stroke < 10; stroke++) {
    const colour: [number, number, number] = stroke % 2 ? [220, 38, 38] : [37, 99, 235];
    let x = random() * image.width;
    let y = random() * image.height;
    for (let leg = 0; leg < 3; leg++) {
      const tx = random() * image.width;
      const ty = random() * image.height;
      const steps = Math.ceil(Math.hypot(tx - x, ty - y));
      for (let s = 0; s <= steps; s++) fill(out, Math.round(x + ((tx - x) * s) / steps) - 3, Math.round(y + ((ty - y) * s) / steps) - 3, 6, 6, colour);
      x = tx;
      y = ty;
    }
  }
  return out;
}

const thumbnail = (image: RgbaImage, longer: number) => scaled(image, longer / Math.max(image.width, image.height));

const changes: Record<string, (marked: RgbaImage) => RgbaImage> = {
  "unchanged": (m) => m,
  "jpeg 75": (m) => saved(m, "jpg", 75),
  "jpeg 50": (m) => saved(m, "jpg", 50),
  "webp 60": (m) => saved(m, "webp", 60),
  "half size, jpeg 80": (m) => saved(scaled(m, 0.5), "jpg", 80),
  "mirrored": (m) => mirrored(m),
  "turned a quarter, jpeg 80": (m) => saved(quarterTurned(m), "jpg", 80),
  "quarter cut out": (m) => piece(m, 0.25),
  "thumbnail 512 jpeg 80": (m) => saved(thumbnail(m, 512), "jpg", 80),
  "thumbnail 256 jpeg 80": (m) => saved(thumbnail(m, 256), "jpg", 80),
  "square cut from the middle, 400 px, jpeg 80": (m) => saved(cut(m, (m.width - 400) >> 1, (m.height - 400) >> 1, 400, 400), "jpg", 80),
  "stretched 1.3 wide, jpeg 85": (m) => saved(resized(m, Math.round(m.width * 1.3), m.height), "jpg", 85),
  "stretched to 0.75 wide, half size, jpeg 80": (m) => saved(resized(m, Math.round(m.width * 0.375), Math.round(m.height * 0.5)), "jpg", 80),
  "half cut out, then half size, jpeg 80": (m) => saved(scaled(piece(m, 0.5), 0.5), "jpg", 80),
  "in a page 0.83, png": (m) => inPage(scaled(m, 0.83)),
  "in a page 0.66, png": (m) => inPage(scaled(m, 0.66)),
  "in a page 0.66, jpeg 80": (m) => saved(inPage(scaled(m, 0.66)), "jpg", 80),
  "in a page 0.66, webp 82": (m) => saved(inPage(scaled(m, 0.66)), "webp", 82),
  "in a page 0.66 as a canvas draws it, png": (m) => inPage(scaled(m, 0.66, false)),
  "in a page 0.8 as a canvas draws it, jpeg 85": (m) => saved(inPage(scaled(m, 0.8, false)), "jpg", 85),
  "in a page 0.5, png": (m) => inPage(scaled(m, 0.5)),
  "in a page 0.41, jpeg 85": (m) => saved(inPage(scaled(m, 0.41)), "jpg", 85),
  "in a page 0.83, partly off screen": (m) => inPage(scaled(m, 0.83), 0.3),
  "in a page 1.25 (zoomed), png": (m) => inPage(scaled(m, 1.25)),
  "turned 7°, 0.7, jpeg 75": (m) => saved(turned(scaled(m, 0.7), 7), "jpg", 75),
  "mirrored, turned 33°": (m) => turned(mirrored(m), 33),
  "ten pen strokes, 70 % crop, mirrored": (m) => mirrored(piece(penned(m), 0.7)),
};

const [shard, shards] = (args.shard ?? "0/1").split("/").map(Number) as [number, number];
const files = walk(args.dir!, /\.(png|jpe?g|webp)$/i).filter((file) => !/\.thumb\./.test(file)).filter((_, index) => index % shards === shard);
/** What --json writes: counts per change and every unmarked score, for adding up over shards. */
const report = { scheme: args.stack ? "stack" : scheme, pictures: files.length, psnr: [] as number[], flat: [] as Array<{ share: number; rms: number; p99: number; max: number }>, changes: {} as Record<string, { found: number; bound: number; tried: number; scores: number[]; by: Record<string, number>; layers?: number[][] }>, misbound: 0, unrecorded: { found: 0, bound: 0, tried: 0 }, transplant: { found: 0, bound: 0, tried: 0 }, unmarked: { found: 0, scores: [] as number[] } as { found: number; scores: number[]; layers?: number[][] }, turned: {} as Record<string, { found: number; tried: number }> };
if (!files.length) throw new Error("no pictures under " + args.dir);
const pictures = files.map((file) => {
  const picture = load(file);
  const short = Number(args.short ?? 0);
  return { name: path.basename(file).replace(/\.\w+$/, ""), plain: short ? scaled(picture, short / Math.min(picture.width, picture.height)) : picture };
});
console.log("pictures: " + pictures.length + " under " + args.dir + (args.short ? ", " + args.short + " px on the short side" : "") + (args.stack ? "; the picture mark (light, cuts and tile)" : "; scheme " + scheme));

const marked = (args.unmarked ? [] : pictures).map(({ name, plain }) => {
  const copy = clone(plain);
  const psnr = main.embed(copy);
  // The host's record: what the tile alone is bound by. The picture mark needs none.
  const record = args.stack ? null : pixelMarkRecord(copy, key);
  if (!args.stack && !record) throw new Error(name + " has no fingerprint");
  report.psnr.push(psnr);
  report.flat.push(slowChange(plain, copy));
  return { name, plain, copy, psnr, record: record && { ...record, name } };
});
if (marked.length) {
  const flat = report.flat.filter((f) => f.share > 0.02);
  if (flat.length) console.log("Slow change on flat parts, grey levels (" + flat.length + " pictures with any): median rms " + median(flat.map((f) => f.rms)).toFixed(2) + ", median 99th percentile " + median(flat.map((f) => f.p99)).toFixed(2) + ", worst " + Math.max(...flat.map((f) => f.max)).toFixed(2));
}
if (marked.length && marked.length <= 12) console.log("PSNR of the mark, dB: " + marked.map((m) => m.name + " " + m.psnr.toFixed(1)).join(", "));
else if (marked.length) console.log("PSNR of the mark, dB: median " + median(report.psnr).toFixed(1) + ", lowest " + Math.min(...report.psnr).toFixed(1));
const records = marked.flatMap((m) => (m.record ? [m.record] : [])) as Array<PixelMarkRecord & { name: string }>;

/** One copy read: by the picture mark, or by the tile and then the records. */
function read(copy: RgbaImage, own: (typeof marked)[number]): { detected: boolean; bound: boolean; misbound: boolean; score: number; by: string[] } {
  if (args.stack) return { ...main.detect(copy), misbound: false };
  const result = verifyPixelMark(copy, key, records);
  return { detected: result.detected, bound: result.bound && result.record === own.record, misbound: result.bound && result.record !== own.record, score: result.score, by: [] };
}

if (!args.unmarked) console.log(args.stack ? "\n| change to the copy | found | bound | median score | found by |\n| --- | --- | --- | --- | --- |" : "\n| change to the copy | found | bound to its record | median score |\n| --- | --- | --- | --- |");
let allFound = 0;
let allBound = 0;
let all = 0;
let misbound = 0;
const allBy: Record<string, number> = {};
const shown = (by: Record<string, number>) => Object.entries(by).map(([name, count]) => name + " " + count).join(", ");
for (const [name, change] of Object.entries(changes)) {
  if (args.unmarked || (only && !only.some((part) => name.includes(part)))) continue;
  let found = 0;
  let bound = 0;
  const scores: number[] = [];
  const layers: number[][] = [];
  const by: Record<string, number> = {};
  for (const m of marked) {
    const result = read(change(m.copy), m);
    const read3 = (result as { layers?: number[] }).layers;
    if (read3) layers.push(read3);
    if (result.detected) found++;
    if (result.bound) bound++;
    if (result.misbound) misbound++;
    for (const layer of result.by) {
      by[layer] = (by[layer] ?? 0) + 1;
      allBy[layer] = (allBy[layer] ?? 0) + 1;
    }
    scores.push(result.score);
  }
  allFound += found;
  allBound += bound;
  all += marked.length;
  report.changes[name] = { found, bound, tried: marked.length, scores, by, ...(layers.length ? { layers } : {}) };
  console.log("| " + name + " | " + found + "/" + marked.length + " | " + bound + "/" + marked.length + " | " + median(scores).toFixed(1) + " |" + (args.stack ? " " + shown(by) + " |" : ""));
}
if (!args.unmarked) {
  console.log("| all | " + allFound + "/" + all + " | " + allBound + "/" + all + " | |" + (args.stack ? " " + shown(allBy) + " |" : ""));
  if (!args.stack) console.log("bound to the record of another picture: " + misbound);
  report.misbound = misbound;
}

if (!only && !args.unmarked && !args.stack) {
  // The key's own tile on a picture nobody recorded: every picture, held against the records of the others.
  let found = 0;
  let bound = 0;
  const nearest: number[] = [];
  for (const m of marked) {
    const result = verifyPixelMark(m.copy, key, records.filter((record) => record !== m.record));
    if (result.detected) found++;
    if (result.bound) bound++;
    if (result.distance !== undefined) nearest.push(result.distance);
  }
  report.unrecorded = { found, bound, tried: marked.length };
  console.log("\nthe key's tile on a picture without a record: found " + found + "/" + marked.length + ", bound " + bound + "/" + marked.length + (nearest.length ? ", nearest record " + Math.min(...nearest) + " bits away" : ""));
}

if (!only && !args.unmarked && args.stack) {
  // Transplant: the change made to one picture, added to another of the same size (each onto the next two).
  let found = 0;
  let bound = 0;
  let tried = 0;
  for (const [index, from] of marked.entries()) {
    for (const step of [1, 2]) {
      const onto = marked[(index + step) % marked.length]!;
      if (onto === from || onto.plain.width !== from.plain.width || onto.plain.height !== from.plain.height) continue;
      const copy = clone(onto.plain);
      for (let p = 0; p < copy.data.length; p += 4) for (let c = 0; c < 3; c++) copy.data[p + c] = onto.plain.data[p + c]! + from.copy.data[p + c]! - from.plain.data[p + c]!;
      const result = main.detect(copy);
      tried++;
      if (result.detected) found++;
      if (result.bound) bound++;
    }
  }
  report.transplant = { found, bound, tried };
  console.log("\nthe change made to one picture, added to another: found " + found + "/" + tried + ", bound " + bound + "/" + tried);
}

if (!only) {
  // Unmarked: as they are, inside a page and at half size; two keys, or as many as asked for.
  const keys = [main, other];
  for (let i = 2; i < Number(args.unmarked ?? 2); i++) keys.push(await marker("unmarked-key-0123456789abcdef0123456789abcdef-" + i));
  const scores: number[] = [];
  const layerScores: number[][] = [];
  let hits = 0;
  for (const { plain } of pictures) {
    for (const copy of [plain, inPage(scaled(plain, 0.66)), scaled(plain, 0.5)]) {
      for (const k of keys) {
        const result = k.detect(copy);
        if (result.detected) hits++;
        scores.push(result.score);
        if (result.layers) layerScores.push(result.layers);
      }
    }
  }
  scores.sort((p, q) => p - q);
  report.unmarked = { found: hits, scores, ...(layerScores.length ? { layers: layerScores } : {}) };
  console.log("unmarked, as they are, in a page and at half size, " + keys.length + " keys: found " + hits + "/" + scores.length + ", highest score " + scores[scores.length - 1]!.toFixed(2) + (scores.length >= 100 ? ", 99 % under " + scores[Math.floor(scores.length * 0.99)]!.toFixed(2) : "") + ", median " + median(scores).toFixed(2));
}

if (!only && !args.unmarked && !args.brief) {
  // Turned copies are found by the synchronisation peaks or not at all: five turns, three keys.
  const turns: Record<string, (marked: RgbaImage) => RgbaImage> = {
    "7°": (m) => turned(m, 7),
    "61°": (m) => turned(m, 61),
    "15° at 0.8": (m) => turned(scaled(m, 0.8), 15),
    "mirrored, 33°": (m) => turned(mirrored(m), 33),
    "mirrored, 118° at 0.9": (m) => turned(mirrored(scaled(m, 0.9)), 118),
  };
  const tally = new Map(Object.keys(turns).map((name) => [name, 0]));
  const keys = [main, other, await marker("third-key-0123456789abcdef0123456789abcdef")];
  for (const k of keys) {
    for (const { plain } of pictures) {
      const copy = clone(plain);
      k.embed(copy);
      for (const [name, turn] of Object.entries(turns)) if (k.detect(turn(copy)).detected) tally.set(name, tally.get(name)! + 1);
    }
  }
  const tried = keys.length * pictures.length;
  for (const [name, found] of tally) report.turned[name] = { found, tried };
  console.log("turned, three keys: " + [...tally].map(([name, found]) => name + " " + found + "/" + tried).join(", ") + "; all " + [...tally.values()].reduce((a, b) => a + b, 0) + "/" + tried * tally.size);
}

if (args.json) writeFileSync(args.json, JSON.stringify(report));

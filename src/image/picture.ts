/**
 * The picture mark: three layers of different kinds in one picture, read together.
 *
 *   light  The mean brightness of each of 16 × 16 cells of the picture's frame, moved onto a
 *          keyed lattice by a smooth change of the light, a grey level and a half at most
 *          (./light.ts). A copy keeps those means to a fraction of a level through any codec and
 *          any reduction, so this is what a thumbnail, a WebP and a reduced screen capture are
 *          read by. It needs the whole picture: a piece cut out has other cells.
 *   cuts   A second lattice of the same kind on square cells of 32 pixels, its offsets repeating
 *          every sixteen cells. No frame is needed to find them again, only where they begin and
 *          at what size: this is what a piece is read by once a codec or a reduction has taken
 *          the grain.
 *   tile   The keyed grain tile (./mark.ts): found in a piece, in a page, in a copy turned by any
 *          angle, under pen strokes, and lost where a codec smooths flat colour.
 *
 * Each is weak where another is strong, and their readings are judged together (./layers.ts): a
 * copy is found when one passes alone or all together do. What one layer learns is used by
 * the others: a copy no layer binds is set upright by its own straight lines (./turn.ts) and the
 * light read again, and a change of contrast is looked for as the one scale of brightness that
 * puts the cells back on their lattice.
 *
 * Paper white is left to the grain: the light changes no cell that is white all over.
 *
 * Light and tile are bound to their picture without anything kept by the host. The light
 * lattice's offsets are a keyed function (./sip.ts) of this picture's own coarse light; the
 * tile's grid starts at an offset that is a keyed function of the picture's coarse layout
 * (./content.ts), and the detector, working the same bits out of the copy, looks for it there. A
 * change lifted from one picture and laid on another lies where the first picture's content put
 * it: it may be found, it is not `bound`. The lattice for cuts is the same in every picture of a
 * key and binds nothing. How strong the tile's binding is: about 11 bits (measured,
 * docs/MEASURED.md). For proof, the record of ./record.ts stays.
 */
import { directions, oriented, project, reduce, sfc32, type Directions } from "./content.ts";
import { exponentialSurprise, looksSurprise, readTogether, type LayerReading, type Verdict } from "./layers.ts";
import { CUT_SCALES, detectCuts, detectLight, embedLight, embedLightAt, LIGHT_KERNEL_MAX_PIXELS, lightKey, seenOf, type LightKey } from "./light.ts";
import { pixelKernel } from "./kernel.ts";
import { blockOf, markLarge } from "./large.ts";
import { sip } from "./sip.ts";
import { turnedBack, turnOf } from "./turn.ts";
import { derivePixelKey, detectPlacedPixelMark, embedInKernelAt, embedPixelMark, TILE_CELLS, type PixelKey, type RgbaImage } from "./mark.ts";

/** Coefficients a side of the coarse layout the content bits are taken from (the lowest, without the mean). */
const LOW = 6;
/** The power of its frequency each coefficient is weighted by. */
const TILT = 1;
/** Signs that decide the tile's offset. */
const BITS = 16;
/** A projection nearer zero than this (against about unit normal) is too close to call: the detector tries both signs. */
const UNSURE_UNDER = 0.05;
/** Of at most this many (the nearest to zero). */
const UNSURE_MOST = 3;

/** Cells a side of the frame whose mean brightness the light layer sets. */
const LIGHT_CELLS = 16;
/** Grey levels between the lattice points a cell's mean may sit on. */
const LIGHT_STEP = 3;
/** Side in pixels of the square cells of the lattice for cuts, and the grey levels between its points. */
const CUTS_CELL = 32;
const CUTS_STEP = 3;
/** Grey levels by which the light of a flat pixel is moved at most (./light.ts, hidden). */
const LIGHT_QUIET = 0.75;
/**
 * The light layer's cut, and the readings a copy's score is the highest of. One reading of a
 * frame is the length of a sum of 256 unit vectors of keyed directions, so on a picture that is
 * not the key's it passes z with chance exp(-z² / 2). A copy is read on at most 417 frames, in 8
 * orientations and up to 32 readings of the signature, then at 113 scales of brightness, and all
 * of that once more when it is set upright: under 300,000 readings, so at most 2 in ten million
 * copies pass 7.5 (derived). (Since the frames of a page are read 250 at most, not 400, there are
 * fewer: the cut errs the safe way.) Measured on 159 unmarked screenshots, as they are, in a page and at
 * half size, two keys, 954 readings: median 4.63, 99 % under 5.74, highest 6.23.
 */
export const LIGHT_CUT = 7.5;
const LIGHT_LOOKS = 3e5;
/** How far the median of the tile's unmarked scores lies under its cut (measured; see ./layers.ts). */
const TILE_BELOW = 2.5;
/**
 * The cut of the lattice for cuts. Its score is the highest over 6 sizes, up to 1,024 starts (256
 * at a quarter of the size), 256 shifts and 8 orientations, and once more at one size when the copy
 * is set upright: 13 million readings (it was 34 million, for which the cut was set), each passing z
 * with chance exp(-z² / 2), so at most 1 in a million copies pass 7.8 (derived). The
 * same 954 readings: median 5.72, 99 % under 6.40, highest 6.67, which is what 9 million
 * independent readings would give.
 */
export const CUTS_CUT = 7.8;
const CUTS_LOOKS = 3.4e7;

export interface PictureKeyOptions {
  /**
   * false leaves out the lattice for cuts. The change to the picture is then about 2.5 dB smaller
   * (measured on 54 screenshots: medians of 44.8 to 45.1 dB against 42.3 to 42.8), and a piece
   * that was reduced or compressed is read only where the grain is left (docs/MEASURED.md). A key
   * made without it does not look for it.
   */
  cuts?: boolean;
}

/** @internal What the bench varies; the defaults are what the library writes. */
export interface PictureTune {
  /** Grey levels between lattice points of the frame's cells. */
  step?: number;
  /** Side in pixels of the cells of the lattice for cuts; 0 or false writes none. */
  cuts?: number | boolean;
  cutsStep?: number;
  /** Leave paper white as it is. */
  spare?: boolean;
  /** The share of the way to its lattice point a frame cell and a small cell are moved. */
  ease?: number;
  cutsEase?: number;
  /** Sizes a cut is tried at. */
  scales?: number[];
  /** Grey levels a flat part of the picture may gain or lose; 0 moves every part as far as its lattice asks. */
  quiet?: number;
  /** A small cell that could be moved by less than this many grey levels is left out. */
  cutsLeast?: number;
  /** The share of a step of brightness a pixel beside it may be moved by, and the most of it. */
  edge?: number[];
}

export interface PictureKey {
  id: string;
  tile: PixelKey;
  light: LightKey;
  /** Keyed directions of the content bits. */
  directions: Directions;
  /** Keys the map from content bits to the tile's offset. */
  seed: Uint32Array;
  /** Sizes a cut is tried at. */
  scales: readonly number[];
}

async function digest(label: string, secret: Uint8Array): Promise<Uint32Array> {
  const head = new TextEncoder().encode(label);
  const input = new Uint8Array(head.length + secret.length);
  input.set(head);
  input.set(secret, head.length);
  return new Uint32Array(await crypto.subtle.digest("SHA-256", input));
}

/** Derives the key of both layers. `secret` is any byte string with at least 128 bits of entropy. */
export async function derivePictureKey(secret: Uint8Array | string, id = "k1", options: PictureKeyOptions = {}): Promise<PictureKey> {
  const tune: PictureTune = options;
  const cell = tune.cuts === false || tune.cuts === 0 ? 0 : tune.cuts === true || tune.cuts === undefined ? CUTS_CELL : tune.cuts;
  const bytes = typeof secret === "string" ? new TextEncoder().encode(secret) : secret;
  const binding = await digest("picture-mark/1/binding/", bytes);
  const lattice = await digest("picture-mark/1/light/", bytes);
  const random = sfc32(lattice[0]!, lattice[1]!, lattice[2]!, lattice[3]!);
  for (let i = 0; i < 16; i++) random();
  return {
    id,
    tile: await derivePixelKey(bytes, id, 3),
    light: { ...lightKey(random, LIGHT_CELLS, tune.step ?? LIGHT_STEP, cell ? { cell, P: 16, step: tune.cutsStep ?? CUTS_STEP } : undefined, true), bound: lattice.slice(4, 8), ...((tune.spare ?? true) ? { spare: true } : {}), ...(tune.ease === undefined ? {} : { ease: tune.ease }), ...(tune.cutsEase === undefined ? {} : { cutsEase: tune.cutsEase }), ...(tune.quiet === 0 ? {} : { quiet: tune.quiet ?? LIGHT_QUIET, ...(tune.cutsLeast === undefined ? {} : { cutsLeast: tune.cutsLeast }), ...(tune.edge === undefined ? {} : { edge: [tune.edge[0]!, tune.edge[1]!] as const }) }) },
    directions: directions(binding.subarray(0, 4), LOW, BITS, TILT),
    seed: binding.slice(4, 8),
    scales: tune.scales ?? CUT_SCALES,
  };
}

/** The offset (tile cells along x and y) of a picture with these content bits: a keyed function of the bits (./sip.ts), not to be worked out for other bits without the key. */
function offsetOf(key: PictureKey, bits: number): [number, number] {
  const [low, high] = sip(key.seed, Uint8Array.of(bits & 255, (bits >>> 8) & 255, (bits >>> 16) & 255));
  return [low % TILE_CELLS, high % TILE_CELLS];
}

/** The bits of a picture, and the ones too close to call (nearest zero first). */
function contentBits(key: PictureKey, reduced: Float64Array): { bits: number; unsure: number[] } {
  const z = project(reduced, key.directions);
  let bits = 0;
  for (let i = 0; i < BITS; i++) if (z[i]! > 0) bits |= 1 << i;
  const unsure = Array.from({ length: BITS }, (_, i) => i).filter((i) => Math.abs(z[i]!) < UNSURE_UNDER).sort((p, q) => Math.abs(z[p]!) - Math.abs(z[q]!)).slice(0, UNSURE_MOST);
  return { bits, unsure };
}

/** Every offset the copy's content allows: one, or 2^u when u bits are too close to call. */
function offsetsOf(key: PictureKey, reduced: Float64Array | null): Array<[number, number]> {
  if (!reduced) return [];
  const { bits, unsure } = contentBits(key, reduced);
  const out: Array<[number, number]> = [];
  for (let mask = 0; mask < 1 << unsure.length; mask++) {
    let flipped = bits;
    for (let k = 0; k < unsure.length; k++) if (mask & (1 << k)) flipped ^= 1 << unsure[k]!;
    const offset = offsetOf(key, flipped);
    if (!out.some((o) => o[0] === offset[0] && o[1] === offset[1])) out.push(offset);
  }
  return out;
}

export interface PictureMarkOptions {
  /**
   * 1 is the tuned default. Multiplies the amplitude of the tile; under 1 it is also the share of
   * the way each cell of light is moved to its lattice point (over 1 the light stays as it is: a
   * cell cannot be more than on its point).
   */
  strength?: number;
}

/**
 * Adds both layers to `image` in place: the light first, the grain over it (the grain's mean
 * over a cell is nothing, so it leaves the light as written). Fully transparent pixels are left
 * alone by the tile. Returns the PSNR of the whole change.
 */
export function embedPictureMark(image: RgbaImage, key: PictureKey, options: PictureMarkOptions = {}): { psnr: number } {
  const strength = options.strength ?? 1;
  const ease = Math.min(1, strength);
  const light = ease < 1 ? { ...key.light, ease, cutsEase: ease } : key.light;
  // A large picture is worked out on a model of it and written in one pass (./large.ts).
  if (blockOf(image.width, image.height) > 1) return psnrOf(markLarge(image, light, key.tile, strength, (reduced) => (reduced ? offsetOf(key, contentBits(key, reduced).bits) : [0, 0])));
  const done = markInKernel(image, key, light, strength);
  if (done) return done;
  const before = image.data.slice();
  // White and black are given room first (makeRoom of ./light.ts), by the light's embedder where it has the picture.
  embedLight(image, light, undefined, undefined, true);
  // A picture with no content to speak of gets offset zero and cannot be bound by its tile.
  const reduced = reduce(image, true);
  const offset: [number, number] = reduced ? offsetOf(key, contentBits(key, reduced).bits) : [0, 0];
  embedPixelMark(image, key.tile, { strength, offset });
  return psnrOf(change(before, image.data));
}

function psnrOf([squared, touched]: [number, number]): { psnr: number } {
  const mse = touched ? squared / touched : 0;
  return { psnr: mse > 0 ? 10 * Math.log10((255 * 255) / mse) : Infinity };
}

/**
 * embedPictureMark with the picture in the compiled kernel's memory from start to end: copied in
 * once and out once, every layer working on it where it is. Null where there is no kernel or no
 * room for it all (the picture is then as it was).
 */
function markInKernel(image: RgbaImage, key: PictureKey, light: LightKey, strength: number): { psnr: number } | null {
  const { width: w, height: h } = image, n = 4 * w * h;
  if (w * h > LIGHT_KERNEL_MAX_PIXELS || w < 2 || h < 2) return null;
  const kernel = pixelKernel();
  if (!kernel) return null;
  kernel.reset();
  const pImage = kernel.alloc(n), pOut = kernel.alloc(16);
  if (!pImage || !pOut) return null;
  new Uint8Array(kernel.memory.buffer, pImage, n).set(image.data);
  const lit = embedLightAt(kernel, pImage, w, h, light, true);
  if (!lit) return null;
  // A picture with no content to speak of gets offset zero and cannot be bound by its tile.
  const reduced = reduce(image, { kernel, at: lit });
  const offset: [number, number] = reduced ? offsetOf(key, contentBits(key, reduced).bits) : [0, 0];
  if (!embedInKernelAt(kernel, lit, w, h, key.tile, { strength, offset })) return null;
  // The picture as it came, for the change, where it was before the light was written from it.
  new Uint8Array(kernel.memory.buffer, pImage, n).set(image.data);
  kernel.lightChange(pImage, lit, w * h, pOut);
  const out = new Float64Array(kernel.memory.buffer, pOut, 2);
  const result = psnrOf([out[0]!, out[1]!]);
  image.data.set(new Uint8Array(kernel.memory.buffer, lit, n));
  return result;
}

/** The summed squared change of green over the pixels that are not wholly transparent, and how many those are (whole numbers: the same in any order). */
function change(before: Uint8Array | Uint8ClampedArray, after: Uint8Array | Uint8ClampedArray): [number, number] {
  const n = before.length >> 2;
  const kernel = n <= 16_000_000 ? pixelKernel() : null;
  if (kernel) {
    kernel.reset();
    const pBefore = kernel.alloc(4 * n), pAfter = kernel.alloc(4 * n), pOut = kernel.alloc(16);
    if (pBefore && pAfter && pOut) {
      const buffer = kernel.memory.buffer;
      new Uint8Array(buffer, pBefore, 4 * n).set(before);
      new Uint8Array(buffer, pAfter, 4 * n).set(after);
      kernel.lightChange(pBefore, pAfter, n, pOut);
      const out = new Float64Array(kernel.memory.buffer, pOut, 2);
      return [out[0]!, out[1]!];
    }
  }
  let squared = 0;
  let touched = 0;
  for (let p = 0; p < before.length; p += 4) {
    if (before[p + 3] === 0) continue;
    touched++;
    squared += (after[p + 1]! - before[p + 1]!) ** 2;
  }
  return [squared, touched];
}

export interface PictureMarkResult {
  detected: boolean;
  /** Found, and where this copy's own content says it belongs: the picture is the one that was marked, not another carrying its change. */
  bound: boolean;
  /** The least likely of the layers' readings and of both together, as a unit-normal score. */
  score: number;
  cut: number;
  /** Found by both layers together and by neither alone. */
  together: boolean;
  /** What each layer read by itself. */
  layers: { light: LayerReading; tile: LayerReading; cuts?: LayerReading };
  /** Rotation of the copy in degrees (from -180 to 180) and whether it is mirrored, when a search found them. */
  rotation?: number;
  mirrored?: boolean;
  keyId: string;
}

/**
 * The most pixels a copy is read at. A larger copy is reduced by the power of two that brings it
 * to this or under (1920 x 1080 to 960 x 540): its frame's means are those of the copy, its grain
 * is read on a reduced picture anyway (./mark.ts), and its lattice for cuts, whose cells are 32
 * pixels, has cells of 32 / f, one of the sizes the cuts are read at when f is 2 or 4.
 */
const WORK_PIXELS = 1_400_000;
/** The lattice for cuts, and a copy set upright, are read on a copy of at most this many pixels (1248 x 832 at half its size). */
const SEARCH_PIXELS = 600_000;
/** A copy turned by less than this many degrees is read as it is: its frame and its cells lie within a few pixels of where an upright reading would put them. */
const TURN_WORTH = 1;
/** The copy set upright is read at half its size past this longest side. */
const UPRIGHT_LONG = 1024;

/** `image` reduced by a power of two to WORK_LONG or under: the mean of each f x f pixels, to the nearest level. */
export function workingCopy(image: RgbaImage, most = WORK_PIXELS): RgbaImage {
  let f = 1;
  while ((image.width / f) * (image.height / f) > most && f < 16) f *= 2;
  return f === 1 ? image : shrunk(image, f);
}

/** `image` reduced by f, a power of two up to 16: the mean of each f x f pixels, to the nearest level (a half up). */
export function shrunk(image: RgbaImage, f: number): RgbaImage {
  const { width, height, data } = image, w = Math.floor(width / f), h = Math.floor(height / f);
  const kernel = width * height <= 64_000_000 ? pixelKernel() : null;
  if (kernel) {
    kernel.reset();
    const src = kernel.alloc(4 * width * height), out = kernel.alloc(4 * w * h);
    if (src && out) {
      new Uint8Array(kernel.memory.buffer, src, 4 * width * height).set(data);
      kernel.shrink(src, width, height, f, out);
      return { data: new Uint8ClampedArray(kernel.memory.buffer.slice(out, out + 4 * w * h)), width: w, height: h };
    }
  }
  const out = new Uint8ClampedArray(4 * w * h), acc = new Uint32Array(4 * w), half = (f * f) >> 1, shift = Math.log2(f * f);
  for (let y = 0; y < h; y++) {
    acc.fill(0);
    for (let v = 0; v < f; v++) for (let x = 0, p = 4 * (y * f + v) * width; x < w; x++) for (let u = 0; u < f; u++, p += 4) {
      acc[4 * x]! += data[p]!; acc[4 * x + 1]! += data[p + 1]!; acc[4 * x + 2]! += data[p + 2]!; acc[4 * x + 3]! += data[p + 3]!;
    }
    for (let i = 0, o = 4 * y * w; i < 4 * w; i++) out[o + i] = (acc[i]! + half) >> shift;
  }
  return { data: out, width: w, height: h };
}

/** Looks for the mark of `key` in `image`. Blind: the copy and the key, nothing else. */
export function detectPictureMark(copy: RgbaImage, key: PictureKey): PictureMarkResult {
  // A large copy is read reduced: its frame, its grain and its lattice for cuts at a size every reading can afford.
  const image = workingCopy(copy);
  const lightOf = (score: number): LayerReading => ({ name: "light", detected: score >= LIGHT_CUT, score, cut: LIGHT_CUT, surprise: looksSurprise(score, LIGHT_LOOKS), bound: true });
  const cutsOf = (score: number): LayerReading => ({ name: "cuts", detected: score >= CUTS_CUT, score, cut: CUTS_CUT, surprise: looksSurprise(score, CUTS_LOOKS), bound: false });
  // The copy's brightness and its summed-area table are worked out once, for all three layers.
  const seen = seenOf(image);
  const reduced = reduce(image);
  const offsetsFor = (way: number): Array<[number, number]> => offsetsOf(key, reduced && oriented(reduced, way));
  // First what a copy read as it is binds by, and cheaply: the light on the copy's own frame, the
  // grain on its own frame at its own proportions. Only a copy neither binds is searched.
  let light = lightOf(detectLight(image, key.light, 2 * LIGHT_CUT, false, [], seen, true).score);
  let placed = detectPlacedPixelMark(image, key.tile, offsetsFor, { luma: seen.y, quick: true });
  if (!light.detected && !placed.bound) {
    light = lightOf(Math.max(light.score, detectLight(image, key.light, 2 * LIGHT_CUT, false, [], seen).score));
    placed = detectPlacedPixelMark(image, key.tile, offsetsFor, { luma: seen.y });
  }
  const tile: LayerReading = { name: "tile", detected: placed.detected, score: placed.score, cut: placed.cut, surprise: exponentialSurprise(placed.score, placed.cut, TILE_BELOW), bound: placed.bound };
  // The lattice for cuts is what is left when the frame is gone and the grain with it: read only then.
  // It is read on a copy of SEARCH_PIXELS or under, each size it is read at divided by the reduction.
  let by = 1;
  while ((image.width / by) * (image.height / by) > SEARCH_PIXELS) by *= 2;
  // Made only for a copy the readings so far leave unbound.
  const small = by > 1 && !(light.detected || tile.bound) ? shrunk(image, by) : image;
  if (small === image) by = 1;
  let cuts: LayerReading | undefined;
  if (key.light.tile) cuts = cutsOf(light.detected || tile.detected ? 0 : detectCuts(small, key.light, 2 * CUTS_CUT, key.scales.map((s) => s / by), small === image ? seen : seenOf(small))!.score);
  const together = (): Verdict => readTogether(cuts ? [light, tile, cuts] : [light, tile]);
  let verdict = together();
  let turn: number | undefined;
  if (!verdict.bound) {
    // Nothing yet, or nothing that says whose picture this is: a copy turned by an odd angle has no
    // frame along its rows and columns. Set upright by its own lines (./turn.ts), the light is read
    // again: on the copy reduced for the searches, where a frame's cells have the same means.
    const angle = turnOf(small);
    if (angle !== null && Math.abs(angle) >= TURN_WORTH) {
      // Read at half its size once it is large: a frame and its cells are read as well there, and the
      // lattice for cuts, at 16-pixel cells, at a size it is read at anyway.
      const turned = turnedBack(small, angle);
      const half = Math.max(turned.image.width, turned.image.height) > UPRIGHT_LONG;
      const f = turned.frame;
      const upright = half ? { image: shrunk(turned.image, 2), frame: f && { x0: f.x0 / 2, y0: f.y0 / 2, x1: f.x1 / 2, y1: f.y1 / 2 } } : turned;
      const set = seenOf(upright.image);
      const again = detectLight(upright.image, key.light, 2 * LIGHT_CUT, false, upright.frame ? [upright.frame] : [], set).score;
      if (again > light.score) { light = lightOf(again); if (light.detected) turn = angle; }
      if (cuts && !light.detected) {
        // A turned piece is looked for at the size it was marked at only (half of it on a halved copy).
        const piece = detectCuts(upright.image, key.light, 2 * CUTS_CUT, [(half ? 0.5 : 1) / by], set)!.score;
        if (piece > cuts.score) { cuts = cutsOf(piece); if (cuts.detected) turn = angle; }
      }
      verdict = together();
    }
  }
  // Between -180 and 180: a copy the search places a hundredth of a degree back is not one turned by 359.99.
  const turned = placed.rotation ?? turn;
  const rotation = turned === undefined ? undefined : ((((turned + 180) % 360) + 360) % 360) - 180;
  return {
    ...verdict,
    layers: { light, tile, ...(cuts ? { cuts } : {}) },
    ...(rotation === undefined ? {} : { rotation }),
    ...(placed.mirrored === undefined ? {} : { mirrored: placed.mirrored }),
    keyId: key.id,
  };
}

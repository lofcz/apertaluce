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
import { CUT_SCALES, detectCuts, detectLight, embedLight, lightKey, seenOf, type LightKey } from "./light.ts";
import { sip } from "./sip.ts";
import { turnedBack, turnOf } from "./turn.ts";
import { derivePixelKey, detectPlacedPixelMark, embedPixelMark, TILE_CELLS, type PixelKey, type RgbaImage } from "./mark.ts";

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
 * copies pass 7.5 (derived). Measured on 159 unmarked screenshots, as they are, in a page and at
 * half size, two keys, 954 readings: median 4.63, 99 % under 5.74, highest 6.23.
 */
export const LIGHT_CUT = 7.5;
const LIGHT_LOOKS = 3e5;
/** How far the median of the tile's unmarked scores lies under its cut (measured; see ./layers.ts). */
const TILE_BELOW = 2.5;
/**
 * The cut of the lattice for cuts. Its score is the highest over 8 sizes, 1,024 starts, 256
 * shifts and 8 orientations, twice when the copy is set upright: 34 million readings, each
 * passing z with chance exp(-z² / 2), so at most 2 in a million copies pass 7.8 (derived). The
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
 * White and black get one level of room. A pixel at the end of the scale can be moved one way
 * only, so half of the grain written on paper white would be lost, and with it half of what the
 * tile is read by there (measured: on six screenshots the tile read about a tenth lower on
 * every copy). The same level all over is nothing an eye can find.
 */
function makeRoom(image: RgbaImage): void {
  const d = image.data;
  for (let p = 0; p < d.length; p += 4) {
    if (d[p + 3] === 0) continue;
    for (let c = 0; c < 3; c++) {
      const v = d[p + c]!;
      if (v === 255) d[p + c] = 254;
      else if (v === 0) d[p + c] = 1;
    }
  }
}

/**
 * Adds both layers to `image` in place: the light first, the grain over it (the grain's mean
 * over a cell is nothing, so it leaves the light as written). Fully transparent pixels are left
 * alone by the tile. Returns the PSNR of the whole change.
 */
export function embedPictureMark(image: RgbaImage, key: PictureKey, options: PictureMarkOptions = {}): { psnr: number } {
  const before = image.data.slice();
  makeRoom(image);
  const ease = Math.min(1, options.strength ?? 1);
  embedLight(image, ease < 1 ? { ...key.light, ease, cutsEase: ease } : key.light);
  // A picture with no content to speak of gets offset zero and cannot be bound by its tile.
  const reduced = reduce(image);
  const offset: [number, number] = reduced ? offsetOf(key, contentBits(key, reduced).bits) : [0, 0];
  embedPixelMark(image, key.tile, { strength: options.strength ?? 1, offset });
  let squared = 0;
  let touched = 0;
  for (let p = 0; p < before.length; p += 4) {
    if (before[p + 3] === 0) continue;
    touched++;
    squared += (image.data[p + 1]! - before[p + 1]!) ** 2;
  }
  const mse = touched ? squared / touched : 0;
  return { psnr: mse > 0 ? 10 * Math.log10((255 * 255) / mse) : Infinity };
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

/** Looks for the mark of `key` in `image`. Blind: the copy and the key, nothing else. */
export function detectPictureMark(image: RgbaImage, key: PictureKey): PictureMarkResult {
  const lightOf = (score: number): LayerReading => ({ name: "light", detected: score >= LIGHT_CUT, score, cut: LIGHT_CUT, surprise: looksSurprise(score, LIGHT_LOOKS), bound: true });
  const cutsOf = (score: number): LayerReading => ({ name: "cuts", detected: score >= CUTS_CUT, score, cut: CUTS_CUT, surprise: looksSurprise(score, CUTS_LOOKS), bound: false });
  // The copy's brightness and its summed-area table are worked out once, for all three layers.
  const seen = seenOf(image);
  let light = lightOf(detectLight(image, key.light, 2 * LIGHT_CUT, false, [], seen).score);
  const reduced = reduce(image);
  const placed = detectPlacedPixelMark(image, key.tile, (way) => offsetsOf(key, reduced && oriented(reduced, way)), { luma: seen.y });
  const tile: LayerReading = { name: "tile", detected: placed.detected, score: placed.score, cut: placed.cut, surprise: exponentialSurprise(placed.score, placed.cut, TILE_BELOW), bound: placed.bound };
  // The lattice for cuts is what is left when the frame is gone and the grain with it: read only then.
  let cuts = key.light.tile ? cutsOf(light.detected || tile.detected ? 0 : detectCuts(image, key.light, 2 * CUTS_CUT, key.scales, seen)!.score) : undefined;
  const together = (): Verdict => readTogether(cuts ? [light, tile, cuts] : [light, tile]);
  let verdict = together();
  let turn: number | undefined;
  if (!verdict.bound) {
    // Nothing yet, or nothing that says whose picture this is: a copy turned by an odd angle has no
    // frame along its rows and columns. Set upright by its own lines (./turn.ts), the light is read again.
    const angle = turnOf(image);
    if (angle !== null) {
      const upright = turnedBack(image, angle);
      const set = seenOf(upright.image);
      const again = detectLight(upright.image, key.light, 2 * LIGHT_CUT, false, upright.frame ? [upright.frame] : [], set).score;
      if (again > light.score) { light = lightOf(again); if (light.detected) turn = angle; }
      if (cuts && !light.detected) {
        const piece = detectCuts(upright.image, key.light, 2 * CUTS_CUT, key.scales, set)!.score;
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

/**
 * What ties a found mark to a picture.
 *
 * Every picture of a key carries the same tile. The key keeps the tile from being made; it does
 * not keep it from being copied: whoever holds marked pictures can take the tile from them and
 * lay it on a picture of their own, and the detector finds it there as it finds the key's own
 * mark (measured: docs/MEASURED.md). No mark that says the same thing in every picture can
 * prevent that. So "the mark was found" is a lead, and the proof is a second question: is this
 * one of the pictures that were marked?
 *
 * The host keeps a record of every picture it marks ({@link pixelMarkRecord}: the key's id and
 * the picture's fingerprint, 64 hex digits). {@link verifyPixelMark} looks for the mark and then
 * for the record of the picture it was found in; only both together are `bound`.
 *
 * What this reaches: copies that keep the whole picture and still show the mark (recompressed,
 * reduced, stretched, mirrored, turned by quarter turns). A piece cut out of a picture, a picture
 * inside a screen capture and a copy turned by some other angle have no fingerprint in common
 * with the whole: their mark is found and stays unbound, and the host decides what an unbound
 * mark is worth. A thumbnail too small for the mark is not found at all; the fingerprint alone
 * still recognises it.
 *
 * What it does not reach: the fingerprint is a likeness, not a seal. A picture built to share
 * the coarse layout of a recorded one would pass; it would also look like that picture.
 */
import { fingerprintDistance, FINGERPRINT_MATCH_BITS, fingerprintsUpright, pictureFingerprint } from "./likeness.ts";
import { detectPixelMark, type DetectOptions, type PixelKey, type PixelMarkResult, type RgbaImage } from "./mark.ts";

export interface PixelMarkRecord {
  /** The id of the key the picture was marked with. */
  keyId: string;
  /** {@link pictureFingerprint} of the marked picture. */
  fingerprint: string;
}

/**
 * The record of a picture that has just been marked: store it wherever marked pictures are
 * accounted for. `null` for a picture too small or too uniform to have a fingerprint; such a
 * picture cannot be bound.
 */
export function pixelMarkRecord(marked: RgbaImage, key: PixelKey): PixelMarkRecord | null {
  const fingerprint = pictureFingerprint(marked);
  return fingerprint ? { keyId: key.id, fingerprint } : null;
}

export interface VerifyOptions extends DetectOptions {
  /**
   * Bits a copy's fingerprint may differ from a record's. The fewer, the fewer foreign pictures
   * fall within reach of some record by chance, and that chance grows with the number of records.
   */
  maxDistance?: number;
}

export interface BoundPixelMarkResult<R extends PixelMarkRecord = PixelMarkRecord> extends PixelMarkResult {
  /** The mark was found and the picture is a recorded one. `detected` without `bound`: the tile is there, on a picture or a piece that no record answers for. */
  bound: boolean;
  /** The record the picture came nearest, and by how many bits (also when that was too far to bind). */
  record?: R;
  distance?: number;
}

/** Within this many degrees of a quarter turn, a copy is taken to be turned by it. */
const QUARTER_SLACK = 3;

/**
 * Looks for the mark of `key` in `image`, and for the record of the picture among `records`
 * (those of other keys are passed over). A host with many records hands in the ones worth
 * comparing, or all of them: a comparison is 64 table look-ups.
 */
export function verifyPixelMark<R extends PixelMarkRecord>(image: RgbaImage, key: PixelKey, records: Iterable<R>, options: VerifyOptions = {}): BoundPixelMarkResult<R> {
  const { maxDistance = FINGERPRINT_MATCH_BITS, ...detect } = options;
  const found = detectPixelMark(image, key, detect);
  if (!found.detected) return { ...found, bound: false };
  const off = found.rotation === undefined ? 0 : Math.abs(((found.rotation + 45) % 90) - 45);
  const turned = found.rotation !== undefined && off <= QUARTER_SLACK && Math.round(found.rotation / 90) % 4 !== 0;
  // A copy turned by some other angle has lost its corners and gained a border: nothing to compare.
  const prints = off > QUARTER_SLACK ? [] : fingerprintsUpright(image, found.mirrored === true, turned);
  let record: R | undefined;
  let distance = Infinity;
  for (const candidate of records) {
    if (candidate.keyId !== key.id) continue;
    for (const print of prints) {
      const bits = fingerprintDistance(print, candidate.fingerprint);
      if (bits < distance) {
        distance = bits;
        record = candidate;
      }
    }
  }
  if (!record) return { ...found, bound: false };
  return { ...found, bound: distance <= maxDistance, record, distance };
}

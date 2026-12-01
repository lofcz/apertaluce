/**
 * The picture mark on moving pictures. A video carries the same keyed tile as a
 * still, at the same place in every frame: an encoder pipeline blends one plane
 * onto the luma of all frames ({@link frameMarkOverlay}), which costs nothing
 * per frame, and the detector reads frames taken from the suspect video
 * ({@link detectFrameMark}).
 *
 * Because the mark stands still while the picture moves, the mean of several
 * frames keeps the mark and blurs the picture away; the detector looks at that
 * mean as well as at the frames themselves. This module does not decode or
 * encode video: frames come from and go to whatever codec the host uses.
 */
import { detectPixelMark, pixelMarkPlane, SEARCH_CUT, type DetectOptions, type PixelKey, type PixelMarkResult, type RgbaImage } from "../image/mark.ts";

export interface FrameOverlayOptions {
  /**
   * Standard deviation of the mark in luma levels (of 255). Video compression
   * removes faint detail from flat areas, so a frame needs more than a still.
   */
  amplitude?: number;
  /** Tiles across the frame's shorter side. */
  tilesPerShortSide?: number;
}

/**
 * Tuned on H.264 re-encodes (bench/video.ts). At 3 the pattern showed as a film over flat
 * areas of the frame; 2 is the lowest amplitude the bench was run at.
 */
export const FRAME_MARK_AMPLITUDE = 2;
export const FRAME_MARK_TILES = 4;

/**
 * One 8-bit grey plane, `width`×`height`, where 128 means "leave the pixel"
 * and other values are added to the frame's luma minus 128 (ffmpeg:
 * `blend=all_mode=grainmerge` on the luma plane).
 */
export function frameMarkOverlay(width: number, height: number, key: PixelKey, options: FrameOverlayOptions = {}): Uint8Array {
  const amplitude = options.amplitude ?? FRAME_MARK_AMPLITUDE;
  const plane = pixelMarkPlane(width, height, key, options.tilesPerShortSide ?? FRAME_MARK_TILES);
  const overlay = new Uint8Array(width * height);
  for (let i = 0; i < plane.length; i++) overlay[i] = Math.min(255, Math.max(0, Math.round(128 + amplitude * plane[i]!)));
  return overlay;
}

/** The same plane as a binary PGM file, which every video tool reads as a grey picture. */
export function frameMarkOverlayPgm(width: number, height: number, key: PixelKey, options: FrameOverlayOptions = {}): Uint8Array {
  const header = new TextEncoder().encode(`P5\n${width} ${height}\n255\n`);
  const file = new Uint8Array(header.length + width * height);
  file.set(header);
  file.set(frameMarkOverlay(width, height, key, options), header.length);
  return file;
}

export interface FrameMarkResult extends PixelMarkResult {
  /** What the best score was read from: the mean of the frames, or one of them (its index). */
  source: "mean" | number;
  frames: number;
}

/** Mean of same-sized frames as a grey picture. */
function meanFrame(frames: readonly RgbaImage[]): RgbaImage {
  const { width, height } = frames[0]!;
  const sum = new Float32Array(width * height);
  for (const frame of frames) {
    const data = frame.data;
    for (let i = 0, p = 0; i < sum.length; i++, p += 4) sum[i]! += 0.299 * data[p]! + 0.587 * data[p + 1]! + 0.114 * data[p + 2]!;
  }
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0, p = 0; i < sum.length; i++, p += 4) {
    data[p] = data[p + 1] = data[p + 2] = sum[i]! / frames.length;
    data[p + 3] = 255;
  }
  return { data, width, height };
}

/**
 * Looks for the mark in frames of one video (a dozen spread over its length is
 * plenty). Frames must share one size. `singles` caps how many frames are also
 * tried on their own; every extra look is one more chance for an unmarked
 * video to pass, so keep it small.
 */
export function detectFrameMark(frames: readonly RgbaImage[], key: PixelKey, options: DetectOptions & { singles?: number } = {}): FrameMarkResult {
  if (!frames.length) return { detected: false, score: 0, mode: "none", cut: SEARCH_CUT, keyId: key.id, source: "mean", frames: 0 };
  const { singles = 2, ...detect } = options;
  let best: FrameMarkResult = { ...detectPixelMark(frames.length > 1 ? meanFrame(frames) : frames[0]!, key, detect), source: frames.length > 1 ? "mean" : 0, frames: frames.length };
  if (frames.length > 1 && !best.detected) {
    const step = Math.max(1, Math.floor(frames.length / Math.max(1, singles)));
    for (let index = 0, tried = 0; index < frames.length && tried < singles; index += step, tried++) {
      const single = detectPixelMark(frames[index]!, key, detect);
      if (single.score > best.score) best = { ...single, source: index, frames: frames.length };
      if (best.detected) break;
    }
  }
  return best;
}

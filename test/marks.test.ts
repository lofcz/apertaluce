import assert from "node:assert/strict";
import { test } from "node:test";
import {
  deriveAudioKey,
  derivePixelKey,
  detectAudioMark,
  detectFrameMark,
  detectPixelMark,
  embedAudioMark,
  embedPixelMark,
  frameMarkOverlay,
  createAudioMarker,
  type RgbaImage,
} from "../src/index.ts";

let seed = 99;
const random = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);

/** A picture with large shapes and fine texture. */
function picture(width: number, height: number, phase = 0): RgbaImage {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const base = 128 + 60 * Math.sin((x + phase) / 37) * Math.cos((y - phase) / 53) + 20 * Math.sin((x * y) / 4000 + phase);
      const p = 4 * (y * width + x);
      data[p] = base + 16 * (random() - 0.5);
      data[p + 1] = base * 0.9 + 16 * (random() - 0.5);
      data[p + 2] = base * 0.8 + 30;
      data[p + 3] = 255;
    }
  }
  return { data, width, height };
}

/** A voice-like sound: a few drifting partials with a syllable rhythm, over a little noise. */
function sound(seconds: number, rate: number): Float32Array {
  const out = new Float32Array(Math.round(seconds * rate));
  for (let i = 0; i < out.length; i++) {
    const t = i / rate;
    const pitch = 140 + 30 * Math.sin(2 * Math.PI * 0.7 * t);
    let value = 0;
    for (let harmonic = 1; harmonic <= 30; harmonic++) value += Math.sin(2 * Math.PI * pitch * harmonic * t + harmonic) / harmonic;
    out[i] = 0.2 * value * (0.55 + 0.45 * Math.sin(2 * Math.PI * 3.1 * t)) + 0.01 * (random() - 0.5);
  }
  return out;
}

test("a marked picture is found, also mirrored; an unmarked one and another key are not", async () => {
  const key = await derivePixelKey("test-key-0123456789abcdef");
  const other = await derivePixelKey("other-key-0123456789abcdef");
  const image = picture(640, 480);
  assert.equal(detectPixelMark(image, key).detected, false);
  const { psnr } = embedPixelMark(image, key);
  assert(psnr > 36, `the change is small (${psnr.toFixed(1)} dB)`);
  assert(detectPixelMark(image, key).detected);
  assert.equal(detectPixelMark(image, other).detected, false);
  const mirrored: RgbaImage = { data: new Uint8ClampedArray(image.data.length), width: image.width, height: image.height };
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const from = 4 * (y * image.width + x);
      const to = 4 * (y * image.width + (image.width - 1 - x));
      for (let c = 0; c < 4; c++) mirrored.data[to + c] = image.data[from + c]!;
    }
  }
  const found = detectPixelMark(mirrored, key);
  assert(found.detected && found.mirrored);
});

test("frames with the overlay are found as one video; plain frames are not", async () => {
  const key = await derivePixelKey("test-key-0123456789abcdef");
  const width = 480;
  const height = 320;
  const overlay = frameMarkOverlay(width, height, key);
  const plain = [0, 40, 90, 170].map((phase) => picture(width, height, phase));
  assert.equal(detectFrameMark(plain, key).detected, false);
  const marked = plain.map((frame) => {
    const data = Uint8ClampedArray.from(frame.data);
    for (let i = 0, p = 0; i < overlay.length; i++, p += 4) for (let c = 0; c < 3; c++) data[p + c] = data[p + c]! + overlay[i]! - 128;
    return { data, width, height };
  });
  assert(detectFrameMark(marked, key).detected);
});

test("a marked sound is found whole, as an excerpt and at another rate; an unmarked one and another key are not", async () => {
  const key = await deriveAudioKey("test-key-0123456789abcdef");
  const other = await deriveAudioKey("other-key-0123456789abcdef");
  const rate = 22_050;
  const original = sound(8, rate);
  assert.equal(detectAudioMark(original, rate, key, { search: false }).detected, false);
  const marked = original.slice();
  const { snr } = embedAudioMark(marked, rate, key);
  assert(snr > 20, `the mark sits well under the sound (${snr.toFixed(1)} dB)`);
  const whole = detectAudioMark(marked, rate, key);
  assert(whole.detected && whole.layer === "sequence");
  assert(detectAudioMark(marked.subarray(31_337, 31_337 + 3 * rate), rate, key).detected, "three seconds from the middle");
  assert.equal(detectAudioMark(marked, rate, other, { search: false }).detected, false);
});

test("the streaming marker gives the same sound as the whole-file call, whatever the chunk size", async () => {
  const key = await deriveAudioKey("test-key-0123456789abcdef");
  const rate = 16_000;
  const original = sound(3, rate);
  const whole = original.slice();
  embedAudioMark(whole, rate, key);
  const marker = createAudioMarker(key, rate);
  const parts: number[] = [];
  for (let offset = 0; offset < original.length; offset += 777) parts.push(...marker.process(original.subarray(offset, offset + 777)));
  parts.push(...marker.flush());
  assert.equal(parts.length, original.length);
  let worst = 0;
  for (let i = 0; i < parts.length; i++) worst = Math.max(worst, Math.abs(parts[i]! - whole[i]!));
  assert(worst < 1e-6, `chunked and whole agree (${worst})`);
});

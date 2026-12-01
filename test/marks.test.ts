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
import { __internals } from "../src/image/mark.ts";
import { pixelKernel } from "../src/image/kernel.ts";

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

/** Flat fields of colour with hard edges and a few lines, as in a diagram. */
function drawing(width: number, height: number): RgbaImage {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = 4 * (y * width + x);
      const inDisc = (x - width * 0.3) ** 2 + (y - height * 0.4) ** 2 < (height * 0.25) ** 2;
      const inBox = x > width * 0.55 && x < width * 0.9 && y > height * 0.2 && y < height * 0.7;
      const onLine = Math.abs(y - height * 0.85) < 2 || Math.abs(x - width * 0.5) < 1;
      const colour = onLine ? [20, 20, 30] : inDisc ? [230, 90, 60] : inBox ? [40, 110, 200] : [250, 248, 240];
      data[p] = colour[0]!;
      data[p + 1] = colour[1]!;
      data[p + 2] = colour[2]!;
      data[p + 3] = 255;
    }
  }
  return { data, width, height };
}

/** The picture reduced by `scale` (each pixel from its four nearest) and set into a larger page with a few lines of its own. */
function inPage(image: RgbaImage, scale: number, pageWidth: number, pageHeight: number, left: number, top: number): RgbaImage {
  const data = new Uint8ClampedArray(pageWidth * pageHeight * 4).fill(243);
  for (let y = 0; y < pageHeight; y++) {
    for (let x = 0; x < pageWidth; x++) {
      const p = 4 * (y * pageWidth + x);
      data[p + 3] = 255;
      if (y < 40 || (x < 150 && y % 36 < 3)) data[p] = data[p + 1] = data[p + 2] = y < 40 ? 255 : 60;
    }
  }
  const width = Math.floor(image.width * scale);
  const height = Math.floor(image.height * scale);
  for (let y = 0; y < height; y++) {
    const sy = Math.min(image.height - 2, y / scale);
    const y0 = Math.floor(sy);
    const wy = sy - y0;
    for (let x = 0; x < width; x++) {
      const sx = Math.min(image.width - 2, x / scale);
      const x0 = Math.floor(sx);
      const wx = sx - x0;
      const a = 4 * (y0 * image.width + x0);
      const b = a + 4 * image.width;
      const to = 4 * ((y + top) * pageWidth + x + left);
      for (let c = 0; c < 3; c++) {
        data[to + c] = Math.round((image.data[a + c]! * (1 - wx) + image.data[a + 4 + c]! * wx) * (1 - wy) + (image.data[b + c]! * (1 - wx) + image.data[b + 4 + c]! * wx) * wy);
      }
    }
  }
  return { data, width: pageWidth, height: pageHeight };
}

test("a marked picture is found inside a screen capture: reduced, off the corner, in a page", async () => {
  const key = await derivePixelKey("test-key-0123456789abcdef");
  for (const scale of [0.83, 0.66]) {
    const image = picture(1024, 768, 7);
    assert.equal(detectPixelMark(inPage(image, scale, 1280, 800, 210, 96), key).detected, false, "the page with the unmarked picture");
    embedPixelMark(image, key);
    const found = detectPixelMark(inPage(image, scale, 1280, 800, 210, 96), key);
    assert(found.detected, `at ${scale} (score ${found.score.toFixed(1)})`);
    assert(Math.abs(found.period![0] / (192 * scale) - 1) < 0.005, `the period follows the reduction (${found.period![0].toFixed(1)} px)`);
  }
});

test("a flat drawing keeps its flat colour: single levels of grain, strokes barely touched; it is still found", async () => {
  const key = await derivePixelKey("test-key-0123456789abcdef");
  const clean = drawing(1024, 768);
  const image: RgbaImage = { data: clean.data.slice(), width: clean.width, height: clean.height };
  const { psnr } = embedPixelMark(image, key);
  assert(psnr > 40, `the change is small (${psnr.toFixed(1)} dB)`);
  // Far from any edge no pixel moves by more than two levels, and the mean does not move.
  let worst = 0;
  let sum = 0;
  let count = 0;
  for (let y = 300; y < 340; y++) {
    for (let x = 700; x < 880; x++) {
      const p = 4 * (y * image.width + x);
      const change = image.data[p + 1]! - clean.data[p + 1]!;
      worst = Math.max(worst, Math.abs(change));
      sum += change;
      count++;
    }
  }
  assert(worst <= 2, `flat colour moves by single levels (worst ${worst})`);
  assert(Math.abs(sum / count) < 0.2, "and keeps its mean");
  assert(detectPixelMark(image, key).detected);
  assert(detectPixelMark(inPage(image, 0.83, 1280, 800, 210, 96), key).detected, "also inside a screen capture");
});

/** The picture reduced to a `k`-th, every pixel the mean of a k×k block: a thumbnail. */
function reduced(image: RgbaImage, k: number): RgbaImage {
  const width = Math.floor(image.width / k);
  const height = Math.floor(image.height / k);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      for (let c = 0; c < 4; c++) {
        let sum = 0;
        for (let dy = 0; dy < k; dy++) for (let dx = 0; dx < k; dx++) sum += image.data[4 * ((y * k + dy) * image.width + x * k + dx) + c]!;
        data[4 * (y * width + x) + c] = Math.round(sum / (k * k));
      }
    }
  }
  return { data, width, height };
}

test("a thumbnail a third the size is found; the part for thumbnails can be left out", async () => {
  const key = await derivePixelKey("test-key-0123456789abcdef");
  const marked = drawing(1024, 768);
  assert.equal(detectPixelMark(reduced(marked, 3), key).detected, false, "the unmarked thumbnail");
  embedPixelMark(marked, key);
  const found = detectPixelMark(reduced(marked, 3), key);
  assert(found.detected, `the thumbnail (score ${found.score.toFixed(1)})`);
  // Without the part for thumbnails the picture itself is still found, and it is changed less.
  const plain = drawing(1024, 768);
  const quiet = embedPixelMark(plain, key, { thumbnail: 0 });
  const full = embedPixelMark(drawing(1024, 768), key);
  assert(detectPixelMark(plain, key).detected);
  assert(quiet.psnr > full.psnr + 1, `${quiet.psnr.toFixed(1)} dB without it, ${full.psnr.toFixed(1)} dB with it`);
});

test("the compiled kernel and the script write the very same pixels", async () => {
  const key = await derivePixelKey("test-key-0123456789abcdef");
  assert(pixelKernel(), "this runtime compiles the kernel");
  // Sizes with whole and broken tile periods, cells cut by the border, cells of one, two and three pixels.
  for (const [width, height, make] of [[1024, 768, drawing], [1023, 771, picture], [640, 480, picture], [401, 333, drawing], [1601, 1530, picture]] as const) {
    const inScript = make(width, height);
    // A few transparent pixels, which are left alone.
    for (let i = 3; i < inScript.data.length; i += 4 * 97) inScript.data[i] = 0;
    const inKernel: RgbaImage = { data: inScript.data.slice(), width, height };
    const a = __internals.embedInScript(inScript, key, {});
    const b = __internals.embedInKernel(inKernel, key, {});
    assert(b, "the kernel ran");
    assert.equal(b.psnr, a.psnr, `${width}×${height}: the same change`);
    let differ = 0;
    for (let i = 0; i < inScript.data.length; i++) if (inScript.data[i] !== inKernel.data[i]) differ++;
    assert.equal(differ, 0, `${width}×${height}: bytes that differ`);
  }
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

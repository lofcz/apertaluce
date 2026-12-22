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
  derivePictureKey,
  detectPictureMark,
  embedPictureMark,
  pixelMarkRecord,
  verifyPixelMark,
  type RgbaImage,
} from "../src/index.ts";
import { __internals } from "../src/image/mark.ts";
import { pixelKernel } from "../src/image/kernel.ts";
import { soundFft, soundKernel } from "../src/audio/kernel.ts";
import { fft } from "../src/fft.ts";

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

test("nothing follows a stroke: lines and edges get the grain flat colour gets, and no more", async () => {
  const key = await derivePixelKey("test-key-0123456789abcdef");
  const clean = drawing(1024, 768);
  const image: RgbaImage = { data: clean.data.slice(), width: clean.width, height: clean.height };
  embedPixelMark(image, key);
  // No pixel anywhere in a drawing, on a line or off it, moves by more than two levels.
  let worst = 0;
  for (let p = 1; p < image.data.length; p += 4) worst = Math.max(worst, Math.abs(image.data[p]! - clean.data[p]!));
  assert(worst <= 2, `the largest change of a pixel is ${worst} levels`);
  // And the pixels on strokes are changed no more often than the ground: the mean absolute change within three pixels of the line, against the fill far from it.
  const change = (x0: number, x1: number, y0: number, y1: number) => {
    let sum = 0;
    let count = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++, count++) sum += Math.abs(image.data[4 * (y * image.width + x) + 1]! - clean.data[4 * (y * image.width + x) + 1]!);
    return sum / count;
  };
  const onLine = change(100, 900, Math.round(768 * 0.85) - 3, Math.round(768 * 0.85) + 4);
  const onGround = change(100, 400, 20, 60);
  assert(onLine < onGround * 1.25, `on the line ${onLine.toFixed(2)}, on the ground ${onGround.toFixed(2)}`);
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

test("scheme 4 spreads the synchronisation over twice the points; a key of one scheme does not read the other's pictures", async () => {
  const secret = "test-key-0123456789abcdef";
  const three = await derivePixelKey(secret);
  const four = await derivePixelKey(secret, "k1", 4);
  assert.equal(three.sync.length, 16);
  assert.equal(four.sync.length, 32);
  const image = picture(640, 480);
  embedPixelMark(image, four);
  assert(detectPixelMark(image, four).detected);
  assert.equal(detectPixelMark(image, three).detected, false);
  // Turned by a quarter and mirrored, a copy is found by the synchronisation points alone.
  const found = detectPixelMark(mirror(quarterTurn(image)), four);
  assert(found.detected && found.mirrored, "turned by a quarter and mirrored");
});

/** The picture with left and right swapped, or turned by a quarter. */
function mirror(image: RgbaImage): RgbaImage {
  const out: RgbaImage = { data: new Uint8ClampedArray(image.data.length), width: image.width, height: image.height };
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const from = 4 * (y * image.width + x);
      const to = 4 * (y * image.width + (image.width - 1 - x));
      for (let c = 0; c < 4; c++) out.data[to + c] = image.data[from + c]!;
    }
  }
  return out;
}

function quarterTurn(image: RgbaImage): RgbaImage {
  const out: RgbaImage = { data: new Uint8ClampedArray(image.data.length), width: image.height, height: image.width };
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const from = 4 * (y * image.width + x);
      const to = 4 * (x * out.width + (image.height - 1 - y));
      for (let c = 0; c < 4; c++) out.data[to + c] = image.data[from + c]!;
    }
  }
  return out;
}

test("a found mark counts only on a recorded picture: the key's tile on another picture is found and not bound", async () => {
  const key = await derivePixelKey("test-key-0123456789abcdef");
  const ours = picture(640, 480);
  embedPixelMark(ours, key);
  const record = pixelMarkRecord(ours, key);
  assert(record, "the picture has a fingerprint");
  const whole = verifyPixelMark(ours, key, [record]);
  assert(whole.detected && whole.bound && whole.record === record, "the marked picture is bound to its record");
  const mirrored = verifyPixelMark(mirror(ours), key, [record]);
  assert(mirrored.detected && mirrored.bound, `mirrored (${mirrored.distance} bits)`);
  const turned = verifyPixelMark(quarterTurn(ours), key, [record]);
  assert(turned.detected && turned.bound, `turned by a quarter (rotation ${turned.rotation}, ${turned.distance} bits)`);
  // The tile on a picture nobody recorded, written by the key itself: no copy of the tile can be better than that.
  const foreign = drawing(640, 480);
  embedPixelMark(foreign, key);
  const lifted = verifyPixelMark(foreign, key, [record]);
  assert(lifted.detected, "the mark is there");
  assert.equal(lifted.bound, false, `and answers to no record (${lifted.distance} bits from the nearest)`);
  // A record of another key binds nothing, and neither does a picture without the mark.
  assert.equal(verifyPixelMark(ours, key, [{ ...record, keyId: "k2" }]).bound, false);
  assert.equal(verifyPixelMark(ours, key, []).bound, false);
  const plain = verifyPixelMark(picture(640, 480), key, [record]);
  assert.equal(plain.detected || plain.bound, false);
});

/** The picture reduced by whole pixels: each new pixel the mean of a block. */
function blockMeans(image: RgbaImage, by: number): RgbaImage {
  const width = Math.floor(image.width / by);
  const height = Math.floor(image.height / by);
  const out: RgbaImage = { data: new Uint8ClampedArray(width * height * 4), width, height };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      for (let c = 0; c < 4; c++) {
        let sum = 0;
        for (let dy = 0; dy < by; dy++) for (let dx = 0; dx < by; dx++) sum += image.data[4 * ((y * by + dy) * image.width + x * by + dx) + c]!;
        out.data[4 * (y * width + x) + c] = Math.round(sum / (by * by));
      }
    }
  }
  return out;
}

function piece(image: RgbaImage, left: number, top: number, width: number, height: number): RgbaImage {
  const out: RgbaImage = { data: new Uint8ClampedArray(width * height * 4), width, height };
  for (let y = 0; y < height; y++) out.data.set(image.data.subarray(4 * ((y + top) * image.width + left), 4 * ((y + top) * image.width + left + width)), 4 * y * width);
  return out;
}

test("the picture mark: the light reads a small copy, the tile a piece, and a change moved to another picture is not bound", async () => {
  const key = await derivePictureKey("test-key-0123456789abcdef");
  const other = await derivePictureKey("other-key-0123456789abcdef");
  const plain = picture(640, 480);
  assert.equal(detectPictureMark(plain, key).detected, false);
  const marked: RgbaImage = { data: plain.data.slice(), width: plain.width, height: plain.height };
  const { psnr } = embedPictureMark(marked, key);
  assert(psnr > 36, `the change is small (${psnr.toFixed(1)} dB)`);
  const whole = detectPictureMark(marked, key);
  assert(whole.detected && whole.bound && whole.layers.light.detected && whole.layers.tile.detected, "found and bound by both layers");
  assert.equal(detectPictureMark(marked, other).detected, false);
  // A quarter of the size: the grain is gone, the light of the cells is not.
  const small = detectPictureMark(blockMeans(marked, 4), key);
  assert(small.detected && small.bound && small.layers.light.detected, `a 160 px copy is read by the light (${small.layers.light.score.toFixed(1)})`);
  // A piece: no frame, so no cells; the tile is still there. A piece is not bound.
  const cut = detectPictureMark(piece(marked, 96, 64, 420, 330), key);
  assert(cut.detected && cut.layers.tile.detected, "a piece is read by the tile");
  assert.equal(cut.bound, false);
  // The change made to this picture, added to another: it may be found there, it is not that picture's.
  const elsewhere = picture(640, 480, 211);
  for (let p = 0; p < elsewhere.data.length; p += 4) for (let c = 0; c < 3; c++) elsewhere.data[p + c] = elsewhere.data[p + c]! + marked.data[p + c]! - plain.data[p + c]!;
  assert.equal(detectPictureMark(elsewhere, key).bound, false);
});

/** The picture turned about its middle by degrees, on white paper large enough to hold it. */
function turnedBy(image: RgbaImage, degrees: number): RgbaImage {
  const cos = Math.cos((degrees * Math.PI) / 180);
  const sin = Math.sin((degrees * Math.PI) / 180);
  const width = Math.ceil(Math.abs(image.width * cos) + Math.abs(image.height * sin));
  const height = Math.ceil(Math.abs(image.width * sin) + Math.abs(image.height * cos));
  const out: RgbaImage = { data: new Uint8ClampedArray(width * height * 4).fill(255), width, height };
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

/** A page: a dark bar, grey panels, rows of short dark strokes for text, and white paper down its right side. */
function page(width: number, height: number): RgbaImage {
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  const fill = (x0: number, y0: number, w: number, h: number, grey: number, blue = grey): void => {
    for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) { const p = 4 * (y * width + x); data[p] = grey; data[p + 1] = grey; data[p + 2] = blue; }
  };
  fill(0, 0, width, 46, 40, 70);
  fill(0, 46, 150, height - 46, 236, 242);
  fill(150, 46, 370, height - 46, 246, 250);
  fill(190, 90, 250, 120, 210, 240);
  for (let row = 0; row < 9; row++) for (let x = 190; x < width - 160; x += 9) if (random() < 0.8) fill(x, 240 + row * 22, 6, 9, 60);
  for (let row = 0; row < 14; row++) for (let x = 14; x < 130; x += 8) if (random() < 0.7) fill(x, 70 + row * 26, 5, 8, 110);
  return { data, width, height };
}

test("the picture mark: a small piece is read by the lattice for cuts; a turned copy and one of less contrast by the light", async () => {
  const key = await derivePictureKey("test-key-0123456789abcdef");
  const plain = page(640, 480);
  const marked: RgbaImage = { data: plain.data.slice(), width: plain.width, height: plain.height };
  embedPictureMark(marked, key);
  // Paper white gets its one level of room and the grain, and nothing from the light: no patch of it is darker than the rest.
  let lowest = 255;
  for (let y = 250; y < 470 - 16; y += 16) for (let x = 530; x < 640 - 16; x += 16) {
    let sum = 0;
    for (let v = 0; v < 16; v++) for (let u = 0; u < 16; u++) sum += marked.data[4 * ((y + v) * 640 + x + u) + 1]!;
    lowest = Math.min(lowest, sum / 256);
  }
  assert(lowest > 253.5, `white paper keeps its white (the darkest patch of it is ${lowest.toFixed(2)})`);
  // Flat colour is moved by a part of a level at most, and slowly: no patch of a flat panel is a level and a half off.
  let most = 0;
  for (let y = 60; y < 460 - 16; y += 16) for (const x of [154, 170]) {
    let sum = 0;
    for (let v = 0; v < 16; v++) for (let u = 0; u < 16; u++) sum += marked.data[4 * ((y + v) * 640 + x + u) + 1]! - plain.data[4 * ((y + v) * 640 + x + u) + 1]!;
    most = Math.max(most, Math.abs(sum / 256));
  }
  assert(most < 1.5, `a flat panel keeps its colour (the patch moved most is ${most.toFixed(2)} levels off)`);
  // A piece of a busy picture at a quarter of the size: no frame, and the grain is gone. (A page of flat
  // colour hides too little light for this; its pieces are read by the grain, at the size they were cut.)
  const busy = picture(640, 480);
  const busyMarked: RgbaImage = { data: busy.data.slice(), width: busy.width, height: busy.height };
  embedPictureMark(busyMarked, key);
  const cut = detectPictureMark(blockMeans(piece(busyMarked, 70, 38, 480, 360), 4), key);
  assert(cut.detected && cut.layers.cuts?.detected, `a piece at a quarter of the size is read by the lattice for cuts (${cut.layers.cuts?.score.toFixed(1)}; tile ${cut.layers.tile.score.toFixed(1)})`);
  assert.equal(cut.bound, false);
  assert.equal(detectPictureMark(blockMeans(piece(busy, 70, 38, 480, 360), 4), key).detected, false);
  const whole = detectPictureMark(piece(marked, 70, 38, 480, 360), key);
  assert(whole.detected && !whole.bound, `a piece of the page at its own size is read by the grain (${whole.layers.tile.score.toFixed(1)})`);
  // Half size and turned by 7 degrees: set upright by its own lines, read and bound by the light.
  const turned = detectPictureMark(turnedBy(blockMeans(marked, 2), 7), key);
  assert(turned.detected && turned.bound && turned.layers.light.detected, `a small turned copy is read by the light (${turned.layers.light.score.toFixed(1)})`);
  assert(Math.abs(Math.abs(turned.rotation ?? 0) - 7) < 0.3, `and its turn is told (${turned.rotation})`);
  // Less contrast: every cell is off its lattice until the brightness is scaled back.
  const flat = blockMeans(marked, 2);
  for (let p = 0; p < flat.data.length; p += 4) for (let c = 0; c < 3; c++) flat.data[p + c] = Math.round(flat.data[p + c]! * 0.88 + 14);
  const faded = detectPictureMark(flat, key);
  assert(faded.detected && faded.bound, `a copy of less contrast is read (${faded.layers.light.score.toFixed(1)})`);
});

test("the tile at an offset: the compiled kernel and the script still write the very same pixels", async () => {
  const key = await derivePixelKey("test-key-0123456789abcdef");
  const inScript = picture(301, 203);
  const inKernel: RgbaImage = { data: inScript.data.slice(), width: inScript.width, height: inScript.height };
  __internals.embedInScript(inScript, key, { offset: [37, 91.5] });
  const done = __internals.embedInKernel(inKernel, key, { offset: [37, 91.5] });
  if (done) assert.deepEqual(inKernel.data, inScript.data);
});

test("the compiled kernel and the script write the very same sound", async () => {
  const key = await deriveAudioKey("test-key-0123456789abcdef");
  assert(soundKernel(), "this runtime compiles the kernel");
  // Frames of 512, 1024 and 2048 samples, silence at the start and in the middle, and an end inside a frame.
  for (const rate of [16_000, 22_050, 44_100, 48_000]) {
    const plain = sound(3.03, rate);
    plain.fill(0, 0, Math.round(0.4 * rate));
    plain.fill(0, 2 * rate, Math.round(2.4 * rate));
    for (const options of [{}, { balance: false }, { strength: 2 }]) {
      const inScript = plain.slice();
      const inKernel = plain.slice();
      const a = embedAudioMark(inScript, rate, key, { ...options, script: true });
      const b = embedAudioMark(inKernel, rate, key, options);
      assert.equal(b.snr, a.snr, `${rate} Hz: the same change`);
      let differ = 0;
      for (let i = 0; i < plain.length; i++) if (inScript[i] !== inKernel[i]) differ++;
      assert.equal(differ, 0, `${rate} Hz: samples that differ`);
    }
  }
});

test("the compiled transform gives the numbers of the script", () => {
  for (const n of [2, 4, 8, 512, 1024, 2048, 32_768]) {
    for (const inverse of [false, true]) {
      const inScript = Float64Array.from({ length: 2 * n }, () => random() - 0.5);
      const inKernel = inScript.slice();
      const scratch = new Float64Array(2 * n);
      fft(inScript, n, inverse, scratch);
      soundFft(inKernel, n, inverse, scratch);
      let differ = 0;
      for (let i = 0; i < 2 * n; i++) if (inScript[i] !== inKernel[i]) differ++;
      assert.equal(differ, 0, `${n} values, inverse ${inverse}`);
    }
  }
});

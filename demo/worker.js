// Marks and reads pictures off the main thread, with the library as it was built.
import { derivePixelKey, detectPixelMark, embedPixelMark } from "./lib/image/index.js";

const keys = new Map();
const keyFor = async (secret) => {
  if (!keys.has(secret)) keys.set(secret, derivePixelKey(secret));
  return keys.get(secret);
};

self.onmessage = async (event) => {
  const { id, op, width, height, buffer, secret } = event.data;
  try {
    const key = await keyFor(secret);
    const image = { data: new Uint8ClampedArray(buffer), width, height };
    const started = performance.now();
    if (op === "mark") {
      const { psnr } = embedPixelMark(image, key);
      self.postMessage({ id, buffer, psnr, ms: performance.now() - started }, [buffer]);
    } else {
      const found = detectPixelMark(image, key);
      self.postMessage({ id, detected: found.detected, score: found.score, cut: found.cut, ms: performance.now() - started });
    }
  } catch (error) {
    self.postMessage({ id, error: String(error?.message ?? error) });
  }
};

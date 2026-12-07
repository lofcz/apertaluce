// Marks and reads pictures off the main thread, with the library as it was built.
import { derivePictureKey, detectPictureMark, embedPictureMark } from "./lib/image/index.js";

const keys = new Map();
const keyFor = (secret) => {
  if (!keys.has(secret)) keys.set(secret, derivePictureKey(secret));
  return keys.get(secret);
};
const layer = (read) => (read ? { detected: read.detected, score: read.score, cut: read.cut, bound: read.bound } : null);

self.onmessage = async (event) => {
  const { id, op, width, height, buffer, secret } = event.data;
  try {
    const key = await keyFor(secret);
    const image = { data: new Uint8ClampedArray(buffer), width, height };
    if (op === "mark") {
      const before = image.data.slice();
      const started = performance.now();
      const { psnr } = embedPictureMark(image, key);
      const ms = performance.now() - started;
      // How many pixels the mark moved, and the farthest any channel went.
      const after = image.data;
      let differ = 0;
      let worst = 0;
      for (let p = 0; p < after.length; p += 4) {
        const r = Math.abs(after[p] - before[p]);
        const g = Math.abs(after[p + 1] - before[p + 1]);
        const b = Math.abs(after[p + 2] - before[p + 2]);
        const most = r > g ? (r > b ? r : b) : g > b ? g : b;
        if (most) differ++;
        if (most > worst) worst = most;
      }
      self.postMessage({ id, buffer, psnr, differ, worst, ms }, [buffer]);
    } else {
      const started = performance.now();
      const found = detectPictureMark(image, key);
      self.postMessage({
        id,
        detected: found.detected,
        bound: found.bound,
        score: found.score,
        cut: found.cut,
        together: found.together,
        rotation: found.rotation,
        mirrored: found.mirrored,
        layers: { light: layer(found.layers.light), cuts: layer(found.layers.cuts), tile: layer(found.layers.tile) },
        ms: performance.now() - started,
      });
    }
  } catch (error) {
    self.postMessage({ id, error: String(error?.message ?? error) });
  }
};

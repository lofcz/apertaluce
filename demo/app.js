// The page: marks a picture in a worker with the library, shows the original and the marked
// copy over each other, and reads the mark back from copies the browser itself re-saves.
const el = (id) => document.getElementById(id);
const well = el("well");
const sheet = el("sheet");
const canvases = { original: el("original"), marked: el("marked"), difference: el("difference") };
const divider = el("divider");
const busy = el("busy");
const slider = el("slider");

const SAMPLES = [
  { name: "cartoon", says: "A cartoon: flat colour and outlines" },
  { name: "diagram", says: "A diagram with lettering" },
  { name: "photograph", says: "A photograph-like picture of a classroom" },
  { name: "street", says: "A photograph-like picture of a street in the rain" },
  { name: "painting", says: "A painted desk full of small things" },
];
const LARGEST = 4_000_000;

const state = {
  mode: "swipe",
  zoom: "fit",
  onion: 100,
  swipe: 100,
  amplified: 16,
  hold: false,
  secret: el("key").value,
  name: "",
  note: "",
  original: null,
  marked: null,
  run: 0,
  swept: false,
};

// ── The worker ───────────────────────────────────────────────────────────────
let worker = null;
let nextCall = 1;
const calls = new Map();
function freshWorker() {
  worker?.terminate();
  calls.clear();
  worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
  worker.onmessage = (event) => {
    const done = calls.get(event.data.id);
    calls.delete(event.data.id);
    done?.(event.data);
  };
  // The worker's script, or one of the library's files it imports, did not load or did not run.
  const mine = worker;
  worker.onerror = (event) => {
    event.preventDefault?.();
    if (worker !== mine) return;
    const failed = [...calls.values()];
    calls.clear();
    for (const done of failed) done({ error: LIBRARY_STOPPED });
  };
}
const LIBRARY_STOPPED = "the library did not load. If a content blocker is on, it may have stopped one of this page's scripts; allow them for this page and reload.";
const ask = (message, transfer) =>
  new Promise((resolve, reject) => {
    const id = nextCall++;
    calls.set(id, (answer) => (answer.error ? reject(new Error(answer.error)) : resolve(answer)));
    worker.postMessage({ ...message, id }, transfer);
  });

// ── Pixels in and out of canvases ────────────────────────────────────────────
function canvasOf(width, height) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}
function pixelsOf(canvas) {
  const got = canvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, canvas.width, canvas.height);
  return { data: got.data, width: canvas.width, height: canvas.height };
}
function paint(canvas, data, width, height) {
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d").putImageData(new ImageData(data, width, height), 0, 0);
}
/** A canvas of the given size on white paper, drawn on by "draw". */
function drawn(width, height, draw) {
  const canvas = canvasOf(Math.round(width), Math.round(height));
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  draw(ctx, canvas);
  return canvas;
}
/** The canvas as the browser saves it and opens it again. */
async function saved(canvas, type, quality) {
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, type, quality));
  const bitmap = await createImageBitmap(blob);
  const back = canvasOf(bitmap.width, bitmap.height);
  back.getContext("2d").drawImage(bitmap, 0, 0);
  bitmap.close();
  return back;
}
const reduced = (source, k) => drawn(source.width * k, source.height * k, (ctx, c) => ctx.drawImage(source, 0, 0, c.width, c.height));
function turned(source, degrees, k, mirrored) {
  const angle = (degrees * Math.PI) / 180;
  const w = source.width * k;
  const h = source.height * k;
  const width = Math.abs(w * Math.cos(angle)) + Math.abs(h * Math.sin(angle));
  const height = Math.abs(w * Math.sin(angle)) + Math.abs(h * Math.cos(angle));
  return drawn(width, height, (ctx, c) => {
    ctx.translate(c.width / 2, c.height / 2);
    ctx.rotate(angle);
    if (mirrored) ctx.scale(-1, 1);
    ctx.drawImage(source, -w / 2, -h / 2, w, h);
  });
}
/** A screenshot of a page that shows the picture at two thirds of its size, off the corner. */
function inPage(source) {
  const w = Math.round(source.width * 0.66);
  const h = Math.round(source.height * 0.66);
  return drawn(Math.max(1440, w + 420), Math.max(900, h + 300), (ctx, c) => {
    ctx.fillStyle = "#f4f4f2";
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.fillStyle = "#22262b";
    ctx.fillRect(0, 0, c.width, 56);
    ctx.fillStyle = "#d9d9d6";
    for (let i = 0; i < 9; i++) ctx.fillRect(40, 110 + 44 * i, 150 + ((i * 53) % 70), 14);
    ctx.fillStyle = "#b9b9b6";
    ctx.fillRect(293, 96, 420, 18);
    ctx.drawImage(source, 293, 137, w, h);
  });
}

// ── The copies the mark is read from ─────────────────────────────────────────
const COPIES = [
  { says: "As it is", make: (m) => m },
  { says: "Saved as JPEG 75", make: (m) => saved(m, "image/jpeg", 0.75) },
  { says: "Half the size, JPEG 80", make: (m) => saved(reduced(m, 0.5), "image/jpeg", 0.8) },
  { says: "A quarter cut out", make: (m) => drawn(m.width / 2, m.height / 2, (ctx) => ctx.drawImage(m, -Math.round(m.width * 0.31), -Math.round(m.height * 0.27))) },
  { says: "In a screenshot, at two thirds", make: (m) => inPage(m) },
  { says: "Turned 7°, at 0.7, JPEG 75", make: (m) => saved(turned(m, 7, 0.7, false), "image/jpeg", 0.75) },
  { says: "Mirrored, turned 33°", make: (m) => turned(m, 33, 1, true) },
  { says: "Thumbnail of 256 px, JPEG 80", make: (m) => saved(reduced(m, 256 / Math.max(m.width, m.height)), "image/jpeg", 0.8) },
];
const SILENT = [
  { says: "The original, read with this key", from: "original", other: false },
  { says: "The marked copy, read with another key", from: "marked", other: true },
];

const make = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};
/** One reading waiting to come in: as a cell of the strip (with room for the copy itself) or as a line. */
function waiting(list, items, cell) {
  list.replaceChildren(
    ...items.map((item) => {
      const li = make("li");
      li.dataset.state = "waiting";
      const said = make("span", "said");
      if (cell) {
        const thumb = make("div", "thumb");
        thumb.append(make("canvas"));
        said.append(make("i", "dot"), make("span", "word", "reading"));
        li.append(thumb, make("div", "says", item.says), said, make("small"));
      } else {
        said.append(make("span", "word", "reading"), make("small"));
        li.append(make("i", "dot"), make("span", "says", item.says), said);
      }
      return li;
    }),
  );
  return [...list.children];
}
function reading(li, word, stateName, found) {
  li.dataset.state = stateName;
  li.querySelector(".word").textContent = word;
  // The score of this copy, and the score the library asks of it.
  if (found) li.querySelector("small").textContent = found.score.toFixed(1) + ", needs " + found.cut.toFixed(1);
}
/** The copy itself, small, in its cell. */
function thumbnail(li, copy) {
  const canvas = li.querySelector("canvas");
  const k = Math.min(1, 168 / copy.height);
  canvas.width = Math.max(1, Math.round(copy.width * k));
  canvas.height = Math.max(1, Math.round(copy.height * k));
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(copy, 0, 0, canvas.width, canvas.height);
}

async function readCopies(run) {
  const { width, height } = state.original;
  const markedCanvas = canvasOf(width, height);
  markedCanvas.getContext("2d").putImageData(new ImageData(state.marked.slice(), width, height), 0, 0);
  const cells = waiting(el("copies"), COPIES, true);
  const lines = waiting(el("silent-checks"), SILENT, false);
  const read = async (image, secret) => {
    const data = image.data.slice();
    return ask({ op: "read", width: image.width, height: image.height, buffer: data.buffer, secret }, [data.buffer]);
  };
  for (let i = 0; i < COPIES.length; i++) {
    try {
      const copy = await COPIES[i].make(markedCanvas);
      if (run !== state.run) return;
      thumbnail(cells[i], copy);
      const found = await read(pixelsOf(copy), state.secret);
      if (run !== state.run) return;
      reading(cells[i], found.detected ? "found" : "not found", found.detected ? "found" : "missed", found);
    } catch (error) {
      if (run !== state.run) return;
      reading(cells[i], "could not be read", "missed");
    }
  }
  for (let i = 0; i < SILENT.length; i++) {
    const from = SILENT[i].from === "original" ? state.original : { data: state.marked, width, height };
    try {
      const found = await read(from, SILENT[i].other ? state.secret + " / another" : state.secret);
      if (run !== state.run) return;
      reading(lines[i], found.detected ? "found, and should not be" : "silent", found.detected ? "wrong" : "found", found);
    } catch (error) {
      if (run !== state.run) return;
      reading(lines[i], "could not be read", "missed");
    }
  }
}

// ── Marking ──────────────────────────────────────────────────────────────────
async function mark() {
  const run = ++state.run;
  const { width, height, data } = state.original;
  freshWorker();
  busy.hidden = false;
  busy.textContent = "Marking the picture";
  waiting(el("copies"), COPIES, true);
  waiting(el("silent-checks"), SILENT, false);
  let made;
  try {
    const copy = data.slice();
    made = await ask({ op: "mark", width, height, buffer: copy.buffer, secret: state.secret }, [copy.buffer]);
  } catch (error) {
    if (run !== state.run) return;
    busy.textContent = "This picture could not be marked: " + error.message;
    for (const li of document.querySelectorAll('li[data-state="waiting"]')) reading(li, "not read", "missed");
    return;
  }
  if (run !== state.run) return;
  state.marked = new Uint8ClampedArray(made.buffer);
  paint(canvases.marked, state.marked, width, height);
  let differ = 0;
  let worst = 0;
  const marked = state.marked;
  for (let p = 0; p < data.length; p += 4) {
    const r = Math.abs(marked[p] - data[p]);
    const g = Math.abs(marked[p + 1] - data[p + 1]);
    const b = Math.abs(marked[p + 2] - data[p + 2]);
    const most = r > g ? (r > b ? r : b) : g > b ? g : b;
    if (most) differ++;
    if (most > worst) worst = most;
  }
  el("changed").textContent = Math.round((100 * differ) / (width * height)) + " %";
  el("worst").textContent = String(worst);
  el("psnr").textContent = Number.isFinite(made.psnr) ? made.psnr.toFixed(1) + " dB" : "no change";
  el("took").textContent = Math.max(1, Math.round(made.ms)) + " ms";
  busy.hidden = true;
  paintDifference();
  show();
  if (!state.swept) {
    state.swept = true;
    sweep();
  }
  readCopies(run);
}

/** Once, on the first picture: the marked copy comes in from the right, up to the middle. */
function sweep() {
  if (state.mode !== "swipe") return;
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
    state.swipe = 50;
    syncSlider();
    show();
    return;
  }
  const started = performance.now();
  const step = (now) => {
    const t = Math.min(1, (now - started) / 1100);
    if (state.mode !== "swipe" || state.touched) return;
    state.swipe = 100 - 50 * (1 - Math.pow(1 - t, 3));
    syncSlider();
    show();
    if (t < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// ── Showing ──────────────────────────────────────────────────────────────────
function paintDifference() {
  if (state.mode !== "difference" || !state.marked) return;
  const { width, height, data } = state.original;
  const marked = state.marked;
  const out = new Uint8ClampedArray(data.length);
  const by = state.amplified;
  for (let p = 0; p < data.length; p += 4) {
    const v = 128 + by * (marked[p + 1] - data[p + 1]);
    out[p] = out[p + 1] = out[p + 2] = v;
    out[p + 3] = 255;
  }
  paint(canvases.difference, out, width, height);
}

function show() {
  const { mode, hold } = state;
  const alone = hold || !state.marked;
  canvases.marked.style.display = alone || mode === "difference" ? "none" : "block";
  canvases.marked.style.opacity = mode === "onion" ? String(state.onion / 100) : "1";
  canvases.marked.style.clipPath = mode === "swipe" ? "inset(0 0 0 " + state.swipe + "%)" : "none";
  canvases.difference.style.display = !alone && mode === "difference" ? "block" : "none";
  divider.style.display = !alone && mode === "swipe" ? "block" : "none";
  divider.style.left = state.swipe + "%";
  sheet.classList.toggle("is-swipe", mode === "swipe");
  caption();
}

const SLIDER = {
  onion: { min: 0, max: 100, step: 1, label: "How much of the marked copy shows", value: () => state.onion, set: (v) => (state.onion = v), out: (v) => Math.round(v) + " %", hint: "The marked copy lies on top of the original. Move the slider to fade between them, or hold the picture to see the original alone." },
  swipe: { min: 0, max: 100, step: 0.5, label: "Where the line stands", value: () => state.swipe, set: (v) => (state.swipe = v), out: (v) => Math.round(v) + " %", hint: "The original is left of the line, the marked copy right of it. Drag across the picture." },
  difference: { min: 1, max: 48, step: 1, label: "Multiplied by", value: () => state.amplified, set: (v) => (state.amplified = v), out: (v) => "× " + v, hint: "Mid grey is a pixel the mark left as it was. Lighter is where it added, darker where it took away. Unmultiplied, most of it is one level of 255." },
};
function syncSlider() {
  const s = SLIDER[state.mode];
  slider.min = s.min;
  slider.max = s.max;
  slider.step = s.step;
  slider.value = s.value();
  el("sliderLabel").textContent = s.label;
  el("sliderOut").textContent = s.out(s.value());
  el("hint").textContent = s.hint;
}
function pressed(group, attribute, value) {
  for (const button of group.querySelectorAll("button")) button.setAttribute("aria-pressed", String(button.dataset[attribute] === value));
}

let scale = 1;
const stacked = matchMedia("(max-width: 60rem)");
function layout() {
  if (!state.original) return;
  const { width, height } = state.original;
  const style = getComputedStyle(well);
  const padX = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
  const padY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
  const ratio = window.devicePixelRatio || 1;
  // 1:1 is one pixel of the picture on one pixel of the screen.
  // Side by side the well has a height of its own; stacked, it takes the picture's, up to most of the screen.
  const room = stacked.matches ? 0.7 * window.innerHeight : well.clientHeight - padY;
  scale = state.zoom === "fit" ? Math.min((well.clientWidth - padX) / width, room / height, 1 / ratio) : Number(state.zoom) / ratio;
  sheet.style.width = Math.round(width * scale) + "px";
  sheet.style.height = Math.round(height * scale) + "px";
  sheet.classList.toggle("is-sharp", scale * ratio >= 1);
  caption();
}
function caption() {
  if (!state.original) return;
  const { width, height } = state.original;
  const parts = [["b", state.name], ["span", width + " × " + height + " px"]];
  if (state.note) parts.push(["span", state.note]);
  const shown = Math.round(scale * (window.devicePixelRatio || 1) * 100);
  parts.push(["span", shown === 100 ? "every pixel on one pixel of the screen" : "shown at " + shown + " %"]);
  if (state.mode !== "swipe") parts.push(["span", "hold the picture, or Space, for the original alone"]);
  el("caption").replaceChildren(
    ...parts.map(([tag, text]) => {
      const node = document.createElement(tag);
      node.textContent = text;
      return node;
    }),
  );
}

// ── Opening a picture ────────────────────────────────────────────────────────
async function open(source, name) {
  const run = ++state.run;
  busy.hidden = false;
  busy.textContent = "Opening the picture";
  let bitmap;
  try {
    const blob = typeof source === "string" ? await (await fetch(source)).blob() : source;
    bitmap = await createImageBitmap(blob, { colorSpaceConversion: "none" });
  } catch (error) {
    if (run === state.run) busy.textContent = "This browser cannot open that file as a picture. Try a PNG, a JPEG or a WebP.";
    return;
  }
  if (run !== state.run) return;
  const k = Math.min(1, Math.sqrt(LARGEST / (bitmap.width * bitmap.height)));
  const canvas = drawn(bitmap.width * k, bitmap.height * k, (ctx, c) => ctx.drawImage(bitmap, 0, 0, c.width, c.height));
  state.note = k < 1 ? "reduced from " + bitmap.width + " × " + bitmap.height + " for this page" : "";
  bitmap.close();
  const got = pixelsOf(canvas);
  state.original = got;
  state.marked = null;
  state.name = name;
  paint(canvases.original, got.data, got.width, got.height);
  for (const id of ["changed", "worst", "psnr", "took"]) el(id).textContent = "";
  layout();
  show();
  await mark();
}

function thumbs() {
  const holder = el("thumbs");
  for (const sample of SAMPLES) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.name = sample.name;
    button.setAttribute("aria-label", sample.says);
    button.title = sample.says;
    const img = document.createElement("img");
    img.src = "pictures/" + sample.name + ".thumb.webp";
    img.alt = "";
    button.append(img);
    button.addEventListener("click", () => choose(sample.name));
    holder.append(button);
  }
  const own = document.createElement("button");
  own.type = "button";
  own.className = "own";
  own.textContent = "Open your own";
  own.addEventListener("click", () => el("file").click());
  holder.append(own);
}
function choose(name) {
  for (const button of el("thumbs").querySelectorAll("button")) button.setAttribute("aria-pressed", String(button.dataset.name === name));
  open("pictures/" + name + ".webp", name);
}
function own(file) {
  if (!file) return;
  for (const button of el("thumbs").querySelectorAll("button")) button.setAttribute("aria-pressed", String(button.classList.contains("own")));
  open(file, file.name.replace(/\.[a-z0-9]+$/i, ""));
}

// ── What the hand does ───────────────────────────────────────────────────────
function setMode(mode) {
  state.mode = mode;
  state.touched = true;
  if (mode === "swipe" && state.swipe > 99) state.swipe = 50;
  pressed(el("modes"), "mode", mode);
  syncSlider();
  paintDifference();
  show();
}
el("modes").addEventListener("click", (event) => {
  const mode = event.target.closest("button")?.dataset.mode;
  if (mode) setMode(mode);
});
el("zooms").addEventListener("click", (event) => {
  const zoom = event.target.closest("button")?.dataset.zoom;
  if (!zoom) return;
  state.zoom = zoom;
  pressed(el("zooms"), "zoom", zoom);
  layout();
});
slider.addEventListener("input", () => {
  const s = SLIDER[state.mode];
  state.touched = true;
  s.set(Number(slider.value));
  el("sliderOut").textContent = s.out(s.value());
  if (state.mode === "difference") paintDifference();
  show();
});

let dragging = false;
const lineTo = (event) => {
  const box = sheet.getBoundingClientRect();
  state.swipe = Math.max(0, Math.min(100, (100 * (event.clientX - box.left)) / box.width));
  state.touched = true;
  syncSlider();
  show();
};
sheet.addEventListener("pointerdown", (event) => {
  if (event.button) return;
  if (state.mode === "swipe") {
    dragging = true;
    sheet.setPointerCapture(event.pointerId);
    lineTo(event);
  } else {
    state.hold = true;
    show();
  }
});
sheet.addEventListener("pointermove", (event) => {
  if (dragging) lineTo(event);
});
const release = () => {
  dragging = false;
  if (state.hold) {
    state.hold = false;
    show();
  }
};
sheet.addEventListener("pointerup", release);
sheet.addEventListener("pointercancel", release);
sheet.addEventListener("pointerleave", () => {
  if (!dragging) release();
});
sheet.addEventListener("contextmenu", (event) => event.preventDefault());

const typing = (target) => target instanceof HTMLElement && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "BUTTON");
addEventListener("keydown", (event) => {
  if (event.code !== "Space" || typing(event.target) || event.repeat) return;
  event.preventDefault();
  state.hold = true;
  show();
});
addEventListener("keyup", (event) => {
  if (event.code !== "Space" || !state.hold) return;
  state.hold = false;
  show();
});

el("file").addEventListener("change", (event) => {
  own(event.target.files?.[0]);
  event.target.value = "";
});
addEventListener("dragover", (event) => {
  event.preventDefault();
  well.classList.add("is-over");
});
addEventListener("dragleave", (event) => {
  if (!event.relatedTarget) well.classList.remove("is-over");
});
addEventListener("drop", (event) => {
  event.preventDefault();
  well.classList.remove("is-over");
  own(event.dataTransfer?.files?.[0]);
});

let keyTimer = 0;
el("key").addEventListener("input", () => {
  clearTimeout(keyTimer);
  keyTimer = setTimeout(() => {
    const secret = el("key").value;
    if (!secret) {
      el("key").focus();
      return;
    }
    state.secret = secret;
    if (state.original) mark();
  }, 450);
});

new ResizeObserver(layout).observe(well);
stacked.addEventListener("change", layout);
matchMedia("(resolution: " + (window.devicePixelRatio || 1) + "dppx)").addEventListener?.("change", layout);

thumbs();
pressed(el("modes"), "mode", state.mode);
pressed(el("zooms"), "zoom", state.zoom);
syncSlider();
choose("cartoon");

// The page: marks pictures in workers with the library, shows the original and the marked copy
// over each other, reads the mark back from copies the browser itself re-saves and from copies
// changed by hand in an editor, and looks for the mark in any picture dropped on it.
const el = (id) => document.getElementById(id);
const main = el("main");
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
const EXTENSION = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
const TAB_SAYS = {
  mark: "Each picture is marked with the key and laid over its original.",
  check: "Each picture is read with the key. Nothing is known about it beforehand.",
};

const state = {
  tab: "mark",
  mode: "swipe",
  zoom: "fit",
  onion: 100,
  swipe: 100,
  amplified: 16,
  hold: false,
  secret: el("key").value,
  current: null,
  entries: [],
  note: "",
  original: null,
  marked: null,
  run: 0,
  swept: false,
};
/** The pictures of the tray: the samples, then the visitor's own. */
const items = SAMPLES.map((sample) => ({
  name: sample.name,
  says: sample.says,
  sample: true,
  thumb: "pictures/" + sample.name + ".thumb.webp",
  status: "idle",
  made: null,
  custom: [],
  changes: 0,
}));
/** The pictures the mark is looked for in. */
let checks = [];

// ── The workers ──────────────────────────────────────────────────────────────
// A few of them, and one line of jobs: what the visitor is looking at goes first, a job is put
// together (its picture opened) only when a worker is free for it, and one whose answer nobody
// waits for any more is dropped unrun.
const POOL = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1));
const STALE = new Error("no longer asked for");
const LIBRARY_STOPPED = "the library did not load. If a content blocker is on, it may have stopped one of this page's scripts; allow them for this page and reload.";
let slots = [];
let queue = [];
let nextCall = 1;
let stopped = 0;
function spawn() {
  const slot = { worker: new Worker(new URL("./worker.js", import.meta.url), { type: "module" }), job: null };
  slot.worker.onmessage = (event) => {
    const job = slot.job;
    if (!job || event.data.id !== job.id) return;
    slot.job = null;
    stopped = 0;
    if (event.data.error) job.reject(new Error(event.data.error));
    else job.resolve(event.data);
    pump();
  };
  // The worker's script, or one of the library's files it imports, did not load or did not run.
  slot.worker.onerror = (event) => {
    event.preventDefault?.();
    const at = slots.indexOf(slot);
    if (at < 0) return;
    slot.worker.terminate();
    const failed = slot.job ? [slot.job] : [];
    if (++stopped >= POOL) failed.push(...queue.splice(0));
    else slots[at] = spawn();
    for (const job of failed) job.reject(new Error(LIBRARY_STOPPED));
    pump();
  };
  return slot;
}
/** New workers; whatever was asked of the old ones is no longer asked for. */
function freshPool() {
  for (const slot of slots) slot.worker.terminate();
  const dropped = [...slots.map((slot) => slot.job), ...queue].filter(Boolean);
  slots = [];
  queue = [];
  stopped = 0;
  for (let i = 0; i < POOL; i++) slots.push(spawn());
  for (const job of dropped) job.reject(STALE);
}
/** "make" gives the message and what goes with it, when a worker is free; "job" may carry priority and valid(). */
/** With ?timing in the address, what each job waited and took is kept in window.timings. */
const timings = new URLSearchParams(location.search).has("timing") ? (window.timings = []) : null;
function ask(make, job = {}) {
  if (timings) {
    const asked = performance.now(), inner = make;
    let sent = 0;
    make = async () => { const begun = performance.now(); const out = await inner(); sent = performance.now(); timings.push({ op: out.message.op ?? "read", asked: Math.round(asked), waited: Math.round(begun - asked), made: Math.round(sent - begun) }); return out; };
    const at = timings;
    return askOf(make, job).then((out) => { at.push({ done: Math.round(performance.now()), since: Math.round(performance.now() - sent), inWorker: Math.round(out.ms ?? 0) }); return out; });
  }
  return askOf(make, job);
}
function askOf(make, job = {}) {
  return new Promise((resolve, reject) => {
    if (stopped >= POOL) return reject(new Error(LIBRARY_STOPPED));
    Object.assign(job, { id: nextCall++, make, resolve, reject });
    job.priority ??= 1;
    queue.push(job);
    pump();
  });
}
function pump() {
  for (const slot of slots) {
    if (slot.job) continue;
    let job = null;
    while (queue.length && !job) {
      let at = 0;
      for (let i = 1; i < queue.length; i++) if (queue[i].priority > queue[at].priority) at = i;
      const next = queue.splice(at, 1)[0];
      if (next.valid && !next.valid()) next.reject(STALE);
      else job = next;
    }
    if (!job) return;
    slot.job = job;
    Promise.resolve()
      .then(job.make)
      .then(
        ({ message, transfer }) => {
          if (slot.job === job && slots.includes(slot)) slot.worker.postMessage({ ...message, id: job.id }, transfer);
        },
        (error) => {
          if (slot.job === job) slot.job = null;
          job.reject(error);
          pump();
        },
      );
  }
}
const readMessage = (pixels, secret) => ({ message: { op: "read", width: pixels.width, height: pixels.height, buffer: pixels.data.buffer, secret }, transfer: [pixels.data.buffer] });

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
  const canvas = canvasOf(Math.max(1, Math.round(width)), Math.max(1, Math.round(height)));
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  draw(ctx, canvas);
  return canvas;
}
const blobOf = (canvas, type = "image/png", quality) =>
  new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("the browser could not save the picture"))), type, quality));
/** A file as a canvas, reduced if it is larger than this page works on. */
async function opened(blob) {
  const bitmap = await createImageBitmap(blob, { colorSpaceConversion: "none" });
  const k = Math.min(1, Math.sqrt(LARGEST / (bitmap.width * bitmap.height)));
  const canvas = drawn(bitmap.width * k, bitmap.height * k, (ctx, c) => ctx.drawImage(bitmap, 0, 0, c.width, c.height));
  const note = k < 1 ? "reduced from " + bitmap.width + " × " + bitmap.height + " for this page" : "";
  bitmap.close();
  return { canvas, note };
}
/** The canvas as the browser saves it and opens it again. */
async function saved(canvas, type, quality) {
  const bitmap = await createImageBitmap(await blobOf(canvas, type, quality));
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

// ── Files out ────────────────────────────────────────────────────────────────
function download(blob, name) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 20_000);
}
const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const CRC = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
function crc32(bytes) {
  let c = ~0;
  for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return ~c >>> 0;
}
/** A zip archive of files that are stored as they are (they are PNG, and packed already). */
function zip(files) {
  const encoder = new TextEncoder();
  const now = new Date();
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const parts = [];
  const directory = [];
  let offset = 0;
  for (const file of files) {
    const name = encoder.encode(file.name);
    const crc = crc32(file.bytes);
    const size = file.bytes.length;
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // names in UTF-8
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, size, true);
    local.setUint32(22, size, true);
    local.setUint16(26, name.length, true);
    parts.push(local.buffer, name, file.bytes);
    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(4, 20, true);
    entry.setUint16(6, 20, true);
    entry.setUint16(8, 0x0800, true);
    entry.setUint16(12, time, true);
    entry.setUint16(14, date, true);
    entry.setUint32(16, crc, true);
    entry.setUint32(20, size, true);
    entry.setUint32(24, size, true);
    entry.setUint16(28, name.length, true);
    entry.setUint32(42, offset, true);
    directory.push(entry.buffer, name);
    offset += 30 + name.length + size;
  }
  let directorySize = 0;
  for (const part of directory) directorySize += part.byteLength;
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, directorySize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...directory, end.buffer], { type: "application/zip" });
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
const LAYERS = ["light", "cuts", "tile"];

const make = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};
/** The lattice for cuts is read only when the other two layers fail; unread, it comes back with a score of nothing. */
const wasRead = (read) => Boolean(read) && (read.detected || read.score > 0);
/** The layer that says most about a reading, and its score against the score it needs. */
function by(found) {
  let best = null;
  for (const name of LAYERS) {
    const read = found.layers[name];
    if (!wasRead(read)) continue;
    const over = read.score - read.cut;
    if (!best || (read.detected !== best.read.detected ? read.detected : over > best.over)) best = { name, read, over };
  }
  if (!best) return "";
  if (found.detected && !best.read.detected) return "by the layers together";
  return best.name + " " + best.read.score.toFixed(1) + ", needs " + best.read.cut.toFixed(1);
}
/** A cell of the strip: the copy itself, what was done to it, what the library says, and what can be done with it. */
function cell(entry) {
  const li = make("li", entry.custom ? "is-yours" : "");
  li.dataset.state = "waiting";
  const thumb = make("div", "thumb");
  thumb.append(make("canvas"));
  const said = make("span", "said");
  said.append(make("i", "dot"), make("span", "word", "reading"));
  const acts = make("div", "cell-acts");
  const save = make("button", "link", "save");
  save.type = "button";
  save.disabled = true;
  save.setAttribute("aria-label", "Save this copy: " + entry.says);
  save.addEventListener("click", async () => {
    if (!entry.canvas) return;
    const blob = entry.custom ? entry.custom.blob : await blobOf(entry.canvas);
    download(blob, state.current.name + "." + slug(entry.says) + "." + (EXTENSION[blob.type] ?? "png"));
  });
  const change = make("button", "link", "change");
  change.type = "button";
  change.disabled = true;
  change.setAttribute("aria-label", "Change this copy in the editor: " + entry.says);
  change.addEventListener("click", async () => {
    if (entry.canvas) edit(entry.custom ? entry.custom.blob : await blobOf(entry.canvas), entry.says);
  });
  acts.append(save, change);
  li.append(thumb, make("div", "says", entry.says), said, make("small"), acts);
  return li;
}
function line(item) {
  const li = make("li");
  li.dataset.state = "waiting";
  const said = make("span", "said");
  said.append(make("span", "word", "reading"), make("small"));
  li.append(make("i", "dot"), make("span", "says", item.says), said);
  return li;
}
function reading(li, word, stateName, found) {
  li.dataset.state = stateName;
  li.querySelector(".word").textContent = word;
  if (found) li.querySelector("small").textContent = by(found);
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
  for (const button of li.querySelectorAll(".cell-acts button")) button.disabled = false;
}
const copyVerdict = (found) => (found.detected ? [found.bound ? "found, bound" : "found", found.bound ? "bound" : "found"] : ["not found", "missed"]);

/** Makes the copy of one cell and has it read. */
/** Makes the copy and shows it; false when it could not be made or is no longer asked for. */
async function makeEntry(entry, run) {
  try {
    entry.canvas = entry.custom ? (await opened(entry.custom.blob)).canvas : await entry.make(state.markedCanvas);
    if (run !== state.run) return false;
    thumbnail(entry.li, entry.canvas);
    return true;
  } catch (error) {
    if (run === state.run) reading(entry.li, "could not be made", "missed");
    return false;
  }
}
const readEntry = async (entry, run) => (await makeEntry(entry, run)) && readMade(entry, run);
/** Has a copy that was made read by a worker, and says what was found. */
async function readMade(entry, run) {
  try {
    const secret = state.secret;
    const found = entry.custom?.found ?? (await ask(() => readMessage(pixelsOf(entry.canvas), secret), { priority: 2, valid: () => run === state.run }));
    if (run !== state.run) return;
    if (entry.custom) entry.custom.found = found;
    reading(entry.li, ...copyVerdict(found), found);
  } catch (error) {
    if (run === state.run && error !== STALE) reading(entry.li, "could not be read", "missed");
  }
}
function waitingStrip() {
  const item = state.current;
  state.entries = [...item.custom.map((custom) => ({ says: custom.says, custom })), ...COPIES.map((copy) => ({ says: copy.says, make: copy.make }))];
  for (const entry of state.entries) entry.li = cell(entry);
  el("copies").replaceChildren(...state.entries.map((entry) => entry.li));
  const lines = SILENT.map(line);
  el("silent-checks").replaceChildren(...lines);
  return lines;
}
async function readCopies(run, lines) {
  const { width, height } = state.original;
  state.markedCanvas = canvasOf(width, height);
  state.markedCanvas.getContext("2d").putImageData(new ImageData(state.marked.slice(), width, height), 0, 0);
  // Each copy is read as soon as it is made, by whichever worker is free; none waits for another.
  await Promise.all(state.entries.map(async (entry) => (await makeEntry(entry, run)) && readMade(entry, run)));
}
function readSilent(run, lines) {
  const { width, height } = state.original;
  SILENT.forEach(async (silent, i) => {
    const secret = silent.other ? state.secret + " / another" : state.secret;
    const from = silent.from === "original" ? state.original.data : state.marked;
    try {
      const found = await ask(() => readMessage({ data: from.slice(), width, height }, secret), { priority: 1, valid: () => run === state.run });
      if (run !== state.run) return;
      reading(lines[i], found.detected ? "found, and should not be" : "silent", found.detected ? "wrong" : "found", found);
    } catch (error) {
      if (run === state.run && error !== STALE) reading(lines[i], "could not be read", "missed");
    }
  });
}

// ── Marking ──────────────────────────────────────────────────────────────────
const sourceOf = async (item) => item.file ?? (await (await fetch("pictures/" + item.name + ".webp")).blob());
function setStatus(item, status) {
  item.status = status;
  if (item.button) item.button.dataset.status = status;
  trayActs();
}
/**
 * The marked copy of a picture of the tray, as a PNG and with what the mark changed: made once
 * for a key, in line behind whatever the visitor is looking at.
 */
function markedCopy(item, priority, pixels) {
  if (item.made) {
    item.made.job.priority = Math.max(item.made.job.priority, priority);
    return item.made.promise;
  }
  const secret = state.secret;
  const job = { priority, valid: () => secret === state.secret && items.includes(item) };
  let width = 0;
  let height = 0;
  setStatus(item, "marking");
  const promise = (async () => {
    const out = await ask(async () => {
      const from = pixels ?? pixelsOf((await opened(await sourceOf(item))).canvas);
      pixels = null;
      ({ width, height } = from);
      const copy = from.data.slice();
      return { message: { op: "mark", width, height, buffer: copy.buffer, secret }, transfer: [copy.buffer] };
    }, job);
    // The pixels are shown as they come; the PNG is made when it is first wanted (a download, the
    // editor, the zip), or once the picture is no longer the one looked at, and the pixels let go then.
    const made = { pixels: new Uint8ClampedArray(out.buffer), png: null, width, height, psnr: out.psnr, ms: out.ms, differ: out.differ, worst: out.worst };
    made.blob = () =>
      (made.png ??= (async () => {
        const canvas = canvasOf(width, height);
        paint(canvas, made.pixels, width, height);
        return blobOf(canvas);
      })());
    if (state.current !== item) await letGo(made);
    return made;
  })();
  const record = { job, promise };
  item.made = record;
  promise.then(
    () => {
      if (item.made === record) setStatus(item, "marked");
    },
    (error) => {
      if (item.made !== record) return;
      item.made = null;
      setStatus(item, error === STALE ? "idle" : "failed");
    },
  );
  return promise;
}

/** Keeps a marked copy as its PNG alone. */
async function letGo(made) {
  await made.blob();
  made.pixels = null;
}
/** Shows a picture of the tray: its original, and its marked copy as soon as there is one. */
async function select(item) {
  const run = ++state.run;
  const last = state.current;
  state.current = item;
  if (last && last !== item) last.made?.promise.then((made) => state.current !== last && letGo(made)).catch(() => {});
  for (const other of items) other.button?.setAttribute("aria-pressed", String(other === item));
  el("change").disabled = el("download").disabled = true;
  busy.hidden = false;
  busy.textContent = "Opening the picture";
  let from;
  try {
    from = await opened(await sourceOf(item));
  } catch (error) {
    if (run !== state.run) return;
    busy.textContent = "This browser cannot open that file as a picture. Try a PNG, a JPEG or a WebP.";
    setStatus(item, "failed");
    return;
  }
  if (run !== state.run) return;
  const got = pixelsOf(from.canvas);
  state.original = got;
  state.marked = null;
  state.note = from.note;
  paint(canvases.original, got.data, got.width, got.height);
  for (const id of ["changed", "worst", "psnr", "took"]) el(id).textContent = "";
  layout();
  show();
  busy.textContent = "Marking the picture";
  const lines = waitingStrip();
  let made;
  try {
    made = await markedCopy(item, 3, got);
    if (run !== state.run) return;
    state.marked = made.pixels ?? pixelsOf((await opened(await made.blob())).canvas).data;
  } catch (error) {
    if (run !== state.run || error === STALE) return;
    busy.textContent = "This picture could not be marked: " + error.message;
    for (const li of document.querySelectorAll('.copies li[data-state="waiting"], .checks li[data-state="waiting"]')) reading(li, "not read", "missed");
    return;
  }
  if (run !== state.run) return;
  paint(canvases.marked, state.marked, got.width, got.height);
  el("changed").textContent = Math.round((100 * made.differ) / (got.width * got.height)) + " %";
  el("worst").textContent = String(made.worst);
  el("psnr").textContent = Number.isFinite(made.psnr) ? made.psnr.toFixed(1) + " dB" : "no change";
  el("took").textContent = Math.max(1, Math.round(made.ms)) + " ms";
  busy.hidden = true;
  el("change").disabled = el("download").disabled = false;
  paintDifference();
  show();
  if (!state.swept) {
    state.swept = true;
    sweep();
  }
  readSilent(run, lines);
  readCopies(run, lines);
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
  difference: { min: 1, max: 48, step: 1, label: "Multiplied by", value: () => state.amplified, set: (v) => (state.amplified = v), out: (v) => "× " + v, hint: "Mid grey is a pixel the mark left as it was. Lighter is where it added, darker where it took away. White and black are moved by one level everywhere, to leave the mark room." },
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
  if (!state.original || state.tab !== "mark") return;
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
  if (!state.original || !state.current) return;
  const { width, height } = state.original;
  const parts = [["b", state.current.name], ["span", width + " × " + height + " px"]];
  if (state.note) parts.push(["span", state.note]);
  const shown = Math.round(scale * (window.devicePixelRatio || 1) * 100);
  parts.push(["span", shown === 100 ? "every pixel on one pixel of the screen" : "shown at " + shown + " %"]);
  if (state.mode !== "swipe") parts.push(["span", "hold the picture, or Space, for the original alone"]);
  el("caption").replaceChildren(...parts.map(([tag, text]) => make(tag, "", text)));
}

// ── The tray ─────────────────────────────────────────────────────────────────
const REGISTER = '<svg class="reg" viewBox="0 0 44 44" aria-hidden="true"><circle cx="22" cy="22" r="10"/><path d="M22 1v42M1 22h42"/></svg>';
const CROPS = '<i class="crop tl"></i><i class="crop tr"></i><i class="crop bl"></i><i class="crop br"></i>';
function tray() {
  const holder = el("thumbs");
  const nodes = items.map((item) => {
    if (!item.button) {
      const button = make("button");
      button.type = "button";
      button.setAttribute("aria-label", item.says);
      button.title = item.says;
      const img = document.createElement("img");
      img.src = item.thumb;
      img.alt = "";
      button.append(img);
      button.addEventListener("click", () => select(item));
      item.button = button;
    }
    item.button.dataset.status = item.status;
    item.button.setAttribute("aria-pressed", String(item === state.current));
    return item.button;
  });
  let zone = el("zone-mark");
  if (!zone) {
    zone = make("button", "zone zone-tray");
    zone.type = "button";
    zone.id = "zone-mark";
    zone.innerHTML = CROPS + REGISTER + '<strong class="zone-title">Add pictures</strong><span class="zone-says">Drop them anywhere on the page, choose files, or paste.</span>';
    zone.addEventListener("click", () => el("file-mark").click());
  }
  holder.replaceChildren(...nodes, zone);
  trayActs();
}
function trayActs() {
  const own = items.filter((item) => !item.sample).length;
  const made = items.filter((item) => item.made).length;
  el("remove-own").hidden = own === 0;
  el("download-all").hidden = made < 2;
  el("download-all").textContent = "Download all " + made + " marked copies as a zip";
  el("count-mark").textContent = own ? String(own) : "";
}
let ownCount = 0;
function addOwn(files) {
  const added = files.map((file) => ({
    name: file.name.replace(/\.[a-z0-9]+$/i, "") || "picture " + ++ownCount,
    says: file.name,
    sample: false,
    file,
    thumb: URL.createObjectURL(file),
    status: "idle",
    made: null,
    custom: [],
    changes: 0,
  }));
  if (!added.length) return;
  items.push(...added);
  tray();
  select(added[0]);
  // The rest are marked behind it, so that they can be downloaded together.
  for (const item of added.slice(1)) markedCopy(item, 0).catch(() => {});
}
el("remove-own").addEventListener("click", () => {
  const gone = items.filter((item) => !item.sample);
  items.splice(0, items.length, ...items.filter((item) => item.sample));
  for (const item of gone) URL.revokeObjectURL(item.thumb);
  tray();
  if (!items.includes(state.current)) select(items[0]);
});
el("download").addEventListener("click", async () => {
  const item = state.current;
  if (!item?.made) return;
  download(await (await item.made.promise).blob(), item.name + ".marked.png");
});
el("download-all").addEventListener("click", async () => {
  const button = el("download-all");
  button.disabled = true;
  const files = [];
  const names = new Set();
  for (const item of items.filter((each) => each.made)) {
    try {
      const made = await item.made.promise;
      let name = item.name + ".marked.png";
      for (let n = 2; names.has(name); n++) name = item.name + " " + n + ".marked.png";
      names.add(name);
      files.push({ name, bytes: new Uint8Array(await (await made.blob()).arrayBuffer()) });
    } catch (error) {
      // A picture that could not be marked is left out; its thumbnail says so.
    }
  }
  button.disabled = false;
  if (files.length) download(zip(files), "apertaluce-marked.zip");
});
el("change").addEventListener("click", async () => {
  const item = state.current;
  if (item?.made) edit(await (await item.made.promise).blob(), "the marked copy");
});

// ── The editor ───────────────────────────────────────────────────────────────
const editor = el("editor");
const editorHost = el("editor-host");
let editorModule = null;
let closeEditor = null;
async function edit(blob, of) {
  const item = state.current;
  const url = URL.createObjectURL(blob);
  let unmount = null;
  closeEditor = () => {
    closeEditor = null;
    unmount?.();
    URL.revokeObjectURL(url);
    editorHost.replaceChildren();
    editor.close();
  };
  el("editor-title").textContent = of === "the marked copy" ? "Change the marked copy" : "Change the copy: " + of.toLowerCase();
  editorHost.replaceChildren(make("p", "editor-wait", "Loading the editor"));
  el("editor-close").hidden = false;
  editor.showModal();
  let module;
  try {
    module = await (editorModule ??= import("./editor.js"));
  } catch (error) {
    editorModule = null;
    editorHost.replaceChildren(make("p", "editor-wait", "The editor did not load. If a content blocker is on, allow this page's scripts and try again."));
    return;
  }
  if (!closeEditor) return;
  editorHost.replaceChildren();
  // From here the editor's own Cancel closes it.
  el("editor-close").hidden = true;
  unmount = module.openEditor(editorHost, {
    image: url,
    // After the editor's own handler has returned: it is taken down from outside of it.
    onSave: (result) => setTimeout(() => {
      closeEditor?.();
      addChange(item, result.blob);
    }),
    onCancel: () => setTimeout(() => closeEditor?.()),
    onError: (error) => console.error(error),
  });
}
el("editor-close").addEventListener("click", () => closeEditor?.());
// Escape belongs to the editor (it lets go of a tool); the dialog is closed with its buttons.
editor.addEventListener("cancel", (event) => event.preventDefault());
/** A copy changed by hand joins the strip, first in line, and is read. */
function addChange(item, blob) {
  const custom = { says: "Your change " + ++item.changes, blob, found: null };
  item.custom.unshift(custom);
  if (item !== state.current || !state.marked) return;
  const entry = { says: custom.says, custom };
  entry.li = cell(entry);
  state.entries.unshift(entry);
  el("copies").prepend(entry.li);
  el("copies").scrollLeft = 0;
  readEntry(entry, state.run);
}

// ── Checking ─────────────────────────────────────────────────────────────────
const METER_FULL = 2.5; // the bar ends at this many times the score a layer needs
const LAYER_NAMES = { light: "Light", cuts: "Cuts", tile: "Tile" };
function card(item) {
  const li = make("li", "card");
  const thumb = make("div", "card-thumb");
  const img = document.createElement("img");
  img.src = item.url;
  img.alt = "";
  thumb.append(img);
  const body = make("div", "card-body");
  const head = make("p", "card-name");
  const remove = make("button", "x", "×");
  remove.type = "button";
  remove.setAttribute("aria-label", "Remove " + item.name);
  remove.addEventListener("click", () => {
    checks = checks.filter((each) => each !== item);
    URL.revokeObjectURL(item.url);
    li.remove();
    sumChecks();
  });
  head.append(make("b", "", item.name), remove);
  const verdict = make("p", "verdict");
  verdict.append(make("i", "dot"), make("span", "word"));
  body.append(head, make("p", "card-size"), verdict, make("p", "card-says"), make("div", "meters"), make("p", "card-foot"));
  li.append(thumb, body);
  return li;
}
function cardState(item) {
  const li = item.li;
  const found = item.found;
  const word = li.querySelector(".word");
  const says = li.querySelector(".card-says");
  const meters = li.querySelector(".meters");
  const foot = li.querySelector(".card-foot");
  li.querySelector(".card-size").textContent = [item.size, item.note].filter(Boolean).join(", ");
  meters.replaceChildren();
  foot.textContent = "";
  if (item.error) {
    li.dataset.state = "failed";
    word.textContent = "Not read";
    says.textContent = item.error;
    return;
  }
  if (!found) {
    li.dataset.state = "waiting";
    word.textContent = "Reading";
    says.textContent = "Waiting for a free worker, or being read now.";
    return;
  }
  li.dataset.state = found.detected ? (found.bound ? "bound" : "found") : "missed";
  word.textContent = found.detected ? (found.bound ? "Found, bound" : "Found") : "Not found";
  says.textContent = found.detected
    ? found.bound
      ? "It is the picture that was marked."
      : "The mark is there. What is left of the picture does not say which one it was put in."
    : "No mark of this key.";
  for (const name of LAYERS) {
    const read = found.layers[name];
    meters.append(make("span", "m-name", LAYER_NAMES[name]));
    if (!wasRead(read)) {
      meters.append(make("span", "m-none", "not needed"), make("span"));
      continue;
    }
    const meter = make("span", "meter");
    meter.dataset.passed = String(read.detected);
    const fill = make("i", "fill");
    fill.style.width = Math.max(0, Math.min(100, (100 * read.score) / (METER_FULL * read.cut))).toFixed(1) + "%";
    meter.append(fill, make("i", "tick"));
    meter.title = LAYER_NAMES[name] + ": " + read.score.toFixed(1) + ", needs " + read.cut.toFixed(1);
    meters.append(meter, make("span", "m-num", read.score.toFixed(1) + " of " + read.cut.toFixed(1)));
  }
  const parts = [];
  if (found.detected && !LAYERS.some((name) => found.layers[name]?.detected)) parts.push("Found by the layers together");
  if (found.detected && Math.abs(found.rotation ?? 0) >= 0.5) parts.push("Turned by " + Math.abs(found.rotation).toFixed(Math.abs(found.rotation) % 1 < 0.05 ? 0 : 1) + "°");
  if (found.detected && found.mirrored) parts.push("Mirrored");
  parts.push("Read in " + (found.ms < 995 ? Math.max(1, Math.round(found.ms)) + " ms" : (found.ms / 1000).toFixed(1) + " s"));
  foot.textContent = parts.join(". ") + ".";
}
function check(item) {
  const secret = state.secret;
  item.found = null;
  item.error = "";
  cardState(item);
  const mine = () => checks.includes(item) && secret === state.secret;
  ask(
    async () => {
      let from;
      try {
        from = await opened(item.file);
      } catch (error) {
        throw new Error("This browser cannot open that file as a picture.");
      }
      item.note = from.note;
      item.size = from.canvas.width + " × " + from.canvas.height + " px";
      return readMessage(pixelsOf(from.canvas), secret);
    },
    { priority: 1, valid: mine },
  ).then(
    (found) => {
      if (!mine()) return;
      item.found = found;
      cardState(item);
      sumChecks();
    },
    (error) => {
      if (error === STALE || !mine()) return;
      item.error = error.message;
      cardState(item);
      sumChecks();
    },
  );
}
function addChecks(files) {
  const added = files.map((file) => ({ name: file.name || "pasted picture", file, url: URL.createObjectURL(file), found: null, error: "", note: "", size: "" }));
  for (const item of added) item.li = card(item);
  checks = [...added, ...checks];
  el("cards").prepend(...added.map((item) => item.li));
  for (const item of added) check(item);
  sumChecks();
}
function sumChecks() {
  const sum = el("check-sum");
  el("check-well").classList.toggle("has-cards", checks.length > 0);
  el("count-check").textContent = checks.length ? String(checks.length) : "";
  sum.hidden = checks.length === 0;
  if (!checks.length) return;
  const found = checks.filter((item) => item.found?.detected).length;
  const bound = checks.filter((item) => item.found?.detected && item.found.bound).length;
  const missed = checks.filter((item) => item.found && !item.found.detected).length;
  const failed = checks.filter((item) => item.error).length;
  const waiting = checks.length - found - missed - failed;
  const parts = [];
  if (found) parts.push("found in " + found + (bound === found ? (found === 1 ? ", and bound" : ", all bound") : bound ? ", " + bound + " of them bound" : ", none bound"));
  if (missed) parts.push("not found in " + missed);
  if (failed) parts.push(failed + " could not be opened");
  if (waiting) parts.push(waiting + " still being read");
  const clear = make("button", "link", "Clear all");
  clear.type = "button";
  clear.addEventListener("click", () => {
    for (const item of checks) URL.revokeObjectURL(item.url);
    checks = [];
    el("cards").replaceChildren();
    sumChecks();
  });
  sum.replaceChildren(make("span", "", (checks.length === 1 ? "1 picture: " : checks.length + " pictures: ") + parts.join("; ") + "."), clear);
}
el("zone-check").addEventListener("click", () => el("file-check").click());

// ── Pictures coming in ───────────────────────────────────────────────────────
const isPicture = (file) => /^image\/(png|jpeg|webp|gif|bmp|avif)$/.test(file.type) || /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(file.name);
let noteTimer = 0;
function tabSays(note) {
  clearTimeout(noteTimer);
  el("tabs-says").textContent = note || TAB_SAYS[state.tab];
  if (note) noteTimer = setTimeout(tabSays, 6000);
}
function take(fileList, to) {
  const all = [...(fileList ?? [])];
  const files = all.filter(isPicture);
  setTab(to);
  const left = all.length - files.length;
  if (left) tabSays(left === 1 ? "One file was not a picture and was left out." : left + " files were not pictures and were left out.");
  if (!files.length) return;
  if (to === "mark") addOwn(files);
  else addChecks(files);
}
for (const to of ["mark", "check"]) {
  el("file-" + to).addEventListener("change", (event) => {
    take(event.target.files, to);
    event.target.value = "";
  });
}
// While files are carried over the page it becomes two sheets: one marks, one checks.
const drop = el("drop");
const sheets = [...drop.querySelectorAll(".drop-sheet")];
let carried = 0;
const carriesFiles = (event) => [...(event.dataTransfer?.types ?? [])].includes("Files");
const sideOf = (event) => ((stacked.matches ? event.clientY < window.innerHeight / 2 : event.clientX < window.innerWidth / 2) ? "mark" : "check");
function lay(side) {
  for (const each of sheets) each.classList.toggle("is-over", each.dataset.to === side);
}
function endCarry() {
  carried = 0;
  drop.hidden = true;
  lay("");
}
addEventListener("dragenter", (event) => {
  if (!carriesFiles(event) || editor.open) return;
  carried++;
  const count = [...(event.dataTransfer.items ?? [])].filter((each) => each.kind === "file").length;
  const what = count === 1 ? "this picture" : count > 1 ? "these " + count + " pictures" : "these pictures";
  for (const each of sheets) each.querySelector(".zone-says").textContent = each.querySelector(".zone-says").dataset.says + " " + what + ".";
  drop.hidden = false;
  lay(sideOf(event));
});
addEventListener("dragover", (event) => {
  if (!carriesFiles(event)) return;
  event.preventDefault();
  if (editor.open) return;
  event.dataTransfer.dropEffect = "copy";
  lay(sideOf(event));
});
addEventListener("dragleave", (event) => {
  if (!carriesFiles(event) || editor.open) return;
  carried = Math.max(0, carried - 1);
  if (!carried || !event.relatedTarget) endCarry();
});
addEventListener("drop", (event) => {
  if (!carriesFiles(event)) return;
  const inEditor = editor.open;
  if (!event.defaultPrevented) event.preventDefault();
  endCarry();
  if (!inEditor) take(event.dataTransfer.files, sideOf(event));
});
addEventListener("paste", (event) => {
  if (editor.open || typing(event.target)) return;
  const files = [...(event.clipboardData?.files ?? [])].filter(isPicture);
  if (!files.length) return;
  event.preventDefault();
  take(files, state.tab);
});

// ── What the hand does ───────────────────────────────────────────────────────
function setTab(tab) {
  state.tab = tab;
  main.dataset.tab = tab;
  for (const name of ["mark", "check"]) {
    el("tab-" + name).setAttribute("aria-selected", String(name === tab));
    el("tab-" + name).tabIndex = name === tab ? 0 : -1;
    el("panel-" + name).hidden = name !== tab;
  }
  tabSays();
  layout();
}
for (const name of ["mark", "check"]) {
  el("tab-" + name).addEventListener("click", () => setTab(name));
  el("tab-" + name).addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const other = name === "mark" ? "check" : "mark";
    setTab(other);
    el("tab-" + other).focus();
  });
}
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

const typing = (target) => target instanceof HTMLElement && (target.isContentEditable || target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "BUTTON");
addEventListener("keydown", (event) => {
  if (event.code !== "Space" || typing(event.target) || event.repeat || editor.open || state.tab !== "mark") return;
  event.preventDefault();
  state.hold = true;
  show();
});
addEventListener("keyup", (event) => {
  if (event.code !== "Space" || !state.hold) return;
  state.hold = false;
  show();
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
    if (secret === state.secret) return;
    // Another key: nothing made or read with the old one stands.
    state.secret = secret;
    freshPool();
    for (const item of items) {
      item.made = null;
      item.custom = [];
      item.changes = 0;
      setStatus(item, "idle");
    }
    if (state.current) select(state.current);
    for (const item of items) if (!item.sample && item !== state.current) markedCopy(item, 0).catch(() => {});
    for (const item of checks) check(item);
    sumChecks();
  }, 450);
});

new ResizeObserver(layout).observe(well);
stacked.addEventListener("change", layout);
matchMedia("(resolution: " + (window.devicePixelRatio || 1) + "dppx)").addEventListener?.("change", layout);

freshPool();
tray();
pressed(el("modes"), "mode", state.mode);
pressed(el("zooms"), "zoom", state.zoom);
syncSlider();
setTab("mark");
select(items[0]);

/**
 * The second layer of the sound mark, for copies whose waveform no longer
 * lines up with the original: played faster or slower, shifted in pitch,
 * stretched, or recorded again through a loudspeaker.
 *
 * It lives in how loud neighbouring bands are next to each other. Time is cut
 * into cells and the spectrum into bands; in every cell, bands are taken two by
 * two, and the level difference of each two is nudged onto a keyed grid of
 * allowed values (a fraction of a decibel either way). A detector that knows
 * the grid measures the same differences and sees them all sitting on it;
 * without the key they look like any other sound's.
 *
 * Two bands of one moment are smeared, delayed and filtered together by
 * whatever a copy goes through, so their difference survives where the
 * difference of two moments does not (measured: bench/audio.ts). A tempo
 * change moves the cells and a pitch change moves the bands; the detector
 * tries the cell and band grids of each.
 */
import { fft } from "../fft.ts";
import { planIn, put, room, soundFft, soundKernel, struct } from "./kernel.ts";

/** Rate the detector measures at. */
export const BALANCE_RATE = 16_000;
/** A frame of 64 ms every 8 ms; 16 steps make a cell. */
const FRAME_SECONDS = 0.064;
const STEP_SECONDS = 0.008;
const STEPS_PER_CELL = 16;
const CELL_SECONDS = STEP_SECONDS * STEPS_PER_CELL;
/** Frames whose centre lies in this part of a cell are the ones measured: they hold nothing of the cells beside it. */
const MEASURED_FROM = 4;
const MEASURED_TO = 12;
const BANDS_PER_OCTAVE = 8;
const BAND_LO = 500;
/** 28 bands of an eighth of an octave: 500 Hz to 5.66 kHz. */
const BANDS = 28;
const PAIRS = BANDS / 2;
/** Spacing of the grid of allowed level differences, in dB: a band moves by at most a quarter of it. */
const LATTICE = 3;
/** The grid repeats after this many cells (8.2 s). */
const PATTERN_CELLS = 64;
/** A band quieter than this next to the loudest band heard so far is left alone and not read. */
const FLOOR = 1e-5;
/** Differences larger than this are mostly one band against silence: not read. */
const NEAR_DB = 18;
/** The gains overshoot by this factor: the cells beside a cell blur what a frame at its edge sees. */
const REACH = 1.0;

export interface BalanceKey {
  /** Per pair and cell of the pattern: where the grid sits, in dB and as a unit vector at 2π·dither/LATTICE. */
  dither: Float32Array;
  cos: Float32Array;
  sin: Float32Array;
}

export function deriveBalanceKey(random: () => number): BalanceKey {
  const count = PAIRS * PATTERN_CELLS;
  const dither = new Float32Array(count);
  const cos = new Float32Array(count);
  const sin = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    dither[i] = random() * LATTICE;
    cos[i] = Math.cos((2 * Math.PI * dither[i]!) / LATTICE);
    sin[i] = Math.sin((2 * Math.PI * dither[i]!) / LATTICE);
  }
  return { dither, cos, sin };
}

/** For each band, the first bin it touches and how much of each bin is inside it. */
interface BandMap {
  first: Int32Array;
  weights: Float32Array[];
}

const bandMaps = new Map<string, BandMap>();

/** `shift` moves the whole band grid by that many octaves (a copy shifted in pitch). */
function bandMap(binHz: number, bins: number, shift: number): BandMap {
  const id = `${binHz}:${bins}:${shift.toFixed(5)}`;
  let cached = bandMaps.get(id);
  if (cached) return cached;
  const first = new Int32Array(BANDS);
  const weights: Float32Array[] = [];
  for (let band = 0; band < BANDS; band++) {
    const lo = (BAND_LO * 2 ** (band / BANDS_PER_OCTAVE + shift)) / binHz;
    const hi = (BAND_LO * 2 ** ((band + 1) / BANDS_PER_OCTAVE + shift)) / binHz;
    const from = Math.max(0, Math.floor(lo + 0.5));
    const to = Math.min(bins - 1, Math.floor(hi + 0.5));
    first[band] = from;
    const row = new Float32Array(Math.max(0, to - from + 1));
    for (let k = from; k <= to; k++) row[k - from] = Math.max(0, Math.min(k + 0.5, hi) - Math.max(k - 0.5, lo));
    weights.push(row);
  }
  cached = { first, weights };
  bandMaps.set(id, cached);
  return cached;
}

function hann(length: number): Float64Array {
  const window = new Float64Array(length);
  for (let i = 0; i < length; i++) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 0.5)) / length);
  return window;
}

// ─── Embedding ────────────────────────────────────────────────────────────────

export interface Stage {
  process(input: Float32Array): Float32Array;
  flush(): Float32Array;
  /** The most samples the output can run behind the input. */
  readonly delay: number;
}

/** What the frames of a cell are worked out with. */
interface Layout {
  size: number;
  length: number;
  width: number;
  kMin: number;
  window: Float64Array;
  map: BandMap;
  binBand: Int32Array;
  binOther: Int32Array;
  binMix: Float32Array;
  overlapGain: number;
}

interface BalanceFrames {
  /** Per band: its energy in this cell so far, and the gain it gets. */
  energy: Float64Array;
  gain: Float64Array;
  /** Keeps the spectrum of a frame for its step of the cell; adds up its band energies where `measured`. */
  measure(frame: Float32Array, step: number, measured: boolean): void;
  /** What the gains change in the frame of this step. */
  change(step: number): Float64Array;
}

/** The frames in script: what the kernel's (native/sound.c) are held to. */
function balanceInScript({ size, length, width, kMin, window, map, binBand, binOther, binMix, overlapGain }: Layout): BalanceFrames {
  const kMax = kMin + width - 1;
  const buffer = new Float64Array(2 * size);
  const scratch = new Float64Array(2 * size);
  const spectra = new Float64Array(STEPS_PER_CELL * 2 * width);
  const energy = new Float64Array(BANDS);
  const gain = new Float64Array(BANDS);
  const change = new Float64Array(length);
  return {
    energy,
    gain,
    measure(frame, step, measured) {
      buffer.fill(0);
      for (let n = 0; n < length; n++) buffer[2 * n] = frame[n]! * window[n]!;
      fft(buffer, size, false, scratch);
      spectra.set(buffer.subarray(2 * kMin, 2 * (kMax + 1)), step * 2 * width);
      if (measured) {
        for (let band = 0; band < BANDS; band++) {
          const weights = map.weights[band]!;
          const first = map.first[band]!;
          let sum = 0;
          for (let j = 0; j < weights.length; j++) sum += weights[j]! * (buffer[2 * (first + j)]! ** 2 + buffer[2 * (first + j) + 1]! ** 2);
          energy[band]! += sum;
        }
      }
    },
    change(step) {
      buffer.fill(0);
      const row = step * 2 * width;
      for (let i = 0; i < width; i++) {
        const band = binBand[i]!;
        if (band < 0) continue;
        const other = binOther[i]!;
        const mix = binMix[i]!;
        const factor = gain[band]! * (1 - mix) + (other < 0 ? 1 : gain[other]!) * mix - 1;
        if (factor === 0) continue;
        const k = kMin + i;
        const re = spectra[row + 2 * i]! * factor;
        const im = spectra[row + 2 * i + 1]! * factor;
        buffer[2 * k] = re;
        buffer[2 * k + 1] = im;
        buffer[2 * (size - k)] = re;
        buffer[2 * (size - k) + 1] = -im;
      }
      fft(buffer, size, true, scratch);
      for (let n = 0; n < length; n++) change[n] = buffer[2 * n]! * window[n]! * overlapGain;
      return change;
    },
  };
}

/** The same frames in the kernel; null where it cannot be had. */
function balanceInKernel({ size, length, width, kMin, window, map, binBand, binOther, binMix, overlapGain }: Layout): BalanceFrames | null {
  const kernel = soundKernel();
  if (!kernel) return null;
  const starts = new Int32Array(BANDS + 1);
  map.weights.forEach((row, band) => (starts[band + 1] = starts[band]! + row.length));
  const weights = new Float32Array(starts[BANDS]!);
  map.weights.forEach((row, band) => weights.set(row, starts[band]!));
  try {
    const doubles = (count: number) => room(kernel, 8 * count);
    const energyAt = doubles(BANDS);
    const gainAt = doubles(BANDS);
    const heldAt = room(kernel, 4 * length);
    const changeAt = doubles(length);
    const state = struct(
      kernel,
      [overlapGain],
      // In the order of Balance in native/sound.c.
      [
        ...planIn(kernel, size), length, width, kMin, BANDS,
        put(kernel, window), put(kernel, map.first), put(kernel, starts), put(kernel, weights),
        put(kernel, binBand), put(kernel, binOther), put(kernel, binMix),
        doubles(2 * size), doubles(STEPS_PER_CELL * 2 * width), energyAt, gainAt, heldAt, changeAt,
      ],
    );
    const { buffer } = kernel.memory;
    const held = new Float32Array(buffer, heldAt, length);
    const change = new Float64Array(buffer, changeAt, length);
    return {
      energy: new Float64Array(buffer, energyAt, BANDS),
      gain: new Float64Array(buffer, gainAt, BANDS),
      measure(frame, step, measured) {
        held.set(frame);
        kernel.measure(state, step, measured ? 1 : 0);
      },
      change(step) {
        kernel.rebalance(state, step);
        return change;
      },
    };
  } catch {
    return null;
  }
}

/**
 * Streaming embedder of this layer for one channel. The sound passes through
 * and only the change is added, so where no band is moved the samples are
 * untouched. A cell is decided once all of it has been heard, which is where
 * the delay comes from.
 */
export function createBalanceStage(key: BalanceKey, rate: number, script = false): Stage {
  const length = 2 * Math.round((FRAME_SECONDS * rate) / 2);
  let size = 256;
  while (size < length) size *= 2;
  const binHz = rate / size;
  const window = hann(length);
  const map = bandMap(binHz, size / 2, 0);
  const kMin = Math.max(1, Math.floor(BAND_LO / binHz) - 1);
  const kMax = Math.min(size / 2 - 1, Math.ceil((BAND_LO * 2 ** (BANDS / BANDS_PER_OCTAVE)) / binHz) + 1);
  const width = kMax - kMin + 1;
  // Sum of the squared windows of overlapping frames.
  const overlapGain = 1 / ((0.375 * length) / (STEP_SECONDS * rate));
  const frameStart = (index: number) => Math.round(index * STEP_SECONDS * rate) - length / 2;

  // Per bin: its band, the band it fades into near an edge (-1: none, the gain fades to 1), and how far.
  const binBand = new Int32Array(width).fill(-1);
  const binOther = new Int32Array(width).fill(-1);
  const binMix = new Float32Array(width);
  for (let k = kMin; k <= kMax; k++) {
    const position = Math.log2((k * binHz) / BAND_LO) * BANDS_PER_OCTAVE;
    const band = Math.floor(position);
    const inside = position - band;
    const i = k - kMin;
    if (band < 0 || band >= BANDS) continue;
    binBand[i] = band;
    if (inside < 0.15) {
      binOther[i] = band - 1;
      binMix[i] = 0.5 - inside / 0.3;
    } else if (inside > 0.85) {
      binOther[i] = band + 1 < BANDS ? band + 1 : -1;
      binMix[i] = (inside - 0.85) / 0.3;
    } else binMix[i] = 0;
  }

  const layout: Layout = { size, length, width, kMin, window, map, binBand, binOther, binMix, overlapGain };
  const frames = (script ? null : balanceInKernel(layout)) ?? balanceInScript(layout);
  const { energy, gain } = frames;
  let held = new Float32Array(Math.max(1 << 15, 8 * size));
  let delta = new Float64Array(held.length);
  /** Index in the input of held[0]; the stream starts half a frame before the first sample. */
  let origin = -length / 2;
  let count = length / 2;
  let frame = 0;
  let loudest = 0;
  let received = 0;
  let emitted = 0;

  function decide(cell: number): boolean {
    let moved = false;
    for (let band = 0; band < BANDS; band++) loudest = Math.max(loudest, energy[band]!);
    const slot = cell % PATTERN_CELLS;
    for (let pair = 0; pair < PAIRS; pair++) {
      const a = energy[2 * pair]!;
      const b = energy[2 * pair + 1]!;
      gain[2 * pair] = gain[2 * pair + 1] = 1;
      if (Math.min(a, b) <= FLOOR * loudest) continue;
      const difference = 10 * Math.log10(a / b);
      const dither = key.dither[pair * PATTERN_CELLS + slot]!;
      const target = LATTICE * Math.round((difference - dither) / LATTICE) + dither;
      const move = (target - difference) * REACH;
      // Half the move up in one band, half down in the other.
      gain[2 * pair] = 10 ** (move / 40);
      gain[2 * pair + 1] = 10 ** (-move / 40);
      moved = true;
    }
    return moved;
  }

  function apply(cell: number): void {
    for (let step = 0; step < STEPS_PER_CELL; step++) {
      const start = frameStart(cell * STEPS_PER_CELL + step) - origin;
      const change = frames.change(step);
      for (let n = 0; n < length; n++) delta[start + n]! += change[n]!;
    }
  }

  function run(out: number[]): void {
    for (;;) {
      const start = frameStart(frame) - origin;
      if (start + length > count) return;
      const step = frame % STEPS_PER_CELL;
      if (step === 0) energy.fill(0);
      frames.measure(held.subarray(start, start + length), step, step >= MEASURED_FROM && step < MEASURED_TO);
      frame++;
      if (step !== STEPS_PER_CELL - 1) continue;
      const cell = (frame - 1 - step) / STEPS_PER_CELL;
      if (decide(cell)) apply(cell);
      // Everything before the next cell's first frame is final.
      const final = Math.min(frameStart(frame) - origin, count);
      emit(final, out);
      // Drop what was emitted; the next cell's frames start at `final`.
      held.copyWithin(0, final, count);
      delta.copyWithin(0, final, count);
      delta.fill(0, count - final, count);
      origin += final;
      count -= final;
    }
  }

  function emit(until: number, out: number[]): void {
    for (let i = 0; i < until; i++) {
      const index = origin + i;
      if (index < emitted || index >= received) continue;
      out.push(held[i]! + delta[i]!);
      emitted++;
    }
  }

  /** A long sound goes in piece by piece: what is held is moved up after every cell. */
  function feed(input: Float32Array): Float32Array {
    const out: number[] = [];
    for (let from = 0; from < input.length; from += 4 * size) take(input.subarray(from, from + 4 * size), out);
    return Float32Array.from(out);
  }

  function take(input: Float32Array, out: number[]): void {
    if (count + input.length > held.length) {
      const grown = new Float32Array(Math.max(2 * held.length, count + input.length + size));
      grown.set(held.subarray(0, count));
      const grownDelta = new Float64Array(grown.length);
      grownDelta.set(delta.subarray(0, count));
      held = grown;
      delta = grownDelta;
    }
    held.set(input, count);
    count += input.length;
    run(out);
  }

  const delay = Math.ceil(CELL_SECONDS * rate) + length;
  return {
    delay,
    process(input) {
      received += input.length;
      return feed(input);
    },
    flush() {
      const parts: Float32Array[] = [];
      let total = 0;
      // Silence pushes the last cell through.
      for (let guard = 0; emitted < received && guard < 4; guard++) {
        const part = feed(new Float32Array(delay));
        parts.push(part);
        total += part.length;
      }
      const out = new Float32Array(total);
      let offset = 0;
      for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
      }
      return out;
    },
  };
}

// ─── Detection ────────────────────────────────────────────────────────────────

export interface BalanceReading {
  /** Agreement with the grid in standard deviations of what unmarked sound gives. */
  score: number;
  /** How much faster than the original the copy plays (1: as recorded). */
  tempo: number;
  /** How far the copy is shifted in pitch, in octaves. */
  pitch: number;
}

interface Spectrogram {
  frames: number;
  bins: number;
  /** Power per frame and bin, frames centred every STEP_SECONDS from the first sample. */
  power: Float32Array;
}

function spectrogram(sound: Float32Array): Spectrogram {
  const size = FRAME_SECONDS * BALANCE_RATE;
  const hop = STEP_SECONDS * BALANCE_RATE;
  const bins = size / 2;
  const window = hann(size);
  const frames = Math.floor(sound.length / hop) + 1;
  const power = new Float32Array(frames * bins);
  const buffer = new Float64Array(2 * size);
  const scratch = new Float64Array(2 * size);
  for (let frame = 0; frame < frames; frame++) {
    const start = frame * hop - size / 2;
    let loud = false;
    for (let n = 0; n < size; n++) {
      const index = start + n;
      const value = index >= 0 && index < sound.length ? sound[index]! * window[n]! : 0;
      buffer[2 * n] = value;
      buffer[2 * n + 1] = 0;
      if (value !== 0) loud = true;
    }
    if (!loud) continue;
    soundFft(buffer, size, false, scratch);
    const row = frame * bins;
    for (let k = 0; k < bins; k++) power[row + k] = buffer[2 * k]! ** 2 + buffer[2 * k + 1]! ** 2;
  }
  return { frames, bins, power };
}

/** Band energies per frame for a band grid moved by `shift` octaves. */
function bandEnergies(spectrum: Spectrogram, shift: number): Float32Array {
  const map = bandMap(BALANCE_RATE / (2 * spectrum.bins), spectrum.bins, shift);
  const out = new Float32Array(spectrum.frames * BANDS);
  for (let frame = 0; frame < spectrum.frames; frame++) {
    const row = frame * spectrum.bins;
    for (let band = 0; band < BANDS; band++) {
      const weights = map.weights[band]!;
      const first = map.first[band]!;
      let sum = 0;
      for (let j = 0; j < weights.length; j++) sum += weights[j]! * spectrum.power[row + first + j]!;
      out[frame * BANDS + band] = sum;
    }
  }
  return out;
}

interface Workspace {
  cells: Float64Array;
  foldCos: Float64Array;
  foldSin: Float64Array;
}

/**
 * Agreement of one reading of the sound with the grid: the frames are put into
 * cells as if the copy played `tempo` times faster and started `offset`
 * seconds into a cell, and the best start within the pattern is taken.
 */
function agreement(energies: Float32Array, frames: number, key: BalanceKey, tempo: number, offset: number, work: Workspace): number {
  const cellCount = Math.floor((frames * STEP_SECONDS * tempo + offset) / CELL_SECONDS) + 1;
  if (work.cells.length < cellCount * BANDS) work.cells = new Float64Array(2 * cellCount * BANDS);
  const cells = work.cells;
  cells.fill(0, 0, cellCount * BANDS);
  const perStep = (STEP_SECONDS * tempo) / CELL_SECONDS;
  const lead = offset / CELL_SECONDS;
  for (let frame = 0; frame < frames; frame++) {
    const position = frame * perStep + lead;
    const cell = Math.floor(position);
    const inside = position - cell;
    if (inside < MEASURED_FROM / STEPS_PER_CELL || inside >= MEASURED_TO / STEPS_PER_CELL) continue;
    const from = frame * BANDS;
    const to = cell * BANDS;
    for (let band = 0; band < BANDS; band++) cells[to + band]! += energies[from + band]!;
  }
  let loudest = 0;
  for (let i = 0; i < cellCount * BANDS; i++) if (cells[i]! > loudest) loudest = cells[i]!;
  if (loudest === 0) return 0;
  const { foldCos, foldSin } = work;
  foldCos.fill(0);
  foldSin.fill(0);
  let pairs = 0;
  const floor = FLOOR * loudest;
  for (let cell = 0; cell < cellCount; cell++) {
    const slot = cell % PATTERN_CELLS;
    for (let pair = 0; pair < PAIRS; pair++) {
      const a = cells[cell * BANDS + 2 * pair]!;
      const b = cells[cell * BANDS + 2 * pair + 1]!;
      if (a <= floor || b <= floor) continue;
      const difference = 10 * Math.log10(a / b);
      if (difference > NEAR_DB || difference < -NEAR_DB) continue;
      const angle = (2 * Math.PI * difference) / LATTICE;
      foldCos[pair * PATTERN_CELLS + slot]! += Math.cos(angle);
      foldSin[pair * PATTERN_CELLS + slot]! += Math.sin(angle);
      pairs++;
    }
  }
  if (pairs < 40) return 0;
  let best = -Infinity;
  for (let shift = 0; shift < PATTERN_CELLS; shift++) {
    let sum = 0;
    for (let pair = 0; pair < PAIRS; pair++) {
      const row = pair * PATTERN_CELLS;
      for (let slot = 0; slot < PATTERN_CELLS; slot++) {
        const at = row + ((slot + shift) % PATTERN_CELLS);
        sum += foldCos[row + slot]! * key.cos[at]! + foldSin[row + slot]! * key.sin[at]!;
      }
    }
    if (sum > best) best = sum;
  }
  return best / Math.sqrt(pairs / 2);
}

/** Offsets tried within a cell, in seconds: the measured half of a cell forgives a quarter of a cell. */
const OFFSETS = [0, 0.032, 0.064, 0.096];
/** The search reads at most this much sound: more would need finer tempo steps for no better answer. */
const SEARCH_SECONDS = 24;
/** Tempo steps of the search, as a ratio: the drift over SEARCH_SECONDS stays under an eighth of a cell. */
const TEMPO_STEP = 1 + (CELL_SECONDS / 8 / SEARCH_SECONDS) * 2;
const TEMPO_MIN = 0.5;
const TEMPO_MAX = 2;
/** Pitch steps of the search, in octaves: a quarter of a band. */
const PITCH_STEP = 1 / (4 * BANDS_PER_OCTAVE);
const PITCH_MAX = 1;

/** Reads the layer from a sound at {@link BALANCE_RATE} as it is: same tempo, same pitch. */
export function readBalance(sound: Float32Array, key: BalanceKey): BalanceReading {
  const spectrum = spectrogram(sound);
  const energies = bandEnergies(spectrum, 0);
  const work: Workspace = { cells: new Float64Array(0), foldCos: new Float64Array(PAIRS * PATTERN_CELLS), foldSin: new Float64Array(PAIRS * PATTERN_CELLS) };
  let score = 0;
  for (const offset of OFFSETS) score = Math.max(score, agreement(energies, spectrum.frames, key, 1, offset, work));
  return { score, tempo: 1, pitch: 0 };
}

/**
 * Reads the layer from a copy that may play at another tempo, at another
 * pitch, or both together (a recording played at another speed). Costs a few
 * seconds of processor time.
 */
export function searchBalance(sound: Float32Array, key: BalanceKey): BalanceReading {
  const piece = sound.length > SEARCH_SECONDS * BALANCE_RATE ? sound.subarray(0, SEARCH_SECONDS * BALANCE_RATE) : sound;
  const spectrum = spectrogram(piece);
  const work: Workspace = { cells: new Float64Array(0), foldCos: new Float64Array(PAIRS * PATTERN_CELLS), foldSin: new Float64Array(PAIRS * PATTERN_CELLS) };
  const shifted = new Map<number, Float32Array>();
  const energiesAt = (pitch: number) => {
    const step = Math.round(pitch / PITCH_STEP);
    let energies = shifted.get(step);
    if (!energies) {
      energies = bandEnergies(spectrum, step * PITCH_STEP);
      shifted.set(step, energies);
    }
    return energies;
  };
  let best: BalanceReading = { score: 0, tempo: 1, pitch: 0 };
  const consider = (tempo: number, pitch: number) => {
    const energies = energiesAt(pitch);
    for (const offset of OFFSETS) {
      const score = agreement(energies, spectrum.frames, key, tempo, offset, work);
      if (score > best.score) best = { score, tempo, pitch: Math.round(pitch / PITCH_STEP) * PITCH_STEP };
    }
  };
  // Pitch alone.
  for (let pitch = -PITCH_MAX; pitch <= PITCH_MAX + 1e-9; pitch += PITCH_STEP) consider(1, pitch);
  for (let tempo = TEMPO_MIN; tempo <= TEMPO_MAX; tempo *= TEMPO_STEP) {
    // Tempo alone, then tempo and pitch moving together.
    consider(tempo, 0);
    consider(tempo, Math.log2(tempo));
  }
  return best;
}

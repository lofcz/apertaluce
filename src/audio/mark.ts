/**
 * Inaudible mark for sound: one keyed, band-limited noise sequence repeated
 * end to end and added under the sound, shaped to follow the sound's own
 * spectrum from moment to moment so the ear's masking hides it.
 *
 * Why a repeated sequence: a copy that was trimmed, padded or cut into another
 * file has lost its own start, so the detector cannot line anything up with
 * the file. A periodic sequence needs no start: the detector folds the suspect
 * at the period and correlates the fold with the key sequence over every
 * cyclic shift at once. A cut is a shift.
 *
 * The sequence has a flat spectrum inside its band, so its correlation with
 * itself is one sharp point. The detector first divides the sound by its own
 * smoothed spectrum, which turns the mark back into the flat sequence and
 * gives the quiet stretches between the sound's own partials (where the mark
 * is strongest next to the sound) the most say.
 *
 * The sequence is derived from a secret key: making the mark and reading it
 * need the key. Every sound of a key carries the same sequence, as every
 * picture carries the same tile, and the picture's tile can be copied from a
 * marked picture without the key (docs/MEASURED.md); that has not been tried
 * on sound. The mark carries one bit (ours / not ours) per key. This module
 * works on samples: decoding and encoding are the host's business.
 */
import { fft } from "../fft.ts";
import { BALANCE_RATE, createBalanceStage, deriveBalanceKey, readBalance, searchBalance, type BalanceKey, type Stage } from "./balance.ts";
import { planIn, put, room, soundFft, soundKernel, struct } from "./kernel.ts";
import { resample } from "./resample.ts";

/** Bump when the sequence layout changes; old keys keep detecting old sound. */
export const AUDIO_MARK_SCHEME = 1;

/** Rate the sequence is defined at and the detector works at. */
const RATE = 16_000;
/** One period of the sequence in samples at {@link RATE}: 2.048 s. */
const PERIOD = 32_768;
/** The key table holds the sequence this many times finer, for sounds at other rates. */
const OVERSAMPLING = 4;
/** Band of the sequence in Hz. Below: hum and rumble, where little masks it. Above: what low-bitrate codecs throw away. */
const BAND_LO = 500;
const BAND_HI = 6_000;
const BAND_EDGE = 120;

/**
 * Level of the mark under the sound's smoothed spectrum, as an amplitude ratio:
 * 0.05 is 26 dB below, about where a tone stops masking noise in its own
 * critical band.
 */
export const AUDIO_MARK_LEVEL = 0.05;

export interface AudioKey {
  /** One period of the unit-variance sequence, {@link OVERSAMPLING} times finer than {@link RATE}. */
  table: Float32Array;
  /** conj(FFT) of one period at {@link RATE}. */
  spectrum: Float64Array;
  /** The grid of the second layer (balance.ts). */
  balance: BalanceKey;
  id: string;
}

function sfc32(a: number, b: number, c: number, d: number): () => number {
  return () => {
    a |= 0; b |= 0; c |= 0; d |= 0;
    const t = (((a + b) | 0) + d) | 0;
    d = (d + 1) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    c = (c + t) | 0;
    return (t >>> 0) / 4294967296;
  };
}

/** Weight of the band at `hz`, with raised-cosine edges. */
function bandWeight(hz: number): number {
  if (hz <= BAND_LO - BAND_EDGE || hz >= BAND_HI + BAND_EDGE) return 0;
  if (hz < BAND_LO) return 0.5 - 0.5 * Math.cos((Math.PI * (hz - (BAND_LO - BAND_EDGE))) / BAND_EDGE);
  if (hz > BAND_HI) return 0.5 + 0.5 * Math.cos((Math.PI * (hz - BAND_HI)) / BAND_EDGE);
  return 1;
}

/** Derives the sequence of a key. `secret` is any byte string with at least 128 bits of entropy. */
export async function deriveAudioKey(secret: Uint8Array | string, id = "k1"): Promise<AudioKey> {
  const bytes = typeof secret === "string" ? new TextEncoder().encode(secret) : secret;
  const label = new TextEncoder().encode(`audio-mark/${AUDIO_MARK_SCHEME}/`);
  const input = new Uint8Array(label.length + bytes.length);
  input.set(label);
  input.set(bytes, label.length);
  const digest = new Uint32Array(await crypto.subtle.digest("SHA-256", input));
  const random = sfc32(digest[0]!, digest[1]!, digest[2]!, digest[3]!);
  for (let i = 0; i < 16; i++) random();

  // Every frequency of the band at the same strength with a random phase.
  const fine = PERIOD * OVERSAMPLING;
  const coarse = new Float64Array(2 * PERIOD);
  const dense = new Float64Array(2 * fine);
  let energy = 0;
  for (let k = 1; k < PERIOD / 2; k++) {
    const weight = bandWeight((k * RATE) / PERIOD);
    if (weight === 0) continue;
    const phase = 2 * Math.PI * random();
    const re = weight * Math.cos(phase);
    const im = weight * Math.sin(phase);
    coarse[2 * k] = dense[2 * k] = re;
    coarse[2 * k + 1] = dense[2 * k + 1] = im;
    coarse[2 * (PERIOD - k)] = dense[2 * (fine - k)] = re;
    coarse[2 * (PERIOD - k) + 1] = dense[2 * (fine - k) + 1] = -im;
    energy += 2 * weight * weight;
  }
  // Unit variance in time: mean square of the inverse transform is energy / PERIOD².
  const norm = PERIOD / Math.sqrt(energy);
  fft(dense, fine, true);
  const table = new Float32Array(fine);
  for (let i = 0; i < fine; i++) table[i] = dense[2 * i]! * OVERSAMPLING * norm;
  const spectrum = new Float64Array(2 * PERIOD);
  for (let k = 0; k < PERIOD; k++) {
    spectrum[2 * k] = coarse[2 * k]! * norm;
    spectrum[2 * k + 1] = -coarse[2 * k + 1]! * norm;
  }
  return { table, spectrum, balance: deriveBalanceKey(random), id };
}

/** The sequence at `position` samples of {@link RATE} (any real number), by cubic interpolation in the fine table. */
function sequenceAt(table: Float32Array, position: number): number {
  const length = table.length;
  let x = (position * OVERSAMPLING) % length;
  if (x < 0) x += length;
  const i = Math.floor(x);
  const t = x - i;
  const p0 = table[(i - 1 + length) % length]!;
  const p1 = table[i]!;
  const p2 = table[(i + 1) % length]!;
  const p3 = table[(i + 2) % length]!;
  return p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)));
}

// ─── Shared spectral helpers ──────────────────────────────────────────────────

interface Analysis {
  size: number;
  hop: number;
  window: Float64Array;
  /** First and last bin of the band. */
  first: number;
  last: number;
  /** Band weight per bin. */
  weight: Float64Array;
  /** Per bin, the bins its smoothed level is averaged over (about one critical band). */
  from: Int32Array;
  to: Int32Array;
}

const analyses = new Map<number, Analysis>();

/** Frames of about 24–32 ms: short enough that the mark does not run ahead of an attack, long enough to resolve partials. */
function analysisFor(rate: number): Analysis {
  let cached = analyses.get(rate);
  if (cached) return cached;
  let size = 256;
  while (size < 0.024 * rate) size *= 2;
  const hop = size / 4;
  const window = new Float64Array(size);
  // Root of a Hann window: applied on the way in and on the way out, four overlapping frames sum to 2.
  for (let i = 0; i < size; i++) window[i] = Math.sin((Math.PI * i) / size);
  const bin = rate / size;
  const first = Math.max(1, Math.ceil((BAND_LO - BAND_EDGE) / bin));
  const last = Math.min(size / 2 - 1, Math.floor((BAND_HI + BAND_EDGE) / bin));
  const weight = new Float64Array(size / 2);
  const from = new Int32Array(size / 2);
  const to = new Int32Array(size / 2);
  for (let k = 1; k < size / 2; k++) {
    const hz = k * bin;
    weight[k] = bandWeight(hz);
    const half = Math.max(50, 0.1 * hz) / bin;
    from[k] = Math.max(1, Math.round(k - half));
    to[k] = Math.min(size / 2 - 1, Math.round(k + half));
  }
  cached = { size, hop, window, first, last, weight, from, to };
  analyses.set(rate, cached);
  return cached;
}

/** Smoothed power per band bin from one frame's spectrum; `prefix` is scratch of size/2 + 1. */
function smoothedPower(spectrum: Float64Array, analysis: Analysis, prefix: Float64Array, out: Float64Array): void {
  const half = analysis.size / 2;
  prefix[0] = 0;
  for (let k = 0; k < half; k++) prefix[k + 1] = prefix[k]! + spectrum[2 * k]! ** 2 + spectrum[2 * k + 1]! ** 2;
  for (let k = analysis.first; k <= analysis.last; k++) {
    const a = analysis.from[k]!;
    const b = analysis.to[k]!;
    out[k] = (prefix[b + 1]! - prefix[a]!) / (b - a + 1);
  }
}

// ─── Embedding ────────────────────────────────────────────────────────────────

export interface AudioMarkOptions {
  /** Multiplies the level of the sequence; 1 is the tuned default. */
  strength?: number;
  /** `false` leaves out the second layer (balance.ts) and its delay of about a fifth of a second. */
  balance?: boolean;
  /** @internal The loops in script although there is a kernel. */
  script?: boolean;
}

export interface AudioMarker {
  /** Takes the next samples of one channel and returns marked samples, {@link delay} samples behind. */
  process(input: Float32Array): Float32Array;
  /** Returns the samples still held back. Call once, at the end. */
  flush(): Float32Array;
  /** Samples the output runs behind the input. */
  readonly delay: number;
}

/**
 * A streaming embedder for one channel. The sound passes through untouched and
 * the mark is added to it; samples come out one frame late. Channels of one
 * recording get their own marker with the same key, which keeps the mark in a
 * mono mix-down.
 */
export function createAudioMarker(key: AudioKey, sampleRate: number, options: AudioMarkOptions = {}): AudioMarker {
  const sequence = createSequenceStage(key, sampleRate, options);
  if (options.balance === false) return sequence;
  // The band balance is set first; the sequence is laid over the result.
  const balance = createBalanceStage(key.balance, sampleRate, options.script);
  return {
    delay: balance.delay + sequence.delay,
    process: (input) => sequence.process(balance.process(input)),
    flush() {
      const head = sequence.process(balance.flush());
      const tail = sequence.flush();
      const out = new Float32Array(head.length + tail.length);
      out.set(head);
      out.set(tail, head.length);
      return out;
    },
  };
}

/** Takes the next hop of the sound, whose frame begins at `start`, and returns the hop that is complete. */
type SequenceFrames = (next: Float32Array, start: number) => ArrayLike<number>;

/** The frames of the sequence in script: what the kernel's (native/sound.c) are held to. */
function sequenceInScript(key: AudioKey, analysis: Analysis, level: number, step: number): SequenceFrames {
  const { size, hop, window, first, last, weight } = analysis;
  const frame = new Float32Array(size);
  const overlap = new Float64Array(size);
  const host = new Float64Array(2 * size);
  const sequence = new Float64Array(2 * size);
  const scratch = new Float64Array(2 * size);
  const prefix = new Float64Array(size / 2 + 1);
  const power = new Float64Array(size / 2);
  const previous = new Float64Array(size / 2);
  const complete = new Float64Array(hop);
  return (next, start) => {
    frame.copyWithin(0, hop);
    frame.set(next, size - hop);
    let loud = 0;
    for (let i = 0; i < size; i++) {
      const value = frame[i]! * window[i]!;
      host[2 * i] = value;
      host[2 * i + 1] = 0;
      loud += value * value;
      sequence[2 * i] = sequenceAt(key.table, (start + i) * step) * window[i]!;
      sequence[2 * i + 1] = 0;
    }
    if (loud > 0) {
      fft(host, size, false, scratch);
      fft(sequence, size, false, scratch);
      smoothedPower(host, analysis, prefix, power);
      let reference = 0;
      for (let k = first; k <= last; k++) reference += sequence[2 * k]! ** 2 + sequence[2 * k + 1]! ** 2;
      reference /= last - first + 1;
      host.fill(0);
      for (let k = first; k <= last; k++) {
        const gain = level * Math.sqrt(power[k]! / reference) * weight[k]!;
        // An attack is not met at full level at once: the mark may double per hop, so it does not run ahead of the sound.
        const used = Math.min(gain, 2 * previous[k]!);
        previous[k] = gain;
        const re = used * sequence[2 * k]!;
        const im = used * sequence[2 * k + 1]!;
        host[2 * k] = re;
        host[2 * k + 1] = im;
        host[2 * (size - k)] = re;
        host[2 * (size - k) + 1] = -im;
      }
      fft(host, size, true, scratch);
      for (let i = 0; i < size; i++) overlap[i]! += host[2 * i]! * window[i]! * 0.5;
    } else {
      previous.fill(0);
    }
    // The oldest hop of the frame is now complete.
    for (let i = 0; i < hop; i++) complete[i] = frame[i]! + overlap[i]!;
    overlap.copyWithin(0, hop);
    overlap.fill(0, size - hop);
    return complete;
  };
}

/** The same frames in the kernel; null where it cannot be had. */
function sequenceInKernel(key: AudioKey, analysis: Analysis, level: number, step: number): SequenceFrames | null {
  const kernel = soundKernel();
  if (!kernel) return null;
  const { size, hop, window, first, last, weight, from, to } = analysis;
  try {
    const doubles = (count: number) => room(kernel, 8 * count);
    const next = room(kernel, 4 * hop);
    const out = room(kernel, 4 * hop);
    const state = struct(
      kernel,
      [level, step, OVERSAMPLING],
      // In the order of Sequence in native/sound.c.
      [
        ...planIn(kernel, size), hop, first, last, key.table.length,
        put(kernel, window), put(kernel, weight), put(kernel, from), put(kernel, to), put(kernel, key.table),
        room(kernel, 4 * size), doubles(size), doubles(2 * size), doubles(2 * size), doubles(size / 2 + 1), doubles(size / 2), doubles(size / 2),
        next, out,
      ],
    );
    const nextIn = new Float32Array(kernel.memory.buffer, next, hop);
    const complete = new Float32Array(kernel.memory.buffer, out, hop);
    return (samples, start) => {
      nextIn.set(samples);
      kernel.sequence(state, start);
      return complete;
    };
  } catch {
    return null;
  }
}

function createSequenceStage(key: AudioKey, sampleRate: number, options: AudioMarkOptions): Stage {
  const analysis = analysisFor(sampleRate);
  const { size, hop } = analysis;
  const level = AUDIO_MARK_LEVEL * (options.strength ?? 1);
  const step = RATE / sampleRate;
  const frames = (options.script ? null : sequenceInKernel(key, analysis, level, step)) ?? sequenceInScript(key, analysis, level, step);
  const delay = size - hop;
  const carry = new Float32Array(hop);
  let carried = 0;
  /** Index in the input of the frame's first sample; the stream starts with `delay` samples of silence. */
  let start = -delay - hop;
  let toSkip = delay;
  let received = 0;
  let emitted = 0;

  function advance(next: Float32Array, out: number[]): void {
    start += hop;
    const complete = frames(next, start);
    for (let i = 0; i < hop; i++) {
      if (toSkip > 0) toSkip--;
      else if (emitted < received) {
        out.push(complete[i]!);
        emitted++;
      }
    }
  }

  function feed(input: Float32Array): Float32Array {
    const out: number[] = [];
    let offset = 0;
    while (offset < input.length) {
      const take = Math.min(hop - carried, input.length - offset);
      carry.set(input.subarray(offset, offset + take), carried);
      carried += take;
      offset += take;
      if (carried === hop) {
        advance(carry, out);
        carried = 0;
      }
    }
    return Float32Array.from(out);
  }

  return {
    delay,
    process(input) {
      received += input.length;
      return feed(input);
    },
    flush() {
      const missing = received - emitted;
      if (missing <= 0) return new Float32Array(0);
      // Silence pushes the held samples out.
      const pad = new Float32Array(delay + hop - carried + hop);
      return feed(pad).subarray(0, missing);
    },
  };
}

/** Adds the mark to whole channels in place. Returns the level of the sound over the level of the mark, in dB. */
export function embedAudioMark(channels: Float32Array | Float32Array[], sampleRate: number, key: AudioKey, options: AudioMarkOptions = {}): { snr: number } {
  let signal = 0;
  let change = 0;
  for (const channel of Array.isArray(channels) ? channels : [channels]) {
    const marker = createAudioMarker(key, sampleRate, options);
    const head = marker.process(channel);
    const tail = marker.flush();
    for (let i = 0; i < channel.length; i++) {
      const marked = i < head.length ? head[i]! : tail[i - head.length]!;
      signal += channel[i]! ** 2;
      change += (marked - channel[i]!) ** 2;
      channel[i] = marked;
    }
  }
  return { snr: change > 0 ? 10 * Math.log10(signal / change) : Infinity };
}

// ─── Detection ────────────────────────────────────────────────────────────────

export interface AudioMarkResult {
  detected: boolean;
  /** Peak of the fold/key correlation in standard deviations of its own surface. */
  score: number;
  /** The score a sound must reach: higher for a stretch picked out of a longer sound. */
  cut: number;
  /** Seconds of sound the best score was read from, and where they start. */
  seconds: number;
  start: number;
  /** Which layer answered: the sequence (exact copies), or the band balance (copies at another tempo or pitch). */
  layer: "sequence" | "balance" | "none";
  /** Read from the band balance: how much faster the copy plays, and its pitch shift in semitones. */
  tempo?: number;
  pitch?: number;
  /** The best agreement of the band balance, whatever layer answered. */
  balanceScore?: number;
  keyId: string;
}

/**
 * Decision cuts in standard deviations of the correlation surface, which has
 * one value per shift of the sequence (32,768 of them). A stretch picked out
 * of a longer sound is one of several looks, so its cut is higher.
 */
export const AUDIO_CUT = 6.5;
export const AUDIO_STRETCH_CUT = 7;
/** Cuts of the band balance: read as it is (256 looks), and searched over tempo and pitch (about half a million). */
export const BALANCE_CUT = 7;
export const BALANCE_SEARCH_CUT = 8.5;

/** Periods per stretch when a long sound is also read piece by piece. */
const STRETCH = 4;
/** How far the divisor may fall under the smoothed level: keeps near-empty bins from shouting. */
const FLOOR = 0.3;

export interface AudioDetectOptions {
  /** `false` skips the search over tempo and pitch, which costs a few seconds on sound that carries no mark. */
  search?: boolean;
  /** @internal */
  floor?: number;
}

/** The sound divided by its smoothed spectrum, band-limited, at {@link RATE}. */
function whiten(samples: Float32Array, floor: number): Float32Array {
  const analysis = analysisFor(RATE);
  const { size, hop, window, first, last, weight } = analysis;
  const out = new Float32Array(samples.length);
  const frame = new Float64Array(2 * size);
  const scratch = new Float64Array(2 * size);
  const prefix = new Float64Array(size / 2 + 1);
  const power = new Float64Array(size / 2);
  for (let start = -(size - hop); start < samples.length; start += hop) {
    let loud = 0;
    for (let i = 0; i < size; i++) {
      const index = start + i;
      const value = index >= 0 && index < samples.length ? samples[index]! * window[i]! : 0;
      frame[2 * i] = value;
      frame[2 * i + 1] = 0;
      loud += value * value;
    }
    if (loud === 0) continue;
    soundFft(frame, size, false, scratch);
    smoothedPower(frame, analysis, prefix, power);
    for (let k = 0; k < size; k++) {
      const bin = k <= size / 2 ? k : size - k;
      if (bin < first || bin > last || power[bin]! <= 0) {
        frame[2 * k] = frame[2 * k + 1] = 0;
        continue;
      }
      // Each bin by its own strength, never by less than `floor` of the level around it.
      const own = frame[2 * k]! ** 2 + frame[2 * k + 1]! ** 2;
      const gain = (weight[bin]! * Math.sqrt(power[bin]!)) / (own + floor * floor * power[bin]!);
      frame[2 * k]! *= gain;
      frame[2 * k + 1]! *= gain;
    }
    soundFft(frame, size, true, scratch);
    for (let i = 0; i < size; i++) {
      const index = start + i;
      if (index >= 0 && index < samples.length) out[index]! += frame[2 * i]! * window[i]! * 0.5;
    }
  }
  return out;
}

/** Peak of the correlation of one fold with the key sequence, in standard deviations of the surface. */
function correlate(fold: Float64Array, key: AudioKey, grid: Float64Array, scratch: Float64Array): { score: number; shift: number } {
  for (let i = 0; i < PERIOD; i++) {
    grid[2 * i] = fold[i]!;
    grid[2 * i + 1] = 0;
  }
  soundFft(grid, PERIOD, false, scratch);
  for (let k = 0; k < PERIOD; k++) {
    const re = grid[2 * k]! * key.spectrum[2 * k]! - grid[2 * k + 1]! * key.spectrum[2 * k + 1]!;
    const im = grid[2 * k]! * key.spectrum[2 * k + 1]! + grid[2 * k + 1]! * key.spectrum[2 * k]!;
    grid[2 * k] = re;
    grid[2 * k + 1] = im;
  }
  soundFft(grid, PERIOD, true, scratch);
  let sum = 0;
  let squares = 0;
  let peak = -Infinity;
  let shift = 0;
  for (let i = 0; i < PERIOD; i++) {
    const value = grid[2 * i]!;
    sum += value;
    squares += value * value;
    if (value > peak) {
      peak = value;
      shift = i;
    }
  }
  const mean = sum / PERIOD;
  const deviation = Math.sqrt(Math.max(1e-30, squares / PERIOD - mean * mean));
  return { score: (peak - mean) / deviation, shift };
}

/**
 * Looks for the mark of `key` in a sound (one channel, or several that are
 * mixed down). Reads the whole sound, and a long sound also in stretches of
 * about eight seconds, so a marked passage inside other material is found.
 */
export function detectAudioMark(channels: Float32Array | Float32Array[], sampleRate: number, key: AudioKey, options: AudioDetectOptions = {}): AudioMarkResult {
  let mono: Float32Array;
  if (Array.isArray(channels)) {
    mono = new Float32Array(channels[0]?.length ?? 0);
    for (const channel of channels) for (let i = 0; i < mono.length; i++) mono[i]! += (channel[i] ?? 0) / channels.length;
  } else mono = channels;
  const plain = resample(mono, sampleRate, RATE);
  const sequence = detectSequence(whiten(plain, options.floor ?? FLOOR), key);
  if (sequence.detected || plain.length < 2 * BALANCE_RATE) return sequence;
  let reading = readBalance(plain, key.balance);
  let cut = BALANCE_CUT;
  if (reading.score < cut && options.search !== false) {
    reading = searchBalance(plain, key.balance);
    cut = BALANCE_SEARCH_CUT;
  }
  if (reading.score < cut) return { ...sequence, balanceScore: reading.score };
  return { detected: true, score: reading.score, cut, seconds: plain.length / RATE, start: 0, layer: "balance", tempo: reading.tempo, pitch: 12 * reading.pitch, balanceScore: reading.score, keyId: key.id };
}

function detectSequence(sound: Float32Array, key: AudioKey): AudioMarkResult {
  const none: AudioMarkResult = { detected: false, score: 0, cut: AUDIO_CUT, seconds: sound.length / RATE, start: 0, layer: "none", keyId: key.id };
  if (sound.length < RATE / 4) return none;

  const blocks = Math.ceil(sound.length / PERIOD);
  const grid = new Float64Array(2 * PERIOD);
  const scratch = new Float64Array(2 * PERIOD);
  const whole = new Float64Array(PERIOD);
  for (let i = 0; i < sound.length; i++) whole[i % PERIOD]! += sound[i]!;
  const full = correlate(whole, key, grid, scratch);
  let best: AudioMarkResult = { ...none, score: full.score, detected: full.score >= AUDIO_CUT, layer: full.score >= AUDIO_CUT ? "sequence" : "none" };
  if (best.detected || blocks < STRETCH + 2) return best;

  const fold = new Float64Array(PERIOD);
  for (let block = 0; block + STRETCH <= blocks; block += STRETCH / 2) {
    fold.fill(0);
    const from = block * PERIOD;
    const to = Math.min(sound.length, from + STRETCH * PERIOD);
    for (let i = from; i < to; i++) fold[i % PERIOD]! += sound[i]!;
    const stretch = correlate(fold, key, grid, scratch);
    if (stretch.score >= AUDIO_STRETCH_CUT && stretch.score > best.score) {
      best = { detected: true, score: stretch.score, cut: AUDIO_STRETCH_CUT, seconds: (to - from) / RATE, start: from / RATE, layer: "sequence", keyId: key.id };
    }
  }
  return best;
}

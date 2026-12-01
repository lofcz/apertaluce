/**
 * Robustness of the sound mark on real recordings: embeds it, applies what a
 * copy of a sound meets (lossy codecs, other sample rates, trimming, level,
 * noise, other sound mixed in, filters, speed) through ffmpeg, and reports how
 * often the detector still finds it, plus what it says about the same sounds
 * unmarked and about marked sounds read with another key.
 *
 *   node bench/audio.ts --dir <folder of audio or video files> [--clips 20] [--seconds 20] [--strength 1] [--only "mp3,opus"]
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deriveAudioKey, detectAudioMark, embedAudioMark } from "../src/index.ts";
import { ffmpeg, median, options, samples, walk } from "./media.ts";

const args = options({ clips: "20", seconds: "20", strength: "1", rate: "44100" });
if (!args.dir) throw new Error("--dir <folder> is required (several, separated by commas)");
const only = args.only?.split(",");
const rate = Number(args.rate);
const key = await deriveAudioKey("bench-key-0123456789abcdef0123456789abcdef");
const other = await deriveAudioKey("another-key-0123456789abcdef0123456789abcdef");
const work = mkdtempSync(path.join(tmpdir(), "apertaluce-audio-"));

function rms(sound: Float32Array): number {
  let sum = 0;
  for (const value of sound) sum += value * value;
  return Math.sqrt(sum / Math.max(1, sound.length));
}

let seed = 1234567;
const uniform = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
const gauss = () => Math.sqrt(-2 * Math.log(Math.max(uniform(), 1e-12))) * Math.cos(2 * Math.PI * uniform());

/** Through ffmpeg: `sound` in, the given output options, decoded again at `back` Hz. */
function through(sound: Float32Array, output: string[], extension: string, back = rate, inputRate = rate): Float32Array {
  const source = path.join(work, "in.f32");
  const target = path.join(work, `out.${extension}`);
  writeFileSync(source, new Uint8Array(sound.buffer, sound.byteOffset, sound.byteLength));
  ffmpeg(["-f", "f32le", "-ar", String(inputRate), "-ac", "1", "-i", source, ...output, target]);
  return samples(target, back);
}

type Attack = (marked: Float32Array, context: { others: Float32Array[]; index: number }) => { sound: Float32Array; rate: number };
const at = (sound: Float32Array, soundRate = rate) => ({ sound, rate: soundRate });
const codec = (output: string[], extension: string): Attack => (marked) => at(through(marked, output, extension));
const filter = (graph: string): Attack => (marked) => at(through(marked, ["-af", graph, "-c:a", "pcm_f32le"], "wav"));
const excerpt = (seconds: number): Attack => (marked) => at(through(marked.subarray(Math.round(3.21 * rate), Math.round((3.21 + seconds) * rate)), ["-c:a", "libmp3lame", "-b:a", "96k"], "mp3"));
const noisy = (snr: number): Attack => (marked) => {
  const level = rms(marked) / 10 ** (snr / 20);
  return at(marked.map((value) => value + level * gauss()));
};
const attacks: Record<string, Attack> = {
  "as marked": (marked) => at(marked),
  "16-bit wav": codec(["-c:a", "pcm_s16le"], "wav"),
  "mp3 128 kbit/s": codec(["-c:a", "libmp3lame", "-b:a", "128k"], "mp3"),
  "mp3 64 kbit/s": codec(["-c:a", "libmp3lame", "-b:a", "64k"], "mp3"),
  "mp3 32 kbit/s": codec(["-c:a", "libmp3lame", "-b:a", "32k"], "mp3"),
  "aac 96 kbit/s": codec(["-c:a", "aac", "-b:a", "96k"], "m4a"),
  "aac 48 kbit/s": codec(["-c:a", "aac", "-b:a", "48k"], "m4a"),
  "opus 64 kbit/s": codec(["-c:a", "libopus", "-b:a", "64k"], "opus"),
  "opus 24 kbit/s": codec(["-c:a", "libopus", "-b:a", "24k"], "opus"),
  "opus 12 kbit/s": codec(["-c:a", "libopus", "-b:a", "12k"], "opus"),
  "vorbis q2": codec(["-c:a", "libvorbis", "-q:a", "2"], "ogg"),
  "mp3 64 → aac 64 → mp3 96": (marked) => {
    const first = through(marked, ["-c:a", "libmp3lame", "-b:a", "64k"], "mp3");
    const second = through(first, ["-c:a", "aac", "-b:a", "64k"], "m4a");
    return at(through(second, ["-c:a", "libmp3lame", "-b:a", "96k"], "mp3"));
  },
  "resampled to 48 kHz": (marked) => at(through(marked, ["-ar", "48000", "-c:a", "pcm_f32le"], "wav", 48000), 48000),
  "resampled to 22.05 kHz": (marked) => at(through(marked, ["-ar", "22050", "-c:a", "pcm_f32le"], "wav", 22050), 22050),
  "resampled to 16 kHz": (marked) => at(through(marked, ["-ar", "16000", "-c:a", "pcm_f32le"], "wav", 16000), 16000),
  "resampled to 8 kHz": (marked) => at(through(marked, ["-ar", "8000", "-c:a", "pcm_f32le"], "wav", 8000), 8000),
  "telephone band (300–3400 Hz, 8 kHz)": (marked) => at(through(marked, ["-af", "highpass=f=300,lowpass=f=3400", "-ar", "8000", "-c:a", "pcm_s16le"], "wav", 8000), 8000),
  "20 dB quieter, 16-bit": codec(["-af", "volume=-20dB", "-c:a", "pcm_s16le"], "wav"),
  "9 dB louder, clipped": (marked) => at(marked.map((value) => Math.max(-1, Math.min(1, value * 2.82)))),
  "noise 30 dB under the sound": noisy(30),
  "noise 20 dB under the sound": noisy(20),
  "noise 10 dB under the sound": noisy(10),
  "another recording mixed in at the same level": (marked, { others, index }) => {
    const second = others[(index + 1) % others.length]!;
    const scale = rms(marked) / Math.max(1e-9, rms(second));
    return at(marked.map((value, i) => value + scale * (second[i % second.length] ?? 0)));
  },
  "another recording mixed in 10 dB louder": (marked, { others, index }) => {
    const second = others[(index + 1) % others.length]!;
    const scale = (3.16 * rms(marked)) / Math.max(1e-9, rms(second));
    return at(marked.map((value, i) => value + scale * (second[i % second.length] ?? 0)));
  },
  "excerpt 10 s, mp3 96": excerpt(10),
  "excerpt 5 s, mp3 96": excerpt(5),
  "excerpt 3 s, mp3 96": excerpt(3),
  "excerpt 2 s, mp3 96": excerpt(2),
  "excerpt 1 s, mp3 96": excerpt(1),
  "bass +8 dB, treble -8 dB": filter("bass=g=8,treble=g=-8"),
  "echo and reverberation": filter("aecho=0.8:0.7:40|90:0.4|0.25"),
  "dynamic compression": filter("acompressor=threshold=-24dB:ratio=6:attack=5:release=80:makeup=6"),
  "played through a small speaker into a room (band-limited, echo, noise, mp3 64)": (marked) => {
    const room = through(marked, ["-af", "highpass=f=200,lowpass=f=5000,aecho=0.6:0.5:25:0.3", "-c:a", "pcm_f32le"], "wav");
    const level = rms(room) / 10 ** (25 / 20);
    return at(through(room.map((value) => value + level * gauss()), ["-c:a", "libmp3lame", "-b:a", "64k"], "mp3"));
  },
  "1% faster (resampled)": filter(`asetrate=${rate}*1.01,aresample=${rate}`),
  "5% faster (resampled)": filter(`asetrate=${rate}*1.05,aresample=${rate}`),
  "25% faster (resampled)": filter(`asetrate=${rate}*1.25,aresample=${rate}`),
  "10% faster, pitch kept": filter("atempo=1.1"),
  "one semitone higher, tempo kept": filter(`asetrate=${rate}*1.0595,aresample=${rate},atempo=1/1.0595`),
};

const files = args.dir.split(",").flatMap((dir) => walk(dir, /\.(mp3|wav|flac|ogg|m4a|opus|mp4|webm)$/i));
const length = Math.round(Number(args.seconds) * rate);
const hosts: Array<{ name: string; sound: Float32Array }> = [];
const stride = Math.max(1, Math.floor(files.length / (Number(args.clips) * 2)));
for (let i = 0; i < files.length && hosts.length < Number(args.clips); i += stride) {
  let sound: Float32Array;
  try {
    sound = samples(files[i]!, rate);
  } catch {
    continue;
  }
  // A long recording gives several hosts, a quiet or very short one none.
  for (let offset = Math.min(2 * rate, Math.max(0, sound.length - length)); offset + rate * 4 <= sound.length && hosts.length < Number(args.clips); offset += length * 3) {
    const piece = sound.slice(offset, offset + length);
    if (rms(piece) < 0.003) continue;
    hosts.push({ name: `${path.basename(files[i]!)}@${Math.round(offset / rate)}s`, sound: piece });
    if (!/\.wav$/i.test(files[i]!) || hosts.filter((host) => host.name.startsWith(path.basename(files[i]!))).length >= 4) break;
  }
}
console.log(`hosts: ${hosts.length} pieces of up to ${args.seconds} s from ${files.length} files; ${rate} Hz mono; strength ${args.strength}`);

const tally = new Map<string, { found: number; total: number; scores: number[]; balance?: number }>();
const nulls: number[] = [];
const balanceNulls: number[] = [];
let nullHits = 0;
const ratios: number[] = [];
let embedMs = 0;
let embedSeconds = 0;
let detectMs = 0;
let detectSeconds = 0;
try {
  const originals = hosts.map((host) => host.sound);
  for (const [index, host] of hosts.entries()) {
    const marked = host.sound.slice();
    let started = performance.now();
    ratios.push(embedAudioMark(marked, rate, key, { strength: Number(args.strength) }).snr);
    embedMs += performance.now() - started;
    embedSeconds += marked.length / rate;
    for (const [sound, candidate] of [[host.sound, key], [host.sound, other], [marked, other]] as const) {
      started = performance.now();
      const verdict = detectAudioMark(sound, rate, candidate);
      detectMs += performance.now() - started;
      detectSeconds += sound.length / rate;
      nulls.push(verdict.score);
      balanceNulls.push(verdict.balanceScore ?? 0);
      if (verdict.detected) nullHits++;
    }
    for (const [name, attack] of Object.entries(attacks)) {
      if (only && !only.some((part) => name.includes(part))) continue;
      try {
        const copy = attack(marked, { others: originals, index });
        const verdict = detectAudioMark(copy.sound, copy.rate, key);
        const entry = tally.get(name) ?? { found: 0, total: 0, scores: [] };
        entry.total++;
        if (verdict.detected) entry.found++;
        entry.scores.push(verdict.score);
        if (verdict.layer === "balance") entry.balance = (entry.balance ?? 0) + 1;
        tally.set(name, entry);
      } catch (error) {
        console.log(`  ${name}: ${String(error).split("\n")[0]}`);
      }
    }
    console.log(`  ${index + 1}/${hosts.length} ${host.name} (${(host.sound.length / rate).toFixed(1)} s)`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log(`sound over mark: median ${median(ratios).toFixed(1)} dB (lowest ${Math.min(...ratios).toFixed(1)}); embedding ${(embedMs / embedSeconds).toFixed(1)} ms and detection ${(detectMs / detectSeconds).toFixed(1)} ms per second of sound`);
console.log(`unmarked or wrong key: ${nullHits}/${nulls.length} detections; sequence: highest score ${Math.max(...nulls).toFixed(2)}, median ${median(nulls).toFixed(2)}; band balance (searched): highest ${Math.max(...balanceNulls).toFixed(2)}, median ${median(balanceNulls).toFixed(2)}`);
for (const [name, entry] of tally) {
  console.log(`${name.padEnd(78)} ${String(entry.found).padStart(3)}/${entry.total}   score median ${median(entry.scores).toFixed(1)}, lowest ${Math.min(...entry.scores).toFixed(1)}${entry.balance ? `   (${entry.balance} by the band balance)` : ""}`);
}

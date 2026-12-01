/**
 * Decoding and encoding for the benches, through the ffmpeg command line. The
 * library itself never touches a codec.
 */
import { spawnSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import type { RgbaImage } from "../src/index.ts";

export function ffmpeg(args: string[], input?: Uint8Array): Buffer {
  const run = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { input, maxBuffer: 1 << 30 });
  if (run.status !== 0) throw new Error(`ffmpeg ${args.join(" ")}\n${run.stderr.toString().slice(-600)}`);
  return run.stdout;
}

export function probe(file: string): { width: number; height: number; duration: number; fps: number } {
  const run = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,r_frame_rate:format=duration", "-of", "json", file], { encoding: "utf8" });
  const info = JSON.parse(run.stdout) as { streams: Array<{ width: number; height: number; r_frame_rate: string }>; format: { duration: string } };
  const [n, d] = info.streams[0]!.r_frame_rate.split("/").map(Number) as [number, number];
  return { width: info.streams[0]!.width, height: info.streams[0]!.height, duration: Number(info.format.duration), fps: n / (d || 1) };
}

/** `count` frames spread evenly over a video, as RGBA pictures. */
export function frames(file: string, count: number): RgbaImage[] {
  const { width, height, duration } = probe(file);
  const rate = Math.max(0.2, count / Math.max(0.5, duration));
  const raw = ffmpeg(["-i", file, "-vf", `fps=${rate.toFixed(4)}`, "-frames:v", String(count), "-f", "rawvideo", "-pix_fmt", "rgba", "-"]);
  const size = width * height * 4;
  const out: RgbaImage[] = [];
  for (let offset = 0; offset + size <= raw.length; offset += size) out.push({ data: new Uint8Array(raw.buffer, raw.byteOffset + offset, size), width, height });
  return out;
}

/** Mono samples of any audio or video file at `rate`. */
export function samples(file: string, rate: number): Float32Array {
  const raw = ffmpeg(["-i", file, "-vn", "-ac", "1", "-ar", String(rate), "-f", "f32le", "-"]);
  return new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length - (raw.length % 4)));
}

export function walk(root: string, pattern: RegExp, out: string[] = []): string[] {
  for (const name of readdirSync(root).sort()) {
    const full = path.join(root, name);
    if (statSync(full).isDirectory()) walk(full, pattern, out);
    else if (pattern.test(name)) out.push(full);
  }
  return out;
}

export function options(defaults: Record<string, string>): Record<string, string> {
  const out = { ...defaults };
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i]!;
    if (!arg.startsWith("--")) continue;
    const next = process.argv[i + 1];
    out[arg.slice(2)] = next === undefined || next.startsWith("--") ? "1" : next;
  }
  return out;
}

export const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? Number.NaN;

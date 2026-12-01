/**
 * Robustness of the frame mark on real clips: blends the overlay onto every
 * frame with ffmpeg (as a render pipeline would), encodes with H.264, applies
 * what a copy of a video meets (re-encodes at low quality, reduction, other
 * codecs, crops, a screen recording, mirroring, speed) and reports how often
 * the detector finds the mark in a dozen frames, and what it says about the
 * same clips unmarked.
 *
 *   node bench/video.ts --dir <folder of videos> [--clips 12] [--amplitude 3] [--tiles 4] [--only "crf 33,480p"]
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { derivePixelKey, detectFrameMark, frameMarkOverlayPgm, FRAME_MARK_AMPLITUDE, FRAME_MARK_TILES } from "../src/index.ts";
import { ffmpeg, frames, median, options, probe, walk } from "./media.ts";

const args = options({ clips: "12", amplitude: String(FRAME_MARK_AMPLITUDE), tiles: String(FRAME_MARK_TILES), frames: "12", crf: "23" });
if (!args.dir) throw new Error("--dir <folder of videos> is required");
const only = args.only?.split(",");
const key = await derivePixelKey("bench-key-0123456789abcdef0123456789abcdef");
const other = await derivePixelKey("another-key-0123456789abcdef0123456789abcdef");
const work = mkdtempSync(path.join(tmpdir(), "apertaluce-video-"));
mkdirSync(work, { recursive: true });

const x264 = (crf: number) => ["-c:v", "libx264", "-preset", "medium", "-crf", String(crf), "-pix_fmt", "yuv420p", "-an"];
type Attack = (input: string, output: string, info: { width: number; height: number }) => void;
const even = (value: number) => 2 * Math.round(value / 2);
const attacks: Record<string, Attack> = {
  "as encoded": (i, o) => ffmpeg(["-i", i, "-c", "copy", o]),
  "h264 crf 28": (i, o) => ffmpeg(["-i", i, ...x264(28), o]),
  "h264 crf 33": (i, o) => ffmpeg(["-i", i, ...x264(33), o]),
  "h264 crf 38": (i, o) => ffmpeg(["-i", i, ...x264(38), o]),
  "h264 500 kbit/s": (i, o) => ffmpeg(["-i", i, "-c:v", "libx264", "-b:v", "500k", "-pix_fmt", "yuv420p", "-an", o]),
  "480p, crf 28": (i, o) => ffmpeg(["-i", i, "-vf", "scale=-2:480", ...x264(28), o]),
  "360p, crf 28": (i, o) => ffmpeg(["-i", i, "-vf", "scale=-2:360", ...x264(28), o]),
  "240p, crf 28": (i, o) => ffmpeg(["-i", i, "-vf", "scale=-2:240", ...x264(28), o]),
  "hevc crf 30": (i, o) => ffmpeg(["-i", i, "-c:v", "libx265", "-crf", "30", "-pix_fmt", "yuv420p", "-an", "-x265-params", "log-level=error", o]),
  "vp9 crf 36": (i, o) => ffmpeg(["-i", i, "-c:v", "libvpx-vp9", "-crf", "36", "-b:v", "0", "-deadline", "realtime", "-cpu-used", "6", "-an", o.replace(/\.mp4$/, ".webm")]),
  "12 frames per second, crf 28": (i, o) => ffmpeg(["-i", i, "-vf", "fps=12", ...x264(28), o]),
  "1.25x speed, crf 28": (i, o) => ffmpeg(["-i", i, "-vf", "setpts=PTS/1.25", ...x264(28), o]),
  "crop to 70%, crf 28": (i, o, m) => ffmpeg(["-i", i, "-vf", `crop=${even(m.width * 0.7)}:${even(m.height * 0.7)}`, ...x264(28), o]),
  "crop a corner (50%), crf 28": (i, o, m) => ffmpeg(["-i", i, "-vf", `crop=${even(m.width * 0.5)}:${even(m.height * 0.5)}:0:0`, ...x264(28), o]),
  "mirrored, crf 28": (i, o) => ffmpeg(["-i", i, "-vf", "hflip", ...x264(28), o]),
  "turned a quarter, crf 28": (i, o) => ffmpeg(["-i", i, "-vf", "transpose=1", ...x264(28), o]),
  "turned 7°, crf 28": (i, o) => ffmpeg(["-i", i, "-vf", "rotate=7*PI/180:fillcolor=black", ...x264(28), o]),
  "screen recording (0.6x in a 1280x720 desktop), crf 28": (i, o, m) =>
    ffmpeg(["-i", i, "-vf", `scale=${even(m.width * 0.6)}:${even(m.height * 0.6)},pad=1280:720:160:96:color=0x20242c`, ...x264(28), o]),
  "brighter and more contrast, crf 28": (i, o) => ffmpeg(["-i", i, "-vf", "eq=brightness=0.06:contrast=1.2", ...x264(28), o]),
  "phone-size share (360p, 300 kbit/s)": (i, o) => ffmpeg(["-i", i, "-vf", "scale=-2:360", "-c:v", "libx264", "-b:v", "300k", "-pix_fmt", "yuv420p", "-an", o]),
};

const clips = walk(args.dir, /\.(mp4|webm|mov|mkv)$/i).filter((file) => !/\.lg\./.test(file));
const step = Math.max(1, Math.floor(clips.length / Number(args.clips)));
const chosen = clips.filter((_, index) => index % step === 0).slice(0, Number(args.clips));
console.log(`clips: ${chosen.length} of ${clips.length} under ${args.dir}; overlay amplitude ${args.amplitude}, ${args.tiles} tiles per short side, first encode crf ${args.crf}`);

const frameCount = Number(args.frames);
const tally = new Map<string, { found: number; total: number; scores: number[] }>();
const nulls: number[] = [];
let nullHits = 0;
const psnrs: number[] = [];
try {
  for (const [index, clip] of chosen.entries()) {
    const info = probe(clip);
    const overlay = path.join(work, "overlay.pgm");
    writeFileSync(overlay, frameMarkOverlayPgm(info.width, info.height, key, { amplitude: Number(args.amplitude), tilesPerShortSide: Number(args.tiles) }));
    const marked = path.join(work, `marked-${index}.mp4`);
    // The luma plane alone meets the overlay: grey planes are plain data, so no range conversion moves the mid grey.
    ffmpeg([
      "-i", clip, "-loop", "1", "-i", overlay,
      "-filter_complex", "[0:v]format=yuv420p,extractplanes=y+u+v[y][u][v];[1:v]format=gray[o];[y][o]blend=all_mode=grainmerge:shortest=1[ym];[ym][u][v]mergeplanes=0x001020:yuv420p[v]",
      "-map", "[v]", ...x264(Number(args.crf)), marked,
    ]);
    // How far the marked encode is from the same encode without the mark.
    const plain = path.join(work, `plain-${index}.mp4`);
    ffmpeg(["-i", clip, "-vf", "format=yuv420p", ...x264(Number(args.crf)), plain]);
    const quality = ffmpeg(["-i", marked, "-i", plain, "-lavfi", "psnr=stats_file=-", "-f", "null", "-"]).toString();
    const values = [...quality.matchAll(/psnr_y:([\d.]+)/g)].map((match) => Number(match[1]));
    if (values.length) psnrs.push(median(values));

    for (const candidate of [key, other]) {
      const verdict = detectFrameMark(frames(plain, frameCount), candidate);
      nulls.push(verdict.score);
      if (verdict.detected) nullHits++;
    }
    const wrongKey = detectFrameMark(frames(marked, frameCount), other);
    nulls.push(wrongKey.score);
    if (wrongKey.detected) nullHits++;

    for (const [name, attack] of Object.entries(attacks)) {
      if (only && !only.some((part) => name.includes(part))) continue;
      const output = path.join(work, `attack-${index}.mp4`);
      let produced = output;
      try {
        attack(marked, output, info);
        if (name.startsWith("vp9")) produced = output.replace(/\.mp4$/, ".webm");
        const verdict = detectFrameMark(frames(produced, frameCount), key);
        const entry = tally.get(name) ?? { found: 0, total: 0, scores: [] };
        entry.total++;
        if (verdict.detected) entry.found++;
        entry.scores.push(verdict.score);
        tally.set(name, entry);
      } catch (error) {
        console.log(`  ${name}: ${String(error).split("\n")[0]}`);
      }
    }
    console.log(`  ${index + 1}/${chosen.length} ${path.basename(clip)} ${info.width}x${info.height}`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log(`marked against plain encode: luma PSNR median ${median(psnrs).toFixed(1)} dB`);
console.log(`unmarked or wrong key: ${nullHits}/${nulls.length} detections; highest score ${Math.max(...nulls).toFixed(2)}, median ${median(nulls).toFixed(2)}`);
for (const [name, entry] of tally) {
  console.log(`${name.padEnd(58)} ${String(entry.found).padStart(3)}/${entry.total}   score median ${median(entry.scores).toFixed(1)}, lowest ${Math.min(...entry.scores).toFixed(1)}`);
}

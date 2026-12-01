# apertaluce

Keyed, invisible marks for pictures, sound and video that survive re-encoding and editing.
Pure TypeScript, no dependencies; runs in Node, Bun, Deno, browsers and edge runtimes.

A mark says one thing: this content was marked with this key. It carries no payload. Reading
or forging it needs the key. The library works on raw pixels and samples and never touches a
codec: decoding and encoding stay with the host.

```ts
import { derivePixelKey, embedPixelMark, detectPixelMark } from "apertaluce/image";
import { deriveAudioKey, createAudioMarker, embedAudioMark, detectAudioMark } from "apertaluce/audio";
import { frameMarkOverlayPgm, detectFrameMark } from "apertaluce/video";

const pixels = await derivePixelKey(secret);
embedPixelMark(rgba, pixels);                 // in place
detectPixelMark(suspectRgba, pixels).detected;

const sounds = await deriveAudioKey(secret);
embedAudioMark([left, right], 44_100, sounds); // in place; or createAudioMarker() for a stream
detectAudioMark(suspectSamples, 48_000, sounds).detected;

// Video: blend one grey plane onto the luma of every frame (ffmpeg: blend=all_mode=grainmerge),
// then read a dozen frames of the suspect.
const overlay = frameMarkOverlayPgm(1280, 720, pixels);
detectFrameMark(frames, pixels).detected;
```

## How it works

**Pictures.** One keyed, band-limited noise tile is repeated across the picture and added to
its luminance. The detector folds the suspect at a candidate tile period and correlates the
fold with the key tile over every shift at once, so scale is the period and a crop is a
shift. A few sinusoids in the tile show up as sharp points in the suspect's spectrum; from
them the detector reads rotation, mirroring and stretch.

**Video.** The same tile at the same place in every frame. The mean of several frames keeps
the mark and blurs the moving picture away.

**Sound.** Two layers. A keyed noise sequence, repeated every two seconds, is added under the
sound and shaped to follow its spectrum; the detector divides the sound by its own smoothed
spectrum, folds at the period and correlates. A second layer nudges the level difference of
neighbouring bands onto a keyed grid; it is read from copies whose waveform no longer lines
up (another tempo, another speed).

## Measured

Benches are in `bench/` and go through the ffmpeg command line. Scores are in standard
deviations of the detector's own correlation surface; "found" is the count over the cut.

**Sound, sequence layer** (`bench/audio.ts`, 2026-12-01: four 20-second pieces of recorded
speech, 44.1 kHz; sound over mark 30.8 dB, median). Found in 4 of 4 after each of: 16-bit
WAV; MP3 128, 64 and 32 kbit/s; AAC 96 and 48; Opus 64, 24 and 12; Vorbis q2; MP3 → AAC →
MP3; resampling to 48, 22.05, 16 and 8 kHz; telephone band; 20 dB quieter; clipped; noise
30, 20 and 10 dB under the sound; another recording mixed in at the same level and 10 dB
louder; excerpts of 10, 5, 3, 2 and 1 second (the 1-second excerpts scored 6.8 at the
lowest, against a cut of 6.5); bass and treble; echo; dynamic compression; band-limited with
echo, noise and MP3 64. Unmarked pieces and marked pieces read with another key: 0 of 12,
highest score 4.65.

**Sound, band balance** (same bench, three pieces of 20 seconds, both layers on; sound over
mark 27.8 dB): 10% faster with pitch kept, 3 of 3; 5% faster (resampled), 3 of 3. Not
found: 1% faster, 25% faster, one semitone higher with tempo kept (0 of 3 each). Unmarked
or another key: highest 5.02 against a cut of 8.5.

**Video** (`bench/video.ts`, 2026-12-01: ten 8-second clips of 800×500, overlay amplitude 3,
first encode H.264 CRF 23, twelve frames read). Found in 10 of 10 after each of: H.264 CRF
28, 33 and 38; 500 kbit/s; 480p, 360p and 240p; HEVC CRF 30; VP9 CRF 36; 12 frames per
second; 1.25× speed; crop to 70%; a quarter of the frame; mirrored; turned a quarter; turned
7°; a 0.6× screen recording inside a desktop; brighter with more contrast; 360p at 300
kbit/s. At amplitude 2 the quarter-frame crop was found in 9 of 10, the rest in 10 of 10.
Unmarked clips and another key: 0 of 30, highest score 5.64 against a cut of 7.5.

**Pictures**: measured in the application this code came from, on 30 flat and 30 textured
pictures; the bench has not moved here yet.

## Limits

- Nobody has listened to marked sound or watched marked video under controlled conditions:
  the levels come from masking rules and the numbers above, not from a listening test.
- Sound whose speed changed by 1%, by 25%, or whose pitch alone changed is not recognised.
- The sound bench covers speech; music has not been measured.
- A sound shorter than about a second, or a video frame smaller than about 200 pixels, holds
  too little of a mark to read.
- Whoever holds the key can mark anything. The mark proves the key was used, not who used it.

## Releasing

`gh workflow run release.yml -R lofcz/apertaluce -f release_type=patch`. The first publish of
the package name and its trusted publisher: `npm run bootstrap:publish` (interactive).

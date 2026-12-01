# Measured

## Picture mark, scheme 2 (2026-12-01)

Scheme 1 wrote one coarse pattern at 1 to 3.2 grey levels everywhere. It showed as a film over
flat colour and as mottling beside lines. Scheme 2 writes a coarse part at 0.3 grey level
(dithered) and a fine part only into texture, 0.4 grey level per grey level of local fine detail.
Keys of scheme 1 do not read scheme 2 pictures and the other way round. The picture figures
further down this file are scheme 1.

Visibility: S-CIELAB colour difference (Zhang and Wandell's spatial filters without the negative
luminance lobe, 40 pixels per degree) between a picture and its marked copy. The measure has no
model of texture hiding noise, so textured pictures read higher than they look.

| picture (5 generated samples) | scheme 1 PSNR | scheme 2 PSNR | scheme 1 mean / 99th pct | scheme 2 mean / 99th pct |
| --- | --- | --- | --- | --- |
| photograph, classroom | 40.2 dB | 45.9 dB | 1.17 / 6.63 | 0.41 / 3.08 |
| photograph, town square | 39.4 dB | 41.3 dB | 1.27 / 6.43 | 0.69 / 3.89 |
| cartoon, flat colours | 42.8 dB | 52.8 dB | 0.84 / 6.60 | 0.16 / 1.15 |
| diagram, flat colours | 43.7 dB | 54.4 dB | 0.54 / 2.65 | 0.11 / 0.38 |
| painted illustration, texture everywhere | 38.7 dB | 41.8 dB | 2.12 / 9.91 | 1.10 / 6.46 |

Detector scores on the same five pictures (search cut 7.5 at the time of the run; it is 8 now):

| copy | scheme 1 median | scheme 2 median | scheme 2 found |
| --- | --- | --- | --- |
| unchanged | 19.4 | 22.8 | 5/5 |
| JPEG 50 | 17.1 | 21.1 | 5/5 |
| WebP 60 | 15.2 | 18.8 | 3/5 (the two flat pictures are lost) |
| half size, JPEG 80 | 16.5 | 10.0 | 4/5 |
| a quarter of the area, cut out | 14.1 | 12.4 | 5/5 |
| turned 33° | 14.4 | 23.0 | 5/5 |
| 256 px thumbnail, JPEG 80 | 9.8 | 5.1 | 0/5 |

Unmarked pictures: 1,083 scores (802 pictures as they are, a third of them also inside a page,
one key), no detection, highest 6.78, 99 % under 6.0, median 5.23. An exponential fit to the top
tenth gives about 1 in ten million for passing the cut of 8 (extrapolated).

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

**Pictures** (measured in the application this code came from, 2026-12-01: 30 flat and 30
textured pictures at 1024 px; that bench has not moved here yet). Flat set: found in 30 of
30 after JPEG 90 to 50, WebP 60, scaling 0.33 to 1.5, blur, noise, gamma, greyscale,
rotation by any angle, mirroring, crops down to a quarter of the area, screen captures,
masks over 40%, ten pen strokes, and combinations of these; 25 of 30 after brightening by
20%. Textured set: the same, except a quarter-area crop (21 of 30), a screen capture partly
off screen (24 of 30) and pen strokes with crop and mirror (21 of 30). Unmarked: 0 of 3,204
scores over the cut, highest 6.61 against 7.5.

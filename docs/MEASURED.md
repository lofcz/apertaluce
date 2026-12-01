# Measured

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

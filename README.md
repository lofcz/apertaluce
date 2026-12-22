# /apertaluce/

<p align="center">
  <a href="https://www.npmjs.com/package/apertaluce"><img src="https://img.shields.io/npm/v/apertaluce?style=flat-square&label=npm&color=111111" alt="npm" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-111111?style=flat-square" alt="MIT" /></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-20+-111111?style=flat-square" alt="node 20+" /></a>
  <a href="package.json"><img src="https://img.shields.io/badge/dependencies-0-111111?style=flat-square" alt="0 dependencies" /></a>
</p>

**[Try it in your browser](https://lofcz.github.io/apertaluce/)**: mark any number of pictures, lay a marked copy over its original, download it, draw on it and cut it in an editor, and have any picture checked for the mark.

---

```
   .------------------------------------------------------------------------.
   |  .--.                             __        __                 .--.    |
   |  |  |      ____ _____  ___  _____/ /_____ _/ /_  __________    |  |    |
   |  '--'     / __ `/ __ \/ _ \/ ___/ __/ __ `/ / / / / ___/ _ \   '--'    |
   |          / /_/ / /_/ /  __/ /  / /_/ /_/ / / /_/ / /__/  __/           |
   |   [+]    \__,_/ .___/\___/_/   \__/\__,_/_/\__,_/\___/\___/    [+]     |
   |              /_/                                                       |
   |  .--.                                                          .--.    |
   |  |  |               I n v i s i b l e   M a r k s              |  |    |
   |  '--'                                                          '--'    |
   '------------------------------------------------------------------------'
```

<p align="center">
  <a href="docs/MEASURED.md">measured</a>
  ·
  <a href="https://www.npmjs.com/package/apertaluce">npm</a>
</p>

Invisible marks for pictures, sound and video. Keyed, survive re-encoding and editing. No dependencies, no codecs, runs anywhere JavaScript does; the long loops of the picture and sound marks run in small compiled kernels where WebAssembly is at hand.

## Install

```bash
npm install apertaluce
```

Node 20+, Bun, Deno, browsers, edge runtimes. ESM with types.

```ts
import { derivePictureKey, embedPictureMark, detectPictureMark } from 'apertaluce/image';
import { derivePixelKey, embedPixelMark, detectPixelMark, pixelMarkRecord, verifyPixelMark } from 'apertaluce/image';
import { deriveAudioKey, embedAudioMark, detectAudioMark } from 'apertaluce/audio';
import { frameMarkOverlayPgm, detectFrameMark } from 'apertaluce/video';

const picture = await derivePictureKey(secret);
embedPictureMark(rgba, picture); // in place: three layers, read together
const found = detectPictureMark(suspect, picture);
found.detected; // the mark is there
found.bound; // and it belongs to this picture: not lifted from another

const pixels = await derivePixelKey(secret); // the tile alone
embedPixelMark(rgba, pixels);
const record = pixelMarkRecord(rgba, pixels); // keep it: the picture this mark was put in
detectPixelMark(suspect, pixels).detected;
verifyPixelMark(suspect, pixels, records).bound; // the picture is one you recorded

const sound = await deriveAudioKey(secret);
embedAudioMark([left, right], 44_100, sound); // in place
detectAudioMark(samples, 48_000, sound).detected;

const overlay = frameMarkOverlayPgm(1280, 720, pixels); // blend onto every frame's luma
detectFrameMark(frames, pixels).detected; // a dozen frames of the suspect
```

A mark says one thing: this was marked with this key. No payload. Making it and reading it need the key. Copying it does not: a mark can be lifted from a marked picture and laid on another (see Limits), so a found mark is a lead, and proof only on a picture you recorded when you marked it (`verifyPixelMark`). Decoding and encoding stay with the host: the library takes pixels and samples.

## Marks

| Mark    |                                                                                              |
| ------- | -------------------------------------------------------------------------------------------- |
| Picture | Three layers read together: the light of 16 × 16 cells on a keyed lattice (thumbnails, WebP, reduction, turned copies), a second lattice on cells of 32 px (pieces cut out and re-saved), and the keyed tile (crop, turn, screen capture, pen strokes); bound to its picture |
| Pixel   | The keyed tile alone: single-level grain on flat colour, lines and edges, stronger in texture; crop, turn, screen capture |
| Video   | The same tile on every frame; H.264/HEVC/VP9 re-encodes, reduction, crop, screen recording   |
| Sound   | Keyed sequence under the sound; MP3/AAC/Opus, resampling, trimming, noise, mixing, echo      |
| Sound   | Keyed balance of neighbouring bands; another tempo, another speed (partly, see Limits)       |

## API

`apertaluce/image`:

| Function                                        |                                                        |
| ----------------------------------------------- | ------------------------------------------------------ |
| `derivePictureKey(secret, id?, options?)`       | Key of the picture mark (all layers) from a secret of 128 bits or more |
| `embedPictureMark(image, key, options?)`        | Marks RGBA pixels in place, light then tile; returns the PSNR |
| `detectPictureMark(image, key)`                 | `detected`, `bound`, `score`, what each layer read, the copy's turn |
| `derivePixelKey(secret, id?, scheme?)`          | Key of the tile alone                                  |
| `embedPixelMark(image, key, options?)`          | Marks RGBA pixels in place; returns the PSNR           |
| `detectPixelMark(image, key, options?)`         | `detected`, `score` and the `cut` it was held against, rotation, mirroring |
| `pixelMarkRecord(marked, key)`                  | What to keep of a marked picture: key id and fingerprint |
| `verifyPixelMark(image, key, records, options?)`| `detectPixelMark`, and `bound`: the picture is a recorded one |
| `pixelMarkPlane(width, height, key, tiles?)`    | The mark alone, for pipelines that add it themselves   |
| `pictureFingerprint(image)`                     | 256-bit perceptual fingerprint, 64 hex digits          |
| `fingerprintDistance(a, b)`                     | Bits two fingerprints differ in                        |

`apertaluce/audio`:

| Function                                        |                                                        |
| ----------------------------------------------- | ------------------------------------------------------ |
| `deriveAudioKey(secret, id?)`                   | Key from a secret of 128 bits or more                  |
| `embedAudioMark(channels, rate, key, options?)` | Marks Float32 samples in place; returns sound over mark |
| `createAudioMarker(key, rate, options?)`        | Streaming: `process(chunk)`, `flush()`, `delay`        |
| `detectAudioMark(channels, rate, key, options?)`| `detected`, `score`, `layer`, tempo and pitch          |
| `resample(samples, from, to)`                   | Windowed-sinc rate conversion                          |

`apertaluce/video`:

| Function                                        |                                                        |
| ----------------------------------------------- | ------------------------------------------------------ |
| `frameMarkOverlay(width, height, key, options?)`| Grey plane, 128 = leave the pixel                      |
| `frameMarkOverlayPgm(...)`                      | The same as a PGM file for ffmpeg                      |
| `detectFrameMark(frames, key, options?)`        | Reads the mean of the frames, then single frames       |

```bash
# One overlay for the whole video; only the luma plane meets it.
ffmpeg -i in.mp4 -loop 1 -i overlay.pgm -filter_complex \
  "[0:v]format=yuv420p,extractplanes=y+u+v[y][u][v];[1:v]format=gray[o];[y][o]blend=all_mode=grainmerge:shortest=1[m];[m][u][v]mergeplanes=0x001020:yuv420p" out.mp4
```

Options: `maxDistance` (verifying: bits a copy's fingerprint may differ from a record's, 40 unless set), `strength` (picture, sound; under 1 the picture mark's light is eased too), `cuts: false` (picture key: no second lattice, a smaller change, pieces read by the tile alone), `balance: false` (sound: skip the second layer and its 0.2 s delay), `search: false` (sound: skip the tempo and pitch search), `amplitude` and `tilesPerShortSide` (video).

## Measured

Full tables in [docs/MEASURED.md](docs/MEASURED.md). Found / tried, 2026-12-01 and, for the picture mark, 2026-12-07 with `bench/picture.ts --stack` (the suite behind the tile's row is not in the repository; `bench/picture.ts` runs a like one on the demo's five pictures):

| Mark             | Hosts             | Held                                                           | Unmarked |
| ---------------- | ----------------- | -------------------------------------------------------------- | -------- |
| Picture          | 159 screenshots, 800×500 | found in 4,214 of 4,293 copies, bound in 3,496: every whole copy down to a 256 px thumbnail, WebP 60, in a page with JPEG, turned 7° at 0.7 with JPEG 75; every 400 px piece saved as JPEG 80; 120 of 159 pieces halved and saved as JPEG 80 | 0/2,862 |
| Pixel (tile)     | 29 pictures       | JPEG 50, half size, crop, turn, mirror, pen strokes, screen capture to 0.5 | 0/2,162  |
| Video            | 10 clips          | CRF 38, 240p, HEVC, VP9, quarter crop, screen recording        | 0/30     |
| Sound, sequence  | 4 speech pieces   | MP3 32, Opus 12, telephone band, 1 s excerpt, noise at 10 dB   | 0/12     |
| Sound, balance   | 3 speech pieces   | 10% faster with pitch kept, 5% faster                          | 0/9      |

## Limits

- Nobody has listened to marked sound or watched marked video under controlled conditions. The levels come from masking rules and the numbers above.
- Sound 1% faster, 25% faster, or shifted in pitch alone is not recognised.
- The sound bench covers speech. Music has not been measured.
- Under about a second of sound there is too little mark to read.
- The tile's figures are for 1024 px and more on the short side. On 159 flat screenshots of 800×500 the tile alone was found in 80 after JPEG 50 and in none after WebP 60 or after half size with JPEG 80; the picture mark in all 159 of each ([measured](docs/MEASURED.md)).
- The picture mark reads a piece that has lost its grain only at eight sizes (as marked, 0.5, 0.75, 2/3, 1.5, 2, 1.25, 0.25) and not under pen strokes; of 159 pieces halved and saved as JPEG 80 it read 120. More contrast on a picture with white in it is not undone (contrast × 1.10 then WebP 60: 0 of 6); less contrast, a darker copy and gamma 1.1 are (6 of 6 each).
- The picture mark changes more than the tile alone: 41.7 to 45.7 dB, median 42.7, on the screenshots against about 53. The light's part follows what the picture hides: 0.75 of a grey level on flat colour, up to 6 beside an edge and in texture; paper white gets one level, the same all over. On flat parts the slow change measured 0.54 to 0.60 levels (root mean square). Nobody but the author has compared marked and plain pictures.
- A piece of a flat page that was cut out, then halved and compressed, is mostly not read (38 of 159): flat colour hides too little light for the second lattice. A piece at its own size is read by the tile.
- Saying no takes the picture mark longest: an unmarked 800×500 picture took 1.8 to 2.1 s on one laptop core (a marked one 0.12 to 0.18 s), every layer and every size of a piece being tried first.
- The tile does not touch lines and edges: they get the single-level grain flat colour gets. So a flat drawing saved as WebP, or reduced to under a half and compressed, is not recognised by the tile alone, and no thumbnail of 400 px or less is. The picture mark's light is what reads those.
- Whoever holds the key can mark anything. The mark proves the key was used, not who used it.
- Whoever holds a marked picture can copy the tile. Every picture of a key carries the same one; estimated from one marked picture without the key and laid on an unmarked photograph, it was found in 4 of 4 tries ([measured](docs/MEASURED.md)). Two answers. The picture mark is `bound` only where the mark lies as that picture's own content says: a change moved from one screenshot to another was bound in 1 of 318 (two screenshots of one layout share their coarse light), with nothing kept by the host; the tile's part of that binding is worth about 11 bits, so it shows a mark was not casually moved, and is not proof. For proof, `verifyPixelMark`: a found mark is `bound` only where the picture's fingerprint is one you recorded when marking. A piece cut out is found and stays unbound either way.
- Sound and video repeat one sequence and one tile the same way and have no record to be held against. Copying their marks has not been tried.

## Develop

```bash
npm run tsc && npm test
npm run build:kernel                                   # after a change in native/; needs clang with wasm32 and wasm-ld
npm run build:demo                                     # the demo page, into site/ (serve that folder to look at it); its editor's packages are demo/editor's own
node bench/picture.ts                                  # the pictures of the demo, or --dir <folder>; needs ffmpeg and ImageMagick
node bench/audio.ts --dir <folder of audio or video>   # needs ffmpeg
node bench/video.ts --dir <folder of videos>
```

Release: `gh workflow run release.yml -R lofcz/apertaluce -f release_type=minor`. First publish of a new package name: `npm run bootstrap:publish` (npm login, publish, trusted publisher).

## License

MIT

# Measured

## Picture mark: nothing follows a stroke (apertaluce 0.6, 2026-12-01)

0.3 wrote a share of the mark onto the strokes of lines and edges; 0.4 and 0.5 added the part for
thumbnails there, at long wavelengths. Both show: an outline changed in runs gets thicker and
thinner, and the difference to the original traces every border of the picture. All of it is
gone. A thumbnail of a marked picture is no longer read by the mark (the `thumbnail` option is
removed); the fingerprint is what recognises a whole picture made small.

What the embedder writes now:

- everywhere, flat colour, lines, edges and text alike: the coarse part at 0.40 grey level and the
  fine part at 0.27, both by dithering, so single levels of grain and nothing else. On an outline
  the grain is that of the ground beside it;
- in texture, in proportion to the texture's own detail: 0.6 grey level of fine mark and 0.2 of
  coarse mark per grey level of detail (0.3: 0.4 and 0.05);
- texture is what has no flat ground in it. Where strokes of strong contrast stand with flat cells
  around them (line art, lettering, the outlines of a cartoon), however dense, it is a drawing,
  and gets the floors only.

The fine floor is new, and it is why this version reads better than 0.3.1 wherever a copy keeps
its grain: flat and soft ground has nothing of its own at that grain, so 0.27 grey level there
gives scores of 20 to 33 where 0.3.1 had 12 to 17.

### What it does to the picture

Eleven pictures at 1024 px, original against marked: PSNR, and the largest change of a single
pixel in grey levels.

| picture | 0.3.1 | 0.5.0 | 0.6.0 |
| --- | --- | --- | --- |
| cartoon | 46.7 dB, 14 | 40.5 dB, 40 | 52.5 dB, 9 |
| diagram | 50.5 dB, 13 | 46.6 dB, 33 | 52.5 dB, 4 |
| dovednost-diagramy--fotosynteza | 48.1 dB, 16 | 43.5 dB, 31 | 53.6 dB, 10 |
| dovednost-simulace--archimedes | 46.7 dB, 16 | 41.9 dB, 35 | 52.7 dB, 13 |
| hadej-chemicke-prvky-asistent | 44.8 dB, 16 | 39.7 dB, 36 | 47.2 dB, 16 |
| komunikace-s-rodici-stiznost | 47.4 dB, 16 | 42.1 dB, 34 | 49.2 dB, 16 |
| photo-square | 41.5 dB, 17 | 38.9 dB, 40 | 42.3 dB, 16 |
| photo-teacher | 46.1 dB, 15 | 41.9 dB, 33 | 46.8 dB, 16 |
| slovni-a-vetny-rozbor--rybar-graf | 47.5 dB, 15 | 42.7 dB, 34 | 53.2 dB, 15 |
| storybook | 41.9 dB, 17 | 38.7 dB, 34 | 44.3 dB, 16 |
| tvurce-tematickeho-planu | 44.9 dB, 15 | 40.6 dB, 34 | 46.1 dB, 15 |

The 29 pictures of the suite, medians per set (PSNR · mean S-CIELAB difference · its 99th
percentile on flat ground):

| set | 0.3.1 | 0.5.0 | 0.6.0 |
| --- | --- | --- | --- |
| samples | 46.1 dB · 0.41 · 0.52 | 40.6 dB · 0.81 · 0.58 | 46.8 dB · 0.36 · 0.51 |
| flat | 46.8 dB · 0.25 · 0.47 | 42.1 dB · 0.41 · 0.56 | 53.2 dB · 0.14 · 0.46 |
| soft | 46.3 dB · 0.55 · 1.02 | 41.1 dB · 1.15 · 1.62 | 47.9 dB · 0.44 · 1.00 |

A test holds the rule: in a flat drawing no pixel, on a line or off it, moves by more than two
levels, and the pixels of a line are changed no more than the ground.

### What a copy goes through

Same 29 pictures and 29 changes; the last column is 0.6 by set (samples · flat · soft).

| change to the copy | 0.3.1 | 0.5.0 | 0.6.0 | 0.6 by set |
| --- | --- | --- | --- | --- |
| unchanged | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| jpeg 75 | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| jpeg 50 | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| webp 60 | 26/29 | 29/29 | 20/29 | 3/5 · 5/12 · 12/12 |
| half size, jpeg 80 | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| quarter cut out | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| thumbnail 512 jpeg 80 | 2/29 | 28/29 | 4/29 | 3/5 · 0/12 · 1/12 |
| thumbnail 400 jpeg 80 | 1/29 | 21/29 | 1/29 | 1/5 · 0/12 · 0/12 |
| thumbnail 400 webp 75 | 0/29 | 13/29 | 0/29 | 0/5 · 0/12 · 0/12 |
| thumbnail 320 jpeg 80 | 0/29 | 16/29 | 0/29 | 0/5 · 0/12 · 0/12 |
| thumbnail 256 jpeg 80 | 0/29 | 10/29 | 0/29 | 0/5 · 0/12 · 0/12 |
| thumbnail 256 png | 3/29 | 24/29 | 3/29 | 2/5 · 1/12 · 0/12 |
| square cut from the middle, 400 px, jpeg 80 | 11/29 | 27/29 | 8/29 | 5/5 · 0/12 · 3/12 |
| stretched 1.3 wide, jpeg 85 | 29/29 | 29/29 | 28/29 | 5/5 · 12/12 · 11/12 |
| stretched to 0.75 wide, half size, jpeg 80 | 13/29 | 24/29 | 10/29 | 5/5 · 4/12 · 1/12 |
| half cut out, then half size, jpeg 80 | 26/29 | 29/29 | 18/29 | 4/5 · 3/12 · 11/12 |
| in a page 0.83, png | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 0.66, png | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 0.66, jpeg 80 | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 0.66, webp 82 | 18/29 | 25/29 | 14/29 | 3/5 · 0/12 · 11/12 |
| in a page 0.66 as a canvas draws it, png | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 0.8 as a canvas draws it, jpeg 85 | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 0.5, png | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 0.41, jpeg 85 | 23/29 | 29/29 | 12/29 | 3/5 · 5/12 · 4/12 |
| in a page 0.83, partly off screen | 29/29 | 29/29 | 28/29 | 5/5 · 12/12 · 11/12 |
| in a page 1.25 (zoomed), png | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| turned 7°, 0.7, jpeg 75 | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| mirrored, turned 33° | 29/29 | 29/29 | 28/29 | 5/5 · 12/12 · 11/12 |
| ten pen strokes, 70 % crop, mirrored | 14/29 | 13/29 | 26/29 | 4/5 · 12/12 · 10/12 |
| all | 601/841 | 752/841 | 577/841 | |

Against 0.3.1: the same or better on every copy that is not both reduced and compressed (and far
better under pen strokes with a crop and a mirror); lower where a flat picture is saved as WebP,
or reduced to under a half and compressed. A flat picture then holds the mark nowhere: the grain
on its flat colour is the first thing such a codec removes, and its edges are no longer written
on. Thumbnails are where 0.3.1 had them.

Unmarked pictures with the 0.6 detector (its reference tile no longer holds the thumbnail rings):
search, pictures and pages, 2,162 scores, none found, highest 6.38, 99 % under 5.92; the
copy's own frame, thumbnails of 512 to 256 px, 30 keys, 96,600 scores, highest 5.03, 1 over 5,
7 over 4.5, none over the cut of 5.8.

### Time

Marking a 1248×832 picture, one core of a desktop machine, milliseconds; the first calls in a
fresh process, then the level it settles at:

| | first calls | settled |
| --- | --- | --- |
| 0.3.1, Bun 1.4 | 51, 40, 24, 23 | 21 to 24 |
| 0.5.0 kernel, Bun 1.4 | 41, 14, 14, 14 | 14 to 15 |
| 0.6.0 kernel, Bun 1.4 | 19, 8, 13, 8 | 8 |
| 0.6.0 kernel, Node 26 | 20, 7, 7, 7 | 8 |
| 0.6.0 script alone, Bun 1.4 | 91, 53, 39, 35 | 27 to 29 |

## Picture mark: less change for the same reading, and a compiled kernel (apertaluce 0.5, 2026-12-01)

Withdrawn in 0.6: the part for thumbnails wrote onto edges. Kept for the record of what it measured; the kernel and the cut for the copy's own frame stay.

Three changes, none to the key or the scheme: pictures marked by 0.3.1 and 0.4.0 are read as before.

**The part for thumbnails is shaped for the picture.** The detector reads a small copy by the
phase of each ring bin of its folded, whitened pixels; the picture's own content already sits
in those bins. A keyed pattern written blind spends most of its energy where the picture is far
stronger or already agrees with the key. The embedder now works out the small copy first and
gives each bin what turns its phase toward the key's for the least energy (informed embedding).

**The copy's own frame has a cut of its own.** A thumbnail is found by the first aligned test:
the copy's own frame at its own proportions, one hypothesis where the aligned cut of 6.5 was set
for fourteen. Unmarked pictures reduced to 512, 400, 320 and 256 px as JPEG, 40 keys: 128,800
scores, highest 5.03, 1 over 5, 8 over 4.5, 79 over 4; the tail follows a normal one with about
20 looks, which puts passing 5.8 at about 1 in ten million (extrapolated). The cut is 5.8.
`detectPixelMark` now returns the `cut` its score was held against.

What each does, thumbnails of 512, 400, 320, 256 px as JPEG 80 and 400 px as WebP 75, 29
pictures, found of 145 (one key; the last three columns are the mean S-CIELAB difference by set,
samples · flat · soft):

| pattern for thumbnails | cut | found | difference |
| --- | --- | --- | --- |
| none | | 3 | 0.43 · 0.18 · 0.35 |
| keyed, amplitude 1 (0.4.0) | 6.5 | 67 | 1.00 · 0.43 · 1.44 |
| keyed, amplitude 1 | 5.8 | 106 | 1.00 · 0.43 · 1.44 |
| shaped, amplitude 1 | 5.8 | 116 | 0.96 · 0.42 · 1.36 |
| shaped, amplitude 0.8 (0.5) | 5.8 | 103 | 0.83 · 0.37 · 1.13 |
| shaped, amplitude 0.7 | 5.8 | 85 | 0.76 · 0.35 · 1.02 |
| shaped, amplitude 0.6 | 5.8 | 63 | 0.70 · 0.32 · 0.92 |

Shaped at 0.8 finds what the keyed pattern found at 1. `thumbnail` scales it further (0 leaves
the part out).

The whole suite, 29 pictures by 29 changes; the last column is 0.5 by set:

| change to the copy | 0.3.1 | 0.4.0 | 0.5 | 0.5 by set |
| --- | --- | --- | --- | --- |
| unchanged | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| jpeg 75 | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| jpeg 50 | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| webp 60 | 26/29 | 27/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| half size, jpeg 80 | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| quarter cut out | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| thumbnail 512 jpeg 80 | 2/29 | 27/29 | 28/29 | 5/5 · 12/12 · 11/12 |
| thumbnail 400 jpeg 80 | 1/29 | 15/29 | 21/29 | 5/5 · 6/12 · 10/12 |
| thumbnail 400 webp 75 | 0/29 | 8/29 | 13/29 | 2/5 · 1/12 · 10/12 |
| thumbnail 320 jpeg 80 | 0/29 | 8/29 | 16/29 | 4/5 · 2/12 · 10/12 |
| thumbnail 256 jpeg 80 | 0/29 | 7/29 | 10/29 | 3/5 · 1/12 · 6/12 |
| thumbnail 256 png | 3/29 | 20/29 | 24/29 | 5/5 · 12/12 · 7/12 |
| square cut from the middle, 400 px, jpeg 80 | 11/29 | 26/29 | 27/29 | 5/5 · 12/12 · 10/12 |
| stretched 1.3 wide, jpeg 85 | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| stretched to 0.75 wide, half size, jpeg 80 | 13/29 | 21/29 | 24/29 | 5/5 · 11/12 · 8/12 |
| half cut out, then half size, jpeg 80 | 26/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 0.83, png | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 0.66, png | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 0.66, jpeg 80 | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 0.66, webp 82 | 18/29 | 23/29 | 25/29 | 3/5 · 10/12 · 12/12 |
| in a page 0.66 as a canvas draws it, png | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 0.8 as a canvas draws it, jpeg 85 | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 0.5, png | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 0.41, jpeg 85 | 23/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 0.83, partly off screen | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 1.25 (zoomed), png | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| turned 7°, 0.7, jpeg 75 | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| mirrored, turned 33° | 29/29 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| ten pen strokes, 70 % crop, mirrored | 14/29 | 13/29 | 13/29 | 4/5 · 2/12 · 7/12 |
| all | 601/841 | 717/841 | 752/841 | |

A second key, same pictures (the columns say which version marked the picture; all read by 0.5):

| change to the copy | 0.3.1 | 0.4.0 | 0.5 | fingerprint within 40 bits |
| --- | --- | --- | --- | --- |
| unchanged | 29/29 | 29/29 | 29/29 | 29/29 |
| jpeg 50 | 29/29 | 29/29 | 29/29 | 29/29 |
| half size, jpeg 80 | 29/29 | 29/29 | 29/29 | 29/29 |
| quarter cut out | 29/29 | 29/29 | 29/29 | 0/29 |
| 0.66 resize, cut, png | 29/29 | 29/29 | 29/29 | 0/29 |
| thumbnail 512 jpeg 80 | 4/29 | 29/29 | 29/29 | 29/29 |
| thumbnail 400 jpeg 80 | 2/29 | 25/29 | 25/29 | 29/29 |
| thumbnail 320 jpeg 80 | 0/29 | 20/29 | 19/29 | 29/29 |
| thumbnail 256 jpeg 80 | 0/29 | 16/29 | 15/29 | 29/29 |
| thumbnail 160 jpeg 75 | 0/29 | 0/29 | 0/29 | 29/29 |

What it does to the picture, medians per set (PSNR · mean S-CIELAB difference · its 99th
percentile on flat ground):

| set | 0.3.1 | 0.4.0 | 0.5 |
| --- | --- | --- | --- |
| samples | 46.1 dB · 0.41 · 0.52 | 39.0 dB · 1.00 · 0.62 | 40.6 dB · 0.81 · 0.58 |
| flat | 46.8 dB · 0.25 · 0.47 | 40.9 dB · 0.47 · 0.61 | 42.1 dB · 0.41 · 0.56 |
| soft | 46.3 dB · 0.55 · 1.02 | 39.8 dB · 1.39 · 1.94 | 41.1 dB · 1.15 · 1.62 |

Unmarked pictures with the 0.5 detector, as they are and inside a page: 2,168 scores, none
found, highest 6.33, 99 % under 5.89.

**The two long loops of the embedder run in a compiled kernel** (`native/kernel.c`, WebAssembly
with SIMD, 17 kB inside the package). The script is still there: it is the reference the kernel is
held to, byte for byte (a test compares them on five sizes), and it runs where WebAssembly cannot.
Marking a 1248×832 picture, one core of a desktop machine, milliseconds; the first calls in a
fresh process, then the level it settles at:

| | first calls | settled |
| --- | --- | --- |
| 0.3.1, Bun 1.4 | 51, 40, 24, 23 | 21 to 24 |
| 0.4.0, Bun 1.4 | 91, 59, 90, 64 | 25 to 30 |
| 0.5 kernel, Bun 1.4 | 41, 14, 14, 14 | 14 to 15 |
| 0.5 kernel, Node 26 | 39, 15, 15, 15 | 14 to 16 |
| 0.5 script alone, Bun 1.4 | 112, 74, 101, 62 | 31 to 38 |

A process that marks a few pictures and goes away lives in the first column. Of the settled
14 ms: the amplitude maps 4 to 5, the pass over the pixels 6 to 7, working out the small copy 1,
shaping the pattern 0.7, copying in and out 0.8.

## Picture mark: the part for thumbnails (apertaluce 0.4, 2026-12-01)

Withdrawn in 0.6, see above.

A copy reduced to a third and less keeps only the lowest rings of the tile (wavelengths of 20
pixels and more in a 1024 px picture), and those are what shows as a film when written onto flat
colour. On flat colour anything under half a grey level is also rounded away by the reduction
itself. 0.4 writes those rings (a third tile, rings 3 to 12) only where the picture carries them:

- on the strokes of edges and lines that stand on flat ground: the amplitude there is 13 % of the
  step across the pixel, at most 8 grey levels, and the pixel moves by that times the pattern's
  value, which reaches 3 to 4 at its peaks. Measured on eleven pictures at 1024 px: the largest
  change of a single pixel is 31 to 40 grey levels (0.3.1: 13 to 17), always on a stroke;
- in ground that is busy throughout at that scale (not a lone outline, not an even slope): half
  of what Watson's rule gives for a masked coefficient, c^0.7 · t^0.3 with t = 0.35 grey level,
  at most 3 grey levels.

`embedPixelMark(image, key, { thumbnail: 0 })` leaves the part out (0 to 1 scales it).

Same 29 pictures as above; thumbnails by their longer side ("400" is 400×267 for a 3:2
picture). The third column is 0.4 by set: samples · flat · soft.

| change to the copy | 0.3.1 | 0.4 | 0.4 by set |
| --- | --- | --- | --- |
| unchanged | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| jpeg 75 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| jpeg 50 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| webp 60 | 26/29 | 27/29 | 4/5 · 11/12 · 12/12 |
| half size, jpeg 80 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| quarter cut out | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| thumbnail 512 jpeg 80 | 2/29 | 27/29 | 5/5 · 11/12 · 11/12 |
| thumbnail 400 jpeg 80 | 1/29 | 15/29 | 4/5 · 2/12 · 9/12 |
| thumbnail 400 webp 75 | 0/29 | 8/29 | 3/5 · 0/12 · 5/12 |
| thumbnail 320 jpeg 80 | 0/29 | 8/29 | 4/5 · 0/12 · 4/12 |
| thumbnail 256 jpeg 80 | 0/29 | 7/29 | 3/5 · 1/12 · 3/12 |
| thumbnail 256 png | 3/29 | 20/29 | 5/5 · 11/12 · 4/12 |
| square cut from the middle, 400 px, jpeg 80 | 11/29 | 26/29 | 5/5 · 12/12 · 9/12 |
| stretched 1.3 wide, jpeg 85 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| stretched to 0.75 wide, half size, jpeg 80 | 13/29 | 21/29 | 5/5 · 10/12 · 6/12 |
| half cut out, then half size, jpeg 80 | 26/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 0.83, png | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 0.66, png | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 0.66, jpeg 80 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 0.66, webp 82 | 18/29 | 23/29 | 3/5 · 8/12 · 12/12 |
| in a page 0.66 as a canvas draws it, png | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 0.8 as a canvas draws it, jpeg 85 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 0.5, png | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 0.41, jpeg 85 | 23/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 0.83, partly off screen | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 1.25 (zoomed), png | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| turned 7°, 0.7, jpeg 75 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| mirrored, turned 33° | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| ten pen strokes, 70 % crop, mirrored | 14/29 | 13/29 | 4/5 · 2/12 · 7/12 |
| all | 601/841 | 717/841 | |

What it costs, medians per set (PSNR · mean S-CIELAB difference · its 99th percentile on flat
ground), 0.3.1 then 0.4:

| set | 0.3.1 | 0.4 |
| --- | --- | --- |
| samples | 46.1 dB · 0.41 · 0.52 | 39.0 dB · 1.00 · 0.62 |
| flat | 46.8 dB · 0.25 · 0.47 | 40.9 dB · 0.47 · 0.61 |
| soft | 46.3 dB · 0.55 · 1.02 | 39.8 dB · 1.39 · 1.94 |

The measure has no model of an edge or of busy ground hiding a change, and that is where the
added change sits. Flat ground reads a little higher than before in the samples and the flat
set, and about twice as high in the soft set, whose "flat" ground is soft shading next to busy
areas. Nobody but the author has looked at 0.4 pictures yet.

A second run with another key (same pictures): thumbnails of 512, 400, 320, 256 and 160 px found
by the mark in 28/29, 22/29, 6/29, 5/29 and 0/29; medians of the score at 320 px 6.5, at the cut, so
which side a picture falls on changes with the key. The fingerprint of the marked picture was
within its cut of 40 bits for every one of those thumbnails (29/29 at each size, worst 28 bits at
160 px) and for none of the cut-out pieces.

Pictures marked by 0.3.1 are read by 0.4: unchanged, JPEG 50, half size as JPEG 80, a quarter
cut out, and reduced to 0.66 then cut, 29/29 each.

Unmarked pictures with the 0.4 detector: search 2,168 scores, none found, highest 6.33, fit
2.0e-6 for 7.5; aligned test 1,610 scores, highest 4.86, fit 2.9e-6 for 6.5 and 1.6e-5
for 6 (the cut stays at 6.5). Marking takes 23 to 24 ms per megapixel.

Published work does not go further down: no classical blind mark was found reported at a
quarter size with JPEG on top; learned marks are tested to 0.32 without JPEG; benchmarks leave
0.25 to fingerprints.

## Picture mark, scheme 3 (apertaluce 0.3.1, 2026-12-01)

Scheme 1 wrote one coarse pattern at 1 to 3.2 grey levels everywhere; it showed as a film over
flat colour and as mottling beside lines. Scheme 3 has three places to put the mark:

- everywhere, a coarse part at 0.44 grey level, written by dithering (single levels of grain);
  two thirds of its energy are eight synchronisation sinusoids, the rest keyed noise;
- in texture, a fine part at 0.4 grey level per grey level of local fine detail, with eight
  synchronisation sinusoids of its own at the grain of the texture;
- on the stroke of a line or an edge itself, 12 % of how far the pixels there differ from their
  surroundings (at most 3 grey levels), never on the flat ground beside it.

Keys of one scheme do not read pictures of another. Scheme 2 (0.2.0) was the same idea without
the second and third point and with far fainter synchronisation; its figures are the "0.2.0"
column below. The picture figures further down this file are scheme 1.

### What a copy goes through

29 pictures at 1024 px on the short side: 5 generated samples (2 photographs, a cartoon, a
diagram, a painted illustration), 12 screenshots of documents and interfaces (flat colour, text),
12 cover illustrations enlarged from small files (soft, no fine detail). "In a page" is the
picture reduced and set into a 1440 px page with a header, a side column and lines of text; "as a
canvas draws it" takes every pixel from its four nearest with nothing averaged first, which is
what a browser canvas does and what a real capture from Chromium behaved like. Each version at its own search cut (0.2.0: 8, 0.3: 7.5). The last
column is 0.3 by set: samples · flat · soft.

| change to the copy | 0.2.0 | 0.3 | 0.3 by set |
| --- | --- | --- | --- |
| unchanged | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| jpeg 75 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| jpeg 50 | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| webp 60 | 17/29 | 26/29 | 3/5 · 11/12 · 12/12 |
| half size, jpeg 80 | 23/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| quarter cut out | 27/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| thumbnail 400 jpeg 80 | 0/29 | 1/29 | 1/5 · 0/12 · 0/12 |
| thumbnail 256 jpeg 80 | 0/29 | 0/29 | 0/5 · 0/12 · 0/12 |
| in a page 0.83, png | 18/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 0.66, png | 18/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 0.66, jpeg 80 | 9/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 0.66, webp 82 | 3/29 | 18/29 | 3/5 · 3/12 · 12/12 |
| in a page 0.66 as a canvas draws it, png | not run | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 0.8 as a canvas draws it, jpeg 85 | not run | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 0.5, png | 25/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 0.41, jpeg 85 | 1/29 | 23/29 | 5/5 · 12/12 · 6/12 |
| in a page 0.83, partly off screen | 12/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| in a page 1.25 (zoomed), png | 29/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| turned 7°, 0.7, jpeg 75 | 17/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| mirrored, turned 33° | 20/29 | 29/29 | 5/5 · 12/12 · 12/12 |
| ten pen strokes, 70 % crop, mirrored | 0/29 | 14/29 | 4/5 · 3/12 · 7/12 |
| the 19 changes both were run on | 306/551 | 459/551 | |
| all 21 | | 517/609 | |

Not reached: thumbnails of 400 px and under, reductions to about 0.4 with JPEG on top, a flat
picture reduced and then saved as WebP, and a cropped, mirrored copy with pen strokes over it. A
mark that survives those on flat colour has to be a visible one. The fingerprint is for whole
pictures made small: on 17 pictures, thumbnails of 400, 256, 160 and 96 px (JPEG 75 to 80) were
all within its cut of 40 bits (worst 20).

### What it does to the picture

PSNR, mean S-CIELAB difference (Zhang and Wandell's spatial filters without the negative
luminance lobe, 40 pixels per degree), and the 99th percentile of that difference over the
pixels whose surroundings are flat. The measure has no model of texture hiding grain, so
textured pictures read higher than they look. Medians per set:

| set | 0.3: PSNR · mean · flat ground 99 % |
| --- | --- |
| samples | 46.1 dB · 0.41 · 0.52 |
| flat | 46.8 dB · 0.25 · 0.47 |
| soft | 46.3 dB · 0.55 · 1.02 |

Scheme 1 on the five samples: mean 0.54 to 2.12, PSNR 38.7 to 43.7 dB.

### Unmarked pictures

Search: 2,168 scores (1,084 pictures and pages, two keys), no detection, highest 6.33, 99 % under
5.88, median 4.97; an exponential fit to the top tenth gives 1.3e-6 for passing 7.5
(extrapolated). Aligned test alone: 1610 scores, highest 4.68; the fit gives 5.2e-7 for 6.5.

### Time

On one core of a desktop machine under Bun 1.4, medians: marking 20 to 22 ms per megapixel
(0.2.0: 37 to 46); reading a marked picture of 1 MP 79 to 119 ms; an unmarked one 630 to 820 ms
(every stage runs before the answer is no).

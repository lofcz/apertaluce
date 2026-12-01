# Measured

## Picture mark: the part for thumbnails (apertaluce 0.4, 2026-12-01)

A copy reduced to a third and less keeps only the lowest rings of the tile (wavelengths of 20
pixels and more in a 1024 px picture), and those are what shows as a film when written onto flat
colour. On flat colour anything under half a grey level is also rounded away by the reduction
itself. 0.4 writes those rings (a third tile, rings 3 to 12) only where the picture carries them:

- on the strokes of edges and lines that stand on flat ground: every pixel there moves by 13 %
  of the step across it, at most 8 grey levels, which is what moving the edge by 0.13 of a pixel
  would do (0.03 of a pixel for a hard black-on-white edge);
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

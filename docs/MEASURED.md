# Measured

## Sound mark: a compiled kernel (2026-12-22)

The mark is the same to the last bit: the frames of both layers and the detector's transforms run in
`native/sound.c` (8,065 bytes), the script stays and does the work where WebAssembly or its SIMD is missing,
and a test in `test/marks.test.ts` holds the two to the same samples at 16, 22.05, 44.1 and 48 kHz.

One song of 72 s at 48 kHz, one channel, processor time of one thread, node 26, a laptop that other
work kept busy (load average 53 to 71), one run each:

| | 0.6.1 | now | now, script alone |
| --- | --- | --- | --- |
| marking | 11,991 ms | 3,147 ms | 9,877 ms |
| reading, marked | 1,478 ms | 677 ms | |
| reading, unmarked | 8,722 ms | 8,103 ms | |

Scores were equal in all three. A host that decodes the MP3 (mpg123), marks both channels and encodes
again (lamejs), medians of three runs: 30,560 ms before and 14,864 ms now for one song, 30,859 and
16,256 ms for another; the files that came out were the same byte for byte. About half of what is
left there is the host's encoder (derived: it had 23 % of the time before).

- The transform takes two of the script's passes at a time, which fetches every value half as often
  and changes no sum. It has 69 % of the marker's remaining time.
- A whole file given at once now goes through the band balance in pieces: what is held was moved up
  after every cell, a whole song long each time.
- An unmarked sound takes as long to read as before: its time is the search over tempo and pitch
  (`agreement` in `src/audio/balance.ts`), which is still in script.
- Not done: two frames in one transform, as a sound has no imaginary part. It would change the last
  bits of every marked sample, in the script as well.

## The light follows what the picture hides; the detector several times faster (2026-12-08)

The light of the section below was visible. On flat colour (a clear sky in a drawing, a panel of
a page, the paper around a line of text) the two lattices wrote soft patches of up to four grey
levels, and rounding to whole levels gave each patch an edge. Two changes to the marking, none to
the format: a copy marked before reads as it did, and the detector is the same.

- **What a pixel hides.** Each pixel may be moved by 0.75 of a grey level, and beside a step of
  brightness by a quarter of that step more, 6 levels at most (the strongest step among the pixel
  and its eight neighbours). The change at a pixel is a smooth field, held to between -1 and 1,
  times that. A cell goes as far towards its lattice point as its pixels allow: all the way on a
  line of text or in texture, part of the way on a clear sky.
- **No plateaus.** The change is diffused (Floyd and Steinberg's weights): a part of a level
  becomes scattered single levels and moves the mean by that part, where rounding gave nothing up
  to half a level and a plateau from there on.

Why 0.75: two neighbouring flat patches then differ by a level and a half at most, about half a
unit of CIE lightness at any brightness (derived: L* changes by 0.30 to 0.44 per level between
levels 225 and 50), under the one unit usually taken as just noticeable for patches side by side
with a sharp border, and these have none.

What is measured: the change of luma averaged over 12 × 12 pixels, wherever the picture steps
by under half a level a pixel over 24 × 24 and is not paper white (`bench/picture.ts` prints
it). On the 143 of 159 screenshots that have such parts: root mean square 0.54 to 0.60 levels
(medians of fifteen processes), 99th percentile 0.99 to 1.10, the worst place of any picture
2.69. On 11 pictures (the five samples and six of the screenshots) the same three figures were
1.51, 3.48 and 6.38 before and are 0.60, 1.09 and 1.73 now. At five times the contrast the sky of the diagram sample shows patches before and
none after; the author looked, nobody else has.

The same bench as below, `node bench/picture.ts --stack`, 159 screenshots of 800×500:

| change to the copy | found before | found | bound before | bound | read by |
| --- | --- | --- | --- | --- | --- |
| square cut from the middle, 400 px, jpeg 80 | 159/159 | 154/159 | 0/159 | 0/159 | tile 111, cuts 38, together 5 |
| half cut out, then half size, jpeg 80 | 120/159 | 38/159 | 0/159 | 0/159 | cuts 38 |
| in a page 0.66 as a canvas draws it, png | 159/159 | 159/159 | 158/159 | 155/159 | light 155, tile 155 |
| ten pen strokes, 70 % crop, mirrored | 122/159 | 125/159 | 0/159 | 0/159 | tile 125 |
| the other 23 changes | each as before | | | | |
| all | 4,214/4,293 | 4,131/4,293 | 3,496/4,293 | 3,494/4,293 | light 3,493, tile 2,351, cuts 76, together 5 |

- What was given up: a piece of a flat page that was cut out, halved and saved as JPEG. It was
  read by the lattice for cuts alone, and on flat colour that lattice was the patches. Where the
  picture has texture it reads as before (a test in `test/marks.test.ts`).
- The change made to one picture, added to another: found 318 of 318, bound 1 of 318, as before.
  Unmarked, as they are, in a page and at half size, two keys: none found in 954 readings,
  highest score 3.63.
- PSNR: 41.7 to 45.7 dB, median 42.7, on the 159 (before: 40.5 to 45.5, median 42.5). The
  change did not get smaller; it moved from flat colour to edges and texture.
- What was tried on the way, on 54 screenshots (`--tune`): flat colour capped at 0.75 with no
  more beside edges found 1,387 of 1,458 and 4 of 54 of the halved pieces; with the edges as
  they are now, 12 of those 54. A lattice of half the step for flat cells, read at the second
  harmonic, read thumbnails worse (7 of 11 found against 9) and was left out.
- These tables were run before the field's solver was given a scaling of its own and a start
  from the last field; on 11 pictures and 16 copies of each the readings are the same to a tenth.

### Time

The detector reads what it read: on 11 pictures and 16 copies of each, every score within one
millionth and every verdict the same as before the work, with the kernel and without it. Marking
is no faster: what the masks cost, a quicker solver gave back. The detector's long
loops are in the compiled kernel now (the lattice for cuts, the transforms, the search of the
tile's grid, the setting upright); one table of brightness sums is made per picture and shared;
the script path is about a seventh faster on its own.

One core of a laptop, node 26, one process:

| | before | now |
| --- | --- | --- |
| 1248×832 unmarked (every search runs to its end) | 4,650 ms | 727 to 788 ms |
| 1248×832 piece cut out | 1,747 ms | 256 to 272 ms |
| 1248×832 marked, as it is | 158 ms | 57 to 81 ms |
| 800×500 unmarked | 1,792 ms | 289 to 312 ms |
| marking 1248×832 | about 200 ms | 262 to 283 ms |
| marking 800×500 | 126 to 194 ms | 112 to 218 ms |

The demo page, headless Chromium on the same laptop, first sample: all eight copies and both
silent checks read 2.2 to 2.5 s after the page is asked for, against 8.2 s; four pictures checked
at once in 0.9 to 1.1 s against 3.4 s. Part of that was the page itself, which read the copies one after
another.

## The picture mark: layers of different kinds, read together (2026-12-07)

`derivePictureKey`, `embedPictureMark`, `detectPictureMark`. One picture carries three marks that
fail in different places, and the detector judges their readings together.

- **light**: the mean brightness of each of 16 × 16 cells of the frame is moved onto a keyed
  lattice (step 3 grey levels, so a cell's mean moves by a level and a half at most) by a smooth
  change of the light. A copy keeps those means through any codec and any reduction; a piece cut
  out has other cells and is not read.
- **cuts**: a second lattice of the same kind on square cells of 32 pixels, its offsets repeating
  every sixteen cells. It needs no frame: every start within a cell is tried, at eight sizes (as
  marked, 0.5, 0.75, 2/3, 1.5, 2, 1.25, 0.25). It reads a piece once a codec or a reduction has
  taken the grain. A size between those is not read.
- **tile**: the keyed grain tile of the sections below. Read in a piece, a page, a turned copy,
  under pen strokes; lost where a codec smooths flat colour.

What one reading learns the others use. A copy that nothing binds is set upright by its own
straight lines (the angle at which its edges, summed along turned rows and columns, pile up
sharpest) and the light is read again. A change of contrast is looked for as the one scale of
brightness, between 0.8 and 1.25, that puts the cells back on their lattice. Each layer's score
is turned into how unlikely it is on an unmarked picture and the three are added up (Fisher's
rule), so readings each a little under their cut can pass together.

Light and tile are bound to their picture with nothing kept by the host: the lattice's offsets
are a keyed function (SipHash-2-4) of this picture's own coarse light, and the tile's grid starts
at an offset that is a keyed function of the picture's coarse layout, where the detector, working
the same bits out of the copy, looks for it. The lattice for cuts is the same in every picture of
a key and binds nothing.

Paper white is left to the grain. Before anything else white and black get one level of room
(255 becomes 254, all over), because a pixel at the end of the scale can be moved one way only
and half the grain written there was lost; the light then changes no cell that is white all
over, and a cell that is mostly white is sent down to its lattice point when lifting its few
dark pixels would change the picture more.

`node bench/picture.ts --stack` against `node bench/picture.ts` (the tile alone, with the host's
records). Left: the five sample pictures of the demo. Right: 159 screenshots of 800×500 (every
third of the 477 of a later section), fifteen processes with `--shard`.

| change to the copy | tile alone, 5 | found, 5 | bound, 5 | tile alone, 159 | found, 159 | bound, 159 | read by, of 159 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| unchanged | 5/5 | 5/5 | 5/5 | 159/159 | 159/159 | 159/159 | light 159, tile 159 |
| jpeg 75 | 5/5 | 5/5 | 5/5 | 115/159 | 159/159 | 159/159 | light 159, tile 159 |
| jpeg 50 | 5/5 | 5/5 | 5/5 | 80/159 | 159/159 | 159/159 | light 159, tile 106 |
| webp 60 | 3/5 | 5/5 | 5/5 | 0/159 | 159/159 | 159/159 | light 159, tile 1 |
| half size, jpeg 80 | 5/5 | 5/5 | 5/5 | 0/159 | 159/159 | 159/159 | light 159, tile 1 |
| mirrored | 5/5 | 5/5 | 5/5 | 159/159 | 159/159 | 159/159 | light 159, tile 159 |
| turned a quarter, jpeg 80 | 5/5 | 5/5 | 5/5 | 100/159 | 159/159 | 159/159 | light 159, tile 159 |
| quarter cut out | 5/5 | 5/5 | 0/5 | 159/159 | 159/159 | 0/159 | tile 159 |
| thumbnail 512 jpeg 80 | 1/5 | 5/5 | 5/5 | 13/159 | 159/159 | 159/159 | light 159, tile 83 |
| thumbnail 256 jpeg 80 | 0/5 | 5/5 | 5/5 | 0/159 | 159/159 | 159/159 | light 159 |
| square cut from the middle, 400 px, jpeg 80 | 5/5 | 5/5 | 0/5 | 32/159 | 159/159 | 0/159 | cuts 66, tile 92, together 1 |
| stretched 1.3 wide, jpeg 85 | 5/5 | 5/5 | 5/5 | 141/159 | 159/159 | 159/159 | light 159, tile 158 |
| stretched to 0.75 wide, half size, jpeg 80 | 1/5 | 5/5 | 5/5 | 0/159 | 159/159 | 159/159 | light 159 |
| half cut out, then half size, jpeg 80 | 2/5 | 5/5 | 0/5 | 0/159 | 120/159 | 0/159 | cuts 120 |
| in a page 0.83, png | 5/5 | 5/5 | 5/5 | 159/159 | 159/159 | 159/159 | light 159, tile 159 |
| in a page 0.66, png | 5/5 | 5/5 | 5/5 | 80/159 | 159/159 | 159/159 | light 159, tile 142 |
| in a page 0.66, jpeg 80 | 5/5 | 5/5 | 5/5 | 0/159 | 159/159 | 159/159 | light 159 |
| in a page 0.66, webp 82 | 3/5 | 5/5 | 5/5 | 0/159 | 158/159 | 158/159 | light 158 |
| in a page 0.66 as a canvas draws it, png | 5/5 | 5/5 | 5/5 | 128/159 | 159/159 | 158/159 | light 158, tile 152 |
| in a page 0.8 as a canvas draws it, jpeg 85 | 5/5 | 5/5 | 5/5 | 4/159 | 159/159 | 159/159 | light 159, tile 49 |
| in a page 0.5, png | 5/5 | 5/5 | 5/5 | 51/159 | 159/159 | 159/159 | light 159, tile 37 |
| in a page 0.41, jpeg 85 | 0/5 | 4/5 | 4/5 | 0/159 | 159/159 | 159/159 | light 159 |
| in a page 0.83, partly off screen | 5/5 | 5/5 | 0/5 | 158/159 | 157/159 | 0/159 | tile 157 |
| in a page 1.25 (zoomed), png | 5/5 | 5/5 | 0/5 | 159/159 | 159/159 | 159/159 | light 159, tile 159 |
| turned 7°, 0.7, jpeg 75 | 5/5 | 5/5 | 5/5 | 0/159 | 159/159 | 159/159 | light 159, tile 10 |
| mirrored, turned 33° | 5/5 | 5/5 | 5/5 | 159/159 | 159/159 | 159/159 | light 159, tile 159 |
| ten pen strokes, 70 % crop, mirrored | 4/5 | 5/5 | 0/5 | 107/159 | 122/159 | 0/159 | tile 122 |
| all | 109/135 | 134/135 | 104/135 | 1963/4293 | 4214/4293 | 3496/4293 | light 3496, cuts 186, tile 2382, together 1 |

- The same bench on the two layers this mark had earlier the same day (light on the frame and
  tile, no lattice for cuts, no setting upright, no scale of brightness, white darkened by the
  light): 133/135 and 95/135 on the five; 3,873/4,293 found and 3,180 bound on the 159. The rows
  that moved on the 159: "turned 7°, 0.7, jpeg 75" 2 to 159, "square cut from the middle, 400 px, jpeg 80" 92 to 159, "half cut out, then half size, jpeg 80" 0 to 120, "mirrored, turned
  33°" bound 0 to 159.
- The change made to one picture, added to another of the same size, on the 159: found in
  318 of 318 (the tile and the lattice for cuts are there) and bound in 1. Two screenshots of one layout have the
  same coarse light, and so the same lattice. On the five this run made no pairs (one picture to
  a process); the earlier build: found 5 of 6, bound 0 of 6.
- Unmarked pictures, as they are, in a page and at half size, two keys: none found in 30
  readings of the five (highest score 1.84 against a cut of 4.61), none in 954 readings of the 159,
  and none in 2,862 readings of all 477 screenshots (highest 3.63, 99 % under 2.69, median
  0.50). By layer, the same 2,862: light median 4.65, 99 % under 5.80, highest 6.48 (cut 7.5);
  tile 5.00, 5.90, 6.64 (cut 7.5 when searched for); cuts 5.71, 6.40, 6.73 (cut 7.8).
- Where the cuts come from. A reading of either lattice is the length of a sum of unit vectors
  of keyed directions, in its own standard deviations, so on a picture that is not the key's one
  reading passes z with chance exp(-z²/2). The light makes under 300,000 readings of a copy
  (frames, orientations, readings of the signature, scales of brightness, and once more upright):
  at most 2 in ten million copies pass 7.5. The lattice for cuts makes 34 million (8 sizes, 1,024
  starts, 256 shifts, 8 orientations, twice): at most 2 in a million pass 7.8. Both are derived,
  not counted; the counts above are far too small to show such a rate and only do not contradict
  it. The tile's cuts are those of the sections below.
- Turned copies, five turns, three keys: 75 of 75 on the five. On the 159 the final build was
  run without this part; the build before white got its level of room found 2,385 of 2,385.
- What it does to the picture: 40.2 to 45.1 dB on the five (the tile alone: 41.9 to 52.7), and
  40.5 to 45.5 dB, median 42.5, on the 159 (the two layers before: 41.0 to 48.3, median 44.5;
  the tile alone: about 53). The level of room on white counts in that figure and is the same
  all over. The change of the light was smooth, without grain: at sixteen times it showed as soft
  patches of 32 to 50 pixels where the picture has content, flat colour included, and those
  patches could be seen on flat colour (the section above is what was done about it).
  Nobody but the author has compared marked and plain pictures, and not under controlled
  conditions.
- Time, 800×500, script, one core of a laptop with other work running beside it, three
  pictures: marking 126 to 194 ms; reading a marked copy 120 to 180 ms; an unmarked one 1.8 to
  2.1 s, of which the lattice for cuts takes 1.0 to 1.1 s.

### What the lattice for cuts costs and buys

`--tune` on 54 of the 159 (every third), all 27 changes:

| | found | 400 px square cut, jpeg 80 | half cut out, half size, jpeg 80 | pen strokes, crop, mirrored | PSNR, medians of three thirds |
| --- | --- | --- | --- | --- | --- |
| as written (frame step 3, cuts step 3) | 1,436/1,458 | 54/54 | 46/54 | 40/54 | 42.3 to 42.8 dB |
| `cutsStep=2` | 1,400/1,458 | 53/54 | 10/54 | 41/54 | 43.3 to 43.9 dB |
| `step=2.5,cutsStep=2` | 1,404/1,458 | 54/54 | 13/54 | 44/54 | 43.9 to 44.5 dB |
| `cuts=0`: no second lattice | 1,369/1,458 | 31/54 | 0/54 | 42/54 | 44.8 to 45.1 dB |

Every other row is the same to within two copies. The second lattice costs about two and a half
decibels and reads the pieces that were re-saved; at step 2 it costs one and reads almost none of
the pieces that were also reduced. `derivePictureKey(secret, id, { cuts: false })` leaves it out.

### Changes of tone, six screenshots (a one-off script, not in the repository)

| change to the copy | found | bound |
| --- | --- | --- |
| contrast × 0.90 about the middle, jpeg 80 | 6/6 | 6/6 |
| every channel × 0.85, half size, jpeg 80 | 6/6 | 6/6 |
| gamma 1.1, jpeg 85 | 6/6 | 6/6 |
| levels stretched from 3 % and 97 %, jpeg 85 | 4/6 | 4/6 |
| contrast × 1.10 about the middle, webp 60 | 0/6 | 0/6 |

More contrast pushes white past the end of the scale; a cell that is part white is then no
longer a multiple of what it was, and no one scale of brightness brings the cells back. Turned
copies of the same six (−3.3° as JPEG 85; 7° at 0.7 as JPEG 75; 21° at half size as JPEG 80):
the angle was found to within 0.07° in all eighteen, and the light read 9.6 to 15.1 against its
cut of 7.5 (measured on the build before the second lattice was added).

### What is still not read, and what was tried and left out

- A piece at a size that is not one of the eight; a piece under pen strokes once the grain is
  gone (122 of 159 above, all by the tile: a stroke crosses most cells of 32 pixels); a third of the
  pieces that were halved and saved as JPEG (120 of 159).
- How strong the binding is: the tile's offset was measured at about 11 bits on the five
  pictures (a transplanted change lands on an allowed offset about once in 1,800); pictures that
  share a coarse layout share an offset and a lattice.
- A mark in the picture's own shading lines, with no frame and no grid, was the third layer of
  an earlier stack in a scratch workbench: 135 of 135 on the five sample pictures. On the
  screenshots, in the three of fifteen processes looked at before the run was stopped, it read
  3 of 11 copies after JPEG 75 (twice) and 0 of 10 after JPEG 50; it took about 40 seconds to
  mark a picture on the shared machine, and an independent check found its mottling plain on flat sky. Not in the library.
- Moving each cell only part of the way to its lattice point (the least change for the same
  reading, as matrix embedding does for payloads): at 0.8 of the way, on six screenshots, the
  light's part of the change fell by 0.9 to 1.6 dB and the lattice for cuts read 18 to 36 %
  lower, the frame about 10 %. No gain over a smaller step; it is what `strength` under 1 does.
- Choosing which lattice point each small cell takes by how hard the solved field pulls against
  it, instead of the present rule: no smaller a change on six screenshots (42.2 to 43.8 dB
  against 42.4 to 44.5, light alone). Left out.

## Picture mark: a found mark and the picture it is on (2026-12-07)

The README said that forging the mark needs the key. Making the mark does; copying it does not.
Every picture of a key carries the same tile, repeated at least sixteen times, and on flat ground
the picture has nothing of its own at that grain, so the tile can be estimated from a marked
picture and added to another. Tried on the five sample pictures (`demo/pictures`), key not used:
the estimate from one marked picture, added to a photograph that was never marked.

| copy of the photograph | PSNR | score | cut | found |
| --- | --- | --- | --- | --- |
| unmarked | | 5.67 | 7.5 | no |
| marked with the key | 46.0 dB | 29.72 | 5.8 | yes |
| the estimate from one marked picture (each of four, alone) | 48.2 to 48.4 dB | 17.2 to 27.3 | 5.8 | 4 of 4 |
| the same estimate taken from the four pictures unmarked | | 4.8 to 5.2 | 7.5 | 0 of 4 |

Taking the mark away with the same estimate did not work: after subtracting it the mark was
still found in 22 of 24 tries. These two results come from a one-off script that is not in the
repository; everything below is `bench/picture.ts`.

No mark that says the same thing in every picture can prevent this. What answers it is a second
question, asked of whole pictures: is this one of the pictures that were marked?
`pixelMarkRecord` gives what the host keeps of a marked picture (the key's id and the
fingerprint, 64 hex digits), `verifyPixelMark` looks for the mark and then for the record of the
picture it is on, and only both together are `bound`. A copy found mirrored or turned by quarter
turns is set upright before it is compared.

`node bench/picture.ts` on the five sample pictures as they are (1024×1024 and 1248×832),
one key, records of all five handed in. The pages, the geometry and the pen strokes are the
bench's own and the codecs are ImageMagick's, so the counts are not those of the suite further
down, which is not in the repository. The last column is the same run with `--scheme 4` (next
section).

| change to the copy | found | bound to its record | found, scheme 4 |
| --- | --- | --- | --- |
| unchanged | 5/5 | 5/5 | 5/5 |
| jpeg 75 | 5/5 | 5/5 | 5/5 |
| jpeg 50 | 5/5 | 5/5 | 5/5 |
| webp 60 | 3/5 | 3/5 | 3/5 |
| half size, jpeg 80 | 5/5 | 5/5 | 5/5 |
| mirrored | 5/5 | 5/5 | 5/5 |
| turned a quarter, jpeg 80 | 5/5 | 5/5 | 5/5 |
| quarter cut out | 5/5 | 0/5 | 5/5 |
| thumbnail 512 jpeg 80 | 1/5 | 1/5 | 3/5 |
| thumbnail 256 jpeg 80 | 0/5 | 0/5 | 0/5 |
| square cut from the middle, 400 px, jpeg 80 | 5/5 | 0/5 | 4/5 |
| stretched 1.3 wide, jpeg 85 | 5/5 | 5/5 | 5/5 |
| stretched to 0.75 wide, half size, jpeg 80 | 1/5 | 1/5 | 3/5 |
| half cut out, then half size, jpeg 80 | 2/5 | 0/5 | 2/5 |
| in a page 0.83, png | 5/5 | 0/5 | 5/5 |
| in a page 0.66, png | 5/5 | 0/5 | 5/5 |
| in a page 0.66, jpeg 80 | 5/5 | 0/5 | 5/5 |
| in a page 0.66, webp 82 | 3/5 | 0/5 | 3/5 |
| in a page 0.66 as a canvas draws it, png | 5/5 | 0/5 | 5/5 |
| in a page 0.8 as a canvas draws it, jpeg 85 | 5/5 | 0/5 | 5/5 |
| in a page 0.5, png | 5/5 | 0/5 | 5/5 |
| in a page 0.41, jpeg 85 | 0/5 | 0/5 | 0/5 |
| in a page 0.83, partly off screen | 5/5 | 0/5 | 5/5 |
| in a page 1.25 (zoomed), png | 5/5 | 0/5 | 5/5 |
| turned 7°, 0.7, jpeg 75 | 5/5 | 0/5 | 4/5 |
| mirrored, turned 33° | 5/5 | 0/5 | 5/5 |
| ten pen strokes, 70 % crop, mirrored | 4/5 | 0/5 | 5/5 |
| all | 109/135 | 40/135 | 112/135 |

No copy was bound to the record of another picture (0 of 135). The key's own tile written onto a
picture that has no record, which no copy of the tile can better: found 5 of 5, bound 0 of 5, the
nearest record 114 bits away (the cut is 40; the application the fingerprint came from measured
2 of 113,526 pairs of different pictures within it).

What the record does not reach: a piece cut out, a picture inside a page and a copy turned by an
odd angle are found and stay unbound, because their fingerprint is not the whole picture's. And
the fingerprint is a likeness, not a seal: a picture made to share the coarse layout of a
recorded one would bind. Sound and video repeat one sequence and one tile in the same way;
copying their marks has not been tried, and they have no record.

## Picture mark on small flat pictures: 159 screenshots of 800×500 (2026-12-07)

Everything else in this file was measured on pictures of 1024 px and more on the short side.
`bench/picture.ts --dir` on every third of 477 screenshots of documents and interfaces
(WebP, 800×500, flat colour and text; the set is the application's and not in this repository),
scheme 3, fifteen processes with `--shard`. The last column is the same run with two tiles
across the short side instead of four (`TILES_PER_SHORT_SIDE` changed in the source), so that a
tile is as many pixels as in a 1024 px picture.

| change to the copy | found | bound to its record | found, two tiles |
| --- | --- | --- | --- |
| unchanged | 159/159 | 159/159 | 159/159 |
| jpeg 75 | 115/159 | 115/159 | 158/159 |
| jpeg 50 | 80/159 | 80/159 | 108/159 |
| webp 60 | 0/159 | 0/159 | 1/159 |
| half size, jpeg 80 | 0/159 | 0/159 | 7/159 |
| mirrored | 159/159 | 159/159 | 159/159 |
| turned a quarter, jpeg 80 | 100/159 | 100/159 | 108/159 |
| quarter cut out | 159/159 | 0/159 | 145/159 |
| thumbnail 512 jpeg 80 | 13/159 | 13/159 | 69/159 |
| thumbnail 256 jpeg 80 | 0/159 | 0/159 | 0/159 |
| square cut from the middle, 400 px, jpeg 80 | 32/159 | 0/159 | 43/159 |
| stretched 1.3 wide, jpeg 85 | 141/159 | 141/159 | 85/159 |
| stretched to 0.75 wide, half size, jpeg 80 | 0/159 | 0/159 | 0/159 |
| half cut out, then half size, jpeg 80 | 0/159 | 0/159 | 0/159 |
| in a page 0.83, png | 159/159 | 0/159 | 157/159 |
| in a page 0.66, png | 80/159 | 0/159 | 133/159 |
| in a page 0.66, jpeg 80 | 0/159 | 0/159 | 0/159 |
| in a page 0.66, webp 82 | 0/159 | 0/159 | 0/159 |
| in a page 0.66 as a canvas draws it, png | 128/159 | 0/159 | 147/159 |
| in a page 0.8 as a canvas draws it, jpeg 85 | 4/159 | 0/159 | 35/159 |
| in a page 0.5, png | 51/159 | 0/159 | 62/159 |
| in a page 0.41, jpeg 85 | 0/159 | 0/159 | 0/159 |
| in a page 0.83, partly off screen | 158/159 | 0/159 | 95/159 |
| in a page 1.25 (zoomed), png | 159/159 | 0/159 | 159/159 |
| turned 7°, 0.7, jpeg 75 | 0/159 | 0/159 | 4/159 |
| mirrored, turned 33° | 159/159 | 0/159 | 159/159 |
| ten pen strokes, 70 % crop, mirrored | 107/159 | 0/159 | 9/159 |
| all | 1963/4293 | 767/4293 | 2002/4293 |

At this size the mark holds only where the copy keeps its pixels: untouched, mirrored, cut,
in a page without a codec. JPEG 50 leaves half, and WebP, or a reduction with any codec after
it, leaves nothing. The Limits say as much of flat drawings; what was not known is how much
sooner it sets in at 800×500 than at 1024, where the flat set of twelve was found 12 of 12
after JPEG 50 and after half size with JPEG 80. Larger tiles do not mend it: they gain under
JPEG and in thumbnails and lose as much on cut and stretched copies.

## Picture mark, scheme 4: the synchronisation spread over sixteen points (2026-12-07)

Not the default. `derivePixelKey(secret, id, 4)`.

Scheme 3 gives each part of the tile eight synchronisation sinusoids, in eight directions: on
flat colour they add up to a regular lattice, which is what the difference to the original
shows there. Scheme 4 spreads the same energy over sixteen, each half as strong, and the lattice
becomes grain. Nothing else changes; the amplitude map is the same, so the difference still
shows where the picture has texture.

`node bench/picture.ts` and `node bench/picture.ts --scheme 4`, five sample pictures:

| | scheme 3 | scheme 4 |
| --- | --- | --- |
| found, 27 changes | 109/135 | 112/135 |
| turned copies, five turns, three keys | 74/75 | 74/75 |
| PSNR | 41.9 to 52.7 dB | 41.9 to 52.6 dB |
| unmarked (`--unmarked 40`): found | 0/600 | 0/600 |
| unmarked: highest score | 5.98 | 6.35 |
| unmarked: 99 % under | 5.81 | 5.98 |

The three copies gained are reduced ones read near their cut (thumbnail 512: 1 to 3 of 5;
stretched and halved: 1 to 3; pen strokes with a crop: 4 to 5; against one lost each at "square
cut, 400 px" and "turned 7°, 0.7"). Unmarked pictures read higher too, by about as much, and
the detector's cuts were set on scheme 3 with 2,162 and 96,600 unmarked scores; 600 scores do
not set new ones. Until that is measured on a large set the gain cannot be told from a cut that
has become easier to pass, and scheme 3 stays the default. With thirty-two points to a part
(the count changed in the source, same bench): found 118/135, turned 73/75.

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

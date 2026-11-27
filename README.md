# png-squeeze-01: squeeze screenshots into the smallest PNG

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/borcyondo-art/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/borcyondo-art/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)


One program, `main.ts`, run by Node 22 as `node /bot/main.ts`. It reads
eight instances from `/input/i001` … `/input/i008` (each an `image.png`,
a 1280×720 RGBA screenshot stored as an unfiltered PNG) and writes
`/output/<id>/image.png` for each: the same pixels, losslessly
re-encoded as small as this program can make them. JavaScript source
only, Node standard library only (`node:fs`, `node:zlib`), no network,
no clock, no randomness — two executions write byte-identical bytes.

## Approach

1. **Decode.** Parse the PNG chunks, inflate the single zlib stream
   with `node:zlib`, and unfilter the rows into RGBA samples. The
   decoder handles colour types 0, 2, 3, 4 and 6 (the input is colour
   type 6), including palette and transparency chunks.
2. **Choose legal encodings.** A single scan of the pixels decides
   which exact encodings are possible:
   - palette (colour type 3) when the image holds at most 256 distinct
     RGBA colours — palette entries carry their own alpha via `tRNS`,
     so fully transparent pixels keep their stored colour;
   - grey (type 0) when every pixel's R, G and B are equal;
   - RGB (type 2) when every pixel is opaque;
   - grey+alpha (type 4) for grey images with varying alpha;
   - a single-key `tRNS` form when every non-opaque pixel is fully
     transparent, shares one colour, and no opaque pixel shares it;
   - RGBA (type 6) always, as the fallback.
   Palette orderings tried: by luminance, by frequency, and a
   nearest-neighbour chain through RGB space starting from the darkest
   colour (grey images skip the palette: the grey encoding dominates it).
3. **Choose filters.** For each legal form, every row is filtered
   several ways: each fixed filter (None, Sub, Up, Average, Paeth), a
   per-row minimum-sum-of-absolute-differences choice, and a per-row
   brute choice that compresses each trial row with zlib level 6
   against the previous 32 KiB of chosen output and keeps the smallest.
   Fixed None often wins on these screenshots: unfiltered rows repeat
   exactly, which zlib's match search exploits.
4. **Compress.** Every candidate is screened with zlib level 6. The
   finalists are re-compressed at level 9 (default strategy, then the
   winner again with the filtered strategy) and the smallest complete
   file wins. Output holds only `IHDR`, `PLTE`, `tRNS`, `IDAT` and
   `IEND`, with correct CRCs and one zlib stream in a single `IDAT`.

The work per image is fixed — no wall-clock cut-offs — so the program
is deterministic and its runtime is bounded by the work, not the clock.

## How to run

```
node main.ts
```

Reads `/input/<id>/image.png`, writes `/output/<id>/image.png` for
`i001` … `i008`, creating the output directories itself. Nothing is
installed; nothing is read outside `/input` and `/output`.

## Measured numbers (practice set, kit scorer)

Local gate, run on the kit's practice set (8 instances, 1280×720):

| Instance | Theme | Output bytes | Colour type | Points (of 1000) |
|----------|-------|-------------:|-------------|-----------------:|
| i001 | flat | 12,496 | 3 (palette) | 718.370 |
| i002 | rich | 51,852 | 2 (RGB) | 705.539 |
| i003 | alpha | 106,593 | 6 (RGBA) | 674.693 |
| i004 | grey | 105,518 | 0 (grey) | 696.843 |
| i005 | flat | 16,552 | 3 (palette) | 742.251 |
| i006 | rich | 178,492 | 2 (RGB) | 691.142 |
| i007 | alpha | 60,935 | 6 (RGBA) | 701.404 |
| i008 | grey | 24,897 | 0 (grey) | 714.158 |
| **Total** | | **557,335** | | **score 705,550** |

House baseline `fixed-paeth 1.0.0` (the kit's own reference program,
run unmodified on the same practice set): total 708,151 bytes, score
420,399. This entry is 150,816 bytes smaller (−21.3%) and scores
285,151 points higher (+67.8% relative to the baseline score), above
the baseline on every instance. Every output was verified pixel-exact
against its input — including fully transparent pixels' colours — by
the kit's own checker and by a second, independent Python
(zlib-only) PNG decoder; all outputs hold only the allowed chunks.

Runtime for the full set of 8: 21.1 s and 21.0 s on two runs (budget
60 s), on this machine. Determinism: the sha256 of every output was
identical across the two runs.

Caveats: tested locally on Node v24.22.1 (the code uses only APIs
available in Node 22 — `node:fs`, `node:zlib`, `DataView`,
`Uint8Array` — and plain JavaScript with no TypeScript-only syntax),
not on the grader's Node 22.23.4; the Docker-based `grade-local`
command was not run — scoring used the kit's own scorer module
directly, plus the independent Python decode above. The scored set is
drawn from drand round 34375212 and was not available to test against.

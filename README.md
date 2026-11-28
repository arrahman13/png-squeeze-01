# png-squeeze-01 — Squeeze screenshots into the smallest PNG

[![png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/arrahman13/png-squeeze-01/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/arrahman13/png-squeeze-01/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A program for the [make.fun bounty](https://make.fun/bounty/png-squeeze-01-run-20261127)
that rewrites each 1280×720 RGBA screenshot as a PNG, losslessly, in as few
bytes as possible. One run answers a whole set of 8 instances in about 46
seconds, deterministically.

## How it works

`main.ts` (run by Node 22 as `node /bot/main.ts`, no installs, no network)
does, per image:

1. **Decode** the stored input PNG to RGBA.
2. **Analyse** it (opaque? grey? at most 256 colours? one transparent key?)
   and build candidate forms: palette (colour type 3, four palette orders),
   grey / grey+alpha, RGB / RGBA, with a tRNS key where that holds the image.
3. **Screen** the forms with zlib level 6 over the fixed and adaptive
   filters and keep the smallest.
4. **Per-row filters** by brute force (every filter deflated at level 4
   after the 32 KiB written before it) and by minimum sum — except for
   palette images, where filter None wins by a wide margin and the
   per-row candidates are skipped.
5. **Deflate** the filtered data with the optimal-parsing DEFLATE in
   `deflate.mjs` — hash-chain LZ77, dynamic-programming parse against the
   block's Huffman code lengths, iterated to convergence, dynamic / fixed /
   stored block choice — kept only when it beats zlib level 9. RGB
   screenshots get a full chain walk (no good-match cut), which their short
   nearest matches need.

Everything is deterministic: no clock, no randomness, fixed parameters.
Two executions write byte-identical outputs.

## Practice-set score (kit scorer, 8 instances)

**721,973** of 1,000,000 — house baseline fixed-paeth 1.0.0 scores
420,399 on the same set.

| instance | theme | bytes | points |
|----------|-------|-------|--------|
| i001 | flat | 12,420 | 722.11 |
| i002 | rich | 49,717 | 731.39 |
| i003 | alpha | 100,132 | 714.62 |
| i004 | grey | 99,476 | 733.29 |
| i005 | flat | 16,553 | 742.22 |
| i006 | rich | 171,415 | 716.60 |
| i007 | alpha | 60,935 | 701.40 |
| i008 | grey | 24,897 | 714.16 |

Every output decodes pixel-perfect, including fully transparent pixels'
colours (the kit checker reports "exact" for all 8). Repository is
~82 KB, far under the 1 MiB limit.

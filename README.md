[![make.fun bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/bangpateng/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/bangpateng/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

# PNG Squeeze — lossless PNG re-encoder

One Node 22 program (`main.ts`, no dependencies) that losslessly re-encodes
8 screenshots (1280×720 RGBA) as the smallest PNGs in one 60 s run.

Method: decode to raw RGBA → build every plausible exact colour
representation (palette ≤256 colours in luminance- and frequency-sorted
orders; grey / grey+alpha, plus palette for sparse grey images; RGB if
opaque; RGBA) → for each, try six filter strategies (none/sub/up/avg/paeth
per image + per-row adaptive by min absolute value) x two deflate strategies
(default and Z_FILTERED) and keep the smallest TOTAL file size → emit only
IHDR / PLTE / tRNS / IDAT / IEND, bit depth 8.

Practice-set score (official `grade-local`, process driver): **700,920**
(all 8 exact; v2 was 698,043). House baseline fixed-paeth 1.0.0 on the same
practice set: **420,399**. Runtime on the practice set: ~22 s of the 60 s budget.

Bounty: `png-squeeze-01-run-20261127` — $100, 50 places (1st $4),
deadline Sun 29 Nov 2026 12:00 WIB, entry verified FREE, 0 entrants at the
09:44 WIB check on 27 Nov.

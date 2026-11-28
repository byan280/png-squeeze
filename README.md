[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![make.fun · rank](https://make.fun/badge/png-squeeze-01-run-20261127/byan280/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![make.fun · reward](https://make.fun/badge/png-squeeze-01-run-20261127/byan280/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# png-squeeze

Lossless PNG recompressor for screenshots, built for make.fun's
"Squeeze screenshots into the smallest PNG, 27 November 2026" bounty.

## What it does

`main.ts` reads every file under `MAKEFUN_INPUT_DIR`, re-encodes each PNG
with the smallest lossless representation it can find, and writes the
result to `MAKEFUN_OUTPUT_DIR` under the same relative file name.
Decoded pixels are identical to the input; only the encoding changes.
Non-PNG files are copied through byte for byte.

The search, per image, in plain Node.js with stdlib only:

- Decodes any PNG colour type and bit depth (including Adam7
  interlacing), expanding to RGBA samples.
- Tries palette (colour type 3, with bit depths 1/2/4/8 and a `tRNS`
  chunk when any alpha is transparent), grayscale, grayscale+alpha,
  RGB, and RGBA encodings, and picks the smallest total file.
- For each candidate, searches row filters (per-row cheapest by
  absolute residual, plus fixed None/Sub/Up/Paeth strategies) and
  retunes the best stream with filtered and RLE zlib strategies at
  level 9.
- Strips ancillary chunks that do not affect decoded pixels.
- Search effort depends only on the pixel count, never on wall-clock
  time, so repeated runs produce identical bytes.

## Run

```sh
node main.ts
```

with `MAKEFUN_INPUT_DIR` and `MAKEFUN_OUTPUT_DIR` set in the
environment (defaults: `input` and `output`).

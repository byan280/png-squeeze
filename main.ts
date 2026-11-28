// png-squeeze: lossless PNG recompressor for screenshots.
//
// Reads every file under MAKEFUN_INPUT_DIR, re-encodes each PNG with the
// smallest lossless representation it can find (palette / grayscale /
// RGB / RGBA, reduced bit depths where exactly representable, per-row
// filter search, tuned zlib settings), and writes the result to
// MAKEFUN_OUTPUT_DIR under the same relative file name. Decoded pixels
// are identical to the input. Non-PNG files are copied through byte for
// byte. No network, no clock, no randomness: the output is a pure
// function of the input bytes, so repeated runs agree exactly.
//
// Only Node.js built-ins are used: node:fs, node:path, node:zlib.

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// ---------------------------------------------------------------------------
// CRC-32 (PNG polynomial), chunk writer
// ---------------------------------------------------------------------------

const CRC_TABLE = (function buildCrcTable() {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function writeChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  const crcBuf = Buffer.alloc(4 + data.length);
  crcBuf.write(type, 0, 4, 'ascii');
  data.copy(crcBuf, 4);
  out.writeUInt32BE(crc32(crcBuf), 8 + data.length);
  return out;
}

// ---------------------------------------------------------------------------
// PNG decoding to a flat RGBA sample array
// ---------------------------------------------------------------------------

const ADAM7_PASSES = [
  { x: 0, y: 0, dx: 8, dy: 8 },
  { x: 4, y: 0, dx: 8, dy: 8 },
  { x: 0, y: 4, dx: 4, dy: 8 },
  { x: 2, y: 0, dx: 4, dy: 4 },
  { x: 0, y: 2, dx: 2, dy: 4 },
  { x: 1, y: 0, dx: 2, dy: 2 },
  { x: 0, y: 1, dx: 1, dy: 2 },
];

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Undo one row of PNG filtering in place. `prev` is the unfiltered row
// above, or null for the first row of a pass.
function unfilterRow(row, prev, bpp, filterType) {
  const n = row.length;
  if (filterType === 0) return;
  if (filterType === 1) {
    for (let i = bpp; i < n; i++) {
      row[i] = (row[i] + row[i - bpp]) & 0xff;
    }
  } else if (filterType === 2) {
    if (prev) {
      for (let i = 0; i < n; i++) {
        row[i] = (row[i] + prev[i]) & 0xff;
      }
    }
  } else if (filterType === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = prev ? prev[i] : 0;
      row[i] = (row[i] + ((left + up) >> 1)) & 0xff;
    }
  } else if (filterType === 4) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = prev ? prev[i] : 0;
      const upLeft = i >= bpp && prev ? prev[i - bpp] : 0;
      row[i] = (row[i] + paethPredictor(left, up, upLeft)) & 0xff;
    }
  } else {
    throw new Error('unknown filter type ' + filterType);
  }
}

// Read `count` samples of `depth` bits starting at sample index `index`
// inside a packed row. Returns the raw sample values (not scaled).
function readSamples(row, index, count, depth, channels) {
  const out = new Array(count);
  if (depth === 8) {
    const base = index * channels;
    for (let k = 0; k < count; k++) out[k] = row[base + k];
    return out;
  }
  if (depth === 16) {
    const base = index * channels * 2;
    for (let k = 0; k < count; k++) {
      out[k] = (row[base + k * 2] << 8) | row[base + k * 2 + 1];
    }
    return out;
  }
  // Sub-byte depths: samples are packed most-significant-bit first.
  const bitsPerPixel = channels * depth;
  let bitPos = index * bitsPerPixel;
  const mask = (1 << depth) - 1;
  for (let k = 0; k < count; k++) {
    let value = 0;
    for (let b = 0; b < depth; b++) {
      const byte = row[bitPos >> 3];
      const bit = (byte >> (7 - (bitPos & 7))) & 1;
      value = (value << 1) | bit;
      bitPos++;
    }
    out[k] = value & mask;
  }
  return out;
}

// Decode a PNG buffer. Returns null when the file is not a decodable
// plain PNG (animated, unknown critical chunk, bad structure), in which
// case the caller copies the input through unchanged.
// Result: { width, height, is16, pixels } where pixels is a Uint16Array
// of width*height*4 RGBA samples (0..255, or 0..65535 when is16).
function decodePng(buf) {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  let pos = 8;
  let ihdr = null;
  let palette = null;
  let trns = null;
  const idatParts = [];
  let animated = false;
  let ended = false;
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) return null;
    if (type === 'IHDR') {
      if (len !== 13) return null;
      ihdr = {
        width: buf.readUInt32BE(dataStart),
        height: buf.readUInt32BE(dataStart + 4),
        depth: buf[dataStart + 8],
        colorType: buf[dataStart + 9],
        compression: buf[dataStart + 10],
        filter: buf[dataStart + 11],
        interlace: buf[dataStart + 12],
      };
    } else if (type === 'PLTE') {
      palette = buf.subarray(dataStart, dataEnd);
    } else if (type === 'tRNS') {
      trns = buf.subarray(dataStart, dataEnd);
    } else if (type === 'IDAT') {
      idatParts.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'acTL' || type === 'fcTL' || type === 'fdAT') {
      animated = true;
    } else if (type === 'IEND') {
      ended = true;
      break;
    }
    pos = dataEnd + 4;
  }
  if (!ended || !ihdr || animated) return null;
  if (ihdr.compression !== 0 || ihdr.filter !== 0) return null;
  if (ihdr.width === 0 || ihdr.height === 0) return null;
  const depth = ihdr.depth;
  const colorType = ihdr.colorType;
  if ([0, 2, 3, 4, 6].indexOf(colorType) < 0) return null;
  if ([1, 2, 4, 8, 16].indexOf(depth) < 0) return null;
  if (colorType === 2 || colorType === 4 || colorType === 6) {
    if (depth !== 8 && depth !== 16) return null;
  }
  if (colorType === 3 && depth === 16) return null;
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
  if (colorType === 3 && !palette) return null;
  if (idatParts.length === 0) return null;

  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(idatParts));
  } catch (err) {
    return null;
  }

  const is16 = depth === 16;
  const maxVal = is16 ? 65535 : (1 << depth) - 1;
  const pixels = new Uint16Array(ihdr.width * ihdr.height * 4);
  const bitsPerPixel = channels * depth;
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8));

  // Transparent colour for gray / truecolour images (tRNS chunk).
  let trnsGray = -1;
  let trnsRgb = null;
  if (trns && colorType === 0 && trns.length >= 2) {
    trnsGray = trns.readUInt16BE(0);
  }
  if (trns && colorType === 2 && trns.length >= 6) {
    trnsRgb = [trns.readUInt16BE(0), trns.readUInt16BE(2), trns.readUInt16BE(4)];
  }

  function scaleGray(v) {
    // Exact upscale for sub-byte gray: 0/255, 0/85/170/255, multiples of 17.
    if (depth === 8 || is16) return v;
    return Math.round((v * 255) / maxVal);
  }

  function storePixel(pxIndex, samples) {
    const o = pxIndex * 4;
    if (colorType === 0) {
      const g = scaleGray(samples[0]);
      const a = samples[0] === trnsGray ? 0 : is16 ? 65535 : 255;
      pixels[o] = g;
      pixels[o + 1] = g;
      pixels[o + 2] = g;
      pixels[o + 3] = a;
    } else if (colorType === 2) {
      const a =
        trnsRgb && samples[0] === trnsRgb[0] && samples[1] === trnsRgb[1] && samples[2] === trnsRgb[2]
          ? 0
          : is16
            ? 65535
            : 255;
      pixels[o] = samples[0];
      pixels[o + 1] = samples[1];
      pixels[o + 2] = samples[2];
      pixels[o + 3] = a;
    } else if (colorType === 3) {
      const idx = samples[0];
      const po = idx * 3;
      if (po + 2 >= palette.length) throw new Error('palette index out of range');
      pixels[o] = palette[po];
      pixels[o + 1] = palette[po + 1];
      pixels[o + 2] = palette[po + 2];
      pixels[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
    } else if (colorType === 4) {
      const g = scaleGray(samples[0]);
      pixels[o] = g;
      pixels[o + 1] = g;
      pixels[o + 2] = g;
      pixels[o + 3] = samples[1];
    } else {
      pixels[o] = samples[0];
      pixels[o + 1] = samples[1];
      pixels[o + 2] = samples[2];
      pixels[o + 3] = samples[3];
    }
  }

  // Walk the scanlines, pass by pass (one pass when not interlaced),
  // unfiltering each row and scattering its pixels into place.
  let cursor = 0;
  const passes = ihdr.interlace === 1 ? ADAM7_PASSES : [{ x: 0, y: 0, dx: 1, dy: 1 }];
  try {
    for (const pass of passes) {
      const pw = pass.x < ihdr.width ? Math.ceil((ihdr.width - pass.x) / pass.dx) : 0;
      const ph = pass.y < ihdr.height ? Math.ceil((ihdr.height - pass.y) / pass.dy) : 0;
      if (pw === 0 || ph === 0) continue;
      const rowBytes = Math.ceil((pw * bitsPerPixel) / 8);
      let prev = null;
      for (let j = 0; j < ph; j++) {
        if (cursor + 1 + rowBytes > raw.length) return null;
        const filterType = raw[cursor];
        if (filterType > 4) return null;
        const row = Buffer.from(raw.subarray(cursor + 1, cursor + 1 + rowBytes));
        cursor += 1 + rowBytes;
        unfilterRow(row, prev, bpp, filterType);
        prev = row;
        const y = pass.y + j * pass.dy;
        for (let i = 0; i < pw; i++) {
          const samples = readSamples(row, i, channels, depth, channels);
          storePixel(y * ihdr.width + (pass.x + i * pass.dx), samples);
        }
      }
    }
  } catch (err) {
    return null;
  }
  if (cursor !== raw.length) return null;
  return { width: ihdr.width, height: ihdr.height, is16: is16, pixels: pixels };
}

// ---------------------------------------------------------------------------
// PNG encoding: candidate plans, filter search, zlib tuning
// ---------------------------------------------------------------------------

// One scan over the pixels collects everything the plan choice needs:
// whether the image is gray, whether alpha is uniformly opaque, whether
// every gray value fits a reduced bit depth, and the colour histogram
// (capped at 257 distinct colours: more than 256 can never be a palette).
function scanPixels(decoded) {
  const px = decoded.pixels;
  const n = decoded.width * decoded.height;
  let gray = true;
  let opaque = true;
  let fit1 = true;
  let fit2 = true;
  let fit4 = true;
  const hist = new Map();
  let palettePossible = true;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const r = px[o];
    const g = px[o + 1];
    const b = px[o + 2];
    const a = px[o + 3];
    if (r !== g || g !== b) gray = false;
    if (a !== 255) opaque = false;
    if (gray) {
      if (g !== 0 && g !== 255) fit1 = false;
      if (g !== 0 && g !== 85 && g !== 170 && g !== 255) fit2 = false;
      if (g % 17 !== 0) fit4 = false;
    }
    if (palettePossible) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const c = (hist.get(key) || 0) + 1;
      hist.set(key, c);
      if (hist.size > 256) {
        palettePossible = false;
        hist.clear();
      }
    }
  }
  return { gray: gray, opaque: opaque, fit1: fit1, fit2: fit2, fit4: fit4, hist: hist, palettePossible: palettePossible };
}

// Build the packed raw scanlines (no filter bytes) for one plan.
// Plan: { colorType, depth, palette, trns, pack } where pack writes one
// pixel's samples into a bit writer at position (x, y).
function buildRawRows(decoded, plan) {
  const w = decoded.width;
  const h = decoded.height;
  const px = decoded.pixels;
  const channels = plan.colorType === 0 ? 1 : plan.colorType === 2 ? 3 : plan.colorType === 3 ? 1 : plan.colorType === 4 ? 2 : 4;
  const rowBytes = Math.ceil((w * channels * plan.depth) / 8);
  const raw = Buffer.alloc(rowBytes * h);
  const depth = plan.depth;
  for (let y = 0; y < h; y++) {
    const rowStart = y * rowBytes;
    if (depth === 8) {
      let p = rowStart;
      for (let x = 0; x < w; x++) {
        const s = plan.pack(x + y * w);
        for (let k = 0; k < s.length; k++) raw[p++] = s[k];
      }
    } else if (depth === 16) {
      let p = rowStart;
      for (let x = 0; x < w; x++) {
        const s = plan.pack(x + y * w);
        for (let k = 0; k < s.length; k++) {
          raw[p++] = (s[k] >> 8) & 0xff;
          raw[p++] = s[k] & 0xff;
        }
      }
    } else {
      // Sub-byte depths: pack most-significant-bit first.
      let bitPos = 0;
      for (let x = 0; x < w; x++) {
        const s = plan.pack(x + y * w);
        for (let k = 0; k < s.length; k++) {
          let v = s[k];
          for (let b = depth - 1; b >= 0; b--) {
            if ((v >> b) & 1) raw[rowStart + (bitPos >> 3)] |= 1 << (7 - (bitPos & 7));
            bitPos++;
          }
        }
      }
    }
  }
  return { raw: raw, rowBytes: rowBytes };
}

// Apply one filter strategy to raw scanlines. `strategy` is 'msad'
// (per-row cheapest filter by sum of absolute signed bytes) or a fixed
// filter number 0..4. Returns the filtered stream with a filter-type
// byte at the start of every row.
function filterStream(raw, height, rowBytes, bpp, strategy) {
  const out = Buffer.alloc((rowBytes + 1) * height);
  let prev = null;
  for (let y = 0; y < height; y++) {
    const row = raw.subarray(y * rowBytes, (y + 1) * rowBytes);
    const outRow = y * (rowBytes + 1);
    if (strategy === 'msad') {
      let bestType = 0;
      let bestCost = Infinity;
      let bestRow = null;
      for (let f = 0; f <= 4; f++) {
        const cand = filterOneRow(row, prev, bpp, f);
        let cost = 0;
        for (let i = 0; i < cand.length; i++) {
          const v = cand[i];
          cost += v < 128 ? v : 256 - v;
        }
        if (cost < bestCost) {
          bestCost = cost;
          bestType = f;
          bestRow = cand;
        }
      }
      out[outRow] = bestType;
      bestRow.copy(out, outRow + 1);
    } else {
      const cand = filterOneRow(row, prev, bpp, strategy);
      out[outRow] = strategy;
      cand.copy(out, outRow + 1);
    }
    prev = row;
  }
  return out;
}

function filterOneRow(row, prev, bpp, filterType) {
  const n = row.length;
  const out = Buffer.alloc(n);
  if (filterType === 0) {
    row.copy(out);
    return out;
  }
  if (filterType === 1) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      out[i] = (row[i] - left) & 0xff;
    }
    return out;
  }
  if (filterType === 2) {
    for (let i = 0; i < n; i++) {
      const up = prev ? prev[i] : 0;
      out[i] = (row[i] - up) & 0xff;
    }
    return out;
  }
  if (filterType === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = prev ? prev[i] : 0;
      out[i] = (row[i] - ((left + up) >> 1)) & 0xff;
    }
    return out;
  }
  for (let i = 0; i < n; i++) {
    const left = i >= bpp ? row[i - bpp] : 0;
    const up = prev ? prev[i] : 0;
    const upLeft = i >= bpp && prev ? prev[i - bpp] : 0;
    out[i] = (row[i] - paethPredictor(left, up, upLeft)) & 0xff;
  }
  return out;
}

// Assemble a complete PNG for one plan from its compressed IDAT payload.
function assemblePng(width, height, plan, compressed) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = plan.depth;
  ihdr[9] = plan.colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const parts = [PNG_SIGNATURE, writeChunk('IHDR', ihdr)];
  if (plan.palette) {
    parts.push(writeChunk('PLTE', plan.palette));
    if (plan.trns) parts.push(writeChunk('tRNS', plan.trns));
  }
  parts.push(writeChunk('IDAT', compressed));
  parts.push(writeChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// Compress one filtered stream with the given zlib strategy and return
// the full PNG byte length that plan would produce.
function evaluatePlan(width, height, plan, filtered, zlibStrategy) {
  const compressed = zlib.deflateSync(filtered, {
    level: 9,
    memLevel: 9,
    strategy: zlibStrategy,
    chunkSize: 128 * 1024,
  });
  const png = assemblePng(width, height, plan, compressed);
  return { size: png.length, png: png };
}

// Try the candidate encodings for a decoded image and return the
// smallest PNG buffer. The search effort is a deterministic function
// of the pixel count only, never of wall-clock time, so two runs on
// the same input produce identical bytes.
function squeezePng(decoded) {
  const w = decoded.width;
  const h = decoded.height;
  const px = decoded.pixels;
  const n = w * h;
  if (n > 25000000) return null;
  const scan = scanPixels(decoded);
  const is16 = decoded.is16;

  // Candidate plans, in a fixed order used to break size ties.
  const plans = [];
  if (!is16 && scan.palettePossible) {
    const entries = Array.from(scan.hist.entries());
    const orders = [];
    const byFreq = entries.slice().sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    orders.push(byFreq);
    if (n <= 1000000) {
      const byValue = entries.slice().sort((a, b) => a[0] - b[0]);
      if (byValue.map((e) => e[0]).join(',') !== byFreq.map((e) => e[0]).join(',')) {
        orders.push(byValue);
      }
    }
    for (const order of orders) {
      const size = order.length;
      const depth = size <= 2 ? 1 : size <= 4 ? 2 : size <= 16 ? 4 : 8;
      const palette = Buffer.alloc(size * 3);
      const alphas = [];
      const indexOf = new Map();
      for (let i = 0; i < size; i++) {
        const key = order[i][0];
        indexOf.set(key, i);
        palette[i * 3] = (key >>> 24) & 0xff;
        palette[i * 3 + 1] = (key >>> 16) & 0xff;
        palette[i * 3 + 2] = (key >>> 8) & 0xff;
        alphas.push(key & 0xff);
      }
      let trns = null;
      let lastOpaqueCut = alphas.length;
      while (lastOpaqueCut > 0 && alphas[lastOpaqueCut - 1] === 255) lastOpaqueCut--;
      if (lastOpaqueCut > 0 && lastOpaqueCut < alphas.length) {
        trns = Buffer.from(alphas.slice(0, lastOpaqueCut));
      } else if (lastOpaqueCut === alphas.length && alphas.some((a) => a !== 255)) {
        trns = Buffer.from(alphas);
      }
      plans.push({
        colorType: 3,
        depth: depth,
        palette: palette,
        trns: trns,
        pack: function (i) {
          const o = i * 4;
          const key = ((px[o] << 24) | (px[o + 1] << 16) | (px[o + 2] << 8) | px[o + 3]) >>> 0;
          return [indexOf.get(key)];
        },
      });
    }
  }
  if (scan.gray && !is16) {
    const depth = scan.fit1 ? 1 : scan.fit2 ? 2 : scan.fit4 ? 4 : 8;
    const scale = depth === 8 ? 1 : (1 << depth) - 1;
    plans.push({
      colorType: scan.opaque ? 0 : 4,
      depth: depth,
      palette: null,
      trns: null,
      pack: (function (isGrayAlpha) {
        return function (i) {
          const o = i * 4;
          const g = depth === 8 ? px[o] : Math.round((px[o] * scale) / 255);
          return isGrayAlpha ? [g, px[o + 3]] : [g];
        };
      })(!scan.opaque),
    });
  }
  if (scan.gray && is16) {
    plans.push({
      colorType: scan.opaque ? 0 : 4,
      depth: 16,
      palette: null,
      trns: null,
      pack: (function (isGrayAlpha) {
        return function (i) {
          const o = i * 4;
          return isGrayAlpha ? [px[o], px[o + 3]] : [px[o]];
        };
      })(!scan.opaque),
    });
  }
  plans.push({
    colorType: scan.opaque ? 2 : 6,
    depth: is16 ? 16 : 8,
    palette: null,
    trns: null,
    pack: (function (withAlpha) {
      return function (i) {
        const o = i * 4;
        return withAlpha ? [px[o], px[o + 1], px[o + 2], px[o + 3]] : [px[o], px[o + 1], px[o + 2]];
      };
    })(!scan.opaque),
  });

  // Search effort tiers (deterministic, pixel-count only).
  const tier = n <= 1000000 ? 'S' : n <= 4000000 ? 'M' : 'L';
  const filterStrategies = tier === 'S' ? ['msad', 0, 1, 2, 4] : tier === 'M' ? ['msad', 2] : ['msad'];
  const extraStrategies = tier === 'S' ? [zlib.constants.Z_FILTERED, zlib.constants.Z_RLE] : tier === 'M' ? [zlib.constants.Z_FILTERED] : [];

  let best = null;
  for (const plan of plans) {
    const channels = plan.colorType === 0 ? 1 : plan.colorType === 2 ? 3 : plan.colorType === 3 ? 1 : plan.colorType === 4 ? 2 : 4;
    const rowBytes = Math.ceil((w * channels * plan.depth) / 8);
    const bpp = Math.max(1, Math.ceil((channels * plan.depth) / 8));
    const built = buildRawRows(decoded, plan);
    let planBest = null;
    let planBestFiltered = null;
    for (const fs of filterStrategies) {
      const filtered = filterStream(built.raw, h, rowBytes, bpp, fs);
      const res = evaluatePlan(w, h, plan, filtered, zlib.constants.Z_DEFAULT_STRATEGY);
      if (!planBest || res.size < planBest.size) {
        planBest = res;
        planBestFiltered = filtered;
      }
    }
    for (const zs of extraStrategies) {
      const res = evaluatePlan(w, h, plan, planBestFiltered, zs);
      if (res.size < planBest.size) planBest = res;
    }
    if (!best || planBest.size < best.size) best = planBest;
  }
  return best.png;
}

// ---------------------------------------------------------------------------
// Driver: mirror the input tree into the output tree, squeezing PNGs
// ---------------------------------------------------------------------------

function isPngFile(buf) {
  return buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE);
}

function processOneFile(inPath, outPath) {
  const data = fs.readFileSync(inPath);
  let out = data;
  if (isPngFile(data)) {
    try {
      const decoded = decodePng(data);
      if (decoded) {
        const squeezed = squeezePng(decoded);
        if (squeezed && squeezed.length <= data.length) out = squeezed;
      }
    } catch (err) {
      out = data;
    }
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, out);
}

function collectFiles(dir, base, acc) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(base, full);
    if (entry.isDirectory()) {
      collectFiles(full, base, acc);
    } else if (entry.isFile()) {
      acc.push({ full: full, rel: rel });
    }
  }
  return acc;
}

function main() {
  const inputDir = process.env.MAKEFUN_INPUT_DIR || 'input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR || 'output';
  fs.mkdirSync(outputDir, { recursive: true });
  let stat = null;
  try {
    stat = fs.statSync(inputDir);
  } catch (err) {
    return;
  }
  if (stat.isFile()) {
    processOneFile(inputDir, path.join(outputDir, path.basename(inputDir)));
    return;
  }
  const files = collectFiles(inputDir, inputDir, []);
  for (const f of files) {
    processOneFile(f.full, path.join(outputDir, f.rel));
  }
}

main();

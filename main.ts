// PNG Squeeze v3 — lossless PNG re-encoder (pure Node, no dependencies).
//
// Strategy, per image (1280x720 RGBA, 8-bit):
//   1. Decode the stored PNG to raw RGBA.
//   2. Build every plausible exact colour representation and keep the one
//      whose actual deflated size is smallest:
//      - <=256 distinct RGBA colours -> palette (type 3) + tRNS, in TWO
//        orders (luminance-sorted and frequency-sorted)
//      - grey (R=G=B everywhere)    -> grey (type 0), or grey+alpha (type 4),
//        AND palette (type 3) when the grey image has <=256 distinct values
//      - opaque                      -> RGB (type 2)
//      - otherwise                   -> RGBA (type 6)
//   3. For each representation, try six filter strategies (none/sub/up/avg/
//      paeth per whole image, plus per-row adaptive by min absolute value)
//      x two deflate strategies (default and Z_FILTERED) and keep the one
//      whose actual level-9 deflated size is smallest.
//   4. Emit only IHDR / PLTE / tRNS / IDAT / IEND, bit depth 8, no interlace.
//
// Deterministic: fixed work per image, no clock, no randomness, no env
// variation. v1/v2 written 2026-11-27 (session 1); v3 is the entrypoint
// revision in a later session per the make.fun provenance rules.
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---- CRC32 (PNG chunk checksums) ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), data])), 8 + data.length);
  return out;
}

// ---- PNG decode (input is colour type 6, stored, unfiltered — but
// unfilter generically so any filter 0-4 input still decodes) ----
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}
function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a) {
    throw new Error('not a PNG');
  }
  let off = 8, width = 0, height = 0, colorType = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      colorType = data[9];
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  if (colorType !== 6) throw new Error('expected RGBA input, got type ' + colorType);
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = 4, stride = width * bpp;
  const rgba = Buffer.alloc(width * height * bpp);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = rgba.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = row[x];
      if (f === 1) v = (v + a) & 0xff;
      else if (f === 2) v = (v + b) & 0xff;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (f === 4) v = (v + paeth(a, b, c)) & 0xff;
      out[x] = v;
    }
    prev = Buffer.from(out);
  }
  return { width, height, rgba };
}

// ---- Per-row filter search ----
// mode 0-4: the same filter on every row. mode 5 ("adapt"): per row, the
// filter with the smallest sum of absolute signed-byte values.
// The winner among the modes is chosen by ACTUAL deflated size, not by
// the heuristic: on these screenshots, unfiltered rows often win because
// zlib's LZ77 then matches repeated bytes across rows, which filtering
// destroys.
function filterRows(pixels, width, height, bpp, mode) {
  const stride = width * bpp;
  const out = Buffer.alloc(height * (stride + 1));
  const scratch = Buffer.alloc(stride);
  const prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const row = pixels.subarray(y * stride, (y + 1) * stride);
    let f;
    if (mode <= 4) {
      f = mode;
    } else {
      let bestFilter = 0, bestCost = Infinity;
      for (let ff = 0; ff <= 4; ff++) {
        let cost = 0;
        for (let x = 0; x < stride; x++) {
          const a = x >= bpp ? row[x - bpp] : 0;
          const b = prev[x];
          const c = x >= bpp ? prev[x - bpp] : 0;
          let pred = 0;
          if (ff === 1) pred = a;
          else if (ff === 2) pred = b;
          else if (ff === 3) pred = (a + b) >> 1;
          else if (ff === 4) pred = paeth(a, b, c);
          const d = (row[x] - pred) & 0xff;
          cost += d < 128 ? d : 256 - d;
          if (cost >= bestCost) break; // early exit: cannot win
        }
        if (cost < bestCost) { bestCost = cost; bestFilter = ff; }
      }
      f = bestFilter;
    }
    out[y * (stride + 1)] = f;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? row[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let pred = 0;
      if (f === 1) pred = a;
      else if (f === 2) pred = b;
      else if (f === 3) pred = (a + b) >> 1;
      else if (f === 4) pred = paeth(a, b, c);
      scratch[x] = (row[x] - pred) & 0xff;
    }
    scratch.copy(out, y * (stride + 1) + 1);
    prev.set(row);
  }
  return out;
}

// ---- Encode one image ----
function encodePng(width, height, rgba) {
  const px = width * height;
  // Analysis pass.
  let opaque = true, grey = true;
  const colors = new Map();
  for (let i = 0; i < px; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
    if (a !== 255) opaque = false;
    if (r !== g || g !== b) grey = false;
    if (colors.size <= 256) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      if (!colors.has(key)) colors.set(key, colors.size);
    }
  }

  // v3: build EVERY plausible exact representation; the deflate search
  // below keeps the smallest by actual size, never by heuristic.
  const candidates = [];
  const luminance = (key) => ((key >>> 24) & 0xff) * 299 + ((key >>> 16) & 0xff) * 587 + ((key >>> 8) & 0xff) * 114;
  const byLuminance = [...colors.keys()].sort((ka, kb) => luminance(ka) - luminance(kb) || ka - kb);
  const addPalette = (keys) => {
    const remap = new Map();
    const pal = new Uint8Array(keys.length * 3);
    const alpha = new Uint8Array(keys.length);
    keys.forEach((key, idx) => {
      remap.set(key, idx);
      pal[idx * 3] = (key >>> 24) & 0xff;
      pal[idx * 3 + 1] = (key >>> 16) & 0xff;
      pal[idx * 3 + 2] = (key >>> 8) & 0xff;
      alpha[idx] = key & 0xff;
    });
    const pixels = Buffer.alloc(px);
    for (let i = 0; i < px; i++) {
      const key = ((rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3]) >>> 0;
      pixels[i] = remap.get(key);
    }
    let n = alpha.length;
    while (n > 0 && alpha[n - 1] === 255) n--;
    candidates.push({ colorType: 3, bpp: 1, pixels, plte: Buffer.from(pal), trns: n > 0 ? Buffer.from(alpha.subarray(0, n)) : null });
  };
  if (grey) {
    // Grey as grey (type 0/4) AND, when <=256 distinct values, as palette:
    // palette indices are the grey values' luminance rank, so a sparse grey
    // image can compress better as indices than as raw grey bytes.
    if (opaque) {
      const pixels = Buffer.alloc(px);
      for (let i = 0; i < px; i++) pixels[i] = rgba[i * 4];
      candidates.push({ colorType: 0, bpp: 1, pixels, plte: null, trns: null });
    } else {
      const pixels = Buffer.alloc(px * 2);
      for (let i = 0; i < px; i++) {
        pixels[i * 2] = rgba[i * 4];
        pixels[i * 2 + 1] = rgba[i * 4 + 3];
      }
      candidates.push({ colorType: 4, bpp: 2, pixels, plte: null, trns: null });
    }
    if (colors.size <= 256) addPalette(byLuminance);
  } else if (colors.size <= 256) {
    // Palette in two orders: luminance-sorted (spatial correlation) and
    // frequency-sorted (common colours get small indices); kept by size.
    addPalette(byLuminance);
    const freq = new Map();
    for (let i = 0; i < px; i++) {
      const key = ((rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3]) >>> 0;
      freq.set(key, (freq.get(key) ?? 0) + 1);
    }
    const byFrequency = [...colors.keys()].sort((ka, kb) => (freq.get(kb) - freq.get(ka)) || ka - kb);
    addPalette(byFrequency);
  } else if (opaque) {
    const pixels = Buffer.alloc(px * 3);
    for (let i = 0; i < px; i++) {
      pixels[i * 3] = rgba[i * 4];
      pixels[i * 3 + 1] = rgba[i * 4 + 1];
      pixels[i * 3 + 2] = rgba[i * 4 + 2];
    }
    candidates.push({ colorType: 2, bpp: 3, pixels, plte: null, trns: null });
  } else {
    candidates.push({ colorType: 6, bpp: 4, pixels: rgba, plte: null, trns: null });
  }

  // Deflate search over every candidate: filter modes 0-5 x strategies
  // {default, Z_FILTERED}; the smallest actual IDAT wins. (v2 tried
  // Z_FILTERED only on the adaptive mode; every mode can gain from it.)
  // Selection is by TOTAL file size, not IDAT alone: a palette candidate
  // pays PLTE + tRNS overhead, so an IDAT-only comparison would wrongly
  // pick it when the saving is smaller than that overhead (i008 regressed
  // exactly this way in the first v3 run).
  let best = null;
  for (const cand of candidates) {
    const overhead = 45 + (cand.plte ? 12 + cand.plte.length : 0) + (cand.trns ? 12 + cand.trns.length : 0) + 12;
    for (let mode = 0; mode <= 5; mode++) {
      const filtered = filterRows(cand.pixels, width, height, cand.bpp, mode);
      for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
        const d = deflateSync(filtered, { level: 9, strategy });
        const total = overhead + d.length;
        if (!best || total < best.total) best = { ...cand, idat: d, total };
      }
    }
  }
  const { colorType, plte, trns, idat } = best;

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr)];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ---- Main: one run over the whole set ----
for (const id of readdirSync(INPUT_DIR).sort()) {
  const { width, height, rgba } = decodePng(readFileSync(join(INPUT_DIR, id, 'image.png')));
  const png = encodePng(width, height, rgba);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}

// SPDX-License-Identifier: MIT
// Squeeze screenshots into the smallest PNG, losslessly.
//
// One program, run as `node /bot/main.ts`. It reads eight instances from
// /input/i001..i008 (each an image.png) and writes /output/<id>/image.png
// for each: the same pixels, re-encoded as small as this program can make
// them. Node standard library only, no network, no clock, no randomness:
// the same input always produces the same output bytes.
//
// Method, per image:
//  1. Decode the stored RGBA PNG (zlib inflate + unfiltering).
//  2. Work out which exact encodings are legal: a palette when the image
//     holds at most 256 distinct RGBA colours, a grey encoding when every
//     pixel's red, green and blue are equal, an RGB encoding when every
//     pixel is opaque, a grey+alpha or RGBA encoding otherwise, and a
//     single-key transparency chunk when every non-opaque pixel is fully
//     transparent, shares one colour, and no opaque pixel shares it.
//     Transparent pixels keep their stored colour in every encoding:
//     palette entries carry their own alpha, grey+alpha and RGBA keep
//     the colour channels, and the key forms are only used when the
//     colour they would erase is provably absent from opaque pixels.
//  3. For each legal form, filter the rows several ways: each fixed
//     filter (None, Sub, Up, Average, Paeth), a per-row minimum-sum
//     choice, and a per-row brute choice that compresses each trial row
//     with zlib against the previous 32 KiB of chosen output and keeps
//     the smallest. Screen every candidate with zlib level 6, then
//     re-compress the finalists at level 9 (default and filtered
//     strategies) and keep the smallest complete file.
//  4. Emit one PNG holding only IHDR, PLTE, tRNS, IDAT and IEND, with
//     correct CRCs and a single zlib stream in one IDAT chunk.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { deflateSync, inflateSync, constants } from 'node:zlib';

const INSTANCES = 8;

// ---------------------------------------------------------------- CRC-32

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ------------------------------------------------------------ PNG writing

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function asciiBytes(text) {
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i++) out[i] = text.charCodeAt(i);
  return out;
}

// Assemble a PNG from [type, data] chunks: signature, then each chunk
// with its length, type, data and CRC.
function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (let i = 0; i < chunks.length; i++) size += 12 + chunks[i][1].length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (let i = 0; i < chunks.length; i++) {
    const type = chunks[i][0];
    const data = chunks[i][1];
    view.setUint32(at, data.length);
    out.set(asciiBytes(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = 8;
  data[9] = colourType;
  data[10] = 0;
  data[11] = 0;
  data[12] = 0;
  return data;
}

// ------------------------------------------------------------ PNG reading

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// Decode a PNG file into RGBA samples (4 bytes per pixel, rows top to
// bottom). Accepts bit depth 8, colour types 0, 2, 3, 4 and 6, the chunk
// set the contest reads, and expands palette and transparency chunks
// exactly as the contest's decoder does.
function decodePng(bytes) {
  if (bytes.length < 8) throw new Error('PNG too short');
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 0;
  let palette = null;
  let trns = null;
  const idatParts = [];
  let idatLength = 0;
  let seenIend = false;
  while (at + 12 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (at + 12 + len > bytes.length) throw new Error('truncated PNG chunk');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8) throw new Error('unsupported bit depth');
      colourType = data[9];
      if (!(colourType in CHANNELS)) throw new Error('unsupported colour type');
      if (data[12] !== 0) throw new Error('interlaced PNG');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
      idatLength += len;
    } else if (type === 'IEND') {
      seenIend = true;
      break;
    } else {
      throw new Error('unexpected chunk ' + type);
    }
  }
  if (!seenIend || idatParts.length === 0) throw new Error('PNG without IDAT/IEND');
  const idat = new Uint8Array(idatLength);
  let filled = 0;
  for (let i = 0; i < idatParts.length; i++) {
    idat.set(idatParts[i], filled);
    filled += idatParts[i].length;
  }
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat, { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to the wrong length');

  // Unfilter, row by row, into samples.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    if (filter > 4) throw new Error('unknown filter type');
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    for (let i = 0; i < stride; i++) {
      const v = raw[src + i];
      if (filter === 0) samples[o + i] = v;
      else if (filter === 1) samples[o + i] = v + (i >= bpp ? samples[o + i - bpp] : 0);
      else if (filter === 2) samples[o + i] = v + (y > 0 ? samples[p + i] : 0);
      else if (filter === 3) samples[o + i] = v + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      else samples[o + i] = v + paethPredictor(i >= bpp ? samples[o + i - bpp] : 0, y > 0 ? samples[p + i] : 0, y > 0 && i >= bpp ? samples[p + i - bpp] : 0);
    }
  }

  // Expand samples to RGBA.
  const count = width * height;
  const rgba = new Uint8Array(count * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    let key = -1;
    if (trns !== null) key = (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < count; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < count; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < count; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < count; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ------------------------------------------------------------- Filtering

// Filter one row of `cur` (stride samples, bpp samples per pixel) with
// `prev` the row above (or null) into `out`, using filter `type`.
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paethPredictor(a, b, c);
    }
  }
}

// Sum of a filtered row's bytes read as signed values: the cost the
// minimum-sum filter choice minimises.
function signedSum(row) {
  let sum = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    sum += v < 128 ? v : 256 - v;
  }
  return sum;
}

// Filter a whole image with one fixed filter type for every row.
function fixedFiltered(samples, width, height, bpp, type) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    filterRow(type, cur, prev, bpp, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    raw[y * (stride + 1)] = type;
  }
  return raw;
}

// Filter a whole image choosing, per row, the filter whose filtered
// bytes have the least signed sum (lower type on ties).
function minsumFiltered(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let bestType = 0;
    let bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t]);
      const cost = signedSum(trials[t]);
      if (cost < bestCost) {
        bestCost = cost;
        bestType = t;
      }
    }
    raw.set(trials[bestType], y * (stride + 1) + 1);
    raw[y * (stride + 1)] = bestType;
  }
  return raw;
}

// Filter a whole image choosing, per row, the filter whose single row
// (filter byte included) compresses smallest with zlib level 6 against
// the previous 32 KiB of chosen filtered output as dictionary.
function bruteFiltered(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const dictStart = Math.max(0, y * (stride + 1) - 32768);
    const dict = raw.subarray(dictStart, y * (stride + 1));
    let bestType = 0;
    let bestLength = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t].subarray(1));
      trials[t][0] = t;
      const options = dict.length > 0 ? { level: 6, dictionary: dict } : { level: 6 };
      const length = deflateSync(trials[t], options).length;
      if (length < bestLength) {
        bestLength = length;
        bestType = t;
      }
    }
    raw[y * (stride + 1)] = bestType;
    raw.set(trials[bestType].subarray(1), y * (stride + 1) + 1);
  }
  return raw;
}

// -------------------------------------------------------------- Analysis

// Scan the pixels once: whether the image is grey, whether it is fully
// opaque, and (up to 256) its distinct RGBA colours with counts.
function analyse(rgba, count) {
  let grey = true;
  let opaque = true;
  let midAlpha = false;
  const colours = new Map();
  let paletteOk = true;
  for (let i = 0; i < count; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) {
      opaque = false;
      if (a !== 0) midAlpha = true;
    }
    if (paletteOk) {
      const key = ((r * 256 + g) * 256 + b) * 256 + a;
      let entry = colours.get(key);
      if (entry === undefined) {
        if (colours.size >= 256) {
          paletteOk = false;
        } else {
          colours.set(key, { r, g, b, a, key, count: 1, first: i });
        }
      } else {
        entry.count++;
      }
    }
  }
  return { grey, opaque, midAlpha, colours: paletteOk ? [...colours.values()] : null };
}

// Whether a single transparency key can stand in for this image's
// alpha: no partial alpha, all fully transparent pixels share one
// colour, and no opaque pixel shares that colour. `channel` picks the
// colour compared: 3 channels (RGB) or 1 (grey value). Returns the key
// colour's channel values, or null.
function transparencyKey(rgba, count, channels) {
  let keyR = -1;
  let keyG = -1;
  let keyB = -1;
  for (let i = 0; i < count; i++) {
    const a = rgba[i * 4 + 3];
    if (a === 0) {
      const r = rgba[i * 4];
      const g = rgba[i * 4 + 1];
      const b = rgba[i * 4 + 2];
      if (keyR < 0) {
        keyR = r;
        keyG = g;
        keyB = b;
      } else if (r !== keyR || g !== keyG || b !== keyB) {
        return null;
      }
    }
  }
  if (keyR < 0) return null;
  for (let i = 0; i < count; i++) {
    if (rgba[i * 4 + 3] === 255 && rgba[i * 4] === keyR && rgba[i * 4 + 1] === keyG && rgba[i * 4 + 2] === keyB) {
      return null;
    }
  }
  if (channels === 1) return [keyR];
  return [keyR, keyG, keyB];
}

// ------------------------------------------------------------ Form build

// Order palette entries by luminance (Rec. 601 weights), ties by key.
function orderByLuminance(colours) {
  return [...colours].sort((x, y) => {
    const lx = x.r * 299 + x.g * 587 + x.b * 114;
    const ly = y.r * 299 + y.g * 587 + y.b * 114;
    if (lx !== ly) return lx - ly;
    return x.key - y.key;
  });
}

// Order palette entries by frequency, most common first, ties by
// first appearance.
function orderByFrequency(colours) {
  return [...colours].sort((x, y) => {
    if (y.count !== x.count) return y.count - x.count;
    return x.first - y.first;
  });
}

// Order palette entries as a nearest-neighbour chain through RGB space,
// starting from the darkest entry: neighbours in the picture tend to
// get nearby indices, which keeps filtered index differences small.
function orderByChain(colours) {
  const remaining = [...colours];
  const first = orderByLuminance(colours)[0];
  const ordered = [first];
  remaining.splice(remaining.indexOf(first), 1);
  let current = first;
  while (remaining.length > 0) {
    let bestAt = 0;
    let bestDist = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const e = remaining[i];
      const dr = e.r - current.r;
      const dg = e.g - current.g;
      const db = e.b - current.b;
      const dist = dr * dr + dg * dg + db * db;
      if (dist < bestDist || (dist === bestDist && e.key < remaining[bestAt].key)) {
        bestDist = dist;
        bestAt = i;
      }
    }
    current = remaining[bestAt];
    ordered.push(current);
    remaining.splice(bestAt, 1);
  }
  return ordered;
}

// Build one palette form: index samples, the PLTE bytes, and the tRNS
// bytes (trimmed of trailing opaque entries, or null when all opaque).
function paletteForm(rgba, count, ordered) {
  const lut = new Map();
  for (let i = 0; i < ordered.length; i++) lut.set(ordered[i].key, i);
  const indices = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const key = ((rgba[i * 4] * 256 + rgba[i * 4 + 1]) * 256 + rgba[i * 4 + 2]) * 256 + rgba[i * 4 + 3];
    indices[i] = lut.get(key);
  }
  const plte = new Uint8Array(ordered.length * 3);
  const alphas = new Uint8Array(ordered.length);
  for (let i = 0; i < ordered.length; i++) {
    plte[i * 3] = ordered[i].r;
    plte[i * 3 + 1] = ordered[i].g;
    plte[i * 3 + 2] = ordered[i].b;
    alphas[i] = ordered[i].a;
  }
  let trns = null;
  let last = ordered.length - 1;
  while (last >= 0 && alphas[last] === 255) last--;
  if (last >= 0) trns = alphas.subarray(0, last + 1);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

// The sample bytes for a non-palette colour type.
function samplesOf(rgba, count, colourType) {
  if (colourType === 6) return rgba;
  if (colourType === 0) {
    const out = new Uint8Array(count);
    for (let i = 0; i < count; i++) out[i] = rgba[i * 4];
    return out;
  }
  if (colourType === 2) {
    const out = new Uint8Array(count * 3);
    for (let i = 0; i < count; i++) {
      out[i * 3] = rgba[i * 4];
      out[i * 3 + 1] = rgba[i * 4 + 1];
      out[i * 3 + 2] = rgba[i * 4 + 2];
    }
    return out;
  }
  const out = new Uint8Array(count * 2);
  for (let i = 0; i < count; i++) {
    out[i * 2] = rgba[i * 4];
    out[i * 2 + 1] = rgba[i * 4 + 3];
  }
  return out;
}

// tRNS bytes for a single-key form: each sample as two bytes, high
// byte zero.
function keyTrns(keyValues) {
  const out = new Uint8Array(keyValues.length * 2);
  for (let i = 0; i < keyValues.length; i++) {
    out[i * 2] = 0;
    out[i * 2 + 1] = keyValues[i];
  }
  return out;
}

// All legal forms for this image, in a fixed order. Each form carries
// the bytes its PLTE/tRNS chunks add to the file (chunk overhead).
function formsOf(rgba, count, info) {
  const forms = [];
  if (info.colours !== null && !info.grey) {
    const orders = [orderByLuminance(info.colours), orderByFrequency(info.colours), orderByChain(info.colours)];
    for (let i = 0; i < orders.length; i++) forms.push(paletteForm(rgba, count, orders[i]));
  }
  if (info.grey) {
    if (info.opaque) {
      forms.push({ colourType: 0, bpp: 1, samples: samplesOf(rgba, count, 0), plte: null, trns: null });
    } else if (!info.midAlpha) {
      const key = transparencyKey(rgba, count, 1);
      if (key !== null) {
        forms.push({ colourType: 0, bpp: 1, samples: samplesOf(rgba, count, 0), plte: null, trns: keyTrns(key) });
      } else {
        forms.push({ colourType: 4, bpp: 2, samples: samplesOf(rgba, count, 4), plte: null, trns: null });
      }
    } else {
      forms.push({ colourType: 4, bpp: 2, samples: samplesOf(rgba, count, 4), plte: null, trns: null });
    }
  } else if (info.opaque) {
    forms.push({ colourType: 2, bpp: 3, samples: samplesOf(rgba, count, 2), plte: null, trns: null });
  } else if (!info.midAlpha) {
    const key = transparencyKey(rgba, count, 3);
    if (key !== null) {
      forms.push({ colourType: 2, bpp: 3, samples: samplesOf(rgba, count, 2), plte: null, trns: keyTrns(key) });
    }
  }
  forms.push({ colourType: 6, bpp: 4, samples: rgba, plte: null, trns: null });
  for (let i = 0; i < forms.length; i++) {
    const form = forms[i];
    form.overhead = 49 + (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
  }
  return forms;
}

// --------------------------------------------------------------- Encoding

// Filter one form every way the screen tries, and return each
// candidate with its level-6 screened file size. Variant order is
// fixed: fixed filters 0-4, minimum-sum, brute.
function screenForm(form, width, height) {
  const candidates = [];
  for (let type = 0; type < 5; type++) {
    const raw = fixedFiltered(form.samples, width, height, form.bpp, type);
    candidates.push({ form, variant: type, raw, size: deflateSync(raw, { level: 6 }).length + form.overhead });
  }
  const minsum = minsumFiltered(form.samples, width, height, form.bpp);
  candidates.push({ form, variant: 5, raw: minsum, size: deflateSync(minsum, { level: 6 }).length + form.overhead });
  const brute = bruteFiltered(form.samples, width, height, form.bpp);
  candidates.push({ form, variant: 6, raw: brute, size: deflateSync(brute, { level: 6 }).length + form.overhead });
  return candidates;
}

// Encode one image: screen every legal form, re-compress the finalists
// at level 9, and return the smallest complete PNG file.
function encodeImage(rgba, width, height) {
  const count = width * height;
  const info = analyse(rgba, count);
  const forms = formsOf(rgba, count, info);
  let candidates = [];
  for (let i = 0; i < forms.length; i++) candidates = candidates.concat(screenForm(forms[i], width, height));

  // Rank by screened size; ties go to the earlier form and variant.
  const ranked = candidates.map((c, i) => ({ c, i })).sort((x, y) => {
    if (x.c.size !== y.c.size) return x.c.size - y.c.size;
    return x.i - y.i;
  });

  // Finalists: the three best screened candidates, plus the brute
  // candidate of the best-ranked form when it is not among them.
  const finalists = [];
  const seen = new Set();
  for (let i = 0; i < ranked.length && finalists.length < 3; i++) {
    finalists.push(ranked[i].c);
    seen.add(ranked[i].i);
  }
  const bestForm = ranked[0].c.form;
  for (let i = 0; i < candidates.length; i++) {
    if (candidates[i].form === bestForm && candidates[i].variant === 6 && !seen.has(i)) {
      finalists.push(candidates[i]);
      break;
    }
  }

  // Only the finalists' filtered data is needed from here on; release
  // every other candidate's buffer so a set of eight large images
  // stays well inside the memory limit.
  const kept = new Set(finalists);
  for (let i = 0; i < candidates.length; i++) {
    if (!kept.has(candidates[i])) candidates[i].raw = null;
  }

  // Level-9 compression of each finalist; the winner is then tried
  // once more with the filtered strategy.
  let best = null;
  for (let i = 0; i < finalists.length; i++) {
    const stream = deflateSync(finalists[i].raw, { level: 9 });
    const size = stream.length + finalists[i].form.overhead;
    if (best === null || size < best.size) best = { form: finalists[i].form, raw: finalists[i].raw, stream, size };
  }
  const filtered = deflateSync(best.raw, { level: 9, strategy: constants.Z_FILTERED });
  if (filtered.length + best.form.overhead < best.size) {
    best = { form: best.form, raw: best.raw, stream: filtered, size: filtered.length + best.form.overhead };
  }
  return best;
}

// ------------------------------------------------------------------ Main

function idOf(k) {
  return 'i' + String(k + 1).padStart(3, '0');
}

for (let k = 0; k < INSTANCES; k++) {
  const id = idOf(k);
  const input = readFileSync('/input/' + id + '/image.png');
  const image = decodePng(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
  const result = encodeImage(image.rgba, image.width, image.height);
  const chunks = [['IHDR', ihdrOf(image.width, image.height, result.form.colourType)]];
  if (result.form.plte !== null) chunks.push(['PLTE', result.form.plte]);
  if (result.form.trns !== null) chunks.push(['tRNS', result.form.trns]);
  chunks.push(['IDAT', result.stream]);
  chunks.push(['IEND', new Uint8Array(0)]);
  const file = pngOf(chunks);
  mkdirSync('/output/' + id, { recursive: true });
  writeFileSync('/output/' + id + '/image.png', file);
}

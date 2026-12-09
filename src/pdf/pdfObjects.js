// Low-level helpers on a pdf-lib document: walking the object graph, dropping unreachable
// objects, merging duplicate streams, and decoding / re-encoding image XObjects through a canvas.
// Shared by Compress, Sanitize and Redact. Everything runs in the tab.
import { PDFName, PDFDict, PDFArray, PDFRef, PDFStream, PDFRawStream, PDFNumber, PDFBool, decodePDFRawStream } from 'pdf-lib';

export const N = (s) => PDFName.of(s);
export const nameOf = (o) => (o instanceof PDFName ? o.decodeText?.() ?? o.asString().slice(1) : null);
export const numOf = (o) => (o instanceof PDFNumber ? o.asNumber() : null);
export const dictOf = (o) => (o instanceof PDFStream ? o.dict : o instanceof PDFDict ? o : null);

/** Child values of a PDF object (dict values, array items, stream dict values). */
function children(obj) {
  if (obj instanceof PDFStream) obj = obj.dict;
  if (obj instanceof PDFDict) return [...obj.asMap().values()];
  if (obj instanceof PDFArray) return obj.asArray();
  return [];
}

/** Every indirect object reachable from the trailer (Root, Info). Returns a Set of ref tags. */
export function reachableRefs(doc) {
  const ctx = doc.context;
  const seen = new Set();
  const stack = [ctx.trailerInfo.Root, ctx.trailerInfo.Info].filter(Boolean);
  while (stack.length) {
    const o = stack.pop();
    if (o instanceof PDFRef) {
      if (seen.has(o.tag)) continue;
      seen.add(o.tag);
      const t = ctx.lookup(o);
      if (t) stack.push(...children(t));
    } else stack.push(...children(o));
  }
  return seen;
}

/** Delete objects nothing points to (left over from edits, old revisions, removed pages…). */
export function dropUnreachable(doc) {
  const keep = reachableRefs(doc);
  let n = 0;
  for (const [ref] of doc.context.enumerateIndirectObjects()) {
    if (!keep.has(ref.tag)) { doc.context.delete(ref); n++; }
  }
  return n;
}

/** Replace references everywhere (map: old tag → new PDFRef). */
export function remapRefs(doc, map) {
  if (!map.size) return;
  const fix = (o) => {
    const d = o instanceof PDFStream ? o.dict : o;
    if (d instanceof PDFDict) {
      for (const [k, v] of d.asMap()) {
        if (v instanceof PDFRef) { if (map.has(v.tag)) d.set(k, map.get(v.tag)); } else fix(v);
      }
    } else if (d instanceof PDFArray) {
      for (let i = 0; i < d.size(); i++) {
        const v = d.get(i);
        if (v instanceof PDFRef) { if (map.has(v.tag)) d.set(i, map.get(v.tag)); } else fix(v);
      }
    }
  };
  for (const [, obj] of doc.context.enumerateIndirectObjects()) fix(obj);
  const ti = doc.context.trailerInfo;
  for (const k of ['Root', 'Info']) if (ti[k] instanceof PDFRef && map.has(ti[k].tag)) ti[k] = map.get(ti[k].tag);
}

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

/** Merge byte-identical streams (fonts embedded twice, repeated images, ICC profiles). Returns how many were merged. */
export async function mergeDuplicateStreams(doc) {
  const seen = new Map(), map = new Map();
  const enc = new TextEncoder();
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream)) continue;
    const head = enc.encode(obj.dict.toString().replace(/\/Length \d+/, ''));
    const buf = new Uint8Array(head.length + obj.contents.length);
    buf.set(head); buf.set(obj.contents, head.length);
    const key = hex(await crypto.subtle.digest('SHA-256', buf));
    if (seen.has(key)) map.set(ref.tag, seen.get(key)); else seen.set(key, ref);
  }
  remapRefs(doc, map);
  for (const tag of map.keys()) {
    const [n, g] = tag.split(' ').map(Number);
    doc.context.delete(PDFRef.of(n, g));
  }
  return map.size;
}

/* ---------------- (de)compression ---------------- */
async function pipe(bytes, stream) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
}
export const deflate = (bytes) => pipe(bytes, new CompressionStream('deflate'));

/** Flate-compress streams stored without any filter. Returns bytes saved. */
export async function compressPlainStreams(doc, minSize = 128) {
  let saved = 0;
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream) || obj.dict.has(N('Filter')) || obj.contents.length < minSize) continue;
    const t = nameOf(obj.dict.lookup(N('Type')));
    if (t === 'Metadata') continue; // XMP is meant to stay readable as plain text
    const z = await deflate(obj.contents);
    if (z.length >= obj.contents.length * 0.95) continue;
    const dict = obj.dict.clone(doc.context);
    dict.set(N('Filter'), N('FlateDecode'));
    doc.context.assign(ref, PDFRawStream.of(dict, z));
    saved += obj.contents.length - z.length;
  }
  return saved;
}

/** Undo a PNG (Predictor ≥ 10) row predictor in place. */
function unpredictPng(data, cols, colors, bpc) {
  const bpp = Math.max(1, (colors * bpc) >> 3);
  const row = Math.ceil((cols * colors * bpc) / 8);
  const rows = Math.floor(data.length / (row + 1));
  const out = new Uint8Array(rows * row);
  for (let y = 0; y < rows; y++) {
    const type = data[y * (row + 1)];
    const src = y * (row + 1) + 1, dst = y * row, up = dst - row;
    for (let x = 0; x < row; x++) {
      const raw = data[src + x];
      const a = x >= bpp ? out[dst + x - bpp] : 0;
      const b = y ? out[up + x] : 0;
      const c = y && x >= bpp ? out[up + x - bpp] : 0;
      let v;
      switch (type) {
        case 1: v = raw + a; break;
        case 2: v = raw + b; break;
        case 3: v = raw + ((a + b) >> 1); break;
        case 4: { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v = raw + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c); break; }
        default: v = raw;
      }
      out[dst + x] = v & 255;
    }
  }
  return out;
}

/* ---------------- images ---------------- */
function filters(dict) {
  const f = dict.lookup(N('Filter'));
  if (!f) return [];
  if (f instanceof PDFName) return [nameOf(f)];
  if (f instanceof PDFArray) return f.asArray().map((x) => nameOf(dict.context.lookup(x)));
  return ['?'];
}
function decodeParms(dict) {
  const p = dict.lookup(N('DecodeParms'));
  return p instanceof PDFArray ? dict.context.lookup(p.get(0)) : p instanceof PDFDict ? p : null;
}
/** Number of colour components of an image's colour space, or null when it isn't a plain one. */
function components(dict) {
  const cs = dict.lookup(N('ColorSpace'));
  const n = nameOf(cs);
  if (n === 'DeviceRGB' || n === 'CalRGB') return 3;
  if (n === 'DeviceGray' || n === 'CalGray') return 1;
  if (n === 'DeviceCMYK') return 4;
  if (cs instanceof PDFArray) {
    const fam = nameOf(cs.lookup(0));
    if (fam === 'ICCBased') return numOf(dict.context.lookup(cs.get(1))?.dict?.lookup(N('N')));
    if (fam === 'CalRGB') return 3;
    if (fam === 'CalGray') return 1;
  }
  return null;
}

/** Describe an image XObject: what we can safely do with it. */
export function imageInfo(stream) {
  if (!(stream instanceof PDFRawStream)) return null;
  const d = stream.dict;
  if (nameOf(d.lookup(N('Subtype'))) !== 'Image') return null;
  const width = numOf(d.lookup(N('Width'))), height = numOf(d.lookup(N('Height')));
  const bpc = numOf(d.lookup(N('BitsPerComponent')));
  const isMask = d.lookup(N('ImageMask')) === PDFBool.True;
  const f = filters(d);
  const comps = components(d);
  const plain = !isMask && !d.has(N('Decode')) && !(d.lookup(N('Mask')) instanceof PDFArray);
  let kind = null;
  if (plain && bpc === 8 && f.length === 1 && f[0] === 'DCTDecode' && (comps === 3 || comps === 1)) kind = 'jpeg';
  else if (plain && bpc === 8 && (comps === 3 || comps === 1 || comps === 4) && f.every((x) => x === 'FlateDecode') && f.length <= 1) kind = 'raw';
  return { width, height, bpc, comps, filters: f, kind, isMask, bytes: stream.contents.length };
}

/** Decode an image XObject into ImageData (RGBA). Returns null for kinds we don't handle. */
export async function decodeImage(stream) {
  const info = imageInfo(stream);
  if (!info?.kind || !info.width || !info.height) return null;
  const { width, height, comps } = info;
  if (info.kind === 'jpeg') {
    try {
      const bmp = await createImageBitmap(new Blob([stream.contents], { type: 'image/jpeg' }));
      const c = new OffscreenCanvas(width, height);
      const x = c.getContext('2d');
      x.drawImage(bmp, 0, 0, width, height);
      bmp.close?.();
      return x.getImageData(0, 0, width, height);
    } catch { return null; }
  }
  let data;
  try { data = info.filters.length ? decodePDFRawStream(stream).decode() : stream.contents; } catch { return null; }
  const parms = decodeParms(stream.dict);
  const pred = numOf(parms?.lookup(N('Predictor'))) ?? 1;
  if (pred >= 10) data = unpredictPng(data, width, comps, 8);
  else if (pred !== 1) return null;
  if (data.length < width * height * comps) return null;
  const img = new ImageData(width, height);
  const d = img.data;
  for (let p = 0, q = 0, n = width * height; p < n; p++, q += comps) {
    const o = p * 4;
    if (comps === 3) { d[o] = data[q]; d[o + 1] = data[q + 1]; d[o + 2] = data[q + 2]; } else if (comps === 1) { d[o] = d[o + 1] = d[o + 2] = data[q]; } else {
      const k = 255 - data[q + 3];
      d[o] = ((255 - data[q]) * k) / 255; d[o + 1] = ((255 - data[q + 1]) * k) / 255; d[o + 2] = ((255 - data[q + 2]) * k) / 255;
    }
    d[o + 3] = 255;
  }
  return img;
}

/** Downscale ImageData so it is at most w×h. */
export function scaleImage(img, w, h) {
  const src = new OffscreenCanvas(img.width, img.height);
  src.getContext('2d').putImageData(img, 0, 0);
  if (w >= img.width && h >= img.height) return src;
  const dst = new OffscreenCanvas(w, h);
  const x = dst.getContext('2d');
  x.imageSmoothingQuality = 'high';
  x.drawImage(src, 0, 0, w, h);
  return dst;
}

/** Replace an image XObject's pixels with a JPEG (keeps SMask, Intent, Interpolate…). */
export async function writeJpeg(doc, ref, oldStream, canvas, quality) {
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const dict = oldStream.dict.clone(doc.context);
  for (const k of ['DecodeParms', 'Decode', 'Filter', 'Length']) dict.delete(N(k));
  dict.set(N('Filter'), N('DCTDecode'));
  dict.set(N('ColorSpace'), N('DeviceRGB'));
  dict.set(N('BitsPerComponent'), PDFNumber.of(8));
  dict.set(N('Width'), PDFNumber.of(canvas.width));
  dict.set(N('Height'), PDFNumber.of(canvas.height));
  doc.context.assign(ref, PDFRawStream.of(dict, bytes));
  return bytes.length;
}

/** Replace an image XObject's pixels losslessly (Flate RGB or Gray). */
export async function writeRaw(doc, ref, oldStream, img, gray = false) {
  const n = img.width * img.height, c = gray ? 1 : 3;
  const raw = new Uint8Array(n * c);
  for (let p = 0; p < n; p++) {
    if (gray) raw[p] = img.data[p * 4];
    else { raw[p * 3] = img.data[p * 4]; raw[p * 3 + 1] = img.data[p * 4 + 1]; raw[p * 3 + 2] = img.data[p * 4 + 2]; }
  }
  const z = await deflate(raw);
  const dict = oldStream.dict.clone(doc.context);
  for (const k of ['DecodeParms', 'Decode', 'Filter', 'Length']) dict.delete(N(k));
  dict.set(N('Filter'), N('FlateDecode'));
  dict.set(N('ColorSpace'), N(gray ? 'DeviceGray' : 'DeviceRGB'));
  dict.set(N('BitsPerComponent'), PDFNumber.of(8));
  dict.set(N('Width'), PDFNumber.of(img.width));
  dict.set(N('Height'), PDFNumber.of(img.height));
  doc.context.assign(ref, PDFRawStream.of(dict, z));
  return z.length;
}

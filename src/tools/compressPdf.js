// Compress PDF without turning pages into pictures: images are downsampled to what their size on
// the page needs and re-encoded, duplicate objects merged, unused objects dropped, plain streams
// compressed and everything packed into object streams. Text, fonts and vectors stay as they are.
import { PDFDict, PDFArray, PDFRawStream, PDFRef, decodePDFRawStream } from 'pdf-lib';
import { h, baseName, formatBytes } from '../util.js';
import { field, select } from './toolDialog.js';
import { loadForCopy } from './splitPdf.js';
import { parseOps, mul, I, readContents } from '../pdf/textRemoval.js';
import {
  N, nameOf, numOf, imageInfo, decodeImage, scaleImage, writeJpeg, writeRaw,
  dropUnreachable, mergeDuplicateStreams, compressPlainStreams,
} from '../pdf/pdfObjects.js';

const LEVELS = {
  light: { dpi: 220, q: 0.85, label: 'Light — best quality (images ≤ 220 dpi)' },
  medium: { dpi: 150, q: 0.75, label: 'Recommended — good quality (≤ 150 dpi)' },
  strong: { dpi: 96, q: 0.6, label: 'Strong — smallest file (≤ 96 dpi)' },
};

/** Largest size (points) each image is drawn at, across all pages and nested forms. */
function placedSizes(doc) {
  const ctx = doc.context;
  const sizes = new Map(); // ref tag → { w, h }
  const visit = (bytes, resources, ctm0, depth, seen) => {
    const xo = resources?.lookupMaybe?.(N('XObject'), PDFDict);
    let ctm = ctm0.slice();
    const stack = [];
    for (const op of parseOps(bytes)) {
      if (op.op === 'q') stack.push(ctm.slice());
      else if (op.op === 'Q') ctm = stack.pop() || ctm;
      else if (op.op === 'cm') { const a = op.operands.map((o) => o.num); if (a.length === 6 && a.every((v) => v != null)) ctm = mul(a, ctm); } else if (op.op === 'Do' && xo) {
        const raw = xo.get(N(op.operands[0]?.name || ''));
        if (!(raw instanceof PDFRef)) continue;
        const obj = ctx.lookup(raw);
        const sub = nameOf(obj?.dict?.lookup(N('Subtype')));
        if (sub === 'Image') {
          const w = Math.hypot(ctm[0], ctm[1]), hh = Math.hypot(ctm[2], ctm[3]);
          const s = sizes.get(raw.tag) || { w: 0, h: 0 };
          sizes.set(raw.tag, { w: Math.max(s.w, w), h: Math.max(s.h, hh) });
        } else if (sub === 'Form' && depth < 6 && !seen.has(raw.tag) && obj instanceof PDFRawStream) {
          let fb;
          try { fb = decodePDFRawStream(obj).decode(); } catch { continue; }
          const fm = obj.dict.lookup(N('Matrix'));
          const m = fm instanceof PDFArray ? fm.asArray().map((v) => numOf(ctx.lookup(v)) ?? 0) : I;
          visit(fb, obj.dict.lookupMaybe(N('Resources'), PDFDict) || resources, mul(m, ctm), depth + 1, new Set([...seen, raw.tag]));
        }
      }
    }
  };
  for (const page of doc.getPages()) {
    let bytes;
    try { bytes = readContents(page); } catch { bytes = null; }
    if (bytes) visit(bytes, page.node.Resources(), I, 0, new Set());
  }
  return sizes;
}

/** Photos compress well as JPEG; screenshots, charts and line art don't. */
function looksLikePhoto(img) {
  const d = img.data, n = img.width * img.height;
  const step = Math.max(1, Math.floor(n / 20000));
  const colours = new Set();
  for (let p = 0; p < n; p += step) {
    const o = p * 4;
    colours.add(((d[o] >> 3) << 10) | ((d[o + 1] >> 3) << 5) | (d[o + 2] >> 3));
    if (colours.size > 600) return true;
  }
  return false;
}

export async function compressDoc(doc, { dpi, q }, progress = () => {}) {
  const ctx = doc.context;
  const stats = { images: 0, merged: 0, dropped: 0, thumbs: 0, total: 0, changes: [] };
  // Page thumbnails and private application data are never needed for display.
  for (const page of doc.getPages()) { if (page.node.get(N('Thumb'))) stats.thumbs++; page.node.delete(N('Thumb')); page.node.delete(N('PieceInfo')); }
  doc.catalog.delete(N('PieceInfo'));

  const sizes = placedSizes(doc);
  const masks = new Set();
  const images = [];
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    const info = imageInfo(obj);
    if (!info) continue;
    for (const k of ['SMask', 'Mask']) { const m = obj.dict.get(N(k)); if (m instanceof PDFRef) masks.add(m.tag); }
    images.push({ ref, obj, info });
  }
  stats.total = images.length - masks.size;
  for (let i = 0; i < images.length; i++) {
    const { ref, obj, info } = images[i];
    progress(`Optimising image ${i + 1} of ${images.length}…`, 0.05 + (0.8 * i) / Math.max(1, images.length));
    if (masks.has(ref.tag) || !info.kind || info.bytes < 12_000) continue;
    const placed = sizes.get(ref.tag);
    if (!placed) continue; // not drawn anywhere: dropped below
    const needW = Math.ceil((placed.w / 72) * dpi), needH = Math.ceil((placed.h / 72) * dpi);
    const scale = Math.min(1, Math.max(needW / info.width, needH / info.height));
    const W = Math.max(1, Math.round(info.width * scale)), H = Math.max(1, Math.round(info.height * scale));
    let img;
    try { img = await decodeImage(obj); } catch { img = null; }
    if (!img) continue;
    const photo = info.kind === 'jpeg' || looksLikePhoto(img);
    if (!photo && scale > 0.9) continue; // lossless graphics at the right size: leave alone
    const canvas = scaleImage(img, W, H);
    const before = info.bytes;
    const tmp = ctx.nextRef();
    let after;
    if (photo) after = await writeJpeg(doc, tmp, obj, canvas, q);
    else {
      const small = canvas.getContext('2d').getImageData(0, 0, W, H);
      after = await writeRaw(doc, tmp, obj, small, info.comps === 1);
    }
    if (after < before * 0.9) {
      ctx.assign(ref, ctx.lookup(tmp));
      stats.images++;
      stats.changes.push(`Image ${info.width}×${info.height} → ${W}×${H} px, ${photo ? `JPEG ${Math.round(q * 100)}%` : 'lossless'}: ${formatBytes(before)} → ${formatBytes(after)}`);
    }
    ctx.delete(tmp);
  }
  progress('Merging duplicates…', 0.88);
  stats.merged = await mergeDuplicateStreams(doc);
  progress('Compressing streams…', 0.92);
  await compressPlainStreams(doc);
  stats.dropped = dropUnreachable(doc);
  return stats;
}

export const compressTool = {
  title: 'Compress PDF',
  accept: '.pdf,application/pdf',
  multiple: true,
  runLabel: 'Compress',
  options() {
    const level = select(Object.entries(LEVELS).map(([k, v]) => [k, v.label]), 'medium');
    return {
      body: h('div', { class: 'tool-options' },
        field('Level', level, 'Text, fonts and vector graphics are kept exactly; only images are downsampled and re-encoded.')),
      read: () => ({ level: level.value }),
    };
  },
  async run(files, opts, progress) {
    const out = [];
    const lines = [];
    const details = [];
    const prefix = (s) => (files.length > 1 ? `${files[f0].name}: ${s}` : s);
    let f0 = 0;
    for (let f = 0; f < files.length; f++) {
      f0 = f;
      const file = files[f];
      const sub = (t, x) => progress(files.length > 1 ? `${file.name}: ${t}` : t, (f + x) / files.length);
      sub('Reading…', 0.02);
      const doc = await loadForCopy(file);
      const stats = await compressDoc(doc, LEVELS[opts.level] || LEVELS.medium, sub);
      sub('Writing…', 0.96);
      const bytes = await doc.save({ useObjectStreams: true, addDefaultPage: false, updateFieldAppearances: false });
      const before = file.size;
      if (bytes.length >= before) {
        lines.push(`${file.name}: already compact (${formatBytes(before)}) — kept as is.`);
        details.push(prefix(`Couldn’t be made smaller (would be ${formatBytes(bytes.length)}), so the original is kept unchanged.`));
        out.push({ name: `${baseName(file.name)}_compressed.pdf`, data: new Uint8Array(await file.arrayBuffer()), type: 'application/pdf', from: f, note: 'unchanged' });
        continue;
      }
      const pct = Math.round((1 - bytes.length / before) * 100);
      lines.push(`${file.name}: ${formatBytes(before)} → ${formatBytes(bytes.length)} (−${pct}%).`);
      details.push(prefix(`${stats.images} of ${stats.total} image${stats.total === 1 ? '' : 's'} downsampled or re-encoded; text, fonts and vector graphics untouched.`));
      for (const c of stats.changes.slice(0, 25)) details.push(prefix(c));
      if (stats.changes.length > 25) details.push(prefix(`…and ${stats.changes.length - 25} more images`));
      if (stats.merged) details.push(prefix(`${stats.merged} duplicate font/image stream${stats.merged > 1 ? 's' : ''} merged`));
      if (stats.thumbs) details.push(prefix(`${stats.thumbs} embedded page thumbnail${stats.thumbs > 1 ? 's' : ''} removed`));
      if (stats.dropped) details.push(prefix(`${stats.dropped} unused object${stats.dropped > 1 ? 's' : ''} removed`));
      details.push(prefix('Streams compressed and objects packed into object streams'));
      out.push({ name: `${baseName(file.name)}_compressed.pdf`, data: bytes, type: 'application/pdf', from: f, note: `−${pct}%` });
    }
    progress('Done — review the result before saving.', 1);
    out.summary = lines.join(' ');
    out.details = details;
    return out;
  },
  zipName: () => 'compressed_pdfs.zip',
};

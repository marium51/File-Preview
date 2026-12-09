// True redaction: content under the given areas is deleted from the file, not just covered.
//  • text: each glyph whose box overlaps an area is removed from its text operator (the rest of
//    the line keeps its exact position: the removed glyph becomes an equal cursor move);
//  • images: the covered pixels are overwritten (also in the transparency mask) in a private copy
//    of the image, so other pages that reuse it are untouched; images we can't decode are removed;
//  • vector shapes lying inside an area are removed;
//  • annotations and form fields overlapping an area are removed;
//  • "ActualText"/"Alt" replacement text in marked content is dropped on redacted pages.
// Anything that can't be handled precisely (text drawn inside a Form XObject over an area, or a page
// whose content can't be parsed) makes the page "unsafe": the caller then rasterises it, painting
// the areas black before the pixels are embedded.
import { PDFName, PDFArray, PDFDict, PDFRawStream, PDFNumber, PDFRef, decodePDFRawStream } from 'pdf-lib';
import { parseOps, scanText, readContents, splice, mul, apply, I } from './textRemoval.js';
import { decodeImage, imageInfo, writeJpeg, writeRaw, nameOf, numOf } from './pdfObjects.js';

const N = (s) => PDFName.of(s);

/** Axis-aligned box of a transformed rectangle. */
function boxOf(m, x0, y0, x1, y1) {
  const pts = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map((p) => apply(p, m));
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}
const overlapArea = (a, r) => Math.max(0, Math.min(a.x1, r.x + r.width) - Math.max(a.x0, r.x)) * Math.max(0, Math.min(a.y1, r.y + r.height) - Math.max(a.y0, r.y));
const intersects = (a, r) => overlapArea(a, r) > 0;
const inside = (a, r, pad = 1) => a.x0 >= r.x - pad && a.x1 <= r.x + r.width + pad && a.y0 >= r.y - pad && a.y1 <= r.y + r.height + pad;
const toHex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
const fmt = (v) => (Math.abs(v) < 1e-4 ? '0' : (+v.toFixed(3)).toString());

function invert(m) {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!det) return null;
  return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det, (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det];
}

/** Page XObject resources: { dict, lookup(name) → { ref, obj } }. */
function xobjects(page) {
  const res = page.node.Resources();
  const dict = res?.lookupMaybe(N('XObject'), PDFDict) || null;
  return {
    dict,
    get(name) {
      if (!dict) return null;
      const raw = dict.get(N(name));
      const ref = raw instanceof PDFRef ? raw : null;
      const obj = page.doc.context.lookup(raw);
      return obj ? { ref, obj } : null;
    },
  };
}

/**
 * Walk the page's own content: images (Do / inline), forms (Do) and painted paths, with the
 * CTM at that point. Text is handled separately by scanText.
 */
function walkGraphics(page, bytes) {
  const ops = parseOps(bytes);
  const xo = xobjects(page);
  const out = [];
  let ctm = I.slice();
  const stack = [];
  let path = null; // { start, pts: [[x,y] user space] }
  const addPts = (op, pts) => {
    if (!path) path = { start: op.start, pts: [] };
    for (const p of pts) path.pts.push(apply(p, ctm));
  };
  for (const op of ops) {
    const a = op.operands.map((o) => o.num);
    switch (op.op) {
      case 'q': stack.push(ctm.slice()); break;
      case 'Q': ctm = stack.pop() || ctm; break;
      case 'cm': if (a.length === 6 && a.every((v) => v != null)) ctm = mul(a, ctm); break;
      case 'm': case 'l': addPts(op, [[a[0], a[1]]]); break;
      case 'c': addPts(op, [[a[0], a[1]], [a[2], a[3]], [a[4], a[5]]]); break;
      case 'v': case 'y': addPts(op, [[a[0], a[1]], [a[2], a[3]]]); break;
      case 're': addPts(op, [[a[0], a[1]], [a[0] + a[2], a[1] + a[3]]]); break;
      case 'h': break;
      case 'W': case 'W*': break;
      case 'S': case 's': case 'f': case 'F': case 'f*': case 'B': case 'B*': case 'b': case 'b*': case 'n': {
        if (path && op.op !== 'n' && path.pts.length) {
          const xs = path.pts.map((p) => p[0]), ys = path.pts.map((p) => p[1]);
          out.push({ type: 'path', start: path.start, end: op.end, op, box: { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) } });
        }
        path = null;
        break;
      }
      case 'BI': out.push({ type: 'inline', op, box: boxOf(ctm, 0, 0, 1, 1) }); break;
      case 'Do': {
        const name = op.operands[0]?.name;
        const x = name && xo.get(name);
        if (!x) break;
        const d = x.obj.dict;
        const sub = nameOf(d?.lookup(N('Subtype')));
        if (sub === 'Image') out.push({ type: 'image', op, name, ref: x.ref, obj: x.obj, ctm: ctm.slice(), box: boxOf(ctm, 0, 0, 1, 1) });
        else if (sub === 'Form') {
          const bb = d.lookup(N('BBox'));
          const fm = d.lookup(N('Matrix'));
          const m = fm instanceof PDFArray ? fm.asArray().map((v) => numOf(page.doc.context.lookup(v)) ?? 0) : I;
          const b = bb instanceof PDFArray ? bb.asArray().map((v) => numOf(page.doc.context.lookup(v)) ?? 0) : [0, 0, 0, 0];
          out.push({ type: 'form', op, name, obj: x.obj, box: boxOf(mul(m, ctm), b[0], b[1], b[2], b[3]) });
        }
        break;
      }
      default: break;
    }
  }
  return out;
}

/** Does a Form XObject draw anything that could hold information (text or images)? */
function formHasContent(doc, form, depth = 0) {
  if (depth > 6 || !(form instanceof PDFRawStream)) return true;
  let bytes;
  try { bytes = decodePDFRawStream(form).decode(); } catch { return true; }
  const ops = parseOps(bytes);
  if (ops.some((o) => o.op === 'BT' || o.op === 'BI')) return true;
  const xo = form.dict.lookupMaybe(N('Resources'), PDFDict)?.lookupMaybe(N('XObject'), PDFDict);
  for (const o of ops) {
    if (o.op !== 'Do') continue;
    const sub = xo ? doc.context.lookup(xo.get(N(o.operands[0]?.name || ''))) : null;
    if (!sub) continue;
    const st = nameOf(sub.dict?.lookup(N('Subtype')));
    if (st === 'Image') return true;
    if (st === 'Form' && formHasContent(doc, sub, depth + 1)) return true;
  }
  // Vector-only forms (backgrounds, borders) — signatures drawn as vectors also count as content.
  return ops.filter((o) => ['f', 'F', 'f*', 'S', 's', 'B', 'b', 'B*', 'b*'].includes(o.op)).length > 20;
}

let nameSeq = 0;
/** Black out pixel areas of an image in a private copy; returns the new resource name or null. */
async function redactImage(page, g, rects) {
  const doc = page.doc;
  const img = await decodeImage(g.obj);
  if (!img) return null;
  const inv = invert(g.ctm);
  if (!inv) return null;
  const W = img.width, H = img.height;
  const pix = (r) => {
    const b = boxOf(inv, r.x, r.y, r.x + r.width, r.y + r.height); // unit square, y up
    return { x0: Math.max(0, Math.floor(b.x0 * W) - 1), x1: Math.min(W, Math.ceil(b.x1 * W) + 1), y0: Math.max(0, Math.floor((1 - b.y1) * H) - 1), y1: Math.min(H, Math.ceil((1 - b.y0) * H) + 1) };
  };
  const areas = rects.filter((r) => intersects(g.box, r)).map(pix).filter((p) => p.x1 > p.x0 && p.y1 > p.y0);
  if (!areas.length) return g.name;
  for (const p of areas) {
    for (let y = p.y0; y < p.y1; y++) {
      for (let x = p.x0; x < p.x1; x++) { const o = (y * W + x) * 4; img.data[o] = img.data[o + 1] = img.data[o + 2] = 0; img.data[o + 3] = 255; }
    }
  }
  const info = imageInfo(g.obj);
  const ref = doc.context.nextRef();
  const gray = info.comps === 1;
  if (info.kind === 'jpeg') {
    const c = new OffscreenCanvas(W, H);
    c.getContext('2d').putImageData(img, 0, 0);
    await writeJpeg(doc, ref, g.obj, c, 0.92);
  } else await writeRaw(doc, ref, g.obj, img, gray);
  // The transparency mask could still show the shape of what was there: make those pixels opaque.
  const newObj = doc.context.lookup(ref);
  const sm = g.obj.dict.lookup(N('SMask'));
  if (sm instanceof PDFRawStream) {
    const mask = await decodeImage(sm);
    if (mask) {
      const sx = mask.width / W, sy = mask.height / H;
      for (const p of areas) {
        for (let y = Math.floor(p.y0 * sy); y < Math.min(mask.height, Math.ceil(p.y1 * sy)); y++) {
          for (let x = Math.floor(p.x0 * sx); x < Math.min(mask.width, Math.ceil(p.x1 * sx)); x++) { const o = (y * mask.width + x) * 4; mask.data[o] = mask.data[o + 1] = mask.data[o + 2] = 255; }
        }
      }
      const mref = doc.context.nextRef();
      await writeRaw(doc, mref, sm, mask, true);
      newObj.dict.set(N('SMask'), mref);
    } else newObj.dict.delete(N('SMask'));
  }
  const name = `Rd${Date.now().toString(36)}${nameSeq++}`;
  let dict = page.node.Resources().lookupMaybe(N('XObject'), PDFDict);
  if (!dict) { dict = doc.context.obj({}); page.node.Resources().set(N('XObject'), dict); }
  dict.set(N(name), ref);
  return name;
}

/** Remove widget/annotation dictionaries that overlap an area (and the form fields they belong to). */
function redactAnnots(page, rects) {
  const doc = page.doc, ctx = doc.context;
  const annots = page.node.Annots();
  if (!annots) return 0;
  const keep = [], gone = [];
  for (let i = 0; i < annots.size(); i++) {
    const raw = annots.get(i);
    const a = ctx.lookup(raw);
    const r = a?.lookup?.(N('Rect'));
    const v = r instanceof PDFArray ? r.asArray().map((x) => numOf(ctx.lookup(x)) ?? 0) : null;
    const hit = v && rects.some((q) => intersects({ x0: Math.min(v[0], v[2]), y0: Math.min(v[1], v[3]), x1: Math.max(v[0], v[2]), y1: Math.max(v[1], v[3]) }, q));
    if (hit && nameOf(a.lookup(N('Subtype'))) !== 'Popup') gone.push({ raw, a }); else keep.push(raw);
  }
  if (!gone.length) return 0;
  page.node.set(N('Annots'), ctx.obj(keep));
  // Drop removed widgets from the AcroForm field tree.
  const acro = doc.catalog.lookupMaybe(N('AcroForm'), PDFDict);
  const fields = acro?.lookupMaybe(N('Fields'), PDFArray);
  if (fields) {
    const goneTags = new Set(gone.filter((g) => g.raw instanceof PDFRef).map((g) => g.raw.tag));
    const prune = (arr) => {
      for (let i = arr.size() - 1; i >= 0; i--) {
        const r = arr.get(i);
        if (r instanceof PDFRef && goneTags.has(r.tag)) { arr.remove(i); continue; }
        const kids = ctx.lookup(r)?.lookupMaybe?.(N('Kids'), PDFArray);
        if (kids) { prune(kids); if (!kids.size()) arr.remove(i); }
      }
    };
    prune(fields);
  }
  return gone.length;
}

/**
 * Redact areas of one pdf-lib page. `rects` are in PDF user space ({x, y, width, height}).
 * Returns a report; `unsafe` lists reasons the page should be rasterised instead.
 */
export async function redactPage(page, rects) {
  const rep = { glyphs: 0, ops: 0, images: 0, imagesRemoved: 0, paths: 0, annots: 0, unsafe: [] };
  rects = rects.filter((r) => r.width > 0.5 && r.height > 0.5);
  if (!rects.length) return rep;
  let bytes;
  try { bytes = readContents(page); } catch { bytes = null; }
  if (!bytes) { rep.unsafe.push('page content could not be read'); return rep; }
  // Give the page its own resource dictionaries, so replacing an image here can't affect other pages.
  const ctx = page.doc.context;
  page.node.normalizedEntries();
  const res0 = page.node.Resources();
  const res = res0 ? res0.clone(ctx) : ctx.obj({});
  const xo0 = res.lookupMaybe(N('XObject'), PDFDict);
  if (xo0) res.set(N('XObject'), xo0.clone(ctx));
  page.node.set(N('Resources'), res);

  const edits = [];
  /* text */
  scanText(page, bytes, (op, t) => {
    const lo = t.rise - 0.25 * t.Tfs, hi = t.rise + 0.95 * t.Tfs;
    const glyphs = t.parts.filter((p) => p.bytes);
    // Unknown widths: estimate the run and remove the whole operator if it touches an area.
    if (glyphs.some((p) => p.adv == null)) {
      const est = glyphs.length * 0.6 * t.Tfs * t.Th;
      const box = boxOf(t.trm, Math.min(0, est), lo, Math.max(0, est), hi);
      if (rects.some((r) => intersects(box, r))) {
        edits.push({ op, text: op.op === "'" ? ' T* ' : op.op === '"' ? ` ${op.operands[0]?.num ?? 0} Tw ${op.operands[1]?.num ?? 0} Tc T* ` : ' ' });
        rep.ops++; rep.glyphs += glyphs.length;
      }
      return;
    }
    let hits = 0;
    const kill = t.parts.map((p) => {
      if (!p.bytes) return false;
      const box = boxOf(t.trm, Math.min(p.tx0, p.tx0 + p.adv), lo, Math.max(p.tx0, p.tx0 + p.adv), hi);
      const area = (box.x1 - box.x0) * (box.y1 - box.y0);
      const ov = rects.reduce((m, r) => Math.max(m, overlapArea(box, r)), 0);
      const k = area > 0 ? ov / area >= 0.2 : rects.some((r) => intersects({ x0: box.x0 - 0.1, y0: box.y0, x1: box.x1 + 0.1, y1: box.y1 }, r));
      if (k) hits++;
      return k;
    });
    if (!hits) return;
    rep.glyphs += hits; rep.ops++;
    const k = t.Tfs * t.Th;
    const items = [];
    let run = [], move = 0;
    const flushRun = () => { if (run.length) { items.push(`<${toHex(run.flat())}>`); run = []; } };
    const flushMove = () => { if (move) { items.push(fmt(move)); move = 0; } };
    t.parts.forEach((p, i) => {
      if (p.num != null) { flushRun(); move += p.num; return; }
      if (kill[i]) { flushRun(); move += k ? -(p.adv * 1000) / k : 0; return; }
      flushMove();
      run.push([...p.bytes]);
    });
    flushRun(); flushMove();
    const tj = ` [${items.join(' ')}] TJ `;
    let text = tj;
    if (op.op === "'") text = ` T*${tj}`;
    if (op.op === '"') text = ` ${op.operands[0]?.num ?? 0} Tw ${op.operands[1]?.num ?? 0} Tc T*${tj}`;
    edits.push({ op, text });
  });

  /* images, shapes, forms */
  const graphics = walkGraphics(page, bytes);
  const uses = new Map(), replaced = new Map();
  for (const g of graphics) if (g.type === 'image') uses.set(g.name, (uses.get(g.name) || 0) + 1);
  for (const g of graphics) {
    if (!rects.some((r) => intersects(g.box, r))) continue;
    if (g.type === 'path') {
      if (rects.some((r) => inside(g.box, r))) { edits.push({ op: { start: g.start, end: g.end }, text: ' n ' }); rep.paths++; }
    } else if (g.type === 'inline') {
      edits.push({ op: g.op, text: ' ' }); rep.imagesRemoved++;
    } else if (g.type === 'image') {
      const name = await redactImage(page, g, rects).catch(() => null);
      if (name) { edits.push({ op: g.op, text: ` /${name} Do ` }); rep.images++; } else { edits.push({ op: g.op, text: ' ' }); rep.imagesRemoved++; }
      replaced.set(g.name, (replaced.get(g.name) || 0) + 1);
    } else if (g.type === 'form' && formHasContent(page.doc, g.obj)) {
      rep.unsafe.push('content inside a form object overlaps a redaction area');
    }
  }

  /* marked-content replacement text (ActualText / Alt) can repeat the hidden words */
  for (const op of parseOps(bytes)) {
    if (op.op !== 'BDC') continue;
    const src = new TextDecoder('latin1').decode(bytes.subarray(op.start, op.end));
    if (/\/(ActualText|Alt|E)\b/.test(src) && !edits.some((e) => e.op.start <= op.start && e.op.end >= op.end)) edits.push({ op, text: ` /${op.operands[0]?.name || 'Span'} BMC ` });
  }

  // Overlapping edits (e.g. a path inside a removed range) — keep the outermost.
  edits.sort((a, b) => a.op.start - b.op.start || b.op.end - a.op.end);
  const clean = [];
  for (const e of edits) if (!clean.length || e.op.start >= clean[clean.length - 1].op.end) clean.push(e);
  if (clean.length) splice(page, bytes, clean);
  // The original (unredacted) image must not stay reachable from this page.
  const xd = res.lookupMaybe(N('XObject'), PDFDict);
  for (const [name, n] of replaced) if (n >= (uses.get(name) || 0)) xd?.delete(N(name));
  rep.annots = redactAnnots(page, rects);
  return rep;
}

/** Check that no measurable glyph is left under the areas (after redactPage). */
export function remainingGlyphs(page, rects) {
  let bytes;
  try { bytes = readContents(page); } catch { return 0; }
  if (!bytes) return 0;
  let n = 0;
  scanText(page, bytes, (op, t) => {
    const lo = t.rise - 0.25 * t.Tfs, hi = t.rise + 0.95 * t.Tfs;
    for (const p of t.parts) {
      if (!p.bytes || p.adv == null) continue;
      const box = boxOf(t.trm, Math.min(p.tx0, p.tx0 + p.adv), lo, Math.max(p.tx0, p.tx0 + p.adv), hi);
      const area = (box.x1 - box.x0) * (box.y1 - box.y0);
      if (area > 0 && rects.reduce((m, r) => Math.max(m, overlapArea(box, r)), 0) / area >= 0.2) n++;
    }
  });
  return n;
}

/**
 * Replace a page with a picture of itself, with the areas painted solid before the pixels are
 * embedded (used when precise removal isn't possible). `pdfjsPage` renders the ORIGINAL page.
 */
export async function rasterizeRedacted(page, pdfjsPage, rects, { dpi = 200, color = [0, 0, 0], baked = false } = {}) {
  const doc = page.doc;
  // baked: the page is already a picture of the source page drawn upright at the origin (protected
  // PDFs), so render the source with its own rotation and map user space straight onto the canvas.
  const crop = baked ? { x: 0, y: 0, ...page.getSize() } : page.getCropBox();
  let scale = dpi / 72;
  if (crop.width * crop.height * scale * scale > 30e6) scale = Math.sqrt(30e6 / (crop.width * crop.height));
  const vp0 = pdfjsPage.getViewport(baked ? { scale } : { scale, rotation: 0 });
  const vp = baked ? { width: vp0.width, height: vp0.height, convertToViewportPoint: (x, y) => [x * scale, (crop.height - y) * scale] } : vp0;
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(vp.width);
  canvas.height = Math.ceil(vp.height);
  const c = canvas.getContext('2d');
  c.fillStyle = '#fff';
  c.fillRect(0, 0, canvas.width, canvas.height);
  await pdfjsPage.render({ canvasContext: c, canvas, viewport: vp0, annotationMode: 0, intent: 'print' }).promise;
  c.fillStyle = `rgb(${color.map((v) => Math.round(v * 255)).join(',')})`;
  for (const r of rects) {
    const [ax, ay] = vp.convertToViewportPoint(r.x, r.y);
    const [bx, by] = vp.convertToViewportPoint(r.x + r.width, r.y + r.height);
    c.fillRect(Math.floor(Math.min(ax, bx)) - 1, Math.floor(Math.min(ay, by)) - 1, Math.ceil(Math.abs(bx - ax)) + 2, Math.ceil(Math.abs(by - ay)) + 2);
  }
  const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.9));
  const img = await doc.embedJpg(new Uint8Array(await blob.arrayBuffer()));
  canvas.width = canvas.height = 0;
  const ctx = doc.context;
  const xo = ctx.obj({ Im0: img.ref });
  page.node.set(N('Resources'), ctx.obj({ XObject: xo }));
  const content = `q ${fmt(crop.width)} 0 0 ${fmt(crop.height)} ${fmt(crop.x)} ${fmt(crop.y)} cm /Im0 Do Q`;
  page.node.set(N('Contents'), ctx.register(ctx.flateStream(new TextEncoder().encode(content))));
  page.node.delete(N('Annots'));
  page.contentStream = undefined;
  page.contentStreamRef = undefined;
}

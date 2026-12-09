// Detect form fields: turn a flat PDF form (printed lines, boxes, underscores, ☐ marks, empty table
// cells) into a fillable one. Geometry comes from the page content streams (with the transformation
// matrix tracked, including inside Form XObjects); text and labels come from pdf.js. Every candidate is
// listed in the dialog with a name taken from its label, and only the ticked ones are added.
import { PDFDict, PDFArray, PDFRawStream, PDFName, PDFNumber, degrees, rgb, decodePDFRawStream } from 'pdf-lib';
import { h, baseName, icon } from '../util.js';
import { askPassword } from './toolDialog.js';
import { openPdfjs, closePdfjs } from '../pdf/pdfjs.js';
import { loadForCopy, pageList } from './splitPdf.js';
import { parseOps, readContents, mul, apply, I } from '../pdf/textRemoval.js';

const N = (s) => PDFName.of(s);
const BOX_CHARS = /[☐□❏❑▢⬜]/;

/* ---------------- geometry from the content stream ---------------- */
function streamBytes(s) {
  if (typeof s?.getUnencodedContents === 'function') return s.getUnencodedContents();
  if (s instanceof PDFRawStream) return decodePDFRawStream(s).decode();
  return null;
}

/** Rectangles and horizontal/vertical lines painted on a page, in page user space. */
function pageGeometry(page) {
  const rects = [], hl = [], vl = [];
  const ctx = page.doc.context;
  const walk = (bytes, resources, ctm0, depth) => {
    if (!bytes || depth > 3) return;
    const ops = parseOps(bytes);
    let ctm = ctm0;
    let fillGray = 0; // 0 = black … 1 = white (null: unknown)
    const stack = [];
    let path = []; // { kind: 'rect', r } | { kind: 'seg', a, b }
    let cur = null, start = null;
    const nums = (op) => op.operands.map((o) => o.num);
    for (const op of ops) {
      const o = op.op;
      if (o === 'q') stack.push([ctm, fillGray]);
      else if (o === 'Q') [ctm, fillGray] = stack.pop() || [ctm0, 0];
      else if (o === 'cm') { const m = nums(op); if (m.length === 6 && m.every(Number.isFinite)) ctm = mul(m, ctm); }
      else if (o === 'g') fillGray = nums(op)[0] ?? null;
      else if (o === 'rg') { const [r, g, b] = nums(op); fillGray = 0.3 * r + 0.59 * g + 0.11 * b; }
      else if (o === 'k') { const [c, m, y, k] = nums(op); fillGray = 1 - Math.min(1, 0.3 * c + 0.59 * m + 0.11 * y + k); }
      else if (o === 'sc' || o === 'scn') { const v = nums(op).filter(Number.isFinite); fillGray = v.length === 1 ? v[0] : v.length === 3 ? 0.3 * v[0] + 0.59 * v[1] + 0.11 * v[2] : null; }
      else if (o === 're') {
        const [x, y, w, hh] = nums(op);
        if ([x, y, w, hh].every(Number.isFinite)) {
          const pts = [[x, y], [x + w, y], [x, y + hh], [x + w, y + hh]].map((p) => apply(p, ctm));
          const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
          path.push({ kind: 'rect', r: { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) } });
        }
        cur = start = null;
      } else if (o === 'm') { const [x, y] = nums(op); cur = start = apply([x, y], ctm); }
      else if (o === 'l') { const [x, y] = nums(op); const p = apply([x, y], ctm); if (cur) path.push({ kind: 'seg', a: cur, b: p }); cur = p; }
      else if (o === 'c' || o === 'v' || o === 'y') { const v = nums(op); cur = apply([v[v.length - 2], v[v.length - 1]], ctm); path.push({ kind: 'curve' }); }
      else if (o === 'h') { if (cur && start) path.push({ kind: 'seg', a: cur, b: start }); cur = start; }
      else if (/^(S|s|f|F|f\*|B|B\*|b|b\*|n)$/.test(o)) {
        const stroke = /^(S|s|B|B\*|b|b\*)$/.test(o), fill = /^(f|F|f\*|B|B\*|b|b\*)$/.test(o);
        if (o !== 'n' && !path.some((p) => p.kind === 'curve')) {
          // Closed 4-segment axis-aligned paths are rectangles too.
          const segs = path.filter((p) => p.kind === 'seg');
          if (segs.length >= 3 && segs.length <= 5 && !path.some((p) => p.kind === 'rect')) {
            const xs = segs.flatMap((s) => [s.a[0], s.b[0]]), ys = segs.flatMap((s) => [s.a[1], s.b[1]]);
            const axis = segs.every((s) => Math.abs(s.a[0] - s.b[0]) < 0.6 || Math.abs(s.a[1] - s.b[1]) < 0.6);
            if (axis && new Set(xs.map(Math.round)).size === 2 && new Set(ys.map(Math.round)).size === 2) {
              path = [{ kind: 'rect', r: { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) } }];
            }
          }
          for (const p of path) {
            if (p.kind === 'rect') {
              const r = p.r, w = r.x1 - r.x0, hh = r.y1 - r.y0;
              if (hh <= 2.5 && w >= 8) hl.push({ x0: r.x0, x1: r.x1, y: (r.y0 + r.y1) / 2 });
              else if (w <= 2.5 && hh >= 6) vl.push({ y0: r.y0, y1: r.y1, x: (r.x0 + r.x1) / 2 });
              else if (stroke || (fill && fillGray != null && fillGray > 0.8 && fillGray < 0.995)) {
                rects.push({ ...r, stroked: stroke });
                if (stroke) { // its edges count as lines for table detection
                  hl.push({ x0: r.x0, x1: r.x1, y: r.y0, edge: true }, { x0: r.x0, x1: r.x1, y: r.y1, edge: true });
                  vl.push({ y0: r.y0, y1: r.y1, x: r.x0, edge: true }, { y0: r.y0, y1: r.y1, x: r.x1, edge: true });
                }
              }
            } else if (p.kind === 'seg' && stroke) {
              const [ax, ay] = p.a, [bx, by] = p.b;
              if (Math.abs(ay - by) < 0.6 && Math.abs(ax - bx) >= 8) hl.push({ x0: Math.min(ax, bx), x1: Math.max(ax, bx), y: (ay + by) / 2 });
              else if (Math.abs(ax - bx) < 0.6 && Math.abs(ay - by) >= 6) vl.push({ y0: Math.min(ay, by), y1: Math.max(ay, by), x: (ax + bx) / 2 });
            }
          }
        }
        path = []; cur = start = null;
      } else if (o === 'Do' && resources) {
        const name = op.operands[0]?.name;
        const xo = resources.lookupMaybe?.(N('XObject'), PDFDict);
        const x = name && xo ? ctx.lookup(xo.get(N(name))) : null;
        if (x && x.dict?.get(N('Subtype')) === N('Form')) {
          const mArr = x.dict.lookupMaybe(N('Matrix'), PDFArray);
          const m = mArr ? mArr.asArray().map((v) => (v instanceof PDFNumber ? v.asNumber() : 0)) : I;
          walk(streamBytes(x), x.dict.lookupMaybe(N('Resources'), PDFDict) || resources, mul(m, ctm), depth + 1);
        }
      }
    }
  };
  let bytes = null;
  try { bytes = readContents(page); } catch { /* unreadable content */ }
  walk(bytes, page.node.Resources(), I, 0);
  return { rects, hl, vl };
}

/* ---------------- text from pdf.js ---------------- */
async function pageText(pdfPage) {
  // Loading the operator list makes pdf.js resolve the fonts, so symbol fonts can be recognised:
  // Wingdings / ZapfDingbats draw an empty box with the letters o, p, q or r.
  await pdfPage.getOperatorList().catch(() => {});
  const fontName = (id) => { try { return pdfPage.commonObjs.has(id) ? pdfPage.commonObjs.get(id)?.name || '' : ''; } catch { return ''; } };
  const tc = await pdfPage.getTextContent();
  const items = [];
  for (const it of tc.items) {
    if (!it.str || !it.str.trim()) continue;
    if (/^[opqr]$/.test(it.str.trim()) && /dingbat|wingding|webding/i.test(fontName(it.fontName))) it.str = '☐';
    const [a, b, c, d, e, f] = it.transform;
    if (Math.abs(b) > 0.01 || Math.abs(c) > 0.01) continue; // rotated text isn't used for labels
    const size = Math.abs(d) || it.height || 10;
    items.push({ str: it.str, x0: e, x1: e + it.width, y: f, top: f + size * 0.8, bottom: f - size * 0.2, size, rtl: it.dir === 'rtl' });
  }
  return items;
}

const overlapX = (a, b) => Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0));
const inside = (it, r, pad = 0) => {
  const cx = (it.x0 + it.x1) / 2, cy = (it.top + it.bottom) / 2;
  return cx > r.x0 - pad && cx < r.x1 + pad && cy > r.y0 - pad && cy < r.y1 + pad;
};
const cleanLabel = (s) => s.replace(/[_.…]{2,}/g, ' ').replace(/[☐□❏❑▢⬜]/g, '').replace(/\s+/g, ' ').replace(/[:：*\s]+$/, '').replace(/^[\s:*]+/, '').trim();

/** The words just before a field on its line (or the line above it), as its label. */
function findLabel(r, texts, preferRight = false, isCheck = false) {
  const midY = (r.y0 + r.y1) / 2;
  const sameLine = texts.filter((t) => t.bottom < r.y1 + 3 && t.top > r.y0 - 3 && Math.abs((t.top + t.bottom) / 2 - midY) < Math.max(10, (r.y1 - r.y0) / 2 + 4));
  const join = (arr) => cleanLabel(arr.map((t) => t.str).join(' '));
  const leftRun = () => {
    const left = sameLine.filter((t) => t.x1 <= r.x0 + 2 && r.x0 - t.x1 < 220).sort((a, b) => b.x1 - a.x1);
    const run = [];
    let edge = r.x0;
    for (const t of left) { if (edge - t.x1 > Math.max(14, t.size * 2)) break; run.unshift(t); edge = t.x0; }
    return join(run);
  };
  const rightRun = () => {
    const right = sameLine.filter((t) => t.x0 >= r.x1 - 2 && t.x0 - r.x1 < (isCheck ? 30 : 220)).sort((a, b) => a.x0 - b.x0);
    const run = [];
    let edge = r.x1;
    for (const t of right) { if (t.x0 - edge > Math.max(14, t.size * 2)) break; run.push(t); edge = t.x1; }
    return join(run);
  };
  let label = isCheck ? (preferRight ? leftRun() || rightRun() : rightRun() || leftRun()) : preferRight ? rightRun() || leftRun() : leftRun() || rightRun();
  if (!label) {
    const above = texts.filter((t) => t.bottom >= r.y1 - 2 && t.bottom - r.y1 < 26 && overlapX(t, r) > 0).sort((a, b) => a.bottom - b.bottom);
    if (above.length) label = join(texts.filter((t) => Math.abs(t.y - above[0].y) < 2 && overlapX(t, { x0: r.x0 - 40, x1: r.x1 + 40 }) > 0).sort((a, b) => a.x0 - b.x0));
  }
  return label.slice(0, 48);
}

/* ---------------- detection ---------------- */
function detectOnPage(geom, texts, pageW, pageH, widgets) {
  const cands = [];
  const words = texts.filter((t) => cleanLabel(t.str));
  const empty = (r, pad = 0) => !words.some((t) => inside(t, r, pad));
  const add = (c) => {
    const r = c.rect;
    if (r.x1 - r.x0 < 6 || r.y1 - r.y0 < 5) return;
    if (widgets.some((w) => iou(w, r) > 0.3)) return;
    if (cands.some((o) => iou(o.rect, r) > 0.4)) return;
    cands.push(c);
  };

  // 1. ☐ characters
  for (const t of texts) {
    const m = BOX_CHARS.exec(t.str);
    if (!m) continue;
    const frac = m.index / Math.max(1, t.str.length);
    const s = t.size * 0.8;
    const x = t.x0 + (t.x1 - t.x0) * frac;
    add({ type: 'check', rect: { x0: x, y0: t.y - t.size * 0.05, x1: x + s, y1: t.y - t.size * 0.05 + s }, source: 'box character' });
  }

  // 2. small empty squares → checkboxes; larger empty boxes → text fields
  const boxes = geom.rects.filter((r) => (r.x1 - r.x0) * (r.y1 - r.y0) < pageW * pageH * 0.4);
  for (const r of boxes) {
    const w = r.x1 - r.x0, hh = r.y1 - r.y0;
    if (w >= 5 && w <= 22 && hh >= 5 && hh <= 22 && Math.abs(w - hh) <= 3) {
      if (empty(r)) add({ type: 'check', rect: r, source: 'square' });
      continue;
    }
    if (w < 30 || hh < 10 || hh > 300) continue;
    if (!empty(r, -1)) continue;
    // A frame around other boxes or lines is a section, not a field.
    const holds = boxes.some((o) => o !== r && o.x0 >= r.x0 - 0.5 && o.x1 <= r.x1 + 0.5 && o.y0 >= r.y0 - 0.5 && o.y1 <= r.y1 + 0.5 && (o.x1 - o.x0) * (o.y1 - o.y0) < w * hh * 0.9);
    if (holds) continue;
    add({ type: hh > 36 ? 'multiline' : 'text', rect: inset(r, 1.5), source: 'box' });
  }

  // 3. empty table cells (from lines and box edges): fill-in cells next to a label or under a header
  const hs = geom.hl.slice().sort((a, b) => a.y - b.y);
  const vs = geom.vl;
  const ys = [...new Set(hs.map((l) => Math.round(l.y * 2) / 2))].sort((a, b) => a - b);
  for (let a = 0; a < ys.length - 1; a++) {
    const yb = ys[a], yt = ys[a + 1];
    const gap = yt - yb;
    if (gap < 10 || gap > 60) continue;
    const xs = [...new Set(vs.filter((v) => v.y0 <= yb + 1.5 && v.y1 >= yt - 1.5).map((v) => Math.round(v.x * 2) / 2))].sort((p, q) => p - q);
    for (let k = 0; k < xs.length - 1; k++) {
      const cell = { x0: xs[k], x1: xs[k + 1], y0: yb, y1: yt };
      if (cell.x1 - cell.x0 < 24) continue;
      const lineAt = (y) => hs.some((l) => Math.abs(l.y - y) < 1.5 && l.x0 <= cell.x0 + 2 && l.x1 >= cell.x1 - 2);
      if (!lineAt(yb) || !lineAt(yt) || !empty(cell, -1)) continue;
      const leftCell = { x0: xs[k - 1] ?? -1e9, x1: cell.x0, y0: yb, y1: yt };
      const aboveCell = { x0: cell.x0, x1: cell.x1, y0: yt, y1: yt + 40 };
      const hasLeft = k > 0 && !empty(leftCell, -1);
      const hasAbove = words.some((t) => inside(t, aboveCell));
      if (!hasLeft && !hasAbove) continue;
      let label = '';
      if (hasLeft) label = cleanLabel(words.filter((t) => inside(t, leftCell, -1)).sort((p, q) => q.y - p.y || p.x0 - q.x0).map((t) => t.str).join(' '));
      else {
        const col = words.filter((t) => t.bottom >= yt - 1 && (t.x0 + t.x1) / 2 > cell.x0 && (t.x0 + t.x1) / 2 < cell.x1).sort((p, q) => p.bottom - q.bottom);
        if (col.length) label = cleanLabel(col.filter((t) => Math.abs(t.y - col[0].y) < 2).sort((p, q) => p.x0 - q.x0).map((t) => t.str).join(' '));
      }
      add({ type: 'text', rect: inset(cell, 1.5), source: 'table cell', label: label.slice(0, 48) });
    }
  }

  // 4. underscore runs in text ("Name: ________")
  for (const t of texts) {
    const re = /_{3,}/g;
    let m;
    while ((m = re.exec(t.str))) {
      const n = t.str.length || 1;
      const x0 = t.x0 + ((t.x1 - t.x0) * m.index) / n, x1 = t.x0 + ((t.x1 - t.x0) * (m.index + m[0].length)) / n;
      if (x1 - x0 < 20) continue;
      const prefix = cleanLabel(t.str.slice(0, m.index));
      add({ type: 'text', rect: { x0, x1, y0: t.y - 1, y1: t.y + Math.min(16, t.size * 1.15) }, source: 'underscores', label: prefix || null });
    }
  }

  // 5. free-standing horizontal lines with nothing written on them
  for (const l of geom.hl) {
    if (l.edge) continue;
    const len = l.x1 - l.x0;
    if (len < 36 || len > pageW * 0.92) continue;
    if (vs.some((v) => v.x >= l.x0 - 1.5 && v.x <= l.x1 + 1.5 && v.y0 <= l.y + 1.5 && v.y1 >= l.y - 1.5)) continue; // part of a table
    // Space above the line, up to the next text or line.
    const above = [...words.filter((t) => overlapX(t, l) > 2 && t.bottom > l.y + 0.5).map((t) => t.bottom), ...geom.hl.filter((o) => o !== l && overlapX(o, l) > 2 && o.y > l.y + 1).map((o) => o.y)];
    const room = Math.min(18, (above.length ? Math.min(...above) : l.y + 18) - l.y - 1);
    if (room < 11) continue; // too little space to write on
    // Text sitting on the line means it's an underline, not a blank.
    if (words.some((t) => overlapX(t, l) > Math.min(20, (t.x1 - t.x0) * 0.5) && t.y >= l.y - 3 && t.y <= l.y + 6)) continue;
    // A long line with nothing beside it is a rule (under a heading, between sections).
    const sideText = words.some((t) => Math.abs(t.y - l.y) < 8 && ((t.x1 <= l.x0 + 2 && l.x0 - t.x1 < 220) || (t.x0 >= l.x1 - 2 && t.x0 - l.x1 < 220)));
    if (!sideText && len > pageW * 0.6) continue;
    add({ type: 'text', rect: { x0: l.x0, x1: l.x1, y0: l.y + 0.8, y1: l.y + 0.8 + room }, source: 'line' });
  }
  return cands;
}

function inset(r, d) { return { x0: r.x0 + d, y0: r.y0 + d, x1: r.x1 - d, y1: r.y1 - d }; }
function iou(a, b) {
  const ix = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)), iy = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  const inter = ix * iy;
  const ua = (a.x1 - a.x0) * (a.y1 - a.y0) + (b.x1 - b.x0) * (b.y1 - b.y0) - inter;
  return ua > 0 ? inter / Math.min((a.x1 - a.x0) * (a.y1 - a.y0), (b.x1 - b.x0) * (b.y1 - b.y0)) : 0;
}

function widgetRects(page) {
  const out = [];
  for (const r of page.node.Annots()?.asArray() || []) {
    const a = page.doc.context.lookup(r);
    if (!(a instanceof PDFDict) || a.get(N('Subtype')) !== N('Widget')) continue;
    const rect = a.lookupMaybe(N('Rect'), PDFArray)?.asArray().map((v) => v.asNumber?.() ?? 0);
    if (rect?.length === 4) out.push({ x0: Math.min(rect[0], rect[2]), y0: Math.min(rect[1], rect[3]), x1: Math.max(rect[0], rect[2]), y1: Math.max(rect[1], rect[3]) });
  }
  return out;
}

/** Scan a file: [{ page, type, rect, name, source }] plus page count and existing field count. */
export async function detectFields(file, progress) {
  const doc = await loadForCopy(file);
  const view = await openPdfjs(new Uint8Array(await file.arrayBuffer()), askPassword(file));
  const fields = [];
  try {
    const pages = doc.getPages();
    for (let i = 0; i < pages.length && i < 200; i++) {
      progress?.(`Scanning page ${i + 1} of ${pages.length}…`, i / pages.length);
      const page = pages[i];
      const { width, height } = page.getSize();
      const texts = await pageText(await view.getPage(i + 1));
      const found = detectOnPage(pageGeometry(page), texts, width, height, widgetRects(page));
      // Reading order: top to bottom, then left to right.
      found.sort((a, b) => (Math.abs(b.rect.y1 - a.rect.y1) > 4 ? b.rect.y1 - a.rect.y1 : a.rect.x0 - b.rect.x0));
      for (const c of found) fields.push({ ...c, page: i, name: c.label ?? findLabel(c.rect, texts, texts.some((t) => t.rtl), c.type === 'check') });
    }
  } finally { closePdfjs(view); }
  let existing = 0;
  try { existing = doc.getForm().getFields().length; } catch { /* no form */ }
  return { fields, pages: doc.getPageCount(), existing };
}

/** Unique, pdf-lib-safe field names. */
function uniqueNames(list, taken) {
  const used = new Set(taken);
  return list.map((f, i) => {
    const base = (f.name || '').replace(/[.\[\]]/g, '_').trim() || `${f.type === 'check' ? 'Checkbox' : 'Field'} ${i + 1}`;
    let n = base, k = 2;
    while (used.has(n)) n = `${base} ${k++}`;
    used.add(n);
    return n;
  });
}

const TYPE_LABEL = { text: 'Text', multiline: 'Text (several lines)', check: 'Checkbox' };
const TYPE_ICON = { text: 'input-cursor-text', multiline: 'textarea-t', check: 'check2-square' };

export const formDetectTool = {
  title: 'Detect form fields',
  accept: '.pdf,application/pdf',
  multiple: false,
  wide: true,
  runLabel: 'Add fields',
  options([file]) {
    const status = h('p', { class: 'muted small' }, 'Looking for blank lines, boxes, checkboxes and empty table cells…');
    const listEl = h('div', { class: 'form-fields', hidden: true });
    const tint = h('input', { type: 'checkbox', checked: true });
    const border = h('input', { type: 'checkbox', checked: false });
    const all = h('input', { type: 'checkbox', checked: true });
    const rows = [];
    detectFields(file).then(({ fields, existing }) => {
      if (!fields.length) {
        status.replaceChildren(icon('info-circle'), ' No blank fields were found. Fields can only be detected on printed lines, boxes, underscores, ☐ marks and empty table cells — a scanned form needs OCR first.');
        return;
      }
      status.textContent = `Found ${fields.length} possible field${fields.length === 1 ? '' : 's'}${existing ? ` (the file already has ${existing}; those spots are skipped)` : ''}. Untick any that aren’t fields and edit the names.`;
      for (const f of fields) {
        const on = h('input', { type: 'checkbox', checked: true, 'aria-label': 'Add this field' });
        const name = h('input', { class: 'input', type: 'text', value: f.name, placeholder: f.type === 'check' ? 'Checkbox' : 'Field name' });
        rows.push({ f, on, name });
        listEl.append(h('label', { class: 'form-field-row' }, on, h('span', { title: `${TYPE_LABEL[f.type]} — from ${f.source}` }, icon(TYPE_ICON[f.type])), name, h('span', { class: 'muted' }, `p${f.page + 1}`)));
      }
      listEl.hidden = false;
    }).catch((e) => status.replaceChildren(icon('exclamation-triangle-fill', 'text-warn'), ` ${e.message || e}`));
    all.addEventListener('change', () => rows.forEach((r) => { r.on.checked = all.checked; }));
    return {
      body: h('div', { class: 'tool-options' },
        status,
        h('label', { class: 'field field-inline' }, all, h('span', {}, 'Select all')),
        listEl,
        h('div', { class: 'row gap' },
          h('label', { class: 'field field-inline' }, tint, h('span', {}, 'Light blue background (shows where to fill in; it prints too)')),
          h('label', { class: 'field field-inline' }, border, h('span', {}, 'Draw a border'))),
        h('p', { class: 'muted small' }, 'The fields are added on top of the page — the printed form underneath is not changed. Fill them in with any PDF reader, or in the editor here.')),
      read: () => {
        if (!rows.length) throw new Error('Nothing to add yet — wait for the scan to finish, or this file has no detectable fields.');
        const chosen = rows.filter((r) => r.on.checked).map((r) => ({ ...r.f, name: r.name.value.trim() }));
        if (!chosen.length) throw new Error('Tick at least one field.');
        return { fields: chosen, tint: tint.checked, border: border.checked };
      },
    };
  },
  async run([file], opts, progress) {
    progress('Reading…', 0.1);
    const doc = await loadForCopy(file);
    const form = doc.getForm();
    const pages = doc.getPages();
    const names = uniqueNames(opts.fields, form.getFields().map((f) => f.getName()));
    const look = {
      borderWidth: opts.border ? 0.75 : 0,
      borderColor: opts.border ? rgb(0.45, 0.55, 0.75) : undefined,
      backgroundColor: opts.tint ? rgb(0.86, 0.91, 1) : undefined,
    };
    const counts = { text: 0, multiline: 0, check: 0 };
    const onPages = new Set();
    opts.fields.forEach((f, k) => {
      progress(`Adding field ${k + 1} of ${opts.fields.length}…`, 0.2 + (0.6 * k) / opts.fields.length);
      const page = pages[f.page];
      const r = f.rect;
      const box = { x: r.x0, y: r.y0, width: r.x1 - r.x0, height: r.y1 - r.y0, ...look, rotate: degrees(page.getRotation().angle || 0) };
      if (f.type === 'check') {
        const cb = form.createCheckBox(names[k]);
        cb.addToPage(page, box);
      } else {
        const tf = form.createTextField(names[k]);
        tf.addToPage(page, box);
        if (f.type === 'multiline') { tf.enableMultiline(); tf.setFontSize(10); }
        else tf.setFontSize(Math.max(7, Math.min(12, (r.y1 - r.y0) * 0.62)));
      }
      counts[f.type]++;
      onPages.add(f.page);
    });
    progress('Writing…', 0.85);
    const bytes = await doc.save({ useObjectStreams: true, addDefaultPage: false });
    const out = [{ name: `${baseName(file.name)}_fillable.pdf`, data: bytes, type: 'application/pdf' }];
    const n = opts.fields.length;
    out.summary = `Added ${n} fillable field${n === 1 ? '' : 's'} to ${file.name}. Open it in any PDF reader to fill it in.`;
    out.details = [
      [counts.text, ' text field', counts.text === 1 ? '' : 's', counts.multiline ? `, ${counts.multiline} multi-line` : '', counts.check ? `, ${counts.check} checkbox${counts.check === 1 ? '' : 'es'}` : ''].join(''),
      `On ${pageList([...onPages].sort((a, b) => a - b))}`,
      ...opts.fields.slice(0, 40).map((f, k) => `${TYPE_LABEL[f.type]}: “${names[k]}” (page ${f.page + 1})`),
    ];
    if (n > 40) out.details.push(`…and ${n - 40} more`);
    progress('Done — review the result before saving.', 1);
    return out;
  },
};

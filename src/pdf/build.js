// Builds the output PDF from the in-memory model using pdf-lib. Runs fully client-side.
import {
  PDFDocument, StandardFonts, rgb, degrees, BlendMode, LineCapStyle,
  PDFTextField, PDFCheckBox, PDFDropdown, PDFRadioGroup, PDFOptionList,
  PDFName, PDFHexString, PDFString,
} from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { FONTS, LINE_HEIGHT, arrowWings, textToPng, showsCover } from './annots.js';
import { COMPLEX_RE, usesPdfFont, getPdfFont, baselineOf, hasSpace, alignX } from './fonts.js';
import { removeTextInRects, shiftTextAfter } from './textRemoval.js';
import { redactPage, remainingGlyphs, rasterizeRedacted } from './redact.js';
import { dropUnreachable } from './pdfObjects.js';
import { pageFontSet, pageFontsCover, drawLineWithPageFonts, measureLineWithPageFonts } from './textWriter.js';
import { hexToRgb01, dataUrlToBytes } from '../util.js';

const color = (hex) => rgb(...hexToRgb01(hex));
const norm = (r) => ((r % 360) + 360) % 360;

export async function tryLoadLib(bytes) {
  try {
    return await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (e) {
    console.warn('pdf-lib could not load source; it will be rasterized:', e);
    return null;
  }
}

/** Read AcroForm fields (for the Form panel). */
export async function readFormFields(bytes) {
  const lib = await tryLoadLib(bytes);
  if (!lib) return [];
  let fields = [];
  try { fields = lib.getForm().getFields(); } catch { return []; }
  const out = [];
  for (const f of fields) {
    const name = f.getName();
    try {
      if (f instanceof PDFTextField) out.push({ name, kind: 'text', value: f.getText() ?? '', multiline: f.isMultiline(), readOnly: f.isReadOnly(), maxLength: f.getMaxLength() });
      else if (f instanceof PDFCheckBox) out.push({ name, kind: 'checkbox', value: f.isChecked(), readOnly: f.isReadOnly() });
      else if (f instanceof PDFDropdown) out.push({ name, kind: 'select', value: f.getSelected()[0] ?? '', options: f.getOptions(), readOnly: f.isReadOnly() });
      else if (f instanceof PDFOptionList) out.push({ name, kind: 'select', value: f.getSelected()[0] ?? '', options: f.getOptions(), readOnly: f.isReadOnly() });
      else if (f instanceof PDFRadioGroup) out.push({ name, kind: 'radio', value: f.getSelected() ?? '', options: f.getOptions(), readOnly: f.isReadOnly() });
    } catch { /* unsupported field */ }
  }
  return out;
}

function applyForm(lib, srcIdx, edits, flatten) {
  let form;
  try { form = lib.getForm(); } catch { return; }
  for (const [key, value] of edits) {
    const [s, ...rest] = key.split('::');
    if (+s !== srcIdx) continue;
    const name = rest.join('::');
    try {
      const f = form.getField(name);
      if (f instanceof PDFTextField) f.setText(String(value ?? ''));
      else if (f instanceof PDFCheckBox) (value ? f.check() : f.uncheck());
      else if (f instanceof PDFDropdown || f instanceof PDFOptionList) { if (value) f.select(value); else f.clear?.(); }
      else if (f instanceof PDFRadioGroup) { if (value) f.select(value); else f.clear(); }
    } catch (e) { console.warn('Form field update failed', name, e); }
  }
  if (flatten) {
    try { form.updateFieldAppearances(); form.flatten(); } catch (e) { console.warn('Flatten failed', e); }
  }
}

/** Map a display-space point (y down, current rotation) to PDF user space. */
function toPdf(page, dx, dy) {
  const { x: x0, y: y0, width: W, height: H } = page.getCropBox();
  switch (norm(page.getRotation().angle)) {
    case 90: return [x0 + dy, y0 + dx];
    case 180: return [x0 + W - dx, y0 + dy];
    case 270: return [x0 + W - dy, y0 + H - dx];
    default: return [x0 + dx, y0 + H - dy];
  }
}

function displaySize(page) {
  const { width, height } = page.getCropBox();
  return norm(page.getRotation().angle) % 180 ? [height, width] : [width, height];
}

function rectToPdf(page, x, y, w, h) {
  const [ax, ay] = toPdf(page, x, y);
  const [bx, by] = toPdf(page, x + w, y + h);
  return { x: Math.min(ax, bx), y: Math.min(ay, by), width: Math.abs(bx - ax), height: Math.abs(by - ay) };
}

async function rasterPage(out, pdfjsDoc, index) {
  const pg = await pdfjsDoc.getPage(index + 1);
  const vp1 = pg.getViewport({ scale: 1 });
  const k = Math.min(3, 2400 / Math.max(vp1.width, vp1.height)) || 2;
  const vp = pg.getViewport({ scale: k });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(vp.width);
  canvas.height = Math.ceil(vp.height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await pg.render({ canvasContext: ctx, canvas, viewport: vp, intent: 'print' }).promise;
  const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.9));
  const img = await out.embedJpg(new Uint8Array(await blob.arrayBuffer()));
  const page = out.addPage([vp1.width, vp1.height]);
  page.drawImage(img, { x: 0, y: 0, width: vp1.width, height: vp1.height });
  return page;
}

class Ctx {
  constructor(out) { this.out = out; this.fonts = new Map(); this.images = new Map(); }
  async font(name, bold, italic) {
    const key = `${name}${bold ? 'B' : ''}${italic ? 'I' : ''}`;
    if (!this.fonts.has(key)) {
      const F = StandardFonts;
      const map = {
        Helvetica: [F.Helvetica, F.HelveticaBold, F.HelveticaOblique, F.HelveticaBoldOblique],
        Times: [F.TimesRoman, F.TimesRomanBold, F.TimesRomanItalic, F.TimesRomanBoldItalic],
        Courier: [F.Courier, F.CourierBold, F.CourierOblique, F.CourierBoldOblique],
      };
      const set = map[name] || map.Helvetica;
      this.fonts.set(key, await this.out.embedFont(set[(bold ? 1 : 0) + (italic ? 2 : 0)]));
    }
    return this.fonts.get(key);
  }
  /** Re-embed a font lifted from the source PDF (returns null if pdf-lib can't use it). */
  async pdfFont(id) {
    const key = `pdf:${id}`;
    if (!this.fonts.has(key)) {
      const e = getPdfFont(id);
      let f = null;
      if (e) {
        try {
          this.out.registerFontkit(fontkit);
          f = await this.out.embedFont(e.bytes, { subset: false });
        } catch (err) { console.warn('Could not embed original font; using a standard font', err); }
      }
      this.fonts.set(key, f);
    }
    return this.fonts.get(key);
  }
  async image(dataUrl) {
    if (!this.images.has(dataUrl)) {
      const bytes = dataUrlToBytes(dataUrl);
      this.images.set(dataUrl, dataUrl.startsWith('data:image/jpeg') ? await this.out.embedJpg(bytes) : await this.out.embedPng(bytes));
    }
    return this.images.get(dataUrl);
  }
}

/** Delete the original text under each edit. Returns 'removed' | 'partial' | 'covered' per edit. */
function removeEdited(page, edits) {
  try {
    return removeTextInRects(page, edits.map((a) => rectToPdf(page, a.cover.x, a.cover.y, a.cover.w, a.cover.h)));
  } catch (e) {
    console.warn('Text removal failed; edits are covered only', e);
    return edits.map(() => ({ status: 'covered', fonts: [] }));
  }
}

/** Whether an edit will be written with the page's own fonts (exact original glyphs). */
export function usesPageFonts(page, a, info) {
  if (a.pageFont === false || !info?.fonts?.length || COMPLEX_RE.test(a.text || '') || !(a.text || '').trim()) return null;
  const set = pageFontSet(page, info.fonts);
  return set.length ? set : null;
}

/** Draw an edit's text with the page's own fonts. Returns false if it can't. */
async function drawEditInPage(page, a, info, ctx) {
  const set = usesPageFonts(page, a, info);
  if (!set) return false;
  const R = norm(page.getRotation().angle);
  const fallback = await ctx.font(a.font, a.bold, a.italic);
  const b = baselineOf(a);
  const lines = a.text.split('\n');
  lines.forEach((ln, i) => {
    if (!ln) return;
    const by = a.y + i * a.size * LINE_HEIGHT + a.size * b;
    const x0 = alignX(a, measureLineWithPageFonts({ text: ln, size: a.size, set, fallback }));
    drawLineWithPageFonts(page, { text: ln, size: a.size, rgb: hexToRgb01(a.color), R, set, fallback, P: (dx) => toPdf(page, x0 + dx, by) });
  });
  return true;
}

/** Width of an edit's widest line as it will be saved (display units), or null if unknown (image fallback). */
async function editWidth(page, a, info, ctx) {
  const lines = (a.text || '').split('\n');
  const set = info && usesPageFonts(page, a, info);
  let w = null;
  if (set) {
    const fallback = await ctx.font(a.font, a.bold, a.italic);
    w = (ln) => measureLineWithPageFonts({ text: ln, size: a.size, set, fallback });
  } else if (!COMPLEX_RE.test(a.text || '')) {
    let font = usesPdfFont(a) && hasSpace(a.pdfFont) ? await ctx.pdfFont(a.pdfFont) : null;
    if (!font) font = await ctx.font(a.font, a.bold, a.italic);
    try { font.encodeText(lines.join('')); w = (ln) => font.widthOfTextAtSize(ln, a.size); } catch { w = null; }
  }
  if (!w) return null;
  return Math.max(0, ...lines.map(w));
}

/**
 * Longer replacement text pushes whatever follows it on the same line (the rest of a sentence,
 * a value after a label) to the right instead of overlapping it. Only for left-aligned,
 * single-line edits whose original text was really deleted. Text from `stopX` on belongs to the
 * next edit on the line, which is moved by the caller instead. Returns { W: new width, delta }.
 */
async function pushRestOfLine(page, a, info, ctx, stopX = null) {
  if (!info || info.status !== 'removed') return { W: null, delta: 0 };
  const W = await editWidth(page, a, info, ctx);
  if (W == null || info.xEnd == null) return { W, delta: 0 };
  const leftAligned = a.align ? a.align === 'left' : !a.rtl;
  if (norm(page.getRotation().angle) !== 0 || (a.text || '').includes('\n') || !leftAligned) return { W, delta: 0 };
  const [startX] = toPdf(page, alignX(a, W), 0);
  // Grow by exactly how much wider the new text is than the old (measured the same way), so the
  // original gap before the rest of the line is kept; fall back to the deleted text's end.
  const set = usesPageFonts(page, a, info);
  let delta = startX + W - info.xEnd;
  if (set && a.original && info.x != null && pageFontsCover(set, a.original)) {
    const fallback = await ctx.font(a.font, a.bold, a.italic);
    delta = startX - info.x + W - measureLineWithPageFonts({ text: a.original, size: info.size || a.size, set, fallback });
  }
  // Only text in the same cell moves; text in the next column stays where it is.
  const move = delta > Math.max(0.3, a.size * 0.05) ? delta : 0;
  try {
    const { nextX } = shiftTextAfter(page, { x: info.xEnd, y: info.y, size: info.size || a.size, delta: move, block: info.block, stopX });
    // The new text runs into text that doesn't move (the next column): let the editor warn.
    if (stopX == null && nextX != null && startX + W > nextX + 0.3) info.overflow = true;
  } catch (e) { console.warn('Could not move the rest of the line', e); }
  return { W, delta: move };
}

/** An edit moved along by a longer edit before it on the same line (display units). */
const shifted = (a, dx) => (dx ? { ...a, x: a.x + dx, anchor: a.anchor ? { ...a.anchor, x: a.anchor.x + dx } : a.anchor } : a);

/**
 * Make room for longer edits, left to right along each line. Several edits on one line (a bold
 * label and its value) chain: each one is pushed along by the growth of the edits before it.
 * Sets res[k].shift (display units the edit moves by) and res[k].width.
 */
async function pushEdits(page, edits, res, ctx) {
  const ok = (k) => res[k]?.status === 'removed' && res[k].x != null && res[k].xEnd != null;
  const order = edits.map((_, k) => k).filter(ok).sort((p, q) => res[p].y - res[q].y || res[p].x - res[q].x);
  const shift = new Map();
  for (const k of order) {
    const info = res[k];
    const dx = shift.get(k) || 0;
    const a = shifted(edits[k], dx);
    // The next edit on this line, in the same cell and close enough to be pushed.
    const size = info.size || a.size;
    const next = order.find((j) => j !== k && Math.abs(res[j].y - info.y) < Math.max(0.5, size * 0.2) && res[j].x >= info.xEnd - 0.5 &&
      res[j].x - info.xEnd < size * 1.2 && (!info.block || !res[j].block || res[j].block.id === info.block.id));
    const { W, delta } = await pushRestOfLine(page, a, info, ctx, next != null ? res[next].x : null);
    if (next != null && delta) shift.set(next, (shift.get(next) || 0) + dx + delta);
    info.shift = dx;
    if (W != null) { info.width = W; info.dispX = alignX(a, W); }
  }
  for (let k = 0; k < edits.length; k++) {
    if (res[k] && res[k].shift == null) res[k].shift = 0;
    if (res[k] && res[k].width == null && !ok(k)) {
      const { W } = await pushRestOfLine(page, edits[k], res[k], ctx);
      if (W != null) { res[k].width = W; res[k].dispX = alignX(edits[k], W); }
    }
  }
}

/**
 * Single-page PDF with the original text under `edits` deleted — used by the editor to show
 * exactly what will be saved (so edited text sits on the real page background, watermarks included).
 */
export async function cleanedPageBytes(lib, index, rot, edits) {
  const out = await PDFDocument.create();
  const [cp] = await out.copyPages(lib, [index]);
  const page = out.addPage(cp);
  page.setRotation(degrees(norm(rot)));
  const res = removeEdited(page, edits);
  const ctx = new Ctx(out);
  // Make room for longer text first, then draw the edits that use the page's own fonts,
  // so the preview is exactly the saved result.
  for (let k = 0; k < edits.length; k++) {
    const r = res[k];
    // Where the deleted text really was (display units): the viewer's text layer can under-measure it.
    if (r.status === 'removed' && r.x != null && r.xEnd != null && norm(page.getRotation().angle) === 0) {
      const x0 = page.getCropBox().x;
      r.dispX0 = r.x - x0; r.dispX1 = r.xEnd - x0;
    }
  }
  await pushEdits(page, edits, res, ctx);
  for (let k = 0; k < edits.length; k++) {
    const a = shifted(edits[k], res[k].shift);
    const set = usesPageFonts(page, a, res[k]);
    res[k].inPage = !!set;
    res[k].complete = set ? pageFontsCover(set, a.text) : true;
    if (res[k].inPage) {
      if (res[k].status !== 'removed') page.drawRectangle({ ...rectToPdf(page, a.cover.x, a.cover.y, a.cover.w, a.cover.h), color: color(a.cover.color) });
      await drawEditInPage(page, a, res[k], ctx);
    }
  }
  return { bytes: await out.save({ useObjectStreams: false }), res };
}

async function drawAnnot(page, a, ctx) {
  const R = norm(page.getRotation().angle);
  const P = (x, y) => toPdf(page, x, y);
  switch (a.type) {
    case 'text': {
      if (a.cover && a.removal !== 'removed') {
        // The original text couldn't be deleted: hide it under a patch of its background colour.
        page.drawRectangle({ ...rectToPdf(page, a.cover.x, a.cover.y, a.cover.w, a.cover.h), color: color(a.cover.color) });
      }
      if (!a.text.trim()) return;
      if (a.info && await drawEditInPage(page, a, a.info, ctx)) return;
      let font = null, spaceFont = null;
      if (!COMPLEX_RE.test(a.text)) {
        // Prefer the PDF's own font (same look as the original); else the matching standard font.
        if (usesPdfFont(a)) {
          font = await ctx.pdfFont(a.pdfFont);
          // Subset fonts often lack a space glyph: use the fallback font's space width, like the editor does.
          if (font && !hasSpace(a.pdfFont)) spaceFont = await ctx.font(a.font, a.bold, a.italic);
        }
        if (!font) {
          font = await ctx.font(a.font, a.bold, a.italic);
          try { font.encodeText(a.text.replace(/\n/g, '')); } catch { font = null; }
        }
      }
      if (!font) {
        // Scripts that need shaping (Arabic, Hebrew, Indic…): embed as a crisp image of exactly what the editor shows.
        const png = textToPng(a);
        return drawAnnot(page, { type: 'image', x: a.x, y: a.y, w: png.w, h: png.h, dataUrl: png.dataUrl }, ctx);
      }
      const b = baselineOf(a);
      const opts = { size: a.size, font, color: color(a.color), rotate: degrees(R) };
      a.text.split('\n').forEach((ln, i) => {
        if (!ln) return;
        const by = a.y + i * a.size * LINE_HEIGHT + a.size * b;
        if (!spaceFont) {
          const [x, y] = P(alignX(a, font.widthOfTextAtSize(ln, a.size)), by);
          page.drawText(ln, { x, y, ...opts });
          return;
        }
        const sw = spaceFont.widthOfTextAtSize(' ', a.size);
        const parts = ln.split(/(\s+)/).filter(Boolean);
        let cx = alignX(a, parts.reduce((t, part) => t + (/^\s/.test(part) ? sw * part.length : font.widthOfTextAtSize(part, a.size)), 0));
        for (const part of parts) {
          if (/^\s/.test(part)) { cx += sw * part.length; continue; }
          const [x, y] = P(cx, by);
          page.drawText(part, { x, y, ...opts });
          cx += font.widthOfTextAtSize(part, a.size);
        }
      });
      break;
    }
    case 'rect': {
      const r = rectToPdf(page, a.x, a.y, a.w, a.h);
      page.drawRectangle({
        ...r,
        color: a.fill ? color(a.fill) : undefined,
        borderColor: a.width > 0 ? color(a.color) : undefined,
        borderWidth: a.width,
        opacity: a.opacity ?? 1,
        borderOpacity: a.opacity ?? 1,
      });
      break;
    }
    case 'ellipse': {
      const [cx, cy] = P(a.x + a.w / 2, a.y + a.h / 2);
      const swap = R % 180 !== 0;
      page.drawEllipse({
        x: cx, y: cy,
        xScale: (swap ? a.h : a.w) / 2, yScale: (swap ? a.w : a.h) / 2,
        color: a.fill ? color(a.fill) : undefined,
        borderColor: a.width > 0 ? color(a.color) : undefined,
        borderWidth: a.width,
        opacity: a.opacity ?? 1,
        borderOpacity: a.opacity ?? 1,
      });
      break;
    }
    case 'highlight': {
      if (a.style === 'underline' || a.style === 'strike') {
        const yy = a.style === 'underline' ? a.y + a.h - 0.6 : a.y + a.h * 0.55;
        const [x1, y1] = P(a.x, yy), [x2, y2] = P(a.x + a.w, yy);
        page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness: 1.2, color: color(a.color) });
      } else {
        page.drawRectangle({ ...rectToPdf(page, a.x, a.y, a.w, a.h), color: color(a.color), opacity: a.opacity ?? 0.45, blendMode: BlendMode.Multiply });
      }
      break;
    }
    case 'whiteout':
      page.drawRectangle({ ...rectToPdf(page, a.x, a.y, a.w, a.h), color: color(a.color || '#ffffff') });
      break;
    case 'redact':
      page.drawRectangle({ ...rectToPdf(page, a.x, a.y, a.w, a.h), color: color(a.color || '#000000') });
      break;
    case 'image': {
      const img = await ctx.image(a.dataUrl);
      const [x, y] = P(a.x, a.y + a.h);
      page.drawImage(img, { x, y, width: a.w, height: a.h, rotate: degrees(R) });
      break;
    }
    case 'ink': {
      if (!a.points.length) return;
      const pts = a.points.map(([x, y]) => P(x, y));
      let d = `M${pts[0][0]} ${-pts[0][1]}`;
      if (pts.length === 1) d += `L${pts[0][0] + 0.01} ${-pts[0][1]}`;
      for (let i = 1; i < pts.length; i++) d += `L${pts[i][0].toFixed(2)} ${(-pts[i][1]).toFixed(2)}`;
      page.drawSvgPath(d, { x: 0, y: 0, borderColor: color(a.color), borderWidth: a.width, borderLineCap: LineCapStyle.Round, borderOpacity: a.opacity ?? 1 });
      break;
    }
    case 'line': {
      const seg = (p1, p2) => {
        const [x1, y1] = P(...p1), [x2, y2] = P(...p2);
        page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness: a.width, color: color(a.color), lineCap: LineCapStyle.Round, opacity: a.opacity ?? 1 });
      };
      seg([a.x1, a.y1], [a.x2, a.y2]);
      if (a.arrow) for (const w of arrowWings(a)) seg(w, [a.x2, a.y2]);
      break;
    }
  }
}

async function drawExtras(page, i, total, extras, ctx) {
  const R = norm(page.getRotation().angle);
  const [W, H] = displaySize(page);
  const wm = extras.watermark;
  if (wm?.text) {
    const font = await ctx.font('Helvetica', true);
    let text = wm.text;
    try { font.encodeText(text); } catch { text = text.replace(/[^\x20-\x7e]/g, '?'); }
    const size = wm.size || Math.min(W, H) / Math.max(4, text.length * 0.55);
    const tw = font.widthOfTextAtSize(text, size);
    const ang = (wm.angle ?? 45) * Math.PI / 180;
    // Start of baseline in display space so the text is centred, rising at `ang`.
    const dx = W / 2 - (tw / 2) * Math.cos(ang) + (size * 0.35) * Math.sin(ang);
    const dy = H / 2 + (tw / 2) * Math.sin(ang) + (size * 0.35) * Math.cos(ang);
    const [x, y] = toPdf(page, dx, dy);
    page.drawText(text, { x, y, size, font, color: color(wm.color || '#ff0000'), opacity: wm.opacity ?? 0.2, rotate: degrees(R + (wm.angle ?? 45)) });
  }
  const pn = extras.pageNumbers;
  if (pn?.enabled) {
    const font = await ctx.font('Helvetica', false);
    const text = (pn.format || '{n} / {total}').replace('{n}', i + 1 + (pn.start ? pn.start - 1 : 0)).replace('{total}', total);
    const size = pn.size || 10;
    const tw = font.widthOfTextAtSize(text, size);
    const margin = 24;
    const pos = pn.position || 'bottom-center';
    const dy = pos.startsWith('top') ? margin + size : H - margin;
    const dx = pos.endsWith('left') ? margin : pos.endsWith('right') ? W - margin - tw : (W - tw) / 2;
    const [x, y] = toPdf(page, dx, dy);
    page.drawText(text, { x, y, size, font, color: color(pn.color || '#333333'), rotate: degrees(R) });
  }
}

/**
 * Build PDF bytes.
 * @param st       editor state: { sources, pages, formEdits(Map), meta }
 * @param opts.pages        subset/ordering of pages (default all)
 * @param opts.annots       draw annotations (default true)
 * @param opts.extras       { watermark, pageNumbers }
 * @param opts.flattenForms flatten AcroForm fields into page content
 */
export async function buildPdf(st, { pages = st.pages, annots = true, extras = {}, flattenForms = false, meta = st.meta, report = null } = {}) {
  const usedSrc = [...new Set(pages.filter((p) => p.src >= 0).map((p) => p.src))];
  const libs = new Map();
  for (const s of usedSrc) libs.set(s, await tryLoadLib(st.sources[s].bytes));
  const S = usedSrc[0];
  const identity = usedSrc.length === 1 && libs.get(S) && pages.length === libs.get(S).getPageCount() && pages.every((p, i) => p.src === S && p.index === i);

  for (const s of usedSrc) {
    const lib = libs.get(s);
    if (lib) applyForm(lib, s, st.formEdits || new Map(), flattenForms || !identity);
  }

  let out;
  const outPages = [];
  if (identity) {
    out = libs.get(S);
    outPages.push(...out.getPages());
  } else {
    out = await PDFDocument.create();
    const copies = new Map();
    for (const s of usedSrc) {
      const lib = libs.get(s);
      if (!lib) continue;
      // copyPages returns the same object for repeated indices within one call, so
      // split duplicates into separate rounds.
      const counts = new Map(), rounds = [];
      for (const p of pages) {
        if (p.src !== s) continue;
        const c = counts.get(p.index) || 0;
        counts.set(p.index, c + 1);
        (rounds[c] ||= []).push(p.index);
      }
      const q = new Map();
      for (const r of rounds) {
        const cp = await out.copyPages(lib, r);
        r.forEach((idx, k) => { if (!q.has(idx)) q.set(idx, []); q.get(idx).push(cp[k]); });
      }
      copies.set(s, q);
    }
    for (const p of pages) {
      if (p.src < 0) outPages.push(out.addPage([p.baseW, p.baseH]));
      else if (libs.get(p.src)) outPages.push(out.addPage(copies.get(p.src).get(p.index).shift()));
      else outPages.push(await rasterPage(out, st.sources[p.src].doc, p.index));
    }
  }

  pages.forEach((p, i) => {
    const raster = p.src >= 0 && !libs.get(p.src);
    outPages[i].setRotation(degrees(norm(raster ? p.rot - p.origRot : p.rot)));
  });

  const ctx = new Ctx(out);
  const editReport = { removed: 0, partial: 0, covered: 0 };
  const redactReport = { areas: 0, glyphs: 0, images: 0, paths: 0, annots: 0, rasterized: 0 };
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    // True redaction first: delete what lies under the redaction areas from the page itself.
    const reds = annots && p.src >= 0 ? p.annots.filter((a) => a.type === 'redact') : [];
    if (reds.length) await applyRedactions(outPages[i], reds, st.sources[p.src].doc, p.index, !libs.get(p.src), redactReport);
    // Delete the original text behind "edit page text" changes (before drawing anything new).
    const edits = annots && p.src >= 0 && libs.get(p.src) ? p.annots.filter((a) => a.type === 'text' && a.cover) : [];
    if (edits.length) {
      const res = removeEdited(outPages[i], edits);
      for (const r of res) editReport[r.status]++;
      await pushEdits(outPages[i], edits, res, ctx);
      // Draw with the real outcome: no background patch where the original text is gone,
      // and the page's own fonts for the new text.
      const status = new Map(edits.map((a, k) => [a, res[k]]));
      if (annots) for (const a of p.annots) await drawAnnot(outPages[i], status.has(a) ? { ...shifted(a, status.get(a).shift), removal: status.get(a).status, info: status.get(a) } : a, ctx);
    } else {
      if (annots && p.src >= 0) editReport.covered += p.annots.filter((a) => a.type === 'text' && a.cover).length;
      if (annots) for (const a of p.annots) await drawAnnot(outPages[i], a.cover ? { ...a, removal: 'covered' } : a, ctx);
    }
    if (extras.watermark?.text || extras.pageNumbers?.enabled) await drawExtras(outPages[i], i, pages.length, extras, ctx);
  }

  if (report) Object.assign(report, editReport, { redact: redactReport });
  if (meta) applyMetadata(out, meta);
  // Replaced content streams and images stay in the file unless removed: drop everything that is
  // no longer reachable, so deleted text and redacted pixels are really gone.
  await out.flush?.(); // write pending fonts/images first so their objects are counted as reachable
  dropUnreachable(out);
  return out.save({ useObjectStreams: true, updateFieldAppearances: true });
}

async function applyRedactions(page, reds, pdfjsDoc, index, raster, rep) {
  const rects = reds.map((a) => rectToPdf(page, a.x, a.y, a.w, a.h));
  rep.areas += rects.length;
  let unsafe = raster ? ['page was rasterised'] : [];
  if (!raster) {
    try {
      const r = await redactPage(page, rects);
      for (const k of ['glyphs', 'images', 'paths', 'annots']) rep[k] += r[k];
      rep.images += r.imagesRemoved;
      unsafe = r.unsafe;
      const left = remainingGlyphs(page, rects);
      if (left) unsafe.push(left + ' glyphs still under an area');
    } catch (e) {
      console.warn('Precise redaction failed; rasterising the page', e);
      unsafe.push(String(e.message || e));
    }
  }
  if (unsafe.length) {
    console.info('Redaction: rasterising page', index + 1, unsafe);
    const pg = await pdfjsDoc.getPage(index + 1);
    await rasterizeRedacted(page, pg, rects, { baked: raster, color: hexToRgb01(reds[0].color || '#000000') });
    rep.rasterized++;
  }
}

/* ---------------- metadata ---------------- */
const STD_KEYS = new Set(['Title', 'Author', 'Subject', 'Keywords', 'Creator', 'Producer', 'CreationDate', 'ModDate', 'Trapped']);
const decodeName = (n) => { try { return n.decodeText(); } catch { return n.asString().slice(1); } };
const decodeVal = (v) => (v instanceof PDFString || v instanceof PDFHexString ? v.decodeText() : v?.toString?.() ?? '');

/** Read every Info-dictionary entry plus the document language. Returns null if pdf-lib can't parse the file. */
export async function readMetadata(bytes) {
  const lib = await tryLoadLib(bytes);
  if (!lib) return null;
  const info = lib.getInfoDict();
  const custom = [];
  for (const [k, v] of info.entries()) {
    const key = decodeName(k);
    if (!STD_KEYS.has(key)) custom.push({ key, value: decodeVal(info.lookup(k) ?? v) });
  }
  let language = '';
  try { const l = lib.catalog.lookup(PDFName.of('Lang')); language = l ? decodeVal(l) : ''; } catch { /* none */ }
  return {
    title: lib.getTitle() ?? '', author: lib.getAuthor() ?? '', subject: lib.getSubject() ?? '', keywords: lib.getKeywords() ?? '',
    creator: lib.getCreator() ?? '', producer: lib.getProducer() ?? '',
    creationDate: lib.getCreationDate() || null, modDate: lib.getModificationDate() || null,
    language, custom, origCustomKeys: custom.map((c) => c.key), autoModDate: true,
  };
}

const xmlEsc = (s) => String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
const validDate = (d) => (d instanceof Date && !Number.isNaN(d.getTime()) ? d : null);

function applyMetadata(out, meta) {
  const info = out.getInfoDict();
  const setText = (key, v) => { if (v) info.set(PDFName.of(key), PDFHexString.fromText(v)); else info.delete(PDFName.of(key)); };
  setText('Title', meta.title);
  if (meta.title) out.setTitle(meta.title, { showInWindowTitleBar: true });
  setText('Author', meta.author);
  setText('Subject', meta.subject);
  setText('Keywords', meta.keywords);
  setText('Creator', meta.creator);
  setText('Producer', meta.producer);
  const created = validDate(meta.creationDate ? new Date(meta.creationDate) : null);
  if (created) out.setCreationDate(created); else info.delete(PDFName.of('CreationDate'));
  const modified = meta.autoModDate !== false ? new Date() : validDate(meta.modDate ? new Date(meta.modDate) : null);
  if (modified) out.setModificationDate(modified); else info.delete(PDFName.of('ModDate'));
  if (meta.language) out.setLanguage(meta.language); else out.catalog.delete(PDFName.of('Lang'));

  for (const k of meta.origCustomKeys || []) info.delete(PDFName.of(k));
  for (const { key, value } of meta.custom || []) {
    const k = key.trim();
    if (k && !STD_KEYS.has(k)) info.set(PDFName.of(k), PDFHexString.fromText(value ?? ''));
  }

  // Keep XMP (read by Acrobat and many DMS tools) in sync with the Info dictionary.
  const kw = (meta.keywords || '').split(/[,;]/).map((s) => s.trim()).filter(Boolean);
  const alt = (tag, v) => (v ? `<${tag}><rdf:Alt><rdf:li xml:lang="x-default">${xmlEsc(v)}</rdf:li></rdf:Alt></${tag}>` : '');
  const simple = (tag, v) => (v ? `<${tag}>${xmlEsc(v)}</${tag}>` : '');
  const xmp = `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:pdf="http://ns.adobe.com/pdf/1.3/">
<dc:format>application/pdf</dc:format>
${alt('dc:title', meta.title)}
${meta.author ? `<dc:creator><rdf:Seq>${meta.author.split(/;/).map((a) => `<rdf:li>${xmlEsc(a.trim())}</rdf:li>`).join('')}</rdf:Seq></dc:creator>` : ''}
${alt('dc:description', meta.subject)}
${kw.length ? `<dc:subject><rdf:Bag>${kw.map((k) => `<rdf:li>${xmlEsc(k)}</rdf:li>`).join('')}</rdf:Bag></dc:subject>` : ''}
${meta.language ? `<dc:language><rdf:Bag><rdf:li>${xmlEsc(meta.language)}</rdf:li></rdf:Bag></dc:language>` : ''}
${simple('pdf:Keywords', meta.keywords)}
${simple('pdf:Producer', meta.producer)}
${simple('xmp:CreatorTool', meta.creator)}
${created ? simple('xmp:CreateDate', created.toISOString()) : ''}
${modified ? simple('xmp:ModifyDate', modified.toISOString()) : ''}
<xmp:MetadataDate>${new Date().toISOString()}</xmp:MetadataDate>
</rdf:Description></rdf:RDF></x:xmpmeta>
<?xpacket end="w"?>`;
  const stream = out.context.stream(new TextEncoder().encode(xmp), { Type: 'Metadata', Subtype: 'XML' });
  out.catalog.set(PDFName.of('Metadata'), out.context.register(stream));
}

/** Build a PDF from images (each image becomes a page sized to the image). */
export async function imagesToPdfBytes(images) {
  const out = await PDFDocument.create();
  for (const im of images) {
    const bytes = dataUrlToBytes(im.dataUrl);
    const emb = im.dataUrl.startsWith('data:image/jpeg') ? await out.embedJpg(bytes) : await out.embedPng(bytes);
    // Scans that state their resolution keep their paper size; otherwise fit the longest side
    // within A4's long edge (842pt) so pages are a sensible size.
    const scale = Math.min(1, 842 / Math.max(im.width, im.height));
    const w = im.ptW || im.width * scale, hh = im.ptH || im.height * scale;
    const page = out.addPage([w, hh]);
    page.drawImage(emb, { x: 0, y: 0, width: w, height: hh });
  }
  return out.save();
}

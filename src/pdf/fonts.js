// Fonts for edited PDF text: reuse the PDF's own embedded fonts when they can draw the
// new text, otherwise fall back to the closest standard font (same family, weight, slant).
import fontkit from '@pdf-lib/fontkit';

export const LINE_HEIGHT = 1.2;

export const FONTS = {
  Helvetica: { css: 'Helvetica, Arial, "Liberation Sans", sans-serif', baseline: 0.95 },
  Times: { css: '"Times New Roman", Times, "Liberation Serif", serif', baseline: 0.94 },
  Courier: { css: '"Courier New", Courier, "Liberation Mono", monospace', baseline: 0.87 },
};

// Scripts that need shaping (joining, reordering). Embedded PDF fonts are usually stripped of
// the tables that make that work, so these always use a full system font.
export const COMPLEX_RE = /[֐-ࣿऀ-෿ༀ-࿿က-႟ក-៿יִ-﷿ﹰ-﻿]/;
const RTL_STRONG = /[֐-ࣿיִ-﷿ﹰ-﻿]/;
const LTR_STRONG = /[A-Za-zÀ-ɏͰ-ϿЀ-ӿऀ-෿]/;

/** Direction of the first strong character. */
export function isRtl(text = '') {
  for (const ch of text) {
    if (RTL_STRONG.test(ch)) return true;
    if (LTR_STRONG.test(ch)) return false;
  }
  return false;
}

/* ---------------- registry of fonts lifted from the PDF ---------------- */
const registry = new Map(); // id -> { id, family, bytes, name, bold, italic, kit, ready }
const byKey = new Map();
let seq = 0;

export const getPdfFont = (id) => (id ? registry.get(id) || null : null);

/** Closest standard font + style for a PDF font name (e.g. "ABCDEF+Arial-BoldItalicMT"). */
export function styleFromName(rawName = '', f = {}) {
  const n = rawName.replace(/^[A-Z]{6}\+/, '');
  const mono = !!f.isMonospace || /courier|mono|consol|menlo|typewriter/i.test(n);
  const serif = !mono && !/sans|arial|helvet|verdana|tahoma|segoe|calibri|gothic/i.test(n) &&
    (!!f.isSerifFont || /times|serif|georgia|garamond|roman|cambria|book|minion|palatino|caslon|baskerville|didot|bodoni/i.test(n));
  return {
    font: mono ? 'Courier' : serif ? 'Times' : 'Helvetica',
    bold: !!(f.bold || f.black) || /bold|black|heavy|semibold|demi|[-,]bd\b/i.test(n),
    italic: !!f.italic || /italic|oblique|[-,]it\b/i.test(n),
    name: n,
  };
}

/**
 * Register a pdf.js font object (needs `fontExtraProperties: true`). Returns
 * { id, font, bold, italic, name } — `id` is null when the font file can't be reused.
 */
export async function registerPdfFont(f) {
  const style = styleFromName(f?.name || f?.fallbackName || '', f || {});
  const data = f && !f.missingFile && !f.isType3Font ? f.data : null;
  if (!data || !data.length) return { id: null, ...style };
  const key = `${style.name}:${data.length}:${data[data.length >> 1]}:${data[data.length - 1]}`;
  if (byKey.has(key)) return { id: byKey.get(key), ...style };
  const bytes = new Uint8Array(data); // copy: survives the pdf.js document being closed
  let kit = null;
  try { kit = fontkit.create(bytes); } catch { return { id: null, ...style }; }
  const id = `pf${++seq}`;
  const family = `pdffont_${seq}`;
  const face = new FontFace(family, bytes, { weight: style.bold ? '700' : '400', style: style.italic ? 'italic' : 'normal' });
  document.fonts.add(face);
  const ready = face.load().then(() => true, () => false);
  const entry = { id, family, bytes, name: style.name, bold: style.bold, italic: style.italic, kit, ready };
  registry.set(id, entry);
  byKey.set(key, id);
  if (!(await ready)) { registry.delete(id); byKey.delete(key); return { id: null, ...style }; }
  return { id, ...style };
}

/** True if the embedded font has a real glyph for every character of `text`. */
export function fontCovers(id, text) {
  const e = getPdfFont(id);
  if (!e?.kit) return false;
  for (const ch of text) {
    // Subset fonts often have no space glyph; spaces are laid out separately (see hasSpace).
    if (/\s/.test(ch)) continue;
    const cp = ch.codePointAt(0);
    try { if (!e.kit.hasGlyphForCodePoint(cp) || !e.kit.glyphForCodePoint(cp)?.id) return false; } catch { return false; }
  }
  return true;
}

/** Whether the embedded font can draw a space itself (else the browser/saver uses the fallback font's space). */
export function hasSpace(id) {
  const e = getPdfFont(id);
  try { return !!(e?.kit?.hasGlyphForCodePoint(32) && e.kit.glyphForCodePoint(32).id); } catch { return false; }
}

/** Whether a text annotation will be drawn with its original embedded font. */
export const usesPdfFont = (a) => !!a.pdfFont && !COMPLEX_RE.test(a.text || '') && fontCovers(a.pdfFont, a.text || '');

/** CSS font settings for a text annotation — identical in the editor, thumbnails and saved images. */
export function fontCss(a) {
  const std = FONTS[a.font] || FONTS.Helvetica;
  const weight = a.bold ? '700' : '400';
  const style = a.italic ? 'italic' : 'normal';
  if (usesPdfFont(a)) {
    const e = getPdfFont(a.pdfFont);
    return { family: `"${e.family}", ${std.css}`, weight, style };
  }
  // Joined scripts: try the original family by name (e.g. "NotoSansArabic-Regular" → "Noto Sans Arabic").
  if (COMPLEX_RE.test(a.text || '') && a.origName) {
    const fam = a.origName.replace(/^[A-Z]{6}\+/, '').replace(/[-,].*$/, '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/(MT|PS)$/, '').trim();
    if (fam) return { family: `"${fam}", "${fam.replace(/ /g, '')}", ${std.css}`, weight, style };
  }
  return { family: std.css, weight, style };
}

export const fontShorthand = (a, px) => { const c = fontCss(a); return `${c.style} ${c.weight} ${px}px ${c.family}`; };

/* ---------------- baseline measurement ---------------- */
const baseCache = new Map();
/** Distance from the top of a line box (line-height LINE_HEIGHT) to the baseline, per 1px of font size. */
export async function baselineFactor(a) {
  const font = fontShorthand(a, 100);
  if (baseCache.has(font)) return baseCache.get(font);
  try { await document.fonts.load(font, a.text || 'Hg'); } catch { /* use whatever is available */ }
  const box = document.createElement('div');
  Object.assign(box.style, { position: 'absolute', left: '-10000px', top: '0', visibility: 'hidden', whiteSpace: 'pre', font, lineHeight: String(LINE_HEIGHT) });
  const mark = document.createElement('span');
  Object.assign(mark.style, { display: 'inline-block', width: '0', height: '0', verticalAlign: 'baseline' });
  box.append(document.createTextNode('Hg'), mark);
  document.body.append(box);
  const v = mark.offsetTop / 100;
  box.remove();
  const res = v > 0.3 && v < 1.6 ? v : (FONTS[a.font] || FONTS.Helvetica).baseline;
  baseCache.set(font, res);
  return res;
}

/** Baseline factor if already measured (sync), else the standard approximation. */
export const baselineOf = (a) => a.baseline ?? (FONTS[a.font] || FONTS.Helvetica).baseline;

/* ---------------- alignment ---------------- */
/**
 * Left edge (display units) of a line `W` wide. Edited lines remember the original line's box
 * (`anchor`) and alignment, so longer/shorter text grows the way the original was laid out.
 */
export function alignX(a, W) {
  const an = a.anchor;
  if (!an) return a.rtl ? a.x + (a.w || 0) - W : a.x;
  if (a.align === 'right') return an.x + an.w - W;
  if (a.align === 'center') return an.x + (an.w - W) / 2;
  return an.x;
}

// Writes edited text with the page's *own* fonts (the exact glyphs the original line used),
// by reversing each font's ToUnicode map. Works for any font type the page uses — including
// Type3 fonts (glyphs stored as drawings, e.g. in browser-made PDFs) that can't be loaded
// as a normal font file. Characters the page fonts don't contain fall back to a matching
// standard font, inline.
import {
  PDFName, PDFArray, PDFDict, PDFRef, PDFHexString, PDFRawStream, decodePDFRawStream,
  pushGraphicsState, popGraphicsState, beginText, endText, setFontAndSize, showText,
  rotateAndSkewTextDegreesAndTranslate, setFillingRgbColor,
} from 'pdf-lib';
import { Encodings } from '@pdf-lib/standard-fonts';
import { fontMetrics } from './textRemoval.js';

const nm = (o) => (o instanceof PDFName ? o.decodeText?.() ?? o.asString().slice(1) : null);

function streamText(s) {
  if (!s) return '';
  try {
    const bytes = typeof s.getUnencodedContents === 'function' ? s.getUnencodedContents() : s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : null;
    if (!bytes) return '';
    let out = '';
    for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
    return out;
  } catch { return ''; }
}

/** UTF-16BE hex -> string (surrogate pairs combine naturally). */
const hexToStr = (hex) => {
  if (hex.length <= 2) return hex ? String.fromCharCode(parseInt(hex, 16)) : '';
  let s = '';
  for (let i = 0; i + 4 <= hex.length; i += 4) s += String.fromCharCode(parseInt(hex.substr(i, 4), 16));
  return s;
};

/** unicode string -> code, from a ToUnicode CMap. */
function parseToUnicode(text) {
  const map = new Map();
  const set = (u, code) => { if (u && !map.has(u)) map.set(u, code); };
  const blocks = text.split(/begin(bfchar|bfrange)/);
  for (let i = 1; i < blocks.length; i += 2) {
    const kind = blocks[i];
    const body = blocks[i + 1].split(/end(bfchar|bfrange)/)[0];
    if (kind === 'bfchar') {
      for (const m of body.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]*)>/g)) set(hexToStr(m[2]), parseInt(m[1], 16));
    } else {
      for (const m of body.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(<([0-9a-fA-F]*)>|\[([^\]]*)\])/g)) {
        const lo = parseInt(m[1], 16), hi = parseInt(m[2], 16);
        if (hi - lo > 0xffff) continue;
        if (m[4] != null) {
          const base = m[4];
          const start = parseInt(base.slice(-4) || base, 16);
          const prefix = base.length > 4 ? hexToStr(base.slice(0, -4)) : '';
          for (let c = lo; c <= hi; c++) set(prefix + String.fromCharCode(start + (c - lo)), c);
        } else {
          const items = [...m[5].matchAll(/<([0-9a-fA-F]*)>/g)].map((x) => x[1]);
          items.forEach((h, k) => set(hexToStr(h), lo + k));
        }
      }
    }
  }
  return map;
}

// Glyph name -> unicode for simple fonts without ToUnicode (WinAnsi names + uniXXXX).
let nameToUni = null;
function glyphUnicode(name) {
  if (!nameToUni) {
    nameToUni = new Map();
    for (const [u, [, n]] of Object.entries(Encodings.WinAnsi.unicodeMappings || {})) nameToUni.set(n, String.fromCodePoint(Number(u)));
  }
  if (nameToUni.has(name)) return nameToUni.get(name);
  const m = /^(?:uni|u)([0-9A-F]{4,6})$/i.exec(name || '');
  return m ? String.fromCodePoint(parseInt(m[1], 16)) : null;
}

/** An encoder for one page font: encode(char) -> code | null, width(code) in 1/1000 em. */
export function fontEncoder(fontDict) {
  if (!(fontDict instanceof PDFDict)) return null;
  const metrics = fontMetrics(fontDict);
  if (!metrics) return null;
  let map = new Map();
  const tu = fontDict.lookup(PDFName.of('ToUnicode'));
  if (tu) map = parseToUnicode(streamText(tu));
  if (!map.size && metrics.bpc === 1) {
    // Simple font without ToUnicode: base encoding + Differences.
    const enc = fontDict.lookup(PDFName.of('Encoding'));
    const base = nm(enc instanceof PDFDict ? enc.lookup(PDFName.of('BaseEncoding')) : enc);
    if (!base || base === 'WinAnsiEncoding' || base === 'StandardEncoding') {
      for (const [u, [code]] of Object.entries(Encodings.WinAnsi.unicodeMappings || {})) map.set(String.fromCodePoint(Number(u)), code);
    }
    const diffs = enc instanceof PDFDict ? enc.lookup(PDFName.of('Differences')) : null;
    if (diffs instanceof PDFArray) {
      let code = 0;
      for (let k = 0; k < diffs.size(); k++) {
        const o = diffs.lookup(k);
        if (typeof o?.asNumber === 'function') code = o.asNumber();
        else { const u = glyphUnicode(nm(o)); if (u) map.set(u, code); code++; }
      }
    }
  }
  if (!map.size) return null;
  return {
    bpc: metrics.bpc,
    encode: (ch) => {
      const c = map.get(ch);
      if (c == null) return null;
      const w = metrics.width(c);
      return w == null || (w === 0 && ch.trim()) ? null : c; // a zero-width glyph for a letter is a placeholder
    },
    width: (c) => metrics.width(c) ?? 0,
  };
}

/** Look up a page font by resource name: { ref, dict }. */
function pageFont(page, name) {
  const Font = page.node.normalizedEntries().Font;
  if (!Font) return null;
  const raw = Font.get(PDFName.of(name));
  const dict = Font.lookup(PDFName.of(name));
  if (!(dict instanceof PDFDict)) return null;
  return { ref: raw instanceof PDFRef ? raw : page.doc.context.register(dict), dict };
}

/** Prepare encoders for the fonts that drew the original line. */
export function pageFontSet(page, names) {
  const out = [];
  for (const name of names || []) {
    const f = pageFont(page, name);
    if (!f) continue;
    let enc = null;
    try { enc = fontEncoder(f.dict); } catch { enc = null; }
    if (enc) out.push({ ...f, enc });
  }
  return out;
}

/** True if every non-space character can be drawn with the page fonts. */
export const pageFontsCover = (set, text) => [...text].every((ch) => !ch.trim() || set.some((f) => f.enc.encode(ch) != null));

/**
 * Draw one line of text at (x, y) (PDF user space, baseline) with the page fonts,
 * falling back to `fallback` (an embedded pdf-lib font) per character.
 * `P(dx)` maps an advance along the line to PDF coordinates; `R` is the page rotation.
 */
function fontRuns(text, set, fallback) {
  // Split into runs that use the same font.
  const runs = [];
  for (const ch of text) {
    let pick = null;
    for (const f of set) { const c = f.enc.encode(ch); if (c != null) { pick = { f, c }; break; } }
    let key, code = null;
    if (pick) { key = pick.f; code = pick.c; } else {
      try { fallback.encodeText(ch); key = fallback; } catch { continue; } // not drawable at all: skip
    }
    const last = runs[runs.length - 1];
    if (last && last.key === key) { last.chars.push(ch); if (code != null) last.codes.push(code); } else runs.push({ key, chars: [ch], codes: code != null ? [code] : [] });
  }
  return runs;
}

const runWidth = (r, size, fallback) => (r.key === fallback
  ? fallback.widthOfTextAtSize(r.chars.join(''), size)
  : r.codes.reduce((t, c) => t + r.key.enc.width(c), 0) / 1000 * size);

/** Width (user-space units) the line will take when drawn by drawLineWithPageFonts. */
export function measureLineWithPageFonts({ text, size, set, fallback }) {
  return fontRuns(text, set, fallback).reduce((t, r) => t + runWidth(r, size, fallback), 0);
}

export function drawLineWithPageFonts(page, { text, size, rgb, R, P, set, fallback }) {
  const runs = fontRuns(text, set, fallback);
  const names = new Map();
  const ops = [pushGraphicsState(), setFillingRgbColor(...rgb), beginText()];
  let dx = 0;
  for (const r of runs) {
    let fname = names.get(r.key);
    if (!fname) {
      fname = r.key === fallback ? page.node.newFontDictionary(fallback.name, fallback.ref) : page.node.newFontDictionary('EdF', r.key.ref);
      names.set(r.key, fname);
    }
    const [x, y] = P(dx);
    ops.push(setFontAndSize(fname, size), rotateAndSkewTextDegreesAndTranslate(R, 0, 0, x, y));
    if (r.key === fallback) {
      const s = r.chars.join('');
      ops.push(showText(fallback.encodeText(s)));
    } else {
      const bpc = r.key.enc.bpc;
      const hex = r.codes.map((c) => c.toString(16).padStart(bpc * 2, '0')).join('');
      ops.push(showText(PDFHexString.of(hex)));
    }
    dx += runWidth(r, size, fallback);
  }
  ops.push(endText(), popGraphicsState());
  page.pushOperators(...ops);
  return dx;
}

// Removes the original text behind "edited text" annotations from a page's content stream.
//
// We parse the page content, track the text position of every text-showing operator
// (Tj, TJ, ', "), and delete the ones that start AND end inside an edit's rectangle.
// Each deleted operator is replaced by an equivalent cursor move ([-n] TJ) so text that
// follows on the same line doesn't shift. Anything we can't measure exactly (unknown
// font widths, Type3 fonts, text inside Form XObjects) is left alone — the visual cover
// still hides it, and the caller is told which edits were only covered.
import { PDFName, PDFArray, PDFDict, PDFNumber, PDFRawStream, decodePDFRawStream } from 'pdf-lib';
import { Font, Encodings } from '@pdf-lib/standard-fonts';

/* ---------------- matrices ---------------- */
export const I = [1, 0, 0, 1, 0, 0];
export const mul = (m, n) => [
  m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5],
];
export const apply = ([x, y], m) => [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];

/* ---------------- lexer / parser ---------------- */
const WS = new Set([0, 9, 10, 12, 13, 32]);
const DELIM = new Set([40, 41, 60, 62, 91, 93, 123, 125, 47, 37]);
const isRegular = (c) => !WS.has(c) && !DELIM.has(c);

export function parseOps(b) {
  const ops = [];
  const n = b.length;
  let i = 0;
  const skipWs = () => {
    while (i < n) {
      if (WS.has(b[i])) i++;
      else if (b[i] === 37) { while (i < n && b[i] !== 10 && b[i] !== 13) i++; } // % comment
      else break;
    }
  };
  const word = () => { const s = i; while (i < n && isRegular(b[i])) i++; return String.fromCharCode(...b.subarray(s, i)); };

  function value() {
    const c = b[i];
    if (c === 40) { // ( literal string )
      i++;
      const out = [];
      let depth = 1;
      while (i < n) {
        let ch = b[i++];
        if (ch === 92) { // backslash
          const e = b[i++];
          const map = { 110: 10, 114: 13, 116: 9, 98: 8, 102: 12, 40: 40, 41: 41, 92: 92 };
          if (e in map) out.push(map[e]);
          else if (e >= 48 && e <= 55) {
            let v = e - 48;
            for (let k = 0; k < 2 && b[i] >= 48 && b[i] <= 55; k++) v = v * 8 + (b[i++] - 48);
            out.push(v & 255);
          } else if (e === 13) { if (b[i] === 10) i++; } else if (e !== 10) out.push(e);
          continue;
        }
        if (ch === 40) depth++;
        else if (ch === 41 && --depth === 0) break;
        out.push(ch);
      }
      return { str: Uint8Array.from(out) };
    }
    if (c === 60 && b[i + 1] === 60) { // << dict >> (skipped, kept verbatim)
      i += 2;
      let depth = 1;
      while (i < n && depth) {
        skipWs();
        if (b[i] === 60 && b[i + 1] === 60) { depth++; i += 2; } else if (b[i] === 62 && b[i + 1] === 62) { depth--; i += 2; } else if (b[i] === 40 || b[i] === 91 || b[i] === 60) value(); else i++;
      }
      return { dict: true };
    }
    if (c === 60) { // <hex>
      i++;
      let hex = '';
      while (i < n && b[i] !== 62) { if (!WS.has(b[i])) hex += String.fromCharCode(b[i]); i++; }
      i++;
      if (hex.length % 2) hex += '0';
      const out = new Uint8Array(hex.length / 2);
      for (let k = 0; k < out.length; k++) out[k] = parseInt(hex.substr(k * 2, 2), 16);
      return { str: out };
    }
    if (c === 91) { // [ array ]
      i++;
      const arr = [];
      for (;;) { skipWs(); if (i >= n || b[i] === 93) { i++; break; } arr.push(value()); }
      return { arr };
    }
    if (c === 47) { i++; return { name: word() }; }
    if (c === 123 || c === 125 || c === 41 || c === 62 || c === 93) { i++; return { junk: true }; }
    const w = word();
    if (!w) { i++; return { junk: true }; }
    const num = Number(w);
    return Number.isFinite(num) && /^[+-]?(\d+\.?\d*|\.\d+)$/.test(w) ? { num } : { kw: w };
  }

  let operands = [];
  let opStart = -1;
  while (i < n) {
    skipWs();
    if (i >= n) break;
    const start = i;
    const v = value();
    if (v.kw && !['true', 'false', 'null'].includes(v.kw)) {
      if (v.kw === 'BI') {
        // Inline image: skip key/value pairs, then binary data up to "EI".
        for (;;) { skipWs(); if (i >= n) break; const s2 = i; const t = value(); if (t.kw === 'ID') { i = s2 + 2; break; } }
        i++; // single whitespace after ID
        while (i < n && !(WS.has(b[i - 1]) && b[i] === 69 && b[i + 1] === 73 && (i + 2 >= n || WS.has(b[i + 2]) || DELIM.has(b[i + 2])))) i++;
        i = Math.min(n, i + 2);
      }
      ops.push({ op: v.kw, operands, start: opStart >= 0 ? opStart : start, end: i });
      operands = [];
      opStart = -1;
    } else {
      if (opStart < 0) opStart = start;
      operands.push(v);
    }
  }
  return ops;
}

/* ---------------- fonts ---------------- */
const STD_ALIASES = {
  Arial: 'Helvetica', 'Arial,Bold': 'Helvetica-Bold', 'Arial-BoldMT': 'Helvetica-Bold', ArialMT: 'Helvetica', 'Arial-ItalicMT': 'Helvetica-Oblique', 'Arial-BoldItalicMT': 'Helvetica-BoldOblique',
  TimesNewRoman: 'Times-Roman', TimesNewRomanPSMT: 'Times-Roman', 'TimesNewRoman,Bold': 'Times-Bold', 'TimesNewRomanPS-BoldMT': 'Times-Bold',
  CourierNew: 'Courier', CourierNewPSMT: 'Courier', 'CourierNew,Bold': 'Courier-Bold',
};
const STD = new Set(['Courier', 'Courier-Bold', 'Courier-Oblique', 'Courier-BoldOblique', 'Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Helvetica-BoldOblique', 'Times-Roman', 'Times-Bold', 'Times-Italic', 'Times-BoldItalic', 'Symbol', 'ZapfDingbats']);

const codeToName = new Map();
function encodingNames(enc) {
  if (!codeToName.has(enc)) {
    const m = new Map();
    for (const [, [code, name]] of Object.entries(Encodings[enc].unicodeMappings || {})) if (!m.has(code)) m.set(code, name);
    codeToName.set(enc, m);
  }
  return codeToName.get(enc);
}

const nm = (o) => (o instanceof PDFName ? o.decodeText?.() ?? o.asString().slice(1) : null);
const num = (o) => (o instanceof PDFNumber ? o.asNumber() : null);

/** Returns { bpc, width(code) -> 1/1000 em | null } or null when the font can't be measured. */
export function fontMetrics(fontDict) {
  if (!(fontDict instanceof PDFDict)) return null;
  const subtype = nm(fontDict.lookup(PDFName.of('Subtype')));
  if (subtype === 'Type3') {
    // Type3 (glyphs drawn as shapes, common in browser-made PDFs): widths are in glyph space,
    // scaled by FontMatrix; convert them to the usual thousandths of an em.
    const fm = fontDict.lookup(PDFName.of('FontMatrix'));
    const first = num(fontDict.lookup(PDFName.of('FirstChar')));
    const Widths = fontDict.lookup(PDFName.of('Widths'));
    if (!(fm instanceof PDFArray) || !(Widths instanceof PDFArray) || first == null) return null;
    const [a, b] = [num(fm.lookup(0)), num(fm.lookup(1))];
    if (!a || Math.abs(b || 0) > 1e-9) return null; // rotated/skewed glyph space: don't guess
    const arr = Widths.asArray().map((_, k) => (num(Widths.lookup(k)) ?? 0) * a * 1000);
    return { bpc: 1, width: (c) => (c >= first && c < first + arr.length ? arr[c - first] : 0) };
  }
  if (subtype === 'Type0') {
    if (nm(fontDict.lookup(PDFName.of('Encoding'))) !== 'Identity-H') return null;
    const desc = fontDict.lookupMaybe(PDFName.of('DescendantFonts'), PDFArray)?.lookupMaybe(0, PDFDict);
    if (!desc) return null;
    const dw = num(desc.lookup(PDFName.of('DW'))) ?? 1000;
    const widths = new Map();
    const W = desc.lookup(PDFName.of('W'));
    if (W instanceof PDFArray) {
      for (let k = 0; k < W.size();) {
        const first = num(W.lookup(k));
        const next = W.lookup(k + 1);
        if (next instanceof PDFArray) {
          for (let j = 0; j < next.size(); j++) widths.set(first + j, num(next.lookup(j)) ?? dw);
          k += 2;
        } else {
          const last = num(next), w = num(W.lookup(k + 2));
          for (let c = first; c <= last; c++) widths.set(c, w);
          k += 3;
        }
      }
    }
    return { bpc: 2, width: (c) => widths.get(c) ?? dw };
  }
  // Simple fonts (Type1, TrueType, MMType1)
  const first = num(fontDict.lookup(PDFName.of('FirstChar')));
  const Widths = fontDict.lookup(PDFName.of('Widths'));
  const missing = num(fontDict.lookupMaybe(PDFName.of('FontDescriptor'), PDFDict)?.lookup(PDFName.of('MissingWidth'))) ?? 0;
  if (Widths instanceof PDFArray && first != null) {
    const arr = Widths.asArray().map((_, k) => num(Widths.lookup(k)) ?? missing);
    return { bpc: 1, width: (c) => (c >= first && c < first + arr.length ? arr[c - first] : missing) };
  }
  // Standard 14 fonts may omit /Widths: use the built-in AFM metrics.
  let base = (nm(fontDict.lookup(PDFName.of('BaseFont'))) || '').replace(/^[A-Z]{6}\+/, '');
  base = STD_ALIASES[base] || base;
  if (!STD.has(base)) return null;
  const font = Font.load(base);
  const encName = base === 'Symbol' ? 'Symbol' : base === 'ZapfDingbats' ? 'ZapfDingbats' : 'WinAnsi';
  const names = new Map(encodingNames(encName));
  const enc = fontDict.lookup(PDFName.of('Encoding'));
  const diffs = enc instanceof PDFDict ? enc.lookup(PDFName.of('Differences')) : null;
  if (diffs instanceof PDFArray) {
    let code = 0;
    for (let k = 0; k < diffs.size(); k++) {
      const o = diffs.lookup(k);
      if (o instanceof PDFNumber) code = o.asNumber(); else names.set(code++, nm(o));
    }
  }
  return { bpc: 1, width: (c) => { const g = names.get(c); const w = g ? font.getWidthOfGlyph(g) : undefined; return w == null ? null : w; } };
}

/* ---------------- content stream I/O ---------------- */
export function readContents(page) {
  const ctx = page.doc.context;
  const c = page.node.Contents();
  const streams = c instanceof PDFArray ? c.asArray().map((r) => ctx.lookup(r)) : [c];
  const parts = [];
  for (const s of streams) {
    if (!s) continue;
    if (typeof s.getUnencodedContents === 'function') parts.push(s.getUnencodedContents());
    else if (s instanceof PDFRawStream) parts.push(decodePDFRawStream(s).decode());
    else return null;
  }
  const total = parts.reduce((t, p) => t + p.length + 1, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; out[o++] = 10; }
  return out;
}

export function writeContents(page, bytes) {
  const ctx = page.doc.context;
  // Wrap in q…Q so a transform the original leaves active (e.g. a flipped "1 0 0 -1 0 H cm"
  // from browser-made PDFs) can't leak into the text we draw afterwards.
  const wrapped = new Uint8Array(bytes.length + 4);
  wrapped.set([0x71, 0x0a], 0); // "q\n"
  wrapped.set(bytes, 2);
  wrapped.set([0x0a, 0x51], bytes.length + 2); // "\nQ"
  const ref = ctx.register(ctx.flateStream(wrapped));
  page.node.set(PDFName.of('Contents'), ctx.obj([ref]));
  // Every rewrite adds one group in front, which renumbers the groups after it (see scanText's block).
  page.qWraps = (page.qWraps || 0) + 1;
  // pdf-lib caches the stream it draws into; make it create a fresh one after ours.
  page.contentStream = undefined;
  page.contentStreamRef = undefined;
}


/**
 * Walk every text-showing operator of a page, tracking the full graphics/text state.
 * `onShow(op, info)` gets: origin/end (user space, baseline), tx (advance in text space),
 * size (effective), fontName, glyphs, measurable, fill, Tfs, Th.
 */
export function scanText(page, bytes, onShow) {
  const ops = parseOps(bytes);
  const fontsDict = page.node.normalizedEntries().Font;
  const fontCache = new Map();
  const getFont = (name) => {
    if (!fontCache.has(name)) {
      let m = null;
      try { m = fontMetrics(fontsDict?.lookup(PDFName.of(name))); } catch { m = null; }
      fontCache.set(name, m);
    }
    return fontCache.get(name);
  };
  let ctm = I.slice();
  let ts = { Tc: 0, Tw: 0, Th: 1, TL: 0, Tfs: 0, rise: 0, font: null, fontName: null, mode: 0 };
  let fill = [0, 0, 0];
  const stack = [];
  let Tm = I.slice(), Tlm = I.slice();
  let reliable = true;
  let positioned = true; // a positioning operator came since the last show
  let lastShow = null;
  // Each q…Q group gets an id. Browser-made PDFs draw every box (a table cell, a paragraph) in its
  // own group, so text in different groups belongs to different cells.
  let block = 0, blockSeq = 0;
  const nums = (op) => op.operands.map((o) => o.num);
  const td = (tx, ty) => { Tlm = mul([1, 0, 0, 1, tx, ty], Tlm); Tm = Tlm.slice(); reliable = true; positioned = true; };

  function show(op, items) {
    const f = ts.font;
    let tx = 0, known = !!f, glyphs = 0;
    const parts = []; // per glyph: { bytes, tx0, adv } (adv null when unknown); numbers kept as { num }
    for (const it of items) {
      if (it.num != null) { tx -= (it.num / 1000) * ts.Tfs * ts.Th; parts.push({ num: it.num }); continue; }
      if (!it.str) continue;
      const s = it.str;
      const bpc = f?.bpc || 1;
      for (let k = 0; k + bpc - 1 < s.length; k += bpc) {
        const code = bpc === 2 ? (s[k] << 8) | s[k + 1] : s[k];
        glyphs++;
        const w = f ? f.width(code) : null;
        if (w == null) { known = false; parts.push({ bytes: s.subarray(k, k + bpc), tx0: tx, adv: null }); continue; }
        const adv = ((w / 1000) * ts.Tfs + ts.Tc + (bpc === 1 && code === 32 ? ts.Tw : 0)) * ts.Th;
        parts.push({ bytes: s.subarray(k, k + bpc), tx0: tx, adv });
        tx += adv;
      }
    }
    const trm = mul(Tm, ctm);
    if (glyphs) {
      onShow(op, {
        origin: apply([0, ts.rise], trm), end: apply([tx, ts.rise], trm), tx, glyphs,
        size: ts.Tfs * Math.hypot(trm[2], trm[3]), upright: Math.abs(trm[1]) < 1e-6 * Math.abs(trm[0]) + 1e-9 && trm[0] > 0,
        fontName: ts.fontName, measurable: reliable && known, fill: fill.slice(), Tfs: ts.Tfs, Th: ts.Th,
        hscale: Math.hypot(trm[0], trm[1]), prev: positioned ? null : lastShow, block,
        trm, rise: ts.rise, parts, mode: ts.mode,
      });
    }
    positioned = false;
    lastShow = op;
    Tm = mul([1, 0, 0, 1, tx, 0], Tm);
    if (!known) reliable = false;
  }

  for (const op of ops) {
    const a = nums(op);
    switch (op.op) {
      case 'q': stack.push({ ctm: ctm.slice(), ts: { ...ts }, fill: fill.slice(), block }); block = ++blockSeq; break;
      case 'Q': { const s = stack.pop(); if (s) { ctm = s.ctm; ts = s.ts; fill = s.fill; block = s.block; } break; }
      case 'rg': if (a.length === 3) fill = a.slice(); break;
      case 'g': if (a.length === 1) fill = [a[0], a[0], a[0]]; break;
      case 'k': if (a.length === 4) fill = [0, 1, 2].map((j) => (1 - a[j]) * (1 - a[3])); break;
      case 'sc': case 'scn': {
        const v = a.filter((x) => x != null);
        if (v.length === 3) fill = v; else if (v.length === 1) fill = [v[0], v[0], v[0]]; else if (v.length === 4) fill = [0, 1, 2].map((j) => (1 - v[j]) * (1 - v[3]));
        break;
      }
      case 'cm': if (a.length === 6 && a.every((v) => v != null)) ctm = mul(a, ctm); break;
      case 'BT': Tm = I.slice(); Tlm = I.slice(); reliable = true; positioned = true; break;
      case 'Tf': ts.fontName = op.operands[0]?.name || null; ts.font = getFont(ts.fontName); ts.Tfs = a[1] ?? 0; break;
      case 'Tc': ts.Tc = a[0] ?? 0; break;
      case 'Tw': ts.Tw = a[0] ?? 0; break;
      case 'Tz': ts.Th = (a[0] ?? 100) / 100; break;
      case 'TL': ts.TL = a[0] ?? 0; break;
      case 'Ts': ts.rise = a[0] ?? 0; break;
      case 'Tr': ts.mode = a[0] ?? 0; break;
      case 'Td': td(a[0] ?? 0, a[1] ?? 0); break;
      case 'TD': ts.TL = -(a[1] ?? 0); td(a[0] ?? 0, a[1] ?? 0); break;
      case 'Tm': if (a.length === 6) { Tlm = a.slice(); Tm = a.slice(); reliable = true; positioned = true; } break;
      case 'T*': td(0, -ts.TL); break;
      case 'Tj': show(op, [op.operands[0] || {}]); break;
      case 'TJ': show(op, op.operands[0]?.arr || []); break;
      case "'": td(0, -ts.TL); show(op, [op.operands[0] || {}]); break;
      case '"': ts.Tw = a[0] ?? 0; ts.Tc = a[1] ?? 0; td(0, -ts.TL); show(op, [op.operands[2] || {}]); break;
      default: break;
    }
  }
}

/** Splice replacements [{ op, text, before? }] into the content bytes and write them back. */
export function splice(page, bytes, edits) {
  if (!edits.length) return;
  edits.sort((x, y) => x.op.start - y.op.start);
  const enc = new TextEncoder();
  const chunks = [];
  let pos = 0;
  for (const e of edits) {
    if (e.before) { chunks.push(bytes.subarray(pos, e.op.start), enc.encode(e.text)); pos = e.op.start; continue; }
    chunks.push(bytes.subarray(pos, e.op.start), enc.encode(e.text));
    pos = e.op.end;
  }
  chunks.push(bytes.subarray(pos));
  const out = new Uint8Array(chunks.reduce((t, c) => t + c.length, 0));
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  writeContents(page, out);
}

/**
 * Remove text-showing operators that lie on an edit's line inside any of `rects`
 * (PDF user-space {x, y, width, height}). An operator belongs to a rect when its baseline is
 * inside the rect and at least half of its run overlaps it horizontally. Returns one result per rect:
 *   status: 'removed'  – original text found and deleted
 *           'partial'  – some deleted, some couldn't be measured safely (still covered)
 *           'covered'  – nothing could be deleted safely (covered only)
 *   fonts:  font resource names that drew the deleted text, most-used first
 *   size, color [r,g,b], x, y (origin of the first glyph), xEnd (end of the last glyph)
 */
export function removeTextInRects(page, rects) {
  const status = rects.map(() => ({ removed: 0, kept: 0, fonts: new Map(), size: 0, color: null, x: Infinity, y: 0, xEnd: -Infinity, block: null }));
  const result = () => status.map((s) => ({
    status: s.removed && !s.kept ? 'removed' : s.removed ? 'partial' : 'covered',
    fonts: [...s.fonts.entries()].sort((p, q) => q[1] - p[1]).map(([n]) => n),
    size: s.size, color: s.color, x: Number.isFinite(s.x) ? s.x : null, y: s.y, xEnd: Number.isFinite(s.xEnd) ? s.xEnd : null,
    block: s.block == null ? null : { id: s.block, wraps: wraps0 },
  }));
  const wraps0 = page.qWraps || 0;
  let bytes;
  try { bytes = readContents(page); } catch { bytes = null; }
  if (!bytes) return result();
  const removals = [];
  const shows = [];
  scanText(page, bytes, (op, t) => {
    shows.push({ op, t, x1: Math.min(t.origin[0], t.end[0]), x2: Math.max(t.origin[0], t.end[0]) });
  });
  const inkDist = (p, q) => (p && q ? Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]) + Math.abs(p[2] - q[2]) : 0);
  rects.forEach((r, ri) => {
    const onLine = (t) => { const tol = Math.max(1, t.size * 0.25); return t.origin[1] >= r.y - tol && t.origin[1] <= r.y + r.height + tol; };
    const line = shows.filter((s) => onLine(s.t));
    // Pieces mostly inside the edit's box…
    const mine = new Set(line.filter(({ t, x1, x2 }) => {
      const tol = Math.max(1, t.size * 0.25);
      const len = x2 - x1;
      const ov = Math.min(x2, r.x + r.width) - Math.max(x1, r.x);
      return len < 0.5 ? x1 >= r.x - tol && x1 <= r.x + r.width + tol : ov >= len * 0.5;
    }));
    // …plus glyphs that touch them on the same baseline in the same colour. The box comes from the
    // viewer's text layer, which under-measures letters it can't decode (common in Arabic), so the
    // last glyphs of a word can stick out of it; a real gap (next word in another colour, next table
    // column) stops this.
    const fontsIn = new Set([...mine].map((m) => m.t.fontName));
    for (let grew = true; grew && mine.size;) {
      grew = false;
      for (const c of line) {
        if (mine.has(c)) continue;
        const gap = Math.max(0.4, c.t.size * 0.12); // touching glyphs, not the next word
        const touches = [...mine].some((m) => Math.abs(m.t.origin[1] - c.t.origin[1]) < Math.max(0.5, m.t.size * 0.15) &&
          c.x1 <= m.x2 + gap && c.x2 >= m.x1 - gap && inkDist(m.t.fill, c.t.fill) < 0.15 && fontsIn.has(c.t.fontName) && Math.abs(m.t.size - c.t.size) < m.t.size * 0.2);
        if (touches) { mine.add(c); grew = true; }
      }
    }
    const st = status[ri];
    for (const { op, t, x1, x2 } of mine) {
      if (!t.measurable) { st.kept++; continue; }
      st.removed++;
      if (t.fontName) st.fonts.set(t.fontName, (st.fonts.get(t.fontName) || 0) + t.glyphs);
      if (x1 < st.x) { st.x = x1; st.y = t.origin[1]; st.size = t.size; st.color = t.fill; st.block = t.block; }
      st.xEnd = Math.max(st.xEnd, x2);
      if (!removals.some((x) => x.op === op)) removals.push({ op, tx: t.tx, Tfs: t.Tfs, Th: t.Th });
    }
  });
  splice(page, bytes, removals.map((r) => {
    // Replace the deleted text with an equivalent cursor move so following text on the line stays put.
    const k = r.Tfs * r.Th;
    const adv = k ? ` [${(-(r.tx * 1000) / k).toFixed(3)}] TJ ` : ' ';
    let text = adv;
    if (r.op.op === "'") text = ` T*${adv}`;
    if (r.op.op === '"') { const [aw, ac] = r.op.operands; text = ` ${aw?.num ?? 0} Tw ${ac?.num ?? 0} Tc T*${adv}`; }
    return { op: r.op, text };
  }));
  return result();
}

/**
 * Push the rest of a line to the right by `delta` (user-space units): text on the same baseline
 * that starts at/after `x` and is in the same cell — the same q…Q group (`block`) when the PDF
 * groups its boxes that way, and never across a column-sized gap.
 * Returns { moved, nextX }: how many runs moved, and where the first text that stays put starts.
 */
export function shiftTextAfter(page, { x, y, size, delta, maxGap, block = null, stopX = null }) {
  let bytes;
  try { bytes = readContents(page); } catch { return { moved: 0, nextX: null }; }
  if (!bytes) return { moved: 0, nextX: null };
  const runs = [];
  let blocks = new Set();
  scanText(page, bytes, (op, t) => {
    if (!t.upright || Math.abs(t.origin[1] - y) > Math.max(0.8, size * 0.3)) return;
    blocks.add(t.block);
    if (t.origin[0] < x - Math.max(0.5, size * 0.1)) return;
    runs.push({ op, x1: t.origin[0], x2: t.end[0], Tfs: t.Tfs, Th: t.Th, prev: t.prev, hscale: t.hscale, block: t.block });
  });
  runs.sort((a, b) => a.x1 - b.x1);
  // Only cells matter when the line is spread over several groups (a PDF that draws everything in
  // one group says nothing about cells).
  const want = block ? block.id + ((page.qWraps || 0) - block.wraps) : null;
  const byBlock = want != null && blocks.size > 1;
  const chain = [];
  let prevEnd = x;
  for (const r of runs) {
    if (byBlock && r.block !== want) break; // the next table cell / column
    if (stopX != null && r.x1 >= stopX - 0.5) break; // the next edit's text: it is moved as a whole
    if (r.x1 - prevEnd > (maxGap ?? size * 1.2)) break; // a column-sized gap
    chain.push(r);
    prevEnd = Math.max(prevEnd, r.x2);
  }
  const nextX = runs.length > chain.length ? runs[chain.length].x1 : null;
  if (!(delta > 0.05)) return { moved: 0, nextX };
  // Insert a cursor move before each moved run that was positioned on its own; runs that simply
  // continue after a moved run inherit the move already.
  const moved = new Set(chain.map((r) => r.op));
  const edits = [];
  for (const r of chain) {
    const k = r.Tfs * r.Th * r.hscale;
    if (!k) continue;
    if (r.prev && moved.has(r.prev)) continue; // continues right after a moved run: already moved
    edits.push({ op: r.op, before: true, text: ` [${(-(delta * 1000) / k).toFixed(3)}] TJ ` });
  }
  splice(page, bytes, edits);
  return { moved: chain.length, nextX };
}

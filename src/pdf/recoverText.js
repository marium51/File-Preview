// Recover the letters of fonts that don't say which character each glyph is.
//
// Some PDFs (e.g. Safari / macOS "Save as PDF", then edited elsewhere) embed font subsets whose
// ToUnicode map is empty and whose font file has no cmap: every character is only "glyph #29".
// No reader can then extract, search, copy or edit the text. Nothing in the file says what the
// letters are, so they are recognised from their shapes: each page is rendered and read by the
// bundled OCR engine (in this tab), every glyph's position is matched to the character read there,
// and the votes over all occurrences of a glyph decide its letter. A proper ToUnicode map is then
// written for each such font, so the rest of the app (text layer, editing, search) works as usual.
import { PDFDict, PDFArray, PDFName, PDFRawStream, PDFStream, decodePDFRawStream } from 'pdf-lib';
import { readContents, scanText, apply } from './textRemoval.js';

const N = (s) => PDFName.of(s);

const streamBytes = (s) => {
  if (s instanceof PDFRawStream) return decodePDFRawStream(s).decode();
  if (s instanceof PDFStream && typeof s.getUnencodedContents === 'function') return s.getUnencodedContents();
  return null;
};
const latin1 = (b) => { let s = ''; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192)); return s; };

/** Table directory of a TrueType font file. */
function ttTables(b) {
  if (!b || b.length < 12) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const n = dv.getUint16(4);
  const t = {};
  for (let i = 0; i < n && 12 + i * 16 + 16 <= b.length; i++) {
    const o = 12 + i * 16;
    t[String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3])] = { off: dv.getUint32(o + 8), len: dv.getUint32(o + 12) };
  }
  return { dv, t };
}

/** Glyph ids that have no outline (spaces). */
function emptyGlyphs(b) {
  const tt = ttTables(b);
  const out = new Set();
  if (!tt?.t.loca || !tt.t.head || !tt.t.maxp) return out;
  const { dv, t } = tt;
  const long = dv.getInt16(t.head.off + 50) === 1;
  const n = dv.getUint16(t.maxp.off + 4);
  const at = (g) => (long ? dv.getUint32(t.loca.off + g * 4) : dv.getUint16(t.loca.off + g * 2) * 2);
  for (let g = 0; g < n; g++) if (at(g + 1) === at(g)) out.add(g);
  return out;
}

const hasMappings = (cmapText) => /begin(bfchar|bfrange)\s*[\s\S]*?<[0-9A-Fa-f]+>/.test(cmapText);

/**
 * Fonts on these pages whose glyphs can't be turned into text: composite TrueType fonts (Identity
 * encoding) with an empty or missing ToUnicode map and no cmap in the embedded font.
 * Returns Map(fontDict → { name, cidToGid(cid), empty: Set(gid) }).
 */
export function findUnmappedFonts(doc, maxPages = 30) {
  const found = new Map();
  const seen = new Set();
  const pages = doc.getPages().slice(0, maxPages);
  for (const page of pages) {
    const fonts = page.node.Resources()?.lookupMaybe(N('Font'), PDFDict);
    if (!fonts) continue;
    for (const [, ref] of fonts.asMap()) {
      const f = doc.context.lookup(ref);
      if (!(f instanceof PDFDict) || seen.has(f)) continue;
      seen.add(f);
      if (f.get(N('Subtype')) !== N('Type0')) continue;
      const enc = f.get(N('Encoding'));
      if (enc !== N('Identity-H') && enc !== N('Identity-V')) continue;
      const tu = f.lookup(N('ToUnicode'));
      if (tu instanceof PDFStream) {
        let text = '';
        try { text = latin1(streamBytes(tu) || new Uint8Array(0)); } catch { text = ''; }
        if (hasMappings(text)) continue;
      }
      const cid = f.lookupMaybe(N('DescendantFonts'), PDFArray)?.lookup(0);
      if (!(cid instanceof PDFDict) || cid.get(N('Subtype')) !== N('CIDFontType2')) continue;
      const ff = cid.lookupMaybe(N('FontDescriptor'), PDFDict)?.lookup(N('FontFile2'));
      let file = null;
      try { file = ff ? streamBytes(ff) : null; } catch { file = null; }
      const tt = ttTables(file);
      if (!tt || tt.t.cmap) continue; // a font with its own cmap can be read without help
      let cidToGid = (c) => c;
      const map = cid.lookup(N('CIDToGIDMap'));
      if (map instanceof PDFStream) {
        try {
          const m = streamBytes(map);
          cidToGid = (c) => (c * 2 + 1 < m.length ? (m[c * 2] << 8) | m[c * 2 + 1] : c);
        } catch { /* keep identity */ }
      }
      const base = f.lookup(N('BaseFont'));
      found.set(f, { name: base?.decodeText?.() ?? String(base ?? 'font').replace(/^\//, ''), cidToGid, empty: emptyGlyphs(file) });
    }
  }
  return found;
}

/** OCR symbols of a recognised page, in canvas pixels. */
function symbolsOf(data) {
  const out = [];
  out.words = [];
  for (const b of data.blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) for (const w of l.words || []) {
    const word = { ...w.bbox, syms: [] };
    for (const s of w.symbols || []) {
      const t = (s.text || '').trim();
      if (!t) continue;
      const sym = { t, x0: s.bbox.x0, y0: s.bbox.y0, x1: s.bbox.x1, y1: s.bbox.y1, conf: Math.max(1, s.confidence || 0) };
      out.push(sym);
      word.syms.push(sym);
    }
    if (word.syms.length) out.words.push(word);
  }
  return out;
}

/** Render a page (or one area of it, in viewport pixels) and read it; symbols in that canvas's pixels. */
async function ocrArea(worker, pg, vp, area) {
  const canvas = document.createElement('canvas');
  canvas.width = area ? area.w : Math.ceil(vp.width);
  canvas.height = area ? area.h : Math.ceil(vp.height);
  const c2d = canvas.getContext('2d');
  c2d.fillStyle = '#fff';
  c2d.fillRect(0, 0, canvas.width, canvas.height);
  await pg.render({ canvasContext: c2d, canvas, viewport: vp, intent: 'print', transform: area ? [1, 0, 0, 1, -area.x, -area.y] : undefined }).promise;
  const { data } = await worker.recognize(canvas, {}, { blocks: true, text: false });
  canvas.width = canvas.height = 0;
  return symbolsOf(data);
}

/**
 * Recognise the letters of `fonts` (from findUnmappedFonts) and write ToUnicode maps for them.
 * doc: the pdf-lib document; view: a pdf.js document of the same file.
 * Returns { fonts, glyphs, mapped } (glyph counts over all fixed fonts).
 */
export async function recogniseFontLetters(doc, view, fonts, { lang = 'eng', progress } = {}) {
  const { getWorker } = await import('../tools/ocrPdf.js');
  const votes = new Map([...fonts.keys()].map((f) => [f, new Map()])); // font → code → Map(char → weight)
  const used = new Map([...fonts.keys()].map((f) => [f, new Set()]));
  const pages = doc.getPages().slice(0, 30);
  progress?.('Loading the OCR engine…', 0.02);
  const worker = await getWorker(lang);

  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    const fontsDict = page.node.Resources()?.lookupMaybe(N('Font'), PDFDict);
    let bytes = null;
    try { bytes = readContents(page); } catch { bytes = null; }
    if (!bytes || !fontsDict) continue;
    // Every glyph of an unmapped font: its code and its box on the page.
    const occ = [];
    scanText(page, bytes, (op, info) => {
      const f = info.fontName ? doc.context.lookup(fontsDict.get(N(info.fontName))) : null;
      if (!fonts.has(f) || !info.upright) return;
      for (const p of info.parts) {
        if (!p.bytes || p.bytes.length < 2 || p.adv == null) continue;
        const code = (p.bytes[0] << 8) | p.bytes[1];
        used.get(f).add(code);
        if (fonts.get(f).empty.has(fonts.get(f).cidToGid(code))) continue; // a space
        const a = apply([p.tx0, info.rise], info.trm), b = apply([p.tx0 + p.adv, info.rise], info.trm);
        occ.push({ f, code, x0: a[0], x1: b[0], y: a[1], size: info.size });
      }
    });
    if (!occ.length) continue;

    progress?.(`Reading page ${i + 1} of ${pages.length}…`, 0.05 + (0.85 * i) / pages.length);
    const pg = await view.getPage(i + 1);
    const add = (o, t, w) => {
      const m = votes.get(o.f);
      if (!m.has(o.code)) m.set(o.code, new Map());
      const v = m.get(o.code);
      v.set(t, (v.get(t) || 0) + w);
    };
    const vote = (list, syms, vp, ox, oy, boost) => {
      // Each glyph's box in canvas pixels (from just below the baseline to cap height).
      const boxes = list.map((o) => {
        const p0 = vp.convertToViewportPoint(o.x0, o.y - o.size * 0.22), p1 = vp.convertToViewportPoint(o.x1, o.y + o.size * 0.78);
        return { o, x0: Math.min(p0[0], p1[0]) - ox, x1: Math.max(p0[0], p1[0]) - ox, y0: Math.min(p0[1], p1[1]) - oy, y1: Math.max(p0[1], p1[1]) - oy };
      });
      // The engine's letter boxes can drift by a letter, but the letters of a word are in order: when a
      // word covers exactly as many glyphs as it has letters, pair them up one by one.
      const paired = new Set();
      for (const w of syms.words || []) {
        const inside = boxes.filter((r) => {
          const cx = (r.x0 + r.x1) / 2, cy = (r.y0 + r.y1) / 2;
          return !paired.has(r) && cx > w.x0 && cx < w.x1 && cy > w.y0 && cy < w.y1;
        }).sort((p, q) => p.x0 - q.x0);
        if (inside.length !== w.syms.length) continue;
        const ss = [...w.syms].sort((p, q) => p.x0 - q.x0);
        inside.forEach((r, k) => { paired.add(r); add(r.o, ss[k].t, ss[k].conf * boost * 1.5); });
      }
      for (const r of boxes) {
        if (paired.has(r)) continue;
        const o = r.o;
        // The symbol that sits inside this glyph's box, closest to its middle (a narrow neighbour
        // like ":" can also fit inside a glyph's advance, but not at its centre).
        const mid = (r.x0 + r.x1) / 2, gw = Math.max(1, r.x1 - r.x0);
        let best = null, bestDist = Infinity;
        for (const s of syms) {
          const cy = (s.y0 + s.y1) / 2;
          if (cy < r.y0 || cy > r.y1) continue;
          const ov = Math.min(r.x1, s.x1) - Math.max(r.x0, s.x0);
          if (ov <= 0 || ov / Math.max(1, Math.min(s.x1 - s.x0, gw)) < 0.5) continue;
          const d = Math.abs((s.x0 + s.x1) / 2 - mid) / gw;
          if (d < bestDist) { bestDist = d; best = s; }
        }
        if (!best || bestDist > 0.75) continue;
        add(o, best.t, best.conf * (1 - bestDist / 1.5) * boost);
      }
    };
    // The whole page at 300 dpi…
    const vp1 = pg.getViewport({ scale: 1 });
    let scale = 300 / 72;
    const maxPx = 4500 * 4500;
    if (vp1.width * vp1.height * scale * scale > maxPx) scale = Math.sqrt(maxPx / (vp1.width * vp1.height));
    const vp = pg.getViewport({ scale });
    vote(occ, await ocrArea(worker, pg, vp, null), vp, 0, 0, 1);
    // …and small print again, zoomed in, a line at a time (the engine misreads letters under ~30 px).
    const small = occ.filter((o) => o.size * scale < 34);
    const lines = [];
    for (const o of small.sort((a, b) => b.y - a.y || a.x0 - b.x0)) {
      const l = lines.find((q) => Math.abs(q.y - o.y) < o.size * 0.4 && o.x0 < q.x1 + o.size * 4 && o.x1 > q.x0 - o.size * 4);
      if (l) { l.items.push(o); l.x0 = Math.min(l.x0, o.x0); l.x1 = Math.max(l.x1, o.x1); l.size = Math.max(l.size, o.size); } else lines.push({ y: o.y, x0: o.x0, x1: o.x1, size: o.size, items: [o] });
    }
    for (const l of lines.slice(0, 60)) {
      const zoom = Math.min(24, 48 / (l.size * 0.7));
      const vpz = pg.getViewport({ scale: zoom });
      const a = vpz.convertToViewportPoint(l.x0 - l.size, l.y - l.size * 0.6), b = vpz.convertToViewportPoint(l.x1 + l.size, l.y + l.size * 1.2);
      const area = { x: Math.floor(Math.min(a[0], b[0])), y: Math.floor(Math.min(a[1], b[1])), w: Math.ceil(Math.abs(b[0] - a[0])), h: Math.ceil(Math.abs(b[1] - a[1])) };
      if (area.w * area.h > maxPx || area.w < 4 || area.h < 4) continue;
      vote(l.items, await ocrArea(worker, pg, vpz, area), vpz, area.x, area.y, 1.5);
    }
    pg.cleanup();
  }

  // Decide each glyph by its votes and write the maps.
  let glyphs = 0, mapped = 0, unsure = 0;
  for (const [f, info] of fonts) {
    const entries = [];
    for (const code of used.get(f)) {
      glyphs++;
      let ch = null;
      if (info.empty.has(info.cidToGid(code))) ch = ' ';
      else {
        const v = votes.get(f).get(code);
        if (v) {
          const ranked = [...v.entries()].sort((a, b) => b[1] - a[1]);
          ch = ranked[0][0];
          if (ranked[1] && ranked[1][1] > ranked[0][1] * 0.5) unsure++;
        }
      }
      if (ch == null) continue;
      mapped++;
      entries.push([code, ch]);
    }
    if (!entries.length) continue;
    const ref = doc.context.register(doc.context.flateStream(toUnicodeCMap(entries)));
    f.set(N('ToUnicode'), ref); // its own map: fonts may have shared one empty map object
  }
  progress?.('Done', 1);
  return { fonts: fonts.size, glyphs, mapped, unsure };
}

const hex4 = (n) => n.toString(16).toUpperCase().padStart(4, '0');
const utf16hex = (s) => Array.from(s).map((c) => {
  const cp = c.codePointAt(0);
  if (cp < 0x10000) return hex4(cp);
  const v = cp - 0x10000;
  return hex4(0xd800 + (v >> 10)) + hex4(0xdc00 + (v & 0x3ff));
}).join('');

function toUnicodeCMap(entries) {
  entries.sort((a, b) => a[0] - b[0]);
  const blocks = [];
  for (let i = 0; i < entries.length; i += 100) {
    const chunk = entries.slice(i, i + 100);
    blocks.push(`${chunk.length} beginbfchar\n${chunk.map(([c, s]) => `<${hex4(c)}> <${utf16hex(s)}>`).join('\n')}\nendbfchar`);
  }
  return `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Adobe-Identity-UCS def
/CMapType 2 def
1 begincodespacerange
<0000> <FFFF>
endcodespacerange
${blocks.join('\n')}
endcmap
CMapName currentdict /CMap defineresource pop
end
end
`;
}

// PDF → Markdown: rebuilds headings (from font size), paragraphs, lists, tables (from aligned
// columns), bold/italic (from font names, or measured ink weight when names say nothing), links,
// and optionally images. The result opens straight in the Markdown editor.
import { h, baseName } from '../util.js';
import { pdfjsLib, openPdfjs, closePdfjs } from '../pdf/pdfjs.js';
import { field, parseRanges, askPassword } from './toolDialog.js';

const RTL = /[֐-ࣿיִ-﷿ﹰ-﻿]/;
const BULLET = /^\s*([•●○◦▪■□►▸‣⁃–\-*·])\s+/;
const NUMBERED = /^\s*(\d{1,3}|[a-zA-Z])([.)])\s+/;

const esc = (s) => s.replace(/([\\`*_[\]<>])/g, '\\$1');
const escStart = (s) => s.replace(/^(\s*)(#{1,6}\s|>|[-+]\s|\d+[.)]\s)/, '$1\\$2');

/* ---------------- fonts: bold / italic ---------------- */
function nameStyle(name = '') {
  const n = name.replace(/^[A-Z]{6}\+/, '');
  return { bold: /bold|black|heavy|semibold|demibold|extrabold|-bd\b|,bd/i.test(n) ? true : null, italic: /italic|oblique|-it\b|,it/i.test(n) };
}

/**
 * Many PDFs (browser-made especially) give every font the same name, so weight can't be read from
 * it. Measure instead: render the page and compare how much ink each font leaves per unit of text
 * area. Bold strokes are ~30–50% heavier than regular ones of the same family.
 */
async function measuredBold(page, items) {
  const byFont = new Map();
  for (const it of items) if (it.str.trim() && it.upright) {
    const f = byFont.get(it.fontName) || { chars: 0, items: [] };
    f.chars += it.str.trim().length;
    f.items.push(it);
    byFont.set(it.fontName, f);
  }
  if (byFont.size < 2) return new Map();
  const k = 2.5;
  const vp = page.getViewport({ scale: k, rotation: 0 });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(vp.width); canvas.height = Math.ceil(vp.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, canvas, viewport: vp, annotationMode: 0, intent: 'print' }).promise;
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  const W = canvas.width;
  const ink = new Map();
  for (const [font, f] of byFont) {
    let dark = 0, area = 0;
    for (const it of f.items.slice(0, 60)) {
      const [x0, y0] = vp.convertToViewportPoint(it.x, it.y + it.size * 0.75);
      const [x1, y1] = vp.convertToViewportPoint(it.x + it.w, it.y);
      for (let y = Math.max(0, Math.floor(y0)); y < Math.min(canvas.height, Math.ceil(y1)); y++) {
        for (let x = Math.max(0, Math.floor(x0)); x < Math.min(W, Math.ceil(x1)); x++) {
          const o = (y * W + x) * 4;
          const lum = 0.299 * img[o] + 0.587 * img[o + 1] + 0.114 * img[o + 2];
          dark += (255 - lum) / 255;
          area++;
        }
      }
    }
    if (area > 50) ink.set(font, { ratio: dark / area, chars: f.chars });
  }
  canvas.width = canvas.height = 0;
  // Reference = the font with the most text (the body text).
  const body = [...ink.entries()].sort((a, b) => b[1].chars - a[1].chars)[0];
  const out = new Map();
  if (!body) return out;
  for (const [font, v] of ink) out.set(font, v.ratio > body[1].ratio * 1.22);
  return out;
}

/* ---------------- page model ---------------- */
async function pageItems(page) {
  const tc = await page.getTextContent();
  await page.getOperatorList(); // resolves fonts so their names can be read
  const fontInfo = new Map();
  const items = [];
  for (const it of tc.items) {
    if (!it.transform || it.str == null) continue;
    const [a, b, c, d, e, f] = it.transform;
    const size = Math.hypot(c, d) || Math.hypot(a, b) || 10;
    if (!fontInfo.has(it.fontName)) {
      let o = null;
      try { o = page.commonObjs.get(it.fontName); } catch { o = null; }
      fontInfo.set(it.fontName, { ...nameStyle(o?.name || ''), family: tc.styles[it.fontName]?.fontFamily || '' });
    }
    items.push({ str: it.str, x: e, y: f, w: it.width || 0, size, fontName: it.fontName, upright: Math.abs(b) < 1e-3 * Math.abs(a) && a > 0, eol: it.hasEOL });
  }
  // Fall back to measuring weight when the names carry none.
  if (![...fontInfo.values()].some((v) => v.bold)) {
    try {
      const m = await measuredBold(page, items);
      for (const [font, bold] of m) fontInfo.get(font).bold = bold;
    } catch { /* rendering failed: no bold */ }
  }
  for (const it of items) { const fi = fontInfo.get(it.fontName); it.bold = !!fi?.bold; it.italic = !!fi?.italic; }
  return items;
}

function groupLines(items) {
  const lines = [];
  for (const it of items.filter((i) => i.upright && i.str !== '')) {
    const l = lines.find((q) => Math.abs(q.y - it.y) < Math.min(q.size, it.size) * 0.45);
    if (l) { l.items.push(it); l.size = Math.max(l.size, it.size); } else lines.push({ y: it.y, size: it.size, items: [it] });
  }
  lines.sort((a, b) => b.y - a.y);
  for (const l of lines) {
    l.items.sort((a, b) => a.x - b.x);
    // Segments: split where the gap is column-sized.
    l.segs = [];
    let cur = null;
    for (const it of l.items) {
      if (!it.str.trim() && cur) { cur.items.push(it); continue; }
      if (!cur || it.x - cur.x1 > l.size * 1.0) { cur = { x0: it.x, x1: it.x + it.w, items: [] }; l.segs.push(cur); }
      cur.items.push(it);
      cur.x1 = Math.max(cur.x1, it.x + it.w);
    }
    l.segs = l.segs.filter((s) => s.items.some((i) => i.str.trim()));
    l.x0 = l.segs[0]?.x0 ?? 0;
    l.text = l.segs.map(segText).join(' ');
    // dominant size (by characters)
    const sizes = new Map();
    for (const it of l.items) sizes.set(Math.round(it.size * 2) / 2, (sizes.get(Math.round(it.size * 2) / 2) || 0) + it.str.length);
    l.domSize = [...sizes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? l.size;
    l.allBold = l.items.filter((i) => i.str.trim()).every((i) => i.bold);
  }
  return lines.filter((l) => l.segs.length);
}

/** Plain text of a segment (items joined with spaces where there are gaps; RTL runs kept in reading order). */
function segText(seg, styled = false, links = []) {
  let items = seg.items.filter((i) => i.str !== '');
  const rtl = items.filter((i) => RTL.test(i.str)).reduce((t, i) => t + i.str.length, 0) > items.reduce((t, i) => t + i.str.length, 0) / 2;
  if (rtl) items = items.slice().reverse();
  const runs = [];
  let end = null;
  for (const it of items) {
    const gap = end == null ? 0 : rtl ? end - (it.x + it.w) : it.x - end;
    const sep = end != null && gap > it.size * 0.18 ? ' ' : '';
    const url = styled ? links.find((l) => it.x + it.w / 2 >= l.x0 && it.x + it.w / 2 <= l.x1 && it.y + it.size * 0.3 >= l.y0 && it.y + it.size * 0.3 <= l.y1)?.url || null : null;
    const key = styled ? `${it.bold}|${it.italic}|${url}` : '';
    const last = runs[runs.length - 1];
    if (last && last.key === key) last.text += sep + it.str;
    else { if (last && sep) last.text += sep; runs.push({ key, text: it.str, bold: it.bold, italic: it.italic, url }); }
    end = rtl ? it.x : it.x + it.w;
  }
  if (!styled) return runs.map((r) => r.text).join('').replace(/\s+/g, ' ').trim();
  return runs.map((r) => {
    const raw = r.text.replace(/\s+/g, ' ');
    const lead = raw.match(/^\s*/)[0], trail = raw.match(/\s*$/)[0];
    let t = esc(raw.trim());
    if (!t) return raw;
    if (r.bold && r.italic) t = `***${t}***`; else if (r.bold) t = `**${t}**`; else if (r.italic) t = `*${t}*`;
    if (r.url) t = `[${t}](${r.url.replace(/[()\s]/g, encodeURIComponent)})`;
    return lead + t + trail;
  }).join('').trim();
}

/* ---------------- tables ---------------- */
function clusterColumns(lines, tol) {
  const xs = lines.flatMap((l) => l.segs.map((s) => s.x0)).sort((a, b) => a - b);
  const cols = [];
  for (const x of xs) { const c = cols[cols.length - 1]; if (c && x - c.max <= tol) { c.max = x; c.n++; } else cols.push({ min: x, max: x, n: 1 }); }
  return cols;
}

function tableBlock(lines, links, mem = {}) {
  const tol = Math.max(...lines.map((l) => l.size)) * 1.2;
  const cols = clusterColumns(lines, tol);
  if (cols.length < 2) return null;
  // Rows: lines closer together than the usual row spacing are wrapped text inside one row.
  const gaps = lines.slice(1).map((l, i) => lines[i].y - l.y);
  const minG = gaps.length ? Math.min(...gaps) : 0;
  let split = 0; // evenly spaced lines: one row each
  if (gaps.length && Math.max(...gaps) > minG * 1.35) {
    split = minG * 1.25; // two distinct spacings: the tighter one is text wrapping inside a cell
    mem.wrapGap = minG;
  } else if (mem.wrapGap && minG <= mem.wrapGap * 1.1) split = Infinity; // same wrapping as an earlier table
  const groups = [];
  lines.forEach((l, i) => { if (!i || gaps[i - 1] >= split) groups.push([l]); else groups[groups.length - 1].push(l); });
  if (groups.length < 2 && split !== Infinity) return null;
  const rows = groups.map((g) => {
    const cells = cols.map(() => []);
    for (const l of g) {
      for (const s of l.segs) {
        let ci = cols.findIndex((c) => s.x0 >= c.min - tol && s.x0 <= c.max + tol);
        if (ci < 0) ci = cols.length - 1;
        cells[ci].push(segText(s, true, links).replace(/\|/g, '\\|'));
      }
    }
    return cells.map((c) => c.join(' '));
  });
  // Drop columns that are empty in every row.
  const keep = cols.map((_, i) => rows.some((r) => r[i]));
  const R = rows.map((r) => r.filter((_, i) => keep[i]));
  if (R[0].length < 2) return null;
  const out = [`| ${R[0].join(' | ')} |`, `| ${R[0].map(() => '---').join(' | ')} |`];
  for (const r of R.slice(1)) out.push(`| ${r.join(' | ')} |`);
  return out.join('\n');
}

/* ---------------- images in reading order ---------------- */
async function pageImages(page, maxPx = 1400) {
  const ops = await page.getOperatorList();
  const OPS = pdfjsLib.OPS;
  const out = [];
  let ctm = [1, 0, 0, 1, 0, 0];
  const stack = [];
  const mul = (m, n) => [m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3], m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3], m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5]];
  const { imageToCanvas } = await import('./pdfToImages.js');
  for (let j = 0; j < ops.fnArray.length; j++) {
    const fn = ops.fnArray[j], args = ops.argsArray[j];
    if (fn === OPS.save) stack.push(ctm.slice());
    else if (fn === OPS.restore) ctm = stack.pop() || ctm;
    else if (fn === OPS.transform) ctm = mul(args, ctm);
    else if (fn === OPS.paintImageXObject) {
      const id = args[0];
      if (typeof id !== 'string') continue;
      const wPt = Math.hypot(ctm[0], ctm[1]), hPt = Math.hypot(ctm[2], ctm[3]);
      if (wPt < 24 || hPt < 24) continue; // icons, bullets, rules
      const img = await new Promise((res) => {
        const store = id.startsWith('g_') ? page.commonObjs : page.objs;
        try { store.get(id, res); } catch { res(null); }
        setTimeout(() => res(null), 4000);
      });
      if (!img) continue;
      let canvas = imageToCanvas(img);
      if (!canvas) continue;
      const s = Math.min(1, maxPx / Math.max(canvas.width, canvas.height));
      if (s < 1) {
        const c2 = document.createElement('canvas');
        c2.width = Math.round(canvas.width * s); c2.height = Math.round(canvas.height * s);
        c2.getContext('2d').drawImage(canvas, 0, 0, c2.width, c2.height);
        canvas = c2;
      }
      out.push({ y: ctm[5] + Math.max(ctm[3], 0), dataUrl: canvas.toDataURL('image/jpeg', 0.85) });
    }
  }
  return out;
}

/* ---------------- whole document ---------------- */
export async function pdfToMarkdown(doc, { pages, images = false, dropRepeats = true, pageBreaks = false }, progress = () => {}) {
  const perPage = [];
  for (let n = 0; n < pages.length; n++) {
    progress(`Reading page ${pages[n] + 1}…`, (0.85 * n) / pages.length);
    const page = await doc.getPage(pages[n] + 1);
    const items = await pageItems(page);
    const lines = groupLines(items);
    const links = (await page.getAnnotations().catch(() => [])).filter((a) => a.subtype === 'Link' && a.url)
      .map((a) => ({ url: a.url, x0: Math.min(a.rect[0], a.rect[2]), x1: Math.max(a.rect[0], a.rect[2]), y0: Math.min(a.rect[1], a.rect[3]), y1: Math.max(a.rect[1], a.rect[3]) }));
    const imgs = images ? await pageImages(page).catch(() => []) : [];
    const { height } = page.getViewport({ scale: 1 });
    perPage.push({ lines, links, imgs, height, n: pages[n] + 1 });
    page.cleanup();
  }

  // Body size = the size most characters are set in.
  const sizeChars = new Map();
  for (const p of perPage) for (const l of p.lines) sizeChars.set(l.domSize, (sizeChars.get(l.domSize) || 0) + l.text.length);
  const body = [...sizeChars.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 10;
  const headSizes = [...sizeChars.keys()].filter((s) => s >= body * 1.18).sort((a, b) => b - a).slice(0, 4);
  const level = (s) => { const i = headSizes.findIndex((x) => Math.abs(x - s) < 0.6); return i < 0 ? 0 : i + 1; };

  // Running headers/footers: same text (numbers ignored) at the top/bottom of most pages.
  const repeated = new Set();
  if (dropRepeats && perPage.length >= 3) {
    const norm = (t) => t.replace(/\d+/g, '#').trim();
    const count = new Map();
    for (const p of perPage) {
      const edge = new Set(p.lines.filter((l) => l.y > p.height * 0.9 || l.y < p.height * 0.1).map((l) => norm(l.text)));
      for (const t of edge) count.set(t, (count.get(t) || 0) + 1);
    }
    for (const [t, c] of count) if (c >= Math.max(3, perPage.length * 0.6)) repeated.add(t);
    for (const p of perPage) p.lines = p.lines.filter((l) => !((l.y > p.height * 0.9 || l.y < p.height * 0.1) && repeated.has(l.text.replace(/\d+/g, '#').trim())));
  }

  const blocks = [];
  const mem = {}; // what earlier tables taught us (row wrapping)
  const isItem = (b) => /^(- |\d+\. )/.test(b || '');
  perPage.forEach((p, pi) => {
    if (pi && pageBreaks) blocks.push('---');
    const { lines, links } = p;
    const imgs = p.imgs.slice().sort((a, b) => b.y - a.y);
    const flushImgs = (y) => { while (imgs.length && imgs[0].y >= y) blocks.push(`![](${imgs.shift().dataUrl})`); };
    let para = null;
    const endPara = () => { if (para) { blocks.push(para.text); para = null; } };
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      flushImgs(l.y + l.size);
      // Table: two or more consecutive multi-segment lines.
      if (l.segs.length >= 2) {
        let j = i;
        const near = (a, b, k) => a.y - b.y < Math.max(a.size, b.size) * k;
        // Rows of two or more cells; a one-cell line right below one (wrapped cell text) stays in the table.
        const inColumn = (q) => lines.slice(i, q + 1).some((m) => m.segs.some((s) => Math.abs(s.x0 - lines[q + 1].x0) < l.size * 1.2));
        for (;;) {
          const nx = lines[j + 1];
          if (!nx) break;
          if (nx.segs.length >= 2 && near(lines[j], nx, 4.0)) { j++; continue; }
          if (nx.segs.length === 1 && near(lines[j], nx, 2.4) && inColumn(j)) { j++; continue; }
          break;
        }
        if (j > i) {
          const run = lines.slice(i, j + 1);
          const cells = run.flatMap((m) => m.segs.map((s) => segText(s)));
          const avg = cells.reduce((t, c) => t + c.length, 0) / cells.length;
          if (avg > 38 && run.every((m) => m.segs.length <= 3)) {
            // Long text side by side is a multi-column page, not a table: read each column top to bottom.
            const tol = l.size * 2;
            const virt = [];
            const cl = clusterColumns(run, tol);
            const mid = (c) => (c.min + c.max) / 2;
            const pick = (s) => cl.reduce((b, c, k) => (Math.abs(s.x0 - mid(c)) < Math.abs(s.x0 - mid(cl[b])) ? k : b), 0);
            for (let k = 0; k < cl.length; k++) {
              for (const m of run) for (const s of m.segs) if (pick(s) === k) virt.push({ ...m, segs: [s], x0: s.x0, text: segText(s) });
            }
            lines.splice(i, j - i + 1, ...virt);
            i--;
            continue;
          }
          const t = tableBlock(run, links, mem);
          if (t) { endPara(); blocks.push(t); i = j; continue; }
        }
      }
      const text = l.segs.map((s) => segText(s, true, links)).join('   ');
      const plain = l.text;
      const lv = level(l.domSize);
      if (lv && plain.length < 160) {
        endPara();
        blocks.push(`${'#'.repeat(lv)} ${escStart(esc(plain))}`);
        continue;
      }
      const bm = plain.match(BULLET), nm = plain.match(NUMBERED);
      if (bm || nm) {
        endPara();
        const body2 = text.replace(/^\s*(\\?[•●○◦▪■□►▸‣⁃–*·-]|\d{1,3}[.)]|[a-zA-Z][.)])\s+/, '');
        const item = nm && /\d/.test(nm[1]) ? `${nm[1]}. ${body2}` : `- ${body2}`;
        // Consecutive items form one tight list.
        if (isItem(blocks[blocks.length - 1]) && isItem(item) && /^\d/.test(item) === /^\d/.test(blocks[blocks.length - 1].split('\n').pop())) blocks[blocks.length - 1] += `\n${item}`;
        else blocks.push(item);
        para = null;
        continue;
      }
      const prev = lines[i - 1];
      const joins = para && prev && Math.abs(prev.domSize - l.domSize) < 0.6 && prev.y - l.y > 0 && prev.y - l.y < l.size * 1.75 && Math.abs(l.x0 - para.x0) < l.size * 2.5 && !para.listish;
      if (joins) {
        if (/[A-Za-z]-$/.test(para.text) && /^[a-z]/.test(text)) para.text = para.text.slice(0, -1) + text;
        else para.text += ` ${text}`;
      } else {
        endPara();
        // A continuation of a list item (indented, right below it)
        const last = blocks[blocks.length - 1];
        if (last && /^(- |\d+\. )/.test(last) && prev && prev.y - l.y < l.size * 1.75 && l.x0 > prev.x0 + l.size * 0.5) { blocks[blocks.length - 1] += ` ${text}`; continue; }
        para = { text: escStart(text), x0: l.x0 };
      }
    }
    endPara();
    flushImgs(-Infinity);
  });
  progress('Writing Markdown…', 0.95);
  // Letters the PDF doesn't store readably are dropped; presentation forms (Arabic, ligatures) become plain letters.
  return `${blocks.join('\n\n')
    .replace(/[\u0000�]/g, '')
    .normalize('NFKC')
    .replace(/(?<!\*)\*\* \*\*(?!\*)/g, ' ') // "**a** **b**" → "**a b**"
    .replace(/\n{3,}/g, '\n\n').trim()}\n`;
}

export const pdfToMarkdownTool = {
  title: 'PDF to Markdown',
  accept: '.pdf,application/pdf',
  multiple: false,
  runLabel: 'Convert',
  options() {
    const pages = h('input', { class: 'input', type: 'text', placeholder: 'All pages' });
    const imgs = h('input', { type: 'checkbox' });
    const rep = h('input', { type: 'checkbox', checked: true });
    const brk = h('input', { type: 'checkbox' });
    return {
      body: h('div', { class: 'tool-options' },
        field('Pages', pages, 'Leave empty for all pages, or e.g. 1-3, 5.'),
        h('label', { class: 'field field-inline' }, rep, h('span', {}, 'Leave out running headers and footers')),
        h('label', { class: 'field field-inline' }, imgs, h('span', {}, 'Include images (embedded in the Markdown, makes it larger)')),
        h('label', { class: 'field field-inline' }, brk, h('span', {}, 'Mark page breaks with a horizontal rule'))),
      read: () => ({ pages: pages.value.trim(), images: imgs.checked, dropRepeats: rep.checked, pageBreaks: brk.checked }),
    };
  },
  async run([file], opts, progress) {
    progress('Opening…', 0.02);
    const doc = await openPdfjs(new Uint8Array(await file.arrayBuffer()), askPassword(file));
    try {
      const pages = opts.pages ? [...new Set(parseRanges(opts.pages, doc.numPages).flat())] : Array.from({ length: doc.numPages }, (_, i) => i);
      const md = await pdfToMarkdown(doc, { ...opts, pages }, progress);
      if (!md.trim()) { progress('No text found — this looks like a scanned PDF (images only). OCR will be needed.', 1); return []; }
      progress('Done — review the result before saving.', 1);
      const out = [{ name: `${baseName(file.name)}.md`, data: new Blob([md], { type: 'text/markdown;charset=utf-8' }), text: md, open: true }];
      // What was recognised (code-free counts over the Markdown blocks).
      const blocks = md.split(/\n{2,}/);
      const count = (re) => blocks.filter((b) => re.test(b)).length;
      const n = (k, w) => `${k} ${w}${k === 1 ? '' : 's'}`;
      const headings = (md.match(/^#{1,6} /gm) || []).length;
      const tables = count(/^\|.*\|\n\|[\s:|-]+\|/);
      const lists = count(/^(- |\d+\. )/);
      const links = (md.match(/(?<!!)\[[^\]]*\]\([^)]+\)/g) || []).length;
      const images = (md.match(/!\[[^\]]*\]\(/g) || []).length;
      const bold = (md.match(/\*\*[^*]+\*\*/g) || []).length;
      out.summary = `Converted ${pages.length} page${pages.length === 1 ? '' : 's'} to Markdown (${(md.match(/\S+/g) || []).length.toLocaleString()} words).`;
      out.details = [`Recognised ${n(headings, 'heading')}, ${n(tables, 'table')}, ${n(lists, 'list')}, ${n(links, 'link')}, ${n(bold, 'bold run')}${opts.images ? `, ${n(images, 'image')}` : ''}`];
      if (opts.dropRepeats) out.details.push('Running headers and footers left out');
      if (opts.pageBreaks) out.details.push('Page breaks marked with horizontal rules');
      return out;
    } finally { closePdfjs(doc); }
  },
};

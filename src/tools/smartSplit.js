// Smart split: cut a PDF where its structure says a new part begins — at each bookmark, at blank
// separator pages (common in batch scans), at pages containing a text such as "Invoice No", or
// into pieces no larger than a given size. Pages are copied, never rasterised.
import { PDFDocument } from 'pdf-lib';
import { h, baseName, formatBytes } from '../util.js';
import { openPdfjs, closePdfjs } from '../pdf/pdfjs.js';
import { field, select, askPassword } from './toolDialog.js';
import { loadForCopy, copyInfo, pageList } from './splitPdf.js';
import { pageLines } from './extractText.js';

const safe = (s) => (s || '').replace(/[\u0000-\u001f<>:"/\\|?*]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);

async function bookmarkStarts(doc, depth) {
  const outline = (await doc.getOutline()) || [];
  const flat = [];
  const walk = (items, d) => { for (const it of items) { flat.push({ ...it, d }); if (d < depth && it.items?.length) walk(it.items, d + 1); } };
  walk(outline, 1);
  const starts = [];
  for (const it of flat) {
    try {
      let dest = it.dest;
      if (typeof dest === 'string') dest = await doc.getDestination(dest);
      if (!Array.isArray(dest)) continue;
      const ref = dest[0];
      const idx = typeof ref === 'number' ? ref : await doc.getPageIndex(ref);
      starts.push({ page: idx, label: it.title });
    } catch { /* broken bookmark */ }
  }
  return starts;
}

async function isBlank(page) {
  const vp = page.getViewport({ scale: 1 });
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.ceil(vp.width)); c.height = Math.max(1, Math.ceil(vp.height));
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: ctx, canvas: c, viewport: vp, intent: 'print' }).promise;
  const d = ctx.getImageData(0, 0, c.width, c.height).data;
  // Ignore a 4% margin (scanner edges, punch holes); count clearly non-white pixels.
  const mx = Math.floor(c.width * 0.04), my = Math.floor(c.height * 0.04);
  let ink = 0, n = 0;
  for (let y = my; y < c.height - my; y++) {
    for (let x = mx; x < c.width - mx; x++) {
      const o = (y * c.width + x) * 4;
      n++;
      if (0.299 * d[o] + 0.587 * d[o + 1] + 0.114 * d[o + 2] < 160) ink++;
    }
  }
  c.width = c.height = 0;
  // A single short word is ~100 dark pixels at 72 dpi; scanner specks are far fewer.
  return ink < Math.max(30, n * 0.0003);
}

function matcher(text, matchCase) {
  const m = /^\/(.+)\/([a-z]*)$/.exec(text.trim());
  if (m) { try { return new RegExp(m[1], m[2].replace('g', '') + (matchCase || m[2].includes('i') ? '' : 'i')); } catch { throw new Error('That isn’t a valid regular expression.'); } }
  const esc = text.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(esc, matchCase ? '' : 'i');
}

export const smartSplitTool = {
  title: 'Smart split',
  accept: '.pdf,application/pdf',
  multiple: false,
  runLabel: 'Split',
  options() {
    const mode = select([
      ['bookmarks', 'At each bookmark (chapter)'],
      ['blank', 'At blank separator pages'],
      ['text', 'Where a page contains a text'],
      ['size', 'Into files no larger than…'],
    ], 'bookmarks');
    const depth = select([['1', 'Top-level bookmarks'], ['2', 'Top two levels'], ['3', 'Top three levels']], '1');
    const text = h('input', { class: 'input', type: 'text', placeholder: 'e.g. Invoice No   or   /INV-\\d+/' });
    const mcase = h('input', { type: 'checkbox' });
    const keepBlank = h('input', { type: 'checkbox' });
    const mb = h('input', { class: 'input', type: 'number', min: 0.1, step: 0.5, value: 5, style: { width: '100px' } });
    const fDepth = field('Bookmarks', depth);
    const fText = field('Text', text, 'A new file starts at every page that contains it. /…/ for a regular expression. Files are named after the matching line.');
    const fCase = h('label', { class: 'field field-inline' }, mcase, h('span', {}, 'Match case'));
    const fBlank = h('label', { class: 'field field-inline' }, keepBlank, h('span', {}, 'Keep the blank pages (at the end of each part)'));
    const fSize = field('Maximum size (MB)', mb, 'Useful for email attachment limits. A single page bigger than this gets its own file.');
    const sync = () => {
      fDepth.hidden = mode.value !== 'bookmarks';
      fText.hidden = fCase.hidden = mode.value !== 'text';
      fBlank.hidden = mode.value !== 'blank';
      fSize.hidden = mode.value !== 'size';
    };
    mode.addEventListener('change', sync);
    sync();
    return {
      body: h('div', { class: 'tool-options' }, field('Split', mode), fDepth, fText, fCase, fBlank, fSize),
      read: () => ({ mode: mode.value, depth: +depth.value, text: text.value, matchCase: mcase.checked, keepBlank: keepBlank.checked, maxBytes: Math.max(0.05, +mb.value || 5) * 1024 * 1024 }),
    };
  },
  async run([file], opts, progress) {
    progress('Reading…', 0.02);
    const src = await loadForCopy(file);
    const count = src.getPageCount();
    // parts: [{ pages: [i…], label }]
    let parts = [];
    if (opts.mode === 'size') {
      progress('Measuring pages…', 0.05);
      const sizes = [];
      for (let i = 0; i < count; i++) {
        const one = await PDFDocument.create();
        const [p] = await one.copyPages(src, [i]);
        one.addPage(p);
        sizes.push((await one.save({ useObjectStreams: true })).length);
        progress(`Measuring page ${i + 1} of ${count}…`, 0.05 + (0.45 * i) / count);
      }
      let cur = null;
      for (let i = 0; i < count; i++) {
        // Pages share fonts/images, so the sum over-estimates: the parts come out a little smaller.
        if (!cur || cur.bytes + sizes[i] > opts.maxBytes) { cur = { pages: [], bytes: 0 }; parts.push(cur); }
        cur.pages.push(i);
        cur.bytes += sizes[i];
      }
    } else {
      const doc = await openPdfjs(new Uint8Array(await file.arrayBuffer()), askPassword(file));
      try {
        const starts = []; // { page, label }
        const drop = new Set();
        if (opts.mode === 'bookmarks') {
          starts.push(...(await bookmarkStarts(doc, opts.depth)));
          if (!starts.length) throw new Error('This PDF has no bookmarks to split at. Try “At blank separator pages” or “Where a page contains a text”.');
        } else if (opts.mode === 'blank') {
          let prevBlank = true;
          for (let i = 0; i < count; i++) {
            progress(`Checking page ${i + 1} of ${count}…`, 0.05 + (0.6 * i) / count);
            const page = await doc.getPage(i + 1);
            const blank = await isBlank(page);
            page.cleanup();
            if (blank) { if (!opts.keepBlank) drop.add(i); prevBlank = true; continue; }
            if (prevBlank) starts.push({ page: i, label: '' });
            prevBlank = false;
          }
          if (starts.length <= 1 && !drop.size) throw new Error('No blank pages found — nothing to split at.');
        } else {
          if (!opts.text.trim()) throw new Error('Enter the text that starts each part.');
          const re = matcher(opts.text, opts.matchCase);
          for (let i = 0; i < count; i++) {
            progress(`Searching page ${i + 1} of ${count}…`, 0.05 + (0.6 * i) / count);
            const page = await doc.getPage(i + 1);
            const lines = await pageLines(page);
            page.cleanup();
            const hit = lines.find((l) => re.test(l));
            if (hit) starts.push({ page: i, label: hit.trim() });
          }
          if (!starts.length) throw new Error(`No page contains “${opts.text.trim()}”.`);
        }
        // Turn start pages into ranges.
        const uniq = [...new Map(starts.sort((a, b) => a.page - b.page).map((s) => [s.page, s])).values()];
        if (uniq[0].page > 0) uniq.unshift({ page: 0, label: opts.mode === 'bookmarks' ? 'Front matter' : '' });
        parts = uniq.map((s, k) => {
          const end = k + 1 < uniq.length ? uniq[k + 1].page : count;
          return { pages: Array.from({ length: end - s.page }, (_, j) => s.page + j).filter((p) => !drop.has(p)), label: s.label };
        }).filter((p) => p.pages.length);
      } finally { closePdfjs(doc); }
    }

    const base = baseName(file.name);
    const pad = String(parts.length).length;
    const out = [];
    const used = new Set();
    for (let k = 0; k < parts.length; k++) {
      progress(`Writing part ${k + 1} of ${parts.length}…`, 0.7 + (0.3 * k) / parts.length);
      const doc = await PDFDocument.create();
      (await doc.copyPages(src, parts[k].pages)).forEach((p) => doc.addPage(p));
      copyInfo(src, doc);
      const pg = parts[k].pages;
      let name = `${base}_${String(k + 1).padStart(pad, '0')}${parts[k].label ? `_${safe(parts[k].label)}` : `_p${pg[0] + 1}${pg.length > 1 ? `-${pg[pg.length - 1] + 1}` : ''}`}`;
      while (used.has(name.toLowerCase())) name += '_';
      used.add(name.toLowerCase());
      out.push({ name: `${name}.pdf`, data: await doc.save({ useObjectStreams: true }), type: 'application/pdf', note: pageList(pg) });
    }
    const total = out.reduce((t, o) => t + o.data.length, 0);
    out.summary = `Split ${file.name} into ${out.length} file${out.length === 1 ? '' : 's'} (${formatBytes(total)} in total).`;
    out.noDelta = true;
    const kept = parts.reduce((t, p) => t + p.pages.length, 0);
    out.details = parts.map((p, k) => `Part ${k + 1}${p.label ? ` “${p.label}”` : ''}: ${pageList(p.pages)}`).slice(0, 40);
    if (parts.length > 40) out.details.push(`…and ${parts.length - 40} more parts`);
    if (kept < count) out.details.push(`${count - kept} page${count - kept === 1 ? '' : 's'} left out (blank separators).`);
    progress('Done — review the result before saving.', 1);
    return out;
  },
  zipName: (files) => `${baseName(files[0].name)}_parts.zip`,
};

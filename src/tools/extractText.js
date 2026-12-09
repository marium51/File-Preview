// Extract the text of a PDF into a plain .txt file, in reading order line by line.
import { h, baseName, icon } from '../util.js';
import { openPdfjs, closePdfjs } from '../pdf/pdfjs.js';
import { field, parseRanges, askPassword } from './toolDialog.js';

const BROKEN = /[\u0000�]/g;

/** Text of one page, rebuilt into lines (items on the same baseline joined, gaps become spaces). */
export async function pageLines(page) {
  const tc = await page.getTextContent();
  const items = tc.items.filter((it) => it.str != null && it.transform);
  const lines = [];
  let cur = null;
  for (const it of items) {
    const y = it.transform[5], x = it.transform[4];
    const size = Math.hypot(it.transform[2], it.transform[3]) || 10;
    if (!cur || Math.abs(y - cur.y) > size * 0.5) { cur = { y, size, parts: [] }; lines.push(cur); }
    cur.parts.push({ x, w: it.width, str: it.str });
    if (it.hasEOL) cur = null;
  }
  // Group parts that share a baseline even if pdf.js emitted them out of order.
  const merged = [];
  for (const l of lines) {
    const m = merged.find((q) => Math.abs(q.y - l.y) < Math.min(q.size, l.size) * 0.5);
    if (m) m.parts.push(...l.parts); else merged.push(l);
  }
  merged.sort((a, b) => b.y - a.y);
  return merged.map((l) => {
    l.parts.sort((a, b) => a.x - b.x);
    let s = '', end = null;
    for (const p of l.parts) {
      if (end != null && p.x - end > l.size * 0.15 && !/\s$/.test(s) && !/^\s/.test(p.str)) s += p.x - end > l.size * 2 ? '\t' : ' ';
      s += p.str;
      end = p.x + p.w;
    }
    return s.replace(/[ \t]+$/, '');
  });
}

export const extractTextTool = {
  title: 'Extract text',
  accept: '.pdf,application/pdf',
  multiple: false,
  runLabel: 'Extract',
  options() {
    const pages = h('input', { class: 'input', type: 'text', placeholder: 'All pages' });
    const marks = h('input', { type: 'checkbox', checked: true });
    return {
      body: h('div', { class: 'tool-options' },
        field('Pages', pages, 'Leave empty for all pages, or e.g. 1-3, 5.'),
        h('label', { class: 'field field-inline' }, marks, h('span', {}, 'Mark where each page starts'))),
      read: () => ({ pages: pages.value.trim(), marks: marks.checked }),
    };
  },
  async run([file], opts, progress) {
    progress('Opening…', 0.02);
    const doc = await openPdfjs(new Uint8Array(await file.arrayBuffer()), askPassword(file));
    try {
      const list = opts.pages ? [...new Set(parseRanges(opts.pages, doc.numPages).flat())] : Array.from({ length: doc.numPages }, (_, i) => i);
      const chunks = [];
      let broken = 0;
      for (let n = 0; n < list.length; n++) {
        progress(`Reading page ${list[n] + 1}…`, n / list.length);
        const page = await doc.getPage(list[n] + 1);
        let text = (await pageLines(page)).join('\n');
        broken += (text.match(BROKEN) || []).length;
        text = text.replace(BROKEN, '').normalize('NFKC');
        chunks.push(opts.marks ? `--- Page ${list[n] + 1} ---\n${text}` : text);
        page.cleanup();
      }
      const all = chunks.join(opts.marks ? '\n\n' : '\n\f\n');
      if (!all.trim()) {
        progress('No text found — this looks like a scanned PDF (images only). OCR will be needed.', 1);
        return [];
      }
      progress('Done — review the result before saving.', 1);
      const empty = chunks.filter((c) => !c.replace(/^--- Page \d+ ---/, '').trim()).length;
      const out = [{ name: `${baseName(file.name)}.txt`, data: new Blob(['﻿', all], { type: 'text/plain;charset=utf-8' }), text: all }];
      const words = (all.match(/\S+/g) || []).length;
      out.summary = `Extracted the text of ${list.length} page${list.length === 1 ? '' : 's'}: ${words.toLocaleString()} words, ${all.split('\n').length.toLocaleString()} lines.`;
      out.details = [`${all.length.toLocaleString()} characters, saved as UTF-8 plain text`];
      if (empty) out.details.push(`${empty} page${empty === 1 ? ' has' : 's have'} no text (images only — OCR would be needed)`);
      if (broken) out.details.push([icon('exclamation-triangle-fill', 'text-warn'), ` ${broken} character${broken > 1 ? 's' : ''} couldn’t be read (the PDF doesn’t store them readably) and were left out`]);
      return out;
    } finally { closePdfjs(doc); }
  },
};

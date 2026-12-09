// Split a PDF by ranges, every N pages, or into single pages — pages are copied as-is
// (text, fonts, links and form fields stay intact; nothing is rasterised).
import { PDFDocument } from 'pdf-lib';
import { h, baseName } from '../util.js';
import { field, select, parseRanges, askPassword } from './toolDialog.js';
import { loadDecrypted } from '../pdf/crypto.js';

export async function loadForCopy(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  try {
    return await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (e) {
    // Password-protected: decrypt in the tab (asks for the password once per file).
    if (/encrypt/i.test(e.message || '')) return (await loadDecrypted(bytes, askPassword(file))).doc;
    throw new Error(`“${file.name}” couldn’t be read as a PDF (${e.message || e}).`);
  }
}

const label = (g) => (g.length === 1 ? `p${g[0] + 1}` : `p${g[0] + 1}-${g[g.length - 1] + 1}`);

export const splitTool = {
  title: 'Split PDF',
  accept: '.pdf,application/pdf',
  multiple: false,
  runLabel: 'Split',
  options() {
    const mode = select([
      ['each', 'Every page as its own PDF'],
      ['every', 'Every N pages'],
      ['ranges', 'Custom ranges (one PDF per range)'],
      ['extract', 'Extract pages into one PDF'],
    ], 'each');
    const n = h('input', { class: 'input', type: 'number', min: 1, value: 2, style: { width: '90px' } });
    const ranges = h('input', { class: 'input', type: 'text', placeholder: 'e.g. 1-3, 4, 7-' });
    const nField = field('Pages per file', n);
    const rField = field('Pages', ranges, 'Comma-separated pages or ranges; “7-” means page 7 to the end.');
    const sync = () => {
      nField.hidden = mode.value !== 'every';
      rField.hidden = mode.value !== 'ranges' && mode.value !== 'extract';
    };
    mode.addEventListener('change', sync);
    sync();
    return {
      body: h('div', { class: 'tool-options' }, field('Split', mode), nField, rField),
      read: () => ({ mode: mode.value, n: Math.max(1, Math.floor(+n.value || 1)), ranges: ranges.value }),
    };
  },
  async run([file], opts, progress) {
    progress('Reading…', 0.05);
    const src = await loadForCopy(file);
    const count = src.getPageCount();
    let groups;
    if (opts.mode === 'each') groups = Array.from({ length: count }, (_, i) => [i]);
    else if (opts.mode === 'every') {
      groups = [];
      for (let i = 0; i < count; i += opts.n) groups.push(Array.from({ length: Math.min(opts.n, count - i) }, (_, k) => i + k));
    } else {
      groups = parseRanges(opts.ranges, count);
      if (opts.mode === 'extract') groups = [groups.flat()];
    }
    const base = baseName(file.name);
    const out = [];
    for (let i = 0; i < groups.length; i++) {
      progress(`Writing file ${i + 1} of ${groups.length}…`, 0.1 + (0.9 * i) / groups.length);
      const doc = await PDFDocument.create();
      const pages = await doc.copyPages(src, groups[i]);
      pages.forEach((p) => doc.addPage(p));
      copyInfo(src, doc);
      out.push({ name: `${base}_${opts.mode === 'extract' ? 'extract' : label(groups[i])}.pdf`, data: await doc.save(), type: 'application/pdf', note: pageList(groups[i]) });
    }
    const used = groups.flat().length;
    out.summary = `${count}-page ${file.name} → ${out.length} file${out.length > 1 ? 's' : ''} with ${used} page${used === 1 ? '' : 's'} in total.`;
    out.details = ['Pages are copied as they are: text, fonts, images and links are unchanged.', 'Fonts and images used on several pages are stored in each file that needs them, so the parts can add up to more than the original.'];
    out.noDelta = true;
    if (opts.mode === 'extract' && used < count) out.details.push(`${count - used} page${count - used === 1 ? '' : 's'} left out.`);
    progress('Done — review the result before saving.', 1);
    return out;
  },
  zipName: (files) => `${baseName(files[0].name)}_split.zip`,
};

/** "pages 1–3, 5" for a list of 0-based page indexes. */
export function pageList(idx) {
  const runs = [];
  for (const p of idx) {
    const last = runs[runs.length - 1];
    if (last && p === last[1] + 1) last[1] = p; else runs.push([p, p]);
  }
  const txt = runs.map(([a, b]) => (a === b ? `${a + 1}` : `${a + 1}–${b + 1}`)).join(', ');
  return `${idx.length === 1 ? 'page' : 'pages'} ${txt}`;
};

/** Keep the document's title/author etc. on the pieces. */
export function copyInfo(src, doc) {
  try {
    const t = src.getTitle(); if (t) doc.setTitle(t);
    const a = src.getAuthor(); if (a) doc.setAuthor(a);
    const s = src.getSubject(); if (s) doc.setSubject(s);
  } catch { /* no Info dictionary */ }
}

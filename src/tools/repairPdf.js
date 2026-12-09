// Repair: recover what can be recovered from a damaged PDF and write a clean file.
//  1. The file is read object by object (ignoring a broken cross-reference table), decrypting if needed.
//  2. A missing catalog or a broken page tree is rebuilt from the page objects found in the file.
//  3. Every page is checked by rendering it; a page that only pdf.js can still draw is replaced by an
//     image of itself.
//  4. If the structure can't be read at all, every page pdf.js can open is kept as an image.
// The result is written from scratch with a fresh cross-reference table.
import {
  PDFDocument, PDFDict, PDFArray, PDFName, PDFRef, PDFCatalog, PDFPageTree, PDFPageLeaf, PDFInvalidObject,
} from 'pdf-lib';
import { h, baseName, icon } from '../util.js';
import { askPassword } from './toolDialog.js';
import { openContext } from '../pdf/crypto.js';
import { openPdfjs, closePdfjs } from '../pdf/pdfjs.js';
import { pageList } from './splitPdf.js';
import { dropUnreachable } from '../pdf/pdfObjects.js';

const N = (s) => PDFName.of(s);
const latin1 = (b) => new TextDecoder('latin1').decode(b);

/** Quick look at the file's skeleton: header, end marker, cross-reference pointer. */
function inspectStructure(bytes) {
  const head = latin1(bytes.subarray(0, 1024));
  const tail = latin1(bytes.subarray(Math.max(0, bytes.length - 2048)));
  const issues = [];
  const hdr = head.indexOf('%PDF-');
  if (hdr < 0) issues.push('no “%PDF-” header');
  else if (hdr > 0) issues.push(`${hdr} bytes of junk before the header`);
  if (!/%%EOF/.test(tail)) issues.push('the end of the file is missing (truncated download?)');
  const m = /startxref\s+(\d+)/.exec(tail);
  if (!m) issues.push('no pointer to the cross-reference table');
  else {
    const off = +m[1];
    const at = off < bytes.length ? latin1(bytes.subarray(off, off + 32)) : '';
    if (!/^\s*(xref|\d+\s+\d+\s+obj)/.test(at)) issues.push('the cross-reference table is in the wrong place');
  }
  return issues;
}

/** Rebuild /Pages from every page object in the file (in object-number order). */
function rebuildPageTree(ctx) {
  const leaves = ctx.enumerateIndirectObjects().filter(([, o]) => o instanceof PDFPageLeaf).sort(([a], [b]) => a.objectNumber - b.objectNumber);
  const tree = PDFPageTree.withContext(ctx);
  const treeRef = ctx.register(tree);
  for (const [ref, leaf] of leaves) {
    // Keep what the page inherited from its old parents.
    for (const key of ['Resources', 'MediaBox', 'CropBox', 'Rotate']) {
      if (leaf.has(N(key))) continue;
      let v;
      try { v = leaf.getInheritableAttribute(N(key)); } catch { v = undefined; }
      if (v !== undefined) leaf.set(N(key), v);
    }
    if (!leaf.has(N('MediaBox'))) leaf.set(N('MediaBox'), ctx.obj([0, 0, 612, 792]));
    if (!leaf.has(N('Resources'))) leaf.set(N('Resources'), ctx.obj({}));
    leaf.set(N('Parent'), treeRef);
    tree.pushLeafNode(ref);
  }
  return { treeRef, count: leaves.length };
}

/** Every entry of the page list leads to a real page (pdf-lib skips broken ones; other readers don't). */
function treeIsSound(ctx, ref, depth = 0, seen = new Set()) {
  const node = ctx.lookup(ref);
  if (!(node instanceof PDFPageTree) || depth > 32) return false;
  const kids = node.lookupMaybe(N('Kids'), PDFArray);
  if (!kids || !kids.size()) return false;
  for (const k of kids.asArray()) {
    if (!(k instanceof PDFRef) || seen.has(k.tag)) return false;
    seen.add(k.tag);
    const kid = ctx.lookup(k);
    if (kid instanceof PDFPageLeaf) continue;
    if (!treeIsSound(ctx, k, depth + 1, seen)) return false;
  }
  return true;
}

/** Make sure there is a catalog with a usable page tree. Returns what was fixed. */
function fixStructure(ctx) {
  const fixed = [];
  let catalog = ctx.lookup(ctx.trailerInfo.Root);
  if (!(catalog instanceof PDFDict)) {
    const found = ctx.enumerateIndirectObjects().find(([, o]) => o instanceof PDFCatalog);
    if (found) { ctx.trailerInfo.Root = found[0]; catalog = found[1]; fixed.push('found the document catalog'); }
  }
  let pagesOk = false;
  // How many pages the file said it had, before anything was rebuilt.
  let expected = 0;
  try { expected = catalog instanceof PDFDict ? catalog.lookup(N('Pages'))?.lookup(N('Count'))?.asNumber?.() || 0 : 0; } catch { expected = 0; }
  if (catalog instanceof PDFDict) {
    try {
      const doc = new PDFDocument(ctx, true, false);
      pagesOk = treeIsSound(ctx, catalog.get(N('Pages'))) && doc.getPageCount() > 0;
    } catch { pagesOk = false; }
  }
  if (!pagesOk) {
    const { treeRef, count } = rebuildPageTree(ctx);
    if (!count) return { fixed, pages: 0, expected };
    if (catalog instanceof PDFDict) catalog.set(N('Pages'), treeRef);
    else {
      catalog = PDFCatalog.withContextAndPages(ctx, treeRef);
      ctx.trailerInfo.Root = ctx.register(catalog);
      fixed.push('created a new document catalog');
    }
    fixed.push(`rebuilt the page list from ${count} page${count === 1 ? '' : 's'} found in the file`);
  }
  return { fixed, pages: -1, expected };
}

/** Draw a pdf.js page into a new pdf-lib page as an image (same size, upright). */
async function rasterInto(outDoc, pdfPage, index, dpi = 200) {
  const vp1 = pdfPage.getViewport({ scale: 1 });
  let scale = dpi / 72;
  const max = 5000 * 5000;
  if (vp1.width * vp1.height * scale * scale > max) scale = Math.sqrt(max / (vp1.width * vp1.height));
  const vp = pdfPage.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(vp.width); canvas.height = Math.ceil(vp.height);
  const c2d = canvas.getContext('2d');
  c2d.fillStyle = '#fff';
  c2d.fillRect(0, 0, canvas.width, canvas.height);
  await pdfPage.render({ canvasContext: c2d, canvas, viewport: vp, intent: 'print' }).promise;
  const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.9));
  canvas.width = canvas.height = 0;
  const img = await outDoc.embedJpg(new Uint8Array(await blob.arrayBuffer()));
  const page = index == null ? outDoc.addPage([vp1.width, vp1.height]) : outDoc.insertPage(index, [vp1.width, vp1.height]);
  page.drawImage(img, { x: 0, y: 0, width: vp1.width, height: vp1.height });
  return page;
}

/** pdf.js page, or null when pdf.js can't find it. */
const pageOf = async (pdfDoc, n) => { try { return await pdfDoc.getPage(n); } catch { return null; } };

/** Does pdf.js draw this page without an error? */
async function renders(pdfPage) {
  if (!pdfPage) return false;
  try {
    const vp = pdfPage.getViewport({ scale: 0.25 });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.ceil(vp.width)); canvas.height = Math.max(1, Math.ceil(vp.height));
    await pdfPage.render({ canvasContext: canvas.getContext('2d'), canvas, viewport: vp, intent: 'print' }).promise;
    canvas.width = canvas.height = 0;
    return true;
  } catch { return false; }
}

export const repairTool = {
  title: 'Repair PDF',
  accept: '.pdf,application/pdf',
  multiple: false,
  runLabel: 'Repair',
  options() {
    return {
      body: h('div', { class: 'tool-options' },
        h('p', { class: 'muted small' }, 'Recovers a damaged or incomplete PDF — for example a broken download, a file that won’t open, or one with missing pages — and writes a clean copy. Pages that can only be partly read are kept as images.'),
        h('p', { class: 'muted small' }, icon('info-circle'), ' Content that isn’t in the file any more (e.g. the missing end of a truncated download) can’t be brought back.')),
      read: () => ({}),
    };
  },
  async run([file], opts, progress) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const issues = inspectStructure(bytes);
    const details = [];
    progress('Reading the file object by object…', 0.05);

    // What pdf.js (which has its own recovery) can still see — used to check and to rescue pages.
    let view = null;
    try { view = await openPdfjs(bytes, askPassword(file)); } catch (e) { if (e?.name === 'PasswordException') throw new Error('A password is needed to open this PDF.'); }
    const viewPages = view?.numPages || 0;

    let doc = null, encryption = null, fixed = [], damaged = 0, expected = 0;
    try {
      const res = await openContext(bytes, askPassword(file), { tolerant: true });
      encryption = res.encryption;
      const ctx = res.context;
      damaged = ctx.enumerateIndirectObjects().filter(([, o]) => o instanceof PDFInvalidObject).length;
      if (ctx.damagedAt) fixed.push('reading stopped at a damaged spot; everything before it was kept');
      for (const [ref, o] of ctx.enumerateIndirectObjects()) if (o instanceof PDFInvalidObject) ctx.delete(ref);
      const s = fixStructure(ctx);
      expected = s.expected || 0;
      fixed.push(...s.fixed);
      if (s.pages !== 0) {
        doc = new PDFDocument(ctx, true, false);
        if (!doc.getPageCount()) doc = null;
      }
    } catch (e) {
      if (e.cancelled) throw e;
      console.warn('Structure unreadable:', e);
      doc = null;
    }

    const rasterised = [];
    let out;
    let total;
    if (doc) {
      // Check each recovered page by drawing it; rescue failures with pdf.js' own reading of the original.
      progress('Checking pages…', 0.4);
      let test = null;
      try {
        const once = await doc.save({ useObjectStreams: false, addDefaultPage: false, updateFieldAppearances: false });
        test = await openPdfjs(once);
      } catch (e) { console.warn('Re-read failed:', e); }
      const n = doc.getPageCount();
      total = Math.max(n, viewPages, expected);
      for (let i = 0; i < n; i++) {
        progress(`Checking page ${i + 1} of ${n}…`, 0.4 + (0.45 * i) / n);
        const ok = test ? await renders(await pageOf(test, i + 1)) : false;
        if (ok) continue;
        const orig = view && i < viewPages ? await pageOf(view, i + 1) : null;
        if (await renders(orig)) {
          doc.removePage(i);
          await rasterInto(doc, orig, i);
          rasterised.push(i);
        }
      }
      if (test) closePdfjs(test);
      progress('Writing a clean copy…', 0.9);
      dropUnreachable(doc);
      out = await doc.save({ useObjectStreams: true, addDefaultPage: false });
    } else if (view && viewPages) {
      // Last resort: keep every page pdf.js can draw, as an image.
      fixed.push('the file’s structure couldn’t be read, so the pages were rebuilt from how they look');
      const outDoc = await PDFDocument.create();
      total = viewPages;
      for (let i = 0; i < viewPages; i++) {
        progress(`Rescuing page ${i + 1} of ${viewPages}…`, 0.1 + (0.8 * i) / viewPages);
        const pg = await pageOf(view, i + 1);
        if (pg) try { await rasterInto(outDoc, pg, null); rasterised.push(i); } catch (e) { console.warn('Page lost', i + 1, e); }
      }
      if (!outDoc.getPageCount()) throw new Error('No page of this file could be recovered.');
      out = await outDoc.save();
    } else {
      throw new Error('This file is too badly damaged — no pages could be found in it.');
    }
    if (view) closePdfjs(view);

    const result = await PDFDocument.load(out, { updateMetadata: false });
    const recovered = result.getPageCount();
    total = Math.max(total || 0, recovered);
    const res = [{ name: `${baseName(file.name)}_repaired.pdf`, data: out, type: 'application/pdf' }];
    res.summary = `Recovered ${recovered} of ${total} page${total === 1 ? '' : 's'}${rasterised.length ? `, ${rasterised.length} of them as images` : ''}. The file was rewritten with a fresh structure.`;
    if (issues.length) details.push(`Problems found: ${issues.join('; ')}`);
    else details.push(['The file’s skeleton looked intact ', icon('check-circle-fill', 'text-ok')]);
    details.push('Cross-reference table rebuilt and unused objects dropped');
    for (const f of fixed) details.push(f[0].toUpperCase() + f.slice(1));
    if (damaged) details.push(`${damaged} damaged object${damaged === 1 ? ' was' : 's were'} skipped`);
    if (rasterised.length && doc) details.push(`${pageList(rasterised)} couldn’t be read properly and ${rasterised.length === 1 ? 'was' : 'were'} kept as ${rasterised.length === 1 ? 'an image' : 'images'}`);
    if (recovered < total) details.push(`${total - recovered} page${total - recovered === 1 ? '' : 's'} couldn’t be recovered`);
    if (encryption) details.push(`The file was encrypted (${encryption.method}); the repaired copy has no password`);
    res.details = details;
    res.compare = !!view;
    progress('Done — review the result before saving.', 1);
    return res;
  },
};

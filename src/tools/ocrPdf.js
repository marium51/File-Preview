// OCR: make scanned PDFs (and photos of pages) searchable and selectable. Each page is rendered in
// the tab, read by Tesseract (WebAssembly, run in a worker), and an invisible text layer is laid over
// the original page — the page itself is not changed. The engine and language data are served from
// this site (public/ocr), so nothing is downloaded from anywhere else and nothing is cached or stored.
import { PDFDocument, degrees } from 'pdf-lib';
import { h, baseName, icon } from '../util.js';
import { field, select, parseRanges, askPassword } from './toolDialog.js';
import { openPdfjs, closePdfjs } from '../pdf/pdfjs.js';
import { loadForCopy, pageList } from './splitPdf.js';
import { imagesToPdfBytes } from '../pdf/build.js';

const MAX_PIXELS = 4500 * 4500;
const LANGS = [['eng', 'English'], ['ara', 'Arabic'], ['eng+ara', 'English + Arabic']];
const asset = (p) => new URL(`ocr/${p}`, document.baseURI).href;

let workerPromise = null;
let workerLang = null;
/** One Tesseract worker per session (recreated when the language changes). */
export async function getWorker(lang, onProgress) {
  if (workerPromise && workerLang === lang) return workerPromise;
  if (workerPromise) { try { (await workerPromise).terminate(); } catch { /* gone */ } }
  workerLang = lang;
  workerPromise = (async () => {
    const { createWorker } = await import('tesseract.js');
    return createWorker(lang.split('+'), 1 /* LSTM only */, {
      workerPath: asset('worker.min.js'),
      corePath: asset('core/'),
      langPath: asset('lang'),
      workerBlobURL: false, // load the worker straight from this site (CSP: no blob scripts needed)
      gzip: true,
      cacheMethod: 'none', // don't keep the language data in IndexedDB
      logger: (m) => onProgress?.(m),
    });
  })();
  workerPromise.catch(() => { workerPromise = null; });
  return workerPromise;
}

/** Turn an image file into a one-page PDF (page size from the image). Returns { bytes, width }. */
async function imageToPdf(file) {
  const bmp = await createImageBitmap(file);
  const c = document.createElement('canvas');
  c.width = bmp.width; c.height = bmp.height;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(bmp, 0, 0);
  const isJpg = /jpe?g/i.test(file.type) || /\.jpe?g$/i.test(file.name);
  const dataUrl = c.toDataURL(isJpg ? 'image/jpeg' : 'image/png', 0.92);
  return { bytes: await imagesToPdfBytes([{ dataUrl, width: bmp.width, height: bmp.height }]), width: bmp.width };
}

/** Characters of real text a pdf.js page already has. */
async function textLength(page) {
  try { return (await page.getTextContent()).items.reduce((n, it) => n + (it.str || '').replace(/\s+/g, '').length, 0); } catch { return 0; }
}

export const ocrTool = {
  title: 'OCR — make a PDF searchable',
  accept: '.pdf,application/pdf,image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp',
  multiple: false,
  runLabel: 'Recognise text',
  options() {
    const lang = select(LANGS, 'eng');
    const dpi = select([['200', '200 dpi — faster'], ['300', '300 dpi — recommended'], ['400', '400 dpi — small print']], '300');
    const pages = h('input', { class: 'input', type: 'text', placeholder: 'All pages' });
    const skip = h('input', { type: 'checkbox', checked: true });
    const txt = h('input', { type: 'checkbox', checked: false });
    return {
      body: h('div', { class: 'tool-options' },
        field('Language of the text', lang),
        field('Resolution', dpi),
        field('Pages', pages, 'Leave empty for all pages, or e.g. 1-3, 5.'),
        h('label', { class: 'field field-inline' }, skip, h('span', {}, 'Skip pages that already have text')),
        h('label', { class: 'field field-inline' }, txt, h('span', {}, 'Also save the recognised text as a .txt file')),
        h('p', { class: 'muted small' }, icon('cpu'), ' Recognition runs in this tab with Tesseract. The pages look exactly the same; an invisible text layer is added so you can search, select and copy. It takes a few seconds per page.')),
      read: () => ({ lang: lang.value, dpi: +dpi.value, pages: pages.value.trim(), skip: skip.checked, txt: txt.checked }),
    };
  },
  async run([file], opts, progress) {
    progress('Opening…', 0.01);
    const isPdf = /\.pdf$/i.test(file.name) || file.type === 'application/pdf';
    const img = isPdf ? null : await imageToPdf(file);
    const nativeWidth = img?.width || 0;
    const srcFile = isPdf ? file : new File([img.bytes], `${baseName(file.name)}.pdf`, { type: 'application/pdf' });
    const bytes = new Uint8Array(await srcFile.arrayBuffer());
    const view = await openPdfjs(bytes, askPassword(file));
    const doc = await loadForCopy(srcFile);
    const t0 = performance.now();
    try {
      const list = opts.pages ? [...new Set(parseRanges(opts.pages, view.numPages).flat())].sort((a, b) => a - b) : Array.from({ length: view.numPages }, (_, i) => i);

      let stage = 'Loading the OCR engine…';
      progress(stage, 0.02);
      let pageShare = 0, pageBase = 0;
      const worker = await getWorker(opts.lang, (m) => {
        if (m.status === 'recognizing text') progress(stage, pageBase + pageShare * (m.progress || 0));
        else if (/load|initializ/i.test(m.status || '')) progress(`Loading the OCR engine (${m.status})…`, 0.03);
      });

      const done = [], skipped = [], empty = [];
      const texts = [];
      let words = 0, confSum = 0, retried = 0;
      for (let n = 0; n < list.length; n++) {
        const i = list[n];
        pageBase = 0.05 + (0.9 * n) / list.length;
        pageShare = 0.9 / list.length;
        stage = `Reading page ${i + 1} (${n + 1} of ${list.length})…`;
        progress(stage, pageBase);
        const page = await view.getPage(i + 1);
        if (opts.skip && (await textLength(page)) > 20) { skipped.push(i); page.cleanup(); continue; }

        // Render upright (with the page's rotation), so the text reads normally for the engine.
        // A photo is read at its own pixel size (upscaling it only makes the letters blurrier).
        const vp1 = page.getViewport({ scale: 1 });
        let scale = nativeWidth ? nativeWidth / vp1.width : opts.dpi / 72;
        if (vp1.width * vp1.height * scale * scale > MAX_PIXELS) scale = Math.sqrt(MAX_PIXELS / (vp1.width * vp1.height));
        const recognizeAt = async (sc) => {
          const vp = page.getViewport({ scale: sc });
          const canvas = document.createElement('canvas');
          canvas.width = Math.ceil(vp.width);
          canvas.height = Math.ceil(vp.height);
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          await page.render({ canvasContext: ctx, canvas, viewport: vp, intent: 'print' }).promise;
          const res = (await worker.recognize(canvas, { pdfTitle: 'OCR text layer', pdfTextOnly: true }, { text: true, pdf: true, blocks: true })).data;
          canvas.width = canvas.height = 0;
          return res;
        };
        let data = await recognizeAt(scale);
        // Large print (headings, big scans, Arabic especially) is read better at a lower resolution:
        // when the engine isn't sure, try again at half the size and keep the better reading.
        // The engine reads best when lines are about 30–50 px tall; measure the lines it found.
        const heights = (data.blocks || []).flatMap((b) => (b.paragraphs || []).flatMap((p) => (p.lines || []).map((l) => l.bbox.y1 - l.bbox.y0))).sort((a, b) => a - b);
        const lineH = heights.length ? heights[heights.length >> 1] : 0;
        const smaller = lineH > 64 ? scale * (40 / lineH) : data.confidence < 75 ? scale / 2 : 0;
        if (smaller && data.confidence < 90 && vp1.width * smaller >= 300) {
          stage = `Reading page ${i + 1} again at a lower resolution…`;
          const alt = await recognizeAt(smaller);
          if (alt.confidence > data.confidence + 3) { data = alt; retried++; }
        }
        page.cleanup();
        const text = (data.text || '').trim();
        texts.push({ i, text });
        if (!text) { empty.push(i); continue; }
        for (const b of data.blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) for (const w of l.words || []) { words++; confSum += w.confidence || 0; }

        // Lay the engine's text-only page over the original page, matched to its visible box.
        const layer = await PDFDocument.load(new Uint8Array(data.pdf));
        const [emb] = await doc.embedPdf(layer, [0]);
        const target = doc.getPage(i);
        const box = target.getCropBox();
        const rot = ((target.getRotation().angle % 360) + 360) % 360;
        const W = box.width, H = box.height;
        const dispW = rot % 180 ? H : W;
        const s = dispW / emb.width;
        const [ox, oy] = { 0: [0, 0], 90: [W, 0], 180: [W, H], 270: [0, H] }[rot] || [0, 0];
        target.drawPage(emb, { x: box.x + ox, y: box.y + oy, xScale: s, yScale: s, rotate: degrees(rot) });
        done.push(i);
      }

      if (!done.length) {
        progress(skipped.length ? 'Every selected page already has text — nothing to recognise. Untick “Skip pages that already have text” to OCR them anyway.' : 'No text was found on the selected pages.', 1);
        return [];
      }
      progress('Writing the PDF…', 0.97);
      const base = baseName(file.name);
      const out = [{ name: `${base}_ocr.pdf`, data: await doc.save({ useObjectStreams: true, addDefaultPage: false }), type: 'application/pdf', note: `text layer on ${pageList(done)}` }];
      if (opts.txt) {
        const txt = texts.filter((t) => t.text).map((t) => `--- Page ${t.i + 1} ---\n${t.text}`).join('\n\n');
        out.push({ name: `${base}_ocr.txt`, data: new Blob([txt], { type: 'text/plain;charset=utf-8' }), type: 'text/plain', text: txt });
      }
      const secs = Math.round((performance.now() - t0) / 1000);
      const conf = words ? Math.round(confSum / words) : 0;
      out.summary = `Recognised ${words} word${words === 1 ? '' : 's'} on ${done.length} page${done.length === 1 ? '' : 's'} in ${secs} s. The pages look the same; the text can now be searched, selected and copied.`;
      out.details = [
        `Language: ${LANGS.find(([v]) => v === opts.lang)[1]} · ${opts.dpi} dpi`,
        ['Average confidence: ', `${conf}%`, ' ', icon(conf >= 80 ? 'check-circle-fill' : 'exclamation-triangle-fill', conf >= 80 ? 'text-ok' : 'text-warn'),
          conf < 80 ? ' — low; a sharper scan, a higher resolution or the right language may help' : ''],
        `Text layer added to ${pageList(done)}`,
      ];
      if (retried) out.details.push(`${retried} page${retried === 1 ? ' was' : 's were'} read better at a lower resolution (large print)`);
      if (skipped.length) out.details.push(`Skipped ${pageList(skipped)} (already had text)`);
      if (empty.length) out.details.push(`No text found on ${pageList(empty)}`);
      if (!isPdf) out.details.push('The image was placed on a page of the same proportions.');
      out.compare = isPdf;
      progress('Done — review the result before saving.', 1);
      return out;
    } finally { closePdfjs(view); }
  },
  zipName: (files) => `${baseName(files[0].name)}_ocr.zip`,
};

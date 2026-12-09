// PDF → JPG/PNG: render pages at a chosen resolution, or pull out the images embedded in the file.
import { h, baseName } from '../util.js';
import { pdfjsLib, openPdfjs, closePdfjs } from '../pdf/pdfjs.js';
import { field, select, parseRanges, askPassword } from './toolDialog.js';

const MAX_PIXELS = 40_000_000;
const toBlob = (canvas, type, q) => new Promise((res) => canvas.toBlob(res, type, q));

export const pdfToImagesTool = {
  title: 'PDF to images',
  accept: '.pdf,application/pdf',
  multiple: false,
  runLabel: 'Convert',
  options() {
    const mode = select([['render', 'Render each page as an image'], ['extract', 'Extract the images inside the PDF']], 'render');
    const fmt = select([['jpg', 'JPG (smaller)'], ['png', 'PNG (lossless)']], 'jpg');
    const dpi = select([['72', '72 dpi (screen)'], ['150', '150 dpi'], ['200', '200 dpi'], ['300', '300 dpi (print)']], '150');
    const quality = h('input', { class: 'input', type: 'range', min: 50, max: 100, value: 90 });
    const pages = h('input', { class: 'input', type: 'text', placeholder: 'All pages' });
    const fmtF = field('Format', fmt), dpiF = field('Resolution', dpi), qF = field('JPG quality', quality);
    const sync = () => { const r = mode.value === 'render'; fmtF.hidden = !r; dpiF.hidden = !r; qF.hidden = !r || fmt.value !== 'jpg'; };
    mode.addEventListener('change', sync);
    fmt.addEventListener('change', sync);
    sync();
    return {
      body: h('div', { class: 'tool-options' }, field('Mode', mode), fmtF, dpiF, qF, field('Pages', pages, 'Leave empty for all pages, or e.g. 1-3, 5.')),
      read: () => ({ mode: mode.value, fmt: fmt.value, dpi: +dpi.value, quality: +quality.value / 100, pages: pages.value.trim() }),
    };
  },
  async run([file], opts, progress) {
    progress('Opening…', 0.02);
    const doc = await openPdfjs(new Uint8Array(await file.arrayBuffer()), askPassword(file));
    try {
      const list = opts.pages ? [...new Set(parseRanges(opts.pages, doc.numPages).flat())] : Array.from({ length: doc.numPages }, (_, i) => i);
      return opts.mode === 'extract' ? await extractImages(doc, list, baseName(file.name), progress) : await renderPages(doc, list, baseName(file.name), opts, progress);
    } finally { closePdfjs(doc); }
  },
  zipName: (files) => `${baseName(files[0].name)}_images.zip`,
};

async function renderPages(doc, list, base, opts, progress) {
  const out = [];
  const type = opts.fmt === 'png' ? 'image/png' : 'image/jpeg';
  const pad = String(doc.numPages).length;
  for (let n = 0; n < list.length; n++) {
    const i = list[n];
    progress(`Rendering page ${i + 1} (${n + 1} of ${list.length})…`, n / list.length);
    const page = await doc.getPage(i + 1);
    let scale = opts.dpi / 72;
    const vp1 = page.getViewport({ scale: 1 });
    if (vp1.width * vp1.height * scale * scale > MAX_PIXELS) scale = Math.sqrt(MAX_PIXELS / (vp1.width * vp1.height));
    const vp = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(vp.width);
    canvas.height = Math.ceil(vp.height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; // JPG has no transparency; PNG gets a white page like a viewer shows
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, canvas, viewport: vp, intent: 'print' }).promise;
    const dpi = Math.round(scale * 72);
    out.push({ name: `${base}_page-${String(i + 1).padStart(pad, '0')}.${opts.fmt}`, data: await toBlob(canvas, type, opts.quality), note: `page ${i + 1}, ${dpi} dpi` });
    if (dpi < opts.dpi) out.capped = true;
    page.cleanup();
    canvas.width = canvas.height = 0;
  }
  progress('Done — review the result before saving.', 1);
  out.summary = `Rendered ${out.length} page${out.length > 1 ? 's' : ''} of ${doc.numPages} as ${opts.fmt.toUpperCase()} at ${opts.dpi} dpi.`;
  out.details = [opts.fmt === 'jpg' ? `JPG quality ${Math.round(opts.quality * 100)}%` : 'PNG (lossless)'];
  if (out.capped) out.details.push('Very large pages were rendered at a lower resolution (40 megapixel limit per image)');
  return out;
}

/** Resolve a pdf.js image object (page-local or shared). */
function getObj(page, id) {
  const store = id.startsWith('g_') ? page.commonObjs : page.objs;
  return new Promise((res) => {
    try { store.get(id, res); } catch { res(null); }
    setTimeout(() => res(null), 5000);
  });
}

/** Draw a decoded pdf.js image to a canvas (ImageBitmap, or raw pixels in one of pdf.js' kinds). */
export function imageToCanvas(img) {
  const canvas = document.createElement('canvas');
  canvas.width = img.width;
  canvas.height = img.height;
  const ctx = canvas.getContext('2d');
  if (img.bitmap) { ctx.drawImage(img.bitmap, 0, 0); return canvas; }
  if (!img.data) return null;
  const out = ctx.createImageData(img.width, img.height);
  const d = out.data, s = img.data, n = img.width * img.height;
  if (img.kind === pdfjsLib.ImageKind.RGBA_32BPP) d.set(s.subarray(0, n * 4));
  else if (img.kind === pdfjsLib.ImageKind.RGB_24BPP) {
    for (let p = 0, q = 0; p < n; p++, q += 3) { d[p * 4] = s[q]; d[p * 4 + 1] = s[q + 1]; d[p * 4 + 2] = s[q + 2]; d[p * 4 + 3] = 255; }
  } else if (img.kind === pdfjsLib.ImageKind.GRAYSCALE_1BPP) {
    const rowBytes = (img.width + 7) >> 3;
    for (let y = 0; y < img.height; y++) {
      for (let x = 0; x < img.width; x++) {
        const v = (s[y * rowBytes + (x >> 3)] >> (7 - (x & 7))) & 1 ? 255 : 0;
        const o = (y * img.width + x) * 4;
        d[o] = d[o + 1] = d[o + 2] = v; d[o + 3] = 255;
      }
    }
  } else return null;
  ctx.putImageData(out, 0, 0);
  return canvas;
}

async function extractImages(doc, list, base, progress) {
  const out = [];
  const seen = new Set();
  const OPS = pdfjsLib.OPS;
  for (let n = 0; n < list.length; n++) {
    const i = list[n];
    progress(`Looking for images on page ${i + 1}…`, n / list.length);
    const page = await doc.getPage(i + 1);
    const ops = await page.getOperatorList();
    let k = 0;
    for (let j = 0; j < ops.fnArray.length; j++) {
      if (ops.fnArray[j] !== OPS.paintImageXObject && ops.fnArray[j] !== OPS.paintImageXObjectRepeat) continue;
      const id = ops.argsArray[j][0];
      if (typeof id !== 'string' || seen.has(id)) continue;
      seen.add(id);
      const img = await getObj(page, id);
      if (!img || img.width < 16 || img.height < 16) continue; // skip tiny decorations
      const canvas = imageToCanvas(img);
      if (!canvas) continue;
      k++;
      out.push({ name: `${base}_page-${i + 1}_image-${k}.png`, data: await toBlob(canvas, 'image/png'), note: `from page ${i + 1}` });
    }
    page.cleanup();
  }
  progress(out.length ? 'Done — review the result before saving.' : 'This PDF has no embedded images on those pages.', 1);
  out.summary = `Found ${out.length} embedded image${out.length === 1 ? '' : 's'} on ${list.length} page${list.length === 1 ? '' : 's'}.`;
  out.details = ['Saved at their original resolution as PNG; images smaller than 16 px and repeats are skipped'];
  return out;
}

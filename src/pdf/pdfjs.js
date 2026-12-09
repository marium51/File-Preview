// pdf.js setup shared by the editor and the tools. All assets (worker, CMaps, fonts, wasm)
// are served from this site, so nothing is fetched from anywhere else.
import * as pdfjsLib from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

const assetUrl = (p) => new URL(`pdfjs/${p}`, document.baseURI).href;
export const DOC_OPTS = {
  cMapUrl: assetUrl('cmaps/'),
  cMapPacked: true,
  standardFontDataUrl: assetUrl('standard_fonts/'),
  wasmUrl: assetUrl('wasm/'),
  iccUrl: assetUrl('iccs/'),
  isEvalSupported: false,
  enableXfa: false,
  fontExtraProperties: true, // keep font files + names so edited text can reuse the original font
};

export { pdfjsLib };

/** Open PDF bytes with pdf.js, asking for a password if needed (`askPassword(reason)` → string | null). */
export async function openPdfjs(bytes, askPassword) {
  const task = pdfjsLib.getDocument({ ...DOC_OPTS, data: bytes.slice() });
  if (askPassword) {
    task.onPassword = async (update, reason) => {
      const pw = await askPassword(reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD);
      if (pw == null) task.destroy(); else update(pw);
    };
  }
  return task.promise;
}

/** Close a pdf.js document (pdf.js 6 closes through its loading task). */
export function closePdfjs(doc) {
  try { (typeof doc.destroy === 'function' ? doc.destroy() : doc.loadingTask?.destroy())?.catch?.(() => {}); } catch { /* already closed */ }
}

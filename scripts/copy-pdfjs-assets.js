// Copies runtime assets into public/ so they are served locally — no CDN, no external requests:
//  - pdf.js CMaps, standard fonts, wasm decoders and ICC profiles  → public/pdfjs
//  - the OCR engine (tesseract.js worker + wasm core) and language data → public/ocr
import { cpSync, mkdirSync, copyFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pkgDir = (name) => dirname(require.resolve(`${name}/package.json`));

const pdfjs = pkgDir('pdfjs-dist');
const pdfDest = join(process.cwd(), 'public', 'pdfjs');
mkdirSync(pdfDest, { recursive: true });
for (const dir of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
  cpSync(join(pdfjs, dir), join(pdfDest, dir), { recursive: true });
}
console.log('pdf.js assets copied to public/pdfjs');

// OCR: only the LSTM engine is used, so only the two LSTM builds of the core are copied
// (SIMD and a fallback for browsers without SIMD). Languages: English and Arabic ("best_int" models).
const ocrDest = join(process.cwd(), 'public', 'ocr');
mkdirSync(join(ocrDest, 'core'), { recursive: true });
mkdirSync(join(ocrDest, 'lang'), { recursive: true });
try {
  copyFileSync(join(pkgDir('tesseract.js'), 'dist', 'worker.min.js'), join(ocrDest, 'worker.min.js'));
  for (const f of ['tesseract-core-simd-lstm.wasm.js', 'tesseract-core-lstm.wasm.js']) {
    copyFileSync(join(pkgDir('tesseract.js-core'), f), join(ocrDest, 'core', f));
  }
  for (const lang of ['eng', 'ara']) {
    const src = join(pkgDir(`@tesseract.js-data/${lang}`), '4.0.0_best_int', `${lang}.traineddata.gz`);
    if (existsSync(src)) copyFileSync(src, join(ocrDest, 'lang', `${lang}.traineddata.gz`));
  }
  console.log('OCR engine and language data copied to public/ocr');
} catch (e) {
  console.warn(`OCR assets not copied (${e.message}). OCR will be unavailable until "npm install" completes.`);
}

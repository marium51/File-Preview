import { pdfjsLib, DOC_OPTS } from './pdfjs.js';
import './textlayer.css';
import {
  h, $$, uid, clamp, debounce, toast, modal, confirmDialog, promptDialog, pickFiles, saveBlob,
  downloadBlob, isTypingTarget, baseName, formatBytes, normalizeImage, isTiff, imageFilePages, icon,
} from '../util.js';
import { renderAnnot, bbox, moveBy, resizeTo, rotateCW, simplify, drawAnnotsToCanvas, inkPath, FONTS, showsCover } from './annots.js';
import { buildPdf, readFormFields, imagesToPdfBytes, readMetadata, tryLoadLib, cleanedPageBytes } from './build.js';
import { registerPdfFont, getPdfFont, usesPdfFont, baselineFactor, baselineOf, isRtl, COMPLEX_RE, alignX } from './fonts.js';
import { createSignature } from './signature.js';

const SAVE_TYPES = [{ description: 'PDF document', accept: { 'application/pdf': ['.pdf'] } }];
const IMG_RE = /^image\//;
const isImg = (f) => IMG_RE.test(f.type || '') || isTiff(f);
const MAX_CANVAS_PIXELS = 16_000_000;
const THUMB_W = 132;

const TOOLS = [
  { id: 'select', icon: 'cursor', label: 'Select / move', key: 'v' },
  { id: 'edittext', icon: 'input-cursor-text', label: 'Edit existing page text', key: 'e' },
  { id: 'text', icon: 'fonts', label: 'Add text', key: 't' },
  { id: 'highlight', icon: 'highlighter', label: 'Highlight area (or select text, then choose Highlight)', key: 'h' },
  { id: 'ink', icon: 'pencil', label: 'Freehand draw', key: 'd' },
  { id: 'rect', icon: 'square', label: 'Rectangle', key: 'r' },
  { id: 'ellipse', icon: 'circle', label: 'Ellipse', key: 'o' },
  { id: 'line', icon: 'slash-lg', label: 'Line', key: 'l' },
  { id: 'arrow', icon: 'arrow-up-right', label: 'Arrow', key: 'a' },
  { id: 'whiteout', icon: 'eraser', label: 'Whiteout (cover content)', key: 'w' },
  { id: 'redact', icon: 'eye-slash-fill', label: 'Redact (permanently delete what is under the box)', key: 'x' },
  { id: 'signature', icon: 'pen', label: 'Signature', key: 's' },
  { id: 'image', icon: 'image', label: 'Insert image', key: 'i' },
];

/** Does the file's trailer name an /Encrypt dictionary? (checks the start and end, where trailers live) */
function hasEncryptEntry(bytes) {
  const dec = new TextDecoder('latin1');
  const re = /\/Encrypt\s*(\d+\s+\d+\s+R|<<)/;
  return re.test(dec.decode(bytes.subarray(Math.max(0, bytes.length - 65536)))) || re.test(dec.decode(bytes.subarray(0, 65536)));
}

const SWATCHES = ['#111111', '#e53935', '#fb8c00', '#fdd835', '#43a047', '#1e88e5', '#8e24aa', '#ffffff'];

export async function createPdfEditor(container, { files = [], handle = null, name, setTitle, startTool = null }) {
  /* ================= state ================= */
  const st = {
    sources: [],            // { id, bytes, doc, name, size, encrypted }
    pages: [],              // { id, src, index, rot, origRot, w, h, baseW?, baseH?, annots: [] }
    formEdits: new Map(),   // `${src}::${field}` -> value
    formFields: [],         // [{ src, fields }]
    meta: {},
    zoom: 'fit-width',      // number | 'fit-width' | 'fit-page'
    scale: 1,
    tool: 'select',
    pending: null,          // image waiting to be placed
    sel: null,              // { pid, aid }
    selPages: new Set(),
    current: 0,
    guides: true,           // show where an edited line originally started and how it was aligned
    grid: false,            // alignment grid over the pages
    undo: [],
    redo: [],
    dirty: false,
    fileName: name || files.find((f) => /\.pdf$/i.test(f.name))?.name || 'document.pdf',
    handle,
    props: {
      text: { color: '#111111', size: 14, font: 'Helvetica', bold: false },
      highlight: { color: '#ffeb3b', opacity: 0.45, style: 'highlight' },
      rect: { color: '#e53935', width: 2, fill: null, opacity: 1 },
      ellipse: { color: '#e53935', width: 2, fill: null, opacity: 1 },
      line: { color: '#e53935', width: 2, opacity: 1 },
      arrow: { color: '#e53935', width: 2, opacity: 1 },
      ink: { color: '#1e88e5', width: 2, opacity: 1 },
      whiteout: { color: '#ffffff' },
      redact: { color: '#000000' },
    },
  };
  if (!/\.pdf$/i.test(st.fileName)) st.fileName = `${baseName(st.fileName)}.pdf`;
  const allDocs = new Set();
  // pdf.js 6 closes a document through its loading task.
  const destroyDoc = (d) => { try { (typeof d.destroy === 'function' ? d.destroy() : d.loadingTask?.destroy())?.catch?.(() => {}); } catch { /* already closed */ } };
  const pageById = (id) => st.pages.find((p) => p.id === id);
  const pageIdx = (id) => st.pages.findIndex((p) => p.id === id);

  /* ================= sources ================= */
  async function loadSource(bytes, srcName) {
    let encrypted = false;
    let password = '';
    const size = bytes.byteLength;
    const task = pdfjsLib.getDocument({ ...DOC_OPTS, data: bytes.slice() });
    task.onPassword = async (update, reason) => {
      encrypted = true;
      const pw = await promptDialog(reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD ? 'Incorrect password — try again' : 'Password required', `“${srcName}” is password-protected`, '', 'password');
      if (pw == null) task.destroy(); else { password = pw; update(pw); }
    };
    let doc = await task.promise;
    // Encrypted (with a password, or only with restrictions): decrypt in the tab so saving keeps real
    // text, fonts and vectors. Only if that fails are pages flattened to images on save.
    let decrypted = null;
    if (encrypted || hasEncryptEntry(bytes)) {
      try {
        const { loadDecrypted } = await import('./crypto.js');
        const res = await loadDecrypted(bytes, (wrong) => (wrong ? null : password));
        if (res.encryption) {
          const plain = await res.doc.save({ useObjectStreams: false, addDefaultPage: false, updateFieldAppearances: false });
          const plainDoc = await pdfjsLib.getDocument({ ...DOC_OPTS, data: plain.slice() }).promise;
          destroyDoc(doc);
          doc = plainDoc;
          bytes = plain;
          decrypted = res.encryption.method;
          encrypted = false;
        }
      } catch (e) { console.warn('Could not decrypt; pages will be rasterized on save:', e); }
    }
    // Text drawn with fonts that don't record which letters they draw can't be read, searched or
    // edited. Offer to recognise those letters (offline) and write the missing text maps.
    let recognised = null;
    if (!encrypted) {
      const fixed = await recoverLetters(bytes, doc, srcName);
      if (fixed) { destroyDoc(doc); ({ bytes, doc, recognised } = fixed); }
    }
    allDocs.add(doc);
    const src = { id: uid('s'), bytes, doc, name: srcName, size, encrypted, decrypted, recognised };
    st.sources.push(src);
    const sIdx = st.sources.length - 1;
    const pages = await Promise.all(Array.from({ length: doc.numPages }, (_, i) => doc.getPage(i + 1)));
    const newPages = pages.map((pg, i) => {
      const vp = pg.getViewport({ scale: 1 });
      return { id: uid('p'), src: sIdx, index: i, rot: pg.rotate, origRot: pg.rotate, w: vp.width, h: vp.height, annots: [] };
    });
    readFormFields(bytes).then((fields) => {
      if (fields.length) { st.formFields.push({ src: sIdx, srcId: src.id, fields }); renderFormPanel(); }
    });
    return newPages;
  }

  /** Share of a few pages' text that is control or private-use characters (letters without a text map). */
  async function unreadableShare(doc) {
    let bad = 0, all = 0;
    for (let i = 1; i <= Math.min(3, doc.numPages); i++) {
      try {
        const pg = await doc.getPage(i);
        for (const it of (await pg.getTextContent()).items) {
          const s = (it.str || '').replace(/\s+/g, '');
          all += s.length;
          bad += (s.match(/[\u0000-\u001F-�]/g) || []).length;
        }
      } catch { /* skip page */ }
    }
    return all >= 8 ? bad / all : 0;
  }

  /** Ask, then recognise unmapped letters. Returns { bytes, doc, recognised } or null (nothing changed). */
  async function recoverLetters(bytes, doc, srcName) {
    if ((await unreadableShare(doc)) < 0.3) return null;
    const lib = await tryLoadLib(bytes);
    if (!lib) return null;
    const { findUnmappedFonts, recogniseFontLetters } = await import('./recoverText.js');
    const fonts = findUnmappedFonts(lib);
    if (!fonts.size) return null;
    const ok = await modal({
      title: 'This PDF’s text can’t be read',
      body: h('div', {},
        h('p', {}, `“${srcName}” draws its text with ${fonts.size === 1 ? 'a font that doesn’t' : `${fonts.size} fonts that don’t`} record which letters ${fonts.size === 1 ? 'it draws' : 'they draw'}, so the text can’t be edited, searched or copied.`),
        h('p', {}, 'DocDesk can recognise the letters (OCR, in this tab — nothing is uploaded) and add the missing text map. The pages look exactly the same.')),
      actions: [{ label: 'Not now', value: false }, { label: 'Recognise letters', value: true, primary: true }],
    });
    if (!ok) return null;
    const status = h('p', {}, 'Loading the OCR engine…');
    const bar = h('progress', { max: 1, value: 0, style: 'width:100%' });
    let closeProgress = () => {};
    modal({ title: 'Recognising letters…', body: h('div', {}, status, bar), actions: [], onOpen: (_dlg, close) => { closeProgress = close; } });
    try {
      const res = await recogniseFontLetters(lib, doc, fonts, { progress: (msg, f) => { status.textContent = msg; bar.value = f; } });
      if (!res.mapped) { toast('No letters could be recognised in this PDF', 'warn', 5000); return null; }
      const out = await lib.save({ useObjectStreams: false, addDefaultPage: false, updateFieldAppearances: false });
      const newDoc = await pdfjsLib.getDocument({ ...DOC_OPTS, data: out.slice() }).promise;
      toast(`Recognised ${res.mapped} of ${res.glyphs} letters${res.unsure ? ` (${res.unsure} uncertain)` : ''} — check the text you edit`, 'success', 6000);
      return { bytes: out, doc: newDoc, recognised: res };
    } catch (e) {
      console.warn('Letter recognition failed:', e);
      toast('Could not recognise the letters of this PDF', 'error', 5000);
      return null;
    } finally { closeProgress(null); }
  }

  async function filesToPages(list) {
    const out = [];
    const images = list.filter((f) => isImg(f));
    for (const f of list) {
      if (/\.pdf$/i.test(f.name) || f.type === 'application/pdf') {
        out.push(...(await loadSource(new Uint8Array(await f.arrayBuffer()), f.name)));
      }
    }
    if (images.length) {
      const norm = (await Promise.all(images.map(imageFilePages))).flat();
      const bytes = await imagesToPdfBytes(norm);
      out.push(...(await loadSource(bytes, images.length === 1 ? images[0].name : `${images.length} images`)));
    }
    return out;
  }

  const pdfPageCache = new Map();
  function getPdfPage(p) {
    const src = st.sources[p.src];
    const key = `${src.id}:${p.index}`;
    if (!pdfPageCache.has(key)) pdfPageCache.set(key, src.doc.getPage(p.index + 1));
    return pdfPageCache.get(key);
  }
  const renderKey = (p) => `${p.src >= 0 ? st.sources[p.src].id : `blank${Math.round(p.w)}x${Math.round(p.h)}`}:${p.index}:${p.rot}`;

  /* ---- pages with edited text are shown with the original text really deleted ----
     (the same removal that happens on save), so new text sits on the true page
     background — watermarks, images and colours stay visible, no patch needed. */
  const libCache = new Map();   // source id -> Promise<pdf-lib doc | null>
  const cleanCache = new Map(); // page id -> { sig, promise }
  const textEdits = (p) => p.annots.filter((a) => a.type === 'text' && a.cover);
  // Everything that changes how the page preview looks: what is deleted, and the new text drawn with the page's fonts.
  const EDIT_KEYS = ['x', 'y', 'size', 'color', 'font', 'bold', 'italic', 'pageFont', 'pdfFont', 'baseline', 'rtl', 'align', 'anchor'];
  // While typing, the preview follows the live text (debounced) so the real font is shown as you type.
  const shownText = (a) => a.liveText ?? a.text;
  const editSig = (p) => (p.src < 0 ? '' : textEdits(p).map((a) => JSON.stringify([a.id, a.cover.x, a.cover.y, a.cover.w, a.cover.h, shownText(a), ...EDIT_KEYS.map((k) => a[k])])).join('|'));
  function getLib(srcIdx) {
    const s = st.sources[srcIdx];
    if (!libCache.has(s.id)) libCache.set(s.id, tryLoadLib(s.bytes));
    return libCache.get(s.id);
  }
  function cleanPage(p) {
    const sig = editSig(p);
    if (!sig) return null;
    const old = cleanCache.get(p.id);
    if (old?.sig === sig && old.rot === p.rot) return old.promise;
    const edits = textEdits(p).map((a) => ({ id: a.id, type: 'text', cover: { ...a.cover }, text: shownText(a), original: a.original, w: a.w, ...Object.fromEntries(EDIT_KEYS.map((k) => [k, a[k]])) }));
    const fail = () => ({ page: null, status: new Map(edits.map((a) => [a.id, { status: 'covered', fonts: [] }])) });
    const promise = (async () => {
      const lib = await getLib(p.src);
      if (!lib) return fail();
      const { bytes, res } = await cleanedPageBytes(lib, p.index, p.rot, edits);
      const doc = await pdfjsLib.getDocument({ ...DOC_OPTS, data: bytes }).promise;
      allDocs.add(doc);
      return { doc, page: await doc.getPage(1), status: new Map(edits.map((a, k) => [a.id, res[k]])) };
    })().catch((e) => { console.warn('Preview of deleted text failed', e); return fail(); });
    if (old) old.promise.then((r) => r.doc && setTimeout(() => { allDocs.delete(r.doc); destroyDoc(r.doc); }, 4000));
    cleanCache.set(p.id, { sig, rot: p.rot, promise });
    return promise;
  }
  /** The pdf.js page to draw: the cleaned copy when the page has text edits. */
  async function displayPage(p) {
    const c = cleanPage(p);
    if (c) {
      const clean = await c;
      return { page: clean.page || (await getPdfPage(p)), clean };
    }
    return { page: await getPdfPage(p), clean: null };
  }
  /** Record per edit whether its original text could be deleted (else it keeps a background patch). */
  function applyRemoval(p, clean) {
    let changed = false;
    for (const a of textEdits(p)) {
      const r = clean.status.get(a.id);
      if (!r) continue;
      if (a.removal !== r.status) { a.removal = r.status; changed = true; }
      // Snap the original line's box (alignment anchor + guides) to where its glyphs really were.
      if (!a.anchorExact && a.anchor && r.dispX0 != null && r.dispX1 > r.dispX0) {
        const w = r.dispX1 - r.dispX0, dx = r.dispX0 - (a.orig?.x ?? a.anchor.x);
        a.anchor = { x: a.anchor.x + dx, w };
        if (a.orig) a.orig = { ...a.orig, x: r.dispX0, w };
        a.anchorExact = true;
        changed = true;
      }
      const inPage = !!r.inPage;
      if (a.inPage !== inPage || a.complete !== r.complete) { a.inPage = inPage; a.complete = r.complete; changed = true; }
      // True width of the saved text: the box is placed from it (alignment) and the DOM copy is fitted to it.
      const pw = r.width ?? null;
      if (a.pw !== pw) { a.pw = pw; changed = true; }
      if (!!a.overflow !== !!r.overflow) { a.overflow = !!r.overflow; changed = true; }
      // Moved along by a longer edit before it on the same line.
      if ((a.pushDx || 0) !== (r.shift || 0)) { a.pushDx = r.shift || 0; changed = true; }
      // Adopt the exact fill colour from the PDF (the canvas sample is only an estimate).
      if (a.autoColor && r.color) {
        const hex = '#' + r.color.map((v) => Math.round(clamp(v, 0, 1) * 255).toString(16).padStart(2, '0')).join('');
        const wasPristine = isPristine(a);
        delete a.autoColor;
        if (hex !== a.color) { a.color = hex; changed = true; }
        if (wasPristine) a.style0 = styleKey(a);
      }
    }
    if (changed) {
      renderAnnots(p.id);
      invalidateThumb(p.id);
      if (st.sel?.pid === p.id) renderProps();
    }
  }

  /* ================= DOM skeleton ================= */
  const toolBtns = {};
  const toolGroup = h('div', { class: 'tb-group tools', role: 'toolbar', 'aria-label': 'Annotation tools' },
    TOOLS.map((t) => (toolBtns[t.id] = h('button', {
      class: 'tb-btn tool', title: `${t.label} (${t.key.toUpperCase()})`, 'aria-label': t.label,
      onclick: () => setTool(t.id),
    }, icon(t.icon)))));

  const undoBtn = h('button', { class: 'tb-btn', title: 'Undo (Ctrl+Z)', 'aria-label': 'Undo', onclick: () => undo() }, icon('arrow-counterclockwise'));
  const redoBtn = h('button', { class: 'tb-btn', title: 'Redo (Ctrl+Y)', 'aria-label': 'Redo', onclick: () => redo() }, icon('arrow-clockwise'));
  const zoomSel = h('select', { class: 'tb-select', 'aria-label': 'Zoom', onchange: (e) => setZoom(e.target.value === 'fit-width' || e.target.value === 'fit-page' ? e.target.value : +e.target.value) },
    h('option', { value: 'fit-width' }, 'Fit width'), h('option', { value: 'fit-page' }, 'Fit page'),
    [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4].map((z) => h('option', { value: z }, `${Math.round(z * 100)}%`)),
    h('option', { value: 'custom', hidden: true }, ''));
  const pageInput = h('input', { class: 'input input-sm page-input', type: 'number', min: 1, value: 1, 'aria-label': 'Page number',
    onchange: (e) => { const i = clamp(+e.target.value - 1, 0, st.pages.length - 1); scrollToPage(st.pages[i].id); } });
  const pageCount = h('span', { class: 'muted small' });

  const menu = (label, items) => {
    const wrap = h('div', { class: 'menu-wrap' });
    wrap.append(
      h('button', { class: 'btn', onclick: (e) => { e.stopPropagation(); $$('.menu-wrap.open').forEach((m) => m !== wrap && m.classList.remove('open')); wrap.classList.toggle('open'); } }, label, icon('chevron-down', 'bi-sm')),
      h('div', { class: 'menu' }, items.map((it) => (it === '-' ? h('div', { class: 'menu-sep' }) : h('button', { class: 'menu-item', onclick: () => { wrap.classList.remove('open'); it[1](); } }, it[0])))));
    return wrap;
  };
  const closeMenus = () => $$('.menu-wrap.open').forEach((m) => m.classList.remove('open'));
  document.addEventListener('click', closeMenus);

  const toolbar = h('div', { class: 'toolbar pdf-toolbar' },
    h('div', { class: 'tb-group' },
      h('button', { class: 'tb-btn', title: 'Toggle sidebar', 'aria-label': 'Toggle sidebar', onclick: () => root.classList.toggle('no-sidebar') }, icon('layout-sidebar')),
      undoBtn, redoBtn, h('span', { class: 'tb-sep' })),
    toolGroup,
    h('div', { class: 'tb-group' },
      h('button', { class: 'tb-btn', title: 'Zoom out (Ctrl -)', 'aria-label': 'Zoom out', onclick: () => zoomStep(-1) }, icon('zoom-out')),
      zoomSel,
      h('button', { class: 'tb-btn', title: 'Zoom in (Ctrl +)', 'aria-label': 'Zoom in', onclick: () => zoomStep(1) }, icon('zoom-in')),
      h('span', { class: 'tb-sep' }),
      pageInput, pageCount),
    h('div', { class: 'tb-group' },
      menu('Pages', [
        [[icon('arrow-clockwise'), ' Rotate current page right'], () => rotatePages([curPage().id], 1)],
        [[icon('arrow-counterclockwise'), ' Rotate current page left'], () => rotatePages([curPage().id], -1)],
        [[icon('arrow-repeat'), ' Rotate all pages right'], () => rotatePages(st.pages.map((p) => p.id), 1)],
        ['Duplicate current page', () => duplicatePages([curPage().id])],
        ['Delete current page', () => deletePages([curPage().id])],
        '-',
        ['Insert blank page after current', () => insertBlank()],
        ['Add PDF / images (merge)…', () => addFilesDialog()],
        ['Document properties / metadata…', () => { showSide('info'); renderInfo(); }],
        '-',
        ['Extract selected pages…', () => extractPages()],
        ['Select all pages', () => { st.selPages = new Set(st.pages.map((p) => p.id)); updateThumbSelection(); }],
        ['Clear page selection', () => { st.selPages.clear(); updateThumbSelection(); }],
      ]),
      h('button', { class: 'btn btn-primary', title: 'Save (Ctrl+S)', onclick: () => quickSave() }, 'Save'),
      menu('Export', [
        ['Export PDF with options…', () => exportDialog()],
        ['Save as…', () => quickSave(true)],
        ['Export current page as PNG', () => exportPng()],
        ['Print', () => printPdf()],
      ])));

  const propsBar = h('div', { class: 'propsbar' });

  // Sidebar
  const sideTabs = {};
  const sidePanels = {
    pages: h('div', { class: 'side-panel thumbs', role: 'list' }),
    outline: h('div', { class: 'side-panel outline' }),
    search: h('div', { class: 'side-panel search' }),
    form: h('div', { class: 'side-panel form' }),
    info: h('div', { class: 'side-panel info' }),
  };
  const sideLabels = { pages: ['files', 'Pages'], outline: ['list-nested', 'Outline'], search: ['search', 'Search'], form: ['ui-checks', 'Form'], info: ['info-circle', 'Info'] };
  const sideBody = h('div', { class: 'side-body' });
  const sidebar = h('aside', { class: 'pdf-sidebar' },
    h('div', { class: 'side-tabs', role: 'tablist' }, Object.keys(sidePanels).map((k) => (sideTabs[k] = h('button', {
      class: 'side-tab', role: 'tab', title: sideLabels[k][1], onclick: () => showSide(k),
    }, icon(sideLabels[k][0]), h('small', {}, sideLabels[k][1]))))),
    sideBody);
  let sideTab = 'pages';
  function showSide(k) {
    sideTab = k;
    root.classList.remove('no-sidebar');
    for (const [key, b] of Object.entries(sideTabs)) b.classList.toggle('active', key === k);
    sideBody.replaceChildren(sidePanels[k]);
    if (k === 'search') sidePanels.search.querySelector('input')?.focus();
    if (k === 'pages') thumbObserveAll();
  }

  const pagesEl = h('div', { class: 'pdf-pages' });
  const viewer = h('main', { class: 'pdf-viewer', tabindex: '-1' }, pagesEl);
  const statusEl = h('div', { class: 'statusbar' });
  const selPopup = h('div', { class: 'sel-popup', hidden: true },
    h('button', { onclick: () => markSelection('highlight') }, icon('highlighter'), ' Highlight'),
    h('button', { onclick: () => markSelection('underline') }, icon('type-underline'), ' Underline'),
    h('button', { onclick: () => markSelection('strike') }, icon('type-strikethrough'), ' Strike'),
    h('button', { onclick: () => { navigator.clipboard?.writeText(getSelection().toString()); hideSelPopup(); toast('Copied'); } }, icon('copy'), ' Copy'));
  const root = h('div', { class: 'pdf-editor' }, toolbar, propsBar, h('div', { class: 'pdf-body' }, sidebar, viewer, selPopup), statusEl);
  if (window.innerWidth < 800) root.classList.add('no-sidebar');
  container.replaceChildren(root);

  /* ================= load initial files ================= */
  const loading = h('div', { class: 'loading' }, h('div', { class: 'spinner' }), 'Loading document…');
  pagesEl.append(loading);
  try {
    st.pages = await filesToPages(files);
    if (!st.pages.length) throw new Error('No pages found');
  } catch (e) {
    document.removeEventListener('click', closeMenus);
    for (const d of allDocs) destroyDoc(d);
    throw e;
  }
  loading.remove();
  if (st.sources[0]) {
    let i = {};
    try { i = (await st.sources[0].doc.getMetadata()).info || {}; } catch { /* no info */ }
    st.info = i;
    const pdfDate = (d) => {
      const m = /D:(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?/.exec(d || '');
      return m ? new Date(+m[1], (+m[2] || 1) - 1, +m[3] || 1, +m[4] || 0, +m[5] || 0, +m[6] || 0) : null;
    };
    st.meta = (await readMetadata(st.sources[0].bytes)) || {
      // Fallback (e.g. encrypted file) using what pdf.js could read.
      title: i.Title || '', author: i.Author || '', subject: i.Subject || '', keywords: i.Keywords || '',
      creator: i.Creator || '', producer: i.Producer || '', creationDate: pdfDate(i.CreationDate), modDate: pdfDate(i.ModDate),
      language: i.Language || '', custom: Object.entries(i.Custom || {}).map(([key, value]) => ({ key, value: String(value?.name ?? value) })),
      origCustomKeys: [], autoModDate: true,
    };
  } else {
    st.meta = { title: '', author: '', subject: '', keywords: '', creator: '', producer: '', creationDate: new Date(), modDate: null, language: '', custom: [], origCustomKeys: [], autoModDate: true };
  }

  /* ================= page rendering ================= */
  const pageEls = new Map(); // id -> { el, canvasWrap, textDiv, linkDiv, annotLayer, key, task, tl }
  const visible = new Set();
  const io = new IntersectionObserver((entries) => {
    for (const en of entries) {
      const id = en.target.dataset.id;
      if (en.isIntersecting) { visible.add(id); renderPage(id); } else { visible.delete(id); freePage(id); }
    }
  }, { root: viewer, rootMargin: '800px 0px' });

  function makePageEl(p) {
    const canvasWrap = h('div', { class: 'page-canvas' });
    const textDiv = h('div', { class: 'textLayer' });
    const linkDiv = h('div', { class: 'link-layer' });
    const annotLayer = h('div', { class: 'annot-layer', dataset: { id: p.id } });
    const el = h('div', { class: 'pdf-page', dataset: { id: p.id } }, canvasWrap, textDiv, linkDiv, annotLayer, h('div', { class: 'page-num' }));
    annotLayer.addEventListener('pointerdown', onLayerDown);
    annotLayer.addEventListener('dblclick', onLayerDblClick);
    textDiv.addEventListener('mousedown', () => { if (st.tool === 'select') textDiv.classList.add('selecting'); });
    textDiv.addEventListener('click', (e) => { if (st.tool === 'edittext') editPageText(e, p.id); });
    const pe = { el, canvasWrap, textDiv, linkDiv, annotLayer, key: null, task: null, tl: null };
    pageEls.set(p.id, pe);
    io.observe(el);
    return pe;
  }

  /** Sync DOM order/sizes with st.pages, reusing existing page elements. */
  function layoutPages() {
    const ids = new Set(st.pages.map((p) => p.id));
    for (const [id, pe] of pageEls) if (!ids.has(id)) { io.unobserve(pe.el); pe.task?.cancel(); pe.el.remove(); pageEls.delete(id); visible.delete(id); }
    const frag = document.createDocumentFragment();
    st.pages.forEach((p, i) => {
      const pe = pageEls.get(p.id) || makePageEl(p);
      Object.assign(pe.el.style, { width: `${Math.floor(p.w * st.scale)}px`, height: `${Math.floor(p.h * st.scale)}px` });
      pe.el.style.setProperty('--scale-factor', st.scale);
      pe.el.querySelector('.page-num').textContent = `${i + 1}`;
      frag.append(pe.el);
    });
    pagesEl.replaceChildren(frag);
    pageCount.textContent = `/ ${st.pages.length}`;
    pageInput.max = st.pages.length;
    for (const p of st.pages) renderAnnots(p.id);
    for (const id of visible) renderPage(id);
  }

  function freePage(id) {
    const pe = pageEls.get(id);
    if (!pe || !pe.key) return;
    pe.task?.cancel();
    pe.tl?.cancel();
    pe.canvasWrap.replaceChildren();
    pe.textDiv.replaceChildren();
    pe.linkDiv.replaceChildren();
    pe.key = null;
  }

  async function renderPage(id) {
    const p = pageById(id);
    const pe = pageEls.get(id);
    if (!p || !pe) return;
    const key = `${renderKey(p)}@${st.scale}#${editSig(p)}`;
    if (pe.key === key) return;
    pe.key = key;
    pe.task?.cancel();
    pe.tl?.cancel();
    const s = st.scale;
    const cssW = Math.floor(p.w * s), cssH = Math.floor(p.h * s);
    let ratio = window.devicePixelRatio || 1;
    if (cssW * cssH * ratio * ratio > MAX_CANVAS_PIXELS) ratio = Math.sqrt(MAX_CANVAS_PIXELS / (cssW * cssH));
    const canvas = h('canvas', { style: { width: `${cssW}px`, height: `${cssH}px` } });
    canvas.width = Math.floor(p.w * s * ratio);
    canvas.height = Math.floor(p.h * s * ratio);
    const ctx = canvas.getContext('2d');
    if (p.src < 0) {
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      pe.canvasWrap.replaceChildren(canvas);
      pe.textDiv.replaceChildren();
      pe.linkDiv.replaceChildren();
      return;
    }
    try {
      const { page, clean } = await displayPage(p);
      if (pe.key !== key) return;
      const vp = page.getViewport({ scale: s, rotation: p.rot });
      pe.task = page.render({ canvasContext: ctx, canvas, viewport: vp, transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : null });
      await pe.task.promise;
      if (pe.key !== key) return;
      pe.canvasWrap.replaceChildren(canvas);
      pe.page = page;
      pe.tc = null;
      if (clean) applyRemoval(p, clean);
      // Text layer (selection, copy, search highlights)
      pe.textDiv.replaceChildren();
      pe.tl = new pdfjsLib.TextLayer({ textContentSource: page.streamTextContent(), container: pe.textDiv, viewport: vp });
      await pe.tl.render();
      if (pe.key !== key) return;
      // Like pdf.js' viewer: an end-of-content block that stretches while selecting
      // stops the selection from jumping to the end of the page.
      pe.textDiv.append(h('div', { class: 'endOfContent' }));
      applySearchHighlight(pe);
      renderLinks(p, page, vp, pe);
    } catch (e) {
      if (e?.name !== 'RenderingCancelledException' && e?.name !== 'AbortException') console.error(e);
      if (pe.key === key) pe.key = null;
    }
  }

  async function renderLinks(p, page, vp, pe) {
    let annots = [];
    try { annots = await page.getAnnotations({ intent: 'display' }); } catch { return; }
    const links = annots.filter((a) => a.subtype === 'Link' && (a.url || a.dest));
    pe.linkDiv.replaceChildren(...links.map((a) => {
      const [x1, y1, x2, y2] = vp.convertToViewportRectangle(a.rect);
      const style = { left: `${Math.min(x1, x2)}px`, top: `${Math.min(y1, y2)}px`, width: `${Math.abs(x2 - x1)}px`, height: `${Math.abs(y2 - y1)}px` };
      if (a.url) return h('a', { href: a.url, target: '_blank', rel: 'noopener noreferrer', title: a.url, style });
      return h('a', { href: '#', title: 'Go to destination', style, onclick: (e) => { e.preventDefault(); goToDest(p.src, a.dest); } });
    }));
  }

  async function goToDest(srcIdx, dest) {
    try {
      const doc = st.sources[srcIdx].doc;
      const explicit = typeof dest === 'string' ? await doc.getDestination(dest) : dest;
      if (!explicit) return;
      const idx = typeof explicit[0] === 'number' ? explicit[0] : await doc.getPageIndex(explicit[0]);
      const target = st.pages.find((q) => q.src === srcIdx && q.index === idx);
      if (target) scrollToPage(target.id); else toast('That page was removed from this document.');
    } catch { /* ignore broken destination */ }
  }

  /* ================= zoom ================= */
  function computeScale() {
    if (typeof st.zoom === 'number') return st.zoom;
    const p = curPage() || st.pages[0];
    const availW = viewer.clientWidth - 64; // padding + room for a vertical scrollbar
    const availH = viewer.clientHeight - 32;
    const fw = availW / p.w;
    return clamp(st.zoom === 'fit-page' ? Math.min(fw, availH / p.h) : fw, 0.1, 6);
  }
  function setZoom(z, anchor) {
    st.zoom = z;
    const old = st.scale;
    const ns = computeScale();
    zoomSel.value = typeof z === 'number' && ![0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4].includes(z) ? 'custom' : String(z);
    if (zoomSel.value === 'custom') zoomSel.querySelector('option[value=custom]').textContent = `${Math.round(z * 100)}%`;
    if (Math.abs(ns - old) < 1e-4 && pagesEl.childElementCount) return;
    const ax = anchor ? anchor.x : viewer.clientWidth / 2;
    const ay = anchor ? anchor.y : 0;
    const fx = (viewer.scrollLeft + ax) / Math.max(1, viewer.scrollWidth);
    const fy = (viewer.scrollTop + ay) / Math.max(1, viewer.scrollHeight);
    st.scale = ns;
    applyGrid();
    layoutPages();
    viewer.scrollLeft = fx * viewer.scrollWidth - ax;
    viewer.scrollTop = fy * viewer.scrollHeight - ay;
    updateStatus();
  }
  function zoomStep(dir, anchor) {
    const steps = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5, 6];
    const cur = st.scale;
    const next = dir > 0 ? steps.find((s) => s > cur + 0.01) ?? 6 : [...steps].reverse().find((s) => s < cur - 0.01) ?? 0.25;
    setZoom(next, anchor);
  }
  viewer.addEventListener('wheel', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    const r = viewer.getBoundingClientRect();
    zoomStep(e.deltaY < 0 ? 1 : -1, { x: e.clientX - r.left, y: e.clientY - r.top });
  }, { passive: false });
  let wasNarrow = window.innerWidth < 800;
  const ro = new ResizeObserver(debounce(() => {
    const narrow = window.innerWidth < 800;
    if (narrow && !wasNarrow) root.classList.add('no-sidebar'); // sidebar would cover the page on phones
    wasNarrow = narrow;
    if (typeof st.zoom !== 'number') setZoom(st.zoom);
  }, 120));
  ro.observe(viewer);

  /* ================= navigation ================= */
  const curPage = () => st.pages[clamp(st.current, 0, st.pages.length - 1)];
  function scrollToPage(id, smooth = false) {
    const pe = pageEls.get(id);
    if (!pe) return;
    viewer.scrollTo({ top: pe.el.offsetTop - 12, behavior: smooth ? 'smooth' : 'auto' });
    st.current = pageIdx(id);
    updateCurrent();
  }
  let scrollRaf = 0;
  viewer.addEventListener('scroll', () => {
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      const mid = viewer.scrollTop + viewer.clientHeight * 0.35;
      let best = st.current;
      for (const id of visible) {
        const pe = pageEls.get(id);
        if (pe && pe.el.offsetTop <= mid && pe.el.offsetTop + pe.el.offsetHeight >= mid) { best = pageIdx(id); break; }
      }
      if (best !== st.current && best >= 0) { st.current = best; updateCurrent(); }
      hideSelPopup();
    });
  });
  function updateCurrent() {
    pageInput.value = st.current + 1;
    const cur = curPage();
    for (const [id, te] of thumbEls) te.el.classList.toggle('current', id === cur?.id);
    const te = thumbEls.get(cur?.id);
    if (te && sideTab === 'pages') {
      const pr = sidePanels.pages.getBoundingClientRect(), tr = te.el.getBoundingClientRect();
      if (tr.top < pr.top || tr.bottom > pr.bottom) te.el.scrollIntoView({ block: 'nearest' });
    }
    updateStatus();
  }

  /* ================= annotations: rendering ================= */
  function renderAnnots(pid) {
    const p = pageById(pid);
    const pe = pageEls.get(pid);
    if (!p || !pe) return;
    const s = st.scale;
    const editing = pe.annotLayer.querySelector('.annot.editing');
    if (editing) {
      // Don't clobber an in-progress text edit; just keep it lined up with the live page preview.
      const a = p.annots.find((q) => String(q.id) === editing.dataset.id);
      if (a) {
        editing.classList.toggle('annot-inpage', !!a.inPage);
        // The background patch is only for text that couldn't be deleted; it would hide the live preview.
        const cv = editing.querySelector('.annot-cover');
        if (cv) cv.hidden = !showsCover(a);
        if (a.anchor) fitEditBox(a, editing, s);
      }
      return;
    }
    pe.annotLayer.replaceChildren(...p.annots.map((a) => renderAnnot(a, s)));
    // Measure text boxes so selection/export know their size.
    for (const a of p.annots) {
      if (a.type !== 'text') continue;
      let el = pe.annotLayer.querySelector(`[data-id="${a.id}"]`);
      if (el && el.offsetWidth && a.anchor) {
        fitEditBox(a, el, s);
      } else if (el && el.offsetWidth) {
        a.w = el.offsetWidth / s; a.h = el.offsetHeight / s;
        // Right-to-left text stays anchored at its right edge (where the line starts).
        if (a.rtl && a.right != null && Math.abs(a.x - (a.right - a.w)) > 0.01) {
          a.x = a.right - a.w;
          const n = renderAnnot(a, s);
          el.replaceWith(n);
          el = n;
        }
      }
      syncBaseline(pid, a);
    }
    if (st.sel?.pid === pid) decorateSelection();
    if (visible.has(pid) && pe.key && !pe.key.endsWith(`#${editSig(p)}`)) renderPage(pid);
  }

  /**
   * Place an edited line the way the original was laid out (left / centre / right of the original
   * box) using the true width of the saved text, and stretch the editable DOM copy to that width so
   * the caret lines up with the real glyphs drawn into the page.
   */
  function fitEditBox(a, el, s) {
    const inner = el.querySelector('.annot-text-inner');
    if (inner) inner.style.transform = '';
    const domW = el.offsetWidth / s;
    a.h = el.offsetHeight / s;
    const single = !(shownText(a) || '').includes('\n');
    const W = a.pw && single ? a.pw : domW;
    a.w = W;
    if (inner && W !== domW && domW > 0) {
      const k = W / domW;
      if (Math.abs(k - 1) > 0.005) Object.assign(inner.style, { transform: `scaleX(${k})`, transformOrigin: '0 0' });
    }
    const x = alignX(a, W) + (a.pushDx || 0);
    if (Math.abs(x - a.x) > 0.01) { a.x = x; el.style.left = `${x * s}px`; }
  }

  /** Keep a text annotation's baseline fixed when its font changes (different fonts sit differently in the line box). */
  async function syncBaseline(pid, a) {
    const nb = await baselineFactor(a);
    if (a.baseline != null && Math.abs(nb - a.baseline) < 1e-4) return;
    const shift = a.baseline != null;
    if (shift) a.y += a.size * (a.baseline - nb);
    a.baseline = nb;
    if (shift) { renderAnnots(pid); invalidateThumb(pid); }
  }

  /** An "edit page text" overlay nobody changed yet (same text, style and place as the original). */
  // Position: for edited lines, the offset from the original line (the box itself is re-fitted as the preview refines it).
  const posKey = (a) => (a.anchor && a.orig ? [Math.round((a.anchor.x - a.orig.x) * 10), a.align] : [Math.round(a.x * 10)]);
  const styleKey = (a) => JSON.stringify([a.text, a.color, a.size, a.font, a.bold, a.italic, a.pdfFont, ...posKey(a), Math.round(a.y * 10)]);
  const isPristine = (a) => a?.type === 'text' && a.cover && a.style0 != null && styleKey(a) === a.style0;
  function dropAnnot(pid, a) {
    const p = pageById(pid);
    if (!p) return;
    p.annots = p.annots.filter((q) => q !== a);
    if (a.undoDepth === st.undo.length) { st.undo.pop(); updateUndoButtons(); }
    if (st.sel?.aid === a.id) st.sel = null;
    renderAnnots(pid);
    renderProps();
    invalidateThumb(pid);
  }

  /** Grid over the pages (12 pt squares, darker every 72 pt = 1 inch). */
  function applyGrid() {
    pagesEl.classList.toggle('show-grid', st.grid);
    pagesEl.style.setProperty('--grid', `${12 * st.scale}px`);
  }

  /**
   * Guides for an edited line: the original line's box and baseline, and lines at its left edge,
   * centre and right edge (the original alignment is marked, the active one is solid) — so it's easy
   * to see where the text used to start and line it up again.
   */
  function editGuides(a, s) {
    const o = a.orig;
    const px = (v) => `${v * s}px`;
    const names = { left: 'Left', center: 'Centre', right: 'Right' };
    const g = h('div', { class: 'edit-guides', 'aria-hidden': 'true' });
    g.append(h('div', { class: 'g-box', style: { left: px(o.x), top: px(o.y), width: px(o.w), height: px(o.h) } }));
    g.append(h('div', { class: 'g-base', style: { left: px(o.x - 24), width: px(o.w + 48), top: px(o.baseY) } }));
    const xs = { left: o.x, center: o.x + o.w / 2, right: o.x + o.w };
    for (const [k, x] of Object.entries(xs)) {
      g.append(h('div', { class: `g-v${(a.align || 'left') === k ? ' active' : ''}${a.align0 === k ? ' orig' : ''}`, style: { left: px(x) } }));
    }
    const moved = Math.abs((a.anchor?.x ?? o.x) - o.x) > 0.25;
    g.append(h('div', { class: 'g-label', style: { left: px(o.x), top: px(o.y + o.h + 3) } },
      `Original: ${(names[a.align0] || 'Left').toLowerCase()}-aligned, ${a.align0 === 'right' ? `ends at ${(o.x + o.w).toFixed(1)}` : a.align0 === 'center' ? `centred at ${(o.x + o.w / 2).toFixed(1)}` : `starts at ${o.x.toFixed(1)}`} pt${moved ? ` · moved ${((a.anchor.x - o.x) >= 0 ? '+' : '')}${(a.anchor.x - o.x).toFixed(1)} pt` : ''}`));
    return g;
  }

  function decorateSelection() {
    $$('.annot.selected', pagesEl).forEach((el) => { el.classList.remove('selected'); el.querySelectorAll('.handle,.annot-del').forEach((x) => x.remove()); });
    $$('.edit-guides', pagesEl).forEach((x) => x.remove());
    if (!st.sel) return;
    const el = pageEls.get(st.sel.pid)?.annotLayer.querySelector(`[data-id="${st.sel.aid}"]`);
    if (!el) return;
    const sa = getSelAnnot();
    if (st.guides && sa?.type === 'text' && sa.orig) el.parentElement.prepend(editGuides(sa, st.scale));
    el.classList.add('selected');
    el.append(h('div', { class: 'handle handle-br', title: 'Resize' }),
      h('button', { class: 'annot-del', title: 'Delete (Del)', 'aria-label': 'Delete annotation', onpointerdown: (e) => { e.stopPropagation(); deleteSelected(); } }, '×'));
  }

  function getSelAnnot() {
    if (!st.sel) return null;
    return pageById(st.sel.pid)?.annots.find((a) => a.id === st.sel.aid) || null;
  }

  function select(pid, aid) {
    // Leaving an edit overlay that was opened but never changed: drop it (nothing to save).
    const prev = getSelAnnot();
    if (prev && prev.id !== aid && isPristine(prev) && !pageEls.get(st.sel.pid)?.annotLayer.querySelector('.annot.editing')) {
      const ppid = st.sel.pid;
      st.sel = null;
      dropAnnot(ppid, prev);
    }
    st.sel = aid ? { pid, aid } : null;
    decorateSelection();
    renderProps();
  }

  function deleteSelected() {
    const a = getSelAnnot();
    if (!a) return;
    pushUndo();
    const p = pageById(st.sel.pid);
    p.annots = p.annots.filter((x) => x !== a);
    const pid = p.id;
    st.sel = null;
    renderAnnots(pid);
    renderProps();
    invalidateThumb(pid);
  }

  function addAnnot(pid, a, { select: doSelect = true } = {}) {
    pushUndo();
    a.id = uid('a');
    pageById(pid).annots.push(a);
    renderAnnots(pid);
    if (doSelect) select(pid, a.id);
    invalidateThumb(pid);
    return a;
  }

  /* ================= annotations: interaction ================= */
  function localPoint(e, layer) {
    const r = layer.getBoundingClientRect();
    return [(e.clientX - r.left) / st.scale, (e.clientY - r.top) / st.scale];
  }

  function onLayerDown(e) {
    if (e.button !== 0) return;
    const layer = e.currentTarget;
    const pid = layer.dataset.id;
    const p = pageById(pid);
    const [x, y] = localPoint(e, layer);
    const annEl = e.target.closest('.annot');
    if (annEl?.classList.contains('editing')) return; // let the user type/select text

    if (st.tool === 'edittext') {
      // Clicking text that was already edited re-opens it.
      if (annEl?.classList.contains('annot-text')) { e.preventDefault(); startTextEdit(pid, annEl.dataset.id); }
      return;
    }

    if (st.tool === 'select') {
      if (!annEl) { select(null); return; }
      e.preventDefault();
      const a = p.annots.find((q) => q.id === annEl.dataset.id);
      if (!a) return;
      select(pid, a.id);
      if (e.target.classList.contains('handle')) startResize(e, layer, p, a);
      else startMove(e, layer, p, a);
      return;
    }

    e.preventDefault();
    select(null);
    const props = st.props[st.tool] || {};
    if (st.tool === 'text') {
      const a = addAnnot(pid, { type: 'text', x, y: y - props.size * 0.6, text: '', ...props });
      setTool('select');
      startTextEdit(pid, a.id);
      return;
    }
    if (st.tool === 'signature' || st.tool === 'image') {
      if (!st.pending) return;
      const img = st.pending;
      const maxW = st.tool === 'signature' ? 180 : Math.min(p.w * 0.6, img.width * 0.75);
      const w = Math.min(maxW, img.width), hh = (w * img.height) / img.width;
      addAnnot(pid, { type: 'image', x: clamp(x - w / 2, 0, p.w - w), y: clamp(y - hh / 2, 0, p.h - hh), w, h: hh, dataUrl: img.dataUrl });
      st.pending = null;
      setTool('select');
      return;
    }
    if (st.tool === 'ink') return startInk(e, layer, p, x, y);
    if (st.tool === 'line' || st.tool === 'arrow') return startLine(e, layer, p, x, y);
    if (['rect', 'ellipse', 'highlight', 'whiteout', 'redact'].includes(st.tool)) return startBox(e, layer, p, x, y);
  }

  function drag(e, layer, onMove, onUp) {
    layer.classList.add('dragging');
    try { layer.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    const move = (ev) => onMove(localPoint(ev, layer), ev);
    const up = (ev) => {
      layer.classList.remove('dragging');
      layer.removeEventListener('pointermove', move);
      layer.removeEventListener('pointerup', up);
      layer.removeEventListener('pointercancel', up);
      onUp?.(localPoint(ev, layer), ev);
    };
    layer.addEventListener('pointermove', move);
    layer.addEventListener('pointerup', up);
    layer.addEventListener('pointercancel', up);
  }

  function startMove(e, layer, p, a) {
    const [sx, sy] = localPoint(e, layer);
    let lx = sx, ly = sy, moved = false;
    drag(e, layer, ([x, y]) => {
      if (!moved && Math.hypot(x - sx, y - sy) * st.scale < 3) return;
      if (!moved) { pushUndo(); moved = true; }
      moveBy(a, x - lx, y - ly);
      lx = x; ly = y;
      const b = bbox(a);
      const el = layer.querySelector(`[data-id="${a.id}"]`);
      if (el) { el.style.left = `${b.x * st.scale}px`; el.style.top = `${b.y * st.scale}px`; }
    }, () => { if (moved) { renderAnnots(p.id); invalidateThumb(p.id); } });
  }

  function startResize(e, layer, p, a) {
    const ob = bbox(a);
    const snapshot = JSON.parse(JSON.stringify(a));
    pushUndo();
    const keepRatio = a.type === 'image' || a.type === 'text';
    drag(e, layer, ([x, y], ev) => {
      let w = Math.max(4, x - ob.x), hh = Math.max(4, y - ob.y);
      if (keepRatio || ev.shiftKey) { const k = Math.max(w / ob.w, hh / ob.h); w = ob.w * k; hh = ob.h * k; }
      Object.assign(a, JSON.parse(JSON.stringify(snapshot)));
      resizeTo(a, ob, { x: ob.x, y: ob.y, w, h: hh });
      renderAnnots(p.id);
    }, () => { invalidateThumb(p.id); renderProps(); });
  }

  function preview(layer, a) {
    let el = layer.querySelector('.annot-preview');
    const n = renderAnnot(a, st.scale);
    n.classList.add('annot-preview');
    if (el) el.replaceWith(n); else layer.append(n);
    return n;
  }

  function startInk(e, layer, p, x, y) {
    const props = st.props.ink;
    const pts = [[x, y]];
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('class', 'ink-live');
    svg.setAttribute('viewBox', `0 0 ${p.w} ${p.h}`);
    const path = document.createElementNS(ns, 'path');
    Object.entries({ fill: 'none', stroke: props.color, 'stroke-width': props.width, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'stroke-opacity': props.opacity }).forEach(([k, v]) => path.setAttribute(k, v));
    svg.append(path);
    layer.append(svg);
    drag(e, layer, ([nx, ny]) => { pts.push([nx, ny]); path.setAttribute('d', inkPath(pts)); }, () => {
      svg.remove();
      addAnnot(p.id, { type: 'ink', points: simplify(pts, 0.4), ...props }, { select: false });
    });
  }

  function startLine(e, layer, p, x, y) {
    const props = st.props[st.tool];
    const a = { type: 'line', x1: x, y1: y, x2: x, y2: y, arrow: st.tool === 'arrow', ...props };
    drag(e, layer, ([nx, ny], ev) => {
      if (ev.shiftKey) { // snap to 45°
        const ang = Math.round(Math.atan2(ny - y, nx - x) / (Math.PI / 4)) * (Math.PI / 4);
        const len = Math.hypot(nx - x, ny - y);
        nx = x + len * Math.cos(ang); ny = y + len * Math.sin(ang);
      }
      a.x2 = nx; a.y2 = ny;
      preview(layer, a);
    }, () => {
      layer.querySelector('.annot-preview')?.remove();
      if (Math.hypot(a.x2 - a.x1, a.y2 - a.y1) * st.scale > 4) addAnnot(p.id, a, { select: false });
    });
  }

  function startBox(e, layer, p, x, y) {
    const tool = st.tool;
    const props = st.props[tool];
    const a = { type: tool, x, y, w: 0, h: 0, ...props };
    drag(e, layer, ([nx, ny], ev) => {
      let w = nx - x, hh = ny - y;
      if (ev.shiftKey && tool !== 'highlight') { const m = Math.max(Math.abs(w), Math.abs(hh)); w = Math.sign(w || 1) * m; hh = Math.sign(hh || 1) * m; }
      a.x = Math.min(x, x + w); a.y = Math.min(y, y + hh); a.w = Math.abs(w); a.h = Math.abs(hh);
      preview(layer, a);
    }, () => {
      layer.querySelector('.annot-preview')?.remove();
      if (a.w * st.scale > 3 && a.h * st.scale > 3) addAnnot(p.id, a, { select: tool !== 'highlight' });
    });
  }

  function onLayerDblClick(e) {
    const annEl = e.target.closest('.annot-text');
    if (annEl && st.tool === 'select') startTextEdit(e.currentTarget.dataset.id, annEl.dataset.id);
  }

  function startTextEdit(pid, aid) {
    const p = pageById(pid);
    const a = p.annots.find((q) => q.id === aid);
    const el = pageEls.get(pid)?.annotLayer.querySelector(`[data-id="${aid}"]`);
    if (!a || !el) return;
    select(pid, aid);
    const inner = el.querySelector('.annot-text-inner');
    el.classList.add('editing');
    try { inner.contentEditable = 'plaintext-only'; } catch { /* unsupported */ }
    if (inner.contentEditable !== 'plaintext-only') inner.contentEditable = 'true';
    inner.focus();
    const range = document.createRange();
    range.selectNodeContents(inner);
    if (!a.fresh) range.collapse(false);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    const original = a.text;
    // Live preview: redraw the page with the text as typed, in the PDF's own font (debounced).
    let liveTimer = 0;
    const onInput = () => {
      if (!a.cover) return;
      a.liveText = inner.innerText.replace(/\n$/, '');
      clearTimeout(liveTimer);
      liveTimer = setTimeout(() => { if (visible.has(pid)) renderPage(pid); }, 140);
    };
    const finish = (ev) => {
      inner.removeEventListener('blur', finish);
      inner.removeEventListener('keydown', onKey);
      inner.removeEventListener('input', onInput);
      clearTimeout(liveTimer);
      delete a.liveText;
      inner.contentEditable = 'false';
      el.classList.remove('editing');
      const text = inner.innerText.replace(/\n$/, '');
      // Focus moved to the properties bar (font, colour, size…): keep the edit and the bar as they are,
      // so the control that was clicked keeps working.
      const toBar = !!(ev?.relatedTarget && propsBar.contains(ev.relatedTarget));
      if (a.fresh) {
        delete a.fresh;
        a.text = text;
        if (isPristine(a) && !toBar) return dropAnnot(pid, a); // opened page text but changed nothing
        if (a.unreadable && text === a.original && !toBar) {
          // Rewriting it would lose the letters the PDF doesn't store: keep the original untouched.
          toast('Some letters on this line aren’t stored readably in the PDF, so it can only be changed by retyping the whole line.', 'error', 7000);
          return dropAnnot(pid, a);
        }
      } else if (!text.trim() && a.cover) {
        if (original) pushUndo();
        a.text = ''; // keep the cover: the original text stays hidden (deleted)
      } else if (!text.trim()) {
        p.annots = p.annots.filter((q) => q !== a);
        if (st.sel?.aid === aid) st.sel = null;
        if (!original) { st.undo.pop(); updateUndoButtons(); } // creating + cancelling = no-op
      } else if (text !== original) {
        if (original) pushUndo();
        a.text = text;
      }
      if (p.annots.includes(a)) {
        const rtl = isRtl(a.text);
        if (rtl && !a.rtl) a.right = a.x + (a.w || 0);
        if (!rtl) delete a.right;
        a.rtl = rtl;
      }
      renderAnnots(pid);
      if (!toBar) renderProps();
      invalidateThumb(pid);
    };
    const onKey = (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Escape' || (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey))) { ev.preventDefault(); inner.blur(); }
    };
    inner.addEventListener('paste', (ev) => {
      if (inner.contentEditable === 'plaintext-only') return;
      ev.preventDefault();
      document.execCommand('insertText', false, ev.clipboardData.getData('text/plain'));
    });
    inner.addEventListener('blur', finish);
    inner.addEventListener('keydown', onKey);
    inner.addEventListener('input', onInput);
  }

  // Click on empty viewer area deselects.
  viewer.addEventListener('pointerdown', (e) => {
    if (!e.target.closest('.annot') && st.tool === 'select' && st.sel) select(null);
  });

  /* ================= text selection → highlight ================= */
  const endSelecting = () => $$('.textLayer.selecting', pagesEl).forEach((t) => t.classList.remove('selecting'));
  window.addEventListener('mouseup', endSelecting);
  viewer.addEventListener('mouseup', () => setTimeout(maybeShowSelPopup, 0));
  function maybeShowSelPopup() {
    const sel = getSelection();
    if (st.tool !== 'select' || !sel || sel.isCollapsed || !sel.rangeCount) return hideSelPopup();
    const node = sel.anchorNode?.parentElement;
    if (!node?.closest('.textLayer') || !viewer.contains(node)) return hideSelPopup();
    const rects = [...sel.getRangeAt(0).getClientRects()];
    const last = rects[rects.length - 1];
    if (!last) return hideSelPopup();
    const br = root.querySelector('.pdf-body').getBoundingClientRect();
    selPopup.hidden = false;
    selPopup.style.left = `${clamp(last.right - br.left - 120, 4, br.width - 330)}px`;
    selPopup.style.top = `${clamp(last.bottom - br.top + 8, 4, br.height - 44)}px`;
  }
  function hideSelPopup() { selPopup.hidden = true; }

  function markSelection(style) {
    const sel = getSelection();
    if (!sel.rangeCount) return;
    const rects = [...sel.getRangeAt(0).getClientRects()].filter((r) => r.width > 1 && r.height > 1);
    const byPage = new Map();
    for (const r of rects) {
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      for (const id of visible) {
        const pr = pageEls.get(id).el.getBoundingClientRect();
        if (cx >= pr.left && cx <= pr.right && cy >= pr.top && cy <= pr.bottom) {
          if (!byPage.has(id)) byPage.set(id, []);
          byPage.get(id).push({ x: (r.left - pr.left) / st.scale, y: (r.top - pr.top) / st.scale, w: r.width / st.scale, h: r.height / st.scale });
          break;
        }
      }
    }
    if (!byPage.size) return;
    pushUndo();
    for (const [pid, list] of byPage) {
      // Merge rects that sit on the same line and touch/overlap.
      list.sort((a, b) => a.y - b.y || a.x - b.x);
      const merged = [];
      for (const r of list) {
        const m = merged.find((q) => Math.abs(q.y - r.y) < q.h * 0.5 && Math.abs(q.h - r.h) < q.h * 0.6 && r.x <= q.x + q.w + 2 && r.x + r.w >= q.x - 2);
        if (m) { const x2 = Math.max(m.x + m.w, r.x + r.w), y2 = Math.max(m.y + m.h, r.y + r.h); m.x = Math.min(m.x, r.x); m.y = Math.min(m.y, r.y); m.w = x2 - m.x; m.h = y2 - m.y; } else merged.push({ ...r });
      }
      const p = pageById(pid);
      const props = st.props.highlight;
      const color = style === 'highlight' ? props.color : style === 'underline' ? '#1e88e5' : '#e53935';
      for (const r of merged) p.annots.push({ id: uid('a'), type: 'highlight', ...r, color, opacity: props.opacity, style });
      renderAnnots(pid);
      invalidateThumb(pid);
    }
    sel.removeAllRanges();
    hideSelPopup();
  }

  /* ================= edit existing page text ================= */
  const fontFromCss = (ff = '') => {
    if (/mono|courier/i.test(ff)) return 'Courier';
    if (/times|georgia|garamond|roman/i.test(ff) || (/serif/i.test(ff) && !/sans/i.test(ff))) return 'Times';
    return 'Helvetica';
  };
  const styleFont = (a) => a.origStd || a.font;

  function sampleColors(pe, r) {
    const fallback = { bg: '#ffffff', fg: '#000000' };
    const canvas = pe.canvasWrap.querySelector('canvas');
    if (!canvas) return fallback;
    // r is in display units (PDF points); the canvas is drawn at zoom × device pixel ratio.
    const k = (canvas.width / parseFloat(canvas.style.width)) * st.scale;
    const x = clamp(Math.floor(r.x * k), 0, canvas.width - 1), y = clamp(Math.floor(r.y * k), 0, canvas.height - 1);
    const w = clamp(Math.ceil(r.w * k), 1, canvas.width - x), hh = clamp(Math.ceil(r.h * k), 1, canvas.height - y);
    let data;
    try { data = canvas.getContext('2d').getImageData(x, y, w, hh).data; } catch { return fallback; }
    const hex = (r0, g0, b0) => '#' + [r0, g0, b0].map((v) => v.toString(16).padStart(2, '0')).join('');
    // Background = most common colour along the border of the box.
    const counts = new Map();
    const add = (xx, yy) => {
      const i = (yy * w + xx) * 4;
      const key = ((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3);
      const c = counts.get(key) || { n: 0, r: data[i], g: data[i + 1], b: data[i + 2] };
      c.n++;
      counts.set(key, c);
    };
    for (let xx = 0; xx < w; xx++) { add(xx, 0); add(xx, hh - 1); }
    for (let yy = 0; yy < hh; yy++) { add(0, yy); add(w - 1, yy); }
    const bgC = [...counts.values()].sort((a1, b1) => b1.n - a1.n)[0];
    // Text colour = average of the glyph cores (pixels furthest from the background; edges are anti-aliased).
    const dist = (i) => Math.abs(data[i] - bgC.r) + Math.abs(data[i + 1] - bgC.g) + Math.abs(data[i + 2] - bgC.b);
    let best = 0;
    for (let i = 0; i < data.length; i += 4) best = Math.max(best, dist(i));
    if (best <= 60) return { bg: hex(bgC.r, bgC.g, bgC.b), fg: '#000000' };
    let n = 0, sr = 0, sg = 0, sb = 0;
    for (let i = 0; i < data.length; i += 4) if (dist(i) >= best * 0.85) { n++; sr += data[i]; sg += data[i + 1]; sb += data[i + 2]; }
    return { bg: hex(bgC.r, bgC.g, bgC.b), fg: hex(Math.round(sr / n), Math.round(sg / n), Math.round(sb / n)) };
  }

  /** Find the PDF text item under a text-layer span: exact baseline, size and font. */
  async function lookupTextItem(pe, p, span, t) {
    const page = pe.page;
    if (!page) return null;
    try {
      pe.tc ||= page.getTextContent();
      const tc = await pe.tc;
      const vp = page.getViewport({ scale: 1, rotation: p.rot });
      const str = span.textContent;
      let best = null, bd = Infinity;
      for (const it of tc.items) {
        if (!it.str?.trim() || !it.transform) continue; // skip spaces: they often use a different font
        const tx = pdfjsLib.Util.transform(vp.transform, it.transform);
        const size = Math.hypot(tx[2], tx[3]);
        const d = Math.abs(tx[4] - t.x) + Math.abs(tx[5] - (t.y + t.h * 0.8)) * 1.5 + (it.str === str ? 0 : 40);
        if (d < bd) { bd = d; best = { it, x: tx[4], baseY: tx[5], size }; }
      }
      if (!best || bd > Math.max(30, t.h * 2)) return null;
      let font = null;
      try { if (page.commonObjs.has(best.it.fontName)) font = page.commonObjs.get(best.it.fontName); } catch { /* not loaded */ }
      return { ...best, font };
    } catch (err) {
      console.warn(err);
      return null;
    }
  }

  /**
   * Stroke weight of each text span: the typical thickness of its vertical stems relative to its
   * height, measured on a sharp off-screen render of the line. Bold text measures ~1.4–1.8× regular.
   * Returns Map(rect -> weight | null when there's too little text to tell).
   */
  async function strokeWeights(pe, p, rects) {
    const page = pe.page;
    if (!page || !rects.length) return null;
    const pad = 2;
    const x0 = Math.min(...rects.map((r) => r.x)) - pad, x1 = Math.max(...rects.map((r) => r.x + r.w)) + pad;
    const y0 = Math.min(...rects.map((r) => r.y)) - pad, y1 = Math.max(...rects.map((r) => r.y + r.h)) + pad;
    let k = clamp(120 / Math.max(...rects.map((r) => r.h)), 4, 16);
    if ((x1 - x0) * (y1 - y0) * k * k > 12e6) k = Math.sqrt(12e6 / ((x1 - x0) * (y1 - y0)));
    const W = Math.ceil((x1 - x0) * k), H = Math.ceil((y1 - y0) * k);
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, W, H);
    const vp = page.getViewport({ scale: k, rotation: p.rot, offsetX: -x0 * k, offsetY: -y0 * k });
    await page.render({ canvasContext: ctx, canvas, viewport: vp }).promise;
    const data = ctx.getImageData(0, 0, W, H).data;
    const rgb = (hex) => [1, 3, 5].map((j) => parseInt(hex.substr(j, 2), 16));
    const out = new Map();
    for (const r of rects) {
      if (!r.el.textContent.trim()) { out.set(r, null); continue; }
      const { fg, bg } = sampleColors(pe, r);
      const F = rgb(fg), B = rgb(bg);
      const rx0 = Math.max(0, Math.floor((r.x - x0) * k)), rx1 = Math.min(W, Math.ceil((r.x + r.w - x0) * k));
      const ry0 = Math.max(0, Math.floor((r.y - y0) * k)), ry1 = Math.min(H, Math.ceil((r.y + r.h - y0) * k));
      const runs = [];
      for (let y = ry0; y < ry1; y++) {
        let run = 0;
        for (let x = rx0; x <= rx1; x++) {
          let ink = false;
          if (x < rx1) {
            const o = (y * W + x) * 4;
            const df = Math.abs(data[o] - F[0]) + Math.abs(data[o + 1] - F[1]) + Math.abs(data[o + 2] - F[2]);
            const db = Math.abs(data[o] - B[0]) + Math.abs(data[o + 1] - B[1]) + Math.abs(data[o + 2] - B[2]);
            ink = df < db;
          }
          if (ink) run++;
          else if (run) { runs.push(run); run = 0; }
        }
      }
      if (runs.length < 12) { out.set(r, null); continue; }
      runs.sort((a, b) => a - b);
      // Mean of the middle half: stems, not hairline joins or horizontal bars; sub-pixel precise.
      const mid = runs.slice(runs.length >> 2, runs.length - (runs.length >> 2));
      out.set(r, mid.reduce((s1, v) => s1 + v, 0) / mid.length / k / r.h);
    }
    return out;
  }

  async function editPageText(e, pid) {
    const span = e.target.closest('span');
    const pe = pageEls.get(pid);
    const p = pageById(pid);
    if (!span || !pe || !p || !pe.textDiv.contains(span) || !span.textContent.trim()) return;
    e.preventDefault();
    if (pe.busy) return;
    if ((pe.textDiv.dataset.mainRotation || '0') !== '0') { toast('Editing text on rotated pages is not supported yet. Rotate the page back to edit.', 'error'); return; }
    const pr = pe.el.getBoundingClientRect();
    const s = st.scale;
    const rectOf = (el) => { const r = el.getBoundingClientRect(); return { x: (r.left - pr.left) / s, y: (r.top - pr.top) / s, w: r.width / s, h: r.height / s, el }; };
    const t = rectOf(span);
    if (t.h > t.w * 3 && span.textContent.trim().length > 1) { toast('Vertical text cannot be edited.', 'error'); return; }
    // Gather the rest of the visual line: spans on the same baseline that sit close together.
    const same = [...pe.textDiv.querySelectorAll('span')]
      .filter((sp) => sp.textContent.length && !sp.querySelector('span'))
      .map(rectOf)
      .filter((r) => Math.abs(r.y - t.y) < t.h * 0.35 && Math.abs(r.h - t.h) < t.h * 0.35)
      .sort((a1, b1) => a1.x - b1.x);
    let i = same.findIndex((r) => r.el === span);
    if (i < 0) { same.push(t); same.sort((a1, b1) => a1.x - b1.x); i = same.indexOf(t); }
    // One edit = one style: stop where the text colour changes (e.g. grey "Printed by:" next to black "FAHD").
    const rgbOf = (hex) => [1, 3, 5].map((k) => parseInt(hex.substr(k, 2), 16));
    const baseInk = rgbOf(sampleColors(pe, t).fg);
    const blank = (r) => !r.el.textContent.trim();
    const sameInk = (r) => blank(r) || rgbOf(sampleColors(pe, r).fg).reduce((d, v, k) => d + Math.abs(v - baseInk[k]), 0) < 110;
    // ...and the same script: an Arabic cell next to a Latin cell is a different column, not one line.
    const scriptOf = (r) => (/[֐-ࣿיִ-﷿ﹰ-﻿]/.test(r.el.textContent) ? 'r' : /[A-Za-zÀ-ɏͰ-ӿ]/.test(r.el.textContent) ? 'l' : 'n');
    const base = scriptOf(t);
    const sameScript = (r) => { const c = scriptOf(r); return c === 'n' || base === 'n' || c === base; };
    // ...and the same weight: a bold label next to a regular value is two edits. Many PDFs don't say
    // which font is bold (browser-made ones name every font alike), so it's measured on the page.
    let weights = null;
    pe.busy = true;
    try { weights = await strokeWeights(pe, p, same); } catch (err) { console.warn('Could not measure text weight', err); } finally { pe.busy = false; }
    const sameWeight = (r) => {
      const w0 = weights?.get(same[i]), w = weights?.get(r);
      return !w0 || !w || Math.max(w0, w) / Math.min(w0, w) < 1.25;
    };
    const near = (l, r) => r.x - (l.x + l.w) < t.h * 0.8;
    const joins = (r) => sameInk(r) && sameScript(r) && sameWeight(r);
    let lo = i, hi = i;
    while (lo > 0 && near(same[lo - 1], same[lo]) && joins(same[lo - 1])) lo--;
    while (hi < same.length - 1 && near(same[hi], same[hi + 1]) && joins(same[hi + 1])) hi++;
    while (lo < i && blank(same[lo])) lo++;
    while (hi > i && blank(same[hi])) hi--;
    const run = same.slice(lo, hi + 1);
    const rtl = isRtl(run.map((r) => r.el.textContent).join(''));
    // Reading order. Right-to-left lines run from the right, but numbers and Latin words inside them still read left-to-right.
    let ordered = run;
    if (rtl) {
      const cls = run.map((r) => (/[֐-ࣿיִ-﷿ﹰ-﻿]/.test(r.el.textContent) ? 'r' : /[A-Za-z0-9٠-٩۰-۹]/.test(r.el.textContent) ? 'l' : 'n'));
      cls.forEach((c, k) => { if (c === 'n') cls[k] = cls[k - 1] === 'l' && cls.slice(k + 1).find((x) => x !== 'n') === 'l' ? 'l' : 'r'; });
      const groups = [];
      run.forEach((r, k) => { const g = groups[groups.length - 1]; if (g && g.c === cls[k]) g.items.push(r); else groups.push({ c: cls[k], items: [r] }); });
      ordered = groups.reverse().flatMap((g) => (g.c === 'r' ? g.items.reverse() : g.items));
    }
    let text = '';
    ordered.forEach((r, k) => {
      const str = r.el.textContent;
      const prev = ordered[k - 1];
      const gap = k ? Math.max(prev.x - (r.x + r.w), r.x - (prev.x + prev.w)) : 0;
      if (k && !/\s$/.test(text) && !/^\s/.test(str) && gap > t.h * 0.18) text += ' ';
      text += str;
    });
    // Presentation forms / ligatures (common in extracted Arabic) back to normal letters; drop invisible junk.
    const unreadable = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFD]/.test(text); // the PDF doesn't store some letters of this line
    text = text.normalize('NFKC').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uE000-\uF8FF\uFFFD\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
    const top = Math.min(...run.map((r) => r.y));
    const last = run[run.length - 1];
    const box = { x: run[0].x, y: top, w: last.x + last.w - run[0].x, h: Math.max(...run.map((r) => r.y + r.h)) - top };
    const pad = Math.max(1, t.h * 0.12);
    const cover = { x: box.x - pad, y: box.y - pad, w: box.w + pad * 2, h: box.h + pad * 2 };
    const { bg, fg } = sampleColors(pe, cover); // sample now, while the original is still drawn
    getSelection().removeAllRanges();

    // Match the original exactly: its own embedded font (or the closest standard one), size and baseline.
    pe.busy = true;
    let info = null, style = null;
    try {
      info = await lookupTextItem(pe, p, span, t);
      if (info?.font) style = await registerPdfFont(info.font);
    } finally { pe.busy = false; }
    if (info) {
      // Rotated or slanted text (e.g. diagonal watermarks) can't be rewritten in place yet.
      const [m0, m1, m2, m3] = info.it.transform;
      if (Math.abs(m1) > Math.abs(m0) * 0.02 || Math.abs(m2) > Math.abs(m3) * 0.02) {
        toast('Rotated or slanted text (like a diagonal watermark) can’t be edited yet.', 'error');
        return;
      }
    }
    if (!style) style = { id: null, font: fontFromCss(span.style.fontFamily || getComputedStyle(span).fontFamily), bold: false, italic: false, name: '' };
    const size = info?.size > 1 ? info.size : t.h;
    const a0 = {
      type: 'text', text, original: text, fresh: true, size, color: fg, autoColor: true, pageFont: true, unreadable,
      font: style.font, bold: style.bold, italic: style.italic,
      pdfFont: style.id, origFont: style.id, origName: style.name, origStd: style.font, rtl,
      cover: { ...cover, color: bg },
    };
    a0.baseline = await baselineFactor(a0);
    // Baseline from the PDF itself; else pdf.js puts a span's top about 0.9em above it.
    const baseY = info ? info.baseY : box.y + t.h * 0.9;
    a0.x = box.x;
    a0.y = baseY - size * a0.baseline;
    // Where the original line sat and how it was aligned (guides show this; longer text grows the same way).
    const pageW = pr.width / s;
    const centred = Math.abs(box.x + box.w / 2 - pageW / 2) < pageW * 0.03 && box.w < pageW * 0.6 && box.x > pageW * 0.15;
    a0.anchor = { x: box.x, w: box.w };
    a0.align = a0.align0 = rtl ? 'right' : centred ? 'center' : 'left';
    a0.orig = { x: box.x, y: box.y, w: box.w, h: box.h, baseY };
    const a = addAnnot(pid, a0);
    a.undoDepth = st.undo.length;
    a.style0 = styleKey(a);
    startTextEdit(pid, a.id);
  }

  /* ================= tools & properties ================= */
  async function setTool(t) {
    if ((t === 'signature' || t === 'image') && !st.pending) {
      const img = t === 'signature' ? await createSignature() : await pickImage();
      if (!img) return;
      st.pending = img;
      toast('Click on a page to place it', 'info', 2500);
    }
    if (t !== 'signature' && t !== 'image') st.pending = null;
    st.tool = t;
    for (const [id, b] of Object.entries(toolBtns)) b.classList.toggle('active', id === t);
    root.dataset.tool = t;
    if (t !== 'select') { select(null); hideSelPopup(); getSelection().removeAllRanges(); }
    renderProps();
    updateStatus();
  }

  async function pickImage() {
    const [f] = await pickFiles({ accept: 'image/*' });
    if (!f) return null;
    try { return await normalizeImage(f); } catch { toast('Could not read that image', 'error'); return null; }
  }

  function renderProps() {
    const a = getSelAnnot();
    const type = a ? (a.type === 'line' ? (a.arrow ? 'arrow' : 'line') : a.type) : st.tool;
    const target = a || st.props[type];
    const def = st.props[type];
    const items = [];
    let undoArmed = false;
    const set = (k, v) => {
      if (a && !undoArmed) { pushUndo(); undoArmed = true; }
      target[k] = v;
      if (k === 'color') delete target.autoColor; // the user picked a colour: don't override it with the PDF's
      if (def && a) def[k] = v; // remember as new default
      if (a) { renderAnnots(st.sel.pid); invalidateThumb(st.sel.pid); }
    };
    const disarm = () => { undoArmed = false; };

    if (type === 'edittext' && !a) {
      items.push(h('span', { class: 'muted small' }, 'Click any text on the page to edit it. Your text keeps the original font, size and colour, and the old text is deleted from the file — no background box, so watermarks and images stay visible. If a line can’t be deleted safely, it is covered instead and you’ll be told.'));
    } else if (!target || type === 'select' || type === 'image' || type === 'signature') {
      items.push(h('span', { class: 'muted small' },
        type === 'image' || type === 'signature' ? (st.pending ? 'Click on a page to place the image.' : a ? 'Image selected — drag to move, corner to resize.' : '') :
          'Select tool: drag annotations to move, double-click text to edit, select page text to highlight.'));
    } else {
      if ('color' in target || type === 'whiteout') {
        const inp = h('input', { type: 'color', class: 'color-input', value: target.color || '#000000', title: 'Color', 'aria-label': 'Color', oninput: (e) => set('color', e.target.value), onchange: disarm });
        items.push(h('label', { class: 'prop' }, h('span', {}, 'Color'), inp,
          h('span', { class: 'swatches' }, SWATCHES.map((c) => h('button', { class: 'swatch', style: { background: c }, title: c, 'aria-label': `Color ${c}`, onclick: () => { set('color', c); disarm(); inp.value = c; } })))));
      }
      if (type === 'text') {
        // "Original" = the exact fonts this line uses in the PDF (drawn with the page's own glyphs on save),
        // or the re-embedded font file when only that is available.
        const orig = a?.origFont && getPdfFont(a.origFont);
        const hasOrig = !!(a?.cover || orig);
        const onOrig = !!a && ((a.cover && a.pageFont !== false) || (!a.cover && !!a.pdfFont && !!orig));
        const origLabel = a?.cover && a.pageFont !== false && a.inPage !== false ? 'as in this PDF' : orig ? orig.name : 'as in this PDF';
        const setStyle = (changes) => {
          if (a) { if (!undoArmed) pushUndo(); Object.assign(a, changes); renderAnnots(st.sel.pid); invalidateThumb(st.sel.pid); renderProps(); }
          else { Object.assign(def, changes); renderProps(); }
        };
        items.push(h('label', { class: 'prop' }, h('span', {}, 'Font'), h('select', {
          class: 'input input-sm', title: onOrig ? `Original font from the PDF (${origLabel})` : 'Font',
          onchange: (e) => {
            const v = e.target.value;
            if (v === '__orig') setStyle({ pageFont: true, pdfFont: a.origFont || null, bold: orig ? orig.bold : !!a.origBold, italic: orig ? orig.italic : !!a.origItalic, font: styleFont(a) });
            else setStyle({ pageFont: false, pdfFont: null, font: v });
          },
        },
        hasOrig ? h('option', { value: '__orig', selected: onOrig }, `Original font (${origLabel.length > 28 ? `${origLabel.slice(0, 27)}…` : origLabel})`) : null,
        Object.keys(FONTS).map((f) => h('option', { value: f, selected: !onOrig && target.font === f }, f)))));
        items.push(h('label', { class: 'prop' }, h('span', {}, 'Size'), h('input', { class: 'input input-sm', type: 'number', min: 4, max: 200, step: 0.5, value: Math.round(target.size * 10) / 10, style: { width: '64px' }, oninput: (e) => +e.target.value >= 4 && set('size', +e.target.value), onchange: disarm })));
        // Bold/italic belong to the original font itself; toggling them switches to the matching standard font.
        const styleTitle = (w) => (onOrig ? `${w} (switches from the original font to ${target.font} ${w.toLowerCase()})` : w);
        items.push(h('button', { class: `tb-btn ${target.bold ? 'active' : ''}`, title: styleTitle('Bold'), onclick: () => setStyle({ bold: !target.bold, pdfFont: null, pageFont: false }) }, icon('type-bold')));
        items.push(h('button', { class: `tb-btn ${target.italic ? 'active' : ''}`, title: styleTitle('Italic'), onclick: () => setStyle({ italic: !target.italic, pdfFont: null, pageFont: false }) }, icon('type-italic')));
        if (a?.anchor) {
          const names = { left: 'Left', center: 'Centre', right: 'Right' };
          const icons = { left: 'text-left', center: 'text-center', right: 'text-right' };
          items.push(h('span', { class: 'prop seg', role: 'group', 'aria-label': 'Alignment' }, h('span', {}, 'Align'),
            ['left', 'center', 'right'].map((k) => h('button', {
              class: `tb-btn ${(a.align || 'left') === k ? 'active' : ''}`,
              title: `${names[k]} — ${k === 'left' ? 'longer text pushes the rest of the line right' : k === 'right' ? 'text grows to the left' : 'text grows both ways'}${a.align0 === k ? ' (original)' : ''}`,
              'aria-label': `Align ${names[k]}`, 'aria-pressed': String((a.align || 'left') === k),
              onclick: () => setStyle({ align: k }),
            }, icon(icons[k]), a.align0 === k ? h('span', { class: 'orig-dot', 'aria-hidden': 'true' }) : null))));
        }
        if (a?.overflow) {
          items.push(h('span', { class: 'small', style: { color: 'var(--danger, #d33)' }, title: 'Text in the next column isn’t moved, so the end of this line overlaps it.' }, 'Too long for its cell — shorten it or reduce the size'));
        } else if (a?.unreadable && a.text === a.original) {
          items.push(h('span', { class: 'small', style: { color: 'var(--danger, #d33)' }, title: 'The PDF stores some letters of this line without their text value, so they can’t be read back.' }, 'Some letters can’t be read from this PDF — retype the whole line'));
        } else if (a && onOrig && COMPLEX_RE.test(a.text)) {
          items.push(h('span', { class: 'muted small', title: 'Joined scripts are re-drawn with a system font so letters connect correctly.' }, 'Arabic/Hebrew text is drawn with a system font'));
        } else if (a?.cover && onOrig && a.inPage && a.complete === false) {
          items.push(h('span', { class: 'muted small', title: 'The PDF only contains the letters it originally used.' }, `Letters not in the original font use ${a.font}`));
        } else if (a && !a.cover && a.pdfFont && !usesPdfFont(a)) {
          items.push(h('span', { class: 'muted small' }, `Original font lacks some letters — using ${a.font}`));
        }
      }
      if ('width' in target && type !== 'highlight') {
        items.push(h('label', { class: 'prop' }, h('span', {}, 'Stroke'), h('input', { type: 'range', min: 0, max: 20, step: 0.5, value: target.width, oninput: (e) => set('width', +e.target.value), onchange: disarm })));
      }
      if (type === 'rect' || type === 'ellipse') {
        const fillColor = h('input', { type: 'color', class: 'color-input', value: target.fill || '#ffeb3b', disabled: !target.fill, oninput: (e) => set('fill', e.target.value), onchange: disarm });
        items.push(h('label', { class: 'prop' }, h('input', { type: 'checkbox', checked: !!target.fill, onchange: (e) => { fillColor.disabled = !e.target.checked; set('fill', e.target.checked ? fillColor.value : null); disarm(); } }), h('span', {}, 'Fill'), fillColor));
      }
      if (type === 'highlight') {
        items.push(h('label', { class: 'prop' }, h('span', {}, 'Style'), h('select', { class: 'input input-sm', onchange: (e) => { set('style', e.target.value); disarm(); } },
          ['highlight', 'underline', 'strike'].map((s) => h('option', { value: s, selected: (target.style || 'highlight') === s }, s[0].toUpperCase() + s.slice(1))))));
      }
      if ('opacity' in target) {
        items.push(h('label', { class: 'prop' }, h('span', {}, 'Opacity'), h('input', { type: 'range', min: 0.1, max: 1, step: 0.05, value: target.opacity ?? 1, oninput: (e) => set('opacity', +e.target.value), onchange: disarm })));
      }
    }
    if (a?.cover && a.removal && a.removal !== 'removed') {
      // Only when the original couldn't be deleted from the file; otherwise the background stays transparent.
      items.push(h('label', { class: 'prop', title: 'The original text on this line can’t be deleted from the file, so it is hidden under this colour' }, h('span', {}, 'Cover'), h('input', { type: 'color', class: 'color-input', value: a.cover.color, title: 'Colour used to hide the original text',
        oninput: (e) => { if (!undoArmed) { pushUndo(); undoArmed = true; } a.cover.color = e.target.value; renderAnnots(st.sel.pid); invalidateThumb(st.sel.pid); }, onchange: disarm })));
    }
    if (a?.cover || type === 'edittext') {
      items.push(h('label', { class: 'prop', title: 'Show where the edited line originally started and how it was aligned' },
        h('input', { type: 'checkbox', checked: st.guides, onchange: (e) => { st.guides = e.target.checked; decorateSelection(); } }), h('span', {}, 'Guides')));
      items.push(h('label', { class: 'prop', title: 'Alignment grid (12 pt squares, a darker line every inch)' },
        h('input', { type: 'checkbox', checked: st.grid, onchange: (e) => { st.grid = e.target.checked; applyGrid(); } }), h('span', {}, 'Grid')));
    }
    if (a) {
      items.push(h('span', { class: 'grow' }));
      if (a.cover) items.push(h('button', { class: 'btn btn-sm', title: 'Remove this edit and show the original text again', onclick: () => deleteSelected() }, 'Restore original'));
      if (a.type === 'text') items.push(h('button', { class: 'btn btn-sm', onclick: () => startTextEdit(st.sel.pid, a.id) }, 'Edit text'));
      items.push(h('button', { class: 'btn btn-sm', onclick: () => duplicateAnnot() }, 'Duplicate'));
      items.push(h('button', { class: 'btn btn-sm', onclick: () => bringToFront() }, 'Bring to front'));
      items.push(h('button', { class: 'btn btn-sm btn-danger', onclick: () => deleteSelected() }, 'Delete'));
    }
    propsBar.replaceChildren(...items);
  }

  function duplicateAnnot() {
    const a = getSelAnnot();
    if (!a) return;
    const c = JSON.parse(JSON.stringify(a));
    moveBy(c, 12, 12);
    addAnnot(st.sel.pid, c);
  }
  function bringToFront() {
    const a = getSelAnnot();
    if (!a) return;
    pushUndo();
    const p = pageById(st.sel.pid);
    p.annots = [...p.annots.filter((q) => q !== a), a];
    renderAnnots(p.id);
  }

  /* ================= undo / redo ================= */
  const snapshot = () => ({
    sources: st.sources.slice(),
    pages: structuredClone(st.pages),
    formEdits: new Map(st.formEdits),
    formFields: st.formFields,
  });
  function restore(s) {
    st.sources = s.sources;
    st.pages = s.pages;
    st.formEdits = s.formEdits;
    st.formFields = s.formFields;
    st.sel = null;
    st.selPages = new Set([...st.selPages].filter((id) => pageById(id)));
    st.current = clamp(st.current, 0, st.pages.length - 1);
    layoutPages();
    rebuildThumbs(true);
    renderProps();
    renderFormPanel();
    markDirty();
  }
  function pushUndo() {
    st.undo.push(snapshot());
    if (st.undo.length > 100) st.undo.shift();
    st.redo = [];
    markDirty();
    updateUndoButtons();
  }
  function undo() {
    if (!st.undo.length) return;
    st.redo.push(snapshot());
    restore(st.undo.pop());
    updateUndoButtons();
  }
  function redo() {
    if (!st.redo.length) return;
    st.undo.push(snapshot());
    restore(st.redo.pop());
    updateUndoButtons();
  }
  function updateUndoButtons() {
    undoBtn.disabled = !st.undo.length;
    redoBtn.disabled = !st.redo.length;
  }
  function markDirty() {
    st.dirty = true;
    updateStatus();
  }

  /* ================= page operations ================= */
  function rotatePages(ids, dir) {
    pushUndo();
    for (const id of ids) {
      const p = pageById(id);
      if (!p) continue;
      const turns = dir > 0 ? 1 : 3;
      for (let t = 0; t < turns; t++) {
        for (const a of p.annots) rotateCW(a, p.w, p.h);
        [p.w, p.h] = [p.h, p.w];
        p.rot = (p.rot + 90) % 360;
      }
    }
    layoutPages();
    ids.forEach(invalidateThumb);
  }

  function deletePages(ids) {
    if (ids.length >= st.pages.length) return toast('A document needs at least one page.', 'error');
    pushUndo();
    const set = new Set(ids);
    st.pages = st.pages.filter((p) => !set.has(p.id));
    ids.forEach((id) => st.selPages.delete(id));
    if (st.sel && set.has(st.sel.pid)) st.sel = null;
    st.current = clamp(st.current, 0, st.pages.length - 1);
    layoutPages();
    rebuildThumbs();
    toast(`Deleted ${ids.length} page${ids.length > 1 ? 's' : ''} — Ctrl+Z to undo`);
  }

  function duplicatePages(ids) {
    pushUndo();
    for (const id of ids) {
      const i = pageIdx(id);
      const c = structuredClone(st.pages[i]);
      c.id = uid('p');
      c.annots.forEach((a) => { a.id = uid('a'); });
      st.pages.splice(i + 1, 0, c);
    }
    layoutPages();
    rebuildThumbs();
  }

  function insertBlank() {
    const cur = curPage();
    pushUndo();
    const p = { id: uid('p'), src: -1, index: 0, rot: 0, origRot: 0, w: cur.w, h: cur.h, baseW: cur.w, baseH: cur.h, annots: [] };
    st.pages.splice(st.current + 1, 0, p);
    layoutPages();
    rebuildThumbs();
    scrollToPage(p.id);
  }

  async function addFilesDialog() {
    const fl = await pickFiles({ accept: 'application/pdf,.pdf,image/*', multiple: true });
    if (fl.length) addFiles(fl);
  }

  async function addFiles(list) {
    const valid = list.filter((f) => /\.pdf$/i.test(f.name) || f.type === 'application/pdf' || isImg(f));
    if (!valid.length) return false;
    const before = snapshot();
    try {
      const newPages = await filesToPages(valid);
      st.undo.push(before);
      st.redo = [];
      updateUndoButtons();
      st.pages.push(...newPages);
      markDirty();
      layoutPages();
      rebuildThumbs();
      toast(`Added ${newPages.length} page${newPages.length === 1 ? '' : 's'}`, 'success');
      if (newPages[0]) scrollToPage(newPages[0].id, true);
    } catch (e) {
      console.error(e);
      toast(`Could not add file: ${e.message}`, 'error');
    }
    return true;
  }

  function movePages(ids, beforeId) {
    const moving = st.pages.filter((p) => ids.includes(p.id));
    const rest = st.pages.filter((p) => !ids.includes(p.id));
    let at = beforeId ? rest.findIndex((p) => p.id === beforeId) : rest.length;
    if (at < 0) at = rest.length;
    const next = [...rest.slice(0, at), ...moving, ...rest.slice(at)];
    if (next.every((p, i) => p === st.pages[i])) return;
    pushUndo();
    st.pages = next;
    layoutPages();
    rebuildThumbs();
  }

  async function extractPages() {
    const ids = st.selPages.size ? st.pages.filter((p) => st.selPages.has(p.id)).map((p) => p.id) : [];
    let pages;
    if (ids.length) pages = ids.map(pageById);
    else {
      const range = await promptDialog('Extract pages', `No pages selected in the sidebar. Enter pages to extract (e.g. 1-3, 5) of ${st.pages.length}:`, `${st.current + 1}`);
      if (range == null) return;
      const idx = parseRanges(range, st.pages.length);
      if (!idx.length) return toast('No valid pages in that range', 'error');
      pages = idx.map((i) => st.pages[i]);
    }
    await withBusy('Extracting…', async () => {
      const bytes = await buildPdf(st, { pages });
      const r = await saveBlob(new Blob([bytes], { type: 'application/pdf' }), `${baseName(st.fileName)}-pages.pdf`, { types: SAVE_TYPES, forcePicker: true });
      if (r) toast(`Extracted ${pages.length} page${pages.length === 1 ? '' : 's'}`, 'success');
    });
  }

  function parseRanges(str, max) {
    const out = [];
    for (const part of str.split(/[,\s]+/).filter(Boolean)) {
      const m = /^(\d+)(?:-(\d+))?$/.exec(part);
      if (!m) continue;
      const a = +m[1], b = m[2] ? +m[2] : a;
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) if (i >= 1 && i <= max) out.push(i - 1);
    }
    return out;
  }

  /* ================= thumbnails ================= */
  const thumbEls = new Map(); // id -> { el, canvas, key }
  const thumbBase = new Map(); // renderKey -> canvas
  const thumbIo = new IntersectionObserver((entries) => {
    for (const en of entries) if (en.isIntersecting) renderThumb(en.target.dataset.id);
  }, { root: sidePanels.pages, rootMargin: '300px 0px' });

  let dragIds = null;
  function makeThumb(p) {
    const canvas = h('canvas', { class: 'thumb-canvas' });
    const check = h('input', { type: 'checkbox', class: 'thumb-check', title: 'Select page', 'aria-label': 'Select page', onclick: (e) => { e.stopPropagation(); toggleSel(p.id, e.target.checked); } });
    const act = (name, title, fn) => h('button', { class: 'thumb-act', title, 'aria-label': title, onclick: (e) => { e.stopPropagation(); fn(); } }, icon(name));
    const el = h('div', { class: 'thumb', role: 'listitem', draggable: 'true', dataset: { id: p.id }, tabindex: 0 },
      h('div', { class: 'thumb-img' }, canvas, check,
        h('div', { class: 'thumb-actions' },
          act('arrow-counterclockwise', 'Rotate left', () => rotatePages([p.id], -1)),
          act('arrow-clockwise', 'Rotate right', () => rotatePages([p.id], 1)),
          act('copy', 'Duplicate', () => duplicatePages([p.id])),
          act('trash', 'Delete', () => deletePages([p.id])))),
      h('div', { class: 'thumb-label' }));
    el.addEventListener('click', (e) => {
      if (e.ctrlKey || e.metaKey) return toggleSel(p.id, !st.selPages.has(p.id));
      if (e.shiftKey && st.selPages.size) {
        const ids = st.pages.map((q) => q.id);
        const last = ids.findIndex((id) => st.selPages.has(id));
        const me = ids.indexOf(p.id);
        ids.slice(Math.min(last, me), Math.max(last, me) + 1).forEach((id) => st.selPages.add(id));
        return updateThumbSelection();
      }
      scrollToPage(p.id);
    });
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') scrollToPage(p.id);
      if (e.key === 'Delete') deletePages(st.selPages.has(p.id) ? [...st.selPages] : [p.id]);
    });
    el.addEventListener('dragstart', (e) => {
      dragIds = st.selPages.has(p.id) ? st.pages.filter((q) => st.selPages.has(q.id)).map((q) => q.id) : [p.id];
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/x-page', p.id);
      el.classList.add('dragging');
    });
    el.addEventListener('dragend', () => { dragIds = null; el.classList.remove('dragging'); clearDropMarks(); });
    el.addEventListener('dragover', (e) => {
      if (!dragIds) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      clearDropMarks();
      el.classList.add(e.clientY < r.top + r.height / 2 ? 'drop-before' : 'drop-after');
    });
    el.addEventListener('drop', (e) => {
      if (!dragIds) return;
      e.preventDefault();
      e.stopPropagation();
      const after = el.classList.contains('drop-after');
      clearDropMarks();
      const i = pageIdx(p.id);
      const target = after ? st.pages.slice(i + 1).find((q) => !dragIds.includes(q.id))?.id : p.id;
      movePages(dragIds, dragIds.includes(target) ? null : target);
    });
    const te = { el, canvas, key: null, check };
    thumbEls.set(p.id, te);
    return te;
  }
  const clearDropMarks = () => $$('.drop-before,.drop-after', sidePanels.pages).forEach((x) => x.classList.remove('drop-before', 'drop-after'));

  function toggleSel(id, on) {
    if (on) st.selPages.add(id); else st.selPages.delete(id);
    updateThumbSelection();
  }
  function updateThumbSelection() {
    for (const [id, te] of thumbEls) { const on = st.selPages.has(id); te.el.classList.toggle('selected', on); te.check.checked = on; }
    selBar.hidden = !st.selPages.size;
    selBar.querySelector('.sel-count').textContent = `${st.selPages.size} selected`;
  }
  const selBar = h('div', { class: 'sel-bar', hidden: true },
    h('span', { class: 'sel-count' }),
    h('button', { class: 'tb-btn', title: 'Rotate selected', onclick: () => rotatePages([...st.selPages], 1) }, '⟳'),
    h('button', { class: 'tb-btn', title: 'Extract selected', onclick: () => extractPages() }, icon('box-arrow-up-right')),
    h('button', { class: 'tb-btn', title: 'Delete selected', onclick: () => deletePages([...st.selPages]) }, icon('trash')),
    h('button', { class: 'tb-btn', title: 'Clear selection', onclick: () => { st.selPages.clear(); updateThumbSelection(); } }, icon('x-lg')));

  function rebuildThumbs(invalidateAll = false) {
    const ids = new Set(st.pages.map((p) => p.id));
    for (const [id, te] of thumbEls) if (!ids.has(id)) { thumbIo.unobserve(te.el); te.el.remove(); thumbEls.delete(id); }
    const list = st.pages.map((p, i) => {
      const te = thumbEls.get(p.id) || makeThumb(p);
      if (invalidateAll) te.key = null;
      te.el.querySelector('.thumb-label').textContent = `${i + 1}`;
      const tw = THUMB_W, th = (p.h / p.w) * tw;
      te.canvas.style.width = `${tw}px`;
      te.canvas.style.height = `${th}px`;
      return te.el;
    });
    sidePanels.pages.replaceChildren(selBar, ...list,
      h('button', { class: 'thumb-add', onclick: () => addFilesDialog(), title: 'Add PDF or images' }, '+ Add PDF / images'));
    updateThumbSelection();
    thumbObserveAll();
    updateCurrent();
  }
  function thumbObserveAll() {
    for (const te of thumbEls.values()) { thumbIo.unobserve(te.el); thumbIo.observe(te.el); }
  }

  const thumbQueue = new Set();
  const invalidateThumb = (id) => {
    const te = thumbEls.get(id);
    if (!te) return;
    te.key = null;
    thumbQueue.add(id);
    flushThumbs();
  };
  const flushThumbs = debounce(() => { for (const id of thumbQueue) renderThumb(id); thumbQueue.clear(); }, 300);

  async function renderThumb(id) {
    const p = pageById(id);
    const te = thumbEls.get(id);
    if (!p || !te) return;
    const key = `${renderKey(p)}|${JSON.stringify(p.annots).length}|${p.annots.length}`;
    if (te.key === key) return;
    te.key = key;
    const k = THUMB_W / p.w;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const bk = `${renderKey(p)}#${editSig(p)}`;
    let base = thumbBase.get(bk);
    if (!base) {
      base = document.createElement('canvas');
      base.width = Math.round(p.w * k * dpr);
      base.height = Math.round(p.h * k * dpr);
      const bctx = base.getContext('2d');
      bctx.fillStyle = '#fff';
      bctx.fillRect(0, 0, base.width, base.height);
      if (p.src >= 0) {
        try {
          const { page } = await displayPage(p);
          const vp = page.getViewport({ scale: k * dpr, rotation: p.rot });
          await page.render({ canvasContext: bctx, canvas: base, viewport: vp }).promise;
        } catch (e) { if (te.key === key) te.key = null; return; }
      }
      thumbBase.set(bk, base);
    }
    if (te.key !== key) return;
    const c = te.canvas;
    c.width = base.width;
    c.height = base.height;
    const ctx = c.getContext('2d');
    ctx.drawImage(base, 0, 0);
    if (p.annots.length) await drawAnnotsToCanvas(ctx, p.annots, k * dpr);
  }

  /* ================= search ================= */
  const textCache = new Map();
  async function pageText(p) {
    if (p.src < 0) return '';
    const key = renderKey(p).replace(/:\d+$/, '');
    if (!textCache.has(key)) {
      textCache.set(key, getPdfPage(p).then((pg) => pg.getTextContent()).then((tc) => tc.items.map((i) => i.str + (i.hasEOL ? '\n' : '')).join('')).catch(() => ''));
    }
    return textCache.get(key);
  }
  let searchQ = '';
  let searchToken = 0;
  let searchHits = [];
  let searchPos = -1;
  const searchInput = h('input', { class: 'input', type: 'search', placeholder: 'Search text…', 'aria-label': 'Search in document' });
  const searchCase = h('input', { type: 'checkbox' });
  const searchMode = h('select', { class: 'input input-sm', 'aria-label': 'What to find', title: 'Find text, or a kind of personal data (for redaction)' },
    [['text', 'Text'], ['email', 'Email addresses'], ['phone', 'Phone numbers'], ['number', 'Card / account numbers']].map(([v, l]) => h('option', { value: v }, l)));
  const searchInfo = h('div', { class: 'small muted' });
  const searchList = h('div', { class: 'search-results' });
  const redactAllBtn = h('button', { class: 'btn btn-sm search-redact', hidden: true, title: 'Add a redaction box over every result. The content is deleted from the file when you save.', onclick: () => redactAllHits() });
  sidePanels.search.append(
    h('div', { class: 'search-box' }, searchInput,
      h('div', { class: 'row' }, searchMode, h('label', { class: 'small' }, searchCase, ' Match case'), h('span', { class: 'grow' }),
        h('button', { class: 'tb-btn', title: 'Previous', onclick: () => stepHit(-1) }, icon('chevron-up')),
        h('button', { class: 'tb-btn', title: 'Next', onclick: () => stepHit(1) }, icon('chevron-down')))),
    searchInfo, redactAllBtn, searchList);
  const runSearchSoon = debounce(runSearch, 250);
  searchInput.addEventListener('input', runSearchSoon);
  searchCase.addEventListener('change', runSearch);
  searchMode.addEventListener('change', () => { searchInput.placeholder = searchMode.value === 'text' ? 'Search text…' : 'Optional: only results containing…'; runSearch(); });
  searchInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); stepHit(e.shiftKey ? -1 : 1); } });

  // Kinds of personal data people usually redact. Deliberately broad: a false hit is easy to delete.
  const SEARCH_PATTERNS = {
    email: /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu,
    phone: /(?<![\p{N}])\+?\(?\d{1,4}\)?(?:[\s.-]?\(?\d{2,4}\)?){2,5}(?![\p{N}])/gu,
    number: /(?<![\p{N}])(?:\d[ -]?){11,22}\d(?![\p{N}])|\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){2,7}(?:\s?[A-Z0-9]{1,4})?\b/gu,
  };
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Digits with separators also make dates, times and amounts: leave those out.
  const looksLikePhone = (s) => {
    const digits = s.replace(/\D/g, '').length;
    if (digits < 7 || digits > 15) return false;
    if (/\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}/.test(s)) return false; // date
    if (/\d[.,]\d{2}(?!\d)/.test(s)) return false; // money
    return true;
  };

  async function runSearch() {
    const q = searchInput.value.trim();
    const mode = searchMode.value;
    const token = ++searchToken;
    searchQ = mode === 'text' ? q : '';
    searchHits = [];
    searchPos = -1;
    searchList.replaceChildren();
    redactAllBtn.hidden = true;
    for (const pe of pageEls.values()) applySearchHighlight(pe);
    if (!q && mode === 'text') { searchInfo.textContent = ''; return; }
    const re = mode === 'text' ? new RegExp(escRe(q), searchCase.checked ? 'gu' : 'giu') : new RegExp(SEARCH_PATTERNS[mode].source, SEARCH_PATTERNS[mode].flags);
    const must = mode !== 'text' && q ? (searchCase.checked ? q : q.toLowerCase()) : null;
    searchInfo.textContent = 'Searching…';
    for (let i = 0; i < st.pages.length; i++) {
      const p = st.pages[i];
      const txt = await pageText(p);
      if (token !== searchToken) return;
      re.lastIndex = 0;
      for (let m; (m = re.exec(txt));) {
        if (!m[0].length) { re.lastIndex++; continue; }
        if (mode === 'phone' && !looksLikePhone(m[0])) continue;
        if (must && !(searchCase.checked ? m[0] : m[0].toLowerCase()).includes(must)) continue;
        const at = m.index, len = m[0].length;
        const snippet = txt.slice(Math.max(0, at - 30), at + len + 40).replace(/\s+/g, ' ');
        const hit = { pid: p.id, n: i + 1, at, len };
        searchHits.push(hit);
        const pre = txt.slice(Math.max(0, at - 30), at).replace(/\s+/g, ' ');
        const item = h('button', { class: 'search-hit', onclick: () => { searchPos = searchHits.indexOf(hit); gotoHit(); } },
          h('span', { class: 'hit-page' }, `p.${i + 1}`),
          h('span', {}, pre, h('mark', {}, snippet.slice(pre.length, pre.length + len)), snippet.slice(pre.length + len)));
        hit.el = item;
        if (searchHits.length <= 500) searchList.append(item);
      }
      if (i % 20 === 0) searchInfo.textContent = `Searching… ${searchHits.length} found`;
    }
    searchInfo.textContent = searchHits.length ? `${searchHits.length} result${searchHits.length === 1 ? '' : 's'}${searchHits.length > 500 ? ' (showing 500)' : ''}` : 'No results';
    redactAllBtn.hidden = !searchHits.length;
    redactAllBtn.replaceChildren(icon('eye-slash-fill'), ` Redact all ${searchHits.length} result${searchHits.length === 1 ? '' : 's'}`);
  }

  /** Display-space boxes ({x, y, w, h}) covering characters [at, at+len) of a page's text. */
  async function hitBoxes(p, at, len) {
    const pg = await getPdfPage(p);
    const tc = await pg.getTextContent();
    const vp = pg.getViewport({ scale: 1, rotation: p.rot });
    const boxes = [];
    let pos = 0;
    for (const it of tc.items) {
      const s = it.str || '', start = pos, end = pos + s.length;
      pos = end + (it.hasEOL ? 1 : 0);
      if (end <= at || start >= at + len || !s.length) continue;
      const a = Math.max(at, start) - start, b = Math.min(at + len, end) - start;
      const [m0, m1, m2, m3, ox, oy] = it.transform;
      const size = Math.hypot(m2, m3) || Math.hypot(m0, m1) || 10;
      const dl = Math.hypot(m0, m1) || 1;
      const dx = m0 / dl, dy = m1 / dl; // baseline direction
      const nx = -dy, ny = dx; // "up"
      const w = it.width || s.length * size * 0.5;
      // Characters are measured proportionally; pad a little so a narrow neighbour can't leak out.
      const f0 = Math.max(0, a / s.length * w - size * 0.08), f1 = Math.min(w + size * 0.08, b / s.length * w + size * 0.08);
      const pts = [];
      for (const f of [f0, f1]) for (const up of [-0.28 * size, 1.0 * size]) pts.push(vp.convertToViewportPoint(ox + dx * f + nx * up, oy + dy * f + ny * up));
      const xs = pts.map((q) => q[0]), ys = pts.map((q) => q[1]);
      boxes.push({ x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) });
    }
    return boxes;
  }

  async function redactAllHits() {
    if (!searchHits.length) return;
    const add = new Map();
    for (const hit of searchHits) {
      const p = pageById(hit.pid);
      if (!p || p.src < 0) continue;
      const boxes = await hitBoxes(p, hit.at, hit.len).catch(() => []);
      if (!add.has(p.id)) add.set(p.id, []);
      add.get(p.id).push(...boxes);
    }
    const n = [...add.values()].reduce((t, b) => t + b.length, 0);
    if (!n) { toast('Could not locate those results on the page.', 'error'); return; }
    pushUndo();
    for (const [pid, boxes] of add) {
      const p = pageById(pid);
      for (const b of boxes) p.annots.push({ id: uid('a'), type: 'redact', x: b.x, y: b.y, w: b.w, h: b.h, color: st.props.redact.color });
      renderAnnots(pid);
      invalidateThumb(pid);
    }
    markDirty();
    toast(`Added ${n} redaction box${n === 1 ? '' : 'es'}. Check them, then Save — the content under them is deleted from the file.`, 'success', 7000);
  }
  function stepHit(d) {
    if (!searchHits.length) return runSearch();
    searchPos = (searchPos + d + searchHits.length) % searchHits.length;
    gotoHit();
  }
  function gotoHit() {
    const hit = searchHits[searchPos];
    if (!hit) return;
    searchList.querySelectorAll('.active').forEach((x) => x.classList.remove('active'));
    hit.el?.classList.add('active');
    hit.el?.scrollIntoView({ block: 'nearest' });
    scrollToPage(hit.pid);
    // After the page renders its text layer, centre the first highlighted span.
    setTimeout(() => {
      const span = pageEls.get(hit.pid)?.textDiv.querySelector('.search-hl');
      if (span) span.scrollIntoView({ block: 'center' });
    }, 350);
  }
  function applySearchHighlight(pe) {
    const spans = pe.textDiv.querySelectorAll('span');
    const q = searchCase.checked ? searchQ : searchQ.toLowerCase();
    for (const s of spans) {
      const t = searchCase.checked ? s.textContent : s.textContent.toLowerCase();
      s.classList.toggle('search-hl', !!q && t.includes(q));
    }
  }

  /* ================= outline ================= */
  async function renderOutline() {
    const panel = sidePanels.outline;
    const src = st.sources[0];
    let outline = null;
    try { outline = src ? await src.doc.getOutline() : null; } catch { outline = null; }
    if (!outline?.length) { panel.replaceChildren(h('p', { class: 'muted small pad' }, 'This document has no bookmarks/outline.')); return; }
    const build = (items) => h('ul', {}, items.map((it) => h('li', {},
      h('button', { class: 'outline-item', title: it.title, onclick: () => (it.dest ? goToDest(st.sources.indexOf(src), it.dest) : it.url && window.open(it.url, '_blank', 'noopener')) }, it.title),
      it.items?.length ? build(it.items) : null)));
    panel.replaceChildren(build(outline));
  }

  /* ================= form ================= */
  function renderFormPanel() {
    const panel = sidePanels.form;
    const groups = st.formFields.filter((g) => st.sources[g.src]?.id === g.srcId && st.pages.some((p) => p.src === g.src));
    if (!groups.length) { panel.replaceChildren(h('p', { class: 'muted small pad' }, 'This document has no fillable form fields.')); return; }
    const nodes = [];
    for (const g of groups) {
      if (groups.length > 1) nodes.push(h('div', { class: 'form-src' }, st.sources[g.src].name));
      for (const f of g.fields) {
        const key = `${g.src}::${f.name}`;
        const val = st.formEdits.has(key) ? st.formEdits.get(key) : f.value;
        const onVal = (v) => { if (!st.formEdits.has(key)) pushUndo(); st.formEdits.set(key, v); markDirty(); applyBtn.disabled = false; };
        let input;
        if (f.kind === 'text') {
          input = f.multiline ? h('textarea', { class: 'input', rows: 3 }) : h('input', { class: 'input', type: 'text', maxlength: f.maxLength || null });
          input.value = val ?? '';
          input.addEventListener('input', () => onVal(input.value));
        } else if (f.kind === 'checkbox') {
          input = h('input', { type: 'checkbox', checked: !!val, onchange: (e) => onVal(e.target.checked) });
        } else {
          input = h('select', { class: 'input', onchange: (e) => onVal(e.target.value) }, h('option', { value: '' }, '—'), f.options.map((o) => h('option', { value: o, selected: o === val }, o)));
        }
        if (f.readOnly) input.disabled = true;
        nodes.push(h('label', { class: `field ${f.kind === 'checkbox' ? 'field-inline' : ''}` }, h('span', { title: f.name }, f.name), input));
      }
    }
    const applyBtn = h('button', { class: 'btn btn-primary', disabled: !st.formEdits.size, onclick: () => commitForms() }, 'Apply to preview');
    panel.replaceChildren(h('div', { class: 'form-fields' }, ...nodes),
      h('div', { class: 'form-actions' }, applyBtn, h('p', { class: 'muted small' }, 'Values are written into the PDF on Save. "Apply" refreshes the page view to show them.')));
  }

  /** Re-render the document from built bytes (keeps annotations editable). */
  async function commitForms() {
    await withBusy('Applying form values…', async () => {
      const before = snapshot();
      const identity = st.pages.every((p, i) => p.src === st.pages[0].src && p.index === i) && st.pages.length === st.sources[st.pages[0].src]?.doc.numPages;
      const bytes = await buildPdf(st, { annots: false, flattenForms: false, meta: null });
      const pages = st.pages;
      const oldSources = st.sources;
      st.sources = [];
      st.formFields = [];
      const fresh = await loadSource(bytes, st.fileName);
      st.pages = pages.map((p, i) => ({ ...p, src: 0, index: i, origRot: fresh[i].origRot, rot: fresh[i].rot, w: fresh[i].w, h: fresh[i].h, baseW: undefined, baseH: undefined }));
      st.formEdits = new Map();
      st.undo.push({ ...before, sources: oldSources });
      st.redo = [];
      updateUndoButtons();
      layoutPages();
      rebuildThumbs(true);
      if (!identity) toast('Pages were reorganised, so form fields were flattened.', 'info', 5000);
    });
  }

  /* ================= info ================= */
  function renderInfo() {
    const i = st.info || {};
    const m = st.meta;
    const touch = () => { st.dirty = true; updateStatus(); };
    const metaField = (k, label, opts = {}) => {
      const inp = h(opts.multiline ? 'textarea' : 'input', { class: 'input', placeholder: opts.placeholder || '', rows: opts.multiline ? 2 : null });
      inp.value = m[k] || '';
      inp.addEventListener('input', () => { m[k] = inp.value; touch(); });
      return h('label', { class: 'field' }, h('span', {}, label), inp);
    };
    const toLocal = (d) => (d instanceof Date && !Number.isNaN(d.getTime()) ? new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '');
    const dateField = (k, label) => {
      const inp = h('input', { class: 'input', type: 'datetime-local', value: toLocal(m[k] ? new Date(m[k]) : null) });
      inp.addEventListener('input', () => { m[k] = inp.value ? new Date(inp.value) : null; touch(); });
      return [h('label', { class: 'field' }, h('span', {}, label), inp), inp];
    };
    const [createdField] = dateField('creationDate', 'Created');
    const [modField, modInput] = dateField('modDate', 'Modified');
    modInput.disabled = m.autoModDate !== false;
    const autoMod = h('input', { type: 'checkbox', checked: m.autoModDate !== false, onchange: (e) => { m.autoModDate = e.target.checked; modInput.disabled = e.target.checked; touch(); } });
    const customList = h('div', { class: 'custom-props' });
    const renderCustom = () => customList.replaceChildren(...(m.custom || []).map((c, idx) => {
      const k = h('input', { class: 'input input-sm', placeholder: 'Name', value: c.key, 'aria-label': 'Property name' });
      const v = h('input', { class: 'input input-sm', placeholder: 'Value', value: c.value, 'aria-label': 'Property value' });
      k.addEventListener('input', () => { c.key = k.value.replace(/[\s/()<>[\]{}%#]/g, ''); if (c.key !== k.value) k.value = c.key; touch(); });
      v.addEventListener('input', () => { c.value = v.value; touch(); });
      return h('div', { class: 'custom-row' }, k, v, h('button', { class: 'icon-btn', title: 'Remove property', 'aria-label': 'Remove property', onclick: () => { m.custom.splice(idx, 1); touch(); renderCustom(); } }, icon('x-lg')));
    }));
    renderCustom();
    const row = (k, v) => (v ? h('div', { class: 'kv' }, h('span', {}, k), h('span', {}, v)) : null);
    sidePanels.info.replaceChildren(
      h('div', { class: 'pad' },
        h('h3', {}, 'Document'),
        row('File', st.fileName),
        row('Size', formatBytes(st.sources.reduce((n, s) => n + s.size, 0))),
        row('Pages', String(st.pages.length)),
        row('PDF version', i.PDFFormatVersion),
        row('Encrypted', st.sources.some((s) => s.encrypted) ? 'Yes (pages will be flattened to images on save)'
          : st.sources.find((s) => s.decrypted) ? `Was ${st.sources.find((s) => s.decrypted).decrypted} — decrypted in this tab; saved without a password (use Protect PDF to add one)` : null),
        row('Recognised letters', st.sources.find((s) => s.recognised) ? (({ mapped, glyphs, fonts }) => `${mapped} of ${glyphs} in ${fonts} font${fonts === 1 ? '' : 's'} without a text map — added on save`)(st.sources.find((s) => s.recognised).recognised) : null),
        h('h3', {}, 'Metadata (editable)'),
        metaField('title', 'Title'),
        metaField('author', 'Author', { placeholder: 'Separate several with ;' }),
        metaField('subject', 'Subject / description', { multiline: true }),
        metaField('keywords', 'Keywords', { placeholder: 'comma, separated' }),
        metaField('creator', 'Creator (application)'),
        metaField('producer', 'Producer'),
        metaField('language', 'Language', { placeholder: 'e.g. en-US' }),
        createdField,
        modField,
        h('label', { class: 'field-inline small' }, autoMod, h('span', {}, 'Set “Modified” to the save time')),
        h('h3', {}, 'Custom properties'),
        customList,
        h('button', { class: 'btn btn-sm', onclick: () => { (m.custom ||= []).push({ key: '', value: '' }); touch(); renderCustom(); customList.lastChild?.querySelector('input')?.focus(); } }, '+ Add property'),
        h('p', { class: 'muted small' }, 'Saved into both the PDF Info dictionary and XMP metadata.'),
        h('p', { class: 'muted small' }, icon('lock-fill'), ' This file is processed only in your browser. Nothing is uploaded.')));
  }
  sideTabs.info?.addEventListener('click', renderInfo);

  /* ================= save / export ================= */
  let busyEl = null;
  async function withBusy(msg, fn) {
    if (busyEl) return;
    busyEl = h('div', { class: 'busy' }, h('div', { class: 'spinner' }), msg);
    root.append(busyEl);
    try { return await fn(); } catch (e) { console.error(e); toast(`Failed: ${e.message || e}`, 'error', 6000); } finally { busyEl.remove(); busyEl = null; }
  }

  function finishEdits() {
    const ed = pagesEl.querySelector('.annot.editing .annot-text-inner');
    if (ed) ed.blur();
    const a = getSelAnnot();
    if (a && isPristine(a)) select(null); // an opened-but-unchanged line needs no rewrite
  }

  async function quickSave(asNew = false) {
    finishEdits();
    await withBusy('Saving…', async () => {
      const report = {};
      const bytes = await buildPdf(st, { report });
      const r = await saveBlob(new Blob([bytes], { type: 'application/pdf' }), st.fileName, { handle: st.handle, types: SAVE_TYPES, forcePicker: asNew });
      if (!r) return;
      st.handle = r.handle;
      st.fileName = r.name || st.fileName;
      st.dirty = false;
      updateStatus();
      toast(r.handle ? `Saved to ${st.fileName}` : `Downloaded ${st.fileName}`, 'success');
      reportEdits(report);
      reportRedactions(report.redact);
    });
  }

  function reportRedactions(r) {
    if (!r?.areas) return;
    const s = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
    const bits = [];
    if (r.glyphs) bits.push(s(r.glyphs, 'character'));
    if (r.images) bits.push(s(r.images, 'image'));
    if (r.paths) bits.push(s(r.paths, 'shape'));
    if (r.annots) bits.push(s(r.annots, 'annotation/field'));
    let msg = `Redacted ${s(r.areas, 'area')}${bits.length ? ': deleted ' + bits.join(', ') : ''}.`;
    if (r.rasterized) msg += ` ${s(r.rasterized, 'page')} turned into an image because some content couldn't be removed precisely.`;
    toast(msg, 'success', 8000);
  }

  /** Tell the user whether the original text behind their edits was actually deleted. */
  function reportEdits(rep) {
    const total = (rep.removed || 0) + (rep.partial || 0) + (rep.covered || 0);
    if (!total) return;
    if (rep.removed === total) {
      toast(`Original text removed for ${total} edited line${total === 1 ? '' : 's'}.`, 'success', 4500);
      return;
    }
    const notFull = (rep.partial || 0) + (rep.covered || 0);
    toast(`Original text removed for ${rep.removed} of ${total} edited lines. ${notFull} could not be removed safely and ${notFull === 1 ? 'is' : 'are'} only covered (the old text is still in the file).`, 'info', 9000);
  }

  async function exportDialog() {
    finishEdits();
    const nameIn = h('input', { class: 'input', value: `${baseName(st.fileName)}-edited.pdf` });
    const flatten = h('input', { type: 'checkbox' });
    const wmText = h('input', { class: 'input', placeholder: 'e.g. CONFIDENTIAL' });
    const wmColor = h('input', { type: 'color', class: 'color-input', value: '#ff0000' });
    const wmOpacity = h('input', { type: 'range', min: 0.05, max: 1, step: 0.05, value: 0.2 });
    const pnOn = h('input', { type: 'checkbox' });
    const pnPos = h('select', { class: 'input' }, ['bottom-center', 'bottom-right', 'bottom-left', 'top-center', 'top-right', 'top-left'].map((p) => h('option', { value: p }, p.replace('-', ' '))));
    const pnFmt = h('select', { class: 'input' }, ['{n}', '{n} / {total}', 'Page {n}', 'Page {n} of {total}'].map((f) => h('option', { value: f }, f.replace('{n}', '3').replace('{total}', '10'))));
    const rangeIn = h('input', { class: 'input', placeholder: `All pages (1-${st.pages.length})` });
    const body = h('div', { class: 'export-form' },
      h('label', { class: 'field' }, h('span', {}, 'File name'), nameIn),
      h('label', { class: 'field' }, h('span', {}, 'Pages'), rangeIn),
      h('fieldset', {}, h('legend', {}, 'Watermark'),
        h('label', { class: 'field' }, h('span', {}, 'Text'), wmText),
        h('div', { class: 'row' }, h('label', { class: 'prop' }, h('span', {}, 'Color'), wmColor), h('label', { class: 'prop' }, h('span', {}, 'Opacity'), wmOpacity))),
      h('fieldset', {}, h('legend', {}, 'Page numbers'),
        h('label', { class: 'field-inline' }, pnOn, h('span', {}, 'Add page numbers')),
        h('div', { class: 'row' }, pnPos, pnFmt)),
      h('label', { class: 'field-inline' }, flatten, h('span', {}, 'Flatten form fields (make them non-editable)')),
      h('p', { class: 'muted small' }, 'Annotations are always burned into the page content so they display the same in every PDF reader.'));
    const ok = await modal({ title: 'Export PDF', body, actions: [{ label: 'Cancel', value: null }, { label: 'Export', primary: true, value: 'ok' }] });
    if (ok !== 'ok') return;
    let pages = st.pages;
    if (rangeIn.value.trim()) {
      const idx = parseRanges(rangeIn.value, st.pages.length);
      if (!idx.length) return toast('No valid pages in range', 'error');
      pages = idx.map((i) => st.pages[i]);
    }
    await withBusy('Exporting…', async () => {
      const report = {};
      const bytes = await buildPdf(st, {
        report,
        pages,
        flattenForms: flatten.checked,
        extras: {
          watermark: wmText.value.trim() ? { text: wmText.value.trim(), color: wmColor.value, opacity: +wmOpacity.value } : null,
          pageNumbers: pnOn.checked ? { enabled: true, position: pnPos.value, format: pnFmt.value } : null,
        },
      });
      let fname = nameIn.value.trim() || 'document.pdf';
      if (!/\.pdf$/i.test(fname)) fname += '.pdf';
      const r = await saveBlob(new Blob([bytes], { type: 'application/pdf' }), fname, { types: SAVE_TYPES, forcePicker: true });
      if (r) { toast(`Exported ${r.name}`, 'success'); reportEdits(report); }
    });
  }

  async function exportPng() {
    const p = curPage();
    await withBusy('Rendering PNG…', async () => {
      const k = 2;
      const c = document.createElement('canvas');
      c.width = Math.round(p.w * k);
      c.height = Math.round(p.h * k);
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, c.width, c.height);
      if (p.src >= 0) {
        const { page } = await displayPage(p);
        await page.render({ canvasContext: ctx, canvas: c, viewport: page.getViewport({ scale: k, rotation: p.rot }) }).promise;
      }
      await drawAnnotsToCanvas(ctx, p.annots, k);
      const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
      downloadBlob(blob, `${baseName(st.fileName)}-page-${st.current + 1}.png`);
    });
  }

  async function printPdf() {
    finishEdits();
    await withBusy('Preparing print…', async () => {
      const bytes = await buildPdf(st, {});
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
      const iframe = h('iframe', { src: url, style: { position: 'fixed', width: '1px', height: '1px', right: '0', bottom: '0', border: '0', opacity: '0' } });
      iframe.onload = () => {
        try { iframe.contentWindow.focus(); iframe.contentWindow.print(); } catch { window.open(url, '_blank'); }
        setTimeout(() => { iframe.remove(); URL.revokeObjectURL(url); }, 60000);
      };
      document.body.append(iframe);
    });
  }

  /* ================= status ================= */
  function updateStatus() {
    const hint = {
      select: 'Select text to highlight · drag annotations to move · double-click text to edit',
      edittext: 'Click any line of text on the page to edit it',
      text: 'Click to add text',
      highlight: 'Drag to highlight an area',
      ink: 'Draw freehand',
      rect: 'Drag to draw a rectangle (Shift = square)',
      ellipse: 'Drag to draw an ellipse (Shift = circle)',
      line: 'Drag to draw a line (Shift = snap 45°)',
      arrow: 'Drag to draw an arrow (Shift = snap 45°)',
      whiteout: 'Drag to cover content (visual only — underlying text remains)',
      redact: 'Drag over content to redact: on save, the text, image pixels and shapes under the box are deleted from the file',
      signature: 'Click to place signature',
      image: 'Click to place image',
    }[st.tool];
    statusEl.replaceChildren(
      h('span', {}, `Page ${st.current + 1} of ${st.pages.length}`),
      h('span', {}, `${Math.round(st.scale * 100)}%`),
      h('span', { class: 'muted' }, hint),
      h('span', { class: 'grow' }),
      h('span', { class: st.dirty ? 'warn' : 'ok' }, st.dirty ? 'Unsaved changes' : 'No unsaved changes'));
    setTitle(st.fileName, st.dirty);
  }

  /* ================= keyboard ================= */
  const onKey = (e) => {
    if (document.querySelector('.modal-overlay')) return;
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    if (mod && k === 's') { e.preventDefault(); quickSave(e.shiftKey); return; }
    if (mod && k === 'p') { e.preventDefault(); printPdf(); return; }
    if (mod && k === 'f') { e.preventDefault(); showSide('search'); searchInput.select(); return; }
    if (isTypingTarget(e.target)) return;
    if (mod && k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); return; }
    if (mod && (k === 'y' || (k === 'z' && e.shiftKey))) { e.preventDefault(); redo(); return; }
    if (mod && (k === '=' || k === '+')) { e.preventDefault(); zoomStep(1); return; }
    if (mod && k === '-') { e.preventDefault(); zoomStep(-1); return; }
    if (mod && k === '0') { e.preventDefault(); setZoom('fit-width'); return; }
    if (mod && k === 'd' && st.sel) { e.preventDefault(); duplicateAnnot(); return; }
    if (mod || e.altKey) return;
    if ((e.key === 'Delete' || e.key === 'Backspace') && st.sel) { e.preventDefault(); deleteSelected(); return; }
    if (e.key === 'Escape') { if (st.sel) select(null); else if (st.tool !== 'select') setTool('select'); hideSelPopup(); return; }
    if (e.key === 'Enter' && st.sel && getSelAnnot()?.type === 'text') { e.preventDefault(); startTextEdit(st.sel.pid, st.sel.aid); return; }
    if (st.sel && e.key.startsWith('Arrow')) {
      e.preventDefault();
      const d = e.shiftKey ? 10 : 1;
      const a = getSelAnnot();
      if (!e.repeat) pushUndo();
      moveBy(a, e.key === 'ArrowLeft' ? -d : e.key === 'ArrowRight' ? d : 0, e.key === 'ArrowUp' ? -d : e.key === 'ArrowDown' ? d : 0);
      renderAnnots(st.sel.pid);
      invalidateThumb(st.sel.pid);
      return;
    }
    const tool = TOOLS.find((t) => t.key === k);
    if (tool) { e.preventDefault(); setTool(tool.id); return; }
    if (e.key === 'PageDown' || e.key === 'PageUp') {
      e.preventDefault();
      const i = clamp(st.current + (e.key === 'PageDown' ? 1 : -1), 0, st.pages.length - 1);
      scrollToPage(st.pages[i].id);
    }
  };
  window.addEventListener('keydown', onKey);

  /* ================= init ================= */
  showSide(startTool === 'redact' ? 'search' : 'pages');
  rebuildThumbs();
  renderOutline();
  renderFormPanel();
  setTool(startTool || 'select');
  if (startTool === 'redact') toast('Redact: drag boxes over what to remove, or search (e.g. Email addresses) and choose “Redact all”. Content is deleted from the file when you save.', 'info', 9000);
  updateUndoButtons();
  st.scale = computeScale();
  applyGrid();
  layoutPages();
  zoomSel.value = st.zoom;
  updateStatus();
  if (import.meta.env.DEV) window.__pdfEditor = { st, buildPdf, rotatePages, movePages, insertBlank, commitForms, undo, redo };

  function destroy() {
    window.removeEventListener('keydown', onKey);
    window.removeEventListener('mouseup', endSelecting);
    document.removeEventListener('click', closeMenus);
    io.disconnect();
    thumbIo.disconnect();
    ro.disconnect();
    for (const d of allDocs) destroyDoc(d);
  }

  return {
    isDirty: () => st.dirty,
    destroy,
    onDropFiles: async (list) => {
      const pdfOrImg = list.filter((f) => /\.pdf$/i.test(f.name) || f.type === 'application/pdf' || isImg(f));
      if (!pdfOrImg.length) return false;
      if (!(await confirmDialog('Add to this document?', `Append ${pdfOrImg.length} file${pdfOrImg.length > 1 ? 's' : ''} to the end of “${st.fileName}”?`, 'Add pages'))) return true;
      await addFiles(pdfOrImg);
      return true;
    },
  };
}

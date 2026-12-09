import 'bootstrap-icons/font/bootstrap-icons.min.css';
import './styles.css';
import { h, $, toast, modal, confirmDialog, openWithHandle, pickFiles, isImageFile, icon } from './util.js';

const app = $('#app');
let current = null; // { destroy, isDirty, onDropFiles }

const MD_EXT = /\.(md|markdown|mdown|mkd|mdx)$/i;
const PDF_EXT = /\.pdf$/i;
const IMG_TYPE = /^image\/(png|jpe?g|gif|webp|bmp|svg\+xml|avif)$/i;

const OPEN_TYPES = [
  { description: 'Markdown, PDF or text', accept: { 'text/markdown': ['.md', '.markdown', '.mdx'], 'application/pdf': ['.pdf'], 'text/plain': ['.txt', '.csv', '.tsv', '.json', '.xml', '.yaml', '.yml', '.html', '.htm', '.css', '.js', '.ts', '.log', '.ini', '.toml', '.sql', '.py', '.sh'] } },
];

/** Read a file as text if it looks like text (UTF-8, no NUL bytes). Keeps BOM and line-ending info so saving is lossless. */
async function readTextFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const head = bytes.subarray(0, 8192);
  if (head.includes(0)) return null;
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  return {
    text: text.replace(/\r\n?/g, '\n'),
    bom,
    eol: /\r\n/.test(text) ? 'crlf' : 'lf',
    fileInfo: { size: file.size, lastModified: file.lastModified, type: file.type },
  };
}

/* ---------------- shell ---------------- */
const titleEl = h('div', { class: 'doc-title', id: 'docTitle' });
const closeBtn = h('button', { class: 'btn btn-ghost', hidden: true, onclick: () => goHome() }, icon('x-lg'), 'Close');
const themeBtn = h('button', { class: 'icon-btn', title: 'Toggle theme', 'aria-label': 'Toggle theme', onclick: toggleTheme }, icon('circle-half'));
const view = h('main', { class: 'view', id: 'view' });

/* Trust banner: always visible so it is clear where files go (nowhere). */
const trustText = h('span', { class: 'trust-text' });
const netMeter = h('button', { class: 'trust-net', title: 'Requests this page made to other servers since it opened (counted live by your browser)', onclick: () => showPrivacy() });
const trustBanner = h('div', { class: 'trust-banner', role: 'note' },
  trustText,
  netMeter,
  h('button', { class: 'trust-more', onclick: () => showPrivacy() }, 'How is this enforced?'));

/* Live proof: count every network request to another origin (there should never be any), and any
   attempt the Content Security Policy blocked. Both come from the browser itself. */
const net = { external: 0, blocked: 0 };
function updateNet() {
  const bad = net.external + net.blocked;
  netMeter.replaceChildren(bad ? icon('exclamation-triangle-fill') : icon('check-circle-fill'),
    bad ? ` ${net.external} external request${net.external === 1 ? '' : 's'}, ${net.blocked} blocked` : ' 0 external requests');
  netMeter.classList.toggle('bad', bad > 0);
}
function countEntries(list) {
  for (const e of list) {
    try { if (new URL(e.name).origin !== location.origin && !/^(data|blob):/.test(e.name)) net.external++; } catch { /* not a URL */ }
  }
  updateNet();
}
countEntries(performance.getEntriesByType('resource'));
try { new PerformanceObserver((l) => countEntries(l.getEntries())).observe({ type: 'resource', buffered: false }); } catch { /* unsupported */ }
document.addEventListener('securitypolicyviolation', () => { net.blocked++; updateNet(); });
function setTrust(fileOpen) {
  trustText.replaceChildren(icon('lock-fill'), fileOpen
    ? ' This file is processed only in your browser. Nothing is uploaded.'
    : ' Files are processed only in your browser. Nothing is uploaded.');
}

function showPrivacy() {
  const li = (t, d) => h('li', {}, h('strong', {}, t), ' ', d);
  modal({
    title: 'Your files stay on your device',
    body: h('div', { class: 'privacy-body' },
      h('ul', {},
        li('No server processing.', 'Opening, rendering, editing and saving all run as JavaScript inside this browser tab.'),
        li('No storage.', 'There is no database or account. Closing the tab discards the file from memory.'),
        li('Blocked by the browser.', 'A Content Security Policy forbids this page from connecting to any other server, so file contents cannot be sent elsewhere.'),
        li('Saving writes to your disk.', 'Save uses your browser’s download or “save to file” feature.'),
        li('Check it yourself.', 'Open your browser’s developer tools → Network tab while you work, or disconnect from the internet: everything keeps working.')),
      h('p', { class: 'muted small' }, `Live count: ${net.external} request(s) to other servers and ${net.blocked} blocked attempt(s) since this page opened. Images that a Markdown document links to on the web are not loaded; a placeholder shows their address instead.`)),
  });
}

app.append(
  h('header', { class: 'topbar' },
    h('button', { class: 'brand', onclick: () => goHome(), title: 'Home' },
      h('span', { class: 'brand-logo' }, icon('file-earmark-text-fill')),
      h('span', { class: 'brand-name' }, 'DocDesk')),
    titleEl,
    h('div', { class: 'topbar-actions' },
      closeBtn, themeBtn)),
  trustBanner,
  view);
setTrust(false);

function toggleTheme() {
  const root = document.documentElement;
  const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  root.dataset.theme = dark ? 'light' : 'dark';
  try { localStorage.setItem('fp-theme', root.dataset.theme); } catch {}
}

export function setTitle(text, dirty = false) {
  titleEl.replaceChildren(...(text ? [dirty ? icon('circle-fill', 'dirty-dot') : '', text] : []));
  document.title = text ? `${dirty ? '● ' : ''}${text} — DocDesk` : 'DocDesk';
}

async function closeCurrent() {
  if (current?.isDirty?.() && !(await confirmDialog('Discard changes?', 'You have unsaved changes. They will be lost because nothing is stored on a server.', 'Discard', true))) return false;
  current?.destroy?.();
  current = null;
  view.replaceChildren();
  return true;
}

async function goHome() {
  if (!(await closeCurrent())) return;
  closeBtn.hidden = true;
  setTrust(false);
  setTitle('');
  renderHome();
}

/* ---------------- tools ---------------- */
// Each tool is loaded only when used.
const TOOLS = {
  split: () => import('./tools/splitPdf.js').then((m) => m.splitTool),
  smartSplit: () => import('./tools/smartSplit.js').then((m) => m.smartSplitTool),
  images: () => import('./tools/pdfToImages.js').then((m) => m.pdfToImagesTool),
  text: () => import('./tools/extractText.js').then((m) => m.extractTextTool),
  markdown: () => import('./tools/pdfToMarkdown.js').then((m) => m.pdfToMarkdownTool),
  compress: () => import('./tools/compressPdf.js').then((m) => m.compressTool),
  sanitize: () => import('./tools/sanitizePdf.js').then((m) => m.sanitizeTool),
  stamp: () => import('./tools/stampPdf.js').then((m) => m.stampTool),
  protect: () => import('./tools/protectPdf.js').then((m) => m.protectTool),
  unlock: () => import('./tools/protectPdf.js').then((m) => m.unlockTool),
  ocr: () => import('./tools/ocrPdf.js').then((m) => m.ocrTool),
  forms: () => import('./tools/formDetect.js').then((m) => m.formDetectTool),
  repair: () => import('./tools/repairPdf.js').then((m) => m.repairTool),
};
async function runToolById(id, files) {
  const [{ runTool }, tool] = await Promise.all([import('./tools/toolDialog.js'), TOOLS[id]()]);
  runTool(tool, files, {
    // Results such as Markdown open straight in the app (unsaved, like a new document).
    openText: async (o) => {
      const text = o.text ?? (await o.data.text());
      openMarkdown({ text, name: o.name, isNew: true, kind: 'markdown' });
    },
  });
}
async function mergePdfs() {
  const files = await pickFiles({ accept: '.pdf,application/pdf,image/*,.tif,.tiff', multiple: true });
  if (files.length) openFiles(files);
}
function toolCard(iconName, title, desc, onclick, tag) {
  return h('button', { class: 'tool-card', onclick },
    h('span', { class: 'tool-card-icon', 'aria-hidden': 'true' }, icon(iconName)),
    h('span', { class: 'tool-card-text' }, h('strong', {}, title, tag ? h('span', { class: 'tool-tag' }, tag) : null), h('span', {}, desc)));
}
function toolsHub() {
  const group = (name, ...cards) => h('section', { class: 'tool-group' }, h('h3', {}, name), h('div', { class: 'tool-grid' }, cards));
  const inEditor = 'in editor';
  return h('div', { class: 'tools-hub' },
    h('h2', {}, 'PDF tools'),
    h('p', { class: 'muted small' }, 'Every tool runs in this tab — files are never uploaded.'),
    group('Organize',
      toolCard('union', 'Merge PDF', 'Combine PDFs and images, then drag pages into order', mergePdfs, inEditor),
      toolCard('scissors', 'Split PDF', 'By ranges, every N pages, or one file per page', () => runToolById('split')),
      toolCard('magic', 'Smart split', 'At bookmarks, blank separator pages, a text like “Invoice No”, or by size', () => runToolById('smartSplit')),
      toolCard('grid-3x2-gap', 'Organize pages', 'Reorder, rotate, delete, duplicate or add blank pages', openDialog, inEditor)),
    group('Optimize',
      toolCard('file-earmark-zip', 'Compress PDF', 'Smaller file, text and vectors untouched — images resized to what the page needs', () => runToolById('compress')),
      toolCard('wrench-adjustable', 'Repair PDF', 'Recover a damaged or truncated file and write a clean copy', () => runToolById('repair'))),
    group('Convert',
      toolCard('images', 'Images to PDF', 'JPG, PNG, WebP, TIFF (multi-page scans)… into one PDF', imagesToPdf),
      toolCard('file-earmark-image', 'PDF to JPG / PNG', 'Every page as an image, or extract embedded images', () => runToolById('images')),
      toolCard('markdown', 'PDF to Markdown', 'Headings, lists, tables, bold and links — opens in the Markdown editor', () => runToolById('markdown')),
      toolCard('file-earmark-text', 'Extract text', 'All text into a plain .txt file', () => runToolById('text')),
      toolCard('card-text', 'OCR', 'Make scans and photos searchable — English and Arabic, offline', () => runToolById('ocr'))),
    group('Edit',
      toolCard('pencil-square', 'Edit PDF', 'Change existing text, add text, images, shapes, signatures', openDialog, inEditor),
      toolCard('droplet-half', 'Watermark & page numbers', 'Text or image watermark, tiling, page-number formats', () => runToolById('stamp')),
      toolCard('ui-checks-grid', 'Detect form fields', 'Turn printed lines, boxes and ☐ marks into fillable fields', () => runToolById('forms'))),
    group('Privacy',
      toolCard('eye-slash-fill', 'Redact', 'Permanently delete text, image areas and shapes — or every email, phone or account number', openForRedaction, inEditor),
      toolCard('shield-check', 'Sanitize', 'Remove scripts, attachments, metadata, hidden layers and old versions', () => runToolById('sanitize'))),
    group('Security',
      toolCard('shield-lock', 'Protect PDF', 'Password and permissions, AES-256 encrypted in the tab', () => runToolById('protect')),
      toolCard('unlock', 'Unlock PDF', 'Remove a password or restrictions — text and fonts stay intact', () => runToolById('unlock'))));
}

/* ---------------- home ---------------- */
function renderHome() {
  const card = (iconName, title, desc, onclick) => h('button', { class: 'home-card', onclick },
    h('span', { class: 'home-card-icon' }, icon(iconName)), h('strong', {}, title), h('span', {}, desc));

  view.replaceChildren(h('div', { class: 'home' },
    h('section', { class: 'hero' },
      h('div', { class: 'eyebrow' }, 'Private file workspace · runs in your browser'),
      h('h1', {},'View & edit files, ', h('span', { class: 'accent' }, 'privately.')),
      h('p', { class: 'lead' }, 'Markdown and PDF editor that runs entirely in your browser. No accounts, no uploads, no database.')),
    h('div', { class: 'dropzone', id: 'dropzone', tabindex: 0, onclick: openDialog, onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDialog(); } } },
      h('div', { class: 'dz-icon' }, icon('cloud-arrow-up')),
      h('div', { class: 'dz-title' }, 'Drop a file here or click to open'),
      h('div', { class: 'dz-sub' }, '.pdf · .md · any text file (.txt, .json, .csv, code…) · images (to build a PDF)')),
    h('div', { class: 'home-cards' },
      card('file-earmark-plus', 'New Markdown', 'Start a blank document with live preview', () => openMarkdown({ text: SAMPLE_MD, name: 'untitled.md', isNew: true, kind: 'markdown' })),
      card('file-earmark-pdf', 'Open PDF', 'View, annotate, sign, fill forms, reorder pages', openDialog),
      card('images', 'Images → PDF', 'Combine images into a single PDF', imagesToPdf)),
    toolsHub(),
    h('ul', { class: 'features' },
      h('li', {}, icon('lightning-charge'), ' Fast: lazy page rendering, no server round-trips'),
      h('li', {}, icon('lock'), ' Private: files never leave this tab'),
      h('li', {}, icon('floppy'), ' Save back to the original file (Chrome/Edge) or download'))));
}

async function openDialog() {
  const r = await openWithHandle(OPEN_TYPES);
  if (r) openFiles([r.file], r.handle ? [r.handle] : []);
}

/** Open a PDF straight into the editor's Redact tool. */
async function openForRedaction() {
  const [file] = await pickFiles({ accept: '.pdf,application/pdf' });
  if (file) openPdf({ files: [file], handle: null, startTool: 'redact' });
}

async function imagesToPdf() {
  const files = await pickFiles({ accept: 'image/*,.tif,.tiff', multiple: true });
  if (files.length) openFiles(files);
}

/* ---------------- routing by file type ---------------- */
async function openFiles(files, handles = []) {
  files = files.filter(Boolean);
  if (!files.length) return;
  // If the current view accepts additional files (e.g. merge into PDF), let it.
  if (current?.onDropFiles && (await current.onDropFiles(files))) return;

  const first = files[0];
  const handle = handles[0] || null;
  if (PDF_EXT.test(first.name) || first.type === 'application/pdf') {
    return openPdf({ files, handle });
  }
  if (files.every((f) => IMG_TYPE.test(f.type) || isImageFile(f))) {
    return openPdf({ files, handle: null, name: 'images.pdf' });
  }
  if (first.size > 20 * 1024 * 1024) return toast('That file is too large to edit as text (> 20 MB).', 'error');
  const t = await readTextFile(first);
  if (t) return openMarkdown({ ...t, name: first.name, handle, kind: MD_EXT.test(first.name) ? 'markdown' : 'text' });
  toast(`Unsupported file type: ${first.name} (not a PDF, image or text file)`, 'error');
}

async function openMarkdown(opts) {
  if (!(await closeCurrent())) return;
  const { createMarkdownEditor } = await import('./md/mdEditor.js');
  closeBtn.hidden = false;
  setTrust(true);
  current = createMarkdownEditor(view, { ...opts, setTitle });
}

async function openPdf(opts) {
  if (!(await closeCurrent())) return;
  closeBtn.hidden = false;
  setTrust(true);
  view.replaceChildren(h('div', { class: 'loading' }, h('div', { class: 'spinner' }), 'Opening…'));
  try {
    const { createPdfEditor } = await import('./pdf/pdfEditor.js');
    view.replaceChildren();
    current = await createPdfEditor(view, { ...opts, setTitle });
  } catch (e) {
    console.error(e);
    toast(`Could not open file: ${e.message || e}`, 'error', 6000);
    current = null;
    goHome();
  }
}

/* ---------------- global drag & drop ---------------- */
let dragDepth = 0;
const dropOverlay = h('div', { class: 'drop-overlay' }, h('div', {}, 'Drop to open'));
document.body.append(dropOverlay);
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
window.addEventListener('dragenter', (e) => {
  if (!hasFiles(e)) return;
  dragDepth++;
  dropOverlay.firstChild.textContent = current?.onDropFiles ? 'Drop to add to document' : 'Drop to open';
  dropOverlay.classList.add('show');
});
window.addEventListener('dragleave', (e) => { if (hasFiles(e) && --dragDepth <= 0) { dragDepth = 0; dropOverlay.classList.remove('show'); } });
window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener('drop', async (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  dropOverlay.classList.remove('show');
  const items = [...e.dataTransfer.items].filter((i) => i.kind === 'file');
  // Grab handles (Chromium) synchronously-ish so "Save" can write back to the file.
  const handlePromises = items.map((i) => (i.getAsFileSystemHandle ? i.getAsFileSystemHandle().catch(() => null) : Promise.resolve(null)));
  const files = [...e.dataTransfer.files];
  const handles = (await Promise.all(handlePromises)).filter((x) => x && x.kind === 'file');
  openFiles(files, handles);
});

window.addEventListener('beforeunload', (e) => {
  if (current?.isDirty?.()) { e.preventDefault(); e.returnValue = ''; }
});

// Keyboard: Ctrl/Cmd+O opens a file from anywhere.
window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') { e.preventDefault(); openDialog(); }
});

const SAMPLE_MD = `---
title: Untitled document
author:
tags: [notes]
---

# Untitled document

Start typing **Markdown** on the left — the preview updates live on the right.

## Quick reference

- *Italic*, **bold**, ~~strike~~, \`inline code\`
- [Links](https://example.com) and images
- [ ] Task lists (click the box in the preview to toggle)
- [x] Tables, code blocks with syntax highlighting

| Shortcut | Action |
| --- | --- |
| Ctrl+B / Ctrl+I | Bold / Italic |
| Ctrl+K | Link |
| Ctrl+S | Save |

\`\`\`js
function hello(name) {
  return \`Hello, \${name}!\`;
}
\`\`\`

> Everything happens in your browser. Nothing is uploaded.
`;

renderHome();

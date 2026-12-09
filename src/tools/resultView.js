// Result screen shown after a tool runs, before anything is saved: what changed (before → after
// sizes and page counts, a list of changes), every output file, and a preview of the document —
// side by side with the original when the tool changed one file into another.
import { h, modal, saveBlob, toast, formatBytes, baseName, icon, filePasswords, knownPassword } from '../util.js';
import { openPdfjs, closePdfjs } from '../pdf/pdfjs.js';
import { makeZip } from './zip.js';

const kindOf = (o) => {
  const n = o.name.toLowerCase(), t = (o.type || o.data?.type || '').toLowerCase();
  if (n.endsWith('.pdf') || t.includes('pdf')) return 'pdf';
  if (/\.(png|jpe?g|webp)$/.test(n) || t.startsWith('image/')) return 'image';
  if (n.endsWith('.md')) return 'markdown';
  if (/\.(txt|csv|json)$/.test(n) || t.startsWith('text/')) return 'text';
  return 'other';
};
const ICON = { pdf: 'file-earmark-pdf', image: 'file-earmark-image', markdown: 'markdown', text: 'file-earmark-text', other: 'file-earmark-zip' };
const toBlob = (o) => (o.data instanceof Blob ? o.data : new Blob([o.data], { type: o.type || 'application/octet-stream' }));
const bytesOf = async (x) => new Uint8Array(x instanceof Blob ? await x.arrayBuffer() : x);

async function pageCount(blobOrBytes) {
  try {
    const d = await openPdfjs(await bytesOf(blobOrBytes), knownPassword(blobOrBytes));
    const n = d.numPages;
    closePdfjs(d);
    return n;
  } catch { return null; }
}

function delta(before, after) {
  if (!before || after == null) return null;
  const pct = Math.round(((after - before) / before) * 100);
  const cls = pct < 0 ? 'good' : pct > 0 ? 'warn' : 'same';
  return h('span', { class: `res-delta ${cls}` }, pct === 0 ? 'same size' : `${pct > 0 ? '+' : '−'}${Math.abs(pct)}%`);
}

let mdCssInjected = false;
async function ensureMdCss() {
  if (mdCssInjected) return;
  const { MD_CSS } = await import('../md/mdStyles.js');
  document.head.append(h('style', { id: 'res-md-css' }, MD_CSS));
  mdCssInjected = true;
}

/* ---------------- PDF preview (lazy pages, optional before/after) ---------------- */
function pdfPreview(host, after, before, mode, scroller = host) {
  const docs = [];
  let io = null;
  let dead = false;
  (async () => {
    const open = async (x) => { const d = await openPdfjs(await bytesOf(x), knownPassword(x)); docs.push(d); return d; };
    const A = await open(after);
    const B = before && mode !== 'after' ? await open(before) : null;
    if (dead) return;
    const showBefore = mode === 'before' && B;
    const cols = mode === 'compare' && B ? [B, A] : [showBefore ? B : A];
    const n = Math.min(300, Math.max(...cols.map((d) => d.numPages)));
    const grid = h('div', { class: `res-pages cols-${cols.length}` });
    if (cols.length === 2) grid.append(h('div', { class: 'res-col-head' }, 'Before'), h('div', { class: 'res-col-head' }, 'After'));
    io = new IntersectionObserver((entries) => {
      for (const e of entries) if (e.isIntersecting) { io.unobserve(e.target); e.target.__render?.(); }
    }, { root: scroller, rootMargin: '400px 0px' });
    const first = await A.getPage(1);
    const vp0 = first.getViewport({ scale: 1 });
    for (let i = 1; i <= n; i++) {
      for (const d of cols) {
        const cell = h('div', { class: 'res-page', style: { aspectRatio: `${vp0.width} / ${vp0.height}` } }, h('span', { class: 'res-page-no' }, i <= d.numPages ? `${i}` : '—'));
        if (i <= d.numPages) {
          cell.__render = async () => {
            if (dead) return;
            const page = await d.getPage(i);
            const w = Math.max(120, cell.clientWidth || 300);
            const vp1 = page.getViewport({ scale: 1 });
            const scale = (w * Math.min(2, devicePixelRatio || 1)) / vp1.width;
            const vp = page.getViewport({ scale });
            const c = h('canvas', { width: Math.ceil(vp.width), height: Math.ceil(vp.height) });
            cell.style.aspectRatio = `${vp1.width} / ${vp1.height}`;
            const ctx = c.getContext('2d');
            ctx.fillStyle = '#fff';
            ctx.fillRect(0, 0, c.width, c.height);
            await page.render({ canvasContext: ctx, canvas: c, viewport: vp, intent: 'print' }).promise.catch(() => {});
            if (!dead) cell.prepend(c);
            page.cleanup();
          };
          io.observe(cell);
        } else cell.classList.add('missing');
        grid.append(cell);
      }
    }
    host.replaceChildren(grid);
    if (n < Math.max(...cols.map((d) => d.numPages))) host.append(h('p', { class: 'muted small' }, `Showing the first ${n} pages.`));
  })().catch((e) => { host.replaceChildren(h('p', { class: 'muted' }, `Preview not available: ${e.message || e}`)); });
  return () => { dead = true; io?.disconnect(); docs.forEach(closePdfjs); };
}

/* ---------------- the screen ---------------- */
/**
 * Returns 'back' (change options and run again) or null (closed).
 * out: [{ name, data, type?, note?, text?, open? }] with optional out.summary, out.details[], out.compare
 */
export async function showResult(tool, files, out, hooks = {}) {
  const items = out.map((o, i) => ({ ...o, i, kind: kindOf(o), blob: toBlob(o), saved: false }));
  // Protected outputs carry their password so the preview can open them (kept in memory only).
  for (const it of items) if (it.password != null) filePasswords.set(it.blob, it.password);
  const inSize = files.reduce((t, f) => t + f.size, 0);
  const outSize = items.reduce((t, it) => t + it.blob.size, 0);
  // An output PDF can be shown next to the PDF it was made from: its `from` index, or the only input
  // when one file goes in and one comes out.
  if (files.length === 1 && items.length === 1 && items[0].from == null) items[0].from = 0;
  const sourceOf = (it) => (out.compare !== false && it.kind === 'pdf' && it.from != null && /\.pdf$/i.test(files[it.from]?.name || '') ? files[it.from] : null);
  const comparable = items.some(sourceOf);
  const urls = [];
  let cleanup = () => {};

  /* stats */
  const stats = h('div', { class: 'res-stats' });
  const statBox = (label, main, sub, extra) => h('div', { class: 'res-stat' }, h('span', { class: 'res-stat-label' }, label), h('strong', {}, main), sub ? h('span', { class: 'muted small' }, sub) : null, extra || null);
  const inLabel = files.length === 1 ? files[0].name : `${files.length} files`;
  const beforeBox = statBox('Before', formatBytes(inSize), inLabel);
  // A size change only means something when PDFs come out of PDFs (not for PDF → text or images).
  const converted = items.some((it) => it.kind !== 'pdf');
  const afterBox = statBox(converted ? 'Output' : 'After', formatBytes(outSize), items.length === 1 ? items[0].name : `${items.length} files`, converted || out.noDelta ? null : delta(inSize, outSize));
  if (converted) beforeBox.firstChild.textContent = 'Original';
  // Text made from one PDF can be read next to that PDF.
  const textSource = files.length === 1 && /\.pdf$/i.test(files[0].name) && out.compare !== false ? files[0] : null;
  let textMode = textSource ? 'compare' : 'result';
  stats.append(beforeBox, h('span', { class: 'res-arrow', 'aria-hidden': 'true' }, icon('arrow-right')), afterBox);
  // Page counts (async)
  (async () => {
    const pdfIns = files.filter((f) => /\.pdf$/i.test(f.name));
    const inPages = (await Promise.all(pdfIns.map(pageCount))).reduce((t, n) => t + (n || 0), 0);
    if (inPages) beforeBox.querySelector('.muted').textContent += ` · ${inPages} page${inPages === 1 ? '' : 's'}`;
    const pdfOuts = items.filter((it) => it.kind === 'pdf');
    if (pdfOuts.length) {
      const counts = await Promise.all(pdfOuts.map((it) => pageCount(it.blob)));
      pdfOuts.forEach((it, k) => { it.pages = counts[k]; it.metaEl && (it.metaEl.textContent = meta(it)); });
      const total = counts.reduce((t, n) => t + (n || 0), 0);
      afterBox.querySelector('.muted').textContent += ` · ${total} page${total === 1 ? '' : 's'}`;
    } else if (items.every((it) => it.kind === 'image')) {
      afterBox.querySelector('.muted').textContent = `${items.length} image${items.length === 1 ? '' : 's'}`;
    }
  })();

  /* changes */
  const details = out.details?.length ? h('ul', { class: 'res-details' }, out.details.map((d) => h('li', {}, d))) : null;
  const summary = out.summary ? h('p', { class: 'res-summary' }, out.summary) : null;

  /* file list */
  const sizeOf = (it) => (it.from != null && files.length > 1 && files[it.from] ? `${formatBytes(files[it.from].size)} → ${formatBytes(it.blob.size)}` : formatBytes(it.blob.size));
  const meta = (it) => [sizeOf(it), it.pages ? `${it.pages} page${it.pages === 1 ? '' : 's'}` : null, it.dims || null, it.note || null].filter(Boolean).join(' · ');
  const list = h('div', { class: 'res-list', role: 'listbox', 'aria-label': 'Output files' });
  const preview = h('div', { class: 'res-preview' });
  const viewBar = h('div', { class: 'res-viewbar' });
  let current = null;
  let viewMode = comparable ? 'compare' : 'after';

  const saveItem = async (it, btn) => {
    const r = await saveBlob(it.blob, it.name);
    if (!r) return;
    it.saved = true;
    if (btn) { btn.replaceChildren(icon('check-lg'), 'Saved'); btn.classList.add('saved'); }
    toast(`Saved ${r.name}`, 'success');
  };

  for (const it of items) {
    const thumb = h('span', { class: 'res-thumb' }, icon(ICON[it.kind]));
    if (it.kind === 'image') {
      const u = URL.createObjectURL(it.blob);
      urls.push(u);
      thumb.replaceChildren(h('img', { src: u, alt: '' }));
      const im = new Image();
      im.onload = () => { it.dims = `${im.naturalWidth}×${im.naturalHeight}px`; if (it.metaEl) it.metaEl.textContent = meta(it); };
      im.src = u;
    }
    it.metaEl = h('span', { class: 'muted small' }, meta(it));
    const saveBtn = h('button', { class: 'btn btn-sm', title: `Save ${it.name}`, onclick: (e) => { e.stopPropagation(); saveItem(it, saveBtn); } }, 'Save');
    it.row = h('div', { class: 'res-item', role: 'option', tabindex: 0, onclick: () => select(it), onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(it); } } },
      thumb, h('span', { class: 'res-item-text' }, h('strong', { title: it.name }, it.name), it.metaEl), saveBtn);
    list.append(it.row);
  }

  async function renderPreview() {
    cleanup();
    cleanup = () => {};
    const it = current;
    preview.replaceChildren(h('div', { class: 'res-loading muted' }, 'Loading preview…'));
    viewBar.replaceChildren();
    if (it.kind === 'pdf') {
      const src = sourceOf(it);
      if (src) {
        const seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Preview mode' },
          [['compare', 'Side by side'], ['before', 'Before'], ['after', 'After']].map(([m, l]) =>
            h('button', { class: `seg-btn ${viewMode === m ? 'active' : ''}`, 'aria-pressed': String(viewMode === m), onclick: () => { viewMode = m; renderPreview(); } }, l)));
        viewBar.append(seg);
      }
      cleanup = pdfPreview(preview, it.blob, src, src ? viewMode : 'after');
    } else if (it.kind === 'image') {
      const u = URL.createObjectURL(it.blob);
      urls.push(u);
      preview.replaceChildren(h('div', { class: 'res-image' }, h('img', { src: u, alt: it.name })));
    } else if (it.kind === 'markdown' || it.kind === 'text') {
      const text = it.text ?? (await it.blob.text());
      if (current !== it) return;
      const pre = h('pre', { class: 'res-text' }, text.length > 200_000 ? `${text.slice(0, 200_000)}\n…` : text);
      let shown = pre;
      // Optional original PDF on the left, in its own scroll pane.
      const left = h('div', { class: 'res-split-pane' }, h('div', { class: 'res-col-head' }, 'Original'));
      const right = h('div', { class: 'res-split-pane' }, h('div', { class: 'res-col-head' }, 'Output'));
      const pdfHost = h('div', {});
      left.append(pdfHost);
      let stopPdf = null;
      const show = () => {
        if (textSource && textMode === 'compare') {
          right.replaceChildren(right.firstChild, shown);
          preview.classList.add('split');
          preview.replaceChildren(h('div', { class: 'res-split' }, left, right));
          if (!stopPdf) { pdfHost.replaceChildren(h('div', { class: 'res-loading muted' }, 'Loading…')); stopPdf = pdfPreview(pdfHost, textSource, null, 'after', left); }
        } else {
          preview.classList.remove('split');
          preview.replaceChildren(shown);
        }
      };
      cleanup = () => { stopPdf?.(); preview.classList.remove('split'); };
      const segOf = (opts, active, pick) => {
        const seg = h('div', { class: 'seg', role: 'group' }, opts.map(([v, l]) =>
          h('button', { class: `seg-btn ${v === active ? 'active' : ''}`, onclick: (e) => { seg.querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b === e.target)); pick(v); } }, l)));
        return seg;
      };
      if (it.kind === 'markdown') {
        await ensureMdCss();
        const { renderMarkdown } = await import('../md/mdEditor.js');
        if (current !== it) return;
        const art = h('article', { class: 'markdown-body res-md' });
        art.append(renderMarkdown(text.slice(0, 300_000)).frag);
        shown = art;
        viewBar.append(segOf([['r', 'Rendered'], ['s', 'Markdown source']], 'r', (v) => { shown = v === 'r' ? art : pre; show(); }));
      }
      if (textSource) viewBar.append(segOf([['compare', 'Side by side with the PDF'], ['result', 'Output only']], textMode, (v) => { textMode = v; show(); }));
      show();
    } else preview.replaceChildren(h('p', { class: 'muted' }, 'No preview for this file type.'));
  }

  function select(it) {
    if (current === it) return;
    current = it;
    for (const x of items) { x.row.classList.toggle('active', x === it); x.row.setAttribute('aria-selected', String(x === it)); }
    renderPreview();
  }

  const body = h('div', { class: 'res' },
    stats, summary, details,
    h('div', { class: `res-main ${items.length > 1 ? 'has-list' : ''}` },
      items.length > 1 ? list : null,
      h('div', { class: 'res-right' }, viewBar, preview)));

  const multi = items.length > 1;
  const openable = hooks.openText ? items.find((it) => it.open || it.kind === 'markdown') : null;
  const actions = [
    { label: [icon('arrow-left'), 'Change options'], value: 'back' },
    { label: 'Close', value: null },
  ];
  if (openable) actions.push({ label: 'Open in Markdown editor', value: 'open', primary: !multi });
  actions.push({
    label: multi ? `Save all (${items.length} files, ZIP)` : `Save ${items[0].kind === 'pdf' ? 'PDF' : 'file'}`,
    primary: !openable || multi,
    onClick: async () => {
      if (multi) {
        const zipName = tool.zipName?.(files) || `${baseName(files[0].name)}.zip`;
        const zip = await makeZip(out);
        const r = await saveBlob(zip, zipName, { types: [{ description: 'ZIP archive', accept: { 'application/zip': ['.zip'] } }] });
        if (!r) return false;
        toast(`Saved ${items.length} files in ${r.name}`, 'success');
      } else {
        const r = await saveBlob(items[0].blob, items[0].name);
        if (!r) return false;
        toast(`Saved ${r.name}`, 'success');
      }
      return true;
    },
    value: 'saved',
  });

  select(items[0]);
  const r = await modal({ title: `${tool.title} — result`, body, wide: 'xl', actions });
  cleanup();
  urls.forEach((u) => URL.revokeObjectURL(u));
  if (r === 'open') { hooks.openText(openable); return null; }
  return r === 'back' ? 'back' : null;
}

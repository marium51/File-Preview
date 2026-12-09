// Small DOM + file helpers. Everything stays in the browser.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/** Hyperscript-style element builder. */
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

/** A Bootstrap Icons glyph (self-hosted font), e.g. icon('search'). Decorative: hidden from screen readers. */
/** Passwords that opened protected PDFs, per File/Blob, so a file is asked for only once per session in memory. */
export const filePasswords = new WeakMap();
/** pdf.js password callback that answers with a known password once, then gives up. */
export const knownPassword = (x) => (wrong) => (!wrong && filePasswords.has(x) ? filePasswords.get(x) : null);

export const icon = (name, cls = '') => h('i', { class: `bi bi-${name}${cls ? ` ${cls}` : ''}`, 'aria-hidden': 'true' });

let uidN = 0;
export const uid = (p = 'id') => `${p}${Date.now().toString(36)}${(uidN++).toString(36)}`;

export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

export function debounce(fn, ms) {
  let t;
  const d = (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
  d.cancel = () => clearTimeout(t);
  return d;
}

export function isTypingTarget(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

export function formatBytes(n) {
  if (!Number.isFinite(n)) return '';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}

export const baseName = (name) => name.replace(/\.[^.]+$/, '');

/* ---------- toasts ---------- */
let toastHost;
export function toast(msg, type = 'info', ms = 3200) {
  if (!toastHost) { toastHost = h('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' }); document.body.append(toastHost); }
  const t = h('div', { class: `toast toast-${type}` }, msg);
  toastHost.append(t);
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 300); }, ms);
}

/* ---------- modal ---------- */
/**
 * modal({ title, body: Node, actions: [{label, value, primary, danger}], wide })
 * Resolves with the clicked action's value (or null when dismissed).
 * An action may provide `onClick()` returning false to keep the dialog open.
 */
export function modal({ title, body, actions = [{ label: 'Close', value: null }], wide = false, onOpen }) {
  return new Promise((resolve) => {
    const prevFocus = document.activeElement;
    const close = (v) => { overlay.remove(); document.removeEventListener('keydown', onKey, true); prevFocus?.focus?.(); resolve(v); };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(null); } };
    const footer = h('div', { class: 'modal-actions' },
      actions.map((a) => h('button', {
        class: `btn ${a.primary ? 'btn-primary' : ''} ${a.danger ? 'btn-danger' : ''}`,
        onclick: async () => {
          if (a.onClick && (await a.onClick()) === false) return;
          close(a.value === undefined ? a.label : a.value);
        },
      }, a.label)));
    const dlg = h('div', { class: `modal ${wide === 'xl' ? 'modal-xl' : wide ? 'modal-wide' : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
      h('div', { class: 'modal-head' }, h('h2', {}, title), h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: () => close(null) }, icon('x-lg'))),
      h('div', { class: 'modal-body' }, body),
      footer);
    const overlay = h('div', { class: 'modal-overlay', onmousedown: (e) => { if (e.target === overlay) close(null); } }, dlg);
    document.body.append(overlay);
    document.addEventListener('keydown', onKey, true);
    onOpen?.(dlg, close);
    (dlg.querySelector('input,textarea,select') || footer.querySelector('.btn-primary') || footer.lastChild)?.focus();
  });
}

export async function confirmDialog(title, message, okLabel = 'OK', danger = false) {
  const r = await modal({ title, body: h('p', {}, message), actions: [{ label: 'Cancel', value: false }, { label: okLabel, value: true, primary: !danger, danger }] });
  return r === true;
}

export async function promptDialog(title, label, value = '', type = 'text') {
  const input = h('input', { class: 'input', type, value });
  const body = h('label', { class: 'field' }, h('span', {}, label), input);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.closest('.modal').querySelector('.btn-primary').click(); });
  const r = await modal({ title, body, actions: [{ label: 'Cancel', value: null }, { label: 'OK', primary: true, onClick: () => true, value: '__ok' }] });
  return r === '__ok' ? input.value : null;
}

/* ---------- files ---------- */
export function pickFiles({ accept = '', multiple = false } = {}) {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept, multiple, style: { display: 'none' } });
    input.addEventListener('change', () => { resolve([...input.files]); input.remove(); });
    input.addEventListener('cancel', () => { resolve([]); input.remove(); });
    document.body.append(input);
    input.click();
  });
}

/** Open a file, using the File System Access API (keeps a handle for "Save" write-back) when available. */
export async function openWithHandle(types) {
  if (window.showOpenFilePicker && window.self === window.top) {
    try {
      const [handle] = await window.showOpenFilePicker({ types, excludeAcceptAllOption: false, multiple: false });
      return { file: await handle.getFile(), handle };
    } catch (e) {
      if (e.name === 'AbortError') return null;
    }
  }
  const accept = types.flatMap((t) => Object.values(t.accept).flat()).join(',');
  const [file] = await pickFiles({ accept });
  return file ? { file, handle: null } : null;
}

export function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: name, style: { display: 'none' } });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/**
 * Save a blob. Writes back to `handle` if we have one; otherwise offers a native
 * "Save as" picker where supported, falling back to a normal download.
 * Returns { handle, name } or null if the user cancelled.
 */
export async function saveBlob(blob, name, { handle = null, types, forcePicker = false } = {}) {
  if (handle && !forcePicker) {
    try {
      if ((await handle.queryPermission?.({ mode: 'readwrite' })) !== 'granted') {
        if ((await handle.requestPermission?.({ mode: 'readwrite' })) !== 'granted') throw new Error('denied');
      }
      const w = await handle.createWritable();
      await w.write(blob);
      await w.close();
      return { handle, name: handle.name };
    } catch (e) { /* fall through to picker/download */ }
  }
  if (window.showSaveFilePicker && window.self === window.top) {
    try {
      const fh = await window.showSaveFilePicker({ suggestedName: name, types });
      const w = await fh.createWritable();
      await w.write(blob);
      await w.close();
      return { handle: fh, name: fh.name };
    } catch (e) {
      if (e.name === 'AbortError') return null;
    }
  }
  downloadBlob(blob, name);
  return { handle: null, name };
}

export const readAsArrayBuffer = (file) => file.arrayBuffer();

export function readAsDataURL(blob) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = rej;
    r.readAsDataURL(blob);
  });
}

export function loadImage(src) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = rej;
    img.src = src;
  });
}

export function dataUrlToBytes(dataUrl) {
  const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Normalise any browser-decodable image to PNG/JPEG data URL + natural size. */
export async function normalizeImage(file) {
  const src = await readAsDataURL(file);
  const img = await loadImage(src);
  if (/^data:image\/(png|jpeg)/.test(src)) return { dataUrl: src, width: img.naturalWidth, height: img.naturalHeight };
  const c = document.createElement('canvas');
  c.width = img.naturalWidth || 800;
  c.height = img.naturalHeight || 600;
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return { dataUrl: c.toDataURL('image/png'), width: c.width, height: c.height };
}

export const isTiff = (f) => /^image\/tiff?$/i.test(f.type || '') || /\.tiff?$/i.test(f.name || '');
export const isImageFile = (f) => isTiff(f) || /^image\/(png|jpe?g|gif|webp|bmp|svg\+xml|avif)$/i.test(f.type || '');

/** One or more page images from an image file (multi-page TIFFs give several). */
export async function imageFilePages(file) {
  if (isTiff(file)) {
    const { decodeTiff } = await import('./tiff.js');
    return decodeTiff(file);
  }
  return [await normalizeImage(file)];
}

export function hexToRgb01(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '#000000');
  const n = parseInt(m ? m[1] : '000000', 16);
  return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255];
}

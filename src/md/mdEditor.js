import { Marked } from 'marked';
import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/common';
import { h, toast, saveBlob, debounce, baseName, promptDialog, modal, formatBytes, icon } from '../util.js';
import { parseFrontMatter, buildFrontMatter, displayValue } from './frontmatter.js';
import { MD_CSS } from './mdStyles.js';

const SAVE_TYPES = [{ description: 'Markdown', accept: { 'text/markdown': ['.md', '.markdown'] } }];

const marked = new Marked({ gfm: true, breaks: false });

function slugify(text, used) {
  let s = text.toLowerCase().trim().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s+/g, '-') || 'section';
  let out = s, n = 1;
  while (used.has(out)) out = `${s}-${n++}`;
  used.add(out);
  return out;
}

const escapeHtml = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** Render markdown to sanitized HTML with heading ids and highlighted code. */
export function renderMarkdown(src) {
  const fm = parseFrontMatter(src);
  const raw = marked.parse(fm.body);
  const clean = DOMPurify.sanitize(raw, { ADD_ATTR: ['target'], USE_PROFILES: { html: true } });
  const tpl = document.createElement('template');
  tpl.innerHTML = clean;
  const frag = tpl.content;
  const used = new Set();
  const toc = [];
  frag.querySelectorAll('h1,h2,h3,h4,h5,h6').forEach((el) => {
    el.id = slugify(el.textContent, used);
    toc.push({ level: +el.tagName[1], text: el.textContent, id: el.id });
  });
  frag.querySelectorAll('pre code').forEach((el) => {
    const lang = /language-([\w+#-]+)/.exec(el.className)?.[1];
    try {
      const res = lang && hljs.getLanguage(lang) ? hljs.highlight(el.textContent, { language: lang }) : hljs.highlightAuto(el.textContent);
      el.innerHTML = res.value;
      el.classList.add('hljs');
    } catch { /* leave plain */ }
  });
  frag.querySelectorAll('a[href]').forEach((a) => {
    if (!a.getAttribute('href').startsWith('#')) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
  });
  // Nothing may be fetched from another server (the page's CSP blocks it anyway): show remote
  // images as a placeholder with their address instead of a broken image.
  const local = (u) => !u || /^(data:|blob:|#)/i.test(u.trim());
  frag.querySelectorAll('img').forEach((img) => {
    const src = img.getAttribute('src') || '';
    img.removeAttribute('srcset');
    if (local(src)) return;
    const ph = document.createElement('span');
    ph.className = 'remote-img';
    ph.title = `Not loaded: this app never contacts other servers.\n${src}`;
    ph.append(icon('image'), ` ${img.getAttribute('alt') || 'Image'} — remote image not loaded`);
    img.replaceWith(ph);
  });
  frag.querySelectorAll('video, audio, source, track, iframe, object, embed').forEach((el) => {
    for (const attr of ['src', 'poster', 'data']) if (el.hasAttribute(attr) && !local(el.getAttribute(attr))) el.removeAttribute(attr);
  });
  frag.querySelectorAll('input[type=checkbox]').forEach((cb, i) => { cb.removeAttribute('disabled'); cb.dataset.task = i; });
  const shown = fm.entries.filter((e) => displayValue(e).trim());
  if (shown.length) {
    // Front matter (document properties) shown as a table, like GitHub does.
    const table = document.createElement('table');
    table.className = 'fm-table';
    for (const e of shown) {
      const tr = table.insertRow();
      const th = document.createElement('th');
      th.textContent = e.key;
      tr.append(th);
      tr.insertCell().textContent = displayValue(e);
    }
    frag.prepend(table);
  }
  return { frag, toc, fm };
}

export function exportHtml(src, fallbackTitle) {
  const { frag, fm } = renderMarkdown(src);
  const get = (k) => { const e = fm.entries.find((x) => x.key.toLowerCase() === k); return e ? displayValue(e) : ''; };
  const title = get('title') || fallbackTitle;
  const metas = [['author', get('author')], ['description', get('description') || get('summary')], ['keywords', get('tags') || get('keywords')]]
    .filter(([, v]) => v).map(([n, v]) => `<meta name="${n}" content="${escapeHtml(v)}">`).join('\n');
  const div = document.createElement('div');
  div.append(frag);
  div.querySelectorAll('input[type=checkbox]').forEach((cb) => cb.setAttribute('disabled', ''));
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
${metas}
<style>
body{margin:0;background:#fff;color:#1f2328}
@media (prefers-color-scheme:dark){body{background:#0d1117;color:#e6edf3}}
main{max-width:860px;margin:0 auto;padding:40px 24px}
${MD_CSS}
@media print{main{padding:0;max-width:none}}
</style></head>
<body><main class="markdown-body">${div.innerHTML}</main></body></html>`;
}

export function createMarkdownEditor(container, {
  text = '', name = 'untitled.md', handle = null, isNew = false, setTitle,
  kind = 'markdown', bom = false, eol = 'lf', fileInfo = {},
}) {
  const isMd = kind === 'markdown';
  let fileName = name;
  let fileHandle = handle;
  let savedText = isNew ? null : text;
  let fileFmt = { bom, eol };
  let savedFmt = JSON.stringify(fileFmt);
  let mode = !isMd || window.innerWidth < 800 ? 'edit' : 'split';
  let showToc = false;

  /* ----- DOM ----- */
  const ta = h('textarea', { class: 'md-input', spellcheck: isMd ? 'true' : 'false', wrap: isMd ? 'soft' : 'off', 'aria-label': isMd ? 'Markdown source' : 'File contents', placeholder: isMd ? 'Write Markdown here…' : '' });
  ta.value = text;
  const preview = h('article', { class: 'md-preview markdown-body', 'aria-label': 'Preview' });
  const toc = h('nav', { class: 'md-toc', 'aria-label': 'Table of contents' });
  const status = h('div', { class: 'statusbar' });
  const findBar = buildFindBar();

  const tb = (label, title, fn, extra = {}) => h('button', { class: 'tb-btn', title, 'aria-label': title, onclick: () => { fn(); ta.focus(); }, ...extra }, label);
  const sep = () => h('span', { class: 'tb-sep' });

  const modeBtns = {};
  const modeGroup = h('div', { class: 'seg', role: 'group', 'aria-label': 'View mode' },
    ['edit', 'split', 'preview'].map((m) => (modeBtns[m] = h('button', { class: 'seg-btn', onclick: () => setMode(m) }, m[0].toUpperCase() + m.slice(1)))));

  const exportMenu = h('div', { class: 'menu' },
    isMd && h('button', { class: 'menu-item', onclick: () => doExportHtml() }, 'Export as HTML'),
    isMd && h('button', { class: 'menu-item', onclick: () => doPrint() }, 'Print / Save as PDF'),
    h('button', { class: 'menu-item', onclick: () => save(true) }, 'Save as…'),
    isMd && h('button', { class: 'menu-item', onclick: () => copyHtml() }, 'Copy rendered HTML'),
    h('button', { class: 'menu-item', onclick: () => { closeMenus(); openProperties(); } }, 'Properties & metadata…'));
  const exportWrap = h('div', { class: 'menu-wrap' },
    h('button', { class: 'btn', onclick: (e) => { e.stopPropagation(); exportWrap.classList.toggle('open'); } }, 'Export', icon('chevron-down', 'bi-sm')), exportMenu);
  const closeMenus = () => exportWrap.classList.remove('open');
  document.addEventListener('click', closeMenus);

  const headingSel = h('select', { class: 'tb-select', title: 'Heading', 'aria-label': 'Heading level', onchange: (e) => { setHeading(+e.target.value); e.target.value = ''; ta.focus(); } },
    h('option', { value: '' }, 'H'), [1, 2, 3, 4, 5, 6].map((n) => h('option', { value: n }, `H${n}`)), h('option', { value: 0 }, 'Text'));

  const propsBtn = h('button', { class: 'btn', title: 'File properties & metadata', onclick: () => openProperties() }, icon('info-circle'), 'Properties');
  const toolbar = h('div', { class: 'toolbar md-toolbar' },
    !isMd && h('div', { class: 'tb-group' },
      h('button', { class: 'tb-btn', title: 'Find & replace (Ctrl+F)', 'aria-label': 'Find & replace', onclick: () => openFind() }, icon('search')),
      h('label', { class: 'small row', style: { gap: '4px', marginLeft: '6px' } }, h('input', { type: 'checkbox', onchange: (e) => ta.setAttribute('wrap', e.target.checked ? 'soft' : 'off') }), 'Wrap lines'),
      h('span', { class: 'muted small', style: { marginLeft: '10px' } }, `Plain text${fileInfo.type ? ` · ${fileInfo.type}` : ''}`)),
    isMd && h('div', { class: 'tb-group' },
      headingSel,
      tb(icon('type-bold'), 'Bold (Ctrl+B)', () => wrap('**', '**', 'bold text')),
      tb(icon('type-italic'), 'Italic (Ctrl+I)', () => wrap('*', '*', 'italic text')),
      tb(icon('type-strikethrough'), 'Strikethrough', () => wrap('~~', '~~', 'text')),
      tb(icon('code'), 'Inline code (Ctrl+E)', () => wrap('`', '`', 'code')),
      sep(),
      tb(icon('link-45deg'), 'Link (Ctrl+K)', () => insertLink()),
      tb(icon('image'), 'Image', () => insertImage()),
      tb(icon('code-square'), 'Code block', () => codeBlock()),
      tb(icon('quote'), 'Quote', () => prefixLines('> ')),
      sep(),
      tb(icon('list-ul'), 'Bulleted list', () => prefixLines('- ')),
      tb(icon('list-ol'), 'Numbered list', () => prefixLines((i) => `${i + 1}. `, /^\d+[.)]\s/)),
      tb(icon('check2-square'), 'Task list', () => prefixLines('- [ ] ')),
      tb(icon('table'), 'Table', () => insertTable()),
      tb(icon('hr'), 'Horizontal rule', () => insertBlock('\n---\n')),
      sep(),
      tb(icon('search'), 'Find & replace (Ctrl+F)', () => openFind()),
      tb(icon('list-nested'), 'Table of contents', () => { showToc = !showToc; layout(); })),
    h('div', { class: 'tb-group' },
      isMd && modeGroup,
      propsBtn,
      h('button', { class: 'btn btn-primary', onclick: () => save(), title: 'Save (Ctrl+S)' }, 'Save'),
      exportWrap));

  const editorPane = h('div', { class: 'md-pane md-pane-editor' }, findBar.el, ta);
  const previewPane = h('div', { class: 'md-pane md-pane-preview' }, preview);
  const body = h('div', { class: 'md-body' }, toc, editorPane, h('div', { class: 'md-divider', title: 'Drag to resize' }), previewPane);
  const root = h('div', { class: `md-editor ${isMd ? '' : 'plain-text'}` }, toolbar, body, status);
  container.replaceChildren(root);

  /* ----- resizable divider ----- */
  const divider = body.querySelector('.md-divider');
  divider.addEventListener('pointerdown', (e) => {
    divider.setPointerCapture(e.pointerId);
    const rect = body.getBoundingClientRect();
    const tocW = showToc ? toc.offsetWidth : 0;
    const move = (ev) => {
      const pct = Math.min(80, Math.max(20, ((ev.clientX - rect.left - tocW) / (rect.width - tocW)) * 100));
      body.style.setProperty('--ed', `${pct / (100 - pct)}fr`);
    };
    const up = () => { divider.removeEventListener('pointermove', move); divider.removeEventListener('pointerup', up); };
    divider.addEventListener('pointermove', move);
    divider.addEventListener('pointerup', up);
  });

  /* ----- rendering ----- */
  let tocItems = [];
  function render() {
    if (!isMd) return;
    const { frag, toc: items } = renderMarkdown(ta.value);
    const keep = preview.scrollTop;
    preview.replaceChildren(frag);
    preview.scrollTop = keep;
    tocItems = items;
    toc.replaceChildren(
      h('div', { class: 'md-toc-title' }, 'Contents'),
      items.length ? h('ul', {}, items.map((t) => h('li', { class: `lvl${t.level}` },
        h('a', { href: `#${t.id}`, onclick: (e) => { e.preventDefault(); jumpToHeading(t); } }, t.text)))) : h('p', { class: 'muted' }, 'No headings yet.'));
  }
  const renderSoon = debounce(render, 120);

  function jumpToHeading(t) {
    if (mode !== 'edit') preview.querySelector(`#${CSS.escape(t.id)}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    // Move editor caret to the heading line too.
    const lines = ta.value.split('\n');
    let idx = 0, count = 0;
    for (let i = 0; i < lines.length; i++) {
      const m = /^(#{1,6})\s+(.*)$/.exec(lines[i]);
      if (m && m[2].replace(/[*_`~]/g, '').trim() === t.text.trim() && m[1].length === t.level) {
        const pos = idx;
        ta.setSelectionRange(pos, pos);
        ta.scrollTop = (count / Math.max(1, lines.length)) * ta.scrollHeight - 40;
        break;
      }
      idx += lines[i].length + 1;
      count++;
    }
  }

  preview.addEventListener('click', (e) => {
    const cb = e.target.closest('input[type=checkbox][data-task]');
    if (cb) { toggleTask(+cb.dataset.task); return; }
    const a = e.target.closest('a[href^="#"]');
    if (a) { e.preventDefault(); preview.querySelector(`#${CSS.escape(decodeURIComponent(a.getAttribute('href').slice(1)))}`)?.scrollIntoView({ behavior: 'smooth' }); }
  });

  function toggleTask(n) {
    const re = /^(\s*(?:[-*+]|\d+[.)])\s+\[)( |x|X)(\])/gm;
    let i = 0, m;
    const v = ta.value;
    while ((m = re.exec(v))) {
      if (i++ === n) {
        const pos = m.index + m[1].length;
        replaceRange(pos, pos + 1, m[2] === ' ' ? 'x' : ' ', pos, pos);
        return;
      }
    }
  }

  /* ----- layout / modes ----- */
  function setMode(m) { mode = m; layout(); if (m !== 'preview') ta.focus(); }
  function layout() {
    root.dataset.mode = mode;
    root.classList.toggle('with-toc', showToc);
    for (const [k, b] of Object.entries(modeBtns)) b.classList.toggle('active', k === mode);
  }

  /* ----- sync scroll ----- */
  let syncing = null;
  const sync = (from, to) => {
    if (mode !== 'split' || syncing === to) return;
    syncing = from;
    const max = from.scrollHeight - from.clientHeight;
    to.scrollTop = max > 0 ? (from.scrollTop / max) * (to.scrollHeight - to.clientHeight) : 0;
    requestAnimationFrame(() => { syncing = null; });
  };
  ta.addEventListener('scroll', () => sync(ta, preview));
  preview.addEventListener('scroll', () => sync(preview, ta));

  /* ----- status / dirty ----- */
  const isDirty = () => (ta.value !== savedText && !(savedText === null && ta.value === text)) || JSON.stringify(fileFmt) !== savedFmt;
  function updateStatus() {
    const v = ta.value;
    const words = (v.match(/[\p{L}\p{N}'’-]+/gu) || []).length;
    const before = v.slice(0, ta.selectionStart);
    const ln = before.split('\n').length;
    const col = ta.selectionStart - before.lastIndexOf('\n');
    const selLen = Math.abs(ta.selectionEnd - ta.selectionStart);
    status.replaceChildren(...[
      h('span', {}, `${words.toLocaleString()} words`),
      h('span', {}, `${v.length.toLocaleString()} chars`),
      h('span', {}, `${v.split('\n').length.toLocaleString()} lines`),
      h('span', {}, `~${Math.max(1, Math.round(words / 230))} min read`),
      h('span', { class: 'grow' }),
      selLen ? h('span', {}, `${selLen} selected`) : null,
      h('span', {}, `Ln ${ln}, Col ${col}`),
      h('span', { class: isDirty() ? 'warn' : 'ok' }, isDirty() ? 'Unsaved' : 'Saved'),
    ].filter(Boolean));
    setTitle(fileName, isDirty());
  }
  const statusSoon = debounce(updateStatus, 60);
  ta.addEventListener('input', () => { renderSoon(); statusSoon(); });
  ta.addEventListener('keyup', statusSoon);
  ta.addEventListener('click', statusSoon);
  ta.addEventListener('select', statusSoon);

  /* ----- text editing primitives (keep native undo when possible) ----- */
  function replaceRange(start, end, str, selStart = start + str.length, selEnd = selStart) {
    ta.focus();
    ta.setSelectionRange(start, end);
    let ok = false;
    try { ok = document.execCommand('insertText', false, str); } catch { ok = false; }
    if (!ok || ta.value.slice(start, start + str.length) !== str) {
      ta.setRangeText(str, start, end, 'end');
      ta.dispatchEvent(new Event('input'));
    }
    ta.setSelectionRange(selStart, selEnd);
  }

  function wrap(before, after, placeholder) {
    const { selectionStart: s, selectionEnd: e, value: v } = ta;
    const sel = v.slice(s, e);
    // Toggle off when already wrapped.
    if (v.slice(s - before.length, s) === before && v.slice(e, e + after.length) === after) {
      replaceRange(s - before.length, e + after.length, sel, s - before.length, e - before.length);
      return;
    }
    if (sel.startsWith(before) && sel.endsWith(after) && sel.length >= before.length + after.length) {
      const inner = sel.slice(before.length, sel.length - after.length);
      replaceRange(s, e, inner, s, s + inner.length);
      return;
    }
    const content = sel || placeholder;
    replaceRange(s, e, before + content + after, s + before.length, s + before.length + content.length);
  }

  function lineBounds() {
    const v = ta.value;
    const start = v.lastIndexOf('\n', ta.selectionStart - 1) + 1;
    let end = v.indexOf('\n', ta.selectionEnd - (ta.selectionEnd > ta.selectionStart && v[ta.selectionEnd - 1] === '\n' ? 1 : 0));
    if (end === -1) end = v.length;
    return { start, end };
  }

  function prefixLines(prefix, detect) {
    const { start, end } = lineBounds();
    const lines = ta.value.slice(start, end).split('\n');
    const pf = (i) => (typeof prefix === 'function' ? prefix(i) : prefix);
    const re = detect || new RegExp('^' + pf(0).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const all = lines.every((l) => re.test(l));
    const out = lines.map((l, i) => (all ? l.replace(re, '') : pf(i) + l.replace(/^(\s*)([-*+]\s(\[[ xX]\]\s)?|\d+[.)]\s|>\s?)/, '$1'))).join('\n');
    replaceRange(start, end, out, start, start + out.length);
  }

  function setHeading(level) {
    const { start, end } = lineBounds();
    const line = ta.value.slice(start, end).replace(/^#{1,6}\s+/, '');
    const out = level ? `${'#'.repeat(level)} ${line}` : line;
    replaceRange(start, end, out, start + out.length);
  }

  function insertBlock(str) {
    const { selectionStart: s, selectionEnd: e, value: v } = ta;
    const needNl = s > 0 && v[s - 1] !== '\n' ? '\n' : '';
    replaceRange(s, e, needNl + str);
  }

  async function insertLink() {
    const { selectionStart: s, selectionEnd: e, value: v } = ta;
    const text = v.slice(s, e) || 'link text';
    const url = await promptDialog('Insert link', 'URL', 'https://');
    if (url == null) return ta.focus();
    replaceRange(s, e, `[${text}](${url})`, s + 1, s + 1 + text.length);
  }

  async function insertImage() {
    const { selectionStart: s, selectionEnd: e, value: v } = ta;
    const alt = v.slice(s, e) || 'alt text';
    const url = await promptDialog('Insert image', 'Image URL', 'https://');
    if (url == null) return ta.focus();
    replaceRange(s, e, `![${alt}](${url})`);
  }

  function codeBlock() {
    const { selectionStart: s, selectionEnd: e, value: v } = ta;
    const sel = v.slice(s, e) || 'code';
    const needNl = s > 0 && v[s - 1] !== '\n' ? '\n' : '';
    const str = `${needNl}\`\`\`\n${sel}\n\`\`\`\n`;
    const at = s + needNl.length + 4;
    replaceRange(s, e, str, at, at + sel.length);
  }

  function insertTable() {
    insertBlock('\n| Column 1 | Column 2 | Column 3 |\n| --- | --- | --- |\n| Cell | Cell | Cell |\n| Cell | Cell | Cell |\n');
  }

  /* ----- keyboard ----- */
  ta.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.altKey) {
      const k = e.key.toLowerCase();
      const map = { b: () => wrap('**', '**', 'bold text'), i: () => wrap('*', '*', 'italic text'), k: insertLink, e: () => wrap('`', '`', 'code'), f: openFind, h: openFind };
      if (map[k] && !e.shiftKey && (isMd || k === 'f' || k === 'h')) { e.preventDefault(); map[k](); return; }
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      const { selectionStart: s, selectionEnd: en } = ta;
      if (s === en && !e.shiftKey) { replaceRange(s, en, '  '); return; }
      const { start, end } = lineBounds();
      const block = ta.value.slice(start, end);
      const out = e.shiftKey ? block.replace(/^ {1,2}/gm, '') : block.replace(/^/gm, '  ');
      replaceRange(start, end, out, start, start + out.length);
      return;
    }
    if (isMd && e.key === 'Enter' && !e.shiftKey && !mod) {
      const { selectionStart: s, selectionEnd: en, value: v } = ta;
      if (s !== en) return;
      const lineStart = v.lastIndexOf('\n', s - 1) + 1;
      const line = v.slice(lineStart, s);
      const m = /^(\s*)([-*+]|(\d+)([.)]))\s+(\[[ xX]\]\s+)?/.exec(line);
      const q = /^(\s*>\s?)+/.exec(line);
      if (m) {
        e.preventDefault();
        if (line.trim() === m[0].trim()) { replaceRange(lineStart, s, ''); return; } // empty item ends list
        const marker = m[3] ? `${+m[3] + 1}${m[4]}` : m[2];
        replaceRange(s, s, `\n${m[1]}${marker} ${m[5] ? '[ ] ' : ''}`);
      } else if (q && line.trim() !== '>') {
        e.preventDefault();
        replaceRange(s, s, `\n${q[0]}`);
      }
    }
  });

  /* ----- find & replace ----- */
  function buildFindBar() {
    const find = h('input', { class: 'input input-sm', placeholder: 'Find', 'aria-label': 'Find' });
    const repl = h('input', { class: 'input input-sm', placeholder: 'Replace', 'aria-label': 'Replace' });
    const caseCb = h('input', { type: 'checkbox', title: 'Match case' });
    const info = h('span', { class: 'muted small' });
    const el = h('div', { class: 'findbar', hidden: true },
      find, repl,
      h('label', { class: 'small', title: 'Match case' }, caseCb, ' Aa'),
      h('button', { class: 'tb-btn', title: 'Previous (Shift+Enter)', onclick: () => next(-1) }, icon('chevron-up')),
      h('button', { class: 'tb-btn', title: 'Next (Enter)', onclick: () => next(1) }, icon('chevron-down')),
      h('button', { class: 'btn btn-sm', onclick: () => replaceOne() }, 'Replace'),
      h('button', { class: 'btn btn-sm', onclick: () => replaceAll() }, 'All'),
      info,
      h('button', { class: 'icon-btn', 'aria-label': 'Close find', onclick: () => { el.hidden = true; ta.focus(); } }, icon('x-lg')));
    const norm = (s) => (caseCb.checked ? s : s.toLowerCase());
    const count = () => {
      const q = find.value;
      if (!q) return (info.textContent = '');
      const v = norm(ta.value), nq = norm(q);
      let n = 0, i = 0;
      while ((i = v.indexOf(nq, i)) !== -1) { n++; i += nq.length; }
      info.textContent = `${n} match${n === 1 ? '' : 'es'}`;
    };
    function next(dir) {
      const q = find.value;
      if (!q) return;
      const v = norm(ta.value), nq = norm(q);
      let i = dir > 0 ? v.indexOf(nq, ta.selectionEnd) : v.lastIndexOf(nq, ta.selectionStart - 1);
      if (i === -1) i = dir > 0 ? v.indexOf(nq) : v.lastIndexOf(nq);
      if (i === -1) return;
      ta.focus();
      ta.setSelectionRange(i, i + q.length);
      // Scroll the match into view (approximate by line).
      const line = ta.value.slice(0, i).split('\n').length;
      const lh = parseFloat(getComputedStyle(ta).lineHeight) || 20;
      ta.scrollTop = Math.max(0, line * lh - ta.clientHeight / 2);
      find.focus();
    }
    function replaceOne() {
      const q = find.value;
      if (!q) return;
      const sel = ta.value.slice(ta.selectionStart, ta.selectionEnd);
      if (norm(sel) === norm(q)) replaceRange(ta.selectionStart, ta.selectionEnd, repl.value);
      next(1);
      count();
    }
    function replaceAll() {
      const q = find.value;
      if (!q) return;
      const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseCb.checked ? 'g' : 'gi');
      const n = (ta.value.match(re) || []).length;
      if (!n) return;
      replaceRange(0, ta.value.length, ta.value.replace(re, () => repl.value), 0, 0);
      toast(`Replaced ${n} occurrence${n === 1 ? '' : 's'}`);
      count();
    }
    find.addEventListener('input', count);
    caseCb.addEventListener('change', count);
    find.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); next(e.shiftKey ? -1 : 1); }
      if (e.key === 'Escape') { el.hidden = true; ta.focus(); }
    });
    repl.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); replaceOne(); } if (e.key === 'Escape') { el.hidden = true; ta.focus(); } });
    return { el, find, count };
  }
  function openFind() {
    if (mode === 'preview') setMode('split');
    findBar.el.hidden = false;
    const sel = ta.value.slice(ta.selectionStart, ta.selectionEnd);
    if (sel && !sel.includes('\n')) findBar.find.value = sel;
    findBar.find.focus();
    findBar.find.select();
    findBar.count();
  }

  /* ----- save / export ----- */
  async function save(asNew = false) {
    const body = fileFmt.eol === 'crlf' ? ta.value.replace(/\n/g, '\r\n') : ta.value;
    const mime = isMd ? 'text/markdown' : (fileInfo.type || 'text/plain');
    const blob = new Blob([fileFmt.bom ? '\uFEFF' : '', body], { type: `${mime};charset=utf-8` });
    const ext = (/\.[^.]+$/.exec(fileName) || ['.txt'])[0];
    const types = isMd ? SAVE_TYPES : [{ description: 'Text file', accept: { 'text/plain': [ext] } }];
    const r = await saveBlob(blob, fileName, { handle: fileHandle, types, forcePicker: asNew });
    if (!r) return;
    fileHandle = r.handle;
    fileName = r.name || fileName;
    savedText = ta.value;
    savedFmt = JSON.stringify(fileFmt);
    fileInfo = { ...fileInfo, size: blob.size, lastModified: Date.now() };
    updateStatus();
    toast(r.handle ? `Saved to ${fileName}` : `Downloaded ${fileName}`, 'success');
  }

  function doExportHtml() {
    closeMenus();
    const html = exportHtml(ta.value, baseName(fileName));
    saveBlob(new Blob([html], { type: 'text/html' }), `${baseName(fileName)}.html`, { types: [{ description: 'HTML', accept: { 'text/html': ['.html'] } }] })
      .then((r) => r && toast('HTML exported', 'success'));
  }

  function doPrint() {
    closeMenus();
    const iframe = h('iframe', { style: { position: 'fixed', right: '0', bottom: '0', width: '0', height: '0', border: '0' }, 'aria-hidden': 'true' });
    document.body.append(iframe);
    const doc = iframe.contentDocument;
    doc.open();
    doc.write(exportHtml(ta.value, baseName(fileName)).replaceAll('@media (prefers-color-scheme:dark)', '@media not all'));
    doc.close();
    setTimeout(() => {
      iframe.contentWindow.focus();
      iframe.contentWindow.print();
      setTimeout(() => iframe.remove(), 1000);
    }, 250);
  }

  async function copyHtml() {
    closeMenus();
    try {
      await navigator.clipboard.writeText(preview.innerHTML);
      toast('Rendered HTML copied', 'success');
    } catch { toast('Clipboard not available', 'error'); }
  }

  /* ----- properties & metadata ----- */
  async function openProperties() {
    const fm = isMd ? parseFrontMatter(ta.value) : null;
    const entries = fm ? fm.entries.map((e) => ({ ...e })) : [];
    const STD = [['title', 'Title'], ['author', 'Author'], ['date', 'Date'], ['description', 'Description'], ['tags', 'Tags']];
    const find = (k) => entries.find((e) => e.key.toLowerCase() === k);
    const stdInputs = {};
    const stdFields = STD.map(([k, label]) => {
      const e = find(k);
      const val = e ? displayValue(e) : '';
      const isDate = k === 'date' && (!val || /^\d{4}-\d{2}-\d{2}$/.test(val));
      const inp = k === 'description' ? h('textarea', { class: 'input', rows: 2 }) : h('input', { class: 'input', type: isDate ? 'date' : 'text', placeholder: k === 'tags' ? 'comma, separated' : '' });
      inp.value = val;
      if (e?.complex) { inp.disabled = true; inp.title = 'Complex value — edit it in the source'; }
      stdInputs[k] = inp;
      return h('label', { class: 'field' }, h('span', {}, label), inp);
    });
    const others = entries.filter((e) => !STD.some(([k]) => k === e.key.toLowerCase()));
    const otherList = h('div', { class: 'custom-props' });
    const renderOthers = () => otherList.replaceChildren(...others.map((e, i) => {
      const k = h('input', { class: 'input input-sm', value: e.key, placeholder: 'Name', 'aria-label': 'Property name' });
      const v = h('input', { class: 'input input-sm', value: displayValue(e), placeholder: 'Value', 'aria-label': 'Property value', disabled: e.complex, title: e.complex ? 'Complex value — edit it in the source' : '' });
      k.addEventListener('input', () => { e.key = k.value.trim(); e.dirty = true; });
      v.addEventListener('input', () => { e.value = e.list ? v.value.split(',').map((x) => x.trim()).filter(Boolean) : v.value; e.dirty = true; });
      return h('div', { class: 'custom-row' }, k, v, h('button', { class: 'icon-btn', title: 'Remove', 'aria-label': 'Remove property', onclick: () => { others.splice(i, 1); renderOthers(); } }, icon('x-lg')));
    }));
    renderOthers();

    const nameIn = h('input', { class: 'input', value: fileName });
    const eolSel = h('select', { class: 'input' }, h('option', { value: 'lf', selected: fileFmt.eol === 'lf' }, 'LF (Unix / macOS)'), h('option', { value: 'crlf', selected: fileFmt.eol === 'crlf' }, 'CRLF (Windows)'));
    const bomCb = h('input', { type: 'checkbox', checked: fileFmt.bom });
    const kv = (k, v) => (v ? h('div', { class: 'kv' }, h('span', {}, k), h('span', {}, v)) : null);
    const body = h('div', { class: 'props-dialog' },
      isMd && h('fieldset', {}, h('legend', {}, 'Document metadata (front matter)'), ...stdFields,
        h('div', { class: 'small muted', style: { margin: '4px 0 6px' } }, 'Other properties'),
        otherList,
        h('button', { class: 'btn btn-sm', onclick: () => { others.push({ key: '', value: '', dirty: true }); renderOthers(); otherList.lastChild?.querySelector('input')?.focus(); } }, '+ Add property')),
      h('fieldset', {}, h('legend', {}, 'File'),
        h('label', { class: 'field' }, h('span', {}, 'File name'), nameIn),
        h('label', { class: 'field' }, h('span', {}, 'Line endings'), eolSel),
        h('label', { class: 'field-inline' }, bomCb, h('span', {}, 'UTF-8 byte-order mark (BOM)')),
        kv('Encoding', 'UTF-8'),
        kv('Type', fileInfo.type || (isMd ? 'text/markdown' : 'text/plain')),
        kv('Size on disk', fileInfo.size != null ? formatBytes(fileInfo.size) : 'Not saved yet'),
        kv('Last modified', fileInfo.lastModified ? new Date(fileInfo.lastModified).toLocaleString() : null),
        h('p', { class: 'muted small' }, 'The “last modified” time is set by your operating system when you save.')),
      h('p', { class: 'muted small' }, icon('lock-fill'), ' This file is processed only in your browser. Nothing is uploaded.'));
    const ok = await modal({ title: 'Properties & metadata', body, wide: true, actions: [{ label: 'Cancel', value: null }, { label: 'Apply', primary: true, value: 'ok' }] });
    if (ok !== 'ok') return;

    // File-level properties
    const newName = nameIn.value.trim();
    if (newName && newName !== fileName) {
      if (fileHandle?.move) { try { await fileHandle.move(newName); } catch { fileHandle = null; } } else fileHandle = null;
      fileName = newName;
    }
    fileFmt = { eol: eolSel.value, bom: bomCb.checked };

    if (isMd) {
      const next = [];
      for (const [k] of STD) {
        const inp = stdInputs[k];
        const e = find(k);
        if (e?.complex) { next.push(e); continue; }
        const v = inp.value.trim();
        const list = k === 'tags';
        const value = list ? v.split(',').map((x) => x.trim()).filter(Boolean) : v;
        const changed = !e || displayValue(e) !== (list ? value.join(', ') : value);
        if (!v) { if (e && !changed) next.push(e); continue; }
        next.push(changed ? { key: e?.key || k, value, list: list || !!e?.list, dirty: true } : e);
      }
      next.push(...others.filter((e) => e.key));
      // Keep original order for keys that existed; new keys go at the end.
      const order = new Map(entries.map((e, i) => [e.key.toLowerCase(), i]));
      next.sort((a1, b1) => (order.get(a1.key.toLowerCase()) ?? 1e9) - (order.get(b1.key.toLowerCase()) ?? 1e9));
      const block = buildFrontMatter(next);
      const cur = parseFrontMatter(ta.value);
      const curBlock = ta.value.slice(0, cur.end);
      if (block !== curBlock) replaceRange(0, cur.end, block, 0, 0);
      render();
    }
    updateStatus();
    toast('Properties updated — save to write them to the file', 'success');
  }

  /* ----- global shortcuts ----- */
  const onKey = (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save(e.shiftKey); }
    if ((e.ctrlKey || e.metaKey) && e.key === '\\') { e.preventDefault(); setMode(mode === 'split' ? 'preview' : mode === 'preview' ? 'edit' : 'split'); }
  };
  window.addEventListener('keydown', onKey);

  layout();
  render();
  updateStatus();
  ta.focus();
  ta.setSelectionRange(0, 0);

  return {
    isDirty,
    destroy() {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('click', closeMenus);
      renderSoon.cancel();
    },
  };
}

// Markdown body + syntax highlight styles. Shared by the live preview and HTML export.
const LIGHT = `--md-fg:#1f2328;--md-muted:#59636e;--md-border:#d1d9e0;--md-subtle:#f6f8fa;--md-link:#0969da;--md-mark:#fff8c5;
--hl-kw:#cf222e;--hl-str:#0a3069;--hl-num:#0550ae;--hl-fn:#8250df;--hl-com:#6e7781;--hl-type:#953800;--hl-tag:#116329;--hl-attr:#0550ae;`;
const DARK = `--md-fg:#e6edf3;--md-muted:#9198a1;--md-border:#3d444d;--md-subtle:#151b23;--md-link:#4493f8;--md-mark:#bb800926;
--hl-kw:#ff7b72;--hl-str:#a5d6ff;--hl-num:#79c0ff;--hl-fn:#d2a8ff;--hl-com:#8b949e;--hl-type:#ffa657;--hl-tag:#7ee787;--hl-attr:#79c0ff;`;

export const MD_CSS = `
.markdown-body{${LIGHT}color:var(--md-fg);font:16px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans",Helvetica,Arial,sans-serif;word-wrap:break-word}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]) .markdown-body{${DARK}}}
:root[data-theme=dark] .markdown-body{${DARK}}
.markdown-body>*:first-child{margin-top:0}
.markdown-body h1,.markdown-body h2,.markdown-body h3,.markdown-body h4,.markdown-body h5,.markdown-body h6{margin:1.5em 0 .6em;font-weight:600;line-height:1.25;scroll-margin-top:12px}
.markdown-body h1{font-size:2em;padding-bottom:.3em;border-bottom:1px solid var(--md-border)}
.markdown-body h2{font-size:1.5em;padding-bottom:.3em;border-bottom:1px solid var(--md-border)}
.markdown-body h3{font-size:1.25em}.markdown-body h4{font-size:1em}.markdown-body h5{font-size:.875em}.markdown-body h6{font-size:.85em;color:var(--md-muted)}
.markdown-body p,.markdown-body ul,.markdown-body ol,.markdown-body blockquote,.markdown-body table,.markdown-body pre,.markdown-body dl{margin:0 0 1em}
.markdown-body a{color:var(--md-link);text-decoration:none}.markdown-body a:hover{text-decoration:underline}
.markdown-body ul,.markdown-body ol{padding-left:2em}.markdown-body li+li{margin-top:.25em}
.markdown-body li>input[type=checkbox]{margin:0 .4em 0 -1.4em;vertical-align:middle;cursor:pointer}
.markdown-body li:has(>input[type=checkbox]){list-style:none}
.markdown-body blockquote{padding:0 1em;color:var(--md-muted);border-left:.25em solid var(--md-border)}
.markdown-body code{font:85%/1.45 ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;background:var(--md-subtle);padding:.2em .4em;border-radius:6px}
.markdown-body pre{background:var(--md-subtle);padding:16px;overflow:auto;border-radius:8px;border:1px solid var(--md-border)}
.markdown-body pre code{background:none;padding:0;font-size:85%;white-space:pre}
.markdown-body table{border-collapse:collapse;display:block;width:max-content;max-width:100%;overflow:auto}
.markdown-body th,.markdown-body td{padding:6px 13px;border:1px solid var(--md-border)}
.markdown-body th{font-weight:600;background:var(--md-subtle)}
.markdown-body tr:nth-child(2n) td{background:color-mix(in srgb,var(--md-subtle) 60%,transparent)}
.markdown-body img{max-width:100%;border-radius:4px}
.markdown-body .remote-img{display:inline-block;padding:4px 10px;border:1px dashed #9aa3af;border-radius:4px;color:#6b7280;font-size:.85em;background:rgba(127,127,127,.08)}
.markdown-body hr{height:.25em;padding:0;margin:1.5em 0;background:var(--md-border);border:0}
.markdown-body mark{background:var(--md-mark);color:inherit}
.markdown-body kbd{font:11px ui-monospace,monospace;padding:3px 5px;border:1px solid var(--md-border);border-bottom-width:2px;border-radius:6px;background:var(--md-subtle)}
.markdown-body details{margin-bottom:1em}.markdown-body summary{cursor:pointer;font-weight:600}
.hljs-keyword,.hljs-selector-tag,.hljs-literal,.hljs-built_in.hljs-keyword,.hljs-meta .hljs-keyword{color:var(--hl-kw)}
.hljs-string,.hljs-regexp,.hljs-meta .hljs-string{color:var(--hl-str)}
.hljs-number,.hljs-symbol,.hljs-variable.constant_,.hljs-attr,.hljs-attribute,.hljs-property{color:var(--hl-num)}
.hljs-title,.hljs-title.function_,.hljs-section{color:var(--hl-fn)}
.hljs-comment,.hljs-quote,.hljs-meta{color:var(--hl-com);font-style:italic}
.hljs-type,.hljs-title.class_,.hljs-built_in,.hljs-params,.hljs-variable{color:var(--hl-type)}
.hljs-name,.hljs-tag,.hljs-selector-class,.hljs-selector-id{color:var(--hl-tag)}
.hljs-addition{color:var(--hl-tag);background:#2ea04326}.hljs-deletion{color:var(--hl-kw);background:#f8514926}
.hljs-emphasis{font-style:italic}.hljs-strong{font-weight:bold}
`;

if (typeof document !== 'undefined' && !document.getElementById('md-css')) {
  const s = document.createElement('style');
  s.id = 'md-css';
  s.textContent = MD_CSS;
  document.head.append(s);
}

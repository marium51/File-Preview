// Runs a tool: pick files → choose options → process in this tab → review the result (what changed,
// before/after, a preview of every output) → save. Nothing leaves the browser.
import { h, modal, pickFiles, toast, formatBytes, promptDialog, icon, filePasswords } from '../util.js';
import { showResult } from './resultView.js';

/**
 * tool = {
 *   title, accept, multiple,
 *   options(files) → { body: Node, read(): object } | null,
 *   run(files, opts, progress(text, fraction)) → Promise<[{ name, data: Uint8Array|Blob, type?, note?, text?, open? }]>
 *     (the array may carry .summary, .details[] and .compare = false),
 *   zipName(files) → string,
 * }
 */
export async function runTool(tool, preset = null, hooks = {}) {
  const files = preset?.length ? preset : await pickFiles({ accept: tool.accept, multiple: !!tool.multiple });
  if (!files.length) return;
  const bad = files.find((f) => tool.accept && !matchesAccept(f, tool.accept));
  if (bad) { toast(`${bad.name} isn’t a supported file for ${tool.title}.`, 'error'); return; }

  const opt = tool.options?.(files) || null;
  const status = h('div', { class: 'tool-status muted small' });
  const bar = h('div', { class: 'tool-progress', hidden: true }, h('div', { class: 'tool-progress-fill' }));
  const fileList = h('div', { class: 'tool-files small' },
    files.map((f) => h('div', {}, icon('file-earmark'), ' ', f.name, h('span', { class: 'muted' }, ` · ${formatBytes(f.size)}`))));
  const body = h('div', { class: 'tool-body' }, fileList, opt?.body || null, bar, status);

  // Options → run → result; "Change options" on the result screen comes back here with the same settings.
  for (;;) {
    let out = null;
    let busy = false;
    bar.hidden = true;
    status.textContent = '';
    await modal({
      title: tool.title,
      body,
      wide: !!tool.wide,
      actions: [
        { label: 'Cancel', value: null },
        {
          label: tool.runLabel || 'Run',
          primary: true,
          onClick: async () => {
            if (busy) return false;
            busy = true;
            bar.hidden = false;
            const progress = (text, f) => {
              status.textContent = text || '';
              if (f != null) bar.firstChild.style.width = `${Math.round(Math.max(0, Math.min(1, f)) * 100)}%`;
            };
            try {
              const opts = opt?.read?.() ?? {};
              const res = await tool.run(files, opts, progress);
              if (!res?.length) { if (!status.textContent) progress('Nothing was produced.', 1); busy = false; return false; }
              out = res;
              return true;
            } catch (e) {
              console.error(e);
              progress('', 0);
              status.replaceChildren(icon('exclamation-triangle-fill', 'text-warn'), ` ${e.message || e}`);
              busy = false;
              return false;
            }
          },
        },
      ],
    });
    if (!out) return;
    if ((await showResult(tool, files, out, hooks)) !== 'back') return;
  }
}

function matchesAccept(file, accept) {
  return accept.split(',').map((s) => s.trim().toLowerCase()).some((a) =>
    (a.startsWith('.') && file.name.toLowerCase().endsWith(a)) ||
    (a.endsWith('/*') && file.type.startsWith(a.slice(0, -1))) ||
    a === file.type);
}

/* ---------------- shared option controls ---------------- */
export function field(label, control, hint) {
  return h('label', { class: 'field' }, h('span', {}, label), control, hint ? h('small', { class: 'muted' }, hint) : null);
}
export function select(options, value) {
  return h('select', { class: 'input' }, options.map(([v, l]) => h('option', { value: v, selected: v === value }, l)));
}

/**
 * Ask for a PDF password (pdf.js / loadDecrypted callback). Pass the File so the password is
 * remembered in memory for this file (tools that read it twice, and the result preview).
 */
export const askPassword = (file) => {
  const keyed = typeof file !== 'string';
  const name = keyed ? file.name : file;
  return async (wrong) => {
    if (!wrong && keyed && filePasswords.has(file)) return filePasswords.get(file);
    const pw = await promptDialog(wrong ? 'Incorrect password — try again' : 'Password required', `“${name}” is password-protected`, '', 'password');
    if (pw != null && keyed) filePasswords.set(file, pw);
    return pw;
  };
};

/**
 * Parse a page list like "1-3, 5, 8-" (1-based, inclusive) against `count` pages.
 * Returns an array of groups ([[0,1,2],[4],[7,8,9]]) or throws a readable error.
 */
export function parseRanges(text, count) {
  const groups = [];
  for (const part of text.split(/[,;]+/).map((s) => s.trim()).filter(Boolean)) {
    const m = /^(\d*)\s*(?:(-)\s*(\d*))?$/.exec(part);
    if (!m || (!m[1] && !m[3])) throw new Error(`“${part}” isn’t a page or range (use e.g. 1-3, 5, 8-)`);
    const a = m[1] ? +m[1] : 1;
    const b = m[2] ? (m[3] ? +m[3] : count) : a;
    if (a < 1 || b < 1 || a > count || b > count) throw new Error(`“${part}” is outside 1–${count}`);
    const lo = Math.min(a, b), hi = Math.max(a, b);
    groups.push(Array.from({ length: hi - lo + 1 }, (_, i) => (a <= b ? lo + i : hi - i) - 1));
  }
  if (!groups.length) throw new Error('Enter at least one page or range');
  return groups;
}

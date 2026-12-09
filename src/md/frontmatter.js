// Minimal YAML front-matter support for Markdown metadata (title, author, tags, …).
// Simple `key: value` and list entries are editable; anything more complex is kept verbatim.

const FM_RE = /^---[ \t]*\n([\s\S]*?)\n?(?:---|\.\.\.)[ \t]*(?:\n|$)/;
const KEY_RE = /^([A-Za-z0-9_][\w .-]*?)\s*:(?:\s+(.*)|\s*)$/;

const unquote = (s) => {
  s = s.trim();
  if (/^".*"$/.test(s)) { try { return JSON.parse(s); } catch { return s.slice(1, -1); } }
  if (/^'.*'$/.test(s)) return s.slice(1, -1).replace(/''/g, "'");
  return s.replace(/\s+#.*$/, '');
};

/** Split a document into { entries, body, end }. `end` is where the body starts. */
export function parseFrontMatter(text) {
  const m = FM_RE.exec(text);
  if (!m) return { has: false, entries: [], body: text, end: 0 };
  const lines = m[1].split('\n');
  const entries = [];
  for (let i = 0; i < lines.length; i++) {
    const km = KEY_RE.exec(lines[i]);
    if (!km) { if (entries.length) entries[entries.length - 1].raw += `\n${lines[i]}`; continue; }
    const entry = { key: km[1], raw: lines[i], value: '', list: false, complex: false };
    const rest = km[2] ?? '';
    const cont = [];
    while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || /^-\s/.test(lines[i + 1]))) cont.push(lines[++i]);
    if (cont.length) entry.raw += `\n${cont.join('\n')}`;
    if (!rest && cont.length && cont.every((l) => /^\s*-\s+/.test(l))) {
      entry.list = true;
      entry.value = cont.map((l) => unquote(l.replace(/^\s*-\s+/, '')));
    } else if (cont.length || /^[|>]/.test(rest) || (/^\{/.test(rest))) {
      entry.complex = true;
      entry.value = [rest, ...cont].join('\n').trim();
    } else if (/^\[.*\]$/.test(rest.trim())) {
      entry.list = true;
      entry.value = rest.trim().slice(1, -1).split(',').map(unquote).filter((v) => v !== '');
    } else {
      entry.value = unquote(rest);
    }
    entries.push(entry);
  }
  return { has: true, entries, body: text.slice(m[0].length), end: m[0].length };
}

const needsQuote = (s) => s === '' ? false : /^[\s\-?]|\s$|[:#[\]{}&*!|>'"%`,@]|^(true|false|null|yes|no|on|off|~)$/i.test(s);
const q = (s) => (needsQuote(String(s)) ? JSON.stringify(String(s)) : String(s));

export function serializeEntry(e) {
  if (!e.dirty && e.raw) return e.raw;
  if (e.list) return `${e.key}: [${(e.value || []).map(q).join(', ')}]`;
  return `${e.key}: ${q(e.value ?? '')}`.replace(/:\s$/, ':');
}

/** Build a front-matter block (or '' when there are no entries). */
export function buildFrontMatter(entries) {
  const live = entries.filter((e) => e.key && e.key.trim());
  if (!live.length) return '';
  return `---\n${live.map(serializeEntry).join('\n')}\n---\n`;
}

export const displayValue = (e) => (Array.isArray(e.value) ? e.value.join(', ') : String(e.value ?? ''));

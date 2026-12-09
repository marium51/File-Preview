// Protect: encrypt a PDF with AES-256 (PDF 2.0, revision 6) and set what readers may do with it.
// Unlock: remove the password and restrictions, keeping text, fonts and vectors (nothing is rasterised).
// Both run in the tab with WebCrypto; passwords never leave it and are not stored.
import { h, baseName, icon, filePasswords } from '../util.js';
import { field, askPassword } from './toolDialog.js';
import { loadDecrypted, encryptDoc, PERMISSIONS } from '../pdf/crypto.js';
import { openPdfjs, closePdfjs } from '../pdf/pdfjs.js';

const SAVE_ENCRYPTED = { useObjectStreams: false, updateFieldAppearances: false, addDefaultPage: false };

/** Read a PDF, decrypting it if needed; remembers which password opened it. */
async function readAny(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  try {
    return { bytes, ...(await loadDecrypted(bytes, askPassword(file))) };
  } catch (e) {
    if (e.cancelled) throw e;
    if (/security handler|revision/i.test(e.message)) throw e;
    throw new Error(`“${file.name}” couldn’t be read as a PDF (${e.message || e}).`);
  }
}

/** Can pdf.js open these bytes with (and only with) this password? */
async function verify(bytes, password) {
  const tryOpen = async (pw) => {
    try { const d = await openPdfjs(bytes, (wrong) => (wrong ? null : pw)); const n = d.numPages; closePdfjs(d); return n; } catch { return 0; }
  };
  return { withPw: await tryOpen(password), withoutPw: password ? await tryOpen(null) : null };
}

const pwInput = (placeholder) => h('input', { class: 'input', type: 'password', autocomplete: 'new-password', placeholder, spellcheck: false });
function revealToggle(inputs) {
  const box = h('input', { type: 'checkbox' });
  box.addEventListener('change', () => inputs.forEach((i) => { i.type = box.checked ? 'text' : 'password'; }));
  return h('label', { class: 'field field-inline' }, box, h('span', {}, 'Show passwords'));
}

export const protectTool = {
  title: 'Protect PDF',
  accept: '.pdf,application/pdf',
  multiple: false,
  runLabel: 'Protect',
  options() {
    const user = pwInput('Required to open the file');
    const user2 = pwInput('Type it again');
    const owner = pwInput('Optional — defaults to the open password');
    const boxes = {};
    const perms = h('div', { class: 'perm-grid' }, PERMISSIONS.map(([k, , label]) => {
      boxes[k] = h('input', { type: 'checkbox', checked: true });
      return h('label', { class: 'field field-inline' }, boxes[k], h('span', {}, label));
    }));
    const meter = h('small', { class: 'muted' });
    user.addEventListener('input', () => {
      const v = user.value;
      const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(v)).length;
      meter.textContent = !v ? 'Leave empty to only restrict permissions (the file opens without a password).'
        : v.length < 8 ? 'Short — use at least 8 characters.'
        : v.length >= 12 && kinds >= 3 ? 'Strong.' : 'OK — longer passwords with mixed characters are stronger.';
    });
    user.dispatchEvent(new Event('input'));
    return {
      body: h('div', { class: 'tool-options' },
        field('Password to open', user, meter),
        field('Confirm password', user2),
        h('details', { class: 'tool-more' },
          h('summary', {}, 'Permissions & owner password'),
          h('p', { class: 'muted small' }, 'Untick what readers shouldn’t be allowed to do. PDF readers honour these settings, but they are not a lock: someone who can open the file can use a tool that ignores them.'),
          perms,
          field('Owner password', owner, 'Needed to change the permissions later.')),
        revealToggle([user, user2, owner]),
        h('p', { class: 'muted small' }, icon('shield-lock'), ' Encrypted with AES-256 (the PDF 2.0 standard). There is no way to recover a forgotten password.')),
      read: () => {
        if (user.value !== user2.value) throw new Error('The two passwords don’t match.');
        const allow = Object.fromEntries(Object.entries(boxes).map(([k, b]) => [k, b.checked]));
        if (!user.value && !owner.value && Object.values(allow).every(Boolean)) throw new Error('Enter a password, or untick at least one permission.');
        return { userPassword: user.value, ownerPassword: owner.value, allow };
      },
    };
  },
  async run([file], opts, progress) {
    progress('Reading…', 0.1);
    const { doc, encryption: was } = await readAny(file);
    progress('Encrypting with AES-256…', 0.4);
    const { denied } = await encryptDoc(doc, opts);
    progress('Writing…', 0.7);
    const bytes = await doc.save(SAVE_ENCRYPTED);
    progress('Checking the result opens…', 0.85);
    const check = await verify(bytes, opts.userPassword || null);
    if (!check.withPw) throw new Error('The protected file didn’t open again in the check — nothing was produced. Please report this file.');
    const out = [{ name: `${baseName(file.name)}_protected.pdf`, data: bytes, type: 'application/pdf', password: opts.userPassword || opts.ownerPassword }];
    out.summary = opts.userPassword
      ? `${file.name} now needs a password to open. Encrypted with AES-256.`
      : `${file.name} opens without a password, with restricted permissions. Encrypted with AES-256.`;
    out.details = [
      'Encryption: AES-256, PDF 2.0 standard security handler (revision 6); every text string and stream is encrypted.',
      opts.userPassword ? ['Password to open: set ', icon('check-circle-fill', 'text-ok')] : 'Password to open: none',
      opts.ownerPassword ? 'Owner password: set' : opts.userPassword ? 'Owner password: same as the open password' : 'Owner password: a random one nobody knows, so the permissions can’t be changed later',
      denied.length ? `Not allowed: ${denied.join(', ')}` : 'All permissions allowed',
      opts.userPassword
        ? [`Checked: opens with the password (${check.withPw} page${check.withPw === 1 ? '' : 's'}) and `, check.withoutPw ? 'opened WITHOUT it' : 'refuses to open without it', ' ', icon(check.withoutPw ? 'exclamation-triangle-fill' : 'check-circle-fill', check.withoutPw ? 'text-warn' : 'text-ok')]
        : `Checked: opens normally (${check.withPw} page${check.withPw === 1 ? '' : 's'}).`,
    ];
    if (was) out.details.push(`The original was already encrypted (${was.method}); it was decrypted and re-encrypted with the new settings.`);
    out.details.push('Passwords stay in this tab’s memory only while this screen is open and are never saved.');
    progress('Done — review the result before saving.', 1);
    return out;
  },
};

export const unlockTool = {
  title: 'Unlock PDF',
  accept: '.pdf,application/pdf',
  multiple: true,
  runLabel: 'Unlock',
  options() {
    const pw = pwInput('Leave empty to be asked for each file');
    pw.autocomplete = 'off';
    return {
      body: h('div', { class: 'tool-options' },
        field('Password', pw, 'The password to open the file, or the owner password. Files that only restrict printing or copying unlock without one.'),
        revealToggle([pw]),
        h('p', { class: 'muted small' }, 'Only remove protection from files you are allowed to. Text, fonts and images are kept as they are — pages are not turned into images.')),
      read: () => ({ password: pw.value }),
    };
  },
  async run(files, opts, progress) {
    const out = [];
    const details = [];
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      progress(`Unlocking ${file.name}…`, (i + 0.2) / files.length);
      if (opts.password && !filePasswords.has(file)) filePasswords.set(file, opts.password);
      let res;
      try { res = await readAny(file); } catch (e) {
        if (e.cancelled && files.length > 1) { details.push(`${file.name}: skipped (no password).`); continue; }
        throw e;
      }
      const { doc, encryption: enc } = res;
      if (!enc) { details.push(`${file.name}: wasn’t protected — nothing to remove.`); continue; }
      const bytes = await doc.save({ useObjectStreams: true, addDefaultPage: false, updateFieldAppearances: false });
      out.push({ name: `${baseName(file.name)}_unlocked.pdf`, data: bytes, type: 'application/pdf', from: i, note: enc.method });
      details.push([`${file.name}: ${enc.method} removed${enc.as === 'owner' ? ' (opened with the owner password)' : ''}`,
        enc.denied.length ? `; restrictions lifted: ${enc.denied.join(', ')}` : '', ' ', icon('check-circle-fill', 'text-ok')]);
    }
    if (!out.length) { progress(details.join(' '), 1); return []; }
    out.summary = `${out.length} file${out.length === 1 ? '' : 's'} unlocked. They open without a password and can be printed, copied and edited.`;
    out.details = [...details, 'Text, fonts, images and form fields are kept as they are; nothing was turned into an image.'];
    progress('Done — review the result before saving.', 1);
    return out;
  },
  zipName: () => 'unlocked.zip',
};

// Sanitize: find and remove hidden data — scripts and automatic actions, embedded files, document
// properties and XMP metadata, hidden layers, earlier saved versions, comments, external links.
// The file is scanned first so the dialog shows what is actually there.
import { PDFDict, PDFArray, PDFRef, PDFString, PDFHexString } from 'pdf-lib';
import { h, baseName, icon } from '../util.js';
import { loadForCopy } from './splitPdf.js';
import { parseOps, readContents, splice } from '../pdf/textRemoval.js';
import { N, nameOf, dropUnreachable } from '../pdf/pdfObjects.js';

const MARKUP = new Set(['Text', 'FreeText', 'Highlight', 'Underline', 'StrikeOut', 'Squiggly', 'Ink', 'Square', 'Circle', 'Line', 'Polygon', 'PolyLine', 'Stamp', 'Caret', 'Popup', 'Sound', 'Redact']);
const RISKY_ACTIONS = new Set(['JavaScript', 'Launch', 'SubmitForm', 'ImportData', 'GoToR', 'GoToE', 'Rendition', 'Movie', 'Sound', 'RichMediaExecute', 'Hide', 'SetOCGState']);
const str = (o) => (o instanceof PDFString || o instanceof PDFHexString ? o.decodeText() : o?.toString?.() ?? '');

/** Entries of a name tree (/Names [k v k v…] with /Kids). */
function nameTreeCount(ctx, node, depth = 0) {
  node = ctx.lookup(node);
  if (!(node instanceof PDFDict) || depth > 20) return 0;
  let n = 0;
  const names = node.lookupMaybe(N('Names'), PDFArray);
  if (names) n += Math.floor(names.size() / 2);
  const kids = node.lookupMaybe(N('Kids'), PDFArray);
  if (kids) for (const k of kids.asArray()) n += nameTreeCount(ctx, k, depth + 1);
  return n;
}

/** Action dictionaries chained through /Next. */
function actionTypes(ctx, a, out = [], depth = 0) {
  a = ctx.lookup(a);
  if (depth > 20) return out;
  if (a instanceof PDFArray) { for (const x of a.asArray()) actionTypes(ctx, x, out, depth + 1); return out; }
  if (!(a instanceof PDFDict)) return out;
  out.push(nameOf(a.lookup(N('S'))));
  if (a.has(N('Next'))) actionTypes(ctx, a.get(N('Next')), out, depth + 1);
  return out;
}

function allFields(ctx, acro) {
  const out = [];
  const walk = (arr, depth) => {
    if (!arr || depth > 30) return;
    for (const r of arr.asArray()) {
      const f = ctx.lookup(r);
      if (!(f instanceof PDFDict)) continue;
      out.push(f);
      walk(f.lookupMaybe(N('Kids'), PDFArray), depth + 1);
    }
  };
  walk(acro?.lookupMaybe(N('Fields'), PDFArray), 0);
  return out;
}

function offLayers(ctx, catalog) {
  const ocp = catalog.lookupMaybe(N('OCProperties'), PDFDict);
  const d = ocp?.lookupMaybe(N('D'), PDFDict);
  const off = d?.lookupMaybe(N('OFF'), PDFArray);
  const tags = new Set();
  if (off) for (const r of off.asArray()) if (r instanceof PDFRef) tags.add(r.tag);
  return { ocp, tags, total: ocp?.lookupMaybe(N('OCGs'), PDFArray)?.size() || 0 };
}

/** Look at what's in the file. */
export function inspect(doc, bytes) {
  const ctx = doc.context, cat = doc.catalog;
  const f = { scripts: 0, files: 0, meta: [], layersOff: 0, layers: 0, revisions: 0, comments: 0, links: 0, xfa: false };
  const names = cat.lookupMaybe(N('Names'), PDFDict);
  f.scripts += nameTreeCount(ctx, names?.get(N('JavaScript')));
  f.files += nameTreeCount(ctx, names?.get(N('EmbeddedFiles')));
  const risky = (a) => actionTypes(ctx, a).filter((t) => RISKY_ACTIONS.has(t)).length;
  if (cat.has(N('OpenAction'))) f.scripts += Math.max(1, risky(cat.get(N('OpenAction'))));
  if (cat.has(N('AA'))) f.scripts++;
  for (const page of doc.getPages()) {
    if (page.node.has(N('AA'))) f.scripts++;
    const annots = page.node.Annots();
    if (!annots) continue;
    for (const r of annots.asArray()) {
      const a = ctx.lookup(r);
      if (!(a instanceof PDFDict)) continue;
      const sub = nameOf(a.lookup(N('Subtype')));
      if (sub === 'FileAttachment') f.files++;
      if (MARKUP.has(sub)) f.comments++;
      if (a.has(N('AA'))) f.scripts++;
      const types = actionTypes(ctx, a.get(N('A')));
      f.scripts += types.filter((t) => RISKY_ACTIONS.has(t)).length;
      if (types.includes('URI')) f.links++;
    }
  }
  const acro = cat.lookupMaybe(N('AcroForm'), PDFDict);
  for (const fld of allFields(ctx, acro)) if (fld.has(N('AA'))) f.scripts++;
  f.xfa = !!acro?.has(N('XFA'));
  const info = ctx.lookup(ctx.trailerInfo.Info);
  if (info instanceof PDFDict) {
    for (const [k, v] of info.asMap()) {
      const val = str(ctx.lookup(v)).trim().replace(/^D:(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?.*$/, (_, y, m, d, hh, mm) => `${y}-${m}-${d}${hh ? ` ${hh}:${mm || '00'}` : ''}`);
      if (val) f.meta.push(`${k.decodeText?.() ?? k.asString().slice(1)}: ${val.length > 60 ? `${val.slice(0, 57)}…` : val}`);
    }
  }
  if (cat.has(N('Metadata'))) f.meta.push('XMP metadata block');
  let other = 0;
  for (const [, o] of ctx.enumerateIndirectObjects()) { const d = o?.dict || o; if (d instanceof PDFDict && d !== cat && d.has(N('Metadata'))) other++; }
  if (other) f.meta.push(`${other} more metadata block${other > 1 ? 's' : ''} (on pages, images or fonts)`);
  const lay = offLayers(ctx, cat);
  f.layers = lay.total;
  f.layersOff = lay.tags.size;
  // Each incremental save appends a new "%%EOF"; the older versions stay readable in the file.
  const tail = new TextDecoder('latin1').decode(bytes);
  f.revisions = Math.max(0, (tail.match(/%%EOF/g) || []).length - 1);
  return f;
}

/** Delete content marked as belonging to a hidden layer (BDC /OC … EMC) from page streams. */
function stripHiddenLayers(doc, offTags) {
  const ctx = doc.context;
  let removed = 0;
  for (const page of doc.getPages()) {
    let bytes;
    try { bytes = readContents(page); } catch { bytes = null; }
    const props = page.node.Resources()?.lookupMaybe(N('Properties'), PDFDict);
    const xo = page.node.Resources()?.lookupMaybe(N('XObject'), PDFDict);
    if (!bytes) continue;
    const ops = parseOps(bytes);
    const edits = [];
    const stack = [];
    for (const op of ops) {
      if (op.op === 'BMC') stack.push(null);
      else if (op.op === 'BDC') {
        const [tag, prop] = op.operands;
        const ref = tag?.name === 'OC' && prop?.name && props ? props.get(N(prop.name)) : null;
        stack.push(ref instanceof PDFRef && offTags.has(ref.tag) ? op.start : null);
      } else if (op.op === 'EMC') {
        const start = stack.pop();
        if (start != null && !stack.some((s) => s != null)) edits.push({ op: { start, end: op.end }, text: ' ' });
      } else if (op.op === 'Do' && xo && !stack.some((s) => s != null)) {
        // XObjects can belong to a layer through their own /OC entry.
        const x = ctx.lookup(xo.get(N(op.operands[0]?.name || '')));
        const oc = x?.dict?.get(N('OC'));
        if (oc instanceof PDFRef && offTags.has(oc.tag)) edits.push({ op, text: ' ' });
      }
    }
    if (edits.length) { splice(page, bytes, edits); removed += edits.length; }
    // Annotations on a hidden layer
    const annots = page.node.Annots();
    if (annots) {
      const keep = annots.asArray().filter((r) => { const oc = ctx.lookup(r)?.get?.(N('OC')); return !(oc instanceof PDFRef && offTags.has(oc.tag)); });
      if (keep.length !== annots.size()) { removed += annots.size() - keep.length; page.node.set(N('Annots'), ctx.obj(keep)); }
    }
  }
  return removed;
}

export function sanitize(doc, o) {
  const ctx = doc.context, cat = doc.catalog;
  const done = [];
  if (o.scripts) {
    const names = cat.lookupMaybe(N('Names'), PDFDict);
    names?.delete(N('JavaScript'));
    const oa = cat.get(N('OpenAction'));
    // Keep a plain "open at page" destination; drop actions.
    if (oa && !(ctx.lookup(oa) instanceof PDFArray)) cat.delete(N('OpenAction'));
    cat.delete(N('AA'));
    for (const page of doc.getPages()) {
      page.node.delete(N('AA'));
      for (const r of page.node.Annots()?.asArray() || []) {
        const a = ctx.lookup(r);
        if (!(a instanceof PDFDict)) continue;
        a.delete(N('AA'));
        const types = actionTypes(ctx, a.get(N('A')));
        if (types.some((t) => RISKY_ACTIONS.has(t))) a.delete(N('A'));
      }
    }
    const acro = cat.lookupMaybe(N('AcroForm'), PDFDict);
    for (const f of allFields(ctx, acro)) f.delete(N('AA'));
    if (acro?.has(N('XFA'))) acro.delete(N('XFA')); // XFA forms carry their own scripts
    done.push('scripts and automatic actions');
  }
  if (o.files) {
    cat.lookupMaybe(N('Names'), PDFDict)?.delete(N('EmbeddedFiles'));
    cat.delete(N('AF'));
    cat.delete(N('Collection'));
    for (const page of doc.getPages()) {
      const annots = page.node.Annots();
      if (!annots) continue;
      const keep = annots.asArray().filter((r) => nameOf(ctx.lookup(r)?.lookup?.(N('Subtype'))) !== 'FileAttachment');
      if (keep.length !== annots.size()) page.node.set(N('Annots'), ctx.obj(keep));
    }
    done.push('embedded files');
  }
  if (o.comments || o.links) {
    for (const page of doc.getPages()) {
      const annots = page.node.Annots();
      if (!annots) continue;
      const keep = annots.asArray().filter((r) => {
        const a = ctx.lookup(r);
        const sub = nameOf(a?.lookup?.(N('Subtype')));
        if (o.comments && MARKUP.has(sub)) return false;
        if (o.links && sub === 'Link' && actionTypes(ctx, a.get(N('A'))).includes('URI')) return false;
        return true;
      });
      if (keep.length !== annots.size()) page.node.set(N('Annots'), ctx.obj(keep));
    }
    if (o.comments) done.push('comments');
    if (o.links) done.push('external links');
  }
  if (o.layers) {
    const lay = offLayers(ctx, cat);
    if (lay.tags.size) stripHiddenLayers(doc, lay.tags);
    if (lay.ocp) cat.delete(N('OCProperties')); // what's left is all visible content
    done.push('hidden layers');
  }
  if (o.meta) {
    cat.delete(N('Metadata'));
    for (const [, obj] of ctx.enumerateIndirectObjects()) { const d = obj?.dict || obj; if (d instanceof PDFDict) { d.delete(N('Metadata')); d.delete(N('PieceInfo')); } }
    ctx.trailerInfo.Info = undefined;
    ctx.trailerInfo.ID = undefined;
    done.push('document properties and metadata');
  }
  for (const page of doc.getPages()) page.node.delete(N('Thumb'));
  dropUnreachable(doc);
  return done;
}

export const sanitizeTool = {
  title: 'Sanitize PDF',
  accept: '.pdf,application/pdf',
  multiple: false,
  runLabel: 'Remove selected',
  options([file]) {
    const status = h('p', { class: 'muted small' }, 'Scanning the file…');
    const list = h('div', { class: 'tool-options sanitize-list' });
    const boxes = {};
    const row = (key, label, detail, on) => {
      boxes[key] = h('input', { type: 'checkbox', checked: on });
      return h('label', { class: 'field field-inline sanitize-row' }, boxes[key], h('span', {}, h('strong', {}, label), detail ? h('span', { class: 'muted small' }, ` — ${detail}`) : null));
    };
    (async () => {
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const doc = await loadForCopy(file);
        const f = inspect(doc, bytes);
        const n = (k, w) => `${k} ${w}${k === 1 ? '' : 's'}`;
        list.append(
          row('scripts', 'Scripts & automatic actions', f.scripts ? `${n(f.scripts, 'found')}${f.xfa ? ' (and an XFA form)' : ''}` : 'none found', true),
          row('files', 'Embedded files & attachments', f.files ? n(f.files, 'file') : 'none found', true),
          row('meta', 'Document properties & metadata', f.meta.length ? f.meta.join(' · ') : 'none found', true),
          row('layers', 'Hidden layers', f.layers ? `${f.layersOff} of ${f.layers} layers hidden — their content is deleted` : 'none found', true),
          h('p', { class: 'muted small' }, f.revisions
            ? [icon('exclamation-triangle-fill', 'text-warn'), ` ${n(f.revisions, 'earlier version')} of this file ${f.revisions === 1 ? 'is' : 'are'} still stored inside it (incremental saves). The cleaned file is written from scratch, so they are removed.`]
            : 'No earlier versions stored inside the file. Page thumbnails are always removed.'),
          row('comments', 'Comments & markup', f.comments ? n(f.comments, 'annotation') : 'none found', false),
          row('links', 'Links to websites', f.links ? n(f.links, 'link') : 'none found', false));
        status.textContent = 'Choose what to remove. Page content, text and fonts are not changed (except hidden layers).';
      } catch (e) { status.replaceChildren(icon('exclamation-triangle-fill', 'text-warn'), ` ${e.message || e}`); }
    })();
    return {
      body: h('div', {}, status, list),
      read: () => Object.fromEntries(Object.entries(boxes).map(([k, b]) => [k, b.checked])),
    };
  },
  async run([file], opts, progress) {
    progress('Reading…', 0.1);
    const doc = await loadForCopy(file);
    const was = inspect(doc, new Uint8Array(await file.arrayBuffer()));
    progress('Cleaning…', 0.4);
    const done = sanitize(doc, opts);
    progress('Writing…', 0.8);
    const bytes = await doc.save({ useObjectStreams: true, addDefaultPage: false, updateFieldAppearances: false });
    // Scan the cleaned file the same way, so the result screen shows what is really left.
    const name = `${baseName(file.name)}_clean.pdf`;
    const now = inspect(await loadForCopy(new File([bytes], name, { type: 'application/pdf' })), bytes);
    const row = (label, a, b, unit = '') => [`${label}: ${a}${unit} → ${b}${unit}`, b === 0 && a ? [' ', icon('check-circle-fill', 'text-ok')] : ''];
    const details = [
      row('Scripts & automatic actions', was.scripts, now.scripts),
      row('Embedded files', was.files, now.files),
      row('Metadata fields', was.meta.length, now.meta.length),
      row('Hidden layers', was.layersOff, now.layersOff),
      row('Earlier versions stored in the file', was.revisions, now.revisions),
      row('Comments & markup', was.comments, now.comments),
      row('Links to websites', was.links, now.links),
    ];
    if (was.meta.length) details.push(`Removed properties: ${was.meta.join(' · ')}`);
    const out = [{ name, data: bytes, type: 'application/pdf' }];
    out.summary = `Cleaned ${file.name}${done.length ? `: removed ${done.join(', ')}` : ''}. Earlier saved versions and thumbnails were dropped.`;
    out.details = details;
    progress('Done — review the result before saving.', 1);
    return out;
  },
};

// Watermark & page numbers as a standalone tool: text or image watermark (position grid, tiling,
// rotation, opacity, over or behind the content) and page numbers (format, position, font, start
// number, first page to number, alternating sides for double-sided printing).
import { PDFDocument, StandardFonts, rgb, degrees, PDFName, PDFArray } from 'pdf-lib';
import { h, baseName, hexToRgb01, normalizeImage, dataUrlToBytes, pickFiles } from '../util.js';
import { field, select, parseRanges } from './toolDialog.js';
import { loadForCopy, pageList } from './splitPdf.js';

const norm = (r) => ((r % 360) + 360) % 360;
const color = (hex) => rgb(...hexToRgb01(hex));

/** Display-space (y down, page rotation applied) → PDF user space. */
function toPdf(page, dx, dy) {
  const { x: x0, y: y0, width: W, height: H } = page.getCropBox();
  switch (norm(page.getRotation().angle)) {
    case 90: return [x0 + dy, y0 + dx];
    case 180: return [x0 + W - dx, y0 + dy];
    case 270: return [x0 + W - dy, y0 + H - dx];
    default: return [x0 + dx, y0 + H - dy];
  }
}
function displaySize(page) {
  const { width, height } = page.getCropBox();
  return norm(page.getRotation().angle) % 180 ? [height, width] : [width, height];
}

/** Text the standard fonts can't encode (Arabic, CJK, emoji…) is drawn as a picture instead. */
function textImage(text, px, hex, bold) {
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d');
  const font = `${bold ? '700 ' : ''}${px}px system-ui, "Segoe UI", "Noto Sans", "Noto Sans Arabic", Arial, sans-serif`;
  ctx.font = font;
  const w = Math.ceil(ctx.measureText(text).width) + 4;
  c.width = w; c.height = Math.ceil(px * 1.35);
  ctx.font = font;
  ctx.fillStyle = hex;
  ctx.textBaseline = 'alphabetic';
  ctx.direction = /[֐-ࣿ]/.test(text) ? 'rtl' : 'ltr';
  ctx.textAlign = 'left';
  ctx.fillText(text, 2, Math.round(px * 1.05));
  return { dataUrl: c.toDataURL('image/png'), w: c.width, h: c.height };
}

/** Anchor point (display space) for a position name on a W×H page with margin m. */
function anchor(pos, W, H, m) {
  const [v, hz] = pos === 'center' ? ['middle', 'center'] : pos.split('-');
  const x = hz === 'left' ? m : hz === 'right' ? W - m : W / 2;
  const y = v === 'top' ? m : v === 'bottom' ? H - m : H / 2;
  return { x, y, ax: hz === 'left' ? 0 : hz === 'right' ? 1 : 0.5, ay: v === 'top' ? 0 : v === 'bottom' ? 1 : 0.5 };
}

/**
 * Draw a w×h box (display units) whose anchor point is (px, py) with alignment (ax, ay), rotated
 * by `angle` around its centre. `draw(x, y, rot)` receives PDF coordinates of the box's
 * bottom-left corner (unrotated baseline origin) and the total rotation.
 */
function placeBox(page, { px, py, ax, ay, w, hgt, angle }, draw) {
  const R = norm(page.getRotation().angle);
  const cx = px + (0.5 - ax) * w, cy = py + (0.5 - ay) * hgt; // centre in display space
  const a = (angle * Math.PI) / 180;
  // bottom-left corner relative to the centre, rotated (display space: y down, angle counter-clockwise)
  const bx = -w / 2, by = hgt / 2;
  const dx = cx + bx * Math.cos(a) + by * Math.sin(a);
  const dy = cy - bx * Math.sin(a) + by * Math.cos(a);
  const [x, y] = toPdf(page, dx, dy);
  draw(x, y, degrees(R + angle));
}

async function stampPage(doc, page, i, ctx, o) {
  const [W, H] = displaySize(page);
  const before = page.node.Contents() instanceof PDFArray ? page.node.Contents().size() : 1;
  const wm = o.wm;
  if (wm.type === 'text' && wm.text.trim()) {
    const size = wm.size || Math.min(W, H) / Math.max(4, wm.text.length * 0.55);
    const positions = wm.pos === 'tile' ? tiles(W, H, size * Math.max(3, wm.text.length * 0.55), size * 4) : [anchor(wm.pos, W, H, Math.min(W, H) * 0.06)];
    for (const p of positions) {
      if (ctx.wmFont) {
        const tw = ctx.wmFont.widthOfTextAtSize(wm.text, size);
        placeBox(page, { px: p.x, py: p.y, ax: p.ax, ay: p.ay, w: tw, hgt: size * 0.72, angle: wm.angle }, (x, y, rot) =>
          page.drawText(wm.text, { x, y, size, font: ctx.wmFont, color: color(wm.color), opacity: wm.opacity, rotate: rot }));
      } else {
        const k = size / ctx.wmImgPx;
        const w = ctx.wmImg.width * k, hh = ctx.wmImg.height * k;
        placeBox(page, { px: p.x, py: p.y, ax: p.ax, ay: p.ay, w, hgt: hh, angle: wm.angle }, (x, y, rot) =>
          page.drawImage(ctx.wmImg, { x, y, width: w, height: hh, opacity: wm.opacity, rotate: rot }));
      }
    }
  } else if (wm.type === 'image' && ctx.wmImage) {
    const w = W * wm.scale, hh = (w * ctx.wmImage.height) / ctx.wmImage.width;
    const positions = wm.pos === 'tile' ? tiles(W, H, w * 1.6, hh * 1.8) : [anchor(wm.pos, W, H, Math.min(W, H) * 0.06)];
    for (const p of positions) {
      placeBox(page, { px: p.x, py: p.y, ax: p.ax, ay: p.ay, w, hgt: hh, angle: wm.angle }, (x, y, rot) =>
        page.drawImage(ctx.wmImage, { x, y, width: w, height: hh, opacity: wm.opacity, rotate: rot }));
    }
  }
  // Behind the content: move what we just drew to the start of the page's content.
  if (wm.behind && wm.type !== 'none') {
    const c = page.node.Contents();
    if (c instanceof PDFArray && c.size() > before) {
      const ours = c.get(c.size() - 1);
      c.remove(c.size() - 1);
      c.insert(0, ours);
      page.contentStream = undefined;
      page.contentStreamRef = undefined;
    }
  }

  const pn = o.pn;
  if (pn.on && i >= pn.from) {
    const n = i - pn.from + pn.start;
    const total = ctx.total - pn.from + pn.start - 1;
    const text = pn.format.replaceAll('{n}', n).replaceAll('{total}', total);
    let pos = pn.pos;
    if (pn.alternate && (i - pn.from) % 2 === 1) pos = pos.replace('left', '§').replace('right', 'left').replace('§', 'right');
    const a = anchor(pos, W, H, pn.margin);
    const tw = ctx.pnFont.widthOfTextAtSize(text, pn.size);
    const R = norm(page.getRotation().angle);
    const dx = a.x - tw * a.ax;
    const dy = a.ay === 0 ? a.y + pn.size * 0.75 : a.ay === 1 ? a.y : a.y + pn.size * 0.35;
    const [x, y] = toPdf(page, dx, dy);
    page.drawText(text, { x, y, size: pn.size, font: ctx.pnFont, color: color(pn.color), rotate: degrees(R) });
  }
}

function tiles(W, H, stepX, stepY) {
  const out = [];
  for (let y = stepY / 2; y < H + stepY / 2; y += stepY) {
    for (let x = stepX / 2 - ((Math.round(y / stepY) % 2) * stepX) / 2; x < W + stepX / 2; x += stepX) out.push({ x, y, ax: 0.5, ay: 0.5 });
  }
  return out;
}

const POS9 = [['top-left', 'Top left'], ['top-center', 'Top centre'], ['top-right', 'Top right'], ['middle-left', 'Middle left'], ['center', 'Centre'], ['middle-right', 'Middle right'], ['bottom-left', 'Bottom left'], ['bottom-center', 'Bottom centre'], ['bottom-right', 'Bottom right']];
const PN_POS = [['bottom-center', 'Bottom centre'], ['bottom-right', 'Bottom right'], ['bottom-left', 'Bottom left'], ['top-center', 'Top centre'], ['top-right', 'Top right'], ['top-left', 'Top left']];

export const stampTool = {
  title: 'Watermark & page numbers',
  accept: '.pdf,application/pdf',
  multiple: true,
  runLabel: 'Apply',
  wide: true,
  options() {
    // watermark
    const wmType = select([['text', 'Text'], ['image', 'Image'], ['none', 'No watermark']], 'text');
    const wmText = h('input', { class: 'input', placeholder: 'e.g. CONFIDENTIAL', value: 'CONFIDENTIAL' });
    const wmColor = h('input', { type: 'color', class: 'color-input', value: '#d32f2f' });
    const wmSize = h('input', { class: 'input', type: 'number', min: 0, placeholder: 'Auto', style: { width: '90px' } });
    const wmPos = select([...POS9, ['tile', 'Tiled across the page']], 'center');
    const wmAngle = select([['0', '0°'], ['30', '30°'], ['45', '45°'], ['60', '60°'], ['90', '90°'], ['-45', '−45°']], '45');
    const wmOpacity = h('input', { type: 'range', min: 0.05, max: 1, step: 0.05, value: 0.2 });
    const wmBehind = h('input', { type: 'checkbox' });
    const wmScale = h('input', { type: 'range', min: 0.05, max: 1, step: 0.05, value: 0.4 });
    let wmImage = null;
    const imgName = h('span', { class: 'muted small' }, 'No image chosen');
    const imgBtn = h('button', { class: 'btn btn-sm', type: 'button', onclick: async () => {
      const [f] = await pickFiles({ accept: 'image/*' });
      if (!f) return;
      try { wmImage = await normalizeImage(f); imgName.textContent = f.name; } catch { imgName.textContent = 'Could not read that image'; }
    } }, 'Choose image…');
    const textRows = h('div', { class: 'tool-options' },
      field('Text', wmText),
      h('div', { class: 'row gap' }, field('Colour', wmColor), field('Size (pt)', wmSize)));
    const imgRows = h('div', { class: 'tool-options' }, h('div', { class: 'row gap' }, imgBtn, imgName), field('Width (share of page width)', wmScale));
    const wmCommon = h('div', { class: 'tool-options' },
      h('div', { class: 'row gap' }, field('Position', wmPos), field('Rotation', wmAngle)),
      field('Opacity', wmOpacity),
      h('label', { class: 'field field-inline' }, wmBehind, h('span', {}, 'Behind the content (hidden by pages with a solid background, e.g. scans)')));
    const syncWm = () => { textRows.hidden = wmType.value !== 'text'; imgRows.hidden = wmType.value !== 'image'; wmCommon.hidden = wmType.value === 'none'; };
    wmType.addEventListener('change', syncWm);
    syncWm();

    // page numbers
    const pnOn = h('input', { type: 'checkbox' });
    const pnFmt = h('input', { class: 'input', list: 'pn-formats', value: 'Page {n} of {total}' });
    const fmts = h('datalist', { id: 'pn-formats' }, ['{n}', '{n} / {total}', 'Page {n}', 'Page {n} of {total}', '- {n} -'].map((v) => h('option', { value: v })));
    const pnPos = select(PN_POS, 'bottom-center');
    const pnFont = select([['Helvetica', 'Helvetica'], ['TimesRoman', 'Times'], ['Courier', 'Courier']], 'Helvetica');
    const pnSize = h('input', { class: 'input', type: 'number', min: 5, max: 48, value: 10, style: { width: '80px' } });
    const pnColor = h('input', { type: 'color', class: 'color-input', value: '#333333' });
    const pnStart = h('input', { class: 'input', type: 'number', min: 0, value: 1, style: { width: '80px' } });
    const pnFrom = h('input', { class: 'input', type: 'number', min: 1, value: 1, style: { width: '80px' } });
    const pnAlt = h('input', { type: 'checkbox' });
    const pnRows = h('div', { class: 'tool-options' },
      h('div', { class: 'row gap' }, field('Format', pnFmt, '{n} = page number, {total} = page count'), fmts),
      h('div', { class: 'row gap' }, field('Position', pnPos), field('Font', pnFont), field('Size', pnSize), field('Colour', pnColor)),
      h('div', { class: 'row gap' }, field('First number', pnStart), field('Start on page', pnFrom, 'Earlier pages (e.g. a cover) get no number')),
      h('label', { class: 'field field-inline' }, pnAlt, h('span', {}, 'Alternate left/right on facing pages (double-sided printing)')));
    const syncPn = () => { pnRows.hidden = !pnOn.checked; };
    pnOn.addEventListener('change', syncPn);
    syncPn();
    const pages = h('input', { class: 'input', type: 'text', placeholder: 'All pages' });

    return {
      body: h('div', { class: 'tool-options' },
        h('h4', { class: 'tool-sub' }, 'Watermark'),
        field('Type', wmType), textRows, imgRows, wmCommon,
        h('h4', { class: 'tool-sub' }, h('label', { class: 'field-inline' }, pnOn, ' Page numbers')),
        pnRows,
        field('Apply to pages', pages, 'Leave empty for all pages, or e.g. 2-10.')),
      read: () => {
        if (wmType.value === 'image' && !wmImage) throw new Error('Choose an image for the watermark.');
        if (wmType.value === 'none' && !pnOn.checked) throw new Error('Choose a watermark or turn on page numbers.');
        return {
          pages: pages.value.trim(),
          wm: { type: wmType.value, text: wmText.value, color: wmColor.value, size: +wmSize.value || 0, pos: wmPos.value, angle: +wmAngle.value, opacity: +wmOpacity.value, behind: wmBehind.checked, scale: +wmScale.value, image: wmImage },
          pn: { on: pnOn.checked, format: pnFmt.value || '{n}', pos: pnPos.value, font: pnFont.value, size: +pnSize.value || 10, color: pnColor.value, start: Number.isFinite(+pnStart.value) ? +pnStart.value : 1, from: Math.max(0, (+pnFrom.value || 1) - 1), alternate: pnAlt.checked, margin: 28 },
        };
      },
    };
  },
  async run(files, o, progress) {
    const out = [];
    for (let f = 0; f < files.length; f++) {
      const file = files[f];
      progress(`Reading ${file.name}…`, f / files.length);
      const doc = await loadForCopy(file);
      const ctx = { total: doc.getPageCount() };
      if (o.wm.type === 'text' && o.wm.text.trim()) {
        const font = await doc.embedFont(StandardFonts.HelveticaBold);
        try { font.encodeText(o.wm.text); ctx.wmFont = font; } catch {
          ctx.wmImgPx = 96;
          const im = textImage(o.wm.text, ctx.wmImgPx, o.wm.color, true);
          ctx.wmImg = await doc.embedPng(dataUrlToBytes(im.dataUrl));
        }
      }
      if (o.wm.type === 'image' && o.wm.image) {
        const bytes = dataUrlToBytes(o.wm.image.dataUrl);
        ctx.wmImage = o.wm.image.dataUrl.startsWith('data:image/jpeg') ? await doc.embedJpg(bytes) : await doc.embedPng(bytes);
      }
      if (o.pn.on) {
        ctx.pnFont = await doc.embedFont(StandardFonts[o.pn.font] || StandardFonts.Helvetica);
        try { ctx.pnFont.encodeText(o.pn.format.replaceAll('{n}', '1').replaceAll('{total}', '1')); } catch { throw new Error('Page-number text can only use Latin letters (the standard PDF fonts).'); }
      }
      const pages = doc.getPages();
      const only = o.pages ? new Set(parseRanges(o.pages, pages.length).flat()) : null;
      const done = [];
      for (let i = 0; i < pages.length; i++) {
        if (only && !only.has(i)) continue;
        progress(`${file.name}: page ${i + 1} of ${pages.length}…`, (f + i / pages.length) / files.length);
        await stampPage(doc, pages[i], i, ctx, o);
        done.push(i);
      }
      const note = done.length === pages.length ? `all ${pages.length} pages` : pageList(done);
      out.push({ name: `${baseName(file.name)}_stamped.pdf`, data: await doc.save({ useObjectStreams: true }), type: 'application/pdf', from: f, note });
    }
    const label = (list, v) => (list.find(([k]) => k === v)?.[1] || v).toLowerCase();
    const details = [];
    if (o.wm.type === 'text' && o.wm.text.trim()) details.push(`Text watermark “${o.wm.text.trim()}”: ${o.wm.pos === 'tile' ? 'tiled' : label(POS9, o.wm.pos)}, ${o.wm.angle}°, ${Math.round(o.wm.opacity * 100)}% opacity, ${o.wm.behind ? 'behind' : 'over'} the content`);
    if (o.wm.type === 'image') details.push(`Image watermark: ${o.wm.pos === 'tile' ? 'tiled' : label(POS9, o.wm.pos)}, ${o.wm.angle}°, ${Math.round(o.wm.opacity * 100)}% opacity, ${o.wm.behind ? 'behind' : 'over'} the content`);
    if (o.pn.on) details.push(`Page numbers “${o.pn.format}”, ${label(PN_POS, o.pn.pos)}${o.pn.alternate ? ' (alternating sides)' : ''}, ${o.pn.size} pt, starting at ${o.pn.start}${o.pn.from ? ` from page ${o.pn.from + 1}` : ''}`);
    details.push(o.pages ? `Page range: ${o.pages}` : 'Applied to every page');
    out.summary = `Stamped ${files.length === 1 ? files[0].name : `${files.length} files`}. Use “Side by side” to compare with the original.`;
    out.details = details;
    progress('Done — review the result before saving.', 1);
    return out;
  },
  zipName: () => 'stamped_pdfs.zip',
};

// Annotation model helpers. Coordinates are in "display units": PDF points at
// scale 1, in the page's current on-screen orientation (y grows downward).
import { h, loadImage } from '../util.js';
import { FONTS, LINE_HEIGHT, fontCss, fontShorthand, baselineOf } from './fonts.js';

export { FONTS, LINE_HEIGHT };

/** Edited page text hides the original with a patch only when the original couldn't be deleted. */
export const showsCover = (a) => !!a.cover && a.removal !== 'removed' && !a.inPage; // in-page edits draw their cover into the page

const BOX_TYPES = new Set(['rect', 'ellipse', 'highlight', 'whiteout', 'redact', 'image']);

export function bbox(a) {
  if (a.type === 'ink') {
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    for (const [x, y] of a.points) { x1 = Math.min(x1, x); y1 = Math.min(y1, y); x2 = Math.max(x2, x); y2 = Math.max(y2, y); }
    const p = a.width / 2 + 2;
    return { x: x1 - p, y: y1 - p, w: x2 - x1 + 2 * p, h: y2 - y1 + 2 * p };
  }
  if (a.type === 'line') {
    const p = a.width / 2 + (a.arrow ? a.width * 3 + 6 : 2);
    return { x: Math.min(a.x1, a.x2) - p, y: Math.min(a.y1, a.y2) - p, w: Math.abs(a.x2 - a.x1) + 2 * p, h: Math.abs(a.y2 - a.y1) + 2 * p };
  }
  if (a.type === 'text') return { x: a.x, y: a.y, w: a.w || a.size * 2, h: a.h || a.size * LINE_HEIGHT };
  return { x: a.x, y: a.y, w: a.w, h: a.h };
}

export function moveBy(a, dx, dy) {
  if (a.type === 'ink') a.points = a.points.map(([x, y]) => [x + dx, y + dy]);
  else if (a.type === 'line') { a.x1 += dx; a.x2 += dx; a.y1 += dy; a.y2 += dy; }
  else {
    a.x += dx; a.y += dy;
    if (a.right != null) a.right += dx;
    if (a.anchor) a.anchor = { ...a.anchor, x: a.anchor.x + dx };
  }
}

/** Resize: map the old bbox onto `nb`. */
export function resizeTo(a, ob, nb) {
  const sx = nb.w / Math.max(1e-6, ob.w), sy = nb.h / Math.max(1e-6, ob.h);
  const mx = (x) => nb.x + (x - ob.x) * sx, my = (y) => nb.y + (y - ob.y) * sy;
  if (a.type === 'ink') a.points = a.points.map(([x, y]) => [mx(x), my(y)]);
  else if (a.type === 'line') { a.x1 = mx(a.x1); a.x2 = mx(a.x2); a.y1 = my(a.y1); a.y2 = my(a.y2); }
  else if (a.type === 'text') {
    const k = Math.max(4, a.size * sy) / a.size;
    a.size *= k;
    a.x = nb.x + (a.x - ob.x) * k; a.y = nb.y + (a.y - ob.y) * k;
    if (a.right != null) a.right = a.x + (a.w || 0) * k;
    if (a.anchor) a.anchor = { x: nb.x + (a.anchor.x - ob.x) * k, w: a.anchor.w * k };
    if (a.pw) a.pw *= k;
  }
  else Object.assign(a, nb);
}

/** Rotate annotation 90° clockwise along with its page. W,H = display size before rotation. */
export function rotateCW(a, W, H) {
  const p = (x, y) => [H - y, x];
  if (a.type === 'ink') a.points = a.points.map(([x, y]) => p(x, y));
  else if (a.type === 'line') { [a.x1, a.y1] = p(a.x1, a.y1); [a.x2, a.y2] = p(a.x2, a.y2); }
  else if (a.type === 'text' || a.type === 'image') {
    // Keep upright; move around its centre.
    const b = bbox(a);
    const [cx, cy] = p(b.x + b.w / 2, b.y + b.h / 2);
    a.x = cx - b.w / 2; a.y = cy - b.h / 2;
    if (a.right != null) a.right = a.x + b.w;
    if (a.anchor) a.anchor = { x: a.x, w: b.w };
    delete a.orig; // the original-position guides only make sense in the original orientation
    if (a.cover) { const c = a.cover; [c.x, c.y, c.w, c.h] = [H - c.y - c.h, c.x, c.h, c.w]; }
  } else if (BOX_TYPES.has(a.type)) {
    const nx = H - a.y - a.h, ny = a.x;
    [a.x, a.y, a.w, a.h] = [nx, ny, a.h, a.w];
  }
}

export function hitInside(b, x, y) { return x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h; }

/* ---------------- DOM rendering ---------------- */
export function renderAnnot(a, s) {
  const b = bbox(a);
  const el = h('div', { class: `annot annot-${a.type}`, dataset: { id: a.id } });
  const place = (bb) => Object.assign(el.style, { left: `${bb.x * s}px`, top: `${bb.y * s}px`, width: `${bb.w * s}px`, height: `${bb.h * s}px` });
  switch (a.type) {
    case 'text': {
      Object.assign(el.style, { left: `${a.x * s}px`, top: `${a.y * s}px` });
      if (a.cover) el.classList.add('annot-edited');
      // Drawn into the page itself with the PDF's own fonts: keep the DOM copy for editing/selection only.
      if (a.inPage) el.classList.add('annot-inpage');
      if (showsCover(a)) {
        el.append(h('div', { class: 'annot-cover', style: {
          left: `${(a.cover.x - a.x) * s}px`, top: `${(a.cover.y - a.y) * s}px`, width: `${a.cover.w * s}px`, height: `${a.cover.h * s}px`, background: a.cover.color,
        } }));
      }
      const t = h('div', { class: 'annot-text-inner', spellcheck: 'false', dir: a.rtl ? 'rtl' : 'ltr' });
      t.textContent = a.text;
      const fc = fontCss(a);
      Object.assign(t.style, { fontSize: `${a.size * s}px`, color: a.color, caretColor: a.color, fontFamily: fc.family, lineHeight: LINE_HEIGHT, fontWeight: fc.weight, fontStyle: fc.style });
      el.append(t);
      break;
    }
    case 'rect': case 'ellipse':
      place(b);
      Object.assign(el.style, { border: `${Math.max(0.5, a.width * s)}px solid ${a.color}`, background: a.fill || 'transparent', borderRadius: a.type === 'ellipse' ? '50%' : '0', opacity: a.opacity ?? 1 });
      break;
    case 'highlight':
      place(b);
      if (a.style === 'underline') el.style.borderBottom = `${Math.max(1, 1.2 * s)}px solid ${a.color}`;
      else if (a.style === 'strike') el.style.background = `linear-gradient(transparent calc(55% - ${0.6 * s}px), ${a.color} 0 calc(55% + ${0.6 * s}px), transparent 0)`;
      else { el.style.background = a.color; el.style.mixBlendMode = 'multiply'; el.style.opacity = a.opacity ?? 0.45; }
      break;
    case 'whiteout':
      place(b);
      el.style.background = a.color || '#ffffff';
      break;
    case 'redact':
      place(b);
      el.classList.add('annot-redact');
      el.style.background = a.color || '#000000';
      el.title = 'Redaction: what is under this box is deleted from the file when you save';
      break;
    case 'image':
      place(b);
      el.append(h('img', { src: a.dataUrl, alt: '', draggable: 'false' }));
      break;
    case 'ink': case 'line': {
      place(b);
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('width', b.w * s);
      svg.setAttribute('height', b.h * s);
      svg.setAttribute('viewBox', `${b.x} ${b.y} ${b.w} ${b.h}`);
      const path = document.createElementNS(ns, 'path');
      path.setAttribute('d', a.type === 'ink' ? inkPath(a.points) : linePath(a));
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', a.color);
      path.setAttribute('stroke-width', a.width);
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('stroke-linejoin', 'round');
      if (a.opacity != null) path.setAttribute('stroke-opacity', a.opacity);
      svg.append(path);
      el.append(svg);
      break;
    }
  }
  return el;
}

export function inkPath(pts) {
  if (!pts.length) return '';
  if (pts.length === 1) return `M${pts[0][0]} ${pts[0][1]}l0.01 0`;
  let d = `M${pts[0][0].toFixed(2)} ${pts[0][1].toFixed(2)}`;
  for (let i = 1; i < pts.length; i++) d += `L${pts[i][0].toFixed(2)} ${pts[i][1].toFixed(2)}`;
  return d;
}

export function arrowWings(a) {
  const ang = Math.atan2(a.y2 - a.y1, a.x2 - a.x1);
  const len = Math.max(8, a.width * 4);
  const w = Math.PI / 7;
  return [
    [a.x2 - len * Math.cos(ang - w), a.y2 - len * Math.sin(ang - w)],
    [a.x2 - len * Math.cos(ang + w), a.y2 - len * Math.sin(ang + w)],
  ];
}

function linePath(a) {
  let d = `M${a.x1} ${a.y1}L${a.x2} ${a.y2}`;
  if (a.arrow) {
    const [w1, w2] = arrowWings(a);
    d += `M${w1[0]} ${w1[1]}L${a.x2} ${a.y2}L${w2[0]} ${w2[1]}`;
  }
  return d;
}

/** Simplify a freehand stroke (radial distance) to keep files small. */
export function simplify(points, tol = 0.6) {
  if (points.length < 3) return points;
  const out = [points[0]];
  for (let i = 1; i < points.length - 1; i++) {
    const [px, py] = out[out.length - 1];
    if (Math.hypot(points[i][0] - px, points[i][1] - py) >= tol) out.push(points[i]);
  }
  out.push(points[points.length - 1]);
  return out;
}

/* ---------------- canvas drawing (thumbnails, PNG export) ---------------- */
const imgCache = new Map();
async function getImg(src) {
  if (!imgCache.has(src)) imgCache.set(src, loadImage(src));
  return imgCache.get(src);
}

export async function drawAnnotsToCanvas(ctx, annots, s) {
  for (const a of annots) {
    ctx.save();
    ctx.globalAlpha = 1;
    switch (a.type) {
      case 'text': {
        if (showsCover(a)) {
          ctx.fillStyle = a.cover.color;
          ctx.fillRect(a.cover.x * s, a.cover.y * s, a.cover.w * s, a.cover.h * s);
        }
        if (a.inPage) break; // already part of the rendered page
        ctx.fillStyle = a.color;
        ctx.font = fontShorthand(a, a.size * s);
        ctx.textBaseline = 'alphabetic';
        ctx.direction = a.rtl ? 'rtl' : 'ltr';
        ctx.textAlign = a.rtl ? 'right' : 'left';
        const x0 = a.rtl ? a.x + (a.w || 0) : a.x;
        a.text.split('\n').forEach((ln, i) => ctx.fillText(ln, x0 * s, (a.y + i * a.size * LINE_HEIGHT + a.size * baselineOf(a)) * s));
        break;
      }
      case 'rect': case 'ellipse': {
        ctx.globalAlpha = a.opacity ?? 1;
        ctx.beginPath();
        if (a.type === 'rect') ctx.rect(a.x * s, a.y * s, a.w * s, a.h * s);
        else ctx.ellipse((a.x + a.w / 2) * s, (a.y + a.h / 2) * s, (a.w / 2) * s, (a.h / 2) * s, 0, 0, Math.PI * 2);
        if (a.fill) { ctx.fillStyle = a.fill; ctx.fill(); }
        if (a.width > 0) { ctx.lineWidth = a.width * s; ctx.strokeStyle = a.color; ctx.stroke(); }
        break;
      }
      case 'highlight':
        ctx.fillStyle = a.color;
        if (a.style === 'underline') ctx.fillRect(a.x * s, (a.y + a.h - 1.2) * s, a.w * s, 1.2 * s);
        else if (a.style === 'strike') ctx.fillRect(a.x * s, (a.y + a.h * 0.55 - 0.6) * s, a.w * s, 1.2 * s);
        else { ctx.globalCompositeOperation = 'multiply'; ctx.globalAlpha = a.opacity ?? 0.45; ctx.fillRect(a.x * s, a.y * s, a.w * s, a.h * s); }
        break;
      case 'whiteout': case 'redact':
        ctx.fillStyle = a.color || (a.type === 'redact' ? '#000' : '#fff');
        ctx.fillRect(a.x * s, a.y * s, a.w * s, a.h * s);
        break;
      case 'image':
        try { ctx.drawImage(await getImg(a.dataUrl), a.x * s, a.y * s, a.w * s, a.h * s); } catch { /* ignore */ }
        break;
      case 'ink': case 'line': {
        ctx.globalAlpha = a.opacity ?? 1;
        ctx.strokeStyle = a.color;
        ctx.lineWidth = a.width * s;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.scale(s, s);
        ctx.lineWidth = a.width;
        ctx.stroke(new Path2D(a.type === 'ink' ? inkPath(a.points) : linePath(a)));
        break;
      }
    }
    ctx.restore();
  }
}

/** Render a text annotation to a PNG (used when a standard PDF font can't encode the text). */
export function textToPng(a, k = 6) {
  const c = document.createElement('canvas');
  const b = { w: a.w || a.size * 2, h: a.h || a.size * LINE_HEIGHT };
  c.width = Math.ceil(b.w * k) + 2;
  c.height = Math.ceil(b.h * k) + 2;
  const ctx = c.getContext('2d');
  ctx.fillStyle = a.color;
  ctx.font = fontShorthand(a, a.size * k);
  ctx.direction = a.rtl ? 'rtl' : 'ltr';
  ctx.textAlign = a.rtl ? 'right' : 'left';
  const x0 = a.rtl ? b.w * k : 0;
  a.text.split('\n').forEach((ln, i) => ctx.fillText(ln, x0, (i * a.size * LINE_HEIGHT + a.size * baselineOf(a)) * k));
  return { dataUrl: c.toDataURL('image/png'), w: c.width / k, h: c.height / k };
}

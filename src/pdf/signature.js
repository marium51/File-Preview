// Signature creator: draw, type or upload. Kept in memory for this session only.
import { h, modal, normalizeImage, pickFiles } from '../util.js';

const sessionSignatures = [];

function trimCanvas(c) {
  const ctx = c.getContext('2d');
  const { width: w, height: hh } = c;
  const data = ctx.getImageData(0, 0, w, hh).data;
  let x1 = w, y1 = hh, x2 = -1, y2 = -1;
  for (let y = 0; y < hh; y++) for (let x = 0; x < w; x++) {
    if (data[(y * w + x) * 4 + 3] > 8) { if (x < x1) x1 = x; if (x > x2) x2 = x; if (y < y1) y1 = y; if (y > y2) y2 = y; }
  }
  if (x2 < 0) return null;
  const pad = 6;
  x1 = Math.max(0, x1 - pad); y1 = Math.max(0, y1 - pad); x2 = Math.min(w - 1, x2 + pad); y2 = Math.min(hh - 1, y2 + pad);
  const out = document.createElement('canvas');
  out.width = x2 - x1 + 1;
  out.height = y2 - y1 + 1;
  out.getContext('2d').drawImage(c, x1, y1, out.width, out.height, 0, 0, out.width, out.height);
  return { dataUrl: out.toDataURL('image/png'), width: out.width, height: out.height };
}

/** Resolves to { dataUrl, width, height } or null. */
export async function createSignature() {
  let tab = 'draw';
  let inkColor = '#1a237e';
  let uploaded = null;

  // Draw
  const pad = h('canvas', { class: 'sig-pad', width: 1200, height: 400 });
  const pctx = pad.getContext('2d');
  let drawing = false, last = null, hasInk = false;
  const pos = (e) => { const r = pad.getBoundingClientRect(); return [(e.clientX - r.left) * (pad.width / r.width), (e.clientY - r.top) * (pad.height / r.height)]; };
  pad.addEventListener('pointerdown', (e) => { drawing = true; last = pos(e); pad.setPointerCapture(e.pointerId); dot(last); });
  pad.addEventListener('pointermove', (e) => {
    if (!drawing) return;
    const p = pos(e);
    pctx.strokeStyle = inkColor; pctx.lineWidth = 6 * (e.pressure && e.pointerType === 'pen' ? 0.5 + e.pressure : 1); pctx.lineCap = 'round'; pctx.lineJoin = 'round';
    pctx.beginPath(); pctx.moveTo(...last); pctx.lineTo(...p); pctx.stroke();
    last = p; hasInk = true;
  });
  pad.addEventListener('pointerup', () => { drawing = false; });
  const dot = ([x, y]) => { pctx.fillStyle = inkColor; pctx.beginPath(); pctx.arc(x, y, 3, 0, Math.PI * 2); pctx.fill(); hasInk = true; };
  const clear = () => { pctx.clearRect(0, 0, pad.width, pad.height); hasInk = false; };

  // Type
  const nameInput = h('input', { class: 'input', placeholder: 'Type your name', value: '' });
  const fontSel = h('select', { class: 'input' },
    ['"Segoe Script", "Brush Script MT", "Apple Chancery", cursive', '"Lucida Handwriting", "Snell Roundhand", cursive', 'Georgia, serif', '"Courier New", monospace']
      .map((f, i) => h('option', { value: f }, ['Script', 'Handwriting', 'Serif', 'Mono'][i])));
  const typedPreview = h('div', { class: 'sig-typed' });
  const updTyped = () => { typedPreview.textContent = nameInput.value || 'Your Name'; typedPreview.style.fontFamily = fontSel.value; typedPreview.style.color = inkColor; };
  nameInput.addEventListener('input', updTyped);
  fontSel.addEventListener('change', updTyped);

  // Upload
  const upPreview = h('div', { class: 'sig-upload' }, 'No image selected');
  const upBtn = h('button', { class: 'btn', onclick: async () => {
    const [f] = await pickFiles({ accept: 'image/*' });
    if (!f) return;
    uploaded = await normalizeImage(f);
    upPreview.replaceChildren(h('img', { src: uploaded.dataUrl, alt: 'Uploaded signature' }));
  } }, 'Choose image…');

  const panes = {
    draw: h('div', { class: 'sig-pane' }, pad, h('div', { class: 'row' }, h('span', { class: 'muted small' }, 'Draw with mouse, touch or pen'), h('span', { class: 'grow' }), h('button', { class: 'btn btn-sm', onclick: clear }, 'Clear'))),
    type: h('div', { class: 'sig-pane' }, h('div', { class: 'row' }, nameInput, fontSel), typedPreview),
    upload: h('div', { class: 'sig-pane' }, upBtn, upPreview),
  };
  const tabs = h('div', { class: 'seg' }, Object.keys(panes).map((k) => h('button', { class: `seg-btn ${k === tab ? 'active' : ''}`, dataset: { tab: k }, onclick: () => setTab(k) }, k[0].toUpperCase() + k.slice(1))));
  const holder = h('div', {}, panes[tab]);
  function setTab(k) { tab = k; holder.replaceChildren(panes[k]); tabs.querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === k)); if (k === 'type') { updTyped(); nameInput.focus(); } }

  const colors = h('div', { class: 'row' }, h('span', { class: 'small muted' }, 'Ink:'),
    ['#000000', '#1a237e', '#0d47a1', '#b71c1c'].map((c) => h('button', { class: `swatch ${c === inkColor ? 'active' : ''}`, style: { background: c }, 'aria-label': `Ink ${c}`, onclick: (e) => {
      inkColor = c; e.currentTarget.parentElement.querySelectorAll('.swatch').forEach((s) => s.classList.remove('active')); e.currentTarget.classList.add('active'); updTyped();
    } })));

  let chosen = null;
  const saved = sessionSignatures.length ? h('div', { class: 'sig-saved' }, h('div', { class: 'small muted' }, 'Used this session:'),
    h('div', { class: 'row wrap' }, sessionSignatures.map((s) => h('button', { class: 'sig-thumb', onclick: (e) => { chosen = s; e.currentTarget.closest('.modal').querySelector('.btn-primary').click(); } }, h('img', { src: s.dataUrl, alt: 'Saved signature' }))))) : null;

  const body = h('div', { class: 'sig' }, saved, tabs, colors, holder);
  updTyped();

  const result = await modal({
    title: 'Create signature',
    body,
    wide: true,
    actions: [
      { label: 'Cancel', value: null },
      { label: 'Place signature', primary: true, value: 'ok', onClick: () => {
        if (chosen) return true;
        if (tab === 'draw') { if (!hasInk) return false; chosen = trimCanvas(pad); }
        else if (tab === 'type') {
          const text = nameInput.value.trim();
          if (!text) { nameInput.focus(); return false; }
          const c = document.createElement('canvas');
          c.width = 1600; c.height = 400;
          const cx = c.getContext('2d');
          cx.fillStyle = inkColor;
          cx.font = `160px ${fontSel.value}`;
          cx.textBaseline = 'middle';
          cx.fillText(text, 20, 200, 1560);
          chosen = trimCanvas(c);
        } else { if (!uploaded) return false; chosen = uploaded; }
        return !!chosen;
      } },
    ],
  });
  if (result !== 'ok' || !chosen) return null;
  if (!sessionSignatures.includes(chosen)) sessionSignatures.unshift(chosen);
  return chosen;
}

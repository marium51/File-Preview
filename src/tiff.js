// TIFF → page images (browsers other than Safari can't show TIFF). Multi-page TIFFs (fax, scans)
// become several pages; the stored resolution is kept so a scan comes out at its paper size.
import UTIF from 'utif';

export async function decodeTiff(file) {
  const buf = await file.arrayBuffer();
  let ifds;
  try { ifds = UTIF.decode(buf); } catch (e) { throw new Error(`${file.name} isn't a readable TIFF (${e.message || e}).`); }
  const out = [];
  for (const ifd of ifds) {
    if (ifd.t254 && (ifd.t254[0] & 1)) continue; // reduced-resolution preview of another page
    try { UTIF.decodeImage(buf, ifd, ifds); } catch { continue; }
    const { width, height } = ifd;
    if (!width || !height) continue;
    const rgba = UTIF.toRGBA8(ifd);
    const c = document.createElement('canvas');
    c.width = width; c.height = height;
    c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, width * height * 4), width, height), 0, 0);
    const bilevel = (ifd.t258?.[0] ?? 8) === 1;
    const dataUrl = bilevel ? c.toDataURL('image/png') : c.toDataURL('image/jpeg', 0.92);
    // Resolution: tag 282 (X) / 283 (Y), unit 296 (2 = inch, 3 = cm).
    const rx = ratio(ifd.t282), ry = ratio(ifd.t283) || rx;
    const unit = ifd.t296?.[0] ?? 2;
    const perInch = (v) => (unit === 3 ? v * 2.54 : v);
    const dpiX = rx ? perInch(rx) : 0, dpiY = ry ? perInch(ry) : 0;
    const physical = dpiX >= 50 && dpiY >= 50 && dpiX <= 2400 && dpiY <= 2400;
    out.push({ dataUrl, width, height, ptW: physical ? (width / dpiX) * 72 : undefined, ptH: physical ? (height / dpiY) * 72 : undefined });
    c.width = c.height = 0;
  }
  if (!out.length) throw new Error(`${file.name}: no images could be decoded.`);
  return out;
}

function ratio(v) {
  if (!v) return 0;
  if (Array.isArray(v) || ArrayBuffer.isView(v)) return v.length >= 2 && v[1] ? v[0] / v[1] : +v[0] || 0;
  return +v || 0;
}

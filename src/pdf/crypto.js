// PDF Standard Security Handler, in the browser.
//  - encryptDoc(): protect a pdf-lib document with AES-256 (PDF 2.0: /V 5 /R 6, AESV3) and permissions.
//  - loadDecrypted(): open an encrypted PDF (RC4 40/128-bit, AES-128, AES-256; R2–R6) and return a
//    plain pdf-lib document, so text, fonts and vectors are kept (nothing is rasterised).
// Hashing and AES use WebCrypto; MD5 and RC4 (only needed for old files) are implemented here.
import {
  PDFDocument, PDFParser, PDFObjectStreamParser, PDFXRefStreamParser, PDFRawStream, PDFStream, PDFDict, PDFArray, PDFName,
  PDFString, PDFHexString, PDFNumber, PDFBool, PDFRef,
} from 'pdf-lib';

const subtle = globalThis.crypto.subtle;
const N = (s) => PDFName.of(s);
const te = new TextEncoder();

/* ---------------- byte helpers ---------------- */
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const random = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));
const toHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const eq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const strBytes = (o) => (o instanceof PDFString || o instanceof PDFHexString ? o.asBytes() : new Uint8Array(0));

/* ---------------- MD5 / RC4 (legacy handlers) ---------------- */
const MD5_S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const MD5_K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0);
export function md5(data) {
  const len = data.length;
  const padLen = ((len + 8) >> 6) * 64 + 64;
  const buf = new Uint8Array(padLen);
  buf.set(data);
  buf[len] = 0x80;
  const bits = len * 8;
  for (let i = 0; i < 4; i++) buf[padLen - 8 + i] = (bits >>> (8 * i)) & 0xff;
  buf[padLen - 4] = Math.floor(len / 2 ** 29) & 0xff;
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const M = new Uint32Array(16);
  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i++) M[i] = buf[off + i * 4] | (buf[off + i * 4 + 1] << 8) | (buf[off + i * 4 + 2] << 16) | (buf[off + i * 4 + 3] << 24);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      const tmp = D; D = C; C = B;
      const x = (A + F + MD5_K[i] + M[g]) >>> 0;
      const s = MD5_S[(i >> 4) * 4 + (i % 4)];
      B = (B + ((x << s) | (x >>> (32 - s)))) >>> 0;
      A = tmp;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }
  const out = new Uint8Array(16);
  [a0, b0, c0, d0].forEach((v, i) => { for (let k = 0; k < 4; k++) out[i * 4 + k] = (v >>> (8 * k)) & 0xff; });
  return out;
}

export function rc4(key, data) {
  const S = new Uint8Array(256);
  for (let i = 0; i < 256; i++) S[i] = i;
  for (let i = 0, j = 0; i < 256; i++) { j = (j + S[i] + key[i % key.length]) & 0xff; [S[i], S[j]] = [S[j], S[i]]; }
  const out = new Uint8Array(data.length);
  for (let k = 0, i = 0, j = 0; k < data.length; k++) {
    i = (i + 1) & 0xff; j = (j + S[i]) & 0xff; [S[i], S[j]] = [S[j], S[i]];
    out[k] = data[k] ^ S[(S[i] + S[j]) & 0xff];
  }
  return out;
}

/* ---------------- AES through WebCrypto ---------------- */
const keyCache = new Map();
function aesKey(raw) {
  const id = toHex(raw);
  let k = keyCache.get(id);
  if (!k) {
    if (keyCache.size > 512) keyCache.clear();
    k = subtle.importKey('raw', raw, 'AES-CBC', false, ['encrypt', 'decrypt']);
    keyCache.set(id, k);
  }
  return k;
}
const ZERO_IV = new Uint8Array(16);

/** AES-CBC with PKCS#7 padding. */
async function aesEncrypt(key, iv, data) {
  return new Uint8Array(await subtle.encrypt({ name: 'AES-CBC', iv }, await aesKey(key), data));
}
/** AES-CBC without padding (data length is a multiple of 16). */
async function aesEncryptNoPad(key, iv, data) {
  return (await aesEncrypt(key, iv, data)).subarray(0, data.length);
}
/**
 * AES-CBC decrypt without relying on the padding being valid: a forged final block that decrypts
 * to a full padding block is appended, so WebCrypto always accepts it. Returns the raw plaintext.
 */
async function aesDecryptRaw(key, iv, data) {
  data = data.subarray(0, data.length - (data.length % 16));
  if (!data.length) return new Uint8Array(0);
  const last = data.subarray(data.length - 16);
  const pad = new Uint8Array(16).map((_, i) => 16 ^ last[i]);
  const forged = (await aesEncrypt(key, ZERO_IV, pad)).subarray(0, 16);
  return new Uint8Array(await subtle.decrypt({ name: 'AES-CBC', iv }, await aesKey(key), concat(data, forged)));
}
async function aesDecryptPadded(key, data) {
  if (data.length < 16) return new Uint8Array(0);
  const plain = await aesDecryptRaw(key, data.subarray(0, 16), data.subarray(16));
  const p = plain[plain.length - 1];
  if (p >= 1 && p <= 16 && p <= plain.length && plain.subarray(plain.length - p).every((x) => x === p)) return plain.subarray(0, plain.length - p);
  return plain;
}

const sha = async (alg, data) => new Uint8Array(await subtle.digest(alg, data));

/* ---------------- key derivation ---------------- */
const PAD = new Uint8Array([0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
  0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a]);

/** Password bytes for R5/R6 (UTF-8, normalised, ≤127 bytes). */
const pwUtf8 = (pw) => te.encode(String(pw || '').normalize('NFKC')).subarray(0, 127);
/** Password bytes for R2–R4 (Latin-1 / PDFDocEncoding, padded to 32 bytes). */
function pwPadded(pw) {
  const b = Uint8Array.from(String(pw || ''), (c) => c.charCodeAt(0) & 0xff).subarray(0, 32);
  return concat(b, PAD.subarray(0, 32 - b.length));
}

/** Algorithm 2.B (R6) / plain SHA-256 (R5). */
async function hash2B(pw, salt, udata, r) {
  let k = await sha('SHA-256', concat(pw, salt, udata));
  if (r === 5) return k;
  let e = new Uint8Array(0);
  for (let i = 0; i < 64 || e[e.length - 1] > i - 32; i++) {
    const block = concat(pw, k, udata);
    const k1 = new Uint8Array(block.length * 64);
    for (let j = 0; j < 64; j++) k1.set(block, j * block.length);
    e = await aesEncryptNoPad(k.subarray(0, 16), k.subarray(16, 32), k1);
    let sum = 0;
    for (let j = 0; j < 16; j++) sum += e[j];
    k = await sha(['SHA-256', 'SHA-384', 'SHA-512'][sum % 3], e);
  }
  return k.subarray(0, 32);
}

/** Algorithm 2: file key for R2–R4. */
function legacyKey(pw, enc) {
  const parts = [pwPadded(pw), enc.O.subarray(0, 32), Uint8Array.of(enc.P & 0xff, (enc.P >> 8) & 0xff, (enc.P >> 16) & 0xff, (enc.P >>> 24) & 0xff), enc.id0];
  if (enc.R >= 4 && !enc.encryptMetadata) parts.push(Uint8Array.of(255, 255, 255, 255));
  let h = md5(concat(...parts));
  if (enc.R >= 3) for (let i = 0; i < 50; i++) h = md5(h.subarray(0, enc.n));
  return h.subarray(0, enc.n);
}

/** Algorithms 4/5: the U value a user password should produce. */
function legacyU(key, enc) {
  if (enc.R === 2) return rc4(key, PAD);
  let x = rc4(key, md5(concat(PAD, enc.id0)));
  for (let i = 1; i <= 19; i++) x = rc4(key.map((b) => b ^ i), x);
  return x;
}

/** Owner password → user password (Algorithm 7). */
function legacyOwnerToUser(pw, enc) {
  let h = md5(pwPadded(pw));
  if (enc.R >= 3) for (let i = 0; i < 50; i++) h = md5(h);
  const key = h.subarray(0, enc.n);
  let x = enc.O.subarray(0, 32);
  if (enc.R === 2) x = rc4(key, x);
  else for (let i = 19; i >= 0; i--) x = rc4(key.map((b) => b ^ i), x);
  return String.fromCharCode(...x);
}

/** Try a password; returns { key, as: 'user'|'owner' } or null. */
async function authenticate(pw, enc) {
  if (enc.R >= 5) {
    const p = pwUtf8(pw);
    const U = enc.U, O = enc.O;
    if (eq(await hash2B(p, U.subarray(32, 40), new Uint8Array(0), enc.R), U.subarray(0, 32))) {
      const k = await hash2B(p, U.subarray(40, 48), new Uint8Array(0), enc.R);
      return { key: await aesDecryptRaw(k, ZERO_IV, enc.UE), as: 'user' };
    }
    const u48 = U.subarray(0, 48);
    if (eq(await hash2B(p, O.subarray(32, 40), u48, enc.R), O.subarray(0, 32))) {
      const k = await hash2B(p, O.subarray(40, 48), u48, enc.R);
      return { key: await aesDecryptRaw(k, ZERO_IV, enc.OE), as: 'owner' };
    }
    return null;
  }
  const check = (p) => {
    const key = legacyKey(p, enc);
    const u = legacyU(key, enc);
    return eq(enc.R === 2 ? u : u.subarray(0, 16), enc.U.subarray(0, enc.R === 2 ? 32 : 16)) ? key : null;
  };
  let key = check(pw);
  if (key) return { key, as: 'user' };
  key = check(legacyOwnerToUser(pw, enc));
  return key ? { key, as: 'owner' } : null;
}

/* ---------------- reading the Encrypt dictionary ---------------- */
function readEncrypt(ctx) {
  const dict = ctx.lookup(ctx.trailerInfo.Encrypt);
  if (!(dict instanceof PDFDict)) return null;
  const num = (k, d) => { const v = dict.lookup(N(k)); return v instanceof PDFNumber ? v.asNumber() : d; };
  const filter = dict.lookup(N('Filter'));
  if (filter !== N('Standard')) throw new Error(`This PDF uses a “${filter?.toString().slice(1) || 'unknown'}” security handler (certificates or DRM). Only password protection can be removed.`);
  const V = num('V', 0), R = num('R', 2);
  if (R > 6 || R < 2) throw new Error(`Unsupported encryption revision (R${R}).`);
  let id = ctx.trailerInfo.ID;
  id = id instanceof PDFRef ? ctx.lookup(id) : id;
  const id0 = id instanceof PDFArray ? strBytes(id.lookup(0)) : new Uint8Array(0);
  const em = dict.lookup(N('EncryptMetadata'));
  const enc = {
    dict, V, R, P: num('P', -1) | 0,
    O: strBytes(dict.lookup(N('O'))), U: strBytes(dict.lookup(N('U'))),
    OE: strBytes(dict.lookup(N('OE'))), UE: strBytes(dict.lookup(N('UE'))),
    n: V === 1 ? 5 : Math.max(5, Math.min(16, num('Length', 40) / 8)),
    id0, encryptMetadata: !(em instanceof PDFBool && !em.asBoolean()),
    stm: 'rc4', str: 'rc4',
  };
  if (R === 2) enc.n = 5;
  if (V >= 4) {
    const cf = dict.lookup(N('CF'));
    const method = (name) => {
      if (!name || name === N('Identity')) return 'none';
      const c = cf instanceof PDFDict ? cf.lookup(name) : null;
      const m = c instanceof PDFDict ? c.lookup(N('CFM')) : null;
      if (m === N('AESV3')) return 'aes256';
      if (m === N('AESV2')) return 'aes128';
      if (m === N('V2')) return 'rc4';
      return 'none';
    };
    enc.stm = method(dict.lookup(N('StmF')));
    enc.str = method(dict.lookup(N('StrF')));
    if (V === 4 && enc.R === 4) enc.n = 16;
  }
  return enc;
}

/** Human-readable description of the encryption. */
export function describeEncryption(enc) {
  const m = enc.stm === 'aes256' || enc.str === 'aes256' ? 'AES-256' : enc.stm === 'aes128' || enc.str === 'aes128' ? 'AES-128' : `RC4 ${enc.n * 8}-bit`;
  return `${m} (revision ${enc.R})`;
}

/** Permission bits that are switched off (P entry). */
export function deniedPermissions(P) {
  const names = [[3, 'printing'], [4, 'changing the document'], [5, 'copying text and images'], [6, 'adding comments'], [9, 'filling in forms'], [10, 'text extraction for accessibility'], [11, 'assembling pages'], [12, 'high-quality printing']];
  return names.filter(([bit]) => !(P & (1 << (bit - 1)))).map(([, n]) => n);
}

/* ---------------- object-level crypt ---------------- */
async function objectKey(enc, fileKey, ref, method) {
  if (enc.R >= 5) return fileKey;
  const extra = [Uint8Array.of(ref.objectNumber & 0xff, (ref.objectNumber >> 8) & 0xff, (ref.objectNumber >> 16) & 0xff, ref.generationNumber & 0xff, (ref.generationNumber >> 8) & 0xff)];
  if (method === 'aes128') extra.push(Uint8Array.of(0x73, 0x41, 0x6c, 0x54)); // "sAlT"
  return md5(concat(fileKey, ...extra)).subarray(0, Math.min(fileKey.length + 5, 16));
}
async function decryptBytes(method, key, data) {
  if (method === 'none') return data;
  if (method === 'rc4') return rc4(key, data);
  return aesDecryptPadded(key, data);
}

const isSigDict = (d) => d instanceof PDFDict && (d.get(N('Type')) === N('Sig') || d.get(N('Type')) === N('DocTimeStamp') || (d.has(N('ByteRange')) && d.has(N('Contents'))));

/** Replace every string inside a direct object tree, using `fn(bytes) → bytes`. */
async function mapStrings(obj, fn) {
  const conv = async (v) => (v instanceof PDFString || v instanceof PDFHexString ? PDFHexString.of(toHex(await fn(v.asBytes()))) : (await mapStrings(v, fn), null));
  if (obj instanceof PDFDict) {
    const sig = isSigDict(obj);
    for (const [k, v] of obj.asMap()) {
      if (sig && k === N('Contents')) continue; // signature values are never encrypted
      const nv = await conv(v);
      if (nv) obj.set(k, nv);
    }
  } else if (obj instanceof PDFArray) {
    for (let i = 0; i < obj.size(); i++) {
      const nv = await conv(obj.get(i));
      if (nv) obj.set(i, nv);
    }
  }
}

/* ---------------- opening an encrypted file ---------------- */
/** Parse without expanding object streams; returns { context, log } with the objects in file order. */
async function parseRaw(bytes, tolerant = false) {
  const parser = PDFParser.forBytesWithOptions(bytes, Infinity, false, false);
  const log = [];
  parser.parseIndirectObject = async function () {
    const ref = this.parseIndirectObjectHeader();
    this.skipWhitespaceAndComments();
    const object = this.parseObject();
    this.skipWhitespaceAndComments();
    this.matchKeyword([0x65, 0x6e, 0x64, 0x6f, 0x62, 0x6a]); // endobj
    const type = object instanceof PDFRawStream ? object.dict.lookup(N('Type')) : null;
    if (type === N('XRef')) {
      PDFXRefStreamParser.forStream(object).parseIntoContext();
    } else {
      this.context.assign(ref, object);
      log.push({ ref, stm: type === N('ObjStm') });
    }
    return ref;
  };
  let context;
  try {
    context = await parser.parseDocument();
  } catch (e) {
    // Repair keeps whatever was read before the damage (e.g. a truncated download).
    if (!tolerant || !log.length) throw e;
    context = parser.context;
    context.damagedAt = e.message;
  }
  return { context, log };
}

/**
 * Load a PDF into pdf-lib, decrypting it if needed.
 * `ask(wrong:boolean)` → password string, or null to cancel. An empty password is tried first.
 * Returns { doc, encryption: null | { method, revision, as, denied[] } }.
 */
export async function loadDecrypted(bytes, ask) {
  const { context, encryption } = await openContext(bytes, ask);
  return { doc: new PDFDocument(context, true, false), encryption };
}

/**
 * Parse (and decrypt) a PDF into a pdf-lib context without building the document yet, so a damaged
 * file can be fixed first (Repair). Returns { context, encryption }.
 */
export async function openContext(bytes, ask, { tolerant = false } = {}) {
  const { context: ctx, log } = await parseRaw(bytes, tolerant);
  const enc = readEncrypt(ctx);
  if (!enc) {
    // Not encrypted: expand object streams in file order, as pdf-lib normally does.
    await replay(ctx, log, new Map());
    return { context: ctx, encryption: null };
  }
  let auth = await authenticate('', enc);
  for (let wrong = false; !auth; wrong = true) {
    const pw = await ask?.(wrong);
    if (pw == null) throw Object.assign(new Error('A password is needed to open this PDF.'), { cancelled: true });
    auth = await authenticate(pw, enc);
  }
  const encRefTag = ctx.trailerInfo.Encrypt instanceof PDFRef ? ctx.trailerInfo.Encrypt.tag : null;
  const decrypted = new Map();
  for (const { ref } of log) {
    if (ref.tag === encRefTag) continue;
    const obj = ctx.lookup(ref);
    const strKey = enc.str === 'none' ? null : await objectKey(enc, auth.key, ref, enc.str);
    const strFn = strKey ? (b) => decryptBytes(enc.str, strKey, b) : null;
    if (obj instanceof PDFRawStream) {
      const d = obj.dict;
      if (strFn) await mapStrings(d, strFn);
      const type = d.lookup(N('Type'));
      const filters = d.lookup(N('Filter'));
      const hasCrypt = filters === N('Crypt') || (filters instanceof PDFArray && filters.asArray().includes(N('Crypt')));
      let contents = obj.contents;
      if (!(type === N('Metadata') && !enc.encryptMetadata) && !hasCrypt && enc.stm !== 'none') {
        contents = await decryptBytes(enc.stm, await objectKey(enc, auth.key, ref, enc.stm), obj.contents);
      }
      decrypted.set(ref.tag, PDFRawStream.of(d, contents));
    } else if (strFn) {
      if (obj instanceof PDFString || obj instanceof PDFHexString) decrypted.set(ref.tag, PDFHexString.of(toHex(await strFn(obj.asBytes()))));
      else await mapStrings(obj, strFn);
    }
  }
  if (encRefTag) ctx.delete(ctx.trailerInfo.Encrypt);
  ctx.trailerInfo.Encrypt = undefined;
  await replay(ctx, log, decrypted);
  return {
    context: ctx,
    encryption: { method: describeEncryption(enc), revision: enc.R, as: auth.as, denied: deniedPermissions(enc.P), P: enc.P },
  };
}

/** Put objects back in file order, expanding object streams where they occurred. */
async function replay(ctx, log, replaced) {
  for (const { ref, stm } of log) {
    const obj = replaced.get(ref.tag) || ctx.lookup(ref);
    if (stm) {
      ctx.delete(ref);
      try { await PDFObjectStreamParser.forStream(obj, false).parseIntoContext(); } catch (e) { console.warn('Unreadable object stream', ref.toString(), e); }
    } else if (obj !== undefined) ctx.assign(ref, obj);
  }
}

/* ---------------- protecting ---------------- */
export const PERMISSIONS = [
  ['print', 3, 'Print'],
  ['printHigh', 12, 'Print in high quality'],
  ['modify', 4, 'Change the document'],
  ['assemble', 11, 'Insert, delete and rotate pages'],
  ['copy', 5, 'Copy text and images'],
  ['annotate', 6, 'Add comments'],
  ['fill', 9, 'Fill in forms and sign'],
  ['accessibility', 10, 'Screen readers (accessibility)'],
];

/**
 * Encrypt a pdf-lib document in place with AES-256 (R6). Save it afterwards with
 * `{ useObjectStreams: false, updateFieldAppearances: false, addDefaultPage: false }`.
 * allow: { print, printHigh, modify, assemble, copy, annotate, fill, accessibility } (missing = allowed).
 */
export async function encryptDoc(doc, { userPassword = '', ownerPassword = '', allow = {} } = {}) {
  const ctx = doc.context;
  await doc.flush();
  const owner = ownerPassword || userPassword || toHex(random(16));
  let P = 0xfffffffc; // all permissions (bits 1–2 must be 0)
  for (const [k, bit] of PERMISSIONS) if (allow[k] === false) P &= ~(1 << (bit - 1));
  P |= 0; // signed 32-bit

  const fileKey = random(32);
  const up = pwUtf8(userPassword), op = pwUtf8(owner);
  const uvs = random(8), uks = random(8);
  const U = concat(await hash2B(up, uvs, new Uint8Array(0), 6), uvs, uks);
  const UE = await aesEncryptNoPad(await hash2B(up, uks, new Uint8Array(0), 6), ZERO_IV, fileKey);
  const ovs = random(8), oks = random(8);
  const O = concat(await hash2B(op, ovs, U, 6), ovs, oks);
  const OE = await aesEncryptNoPad(await hash2B(op, oks, U, 6), ZERO_IV, fileKey);
  const permsPlain = concat(Uint8Array.of(P & 0xff, (P >> 8) & 0xff, (P >> 16) & 0xff, (P >>> 24) & 0xff, 255, 255, 255, 255, 0x54, 0x61, 0x64, 0x62), random(4));
  const Perms = await aesEncryptNoPad(fileKey, ZERO_IV, permsPlain); // one block with a zero IV = ECB

  const encStr = async (b) => concat(...(await (async () => { const iv = random(16); return [iv, await aesEncrypt(fileKey, iv, b)]; })()));
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (obj instanceof PDFStream) {
      const contents = obj.getContents();
      obj.updateDict?.();
      await mapStrings(obj.dict, encStr);
      ctx.assign(ref, PDFRawStream.of(obj.dict, await encStr(contents)));
    } else if (obj instanceof PDFString || obj instanceof PDFHexString) {
      ctx.assign(ref, PDFHexString.of(toHex(await encStr(obj.asBytes()))));
    } else await mapStrings(obj, encStr);
  }

  const hex = (b) => PDFHexString.of(toHex(b));
  const encDict = ctx.obj({
    Filter: 'Standard', V: 5, R: 6, Length: 256,
    CF: { StdCF: { AuthEvent: 'DocOpen', CFM: 'AESV3', Length: 32 } },
    StmF: 'StdCF', StrF: 'StdCF',
    P, EncryptMetadata: true,
  });
  encDict.set(N('O'), hex(O));
  encDict.set(N('U'), hex(U));
  encDict.set(N('OE'), hex(OE));
  encDict.set(N('UE'), hex(UE));
  encDict.set(N('Perms'), hex(Perms));
  ctx.trailerInfo.Encrypt = ctx.register(encDict);
  const id = toHex(random(16));
  ctx.trailerInfo.ID = ctx.obj([PDFHexString.of(id), PDFHexString.of(id)]);
  return { P, denied: deniedPermissions(P) };
}

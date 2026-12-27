/* PonderDev kit 1.9.0, built from kit/src. Do not edit: run bin/kit-sync. */
'use strict';
/*
 * kit, main side: an SVG, looked at and drawn.
 *
 *   const svg = require('./kit/svg.cjs');
 *   const text = svg.text(bytes)
 *   svg.problem(text)          // null, or why it is not plain shapes: 'script', 'outside', ... (the tool words it)
 *   svg.size(text)             // { width, height } as it is drawn
 *   svg.draw(text, width)      // a PNG of it, as wide as asked, drawn from the vector: Buffer
 *
 * Drawn by resvg (@resvg/resvg-js, a dependency the tool names itself and packs outside the archive), in this
 * process. Nothing runs and nothing is fetched. resvg does read a picture from a file path, so draw() and size()
 * seal the text first: every address that is not inside the SVG is blanked. A text that cannot be walked throws.
 * The machine's own fonts are read only for an SVG that has text: it is the slow part.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/** An SVG file's text: UTF-8, or UTF-16 by its byte order mark (whose declaration then no longer holds). */
function text(bytes) {
  const little = bytes[0] === 0xff && bytes[1] === 0xfe;
  if (!little && !(bytes[0] === 0xfe && bytes[1] === 0xff)) return bytes.toString('utf8');
  const body = Buffer.from(bytes.subarray(2, bytes.length - (bytes.length % 2)));
  if (!little) body.swap16();
  return body.toString('utf16le').replace(/^\s*<\?xml[^>]*\?>/i, '');
}

/*
 * An SVG is a document that can carry script and fetch other files. Anything but plain shapes, paint, #ids and
 * embedded pictures has a problem.
 */
function problem(text) {
  if (typeof text !== 'string' || !/<(?:svg:)?svg[\s>]/i.test(text)) return 'not-svg';
  // An element is named by its local name: x:script under an SVG namespace is a script too.
  if (/<\s*(?:[^\s<>/:]+:)?script/i.test(text)) return 'script';
  if (/<\s*(?:[^\s<>/:]+:)?(foreignObject|iframe|embed|object|link|audio|video|canvas)[\s>/]/i.test(text)) return 'embeds';
  if (/[\s:]on[a-z]+\s*=/i.test(text)) return 'handler';
  if (/<!ENTITY/i.test(text)) return 'entity';
  if (/<\?xml-stylesheet/i.test(text) || /@import/i.test(text)) return 'stylesheet';
  const scan = svgAttributes(text);
  if (scan.error) return 'malformed';
  for (const a of scan.attributes) {
    // Only an attribute can be an address: the same word in a title or a text is just a word.
    if (/javascript:/i.test(a.value)) return 'javascript';
    // A link round shapes loads nothing: it is followed only when a person clicks it.
    if (isHref(a.name) && /(?:^|:)a$/i.test(a.tag) && /^\s*(https?|mailto):/i.test(a.value)) continue;
    if (isHref(a.name) && !allowedAddress(a.value)) return 'outside';
    if (hasOutsideUrl(a.value)) return 'outside';
  }
  if (hasOutsideUrl(plainQuotes(text)) || hasOutsideUrl(decodeXml(text))) return 'outside';
  return null;
}

/*
 * Attributes are read the way an XML parser reads them, not with a pattern:
 * a quoted value can hold anything, including the text of another attribute,
 * so a pattern can be fooled by a decoy. This walks the tags, skipping
 * comments, CDATA, processing instructions and the DOCTYPE, and returns every
 * attribute of every start tag with where its value sits. { error: true } when
 * the text is not well formed enough to walk.
 */
function svgAttributes(text) {
  const attributes = [];
  const n = text.length;
  let i = 0;
  const skipTo = (marker, from) => { const k = text.indexOf(marker, from); return k < 0 ? -1 : k + marker.length; };
  while (i < n) {
    const lt = text.indexOf('<', i);
    if (lt < 0) break;
    if (text.startsWith('<!--', lt)) { i = skipTo('-->', lt + 4); if (i < 0) return { error: true, attributes }; continue; }
    if (text.startsWith('<![CDATA[', lt)) { i = skipTo(']]>', lt + 9); if (i < 0) return { error: true, attributes }; continue; }
    if (text.startsWith('<?', lt)) { i = skipTo('?>', lt + 2); if (i < 0) return { error: true, attributes }; continue; }
    if (text.startsWith('<!', lt)) {
      // A DOCTYPE: up to its closing >, past quotes and an internal subset in [ ].
      let j = lt + 2;
      let depth = 0;
      let quote = '';
      for (; j < n; j++) {
        const c = text[j];
        if (quote) { if (c === quote) quote = ''; } else if (c === '"' || c === "'") quote = c;
        // An internal subset can declare entities and hide markup from this walk
        // (a quote inside a comment there runs on into the document). A logo
        // never needs one, so it is refused.
        else if (c === '[') return { error: true, attributes };
        else if (c === ']') depth--;
        else if (c === '>' && depth <= 0) break;
      }
      if (j >= n) return { error: true, attributes };
      i = j + 1;
      continue;
    }
    if (text[lt + 1] === '/') { i = skipTo('>', lt + 2); if (i < 0) return { error: true, attributes }; continue; }
    // A start tag: name, then attributes.
    let j = lt + 1;
    while (j < n && !/[\s/>]/.test(text[j])) j++;
    const tag = text.slice(lt + 1, j);
    for (;;) {
      while (j < n && /\s/.test(text[j])) j++;
      if (j >= n) return { error: true, attributes };
      if (text[j] === '>') { j++; break; }
      if (text[j] === '/') { j++; continue; }
      const nameStart = j;
      while (j < n && !/[\s=/>]/.test(text[j])) j++;
      const name = text.slice(nameStart, j);
      while (j < n && /\s/.test(text[j])) j++;
      if (text[j] !== '=') { if (!name) return { error: true, attributes }; attributes.push({ name, value: '', start: j, end: j }); continue; }
      j++;
      while (j < n && /\s/.test(text[j])) j++;
      const quote = text[j];
      if (quote !== '"' && quote !== "'") return { error: true, attributes };
      const close = text.indexOf(quote, j + 1);
      if (close < 0) return { error: true, attributes };
      attributes.push({ name, tag, value: decodeXml(text.slice(j + 1, close)), start: j + 1, end: close });
      j = close + 1;
    }
    i = j;
  }
  return { error: false, attributes };
}

/** XML character and entity references, decoded the way a parser decodes them. */
function decodeXml(text) {
  const named = { quot: '"', apos: "'", amp: '&', lt: '<', gt: '>' };
  return String(text).replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi, (all, hex, dec, name) => {
    if (name) return Object.prototype.hasOwnProperty.call(named, name.toLowerCase()) ? named[name.toLowerCase()] : all;
    try { return String.fromCodePoint(hex ? parseInt(hex, 16) : parseInt(dec, 10)); } catch (e) { return all; }
  });
}

/** An attribute that is an address whatever namespace prefix it has: href, xlink:href, q:href. */
function isHref(name) {
  return /(?:^|:)href$/i.test(name);
}

const DATA_PICTURE = /^data:image\/(png|jpe?g|gif|webp)[;,]/i;

// An SVG inside the SVG, which is checked as the outer one is. Base64 only, so what is checked is what is drawn.
const DATA_SVG = /^data:image\/svg\+xml(?:;charset=utf-8)?;base64,([A-Za-z0-9+/\s]*={0,2})$/i;

/** Whether an address stays inside the file: #id, an embedded picture, or an embedded SVG that is safe itself. */
function allowedAddress(value) {
  const v = String(value).trim();
  if (v.startsWith('#') || DATA_PICTURE.test(v)) return true;
  const inner = DATA_SVG.exec(v);
  if (!inner) return false;
  try { return problem(atob(inner[1].replace(/\s/g, ''))) === null; } catch (e) { return false; }
}

// A font carried in the file, for url() only.
const DATA_FONT = /^data:(?:font\/|application\/(?:x-)?font-)(?:woff2?|ttf|otf|sfnt|truetype|opentype)[;,]/i;

// url(&quot;#id&quot;) as design apps write it in a style attribute. Not where CDATA would keep it as it is spelt.
function plainQuotes(text) {
  if (String(text).includes('<![CDATA[')) return String(text);
  return String(text).replace(/url\(\s*(&quot;|&apos;|&#34;|&#39;|&#x22;|&#x27;)(#[^&'"()\s;]+)\1\s*\)/gi, 'url($2)');
}

/** Whether any url(...) in the text points outside the file. */
function hasOutsideUrl(text) {
  for (const m of String(text).matchAll(/url\(\s*(['"]?)([^)'"]*)\1\s*\)/gi)) {
    if (!allowedAddress(m[2]) && !DATA_FONT.test(m[2].trim())) return true;
  }
  return false;
}

/*
 * The SVG with every address that is not #id or an embedded picture blanked:
 * the second wall, for text that reaches the drawer without problem(). An
 * attribute whose url() leaves the file is emptied. A text that cannot be
 * walked comes back null.
 */
function sealSvg(source) {
  const text = plainQuotes(source);
  const scan = svgAttributes(text);
  if (scan.error) return null;
  let out = text;
  for (const a of scan.attributes.slice().reverse()) {
    let replacement = null;
    if (isHref(a.name) && !allowedAddress(a.value)) replacement = '#';
    else if (hasOutsideUrl(a.value)) replacement = '';
    if (replacement !== null) out = out.slice(0, a.start) + replacement + out.slice(a.end);
  }
  // Style text between tags: any url() that leaves the file becomes url(#).
  return out.replace(/url\(\s*(['"]?)([^)'"]*)\1\s*\)/gi, (all, q, v) => (allowedAddress(v) || DATA_FONT.test(v.trim()) ? all : 'url(#)'));
}

/* ------------------------------------------------------------ installed fonts */

function fontDirs() {
  const home = os.homedir();
  if (process.platform === 'darwin') return ['/System/Library/Fonts', '/Library/Fonts', path.join(home, 'Library', 'Fonts')];
  if (process.platform === 'win32') {
    const root = process.env.SystemRoot || 'C:\\Windows';
    return [path.join(root, 'Fonts'), path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Microsoft', 'Windows', 'Fonts')];
  }
  return ['/usr/share/fonts', '/usr/local/share/fonts', path.join(home, '.fonts'), path.join(home, '.local', 'share', 'fonts')];
}

function listFonts(dir, depth, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory() && depth < 5) listFonts(full, depth + 1, out);
    else if (/\.(ttf|otf|ttc|otc)$/i.test(e.name)) out.push(full);
  }
  return out;
}

/** The family names one sfnt font at `offset` in the open file carries (name ids 1 and 16). */
function familiesAt(fd, offset, into) {
  const head = Buffer.alloc(12);
  if (fs.readSync(fd, head, 0, 12, offset) < 12) return;
  const count = head.readUInt16BE(4);
  if (!count || count > 64) return;
  const dir = Buffer.alloc(count * 16);
  if (fs.readSync(fd, dir, 0, dir.length, offset + 12) < dir.length) return;
  for (let i = 0; i < count; i++) {
    if (dir.toString('latin1', i * 16, i * 16 + 4) !== 'name') continue;
    const at = dir.readUInt32BE(i * 16 + 8);
    const len = Math.min(dir.readUInt32BE(i * 16 + 12), 1 << 20);
    const t = Buffer.alloc(len);
    if (fs.readSync(fd, t, 0, len, at) < 6) return;
    const records = t.readUInt16BE(2);
    const strings = t.readUInt16BE(4);
    for (let r = 0; r < records; r++) {
      const o = 6 + r * 12;
      if (o + 12 > len) break;
      const platform = t.readUInt16BE(o);
      const id = t.readUInt16BE(o + 6);
      if (id !== 1 && id !== 16) continue;
      const n = t.readUInt16BE(o + 8);
      const s = strings + t.readUInt16BE(o + 10);
      if (s + n > len) continue;
      let name;
      if (platform === 3 || platform === 0) {
        const raw = Buffer.from(t.subarray(s, s + n));
        name = raw.swap16().toString('utf16le');
      } else if (platform === 1) name = t.toString('latin1', s, s + n);
      if (name) into.add(name.trim().toLowerCase());
    }
    return;
  }
}

let installed = null;
/** The lower case family names of the fonts this machine has. Read once. */
function installedFamilies() {
  if (installed) return installed;
  installed = new Set();
  for (const dir of fontDirs()) {
    for (const file of listFonts(dir, 0, [])) {
      let fd;
      try {
        fd = fs.openSync(file, 'r');
        const magic = Buffer.alloc(16);
        if (fs.readSync(fd, magic, 0, 16, 0) < 16) continue;
        if (magic.toString('latin1', 0, 4) === 'ttcf') {
          const n = Math.min(magic.readUInt32BE(8), 64);
          const offsets = Buffer.alloc(n * 4);
          fs.readSync(fd, offsets, 0, offsets.length, 12);
          for (let i = 0; i < n; i++) familiesAt(fd, offsets.readUInt32BE(i * 4), installed);
        } else familiesAt(fd, 0, installed);
      } catch (e) { /* a font that cannot be read is not counted */ } finally {
        if (fd !== undefined) try { fs.closeSync(fd); } catch (e) { /* closed */ }
      }
    }
  }
  return installed;
}

const has = (family) => installedFamilies().has(String(family).trim().toLowerCase());

const FALLBACKS = {
  serif: ['Times New Roman', 'Times', 'Liberation Serif', 'DejaVu Serif', 'Noto Serif', 'FreeSerif'],
  sans: ['Arial', 'Helvetica', 'Liberation Sans', 'DejaVu Sans', 'Noto Sans', 'FreeSans'],
  mono: ['Courier New', 'Menlo', 'Consolas', 'Liberation Mono', 'DejaVu Sans Mono', 'Noto Sans Mono', 'FreeMono'],
};

/**
 * What the drawer is told about fonts: the machine's own fonts, and for each
 * generic family the first installed font that fills it, so text that names
 * none (or one that is not there) falls to a font of the right kind rather
 * than to an arbitrary one.
 */
function fontOptions() {
  const pick = (list) => list.find(has);
  const serif = pick(FALLBACKS.serif);
  const sans = pick(FALLBACKS.sans);
  const mono = pick(FALLBACKS.mono);
  const options = { loadSystemFonts: true };
  if (serif) { options.defaultFontFamily = serif; options.serifFamily = serif; }
  if (sans) { options.sansSerifFamily = sans; options.cursiveFamily = sans; options.fantasyFamily = sans; }
  if (mono) options.monospaceFamily = mono;
  return options;
}

/* ------------------------------------------------------------- drawing */

let fontsKnown = null;
function opened(text, options = {}) {
  const safe = sealSvg(String(text).replace(/^\uFEFF/, ''));
  if (safe === null) throw new Error('the SVG could not be read');
  let font = { loadSystemFonts: false };
  if (/<(?:[^\s<>/:]+:)?text[\s>]/i.test(safe)) font = fontsKnown = fontsKnown || fontOptions();
  const { Resvg } = require('@resvg/resvg-js');
  return new Resvg(safe, { ...options, font });
}

function size(text) {
  const { width, height } = opened(text);
  return { width, height };
}

const draw = (text, width) => opened(text, { fitTo: { mode: 'width', value: Math.max(1, Math.round(width)) } }).render().asPng();

module.exports = { text, problem, svgAttributes, sealSvg, installedFamilies, fontOptions, size, draw };

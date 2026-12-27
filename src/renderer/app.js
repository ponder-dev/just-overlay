/* Wrapped so this file has a scope of its own. plan.js is loaded as a classic
   script, which puts its own top level names on the window, and two files
   sharing one global lexical scope is how a redeclared name kills a page. */
(function () {
'use strict';

/* The window for Just Overlay.

   It shows things and it collects pointers. It decides almost nothing: where a
   layer sits, how big it is, what it is doing at this second of the video and
   what it is nearly lined up with all come out of plan.js, which is loaded
   before this file.

   That is not tidiness, it is the one fault this tool was built to not repeat.
   The app this grew out of worked the same geometry out twice, once here so it
   could draw a box and once in the engine so it could build a filter graph,
   and when the two drifted the preview lied about the export and nobody found
   out until the file was finished. There is deliberately no geometry in this
   file. Every number below either came from plan.js or is a pixel measurement
   of something on screen, and the second kind is turned into a fraction and
   handed straight to plan.js.

   Nothing here reaches the network, the filesystem or ffmpeg. All of that goes
   through the preload bridge on window.justoverlay. */

const plan = window.JustOverlayPlan;
if (!plan) {
  throw new Error('plan.js did not load, so there is no geometry to work with.');
}
const bridge = window.justoverlay;
// plan.js says its problems through the window's words, and so does this file.
plan.useWords(Kit);
const { t, tn } = Kit;

// The language first, before anything shows a word: main is told it (so its
// pickers and messages follow). reload: a page cannot reload itself here
// (every navigation is refused), so main reloads the window. keep: told just
// before it does, so the video, its layers and a finished result are put back.
Kit.languages({ tell: bridge.language, mistake: bridge.translationMistake, busy: () => busy || reading > 0, reload: bridge.reloadWindow, keep: () => keepForSwitch() });

/* ====================================================== what is on screen === */

/* The job, in exactly the shape plan.js and the engine read. Nothing is kept
   beside it: the stacking order is the order of this array and nothing else,
   and the list of files this reads is worked out from the layers themselves by
   plan.inputPaths rather than being a second list that can fall behind. */
const job = {
  video: null,
  overlays: [],
  output: { dir: null, format: plan.DEFAULT_FORMAT, path: null },
};

/* What has actually been looked at, from ffprobe. Lined up with job.overlays
   by position, with null where a shape is, which is what engine.probe returns
   and what everything in plan.js expects. */
let measurements = { video: null, overlays: [] };

let picked = -1;      // which layer the panel is describing, -1 for none
let playhead = 0;     // seconds into the video
let playing = false;
let busy = false;     // a composite is running
let nodes = [];       // one preview box per layer, in the same order
let raf = 0;

/* ========================================================= small helpers === */

const el = (id) => document.getElementById(id);
const num = (n, fallback) => (Number.isFinite(Number(n)) ? Number(n) : fallback);
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

/* The single place this file touches an element's style, and only ever to set
   a custom property. Where a layer sits is a genuinely dynamic number and a
   variable is the only way the stylesheet can receive one. Everything static
   is in styles.css, and the Content Security Policy blocks style attributes,
   which is what keeps it that way. */
function cssVar(node, name, value) { node.style.setProperty(name, value); }

const pct = (fraction) => `${(fraction * 100).toFixed(4)}%`;

function baseName(p) { return String(p == null ? '' : p).split(/[\\/]/).pop(); }

// 0:03.4, which is the precision a start and an end are worth reading at.
function clock(sec) {
  const s = Math.max(0, num(sec, 0));
  const m = Math.floor(s / 60);
  const rest = s - m * 60;
  return `${m}:${rest < 10 ? '0' : ''}${rest.toFixed(1)}`;
}

function show(id) { el(id).hidden = false; }
function hide(id) { el(id).hidden = true; }

// ipcRenderer.invoke wraps a handler's error as "Error invoking remote
// method 'x': Error: <message>"; only the message is ours to show.
function plainError(err) {
  const text = String((err && err.message) || err || '');
  return text.replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, '');
}

// The error line under the button is the kit's: it is there when it has words
// and gone when it has none. At 800x600 it can sit below the fold, and a
// problem nobody sees looks the same as nothing happening.
// Where the line came from: 'check' is the list of what is wrong with the
// composition (it is worked out again after every edit, so it goes when the
// cause does); anything else is about one act (a drop, a file) and goes with
// the next edit that works.
let errorFrom = null;
function showError(text, from = 'other') {
  errorFrom = from;
  el('error').textContent = text;
  el('error').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}
function clearError() { errorFrom = null; el('error').textContent = ''; }
function errorAfterEdit() {
  if (!el('error').textContent) return;
  if (errorFrom === 'check' && job.video) {
    const still = errorsNow();
    if (still.length) { el('error').textContent = still.join('\n'); return; }
  }
  clearError();
}

// A file that cannot be read arrives already in friendly words: main says them
// in the window's language (an engine error carries what it was about).
function friendly(err) {
  return plainError(err);
}

/* ===================================================== the bridge to plan === */

/* One wrapper per plan function that is called from more than one place, so a
   signature that ever moves is one line to change rather than thirty call
   sites. Nothing in here does arithmetic of its own. */

const frame = () => plan.frameSize(measurements);
const total = () => plan.timelineDuration(measurements);
const windowOf = (layer) => plan.overlayWindow(layer, total());
const measurementFor = (i) => (measurements.overlays || [])[i] || null;

const frameAspect = () => {
  const f = frame();
  return f.width / f.height;
};

/* How tall one layer is per unit of its width, in frame fractions. The number
   a corner drag needs to anchor the opposite corner, and the number the layer
   list needs to know how tall to draw a box. */
const ratioFor = (layer, i) => plan.heightPerWidth(layer, measurementFor(i), frameAspect());

/* A layer as snapPosition wants to see the others: position and size in frame
   fractions, with the height in the unit y is measured in. */
const asNeighbour = (layer, i) => ({
  x: num(layer.x, 0),
  y: num(layer.y, 0),
  w: num(layer.w, 0),
  h: num(layer.w, 0) * ratioFor(layer, i),
});

const warningsNow = () => plan.validate(job, measurements, { window: true })
  .filter((p) => p.level === 'warning').map((p) => p.message);
const errorsNow = () => plan.validate(job, measurements, { window: true })
  .filter((p) => p.level === 'error').map((p) => p.message);

/* ================================================ the preview, layer by layer === */

/*
 * Building the boxes.
 *
 * Rebuilt only when the set of layers changes, never during a drag: rebuilding
 * mid-drag would delete the element holding the pointer and the gesture would
 * end halfway through. A drag only moves numbers, and paint() below writes
 * those onto the boxes that are already there.
 *
 * The order of these elements is the stacking order, because a later sibling
 * draws over an earlier one and also receives the click first, which is what
 * makes clicking the visible layer select the visible layer.
 */
function buildLayers() {
  const holder = el('layers');
  holder.textContent = '';
  layerUnshown.clear();
  nodes = job.overlays.map((layer, i) => {
    const box = document.createElement('div');
    box.className = 'layer';
    box.dataset.i = String(i);

    if (layer.kind === 'shape') {
      const shape = document.createElement('div');
      shape.className = layer.outline ? 'layer-shape outline' : 'layer-shape';
      cssVar(shape, '--shape', String(layer.color || 'white'));
      box.appendChild(shape);
    } else if (layer.kind === 'video') {
      const clip = document.createElement('video');
      clip.className = 'layer-art';
      // Never audible, here or in the export. A layer's own soundtrack is not
      // mixed in, and a preview that played it would be promising otherwise.
      clip.muted = true;
      clip.playsInline = true;
      clip.preload = 'auto';
      clip.src = bridge.fileUrl(layer.path);
      clip.addEventListener('error', () => noteUnshown(layer.path));
      box.appendChild(clip);
    } else {
      const art = document.createElement('img');
      art.className = 'layer-art';
      art.alt = '';
      art.addEventListener('error', () => noteUnshown(layer.path));
      art.src = bridge.fileUrl(layer.path);
      box.appendChild(art);
      // Chromium does not draw a TIFF, so the box would sit empty. Said now,
      // not left to an error that may not come.
      if (/\.tiff?$/i.test(String(layer.path))) noteUnshown(layer.path);
    }

    for (const corner of ['nw', 'ne', 'sw', 'se']) {
      const grip = document.createElement('span');
      grip.className = 'handle';
      grip.dataset.corner = corner;
      box.appendChild(grip);
    }

    holder.appendChild(box);
    return box;
  });
}

/* Pictures and clips the window cannot draw (a TIFF, a container Chromium does
   not play) show as empty boxes. The export does not use this window's player,
   so it can still be right; the person is told which ones are blank. */
const layerUnshown = new Set();
let baseUnshown = false;
function noteUnshown(file) {
  if (file === null) baseUnshown = true; else layerUnshown.add(file);
  drawPreviewNote();
}
function drawPreviewNote() {
  const parts = [];
  if (baseUnshown) parts.push(t('the video underneath ({name})', { name: baseName(job.video) }));
  for (const file of layerUnshown) parts.push(baseName(file));
  const node = el('preview-note');
  node.hidden = !parts.length;
  if (!parts.length) return;
  const list = new Intl.ListFormat(Kit.lang === 'en' ? 'en-GB' : Kit.lang, { style: 'long', type: 'conjunction' }).format(parts);
  node.textContent = baseUnshown
    ? t('This window cannot show {list}, so the preview is blank there and Play is off. The finished video is made from the file itself, not from this preview.', { list })
    : t('This window cannot show {list}, so the preview is blank there. The finished video is made from the file itself, not from this preview.', { list });
  if (baseUnshown) el('play').disabled = true;
}

/*
 * Where every layer is, and what it is doing, at this second of the video.
 *
 * All four answers come out of plan.js. slideAt says how far out of place an
 * arrival or a departure has pushed it, opacityAt says how far through a fade
 * it is, pixelBox turns the fractions into pixels, and rotationGrowth says
 * where a tilt puts the picture, which is not where an untilted one would sit.
 * Between them the preview shows what the filter graph will do, because it is
 * reading the same functions the filter graph is built from.
 */
function paint() {
  if (!job.video) return;
  const f = frame();

  job.overlays.forEach((layer, i) => {
    const node = nodes[i];
    if (!node) return;

    const w = windowOf(layer);
    const clipLength = Number((measurementFor(i) || {}).duration) || 0;
    const { alpha: live, drift } = plan.previewState(layer, w, clipLength, playhead);
    const shown = { ...layer, x: num(layer.x, 0) + drift.x, y: num(layer.y, 0) + drift.y };
    const box = plan.pixelBox(shown, f, measurementFor(i));
    // pixelBox leaves the height null for a picture nothing has measured yet,
    // rather than inventing one. Square is the honest placeholder.
    const height = box.height == null ? box.width : box.height;
    const grown = plan.rotationGrowth(layer.rotate, box.width, height);

    // The export puts the grown box's corner at the layer's position, so the
    // picture inside sits half the growth further in. The node here is the
    // unrotated picture turned about its own center, so it moves in by the
    // same amount, not out by it.
    cssVar(node, '--lx', pct((box.x + grown.dx) / f.width));
    cssVar(node, '--ly', pct((box.y + grown.dy) / f.height));
    cssVar(node, '--lw', pct(box.width / f.width));
    cssVar(node, '--lh', pct(height / f.height));
    cssVar(node, '--rot', `${num(layer.rotate, 0)}deg`);

    /*
     * A layer that is not on screen at this second is not drawn, because the
     * preview is a claim about the finished video. The one exception is the
     * layer being edited, which is shown as a ghost with a dashed edge: you
     * cannot place a thing you cannot see, and a dashed ghost cannot be
     * mistaken for a layer that is really there.
     */
    const alpha = live;

    const ghost = alpha <= 0 && i === picked;
    node.classList.toggle('ghost', ghost);
    cssVar(node, '--op', String(ghost ? 0.25 : alpha));
    node.classList.toggle('picked', i === picked);
  });

  syncClips();
}

/* An overlay that is a clip plays along with the video underneath, offset by
   where its window starts. It is a placement preview rather than a cutting
   room: a frame or two of drift while scrubbing is not worth chasing, and the
   export takes its timing from the filter graph rather than from this. */
function syncClips() {
  job.overlays.forEach((layer, i) => {
    if (!layer || layer.kind !== 'video') return;
    const clip = nodes[i] && nodes[i].querySelector('video');
    if (!clip || !clip.duration) return;
    const w = windowOf(layer);
    const into = playhead - w.start;
    const inside = into >= 0 && playhead <= w.end;
    if (!inside) {
      if (!clip.paused) clip.pause();
      return;
    }
    if (Math.abs(clip.currentTime - into) > 0.3) {
      clip.currentTime = clamp(into, 0, Math.max(0, clip.duration - 0.05));
    }
    if (playing && clip.paused) clip.play().catch(() => {});
    if (!playing && !clip.paused) clip.pause();
  });
}

/* Dragging and resizing must never leave a layer where validate refuses it:
   resizedBy moves the far corner by what the width lost and does not clamp
   that, and a snap can land a narrow layer past the edge. */
function keepInside(layer) {
  layer.x = clamp(num(layer.x, 0), plan.POSITION_MIN, plan.POSITION_MAX);
  layer.y = clamp(num(layer.y, 0), plan.POSITION_MIN, plan.POSITION_MAX);
}

/* ==================================================== dragging and resizing === */

/*
 * The pointer maths, and where it stops.
 *
 * This end owns exactly one thing: turning pixels the pointer travelled into
 * fractions of the frame. Everything after that is plan.js. movedBy clamps a
 * layer so it can hang half off the edge without being lost, resizedBy holds
 * the opposite corner still, and snapPosition says what the centre caught.
 * None of those three is reimplemented here, which is the whole point of them
 * being there.
 */
el('layers').addEventListener('pointerdown', (e) => {
  if (busy) return;
  const box = e.target.closest('.layer');
  if (!box) return;
  const i = Number(box.dataset.i);
  const layer = job.overlays[i];
  if (!layer) return;

  select(i);
  pause();
  e.preventDefault();

  const grip = e.target.closest('.handle');
  const corner = grip ? grip.dataset.corner : null;
  const rect = el('frame').getBoundingClientRect();
  const startX = e.clientX;
  const startY = e.clientY;
  const before = { ...layer };
  const ratio = ratioFor(layer, i);
  const others = job.overlays
    .map((other, k) => (k === i ? null : asNeighbour(other, k)))
    .filter(Boolean);

  box.classList.add('dragging');
  box.setPointerCapture(e.pointerId);

  const onMove = (ev) => {
    // The only arithmetic in this file, and it is a unit conversion: how far
    // the pointer went, as a fraction of the box it went across.
    const dx = (ev.clientX - startX) / rect.width;
    const dy = (ev.clientY - startY) / rect.height;

    if (corner) {
      Object.assign(layer, plan.resizedBy(before, corner, dx, ratio));
      keepInside(layer);
      hideGuides();
    } else {
      const moved = plan.movedBy(before, dx, dy);
      // snapPosition works on the centre, because lining something up is
      // almost always about its middle. Converted once on the way in and once
      // on the way out, here, so plan.js never has to hold a corner.
      const size = { w: num(moved.w, 0), h: num(moved.w, 0) * ratio };
      const caught = plan.snapPosition(
        moved.x + size.w / 2, moved.y + size.h / 2, size, others);
      layer.x = caught.x - size.w / 2;
      layer.y = caught.y - size.h / 2;
      keepInside(layer);
      drawGuides(caught.guides);
    }
    paint();
    drawLayerFacts();
  };

  const done = () => {
    box.removeEventListener('pointermove', onMove);
    box.removeEventListener('pointerup', done);
    box.removeEventListener('pointercancel', done);
    box.classList.remove('dragging');
    hideGuides();
    afterChange();
  };
  box.addEventListener('pointermove', onMove);
  box.addEventListener('pointerup', done);
  box.addEventListener('pointercancel', done);
});

/* Nothing is decided here. snapPosition reported what caught and this only
   draws it where it caught. */
function drawGuides(guides) {
  hideGuides();
  for (const guide of guides || []) {
    const node = el(guide.axis === 'x' ? 'guide-x' : 'guide-y');
    cssVar(node, '--at', pct(guide.at));
    node.hidden = false;
  }
}
function hideGuides() {
  el('guide-x').hidden = true;
  el('guide-y').hidden = true;
}

/* ============================================================ the layers === */

function newLayer(over) {
  return { ...plan.DEFAULT_OVERLAY, ...over };
}

async function addAssets(kind) {
  if (busy) return;
  let paths = [];
  try {
    paths = await bridge.pickOverlay(kind);
  } catch (err) {
    return complain(err);
  }
  await addPaths(kind, paths);
}

/* Each entry is a path, or { kind, path } where the kind is already known (a
   folder's contents come in as a mix of pictures and clips). One at a time:
   every add measures the whole job again, so two at once would race. */
let reading = 0;
let addChain = Promise.resolve();
function addPaths(kind, paths, left = '') {
  const done = addChain.then(() => addPathsNow(kind, paths, left));
  addChain = done.catch(() => {});
  return done;
}

async function addPathsNow(kind, paths, left) {
  if (!paths || !paths.length) { if (left) showError(left); return; }
  const before = job.overlays.length;
  const entries = paths.map((one) => ({
    // A new layer starts a third of the frame wide, near the top left, and on
    // for the whole video, which is the watermark case and the one somebody
    // most often wants without saying so.
    kind: typeof one === 'string' ? kind : one.kind,
    path: typeof one === 'string' ? one : one.path,
  }));
  const lay = (e) => job.overlays.push(newLayer({ kind: e.kind, path: e.path, x: 0.08, y: 0.08, w: 0.3, start: 0, end: null }));
  const failed = [];

  reading++;
  refreshGo();
  drawList();
  try {
    let all = false;
    if (entries.length > 1) {
      entries.forEach(lay);
      try {
        await remeasure();
        all = true;
      } catch (err) {
        // One file that cannot be read (a damaged picture in a folder) must
        // not take the good ones with it, nor leave layers behind that every
        // later measurement would trip over: back out, then one at a time.
        job.overlays.length = before;
      }
    }
    if (!all) {
      for (const e of entries) {
        lay(e);
        try {
          await remeasure();
        } catch (err) {
          job.overlays.pop();
          failed.push(friendly(err));
        }
      }
    }
  } finally {
    reading--;
    refreshGo();
  }

  const added = job.overlays.length - before;
  if (added) {
    select(job.overlays.length - 1);
    stale();
    redraw();
  } else {
    drawList();
  }
  const words = [...failed, left].filter(Boolean).join(' ');
  if (words) {
    if (added) showError(words); else complain(words);
  }
}

function addShape() {
  if (busy) return;
  job.overlays.push(newLayer({
    kind: 'shape', path: null, x: 0.1, y: 0.7, w: 0.4, h: 0.12, color: 'white',
  }));
  // A shape has nothing to measure, and its slot has to stay lined up with the
  // layer it belongs to, which is what the null is for.
  measurements.overlays.push(null);
  select(job.overlays.length - 1);
  stale();
  redraw();
}

/* Undo for removed layers: every one is kept, last removed first, and the note
   says how many can come back so a second delete is never a silent loss. */
let removedStack = [];
const lastRemoved = () => removedStack[removedStack.length - 1] || null;

function showUndo(text) {
  el('undo-text').textContent = text;
  el('undo-note').hidden = false;
}

function removeLayer(i) {
  if (busy || !job.overlays[i]) return;
  const [layer] = job.overlays.splice(i, 1);
  const [measure] = measurements.overlays.splice(i, 1);
  removedStack.push({ layer, measure, index: i, label: t('layer {n}, {what}', { n: i + 1, what: describe(layer) }) });
  const n = removedStack.length;
  showUndo(t('Removed layer {n}, {what}.', { n: i + 1, what: describe(layer) })
    + (n > 1 ? ' ' + t('{count} layers removed so far; Undo brings them back one at a time, the last first.', { count: n }) : ''));
  select(Math.min(i, job.overlays.length - 1));
  stale();
  redraw();
  settleFocus();
}

function clearUndo() {
  removedStack = [];
  el('undo-note').hidden = true;
}

function undoRemove() {
  if (busy || !removedStack.length) return;
  const { layer, measure, index } = removedStack.pop();
  const at = Math.min(index, job.overlays.length);
  job.overlays.splice(at, 0, layer);
  measurements.overlays.splice(at, 0, measure);
  if (removedStack.length) {
    showUndo(t('Brought back layer {n}. Undo again brings back {what}.', { n: at + 1, what: removedStack[removedStack.length - 1].label }));
  } else {
    el('undo-note').hidden = true;
  }
  select(at);
  stale();
  redraw();
  settleFocus();
}

// A control that was pressed and is gone (the last layer's Remove button) takes
// focus with it, and the next Tab would start from nowhere in particular.
function settleFocus() {
  if (document.activeElement && document.activeElement !== document.body) return;
  const row = el('layer-list').querySelector('.layer-row[tabindex="0"]');
  (row || el('add-image')).focus();
}

/* Moving a layer up or down the stack is moving it in the array, because the
   array is the only record of the order and the engine composites in exactly
   that order. The measurements travel with it or they stop describing it. */
function moveLayer(from, to) {
  if (busy || to < 0 || to >= job.overlays.length || from === to) return;
  job.overlays = plan.moveOverlay(job.overlays, from, to);
  measurements.overlays = plan.moveOverlay(measurements.overlays, from, to);
  select(to);
  stale();
  redraw();
}

function select(i) {
  picked = job.overlays[i] ? i : -1;
  if (el('pos-note')) el('pos-note').hidden = true;
  drawList();
  drawPanel();
  paint();
}

/* ======================================================= the layer list === */

const KIND_LABEL = (layer) => kindLabels()[layer.kind] || t('Something');
// The words for each choice the tables in plan.js name, said in the window's language.
const kindLabels = () => ({ image: t('A picture'), video: t('A video'), shape: t('A solid shape') });
const animLabels = () => ({ none: t('Just appear'), fade: t('Fade'), slide: t('Slide') });
const slideLabels = () => ({ below: t('From below'), above: t('From above'), left: t('From the left'), right: t('From the right') });
const colorName = (c) => ({ white: t('white'), black: t('black'), red: t('red'), yellow: t('yellow'), green: t('green'), blue: t('blue') })[c] || String(c);
const KIND_ICON = { image: 'photo', video: 'video', shape: 'shape' };

function describe(layer) {
  if (layer.kind !== 'shape') return baseName(layer.path);
  const color = colorName(layer.color);
  return layer.outline ? t('A solid shape, outline {color}', { color }) : t('A solid shape, solid {color}', { color });
}

/* Top of the list is the top of the stack, which is the way every layer list
   anybody has used works. The array is the other way round, bottom first, so
   the mapping happens once, here. Each layer is one of the kit's picture
   tiles: its own picture, a frame grabbed from a clip, or a swatch of the
   shape; the number messages use is the badge and its window is the note. */
const thumbs = new Map(); // a clip's path to a small picture of one frame, or '' while it is being grabbed

// One frame of a clip is made by the main side (its own ffmpeg), so the window never waits on it.
function grabFrame(path, done) {
  bridge.frameOf(path).then((url) => { thumbs.set(path, url || '-'); done(url); }, () => { thumbs.set(path, '-'); });
}

function drawTilePicture(box, item) {
  const layer = job.overlays[item.id];
  if (!layer) return;
  if (layer.kind === 'shape') {
    const sw = document.createElement('div');
    sw.className = layer.outline ? 'layer-shape outline tile-swatch' : 'layer-shape tile-swatch';
    cssVar(sw, '--shape', String(layer.color || 'white')); // the very value the stage uses
    box.append(sw);
  } else if (layer.kind === 'image') {
    const img = document.createElement('img');
    img.alt = ''; img.draggable = false; img.loading = 'lazy'; img.decoding = 'async';
    img.src = bridge.fileUrl(layer.path);
    img.addEventListener('error', () => img.replaceWith(Kit.icon('photo')));
    box.append(img);
  } else {
    const have = thumbs.get(layer.path);
    const frameImg = (url) => {
      const img = document.createElement('img');
      img.alt = ''; img.draggable = false; img.src = url;
      return img;
    };
    const show = (url) => {
      if (!url || url === '-') return;
      for (const li of el('layer-list').querySelectorAll('.k-tile')) {
        if (li.dataset.path !== layer.path) continue;
        const pic = li.querySelector('.k-tile-pic');
        const icon = pic && pic.querySelector(':scope > .k-icon');
        if (icon) icon.replaceWith(frameImg(url));
      }
    };
    if (have && have !== '-') { box.append(frameImg(have)); return; } // a frame already in hand goes straight into this box
    box.append(Kit.icon('video'));
    if (have === undefined) { thumbs.set(layer.path, ''); setTimeout(() => grabFrame(layer.path, show), 0); }
  }
}

function drawList() {
  const list = el('layer-list');
  const hadFocus = list.contains(document.activeElement);
  const items = [];
  for (let i = job.overlays.length - 1; i >= 0; i--) {
    const layer = job.overlays[i];
    const w = windowOf(layer);
    items.push({
      id: String(i),
      caption: describe(layer),
      badge: String(i + 1), // the number messages use ("Layer 2 ..."), counted from the bottom
      note: t('{from} to {until}', { from: clock(w.start), until: clock(w.end) }),
      title: describe(layer),
      layer, w,
    });
  }
  Kit.tiles.render(list, items, {
    selected: job.overlays[picked] ? String(picked) : null,
    picture: drawTilePicture,
    onSelect: (id) => select(Number(id)),
    decorate: (li, item) => {
      li.classList.add('layer-row');
      li.dataset.i = item.id;
      if (item.layer.kind === 'video') li.dataset.path = item.layer.path;
      li.setAttribute('aria-label', t('Layer {n}: {what}, {from} to {until}', { n: Number(item.id) + 1, what: describe(item.layer), from: clock(item.w.start), until: clock(item.w.end) }));
    },
  });

  if (hadFocus) {
    const row = list.querySelector('.layer-row[tabindex="0"]');
    if (row) row.focus();
  }

  const notes = warningsNow();
  el('layer-hint').textContent = reading
    ? t('Reading what you added...')
    : job.overlays.length
      ? notes.join(' ')
      : t('Nothing on top of it yet. Add a picture, a clip or a shape.');
}

/* The list by keyboard. Up and Down choose a layer, Alt with an arrow moves it
   (Shift for bigger steps), [ and ] make it smaller or bigger, Delete takes it
   off (and Undo brings it back). Choosing and moving are the same row, so a
   person never has to find a second place to do it. */
el('layer-list').addEventListener('keydown', (e) => {
  const row = e.target.closest('.layer-row');
  if (!row || busy) return;
  const i = Number(row.dataset.i);
  const last = job.overlays.length - 1;
  const key = e.key;
  const handled = () => { e.preventDefault(); e.stopPropagation(); };

  if ((e.metaKey || e.ctrlKey) && key.toLowerCase() === 'z') { handled(); return undoRemove(); }
  if (e.metaKey || e.ctrlKey) return;

  if (e.altKey && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(key)) {
    handled();
    if (picked !== i) select(i);
    const step = e.shiftKey ? 0.05 : 0.01;
    const dx = key === 'ArrowLeft' ? -step : key === 'ArrowRight' ? step : 0;
    const dy = key === 'ArrowUp' ? -step : key === 'ArrowDown' ? step : 0;
    return nudge(dx, dy);
  }
  if (key === '[' || key === ']') {
    handled();
    if (picked !== i) select(i);
    return grow((key === ']' ? 1 : -1) * (e.shiftKey ? 0.05 : 0.02));
  }
  if (e.altKey) return;
  // Up and Down move a whole row of the grid, Left and Right one tile.
  const cols = Math.max(1, getComputedStyle(el('layer-list')).gridTemplateColumns.split(' ').filter(Boolean).length);
  const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -cols, ArrowDown: cols }[key];
  if (step !== undefined) {
    handled();
    const at = Math.min(last, Math.max(0, (last - i) + step)); // place in the list, top layer first
    return select(last - at);
  }
  if (key === 'Home') { handled(); return select(last); }
  if (key === 'End') { handled(); return select(0); }
  if (key === 'Enter' || key === ' ') { handled(); return select(i); }
  if (key === 'Delete' || key === 'Backspace') { handled(); removeLayer(i); }
}, true); // before the tiles' own arrows, so one key does one thing

/* Moving and sizing the chosen layer by a fixed step, through plan.js, then the
   same clamp as a drag. */
function afterEdit() {
  stale();
  paint();
  drawList();
  drawPanel();
}
function nudge(dx, dy) {
  const layer = job.overlays[picked];
  if (!layer || busy) return;
  Object.assign(layer, plan.movedBy(layer, dx, dy));
  keepInside(layer);
  afterEdit();
}
function grow(dw) {
  const layer = job.overlays[picked];
  if (!layer || busy) return;
  Object.assign(layer, plan.resizedBy(layer, 'se', dw, ratioFor(layer, picked)));
  keepInside(layer);
  afterEdit();
}


/* ================================================== the panel for one layer === */

function fillSelect(id, labels, chosen) {
  const node = el(id);
  node.textContent = '';
  for (const [value, label] of Object.entries(labels)) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    node.appendChild(option);
  }
  node.value = chosen;
}

/* The shapes' colours, the six names plan.js and the engine both know. */
const COLORS = ['white', 'black', 'red', 'yellow', 'green', 'blue'];
const colors = Kit.swatches(el('color'), COLORS, {
  value: 'white',
  onChange: (value) => onLayer((layer) => { layer.color = value; redraw(); })(),
});

/* The two ends of a layer's window are one two-thumb range, in seconds. It is
   built again whenever the layer or its window changes from somewhere else, and
   left alone while a thumb is being dragged (building it again would delete the
   thumb under the pointer). */
function drawWindow(layer) {
  const dur = total();
  const w = windowOf(layer);
  // Building the range again deletes the thumb under the keyboard's finger, and
  // focus would drop to nowhere after one arrow press. Put it back on the
  // thumb that had it.
  const root = el('window-range');
  const spot = [...root.querySelectorAll('input')].indexOf(document.activeElement);
  Kit.range2(root, {
    min: 0, max: Math.max(dur, plan.MIN_WINDOW), step: 0.1, from: w.start, to: w.end,
    onChange: ([from, until]) => {
      const now = job.overlays[picked];
      if (!now || busy) return;
      // Held apart by the shortest window plan.js will honour, so a thumb
      // cannot be dragged into a state where the layer would never be seen.
      now.start = clamp(from, 0, Math.max(0, dur - plan.MIN_WINDOW));
      now.end = clamp(until, now.start + plan.MIN_WINDOW, dur);
      stale();
      paint();
      drawList();
      drawLayerFacts();
      drawWindowRead(now);
    },
  });
  if (spot >= 0) {
    const thumb = root.querySelectorAll('input')[spot];
    if (thumb) thumb.focus();
  }
}
function drawWindowRead(layer) {
  const w = windowOf(layer);
  el('window-read').textContent = t('{from} to {until}', { from: clock(w.start), until: clock(w.end) });
}
// Once a thumb is let go, the range shows what was actually kept.
el('window-range').addEventListener('change', () => {
  const layer = job.overlays[picked];
  if (layer) drawWindow(layer);
});

/*
 * The settings in tabs, so none is out of sight under a scroll (a setting you
 * cannot see is a setting that does not exist). The open tab is carried across
 * a language switch.
 */
const SIDE_TABS = [['add', t('Add on top')], ['look', t('Look')], ['motion', t('Motion')], ['save', t('Save')]];
let sideTab = 'add';
const sideTabs = Kit.tabs(el('side-tabs'), SIDE_TABS, {
  value: sideTab,
  onChange: (v) => { sideTab = v; },
  panels: { add: el('panel-add'), look: el('panel-look'), motion: el('panel-motion'), save: el('panel-save') },
});
function showTab(name) {
  sideTab = SIDE_TABS.some(([v]) => v === name) ? name : 'add';
  sideTabs.set(sideTab);
}

function drawPanel() {
  const layer = job.overlays[picked];
  el('layer-panel').hidden = !layer;
  for (const id of ['look', 'motion']) {
    el(id + '-fields').hidden = !layer;
    el(id + '-none').hidden = Boolean(layer);
  }
  el('layer-up').disabled = !layer || busy || picked >= job.overlays.length - 1;
  el('layer-down').disabled = !layer || busy || picked <= 0;
  if (!layer) return;

  el('layer-name').textContent = t('Layer {n}: {what}', { n: picked + 1, what: describe(layer) });
  el('layer-name').title = el('layer-name').textContent;
  drawLayerFacts();
  drawPosition(layer);

  const isShape = layer.kind === 'shape';
  el('shape-field').hidden = !isShape;
  // A drawn shape cannot be tilted: the filter that draws it takes a rectangle
  // and nothing else. Offering the control and quietly ignoring it would be
  // worse than not offering it.
  el('rotate-field').hidden = isShape;
  if (isShape) {
    colors.set(String(layer.color || 'white'));
    el('outline').checked = Boolean(layer.outline);
  }

  el('opacity').value = String(Math.round(num(layer.opacity, 1) * 100));
  el('opacity-read').textContent = `${Math.round(num(layer.opacity, 1) * 100)}%`;
  el('rotate').value = String(num(layer.rotate, 0));
  el('rotate-read').textContent = `${num(layer.rotate, 0)}°`;

  drawWindow(layer);
  drawWindowRead(layer);

  fillSelect('anim-in', animLabels(), layer.animIn || plan.DEFAULT_ANIMATION);
  fillSelect('anim-out', animLabels(), layer.animOut || plan.DEFAULT_ANIMATION);
  fillSelect('slide-from', slideLabels(), layer.slideFrom || plan.DEFAULT_SLIDE);
  el('slide-field').hidden = !(plan.slides(layer, 'in') || plan.slides(layer, 'out'));
}

function drawPosition(layer) {
  el('pos-x').value = String(Math.round(num(layer.x, 0) * 100));
  el('pos-y').value = String(Math.round(num(layer.y, 0) * 100));
  el('pos-w').value = String(Math.round(num(layer.w, 0) * 100));
}
el('pos-x').min = String(Math.round(plan.POSITION_MIN * 100));
el('pos-y').min = el('pos-x').min;
el('pos-x').max = String(Math.round(plan.POSITION_MAX * 100));
el('pos-y').max = el('pos-x').max;
el('pos-w').min = String(Math.round(plan.SIZE_MIN * 100));
el('pos-w').max = String(Math.round(plan.SIZE_MAX * 100));

function drawLayerFacts() {
  const layer = job.overlays[picked];
  if (!layer) return;
  const f = frame();
  const box = plan.pixelBox(layer, f, measurementFor(picked));
  const vars = { w: box.width, h: box.height, x: box.x, y: box.y, fw: f.width, fh: f.height };
  el('layer-facts').textContent = box.height == null
    ? t('{w} wide at {x}, {y} in a {fw} by {fh} frame', vars)
    : t('{w} by {h} at {x}, {y} in a {fw} by {fh} frame', vars);
  drawPosition(layer);
}

/* Everything in the panel writes onto the selected layer and then repaints.
   None of it changes what is on the disk, so none of it needs a probe. */
// A finished video describes the composition as it was. Once that changes the
// "Done." card would be telling somebody the file on disk has what they now
// see, so it goes the moment anything that reaches the export is touched.
function stale() {
  errorAfterEdit();
  if (runState === 'done' || runState === 'failed') resetRun();
}

function onLayer(handler) {
  return () => {
    const layer = job.overlays[picked];
    if (!layer || busy) return;
    stale();
    handler(layer);
    paint();
    drawList();
    drawPanel();
  };
}

el('opacity').addEventListener('input', onLayer((layer) => {
  layer.opacity = Number(el('opacity').value) / 100;
}));
el('rotate').addEventListener('input', onLayer((layer) => {
  layer.rotate = Number(el('rotate').value);
}));
el('outline').addEventListener('change', onLayer((layer) => {
  // Pixels of edge, or null for solid, which is the shape plan.js and the
  // engine both read. Three is the thinnest that survives being scaled down.
  layer.outline = el('outline').checked ? 3 : null;
  redraw();
}));
el('anim-in').addEventListener('change', onLayer((layer) => { layer.animIn = el('anim-in').value; }));
el('anim-out').addEventListener('change', onLayer((layer) => { layer.animOut = el('anim-out').value; }));
el('slide-from').addEventListener('change', onLayer((layer) => { layer.slideFrom = el('slide-from').value; }));

/* The boxes under "Where it sits": the same move and resize, typed. */
/* A typed number that would put the layer off the picture is brought back so
   some of it stays in the frame, and the box says so. */
function fitTyped(layer, nx, ny, nw) {
  const f = frame();
  const measure = measurementFor(picked);
  const probe = { ...layer, w: nw };
  const box = plan.pixelBox(probe, f, measure);
  const wf = nw;
  const hf = (box.height == null ? box.width : box.height) / f.height;
  // Within what validate accepts, and never with less than a tenth of the
  // layer's own size left in the picture.
  const keepX = Math.min(wf, 0.1);
  const keepY = Math.min(hf, 0.1);
  const fx = clamp(nx, Math.max(plan.POSITION_MIN, keepX - wf), Math.min(plan.POSITION_MAX, 1 - keepX));
  const fy = clamp(ny, Math.max(plan.POSITION_MIN, keepY - hf), Math.min(plan.POSITION_MAX, 1 - keepY));
  return { x: fx, y: fy, changed: Math.abs(fx - nx) > 1e-9 || Math.abs(fy - ny) > 1e-9 };
}

function posNote(text) {
  el('pos-note').textContent = text;
  el('pos-note').hidden = !text;
}

for (const id of ['pos-x', 'pos-y']) {
  el(id).addEventListener('change', onLayer((layer) => {
    const nx = Number(el('pos-x').value);
    const ny = Number(el('pos-y').value);
    if (el('pos-x').value === '' || el('pos-y').value === '' || !Number.isFinite(nx) || !Number.isFinite(ny)) return;
    const fit = fitTyped(layer, nx / 100, ny / 100, num(layer.w, 0));
    Object.assign(layer, plan.movedBy(layer, fit.x - num(layer.x, 0), fit.y - num(layer.y, 0)));
    keepInside(layer);
    posNote(fit.changed ? t('{x}, {y} would put the layer off the picture, so it was moved to {nx}, {ny}.', { x: nx, y: ny, nx: Math.round(layer.x * 100), ny: Math.round(layer.y * 100) }) : '');
  }));
}
el('pos-w').addEventListener('change', onLayer((layer) => {
  const nw = Number(el('pos-w').value);
  if (el('pos-w').value === '' || !Number.isFinite(nw)) return;
  Object.assign(layer, plan.resizedBy(layer, 'se', nw / 100 - num(layer.w, 0), ratioFor(layer, picked)));
  keepInside(layer);
  posNote('');
}));

el('from-here').addEventListener('click', onLayer((layer) => {
  const end = num(layer.end, total());
  layer.start = clamp(playhead, 0, Math.max(0, end - plan.MIN_WINDOW));
}));
el('until-here').addEventListener('click', onLayer((layer) => {
  layer.end = clamp(playhead, num(layer.start, 0) + plan.MIN_WINDOW, total());
}));
el('whole').addEventListener('click', onLayer((layer) => {
  layer.start = 0;
  // Null rather than the length, so it stays "the rest of the video" if the
  // video is ever swapped for a longer one.
  layer.end = null;
}));

el('layer-up').addEventListener('click', () => moveLayer(picked, picked + 1));
el('layer-down').addEventListener('click', () => moveLayer(picked, picked - 1));
el('layer-remove').addEventListener('click', () => removeLayer(picked));
el('undo').addEventListener('click', undoRemove);
el('add-image').addEventListener('click', () => addAssets('image'));
el('add-video').addEventListener('click', () => addAssets('video'));
el('add-shape').addEventListener('click', addShape);

/* ============================================================== playback === */

function play() {
  if (!job.video || busy) return;
  playing = true;
  el('play').textContent = t('Pause');
  el('video').play().catch(() => {});
  tick();
}
function pause() {
  playing = false;
  el('play').textContent = t('Play');
  const video = el('video');
  if (!video.paused) video.pause();
  cancelAnimationFrame(raf);
  raf = 0;
  syncClips();
}
function tick() {
  if (!playing) return;
  seek(el('video').currentTime, false);
  raf = requestAnimationFrame(tick);
}

function seek(seconds, moveVideo = true) {
  const dur = total();
  playhead = clamp(num(seconds, 0), 0, dur);
  if (moveVideo) el('video').currentTime = playhead;
  el('scrub').value = String(dur > 0 ? Math.round((playhead / dur) * 2000) : 0);
  el('time').textContent = `${clock(playhead)} / ${clock(dur)}`;
  paint();
}

el('play').addEventListener('click', () => (playing ? pause() : play()));
el('scrub').addEventListener('input', () => {
  pause();
  seek((Number(el('scrub').value) / 2000) * total());
});
el('video').addEventListener('ended', pause);
// A container ffprobe reads and Chromium cannot play (some AVI and MKV, HEVC in
// MOV) opens the editor on a black frame. Said, instead of a clock that never moves.
el('video').addEventListener('error', () => {
  if (!job.video) return;
  pause();
  noteUnshown(null);
});

/* ================================================== opening and starting over === */

/* The start block every Just tool opens with, from the kit. Its drop zone is
   only a picture of where to drop: the drop itself is caught on the whole
   window further down (the veil), so the rules for a video, for several files
   and for a folder stay in one place. */
const start = Kit.start(el('start'), {
  name: 'Just Overlay',
  version: bridge.version,
  line: t('Put things on top of a video.'),
  icon: 'layers',
  say: t('Drop a video or a folder here'),
  choose: t('Choose a video'),
  takes: t('{kinds}. A folder opens the first video in it. Then lay pictures, clips or shapes on top.', { kinds: videoKinds('disjunction') }),
  onChoose: () => browse(),
  // Windows and Linux pickers take files or folders, never both in one, so
  // there a folder has a button of its own. A Mac's picker takes either.
  also: bridge.folderButton ? { label: t('Choose a folder'), onClick: () => browseFolder() } : null,
  skill: {
    copy: () => bridge.skillText(),
    about: () => bridge.openHowItWorks(),
  },
});
start.buttons.choose.id = 'browse';
if (start.buttons.also) start.buttons.also.id = 'browse-folder';

/* Making the video, done and failed, from the kit, right under the button. */
const run = Kit.run(el('run'), {
  onCancel: () => bridge.cancelComposite(),
  onReveal: () => { if (lastMade) bridge.revealFile(lastMade); },
  onAgain: () => startAgain(),
  onRetry: () => (retryOut ? make(retryOut) : el('go').click()),
  onState: (state) => { runState = state; },
});
run.buttons.cancel.id = 'cancel';
run.buttons.reveal.id = 'reveal';
run.buttons.again.id = 'again';
run.buttons.retry.id = 'retry';
let lastMade = null;
let runState = 'idle';
// The name a run that failed was making, so Try again goes back to it instead
// of asking where to save all over again.
let retryOut = null;
function resetRun() {
  run.reset();
  lastMade = null;
}

Kit.icons();
Kit.footer(document.querySelector('footer'), {
  onSite: () => bridge.openSite(),
  onLicences: () => bridge.openLicences(),
});
// Opened by a flow for one step: the video takes the dropped-file path, the pictures the flow saved
// are laid on it, a bar says where this is, and Done and Skip answer (the kit's turn part).
// Outside a flow it does nothing.
const belt = Kit.turn({
  bridge: bridge.turn,
  onFiles: async (paths, admitted) => {
    await intake(paths);
    const layers = (admitted && Array.isArray(admitted.layers)) ? admitted.layers : [];
    if (!job.video || !layers.length) return;
    const before = job.overlays.length;
    await addPaths('image', layers.map((l) => ({ kind: 'image', path: l.path })));
    // Where and how big the flow said, for each picture that was laid.
    for (let i = 0; i < layers.length; i++) {
      const layer = job.overlays[before + i];
      if (!layer || layer.path !== layers[i].path) continue;
      if (Number.isFinite(layers[i].x) && Number.isFinite(layers[i].y)) { layer.x = layers[i].x; layer.y = layers[i].y; }
      if (Number.isFinite(layers[i].w)) layer.w = layers[i].w;
    }
    stale();
    redraw();
  },
});

async function browse() {
  try {
    await intake(await bridge.pickVideo());
  } catch (err) { complain(err); }
}
async function browseFolder() {
  try {
    await intake(await bridge.pickFolder());
  } catch (err) { complain(err); }
}

/* What was chosen or dropped to start with (a video, several, or a folder),
   turned into the one video this tool works on. Several, or a folder with
   several in it, open the first in the order a file browser lists them, and
   the others are named as left alone, so nothing is quietly dropped. */
// The kinds of video the picker takes, listed as the window's language lists.
function videoKinds(type) {
  const names = bridge.videoKinds.map((e) => (e === 'webm' ? 'WebM' : e.toUpperCase()));
  return new Intl.ListFormat(Kit.lang === 'en' ? 'en-GB' : Kit.lang, { style: 'long', type }).format(names);
}

/* Why a file cannot be the video underneath, said about that file. */
function baseRefusal(file) {
  if (file.kind === 'picture') {
    return t('{name} is a picture. Just Overlay lays things on top of a video, so choose a video here; pictures go on top of it afterwards.', { name: file.name });
  }
  if (file.kind === 'sound') return t('{name} is a sound file, not a video. Choose a video to lay things on.', { name: file.name });
  return t('{name} is not a kind of video Just Overlay opens. It takes {kinds}.', { name: file.name, kinds: videoKinds('conjunction') });
}

/* The videos among what was chosen. A file whose name does not say it is one
   is read, as the command line reads it, and the first that can be is taken. */
async function videosIn(files) {
  const named = files.filter((f) => f.kind === 'video');
  if (named.length) return named;
  for (const file of files) {
    try {
      const read = await bridge.probe({ video: file.path, overlays: [] });
      if (plan.canLieUnder(read.video)) return [file];
    } catch (err) { /* not a video: said by what its name is */ }
  }
  return [];
}

async function intake(paths) {
  if (busy || !paths || !paths.length) return;
  start.error('');
  const found = await bridge.gather(paths, 'video');
  if (!found.files.length) {
    return start.error(found.folders
      ? t('There are no videos in that folder.')
      : t('That could not be found.'));
  }
  const videos = await videosIn(found.files);
  if (!videos.length) return start.error(baseRefusal(found.files[0]));
  const [first] = videos;
  const others = found.files.length - videos.length;
  const note = [
    videos.length > 1
      ? t('Opened {name}, the first of {count} videos. Just Overlay puts things on one video at a time.', { name: first.name, count: videos.length })
      : '',
    others ? tn(others, 'One other file was not a video and was left alone.', '{n} other files were not a video and were left alone.') : '',
  ].filter(Boolean).join(' ');
  await openVideo([first.path], note);
}

/* What measuring the video underneath says about whether it can be one. Null
   when it can. */
function baseProblem(name) {
  const m = measurements.video || {};
  if (m.hasVideo === false) return t('{name} has sound but no picture, so there is nothing to lay things on. Choose a video.', { name });
  if (m.still) return t('{name} is a picture, not a video. Choose a video; pictures go on top of it afterwards.', { name });
  if (!(total() > 0)) return t('{name} has no length that could be measured, so nothing can be laid on it. Choose another video.', { name });
  return null;
}

async function openVideo(paths, note = '') {
  if (busy || !paths || !paths.length) return;
  start.error('');
  job.video = paths[0];
  const name = baseName(job.video);
  try {
    await remeasure();
  } catch (err) {
    job.video = null;
    return start.error(friendly(err) || t('{name} could not be read.', { name }));
  }
  const problem = baseProblem(name);
  if (problem) {
    job.video = null;
    return start.error(problem);
  }

  const f = frame();
  baseUnshown = false;
  layerUnshown.clear();
  drawPreviewNote();
  el('play').disabled = false;
  el('video').src = bridge.fileUrl(job.video);
  cssVar(el('editor'), '--frame-ar', String(f.width / f.height));
  el('open-note').textContent = note;
  hide('start');
  show('editor');
  seek(0);
  redraw();
  // The first thing a keyboard needs is the add buttons, not Play.
  el('add-image').focus();
}

/* Another video underneath, keeping the layers. The layers are measured again
   against it, and if it cannot be the base nothing changes. */
async function replaceBase() {
  if (busy || reading) return;
  let paths;
  try {
    paths = await bridge.pickVideo();
  } catch (err) { return complain(err); }
  if (!paths || !paths.length) return;
  try {
    const found = await bridge.gather(paths, 'video');
    const videos = await videosIn(found.files);
    if (!videos.length) {
      return complain(found.files.length ? baseRefusal(found.files[0]) : t('That could not be found.'));
    }
    const keep = { video: job.video, measurements };
    job.video = videos[0].path;
    try {
      await remeasure();
    } catch (err) {
      job.video = keep.video;
      measurements = keep.measurements;
      return complain(friendly(err));
    }
    const problem = baseProblem(videos[0].name);
    if (problem) {
      job.video = keep.video;
      measurements = keep.measurements;
      return complain(problem);
    }
    pause();
    baseUnshown = false;
    drawPreviewNote();
    el('play').disabled = false;
    el('video').src = bridge.fileUrl(job.video);
    cssVar(el('editor'), '--frame-ar', String(frame().width / frame().height));
    el('open-note').textContent = t('The video underneath is now {name}. Your layers are kept.', { name: videos[0].name });
    job.output.path = null;
    stale();
    seek(0);
    redraw();
  } catch (err) { complain(err); }
}
el('replace-base').addEventListener('click', replaceBase);

/* Measure the whole job at once. The base video's size is the frame and its
   length is the timeline, and every asset's proportions decide how tall it
   sits, so there is no useful half measurement here. */
async function remeasure() {
  if (!job.video) return;
  measurements = await bridge.probe(job);
}

// Everything that changes the set of layers goes through here, so there is one
// place that rebuilds the boxes and one place that redraws the panels.
function redraw() {
  buildLayers();
  drawList();
  drawPanel();
  paint();
}

// After a drag or a resize. The numbers changed, nothing on the disk did.
function afterChange() {
  stale();
  drawList();
  drawPanel();
}

function startAgain() {
  if (busy) return;
  clearAgain();
  pause();
  clearUndo();
  baseUnshown = false;
  layerUnshown.clear();
  drawPreviewNote();
  el('play').disabled = false;
  // "Save it as" belongs to the video it was chosen for: the next one starts on
  // the default, not on the last video's MOV.
  job.output.format = plan.DEFAULT_FORMAT;
  el('format').value = plan.DEFAULT_FORMAT;
  retryOut = null;
  job.video = null;
  job.overlays = [];
  job.output.path = null;
  measurements = { video: null, overlays: [] };
  picked = -1;
  playhead = 0;
  el('video').removeAttribute('src');
  el('layers').textContent = '';
  el('open-note').textContent = '';
  nodes = [];
  hide('editor');
  clearError();
  resetRun();
  start.reset();
  start.error('');
  show('start');
  start.buttons.choose.focus();
}

/* Start again throws away the layers somebody has built, so with layers on it
   takes a second press, as a plain line. The Done card's own Start again is
   not asked about: the video is made. */
let againTimer = 0;
function clearAgain() {
  clearTimeout(againTimer);
  againTimer = 0;
  el('clear').textContent = t('Start again');
}
el('clear').addEventListener('click', () => {
  if (!job.overlays.length || runState === 'done' || againTimer) return startAgain();
  const n = job.overlays.length;
  el('clear').textContent = tn(n, 'Press again to drop the layer', 'Press again to drop the {n} layers');
  againTimer = setTimeout(clearAgain, 5000);
});
el('clear').addEventListener('blur', clearAgain);

/* ================================================================ dropping === */

/* Dropping is the same act of choosing as picking, so it grants the same
   permission. admitDropped is the only thing that turns a dropped File into a
   path main will serve: Electron 32 removed File.path, so reading it off the
   object returns undefined and the drop quietly does nothing.

   Anywhere on the window, and the kit's veil says where it will go: on the
   start screen, a video (or a folder, which opens the first video in it); with
   a video open, things to lay on top (a folder of pictures and clips lays all
   of them). */

/* Files dropped on the studio that cannot be laid on, each named with why. */
function leftOut(skipped) {
  return (skipped || []).map((f) => {
    if (f.kind === 'sound') return t('{name} is a sound file; only pictures and clips go on top.', { name: f.name });
    return t('{name} is not a picture or a clip Just Overlay can lay on a video.', { name: f.name });
  }).join(' ');
}
Kit.veil({
  say: () => (el('editor').hidden
    ? t('Drop a video or a folder to start')
    : t('Drop pictures, clips or a folder to lay on top. A video dropped here becomes a layer.')),
  icon: 'plus',
  when: () => !busy,
  onOver: (on) => start.over(on && el('editor').hidden),
  // An array, not the FileList itself: a FileList crosses the context bridge
  // as a plain object that cannot be iterated, which made every drop throw
  // before a single path was read.
  onDrop: async (files) => {
    try {
      const paths = await bridge.admitDropped(files);
      if (!paths.length) return complain(t('Could not tell where that file is. Try "Choose a video" instead.'));
      if (el('editor').hidden) return await intake(paths);
      const found = await bridge.gather(paths, 'layers');
      const left = leftOut(found.skipped);
      if (!found.files.length) {
        if (left) return complain(left);
        return complain(found.folders
          ? t('There are no pictures or clips in that folder to lay on the video.')
          : t('That could not be found.'));
      }
      await addPaths('image', found.files.map((f) => ({ kind: f.kind === 'video' ? 'video' : 'image', path: f.path })), left);
    } catch (err) { complain(err); }
  },
});

/* ============================================================== making it === */

function complain(err) {
  // The editor's error line is hidden along with the editor, so a problem met
  // on the start screen has to be said there or it is not said at all.
  if (el('editor').hidden) start.error(plainError(err));
  else showError(plainError(err));
}

function refreshGo() { el('go').disabled = busy || reading > 0; }

function setBusy(state) {
  busy = state;
  refreshGo();
  for (const id of ['replace-base', 'add-image', 'add-video', 'add-shape', 'clear', 'layer-remove', 'from-here', 'until-here', 'whole']) {
    el(id).disabled = state;
  }
  drawPanel();
}

el('format').addEventListener('change', () => {
  job.output.format = el('format').value;
  stale();
});

// Set while the Save dialog is up. busy only starts once there is an answer, so
// without this a double click asks where to save twice and makes the video twice.
let choosing = false;

el('go').addEventListener('click', async () => {
  if (busy || choosing || reading || !job.video) return;
  clearError();
  resetRun();

  // Errors are shown when somebody asks for the video rather than while they
  // are still building it, because a red box next to a half finished
  // composition is nagging rather than help. Warnings are always on the list.
  const problems = errorsNow();
  if (problems.length) return showError(problems.join('\n'), 'check');

  let out;
  choosing = true;
  try {
    out = await bridge.chooseOutput(job);
  } catch (err) { return complain(err); } finally { choosing = false; }
  if (!out) return;
  await make(out);
});

async function make(out) {
  if (busy || reading || !job.video) return;
  retryOut = null;
  pause();
  setBusy(true);
  run.working({ what: t('Getting started'), fraction: 0 });
  // Below the fold once a layer panel is open, and a greyed button alone does
  // not say that anything started.
  el('run').scrollIntoView({ block: 'nearest', behavior: 'smooth' });

  let answer;
  try {
    answer = await bridge.composite(job, out);
  } catch (err) {
    answer = { ok: false, refused: true, error: plainError(err) };
  }

  setBusy(false);

  if (!answer || !answer.ok) {
    if (answer && answer.cancelled) {
      // Said, because a progress card that simply vanishes looks like the
      // press did nothing, or like the file might still be coming.
      return run.done({ title: t('Stopped.'), detail: t('Nothing was made, and no half-finished file was left behind.'), reveal: false });
    }
    const said = answer && answer.error ? answer.error : t('It did not finish.');
    // A refusal (the name is taken, there was nothing to make) is already a
    // sentence. A failed run's own text is the encoder's last lines.
    if (answer && answer.refused) return run.failed(said);
    retryOut = out;
    return run.failed(t('The video did not get made, and no half-finished file was left behind. What ffmpeg, the program that makes it, said:') + '\n' + said);
  }

  const path = answer.path || out;
  lastMade = path;
  belt.made(path);   // in a flow, a result in the flow's folder wakes Done up
  run.done({ title: t('Done.'), detail: path });
  el('run').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

bridge.onProgress(({ stage, progress }) => {
  run.working({ what: stage, count: `${Math.round(progress * 100)}%`, fraction: progress });
});

/* --- what to show before anything has been opened ---------------------- */

fillSelect('format', Object.fromEntries(Object.entries(plan.OUTPUT_FORMATS).map(([k, v]) => [k, v.label])), job.output.format);

window.addEventListener('resize', paint);

// Keys that mean something to the page as a whole, only when nothing in particular
// has focus. A button, a link, a slider or a list row keeps its own Space and
// Enter and Delete; stealing them made Space play the video instead of
// pressing whatever was focused.
document.addEventListener('keydown', (e) => {
  if (e.defaultPrevented) return;
  const target = e.target;
  const onPage = target === document.body || target === document.documentElement || !target || !target.closest;
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && !(target.matches && target.matches('input, select, textarea'))) {
    if (removedStack.length) { e.preventDefault(); undoRemove(); }
    return;
  }
  if (!onPage || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === ' ') { e.preventDefault(); return playing ? pause() : play(); }
  if ((e.key === 'Backspace' || e.key === 'Delete') && picked >= 0) removeLayer(picked);
});


/* ============================================== across a language switch === */

/* Picking another language reloads the window, which would drop what is on
   screen. Told just before, this keeps the video, its layers (every setting of
   each), the format and a finished result, once, for the page that loads next
   to put back. Nothing is trusted on the way back: the video is opened through
   the same gather a drop goes through, and each layer is measured again, which
   main refuses for any file that was not chosen. */
const carried = Kit.store('justoverlay-carry', { carry: {} });

function keepForSwitch() {
  if (!job.video) return;
  carried.set('carry', {
    video: job.video,
    layers: JSON.parse(JSON.stringify(job.overlays)),
    picked,
    tab: sideTab,
    format: job.output.format,
    made: runState === 'done' && lastMade ? lastMade : null,
  });
}

async function restore() {
  const carry = carried.get('carry');
  carried.set('carry', {});
  if (!carry || typeof carry.video !== 'string') return;
  try {
    await intake([carry.video]);
    if (!job.video) return;
    if (typeof carry.tab === 'string') showTab(carry.tab);
    if (plan.OUTPUT_FORMATS[carry.format]) { job.output.format = carry.format; el('format').value = carry.format; }
    const mine = Array.isArray(carry.layers) ? carry.layers.filter((l) => l && typeof l === 'object' && plan.OVERLAY_KINDS[l.kind]) : [];
    if (mine.length) {
      reading++;
      refreshGo();
      try {
        for (const l of mine) {
          job.overlays.push(newLayer(l));
          // A layer whose file is gone, or was never chosen, is left out; the rest come back.
          try { await remeasure(); } catch (err) { job.overlays.pop(); }
        }
      } finally {
        reading--;
        refreshGo();
      }
      select(Number.isInteger(carry.picked) && carry.picked < job.overlays.length ? carry.picked : job.overlays.length - 1);
      redraw();
    }
    if (typeof carry.made === 'string' && carry.made) {
      lastMade = carry.made;
      run.done({ title: t('Done.'), detail: carry.made });
    }
  } catch (err) { /* nothing to put back; the start screen is there */ }
}
restore();

}());

'use strict';

/*
 * Every decision Just Overlay makes, and nothing else.
 *
 * Where a thing sits in the frame, how big it is, when it appears and goes
 * away, how it arrives and leaves, which layer is on top of which, and which
 * file it is safe to write to. Pure functions over plain objects: no ffmpeg,
 * no filesystem, no Electron, no DOM.
 *
 * That purity is the point. The app this grew out of worked the same geometry
 * out twice, once in the preview so it could draw a box on screen and once in
 * the render engine so it could build a filter graph, and the two copies had
 * to agree by hand. When they drifted, the preview lied about the export and
 * nobody found out until the file was finished. This file is the one copy.
 * The window and the engine both pull it in, so there is no second
 * implementation left to disagree with.
 *
 * The promise: an original is only ever read. Nothing here deletes, moves or
 * overwrites a file somebody already had, and "an original" means the video
 * underneath and every asset laid on top of it, because somebody's logo or
 * their photograph is exactly as irreplaceable as their footage.
 *
 * A job:
 *
 *   {
 *     video: '/path/to/clip.mp4',      // the base, read, never written
 *     overlays: [                      // bottom layer first, top layer last
 *       {
 *         kind: 'image',               // 'image', 'video' or 'shape'
 *         path: '/path/to/logo.png',   // read, never written. Not used by a shape
 *         x: 0.05, y: 0.05,            // top left corner, as a fraction of the frame
 *         w: 0.2,                      // width, as a fraction of the frame width
 *         h: 0.1,                      // height, shapes only: everything else
 *                                      //   keeps the proportions of its asset
 *         rotate: 0,                   // degrees, clockwise
 *         opacity: 1,                  // 0 to 1
 *         start: 0, end: 8,            // seconds on the output timeline
 *         animIn: 'fade',              // 'none', 'fade' or 'slide'
 *         animOut: 'fade',
 *         slideFrom: 'below',          // which side a slide comes from and goes back to
 *         color: 'white',             // shapes only
 *         outline: null,               // shapes only: pixels of edge, or null for solid
 *         to: null,                    // shapes only: the rectangle to travel to
 *       },
 *     ],
 *     output: { dir: null, format: 'mp4', path: null },
 *   }
 *
 * Measurements are what has actually been looked at. Every one is optional,
 * because a job is worth checking before anything has been probed:
 *
 *   {
 *     video: { width, height, duration, fps, hasAudio },
 *     overlays: [ { width, height, duration, hasAudio } | null ],
 *   }
 *
 * The overlay measurements line up with job.overlays by position, and a shape
 * has nothing to measure, so its slot is null.
 *
 * It is deliberately loadable two ways, as a module in node and as a plain
 * <script> in a window, which is why there is nothing pulled in from outside
 * anywhere in it and why the export at the bottom is guarded.
 */

/*
 * The sentences this file and the engine say to a person go through
 * planWords.t, so the window can have them in its language. Until someone
 * hands over other words they are the English, filled in exactly as a
 * template string would be, which is what the command line prints: it stays
 * English on purpose (its output is read by scripts and assistants), so it
 * never calls useWords and its output does not change by a byte. The window
 * (app.js, with Kit) and the main side (with its kit language) each call
 * useWords, so what they show or send is translated.
 */
const englishFill = (text, vars) => String(text).replace(/\{(\w+)\}/g, (m, k) => (vars && Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : m));
const english = {
  t: (source, vars) => englishFill(source, vars),   // strings: passes on
  tn: (n, one, other, vars = {}) => englishFill(n === 1 ? one : other, Object.assign({ n: String(n) }, vars)),
};
let planWords = english;

/** Hand over the words to say things in: { t, tn }, as the kit gives them. */
function useWords(w) {
  planWords = w && typeof w.t === 'function' && typeof w.tn === 'function' ? { t: w.t, tn: w.tn } : english;
  return planWords;
}

/** The words in use now, for the engine, which says things through the same hook. */
function words() {
  return planWords;
}

/** Whether a file, as measured, can be the video underneath: moving pictures with a length. */
function canLieUnder(video) {
  return Boolean(video && video.hasVideo && video.duration > 0 && video.width > 0);
}

/*
 * What a layer can be.
 *
 * Three kinds and no more. A picture, a piece of moving footage, and a block
 * of color, which between them cover a logo, a lower third, a watermark, a
 * picture in picture, a bar behind some other layer, and a letterbox.
 */
const OVERLAY_KINDS = {
  image: { label: 'A picture' },
  video: { label: 'A video' },
  shape: { label: 'A solid shape' },
};

const DEFAULT_KIND = 'image';

/*
 * How a layer arrives and leaves.
 *
 * A slide fades as well as moving. That is not laziness: something that slides
 * in at full opacity reads as a glitch rather than as a move, because the
 * first frame of it is a hard edge appearing out of nothing. The two were
 * bound together in the app this came from and they stay bound here.
 */
const ANIMATIONS = {
  none: { label: 'Just appear', fades: false, slides: false },
  fade: { label: 'Fade', fades: true, slides: false },
  slide: { label: 'Slide', fades: true, slides: true },
};

const DEFAULT_ANIMATION = 'none';

/*
 * Which side a slide comes from, and goes back to.
 *
 * One direction per layer rather than one for the way in and another for the
 * way out. Something that arrives from below and leaves upwards reads as two
 * unrelated moves; going back the way it came reads as one gesture.
 *
 * The numbers are offsets as a fraction of the frame, applied at the moment
 * the layer is furthest out of place.
 */
const SLIDE_DIRECTIONS = {
  below: { label: 'From below', x: 0, y: 1 },
  above: { label: 'From above', x: 0, y: -1 },
  left: { label: 'From the left', x: -1, y: 0 },
  right: { label: 'From the right', x: 1, y: 0 },
};

const DEFAULT_SLIDE = 'below';

/*
 * How far a slide travels, as a fraction of the frame.
 *
 * Small on purpose. A slide is punctuation, not a journey: 6% of the frame is
 * enough for the eye to read the direction and short enough that the layer is
 * legible for almost the whole of its move.
 */
const SLIDE_FRACTION = 0.06;

/*
 * How long an arrival or a departure takes, in seconds.
 *
 * A third of a second is about the shortest move a person registers as
 * deliberate rather than as a dropped frame. It is capped at half the time the
 * layer is on screen, so a layer that flashes up for a moment does not spend
 * all of its life fading.
 */
const ANIM_SECONDS = 0.35;

/*
 * The shortest a layer can be on screen.
 *
 * A window of zero is not a mistake worth honouring: it produces a filter that
 * enables for no frames at all, which looks exactly like the layer having been
 * dropped. A fifth of a second is visible, and it is obvious enough on screen
 * that whoever set it can see what they did.
 */
const MIN_WINDOW = 0.2;

/*
 * A layer can be dragged a good way off the edge, because half off the frame
 * is a real composition, but not so far that it vanishes and cannot be found
 * again. Size is bounded the same way at both ends.
 */
const POSITION_MIN = -0.4;
const POSITION_MAX = 1;
const SIZE_MIN = 0.02;
const SIZE_MAX = 1.4;

/*
 * Animating a shape, and what it costs.
 *
 * drawbox works out its geometry once, when the graph is built, so an
 * expression in x, y, w or h that mentions t is frozen at whatever t was at
 * the start. `enable` is the one option that is evaluated per frame. So the
 * only way to move a drawn shape is to emit many copies of it, each gated to
 * its own slice of time, and let the gating do the animating.
 *
 * That is a real technique and it is worth having, but it is expensive: every
 * step is a filter node, and a graph that also draws a second box per step
 * (the app this came from drew a progress bar and the marker riding on the end
 * of it) reaches 192 nodes for a single animated element. Eight steps a second
 * reads as smooth movement, and the cap holds a long window to 96 steps rather
 * than letting a two minute shape build a graph nothing can parse. Use it for
 * an accent, not for everything.
 */
const SHAPE_STEPS_PER_SECOND = 8;
const MIN_SHAPE_STEPS = 4;
const MAX_SHAPE_STEPS = 96;

/*
 * A fade is cut finer than a move, because it is short and must be exact: at
 * 24 cuts a second the usual third of a second is nine steps, the first drawn
 * at a eighteenth of full strength. It never depends on how long the window
 * is. The cap grows with the fade rather than clipping it at a second: 40 is
 * exact up to a second and two thirds, and two of them plus the stretch between
 * stay inside MAX_SHAPE_STEPS. A fade longer than that is still cut in 40
 * (validate says so), but never in fewer.
 */
const FADE_STEPS_PER_SECOND = 24;
const MIN_FADE_STEPS = 2;
const MAX_FADE_STEPS = 40;

/*
 * And the same cost counted across the whole job, which is the axis that has
 * no ceiling of its own.
 *
 * One shape is held to 96 steps above. Nothing held the number of shapes, so
 * twenty moving ones is 1920 filter nodes and the trick stops being clever.
 * This is the budget for all of them together, and going over it is refused
 * rather than quietly built, because the failure it prevents does not look
 * like a failure: ffmpeg accepts the graph, says nothing, and spends the time
 * before it starts.
 *
 * The number is measured rather than felt. Building a chain of gated drawbox
 * filters over a ten second 1080p video, on the machine this was written on:
 *
 *      96 nodes   0.12s      768 nodes   0.54s     3072 nodes   1.71s
 *     384 nodes   0.21s     1536 nodes   0.44s     6144 nodes   4.16s
 *
 * and running it, rather than only building it, costs nothing up to 768 and
 * about doubles the length of that export at 1536. So 768 is the last point
 * where the technique is free, and it is already eight shapes each animated
 * for as long as one is allowed to be, which is a long way past the accent
 * this was meant for.
 */
const MAX_TOTAL_SHAPE_STEPS = 768;

/*
 * Containers the finished file can be written in.
 *
 * The picture has to be re-encoded whatever happens, because compositing means
 * decoding every frame and drawing on it, so the container is the only
 * question left. All three take h264 and aac, which covers nearly everything
 * anybody drops in.
 */
const OUTPUT_FORMATS = {
  mp4: { label: 'MP4', ext: '.mp4' },
  mov: { label: 'MOV', ext: '.mov' },
  mkv: { label: 'MKV', ext: '.mkv' },
};

const DEFAULT_FORMAT = 'mp4';

/* A layer with nothing chosen yet. Treat it as read only: it is a starting
 * point to spread into a new object, not a thing to edit in place. */
const DEFAULT_OVERLAY = {
  kind: DEFAULT_KIND,
  path: null,
  x: 0.1,
  y: 0.1,
  w: 0.3,
  h: 0.1,
  rotate: 0,
  opacity: 1,
  start: 0,
  end: null,
  animIn: DEFAULT_ANIMATION,
  animOut: DEFAULT_ANIMATION,
  slideFrom: DEFAULT_SLIDE,
  color: 'white',
  outline: null,
  to: null,
};

const DEFAULT_JOB = {
  video: null,
  overlays: [],
  output: { dir: null, format: DEFAULT_FORMAT, path: null },
};

// ---------- small numeric helpers ----------

/*
 * A number, or the fallback if there is not one.
 *
 * null and an empty string are treated as missing rather than converted, which
 * is not what Number() does on its own: Number(null) is 0, and 0 is a
 * perfectly good time, size and position. A layer whose end is null means "no
 * end chosen yet", and reading that as "ends at zero seconds" collapses it to
 * the shortest window there is and then reports it as an error the person
 * never made. The same trap is waiting on every optional field here.
 */
function num(value, fallback) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

function clamp01(value) {
  return clamp(num(value, 0), 0, 1);
}

// h264 refuses odd dimensions, and the frame is the thing being encoded.
// Rounding down rather than up, because the pixels have to exist.
function evenDown(n) {
  return Math.max(2, 2 * Math.floor(n / 2));
}

// A layer is scaled rather than cropped, so the nearest even number is the
// honest answer here: rounding down would shave up to a pixel off something
// somebody sized by eye.
function evenRound(n) {
  return Math.max(2, 2 * Math.round(n / 2));
}

// ---------- the frame ----------

/**
 * The size of the finished picture.
 *
 * The base video's own size, and nothing else. Reframing, cropping and
 * changing the shape of a video are somebody else's job; this tool puts things
 * on top of what it was given and hands it back the same size it arrived.
 *
 * 1080p when nothing has been measured yet, so a window can lay a job out
 * before a probe has finished and get numbers that are in the right region.
 */
function frameSize(measurements) {
  const video = (measurements && measurements.video) || {};
  let w = num(video.width, 0);
  let h = num(video.height, 0);
  if (!(w > 0) || !(h > 0)) {
    w = 1920;
    h = 1080;
  }
  return { width: evenDown(w), height: evenDown(h) };
}

/** The frame rate of the finished picture, which is the base video's own. */
function frameRate(measurements) {
  const video = (measurements && measurements.video) || {};
  const fps = num(video.fps, 0);
  return fps > 0 ? fps : 30;
}

/** How long the finished picture runs for, which is the base video's length. */
function timelineDuration(measurements) {
  const video = (measurements && measurements.video) || {};
  return Math.max(0, num(video.duration, 0));
}

// ---------- normalised coordinates ----------

/*
 * Everything about where a layer sits is held as a fraction of the frame, and
 * that is the single most important decision in this file.
 *
 * A layer at { x: 0.5, y: 0.25 } is half way across and a quarter of the way
 * down, and it is in exactly that place whether the video is 1080p, 4K or a
 * phone recording nobody has measured yet. Pixels only appear at the last
 * moment, when the filter is built, so the same job composited at two
 * different sizes gives the same picture at two different sizes rather than
 * two different pictures.
 *
 * The one thing fractions cannot express on their own is height. A layer's
 * width is a fraction of the frame width, but its height comes from the shape
 * of the asset inside it, and a fraction of the frame height is a different
 * unit. heightFraction is the conversion, and it is the reason a corner drag
 * can anchor the opposite corner correctly on a frame of any shape.
 */

/**
 * A width in frame fractions turned into a height in frame fractions.
 *
 * `assetAspect` is the asset's own height divided by its own width.
 * `frameAspect` is the frame's width divided by its height. The second one is
 * there because a fraction of the width and a fraction of the height are not
 * the same distance unless the frame happens to be square.
 */
function heightFraction(widthFraction, assetAspect, frameAspect) {
  return num(widthFraction, 0) * num(assetAspect, 1) * num(frameAspect, 1);
}

/**
 * How tall one layer is per unit of its width, in frame fractions.
 *
 * A shape carries its own height and answers directly. Anything else takes its
 * proportions from the asset inside it, so it needs the measurement, and falls
 * back to square when there is not one yet.
 */
function heightPerWidth(overlay, measurement, frameAspect) {
  const o = overlay || {};
  if (o.kind === 'shape') {
    const w = num(o.w, 0);
    return w > 0 ? num(o.h, w) / w : 1;
  }
  const m = measurement || {};
  const mw = num(m.width, 0);
  const mh = num(m.height, 0);
  const assetAspect = mw > 0 && mh > 0 ? mh / mw : 1;
  return heightFraction(1, assetAspect, frameAspect);
}

/**
 * Where a layer lands in pixels, in a frame of a given size.
 *
 * The one place fractions become pixels. Width is pushed to an even number
 * because a scaled overlay with an odd width makes the chroma planes disagree
 * with the luma plane, and some decoders show that as a one pixel fringe down
 * the edge.
 *
 * `height` is null for a picture or a video that has not been measured. That
 * is deliberate: the filter graph asks ffmpeg to work the height out from the
 * width, so the engine does not need it, and returning a guess would give
 * whatever is drawing a preview something confident and wrong to draw.
 */
function pixelBox(overlay, frame, measurement) {
  const o = overlay || {};
  const W = num(frame && frame.width, 0);
  const H = num(frame && frame.height, 0);
  const width = evenRound(num(o.w, 0) * W);

  let height = null;
  if (o.kind === 'shape') {
    height = evenRound(num(o.h, 0) * H);
  } else {
    const m = measurement || {};
    const mw = num(m.width, 0);
    const mh = num(m.height, 0);
    if (mw > 0 && mh > 0) height = Math.max(1, Math.round((width * mh) / mw));
  }

  return {
    x: Math.round(num(o.x, 0) * W),
    y: Math.round(num(o.y, 0) * H),
    width,
    height,
  };
}

/**
 * What a tilt does to a layer's box, in pixels.
 *
 * A rotated rectangle needs a bigger rectangle to sit in, and the filter that
 * does the rotating grows its output to hold the corners rather than cutting
 * them off. The grown box is centred on the same point the layer was centred
 * on, and it is the grown box whose top left corner lands at the layer's
 * position, so the picture inside it ends up offset by half of the growth.
 *
 * That offset is the whole reason this function exists. Something drawing a
 * preview has to apply exactly the same shift or a tilted layer sits in one
 * place on screen and in another in the finished video, and a preview that
 * lies about placement is worse than no preview. The formula is the one the
 * filter uses, so there is one description of it rather than two.
 *
 * Degrees, clockwise, and a layer that is not tilted grows by nothing.
 */
function rotationGrowth(degrees, width, height) {
  const deg = num(degrees, 0);
  const w = num(width, 0);
  const h = num(height, 0);
  // Matching the engine, which leaves a tilt of a tenth of a degree alone
  // rather than paying for a rotation nobody can see.
  if (Math.abs(deg) <= 0.1) return { width: w, height: h, dx: 0, dy: 0 };

  const rad = (deg * Math.PI) / 180;
  const cos = Math.abs(Math.cos(rad));
  const sin = Math.abs(Math.sin(rad));
  const grownW = w * cos + h * sin;
  const grownH = w * sin + h * cos;
  return {
    width: grownW,
    height: grownH,
    dx: (grownW - w) / 2,
    dy: (grownH - h) / 2,
  };
}

/**
 * A layer moved by a drag, in frame fractions.
 *
 * The pointer maths belongs to whatever is handling the pointer: it divides
 * the pixels the cursor travelled by the size of the box on screen and passes
 * the fractions here. What is left is the part worth keeping, which is the
 * clamping. A layer can go a good way off the edge, because half off the frame
 * is a real composition, and not so far that it is lost.
 */
function movedBy(overlay, dx, dy) {
  const o = overlay || {};
  return {
    ...o,
    x: clamp(num(o.x, 0) + num(dx, 0), POSITION_MIN, POSITION_MAX),
    y: clamp(num(o.y, 0) + num(dy, 0), POSITION_MIN, POSITION_MAX),
  };
}

/**
 * A layer resized by dragging one of its corners.
 *
 * `dx` is how far the pointer travelled across, in frame fractions. `ratio` is
 * how tall the layer is per unit of width, from heightPerWidth.
 *
 * The corner opposite the one being dragged stays where it is, which is the
 * whole trick and the thing that makes a resize feel like a resize rather than
 * like a move. Dragging the west side moves the left edge, so x has to travel
 * by exactly the width that was gained or lost; dragging the north side does
 * the same to y, in the units y is measured in, which is where heightFraction
 * earns its place.
 *
 * A shape's height travels with its width, so the proportions somebody set by
 * eye survive a resize.
 */
function resizedBy(overlay, corner, dx, ratio) {
  const o = overlay || {};
  const startW = num(o.w, 0);
  const east = corner === 'ne' || corner === 'se';
  const north = corner === 'nw' || corner === 'ne';
  const west = corner === 'nw' || corner === 'sw';

  const w = clamp(startW + (east ? num(dx, 0) : -num(dx, 0)), SIZE_MIN, SIZE_MAX);
  const lost = startW - w;
  const r = num(ratio, 1);

  const next = {
    ...o,
    w,
    x: west ? num(o.x, 0) + lost : num(o.x, 0),
    y: north ? num(o.y, 0) + lost * r : num(o.y, 0),
  };
  if (o.kind === 'shape') next.h = w * r;
  return next;
}

/**
 * A layer's centre pulled onto whatever it is nearly lined up with.
 *
 * The targets are the frame's centre and thirds, a small inset from each edge,
 * and the centre and the edges of every other layer. Nothing here draws a
 * guide: it reports what caught, and whatever is drawing decides what to do
 * about it.
 *
 * The tolerance is in frame fractions rather than in pixels, so snapping feels
 * the same in a small preview and a large one, which it does not if the
 * threshold is a number of screen pixels.
 *
 * `cx` and `cy` are the centre rather than the top left corner. Lining
 * something up is almost always about its middle, and a caller that holds a
 * corner converts once on the way in and once on the way out.
 */
function snapPosition(cx, cy, size, others, options) {
  const opts = options || {};
  const tolerance = num(opts.tolerance, 0.012);
  const inset = num(opts.inset, 0.02);
  const w = num(size && size.w, 0);
  const h = num(size && size.h, 0);

  const across = [0.5, 1 / 3, 2 / 3, w / 2 + inset, 1 - w / 2 - inset];
  const down = [0.5, 1 / 3, 2 / 3, h / 2 + inset, 1 - h / 2 - inset];

  for (const other of Array.isArray(others) ? others : []) {
    if (!other) continue;
    const ox = num(other.x, 0);
    const oy = num(other.y, 0);
    const ow = num(other.w, 0);
    const oh = num(other.h, ow);
    across.push(ox, ox + ow / 2, ox + ow);
    down.push(oy, oy + oh / 2, oy + oh);
  }

  const nearest = (value, targets) => {
    let best = null;
    for (const target of targets) {
      const d = Math.abs(target - value);
      if (d < tolerance && (!best || d < best.d)) best = { at: target, d };
    }
    return best;
  };

  const guides = [];
  const hitX = nearest(num(cx, 0), across);
  const hitY = nearest(num(cy, 0), down);
  if (hitX) guides.push({ axis: 'x', at: hitX.at });
  if (hitY) guides.push({ axis: 'y', at: hitY.at });

  return {
    x: clamp(hitX ? hitX.at : num(cx, 0), POSITION_MIN, POSITION_MAX + 0.2),
    y: clamp(hitY ? hitY.at : num(cy, 0), POSITION_MIN, POSITION_MAX + 0.2),
    guides,
  };
}

// ---------- layers, and which is on top ----------

/**
 * Move a layer up or down the stack.
 *
 * The array is the stacking order, first at the bottom and last on top, and
 * that is the only record of it. There is no z field to fall out of step with
 * the order things are drawn in, and the engine composites in exactly this
 * order for exactly that reason.
 */
function moveOverlay(overlays, from, to) {
  const list = Array.isArray(overlays) ? overlays.slice() : [];
  if (!list.length) return list;
  const a = clamp(Math.trunc(num(from, -1)), 0, list.length - 1);
  const b = clamp(Math.trunc(num(to, -1)), 0, list.length - 1);
  if (!list[a] || a === b) return list;
  const [moved] = list.splice(a, 1);
  list.splice(b, 0, moved);
  return list;
}

// ---------- timing ----------

/**
 * When a layer is on screen.
 *
 * Clamped to the video it is being laid on, because a layer cannot be visible
 * after the picture has stopped, and floored at MIN_WINDOW so a window nobody
 * finished setting up is still something a person can see and fix.
 *
 * An unset end means the rest of the video, which is what a watermark wants
 * and what somebody who has only set a start almost always means.
 */
function overlayWindow(overlay, timelineSec) {
  const o = overlay || {};
  const total = Math.max(0, num(timelineSec, 0));
  const start = Math.max(0, num(o.start, 0));

  let end = num(o.end, NaN);
  if (!Number.isFinite(end)) end = total > 0 ? total : start + MIN_WINDOW;
  if (total > 0) end = Math.min(end, total);
  end = Math.max(start + MIN_WINDOW, end);

  return { start, end, duration: end - start };
}

/**
 * How long the arrival and the departure actually get.
 *
 * Each is capped at half the window, so the two together can never overlap,
 * which is the state that produces a layer fading out before it has finished
 * fading in and looks like a bug in the video rather than in the settings.
 *
 * An animation nobody recognises comes back as zero rather than as an error.
 * The layer simply appears, which is the one behaviour that is never wrong.
 */
function animSeconds(overlay, windowSec) {
  const o = overlay || {};
  const room = Math.max(0, num(windowSec, 0)) / 2;
  const one = (name, seconds) => {
    const kind = ANIMATIONS[name];
    if (!kind || !kind.fades) return 0;
    return Math.min(Math.max(0, num(seconds, ANIM_SECONDS)), room);
  };
  return {
    in: one(o.animIn, o.animInSeconds),
    out: one(o.animOut, o.animOutSeconds),
  };
}

/**
 * How far out of place a slide starts and finishes, in frame fractions.
 *
 * Zero on both axes when neither end slides, so the caller can ask
 * unconditionally and get a plain number back when there is nothing to do.
 */
function slideOffset(overlay) {
  const o = overlay || {};
  const dir = SLIDE_DIRECTIONS[o.slideFrom] || SLIDE_DIRECTIONS[DEFAULT_SLIDE];
  const distance = num(o.slideBy, SLIDE_FRACTION);
  return { x: dir.x * distance, y: dir.y * distance };
}

/**
 * The window a clip layer really fills.
 *
 * A clip shorter than its window runs out and is gone, so its arrival and,
 * above all, its departure belong to where it ends and not to where the
 * window does. Otherwise the fade-out is timed for frames that never come.
 * Anything that is not a clip with a known, shorter length keeps its window.
 */
function clipWindow(overlay, window, clipSec) {
  const o = overlay || {};
  const len = num(clipSec, 0);
  if (o.kind !== 'video' || !(len > 0) || !(len < window.duration - 0.05)) return window;
  return { start: window.start, end: window.start + len, duration: len };
}

/** Does either end of this layer slide? */
function slides(overlay, which) {
  const o = overlay || {};
  const kind = ANIMATIONS[which === 'out' ? o.animOut : o.animIn];
  return Boolean(kind && kind.slides);
}

/**
 * How opaque a layer is at one moment, between 0 and 1.
 *
 * The same ramp the filter graph produces, worked out in plain arithmetic, so
 * a preview and an export agree about what a fade looks like at any given
 * second. Outside the window it is zero rather than undefined: a layer that is
 * not on yet is not visible, which is a real answer.
 */
function opacityAt(overlay, window, t) {
  const o = overlay || {};
  const at = num(t, NaN);
  if (!Number.isFinite(at)) return 0;
  if (at < window.start || at > window.end) return 0;

  const anim = animSeconds(o, window.duration);
  let alpha = clamp01(num(o.opacity, 1));
  if (anim.in > 0 && at < window.start + anim.in) {
    alpha = Math.min(alpha, (at - window.start) / anim.in);
  }
  if (anim.out > 0 && at > window.end - anim.out) {
    alpha = Math.min(alpha, (window.end - at) / anim.out);
  }
  return clamp01(alpha);
}

/**
 * How far a layer is displaced by its slide at one moment, in frame fractions.
 *
 * Fully displaced at the very start and the very end, and back in place in the
 * middle. The engine writes the same ramp as an ffmpeg expression, and the two
 * have to agree, so both of them read the offset off slideOffset rather than
 * each having an opinion about how far a slide travels.
 */
function slideAt(overlay, window, t) {
  const at = num(t, NaN);
  const none = { x: 0, y: 0 };
  if (!Number.isFinite(at)) return none;

  const anim = animSeconds(overlay, window.duration);
  const offset = slideOffset(overlay);

  if (slides(overlay, 'in') && anim.in > 0 && at < window.start + anim.in) {
    const k = 1 - (at - window.start) / anim.in;
    return { x: offset.x * k, y: offset.y * k };
  }
  if (slides(overlay, 'out') && anim.out > 0 && at > window.end - anim.out) {
    const k = (at - (window.end - anim.out)) / anim.out;
    return { x: offset.x * k, y: offset.y * k };
  }
  return none;
}

/**
 * What the window shows for one layer at one moment: how opaque, and how far
 * slid. A clip shorter than its window fades and slides out where the clip
 * ends, exactly as the export does (clipWindow), and is gone after it. Taking
 * clipSec here keeps the preview and the export reading the same window.
 */
function previewState(overlay, window, clipSec, t) {
  const o = overlay || {};
  const fill = clipWindow(o, window, clipSec);
  let alpha = opacityAt(o, fill, t);
  const drift = slideAt(o, fill, t);
  if (o.kind === 'video') {
    const len = num(clipSec, 0);
    if (len > 0 && t - window.start >= len) alpha = 0;
  }
  return { alpha, drift };
}

// ---------- shapes, and animating a filter that will not animate ----------

/**
 * Does this shape travel across its window? Only a --to does. A fade or a
 * slide changes it for a fraction of a second at each end and leaves it still
 * in between, so it is not "moving" in the sense that costs steps all along.
 */
function shapeMoves(overlay) {
  const o = overlay || {};
  return o.kind === 'shape' && Boolean(o.to && typeof o.to === 'object');
}

/** Does anything about this shape change while it is on screen, even briefly? */
function shapeAnimates(overlay) {
  const o = overlay || {};
  if (o.kind !== 'shape') return false;
  if (shapeMoves(o)) return true;
  const anim = ANIMATIONS[o.animIn];
  const animOut = ANIMATIONS[o.animOut];
  return Boolean((anim && anim.fades) || (animOut && animOut.fades));
}

/**
 * Where a shape's window is cut, in seconds from the start of the window.
 *
 * The cuts are the whole of the fade fix. A fade lasts a third of a second at
 * most, so it is cut finely (FADE_STEPS_PER_SECOND) wherever it falls, and is
 * therefore the same ramp in a ten second window and a ten minute one. The
 * stretch between the two fades is a single step when the shape does not
 * travel, and is cut coarsely (SHAPE_STEPS_PER_SECOND, capped) when it does.
 * Separating the two is what lets a faded bar on a two minute video cost a
 * dozen steps rather than ninety-six.
 */
function shapeBoundaries(overlay, windowSec) {
  const o = overlay || {};
  const duration = Math.max(0, num(windowSec, 0));
  if (!shapeAnimates(o) || !(duration > 0)) return [0, duration];

  const anim = animSeconds(o, duration);
  const points = [0, duration];
  const inEnd = anim.in;
  const outStart = duration - anim.out;

  const fadeSteps = (length) => (length > 0
    ? clamp(Math.ceil(length * FADE_STEPS_PER_SECOND - 1e-9), MIN_FADE_STEPS, MAX_FADE_STEPS)
    : 0);
  const nIn = fadeSteps(anim.in);
  const nOut = fadeSteps(anim.out);

  if (shapeMoves(o)) {
    // The fine cuts are paid for first, and the coarse ones share what is left
    // of MAX_SHAPE_STEPS across the stretch between the fades, so the total
    // never goes over it however long the window is.
    const hold = Math.max(0, outStart - inEnd);
    const room = Math.max(1, MAX_SHAPE_STEPS - nIn - nOut);
    const n = clamp(Math.round(hold * SHAPE_STEPS_PER_SECOND), Math.min(MIN_SHAPE_STEPS, room), room);
    for (let i = 1; i < n; i++) points.push(inEnd + (hold * i) / n);
  }
  const fine = (from, length, n) => {
    if (!(n > 0)) return;
    for (let i = 0; i <= n; i++) points.push(from + (length * i) / n);
  };
  fine(0, anim.in, nIn);
  fine(outStart, anim.out, nOut);

  points.sort((p, q) => p - q);
  const unique = [];
  for (const p of points) {
    if (!unique.length || p - unique[unique.length - 1] > 1e-9) unique.push(p);
  }
  // Land exactly on the ends, whatever the arithmetic did.
  unique[0] = 0;
  unique[unique.length - 1] = duration;
  return unique;
}

/**
 * How many gated copies an animated shape needs.
 *
 * One when nothing about it changes, because a shape that sits still is a
 * single drawbox and there is no reason to pay for more. See the note by
 * SHAPE_STEPS_PER_SECOND for what the steps cost when it does move.
 */
function shapeStepCount(overlay, windowSec) {
  return shapeBoundaries(overlay, windowSec).length - 1;
}

/**
 * A shape, cut into stills where it changes.
 *
 * Each step is the rectangle and the opacity the shape holds for one slice of
 * its window, sampled at the middle of the slice rather than at its start. The
 * slices are half-open: each begins where the one before ended, which is what
 * the engine gates them with, so no frame is drawn twice.
 *
 * Returned in frame fractions, like everything else here. The engine turns
 * them into pixels and into drawbox filters, and it is the only thing that
 * knows the word drawbox.
 */
function shapeSteps(overlay, window) {
  const o = overlay || {};
  const cuts = shapeBoundaries(o, window.duration);
  const count = cuts.length - 1;
  const from = {
    x: num(o.x, 0),
    y: num(o.y, 0),
    w: num(o.w, 0),
    h: num(o.h, 0),
  };
  const target = o.to && typeof o.to === 'object' ? o.to : null;
  const to = {
    x: num(target && target.x, from.x),
    y: num(target && target.y, from.y),
    w: num(target && target.w, from.w),
    h: num(target && target.h, from.h),
  };
  const travels = shapeMoves(o);

  const steps = [];
  for (let i = 0; i < count; i++) {
    const t0 = window.start + cuts[i];
    const t1 = i === count - 1 ? window.start + window.duration : window.start + cuts[i + 1];
    const mid = (t0 + t1) / 2;
    // A still shape is not sampled at all: it holds the rectangle it was given
    // for its whole window, and sampling it would only introduce rounding.
    const k = travels ? (mid - window.start) / window.duration : 0;
    const drift = count === 1 ? { x: 0, y: 0 } : slideAt(o, window, mid);

    steps.push({
      from: t0,
      to: t1,
      x: from.x + (to.x - from.x) * k + drift.x,
      y: from.y + (to.y - from.y) * k + drift.y,
      w: from.w + (to.w - from.w) * k,
      h: from.h + (to.h - from.h) * k,
      alpha: count === 1 ? clamp01(num(o.opacity, 1)) : opacityAt(o, window, mid),
    });
  }
  return steps;
}

/**
 * Every gated copy this job would emit, added up.
 *
 * The number the budget is spent against. A shape that sits still is one
 * drawbox and costs one, so a composition full of stationary shapes is never
 * refused: what is counted is movement, which is the only thing that
 * multiplies.
 */
function shapeStepTotal(job, measurements) {
  const j = job || {};
  const overlays = Array.isArray(j.overlays) ? j.overlays : [];
  const total = timelineDuration(measurements);
  return overlays.reduce((sum, o) => {
    if (!o || o.kind !== 'shape') return sum;
    return sum + shapeStepCount(o, overlayWindow(o, total).duration);
  }, 0);
}

/**
 * What the shapes cost, said in words, for the refusal when it is too much.
 *
 * Names what actually costs: shapes that travel, and shapes that fade or slide
 * (a fixed handful each, whatever their length). Used by validate() and by the
 * engine's own check, so the two refuse in the same words.
 */
function shapeCostMessage(job, measurements, steps) {
  const j = job || {};
  const overlays = Array.isArray(j.overlays) ? j.overlays : [];
  const total = timelineDuration(measurements);
  let moving = 0;
  let movingSteps = 0;
  let fading = 0;
  let fadingSteps = 0;
  for (const o of overlays) {
    if (!o || o.kind !== 'shape') continue;
    const n = shapeStepCount(o, overlayWindow(o, total).duration);
    if (shapeMoves(o)) { moving++; movingSteps += n; } else if (n > 1) { fading++; fadingSteps += n; }
  }
  const vars = { steps, max: MAX_TOTAL_SHAPE_STEPS, moving, movingSteps, fading, fadingSteps };
  // One whole sentence for each way the cost and the advice can come out, so
  // each reads right in any language.
  let cost = '';
  if (moving && fading) cost = planWords.t('The cost is {moving} that travel ({movingSteps} steps) and {fading} that fade or slide ({fadingSteps} steps).', vars);
  else if (moving) cost = planWords.t('The cost is {moving} that travel ({movingSteps} steps).', vars);
  else if (fading) cost = planWords.t('The cost is {fading} that fade or slide ({fadingSteps} steps).', vars);
  let fix;
  if (fading && moving) fix = planWords.t('Give fewer shapes a fade or a slide, shorten the shapes that travel, use fewer shapes, or lay a picture on instead: a picture really can move.');
  else if (fading) fix = planWords.t('Give fewer shapes a fade or a slide, use fewer shapes, or lay a picture on instead: a picture really can move.');
  else if (moving) fix = planWords.t('Shorten the shapes that travel, use fewer shapes, or lay a picture on instead: a picture really can move.');
  else fix = planWords.t('Use fewer shapes, or lay a picture on instead: a picture really can move.');
  return [
    planWords.t('The shapes in this would be drawn as {steps} separate steps, and {max} is the most this will build.', vars),
    cost,
    planWords.t('A drawn shape cannot move or fade by itself, so one that does is emitted as many still copies, each shown for its own slice of time, and past this many the export spends longer being set up than being made.'),
    fix,
  ].filter(Boolean).join(' ');
}

// ---------- paths, and the promise attached to them ----------

/*
 * Path handling written out by hand, because this file cannot pull in node's
 * path module and still load in a window. It only ever has to take a name off
 * the end and put one back on, in either separator.
 */
function baseName(p) {
  const s = String(p == null ? '' : p);
  const cut = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return cut < 0 ? s : s.slice(cut + 1);
}

function dirName(p) {
  const s = String(p == null ? '' : p);
  const cut = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  if (cut < 0) return '';
  return cut === 0 ? s.slice(0, 1) : s.slice(0, cut);
}

// A leading dot is part of the name, not an extension: ".mp4" is a file called
// ".mp4" and stripping it would leave nothing to build an output name from.
function stem(name) {
  const cut = name.lastIndexOf('.');
  return cut > 0 ? name.slice(0, cut) : name;
}

function joinPath(dir, name) {
  if (!dir) return name;
  const sep = dir.indexOf('\\') >= 0 && dir.indexOf('/') < 0 ? '\\' : '/';
  const trimmed = dir.replace(/[\\/]+$/, '');
  return `${trimmed}${sep}${name}`;
}

// Two paths are the same file if they differ only by separator, by a doubled
// slash, or by case. The last one is the one that bites: macOS and Windows
// both treat CLIP.MP4 and clip.mp4 as one file, so a comparison that respects
// case would happily overwrite the original.
function normPath(p, caseBlind = true) {
  const text = String(p == null ? '' : p)
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/(^|\/)\.\//g, '$1')
    .replace(/\/+$/, '');
  return caseBlind ? text.toLowerCase() : text;
}

/**
 * Every file a job reads.
 *
 * The base video and every asset laid on top of it. This is the list the
 * output has to stay away from, and the reason it is a function rather than a
 * field is that a job's layers change constantly: a list kept beside them
 * falls behind the moment somebody adds one, and the check that matters most
 * is the one that would then be checking the wrong set of files.
 *
 * A shape has no file, so it contributes nothing here.
 */
function inputPaths(job) {
  const j = job || {};
  const overlays = Array.isArray(j.overlays) ? j.overlays : [];
  return [j.video, ...overlays.map((o) => o && o.path)]
    .filter((p) => typeof p === 'string' && p !== '');
}

/**
 * Is this name one Windows keeps for a device (CON, PRN, AUX, NUL, COM1-9,
 * LPT1-9), with or without an extension and in any case?
 *
 * Writing to one writes to the device, not a file, so the encode "succeeds"
 * and the video is gone. Refused on every platform, because a script written
 * on a Mac may well be run on Windows. Windows also ignores trailing dots and
 * spaces, so "nul. " is NUL too, and reads the name only up to its first dot,
 * so "CON .mp4" and "con.backup.mp4" are the device as well.
 */
function isDeviceName(outPath) {
  if (typeof outPath !== 'string') return false;
  // Windows reads a name only up to its first dot and ignores spaces before
  // it, so "CON .mp4" and "con.take2.mp4" open the device as surely as "CON".
  // The same rule in every tool, so a name refused by one is refused by all.
  const head = outPath.split(/[\\/]/).pop().split('.')[0].replace(/ +$/, '');
  return /^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])$/i.test(head);
}

/**
 * Is this path safe to write to, given everything the job reads from?
 *
 * This is the cheap form of the promise, exported so the engine and anything
 * else driving it can each assert it themselves rather than trusting that
 * whoever built the path got it right.
 */
function isSafeOutput(outPath, sources, opts = {}) {
  // Case counts only where the file system keeps it. Callers that know the
  // platform say so; one that does not gets the careful answer, which is that
  // two names differing only by case may be one file.
  const caseBlind = opts.caseBlind !== false;
  // Anything that is not a string is not a path, and a caller handing this a
  // number or an undefined has lost track of something. Refusing is the only
  // answer that cannot end in an overwrite.
  if (typeof outPath !== 'string') return false;
  const target = normPath(outPath, caseBlind);
  if (!target) return false;
  if (isDeviceName(outPath)) return false;
  const list = Array.isArray(sources) ? sources : [sources];
  return !list.some((input) => {
    const source = normPath(input, caseBlind);
    return source && source === target;
  });
}

/**
 * Is this file, found in a folder, one this tool made?
 *
 * The name alone is not proof: "brand-overlay.png" is a person's own logo.
 * What shows a file is a result is the file it was made from sitting beside
 * it: "clip-overlay.mp4" and "clip-overlay 2.mp4" are ours when a "clip" with
 * some other ending is in the same folder, and are a person's own otherwise.
 * `siblings` is every file name in that folder. A folder scan skips only what
 * this says is ours, and says how many it skipped.
 */
function isOwnOutput(fileName, siblings) {
  const name = baseName(fileName);
  const found = /^(.*)-overlay(?: \d+)?$/i.exec(stem(name));
  if (!found || !found[1]) return false;
  const origin = found[1].toLowerCase();
  return (Array.isArray(siblings) ? siblings : []).some((other) => {
    const sibling = baseName(other);
    return sibling !== name && stem(sibling).toLowerCase() === origin;
  });
}

/**
 * Where the finished file goes.
 *
 * Named after the base video, so a person can tell what it came from, suffixed
 * so it can never be the file it came from, and numbered up until it lands on
 * a name nothing is using: clip-overlay.mp4, then clip-overlay 2.mp4, the one
 * clash style every Just tool shares (CONTRACT.md section 6). `exists` is passed in rather than pulled in: this
 * file has no filesystem, and it lets the tests drive collisions that would
 * otherwise need real files on a disk.
 *
 * Two rules, and they are not equal. Never returning a file the job reads is
 * absolute. Never returning something that already exists is honoured as far
 * as it can be, but if `exists` claims every name in the world is taken then
 * no path satisfies it, and refusing to return one at all would be worse than
 * returning a name nothing sane could be using.
 */
function outputPath(videoSrc, dir, ext, exists, sources) {
  const src = String(videoSrc == null ? '' : videoSrc);
  const folder = dir || dirName(src);
  const suffix = String(ext == null || ext === '' ? '.mp4' : ext);
  const dotted = suffix.charAt(0) === '.' ? suffix : `.${suffix}`;
  // An unnamed source still needs somewhere to go, and "video" is at least true.
  let base = stem(baseName(src)) || 'video';
  // "con.take2.mp4" would give "con.take2-overlay.mp4", which Windows reads as
  // the device CON. Keeping only the part before the dot gives "con-overlay",
  // which is a file, rather than a name every check below would refuse.
  if (isDeviceName(base)) base = base.split('.')[0];

  const taken = (Array.isArray(sources) ? sources.slice() : []).concat([src]);
  const isTaken = typeof exists === 'function' ? exists : () => false;
  const free = (candidate) => isSafeOutput(candidate, taken) && !isTaken(candidate);

  for (let n = 1; n < 1000; n++) {
    const name = n === 1 ? `${base}-overlay${dotted}` : `${base}-overlay ${n}${dotted}`;
    const candidate = joinPath(folder, name);
    if (free(candidate)) return candidate;
  }

  // A thousand collisions means `exists` is not telling the truth. Fall back to
  // something no ordinary naming scheme produces, and keep the absolute rule.
  for (let n = 0; n < 1000; n++) {
    const candidate = joinPath(folder, `${base}-overlay ${Date.now()}-${n}${dotted}`);
    if (isSafeOutput(candidate, taken)) return candidate;
  }
  return joinPath(folder, `${base}-overlay ${Date.now()}-x${dotted}`);
}

/*
 * Extensions that count as a file's own when a name is typed. Only these do:
 * "Dr. Smith interview" has dots in it and no extension, so everything after
 * the last dot must not be taken for one. The first three are what this
 * writes; the rest are other media, so a name that says one (an audio, video or picture one) is swapped for the
 * format's rather than becoming "clip.avi.mp4".
 */
const OTHER_MEDIA_EXTS = [
  '.wav', '.mp3', '.aac', '.flac', '.ogg', '.oga', '.opus', '.wma', '.aif', '.aiff', '.caf', '.mka', '.amr',
  '.avi', '.webm', '.m4v', '.wmv', '.flv', '.mpg', '.mpeg', '.ts', '.mts', '.m2ts', '.3gp', '.3g2', '.ogv', '.mxf',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tif', '.tiff', '.heic', '.heif', '.avif', '.svg',
];

/** The known extension a typed name ends in, lower case, or '' when it has none. */
function nameExtension(file) {
  const name = String(file == null ? '' : file).replace(/[\\/]+$/, '').split(/[\\/]/).pop();
  const cut = name.lastIndexOf('.');
  if (cut <= 0) return '';
  const ext = name.slice(cut).toLowerCase();
  const writes = Object.keys(OUTPUT_FORMATS).some((f) => OUTPUT_FORMATS[f].ext === ext);
  return writes || OTHER_MEDIA_EXTS.includes(ext) ? ext : '';
}

/**
 * A typed name with the format's extension: one the name already ends in is
 * swapped for it, any other name (dots inside it or none) has it added.
 * A trailing dot is dropped first.
 */
function nameWithExtension(file, format) {
  const shape = OUTPUT_FORMATS[format] || OUTPUT_FORMATS[DEFAULT_FORMAT];
  const given = String(file == null ? '' : file).replace(/\.+$/, '');
  const ext = nameExtension(given);
  return (ext ? given.slice(0, given.length - ext.length) : given) + shape.ext;
}

/** Where a job's finished file goes, given the format it asked for. */
function outputFor(job, exists) {
  const j = job || {};
  const out = j.output || {};
  const shape = OUTPUT_FORMATS[out.format] || OUTPUT_FORMATS[DEFAULT_FORMAT];
  return outputPath(j.video, out.dir, shape.ext, exists, inputPaths(j));
}

// ---------- validation ----------


/*
 * Colours drawbox will take, so a typo is refused when the job is checked and
 * not by ffmpeg in the middle of an export. The CSS names ffmpeg knows, a hex
 * value either way round, and "random", each with an optional @strength.
 */
const COLOR_NAMES = new Set(('aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet '
  + 'brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod '
  + 'darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen '
  + 'darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue '
  + 'firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew '
  + 'hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan '
  + 'lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray '
  + 'lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid '
  + 'mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream '
  + 'mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise '
  + 'palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown '
  + 'salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan '
  + 'teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen random').split(' '));

/** Is this a colour a shape can be drawn in? "red", "#ff8800", "0xff8800@0.5". */
function isColor(text) {
  const raw = String(text == null ? '' : text).trim();
  if (!raw) return false;
  const at = raw.indexOf('@');
  const name = (at < 0 ? raw : raw.slice(0, at)).toLowerCase();
  if (at >= 0 && !/^(\d*\.?\d+|0x[0-9a-f]{1,2})$/i.test(raw.slice(at + 1))) return false;
  if (/^(#|0x)([0-9a-f]{6}|[0-9a-f]{8})$/i.test(name)) return true;
  return COLOR_NAMES.has(name);
}

const fileName = (p) => baseName(p);

/**
 * Everything wrong with a job, phrased for a person rather than for a log.
 *
 * An error means it would fail or produce nonsense. A warning means it will
 * work but not the way the numbers say, usually because something had to be
 * pulled back to fit or is sitting somewhere nobody will see it. Nothing here
 * throws: somebody halfway through building a composition should see what is
 * still missing, not an exception.
 *
 * Layers are numbered from the bottom of the stack up, matching the array, so
 * the number in a message is the number in the list on screen.
 */
function validate(job, measurements, opts = {}) {
  const problems = [];
  const j = job || {};
  const m = measurements || {};
  const out = j.output || {};
  const overlays = Array.isArray(j.overlays) ? j.overlays : [];
  const measured = Array.isArray(m.overlays) ? m.overlays : [];

  const frame = frameSize(m);
  const total = timelineDuration(m);

  if (!j.video) {
    problems.push({ level: 'error', message: planWords.t('There is no video to put anything on yet.') });
  }
  if (!overlays.length) {
    problems.push({ level: 'error', message: planWords.t('There is nothing to put on top of the video yet.') });
  }
  const all = [m.video, ...measured];
  if (all.some((v) => v && v.hdr)) problems.push({ level: 'warning', message: planWords.t('This is HDR video. It is converted to ordinary video.') });
  if (all.some((v) => v && v.hdrKept)) problems.push({ level: 'warning', message: planWords.t('This is HDR video and this ffmpeg cannot convert it, so its colors will come out wrong.') });

  overlays.forEach((o, i) => {
    const n = i + 1;
    const layer = o || {};
    const mine = measured[i] || null;

    const kind = OVERLAY_KINDS[layer.kind] ? layer.kind : null;
    if (!kind) {
      problems.push({ level: 'error', message: planWords.t('Layer {n} is a "{kind}", which is not something this can put on a video.', { n, kind: layer.kind }) });
      return;
    }

    if (kind !== 'shape' && !layer.path) {
      problems.push({ level: 'error', message: planWords.t('Layer {n} has no file behind it.', { n }) });
    }

    for (const [name, said] of [
      ['x', planWords.t('Layer {n} has no number saying how far across it goes.', { n })],
      ['y', planWords.t('Layer {n} has no number saying how far down it goes.', { n })],
      ['w', planWords.t('Layer {n} has no number saying how far wide it goes.', { n })],
    ]) {
      if (!Number.isFinite(num(layer[name], NaN))) problems.push({ level: 'error', message: said });
    }
    // The window holds a drag to this range; a flag or a file can say anything,
    // and a layer placed far outside it is one nobody could find to fix.
    for (const name of ['x', 'y']) {
      const at = num(layer[name], NaN);
      if (Number.isFinite(at) && (at < POSITION_MIN || at > POSITION_MAX)) {
        const vars = { n, at, min: POSITION_MIN, max: POSITION_MAX };
        problems.push({
          level: 'error',
          message: name === 'x'
            ? planWords.t('Layer {n} is placed {at} across. Positions are fractions of the frame, from {min} to {max}: 0 is the top left, 1 the bottom right, and a layer may hang off the edge as far as {min}.', vars)
            : planWords.t('Layer {n} is placed {at} down. Positions are fractions of the frame, from {min} to {max}: 0 is the top left, 1 the bottom right, and a layer may hang off the edge as far as {min}.', vars),
        });
      }
    }
    if (!(num(layer.w, 0) > 0)) {
      problems.push({ level: 'error', message: planWords.t('Layer {n} has no width, so there would be nothing to see.', { n }) });
    }
    if (kind === 'shape' && !(num(layer.h, 0) > 0)) {
      problems.push({ level: 'error', message: planWords.t('Layer {n} is a shape with no height, so there would be nothing to see.', { n }) });
    }
    // The window holds a drag to these, but a file or a flag can say anything,
    // and "--size 50" meaning 50 pixels would ask ffmpeg for a picture fifty
    // frames wide and run it out of memory rather than fail.
    for (const name of ['w', 'h']) {
      if (name === 'h' && kind !== 'shape') continue;
      if (num(layer[name], 0) > SIZE_MAX) {
        const vars = { n, size: layer[name], max: SIZE_MAX };
        problems.push({
          level: 'error',
          message: name === 'w'
            ? planWords.t('Layer {n} is {size} wide. Sizes are fractions of the frame, so 1 is the full frame and {max} is the most.', vars)
            : planWords.t('Layer {n} is {size} tall. Sizes are fractions of the frame, so 1 is the full frame and {max} is the most.', vars),
        });
      }
    }

    const opacity = num(layer.opacity, 1);
    if (opacity < 0 || opacity > 1) {
      problems.push({
        level: 'warning',
        message: planWords.t('Layer {n} is set to {opacity} opacity, outside the 0 to 1 it runs on, so it will be pulled back to the nearest end.', { n, opacity }),
      });
    }

    if (kind === 'shape' && layer.color != null && !isColor(layer.color)) {
      problems.push({
        level: 'error',
        message: planWords.t('Layer {n} is the color "{color}", which is not one this knows. Use a name like red or darkgreen, or a hex value like #ff8800.', { n, color: layer.color }),
      });
    }
    if (kind === 'shape' && Math.abs(num(layer.rotate, 0)) > 0.1) {
      problems.push({
        level: 'error',
        message: planWords.t('Layer {n} is a shape with a tilt, and a shape cannot be tilted: the filter that draws one takes a rectangle and nothing else. Take the tilt off, or lay a picture on instead.', { n }),
      });
    }
    if (kind !== 'shape' && layer.to && typeof layer.to === 'object') {
      problems.push({
        level: 'error',
        message: planWords.t('Layer {n} is given somewhere to travel to, and only a shape travels that way. A picture or a clip arrives with a slide instead.', { n }),
      });
    }
    // The file is the other kind from the one the layer says it is. Only
    // answerable once it has been measured.
    if (mine && kind === 'image' && mine.moving && !mine.animatedPicture) {
      problems.push({ level: 'error', message: opts.window
        ? planWords.t('Layer {n} is meant to be a picture but {name} is a video. Lay it on with "A video" instead.', { n, name: fileName(layer.path) })
        : planWords.t('Layer {n} is meant to be a picture but {name} is a video. Lay it on as a clip (--video) instead.', { n, name: fileName(layer.path) }) });
    }
    if (mine && kind === 'video' && mine.still) {
      problems.push({ level: 'error', message: opts.window
        ? planWords.t('Layer {n} is meant to be a clip but {name} is a still picture. Lay it on with "A picture" instead.', { n, name: fileName(layer.path) })
        : planWords.t('Layer {n} is meant to be a clip but {name} is a still picture. Lay it on as a picture (--image) instead.', { n, name: fileName(layer.path) }) });
    }

    // Where it lands, in pixels, so "off the frame" can be answered honestly
    // rather than by guessing at fractions.
    const box = pixelBox(layer, frame, mine);
    const height = box.height == null ? box.width : box.height;
    if (box.x >= frame.width || box.y >= frame.height || box.x + box.width <= 0 || box.y + height <= 0) {
      problems.push({
        level: 'warning',
        message: planWords.t('Layer {n} sits entirely outside the frame, so it will not appear in the finished video.', { n }),
      });
    } else if (box.width > 0 && height > 0) {
      const seenW = Math.min(box.x + box.width, frame.width) - Math.max(box.x, 0);
      const seenH = Math.min(box.y + height, frame.height) - Math.max(box.y, 0);
      const share = (Math.max(0, seenW) * Math.max(0, seenH)) / (box.width * height);
      if (share < 0.1) {
        const vars = { n, share: Math.round(share * 100) };
        problems.push({
          level: 'warning',
          message: share < 0.01
            ? planWords.t('Layer {n} is placed so that only under 1% of it is inside the frame. Positions are its top left corner, so 1 is the far edge and the layer hangs off it.', vars)
            : planWords.t('Layer {n} is placed so that only {share}% of it is inside the frame. Positions are its top left corner, so 1 is the far edge and the layer hangs off it.', vars),
        });
      }
    }

    for (const name of ['animIn', 'animOut']) {
      if (layer[name] != null && !ANIMATIONS[layer[name]]) {
        const vars = { n, name: layer[name] };
        problems.push({
          level: 'warning',
          message: name === 'animIn'
            ? planWords.t('Layer {n} arrives with a "{name}", which is not one of these, so it will just appear.', vars)
            : planWords.t('Layer {n} leaves with a "{name}", which is not one of these, so it will just appear.', vars),
        });
      }
    }
    if (layer.slideFrom != null && !SLIDE_DIRECTIONS[layer.slideFrom]) {
      problems.push({
        level: 'warning',
        message: planWords.t('Layer {n} slides from "{from}", which is not a direction, so it will come from below.', { n, from: layer.slideFrom }),
      });
    }

    // ---- when it is on screen ----
    const start = num(layer.start, 0);
    const end = num(layer.end, NaN);
    if (start < 0) {
      problems.push({ level: 'warning', message: planWords.t('Layer {n} is set to appear before the video starts, so it will be there from the beginning.', { n }) });
    }
    if (Number.isFinite(end) && end <= start) {
      problems.push({
        level: 'error',
        message: planWords.t('Layer {n} goes away at {end}s, which is before or exactly when it appears, so it would never be seen.', { n, end: end.toFixed(2) }),
      });
    }
    if (total > 0 && start >= total) {
      problems.push({
        level: 'error',
        message: planWords.t('Layer {n} is set to appear at {start}s, after the video has already finished ({total}s), so it would never be seen.', { n, start: start.toFixed(1), total: total.toFixed(1) }),
      });
    } else if (total > 0 && Number.isFinite(end) && end > total) {
      problems.push({
        level: 'warning',
        message: planWords.t('Layer {n} is set to stay until {end}s but the video is only {total}s long, so it will go away with the picture.', { n, end: end.toFixed(1), total: total.toFixed(1) }),
      });
    }

    const window = overlayWindow(layer, total);
    const wantedIn = ANIMATIONS[layer.animIn] && ANIMATIONS[layer.animIn].fades
      ? Math.max(0, num(layer.animInSeconds, ANIM_SECONDS)) : 0;
    const wantedOut = ANIMATIONS[layer.animOut] && ANIMATIONS[layer.animOut].fades
      ? Math.max(0, num(layer.animOutSeconds, ANIM_SECONDS)) : 0;
    if (wantedIn + wantedOut > window.duration + 1e-9) {
      problems.push({
        level: 'warning',
        message: planWords.t('Layer {n} is on screen for {shown}s but asks to spend {asked}s arriving and leaving, so both will be shortened.', { n, shown: window.duration.toFixed(2), asked: (wantedIn + wantedOut).toFixed(2) }),
      });
    }

    // ---- what is inside it ----
    if (kind === 'video' && mine) {
      const clipDur = num(mine.duration, 0);
      if (clipDur > 0 && clipDur < window.duration - 0.05) {
        problems.push({
          level: 'warning',
          message: planWords.t('Layer {n} is a {clip}s clip in a {window}s window, so it will run out and disappear early.', { n, clip: clipDur.toFixed(1), window: window.duration.toFixed(1) }),
        });
      }
      if (mine.hasAudio) {
        // Said out loud rather than left as a surprise. Mixing it in would be
        // an opinion about sound, which is not this tool's opinion to have.
        problems.push({
          level: 'warning',
          message: planWords.t('Layer {n} has sound in it, which is left out: only the video underneath is heard.', { n }),
        });
      }
    }

    if (kind === 'shape') {
      const anim = animSeconds(layer, window.duration);
      const longest = Math.max(anim.in, anim.out);
      if (longest > MAX_FADE_STEPS / FADE_STEPS_PER_SECOND + 1e-9 && (shapeAnimates(layer))) {
        problems.push({
          level: 'warning',
          message: planWords.t('Layer {n} is a shape that takes {longest}s to arrive or leave, and a drawn shape does that in at most {max} steps, so it will show as steps rather than a smooth ramp. Shorten it to {short}s or less, or lay a picture on instead.', { n, longest: longest.toFixed(1), max: MAX_FADE_STEPS, short: (MAX_FADE_STEPS / FADE_STEPS_PER_SECOND).toFixed(1) }),
        });
      }
    }
    if (shapeMoves(layer)) {
      const steps = shapeStepCount(layer, window.duration);
      if (steps >= MAX_SHAPE_STEPS) {
        problems.push({
          level: 'warning',
          message: planWords.t('Layer {n} is a shape that moves for {seconds}s, which is drawn as {steps} separate steps, so it will be slower to export and slightly less smooth than a short one.', { n, seconds: window.duration.toFixed(0), steps }),
        });
      }
    }
  });

  /*
   * ---- what the shapes cost between them ----
   *
   * An error rather than a warning, and a job-wide one rather than a note on
   * any single layer, because no single layer is at fault: each of them is
   * inside its own cap and the sum is not. Refusing here is the whole of
   * decision 2, and the reason it is a refusal is that the alternative fails
   * silently. ffmpeg accepts a graph of any length without complaint and then
   * spends minutes building it, which reads as the app having hung.
   */
  const steps = shapeStepTotal(j, m);
  if (steps > MAX_TOTAL_SHAPE_STEPS) {
    problems.push({
      level: 'error',
      message: shapeCostMessage(j, m, steps),
    });
  }

  // ---- where it is going ----
  if (out.format != null && !OUTPUT_FORMATS[out.format]) {
    problems.push({ level: 'error', message: planWords.t('"{format}" is not a format this can write.', { format: out.format }) });
  }
  if (out.path != null && !isSafeOutput(out.path, inputPaths(j), { caseBlind: opts.caseBlind })) {
    problems.push({
      level: 'error',
      message: planWords.t('That would write over one of the files this is reading. Originals are only ever read.'),
    });
  }

  return problems;
}

const overlayPlan = {
  useWords,
  words,
  canLieUnder,
  OVERLAY_KINDS,
  DEFAULT_KIND,
  ANIMATIONS,
  DEFAULT_ANIMATION,
  SLIDE_DIRECTIONS,
  DEFAULT_SLIDE,
  SLIDE_FRACTION,
  ANIM_SECONDS,
  MIN_WINDOW,
  POSITION_MIN,
  POSITION_MAX,
  SIZE_MIN,
  SIZE_MAX,
  SHAPE_STEPS_PER_SECOND,
  MIN_SHAPE_STEPS,
  MAX_SHAPE_STEPS,
  FADE_STEPS_PER_SECOND,
  MAX_TOTAL_SHAPE_STEPS,
  OUTPUT_FORMATS,
  DEFAULT_FORMAT,
  DEFAULT_OVERLAY,
  DEFAULT_JOB,
  frameSize,
  frameRate,
  timelineDuration,
  heightFraction,
  heightPerWidth,
  pixelBox,
  rotationGrowth,
  movedBy,
  resizedBy,
  snapPosition,
  moveOverlay,
  overlayWindow,
  animSeconds,
  slideOffset,
  slides,
  opacityAt,
  slideAt,
  clipWindow,
  shapeMoves,
  shapeAnimates,
  shapeBoundaries,
  shapeStepCount,
  shapeSteps,
  shapeStepTotal,
  shapeCostMessage,
  previewState,
  inputPaths,
  isSafeOutput,
  isOwnOutput,
  isColor,
  isDeviceName,
  outputPath,
  nameExtension,
  nameWithExtension,
  outputFor,
  validate,
};

/*
 * Guarded so the same file can be pulled into a window with a <script> tag,
 * where there is no module object to assign to. Nothing declared at the top
 * level here may share a name with anything at the top level of another script
 * the page loads, because two script tags share one global lexical scope. Two
 * sibling apps hit exactly that: both had a top level `const api`, the second
 * declaration threw, and the page died with no clue as to why. Hence
 * `overlayPlan` and `JustOverlayPlan` rather than anything a second file would
 * plausibly reach for.
 */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = overlayPlan;
} else if (typeof window !== 'undefined') {
  window.JustOverlayPlan = overlayPlan;
}

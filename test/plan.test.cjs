'use strict';

/*
 * The decisions, on their own.
 *
 *   node test/plan.test.cjs
 *
 * plan.js is pure, so none of this needs ffmpeg, files or fixtures. What it is
 * really testing is that a composition means the same thing wherever it is
 * looked at: the same geometry a preview would draw is the geometry the filter
 * graph is built from, and the same timing a scrubber would show is the timing
 * the enable windows carry.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const plan = require('../src/plan.js');

// ---------- fixtures ----------

const HD = { video: { width: 1920, height: 1080, duration: 60, fps: 30, hasAudio: true }, overlays: [] };
const UHD = { video: { width: 3840, height: 2160, duration: 60, fps: 30, hasAudio: true }, overlays: [] };

const layer = (over = {}) => ({ ...plan.DEFAULT_OVERLAY, path: '/art/logo.png', ...over });

// ---------- the frame ----------

test('the frame is the video it was given, evened off for the encoder', () => {
  assert.deepEqual(plan.frameSize(HD), { width: 1920, height: 1080 });
  assert.deepEqual(plan.frameSize(UHD), { width: 3840, height: 2160 });

  // h264 refuses odd dimensions, and the pixels have to exist, so down.
  assert.deepEqual(plan.frameSize({ video: { width: 1281, height: 721 } }), { width: 1280, height: 720 });
});

test('with nothing measured yet the frame is 1080p, so a window can lay out before a probe lands', () => {
  assert.deepEqual(plan.frameSize({}), { width: 1920, height: 1080 });
  assert.deepEqual(plan.frameSize({ video: { width: 0, height: 0 } }), { width: 1920, height: 1080 });
  assert.equal(plan.frameRate({}), 30);
  assert.equal(plan.timelineDuration({}), 0);
});

// ---------- normalised coordinates, which is the whole idea ----------

test('a layer lands in the same relative place whatever the output size', () => {
  /*
   * The point of holding position as a fraction. The same job composited at
   * 1080p and at 4K has to give the same picture at two sizes, not two
   * pictures, or a person who upgrades their camera finds every logo they ever
   * placed has moved.
   */
  const l = layer({ x: 0.25, y: 0.25, w: 0.5 });
  const hd = plan.pixelBox(l, plan.frameSize(HD), { width: 400, height: 200 });
  const uhd = plan.pixelBox(l, plan.frameSize(UHD), { width: 400, height: 200 });

  assert.deepEqual(hd, { x: 480, y: 270, width: 960, height: 480 });
  assert.deepEqual(uhd, { x: 960, y: 540, width: 1920, height: 960 });

  // Exactly twice, on every number, because 4K is exactly twice 1080p.
  assert.equal(uhd.x / hd.x, 2);
  assert.equal(uhd.y / hd.y, 2);
  assert.equal(uhd.width / hd.width, 2);
  assert.equal(uhd.height / hd.height, 2);
});

test('the corners and the centre are where a person would point at', () => {
  const frame = plan.frameSize(HD);
  const at = (x, y) => plan.pixelBox(layer({ x, y, w: 0.1 }), frame, null);

  assert.deepEqual([at(0, 0).x, at(0, 0).y], [0, 0], 'top left');
  assert.deepEqual([at(1, 0).x, at(1, 0).y], [1920, 0], 'top right corner of the frame');
  assert.deepEqual([at(0, 1).x, at(0, 1).y], [0, 1080], 'bottom left');
  assert.deepEqual([at(1, 1).x, at(1, 1).y], [1920, 1080], 'bottom right');
  assert.deepEqual([at(0.5, 0.5).x, at(0.5, 0.5).y], [960, 540], 'the centre of the frame');
});

test('a layer is scaled to an even width, because an odd one fringes', () => {
  // 0.1 of 1920 is 192 already; 0.1001 is 192.19 and has to go somewhere.
  assert.equal(plan.pixelBox(layer({ w: 0.1 }), plan.frameSize(HD), null).width, 192);
  assert.equal(plan.pixelBox(layer({ w: 0.1001 }), plan.frameSize(HD), null).width, 192);
  assert.equal(plan.pixelBox(layer({ w: 0.001 }), plan.frameSize(HD), null).width, 2, 'and never zero');
});

test('height comes from the asset, and is honestly missing when nothing has been measured', () => {
  const frame = plan.frameSize(HD);
  // A wide asset in a narrow box keeps its own proportions.
  assert.equal(plan.pixelBox(layer({ w: 0.5 }), frame, { width: 400, height: 100 }).height, 240);
  assert.equal(plan.pixelBox(layer({ w: 0.5 }), frame, null).height, null,
    'a guess here would give a preview something confident and wrong to draw');
  // A shape carries its own height instead.
  assert.equal(plan.pixelBox(layer({ kind: 'shape', w: 1, h: 0.25 }), frame, null).height, 270);
});

test('a fraction of the width becomes a fraction of the height through the frame shape', () => {
  // A square asset a quarter of the frame wide is a quarter times 16/9 of the
  // frame tall, because the two fractions are not the same distance.
  assert.equal(plan.heightFraction(0.25, 1, 16 / 9).toFixed(6), (0.25 * 16 / 9).toFixed(6));
  assert.equal(plan.heightPerWidth(layer({ w: 0.25 }), { width: 100, height: 100 }, 16 / 9).toFixed(6),
    (16 / 9).toFixed(6));
  // A shape answers from its own numbers and needs no measurement at all.
  assert.equal(plan.heightPerWidth(layer({ kind: 'shape', w: 0.4, h: 0.1 }), null, 16 / 9), 0.25);
});

// ---------- dragging and resizing ----------

test('a drag can take a layer half off the frame but not lose it', () => {
  const l = layer({ x: 0.5, y: 0.5 });
  assert.deepEqual([plan.movedBy(l, 0.1, -0.2).x, plan.movedBy(l, 0.1, -0.2).y], [0.6, 0.3]);

  const far = plan.movedBy(l, -5, 5);
  assert.equal(far.x, plan.POSITION_MIN, 'off the left, but findable');
  assert.equal(far.y, plan.POSITION_MAX, 'off the bottom, but findable');
});

test('resizing from a corner leaves the opposite corner exactly where it was', () => {
  /*
   * The whole of what makes a resize feel like a resize. Drag the north west
   * handle and the south east corner must not move by a pixel, on a frame of
   * any shape, which is why the height conversion is in this maths at all.
   */
  const ratio = plan.heightPerWidth(layer({ w: 0.3 }), { width: 400, height: 200 }, 16 / 9);
  const l = layer({ x: 0.2, y: 0.3, w: 0.3 });

  for (const dx of [-0.1, 0.05, 0.2]) {
    const nw = plan.resizedBy(l, 'nw', dx, ratio);
    assert.equal((nw.x + nw.w).toFixed(9), (l.x + l.w).toFixed(9), 'the right edge held still');
    assert.equal((nw.y + nw.w * ratio).toFixed(9), (l.y + l.w * ratio).toFixed(9), 'the bottom edge held still');

    const se = plan.resizedBy(l, 'se', dx, ratio);
    assert.equal(se.x, l.x, 'the left edge held still');
    assert.equal(se.y, l.y, 'the top edge held still');
  }
});

test('a corner drag is bounded at both ends', () => {
  const l = layer({ x: 0.2, y: 0.3, w: 0.3 });
  assert.equal(plan.resizedBy(l, 'se', 99, 1).w, plan.SIZE_MAX);
  assert.equal(plan.resizedBy(l, 'se', -99, 1).w, plan.SIZE_MIN);
});

test('a shape keeps its proportions through a resize', () => {
  const l = layer({ kind: 'shape', x: 0.1, y: 0.1, w: 0.4, h: 0.1 });
  const bigger = plan.resizedBy(l, 'se', 0.4, 0.25);
  assert.equal(bigger.w, 0.8);
  assert.equal(bigger.h.toFixed(9), '0.200000000', 'twice as wide is twice as tall');
});

// ---------- snapping ----------

test('a layer nearly on the centre line is pulled onto it, and told what caught', () => {
  const snapped = plan.snapPosition(0.505, 0.33, { w: 0.2, h: 0.2 }, []);
  assert.equal(snapped.x, 0.5);
  assert.equal(snapped.y.toFixed(6), (1 / 3).toFixed(6), 'and onto a third going the other way');
  assert.deepEqual(snapped.guides.map((g) => g.axis).sort(), ['x', 'y']);
});

test('a layer nowhere near anything is left alone', () => {
  const snapped = plan.snapPosition(0.42, 0.19, { w: 0.2, h: 0.2 }, []);
  assert.equal(snapped.x, 0.42);
  assert.equal(snapped.y, 0.19);
  assert.deepEqual(snapped.guides, []);
});

test('layers line up with each other, not only with the frame', () => {
  const others = [{ x: 0.2, y: 0.6, w: 0.2, h: 0.1 }];
  // 0.3 is the other layer's centre, and 0.65 is the centre of its height.
  const snapped = plan.snapPosition(0.304, 0.653, { w: 0.1, h: 0.1 }, others);
  assert.equal(snapped.x.toFixed(6), '0.300000');
  assert.equal(snapped.y.toFixed(6), '0.650000');
});

test('snapping is measured in fractions, so it feels the same in a small preview as a large one', () => {
  // A threshold in screen pixels would catch at four times the distance on a
  // preview four times the size. This one does not know how big the preview is.
  const near = plan.snapPosition(0.5 + 0.011, 0.9, { w: 0.2, h: 0.2 }, []);
  const far = plan.snapPosition(0.5 + 0.013, 0.9, { w: 0.2, h: 0.2 }, []);
  assert.equal(near.x, 0.5);
  assert.equal(far.x.toFixed(6), '0.513000');
});

// ---------- which layer is on top ----------

test('the array is the stacking order, and moving one moves it', () => {
  const a = { id: 'a' };
  const b = { id: 'b' };
  const c = { id: 'c' };

  assert.deepEqual(plan.moveOverlay([a, b, c], 0, 2).map((o) => o.id), ['b', 'c', 'a'], 'bottom to top');
  assert.deepEqual(plan.moveOverlay([a, b, c], 2, 0).map((o) => o.id), ['c', 'a', 'b'], 'top to bottom');
  assert.deepEqual(plan.moveOverlay([a, b, c], 1, 1).map((o) => o.id), ['a', 'b', 'c'], 'nowhere is a no-op');
});

test('moving a layer does not disturb the list it came from', () => {
  const list = [{ id: 'a' }, { id: 'b' }];
  const moved = plan.moveOverlay(list, 0, 1);
  assert.deepEqual(list.map((o) => o.id), ['a', 'b'], 'the original is untouched');
  assert.notEqual(moved, list);
});

// ---------- timing ----------

test('a layer with no end set stays until the video stops', () => {
  const w = plan.overlayWindow(layer({ start: 2, end: null }), 60);
  assert.deepEqual(w, { start: 2, end: 60, duration: 58 });
});

test('a layer cannot outlast the video it is on', () => {
  const w = plan.overlayWindow(layer({ start: 2, end: 900 }), 60);
  assert.equal(w.end, 60);
});

test('a window of nothing becomes a window somebody can see and fix', () => {
  const w = plan.overlayWindow(layer({ start: 3, end: 3 }), 60);
  assert.equal(w.duration.toFixed(6), plan.MIN_WINDOW.toFixed(6));
});

test('an arrival and a departure can never overlap each other', () => {
  // Half a second on screen, both ends asking for a third of a second: without
  // the cap the layer would start fading out before it had finished fading in,
  // which reads as a fault in the video rather than in the settings.
  const anim = plan.animSeconds(layer({ animIn: 'fade', animOut: 'fade' }), 0.5);
  assert.equal(anim.in, 0.25);
  assert.equal(anim.out, 0.25);
  assert.equal(anim.in + anim.out, 0.5);
});

test('the ordinary case gets the whole third of a second', () => {
  const anim = plan.animSeconds(layer({ animIn: 'fade', animOut: 'slide' }), 10);
  assert.equal(anim.in, plan.ANIM_SECONDS);
  assert.equal(anim.out, plan.ANIM_SECONDS);
});

test('an animation nobody recognises just appears rather than throwing', () => {
  const anim = plan.animSeconds(layer({ animIn: 'sparkle', animOut: null }), 10);
  assert.deepEqual(anim, { in: 0, out: 0 });
});

test('a slide fades as well, because a hard edge appearing out of nothing reads as a glitch', () => {
  assert.equal(plan.ANIMATIONS.slide.fades, true);
  assert.equal(plan.ANIMATIONS.fade.slides, false);
  assert.equal(plan.animSeconds(layer({ animIn: 'slide' }), 10).in, plan.ANIM_SECONDS);
});

test('opacity follows the same ramp a fade filter would produce', () => {
  const l = layer({ start: 1, end: 5, animIn: 'fade', animOut: 'fade' });
  const w = plan.overlayWindow(l, 60);

  assert.equal(plan.opacityAt(l, w, 0.9), 0, 'not on yet');
  assert.equal(plan.opacityAt(l, w, 1), 0, 'on, and invisible, which is what a fade in starts at');
  assert.equal(plan.opacityAt(l, w, 1.175).toFixed(6), '0.500000', 'half way up');
  assert.equal(plan.opacityAt(l, w, 1.35), 1, 'fully up, exactly when the fade says');
  assert.equal(plan.opacityAt(l, w, 3), 1);
  assert.equal(plan.opacityAt(l, w, 5), 0, 'and back to nothing at the very end');
  assert.equal(plan.opacityAt(l, w, 5.1), 0, 'gone');
});

test('a layer held below full strength never fades above it', () => {
  const l = layer({ start: 0, end: 10, animIn: 'fade', opacity: 0.4 });
  const w = plan.overlayWindow(l, 60);
  assert.equal(plan.opacityAt(l, w, 5), 0.4);
  assert.ok(plan.opacityAt(l, w, 0.1) < 0.4, 'and still fades up from nothing to it');
});

test('a slide is fully out of place at the edges of its window and in place in the middle', () => {
  const l = layer({ start: 1, end: 5, animIn: 'slide', animOut: 'slide', slideFrom: 'below' });
  const w = plan.overlayWindow(l, 60);

  assert.equal(plan.slideAt(l, w, 1).y.toFixed(6), plan.SLIDE_FRACTION.toFixed(6));
  assert.equal(plan.slideAt(l, w, 3).y, 0, 'at rest');
  assert.equal(plan.slideAt(l, w, 5).y.toFixed(6), plan.SLIDE_FRACTION.toFixed(6), 'and back the way it came');
});

test('a slide comes from the side it says it does', () => {
  const from = (dir) => plan.slideOffset(layer({ slideFrom: dir }));
  assert.equal(from('below').y > 0, true);
  assert.equal(from('above').y < 0, true);
  assert.equal(from('left').x < 0, true);
  assert.equal(from('right').x > 0, true);
  assert.deepEqual(from('nonsense'), from('below'), 'and an unknown direction is the default one');
});

// ---------- shapes ----------

test('a shape that sits still is one drawn box and costs nothing', () => {
  const l = layer({ kind: 'shape', start: 0, end: 30 });
  assert.equal(plan.shapeMoves(l), false);
  assert.equal(plan.shapeStepCount(l, 30), 1);

  const steps = plan.shapeSteps(l, plan.overlayWindow(l, 60));
  assert.equal(steps.length, 1);
  assert.deepEqual([steps[0].from, steps[0].to], [0, 30], 'gated across the whole window');
});

test('a shape that moves is cut into steps, because drawbox will not animate', () => {
  /*
   * drawbox works its geometry out once, so an expression in t is frozen. The
   * only thing evaluated per frame is enable, so a moving box is many boxes,
   * each gated to its own slice. See the note in plan.js about what that costs.
   */
  const l = layer({ kind: 'shape', x: 0.1, y: 0.5, w: 0.1, h: 0.05, start: 0, end: 2, to: { x: 0.1, y: 0.5, w: 0.9, h: 0.05 } });
  const steps = plan.shapeSteps(l, plan.overlayWindow(l, 60));

  assert.equal(steps.length, 16, 'two seconds at eight steps a second');
  assert.equal(steps[0].w < steps[8].w, true, 'and it grows across them');
  assert.equal(steps[15].w < 0.9, true, 'never quite reaching the end value, because each step is a still');

  // The steps tile the window exactly, with no gap for the shape to blink in.
  assert.equal(steps[0].from, 0);
  assert.equal(steps[15].to, 2);
  for (let i = 1; i < steps.length; i++) assert.equal(steps[i].from, steps[i - 1].to);
});

test('the step count is capped, so a long shape cannot build a graph nothing can parse', () => {
  const l = layer({ kind: 'shape', start: 0, end: 600, to: { w: 0.9 } });
  assert.equal(plan.shapeStepCount(l, 600), plan.MAX_SHAPE_STEPS);
  // And floored, so a very short one still reads as a move rather than a jump.
  assert.equal(plan.shapeStepCount(l, 0.1), plan.MIN_SHAPE_STEPS);
});

test('a shape fades by stepping its opacity, since a color is not an expression either', () => {
  const l = layer({ kind: 'shape', start: 0, end: 2, animIn: 'fade', animOut: 'fade', color: 'white' });
  assert.equal(plan.shapeMoves(l), false, 'a fade alone is not a move');
  const steps = plan.shapeSteps(l, plan.overlayWindow(l, 60));
  assert.equal(steps[0].alpha < 0.1, true, 'starts faint');
  assert.equal(steps[steps.length - 1].alpha < 0.1, true, 'and faint again at the end');
  assert.equal(steps.some((s) => s.alpha === 1), true, 'full in the middle');
});

test('a fade on a long shape is exact: the same ramp whether the window is ten seconds or two minutes', () => {
  for (const seconds of [2, 10, 30, 60, 120, 600]) {
    const l = layer({ kind: 'shape', start: 0, end: seconds, animIn: 'fade', animOut: 'fade' });
    const w = plan.overlayWindow(l, seconds);
    const steps = plan.shapeSteps(l, w);
    const first = steps[0];
    // The first slice is inside the fade and is sampled in its middle: a small
    // fraction of the ramp, never a pop at half strength or at full.
    assert.equal(first.alpha > 0 && first.alpha < 0.1, true, `${seconds}s: first alpha ${first.alpha}`);
    assert.equal(steps[steps.length - 1].alpha < 0.1, true, `${seconds}s: last alpha`);
    // No slice inside a fade is longer than a fraction of the fade.
    for (const s of steps) {
      if (s.from < 0.35 - 1e-9 || s.to > seconds - 0.35 + 1e-9) assert.equal(s.to - s.from <= 0.35 / 4 + 1e-9, true, `${seconds}s slice ${s.from}`);
    }
    // And each step's alpha is the ramp's value at the middle of that step.
    for (const s of steps) {
      const mid = (s.from + s.to) / 2;
      assert.equal(Math.abs(s.alpha - plan.opacityAt(l, w, mid)) < 1e-9, true);
    }
    // The tiles run without gap or overlap.
    assert.equal(steps[0].from, 0);
    assert.equal(steps[steps.length - 1].to, seconds);
    for (let i = 1; i < steps.length; i++) assert.equal(steps[i].from, steps[i - 1].to);
  }
});

test('a fade alone costs a handful of steps, however long the shape is on screen', () => {
  const l = layer({ kind: 'shape', start: 0, end: 120, animIn: 'fade', animOut: 'fade' });
  assert.equal(plan.shapeStepCount(l, 120) < 40, true);
  const nine = job(Array.from({ length: 9 }, () => ({ ...l })));
  assert.equal(errors(nine, HD).length, 0, 'nine faded bars on a long video are not refused');
  assert.equal(plan.shapeStepCount(layer({ kind: 'shape', animIn: 'fade' }), 120) < 20, true);
});

test('a fade and a move together: the move stays coarse, the fades stay fine', () => {
  const l = layer({ kind: 'shape', start: 0, end: 60, animIn: 'fade', animOut: 'fade', to: { x: 0.5, y: 0.5, w: 0.2, h: 0.1 } });
  const steps = plan.shapeSteps(l, plan.overlayWindow(l, 60));
  assert.equal(steps[0].alpha < 0.1, true);
  assert.equal(steps.length > 90 && steps.length < 130, true, `got ${steps.length}`);
  for (let i = 1; i < steps.length; i++) assert.equal(steps[i].from, steps[i - 1].to);
});

test('a still shape is not sampled, so it holds exactly the rectangle it was given', () => {
  const l = layer({ kind: 'shape', x: 0.125, y: 0.375, w: 0.25, h: 0.0625, opacity: 0.5, start: 0, end: 10 });
  const [only] = plan.shapeSteps(l, plan.overlayWindow(l, 60));
  assert.deepEqual([only.x, only.y, only.w, only.h, only.alpha], [0.125, 0.375, 0.25, 0.0625, 0.5]);
});

// ---------- what a job reads ----------

test('everything a job reads is the video and every asset on it', () => {
  const job = {
    video: '/clips/base.mp4',
    overlays: [
      { kind: 'image', path: '/art/logo.png' },
      { kind: 'shape', color: 'black' },
      { kind: 'video', path: '/clips/pip.mp4' },
    ],
  };
  assert.deepEqual(plan.inputPaths(job), ['/clips/base.mp4', '/art/logo.png', '/clips/pip.mp4']);
});

test('a shape reads nothing, and neither does a job that is barely started', () => {
  assert.deepEqual(plan.inputPaths({ video: '/a.mp4', overlays: [{ kind: 'shape' }] }), ['/a.mp4']);
  assert.deepEqual(plan.inputPaths({}), []);
  assert.deepEqual(plan.inputPaths(null), []);
});

// ---------- validation ----------

const errors = (job, m) => plan.validate(job, m).filter((p) => p.level === 'error').map((p) => p.message);
const warnings = (job, m) => plan.validate(job, m).filter((p) => p.level === 'warning').map((p) => p.message);

const job = (overlays, over = {}) => ({
  video: '/clips/base.mp4',
  overlays,
  output: { dir: null, format: 'mp4', path: null },
  ...over,
});

test('a job with nothing on it says so, twice over if it has nothing at all', () => {
  assert.equal(errors({}, {}).length, 2);
  assert.match(errors(job([]), HD)[0], /nothing to put on top/);
  assert.match(errors({ overlays: [layer()] }, HD)[0], /no video/);
});

test('a plain job is quiet', () => {
  const m = { ...HD, overlays: [{ width: 400, height: 200, duration: 0, hasAudio: false }] };
  assert.deepEqual(plan.validate(job([layer({ start: 1, end: 5 })]), m), []);
});

test('a layer that is not a kind of thing is refused rather than guessed at', () => {
  assert.match(errors(job([layer({ kind: 'hologram' })]), HD)[0], /not something this can put on a video/);
});

test('a picture with no file behind it is an error, a shape with no file is not', () => {
  assert.match(errors(job([layer({ path: null })]), HD)[0], /no file behind it/);
  assert.deepEqual(errors(job([layer({ kind: 'shape', path: null })]), HD), []);
});

test('a layer with no size would put nothing on screen', () => {
  assert.match(errors(job([layer({ w: 0 })]), HD)[0], /nothing to see/);
  assert.match(errors(job([layer({ kind: 'shape', w: 0.5, h: 0 })]), HD)[0], /shape with no height/);
  assert.match(errors(job([layer({ x: null })]), HD)[0], /how far across/);
});

test('a layer that goes away before it arrives would never be seen', () => {
  assert.match(errors(job([layer({ start: 5, end: 2 })]), HD)[0], /never be seen/);
});

test('a layer placed off the frame is a warning, because it might be on the way somewhere', () => {
  const m = { ...HD, overlays: [null] };
  assert.match(warnings(job([layer({ kind: 'shape', x: 2, y: 0.1, w: 0.2, h: 0.1 })]), m)[0], /entirely outside the frame/);
  // Half off is a real composition and says nothing.
  assert.deepEqual(warnings(job([layer({ kind: 'shape', x: -0.1, y: 0.1, w: 0.2, h: 0.1 })]), m), []);
});

test('a layer set to appear after the video has finished would never be seen, so it is refused', () => {
  assert.match(errors(job([layer({ start: 90 })]), HD)[0], /after the video has already finished.*never be seen/);
  assert.match(warnings(job([layer({ start: 1, end: 90 })]), HD)[0], /go away with the picture/);
});

test('animations longer than the window they sit in are shortened, and said so', () => {
  const l = layer({ start: 0, end: 0.4, animIn: 'fade', animOut: 'fade' });
  assert.match(warnings(job([l]), HD)[0], /arriving and leaving, so both will be shortened/);
});

test('a clip too short for its window will run out, and says so before it does', () => {
  const m = { ...HD, overlays: [{ width: 320, height: 240, duration: 3, hasAudio: false }] };
  assert.match(warnings(job([layer({ kind: 'video', start: 0, end: 20 })]), m)[0], /run out and disappear early/);
});

test('the sound inside a video layer is left out, and that is said out loud', () => {
  /*
   * Mixing it in would be an opinion about how two pieces of sound sit against
   * each other, which is a job with its own tool. Doing it quietly would mean
   * somebody dropping a clip into a corner suddenly hears two people talking.
   */
  const m = { ...HD, overlays: [{ width: 320, height: 240, duration: 30, hasAudio: true }] };
  assert.match(warnings(job([layer({ kind: 'video', start: 0, end: 20 })]), m).join('\n'), /left out: only the video underneath is heard/);
});

test('a long moving shape warns about what it costs to draw', () => {
  const l = layer({ kind: 'shape', start: 0, end: 60, to: { w: 0.9 } });
  assert.match(warnings(job([l]), { ...HD, overlays: [null] }).join('\n'), /separate steps/);
});

test('a format nothing can write is an error', () => {
  assert.match(errors(job([layer()], { output: { format: 'flv' } }), HD)[0], /not a format this can write/);
});

test('an output that is one of the files being read is refused here as well', () => {
  const j = job([layer({ path: '/art/logo.png' })], { output: { path: '/art/logo.png' } });
  assert.match(errors(j, HD)[0], /write over one of the files this is reading/);
});

// ---------- what a tilt does to a box ----------

test('a tilt grows the box it needs and shifts what is inside it', () => {
  /*
   * The filter that rotates grows its output to hold the corners, and the
   * grown frame's top left is what lands at the layer's position, so the
   * picture inside ends up offset by half of the growth. A preview that does
   * not apply the same shift draws a tilted layer in the wrong place, which is
   * the one thing a preview must never do.
   */
  const square = plan.rotationGrowth(45, 100, 100);
  assert.equal(Math.round(square.width), 141);
  assert.equal(Math.round(square.height), 141);
  // Half the growth, on both axes, because the rotation is about the centre.
  assert.equal(Math.round(square.dx), 21);
  assert.equal(Math.round(square.dy), 21);

  // A quarter turn swaps the sides, and moves the content by half the
  // difference between them.
  const quarter = plan.rotationGrowth(90, 200, 100);
  assert.equal(Math.round(quarter.width), 100);
  assert.equal(Math.round(quarter.height), 200);
  assert.equal(Math.round(quarter.dx), -50);
  assert.equal(Math.round(quarter.dy), 50);

  // Clockwise and anticlockwise cost the same, since only the size changes.
  assert.deepEqual(plan.rotationGrowth(-30, 300, 120), plan.rotationGrowth(30, 300, 120));
});

test('a tilt too small to see is not paid for, matching what the engine skips', () => {
  for (const deg of [0, 0.1, -0.1, null, undefined]) {
    assert.deepEqual(plan.rotationGrowth(deg, 320, 240),
      { width: 320, height: 240, dx: 0, dy: 0 }, String(deg));
  }
});

// ---------- the budget for the many-drawbox trick ----------

test('a shape that sits still costs one step, however long it is on screen', () => {
  const still = job([layer({ kind: 'shape', start: 0, end: 60 })]);
  assert.equal(plan.shapeStepTotal(still, HD), 1);

  // And a picture costs nothing at all, because nothing about it is drawn.
  assert.equal(plan.shapeStepTotal(job([layer(), layer()]), HD), 0);
});

test('the steps are counted across every shape, not one at a time', () => {
  const moving = () => layer({ kind: 'shape', start: 0, end: 60, to: { x: 0.5 } });
  const four = job([moving(), moving(), moving(), moving()]);
  // Each is held to 96 on its own, so four of them is 384.
  assert.equal(plan.shapeStepTotal(four, HD), 4 * plan.MAX_SHAPE_STEPS);
  assert.equal(errors(four, HD).length, 0, 'and four is inside the budget');
});

test('past the budget it is refused, with what to do about it', () => {
  const moving = () => layer({ kind: 'shape', start: 0, end: 60, to: { x: 0.5 } });
  const nine = job(Array.from({ length: 9 }, moving));
  assert.equal(plan.shapeStepTotal(nine, HD), 9 * plan.MAX_SHAPE_STEPS);

  const said = errors(nine, HD).join('\n');
  assert.match(said, /864 separate steps/);
  assert.match(said, new RegExp(String(plan.MAX_TOTAL_SHAPE_STEPS)));
  // The refusal has to say what to do instead, or it is only a complaint.
  assert.match(said, /a picture really can move/);
});

test('the budget counts movement, so a wall of still shapes is never refused', () => {
  const still = () => layer({ kind: 'shape', start: 0, end: 60 });
  const many = job(Array.from({ length: 200 }, still));
  assert.equal(plan.shapeStepTotal(many, HD), 200);
  assert.equal(errors(many, HD).length, 0);
});

test('a size past the frame limit is refused, not handed to ffmpeg', () => {
  // "--size 50" meant as pixels would otherwise ask for a picture fifty frames wide.
  const m = { video: { width: 1920, height: 1080, duration: 60, fps: 30 }, overlays: [null] };
  assert.equal(errors(job([layer({ w: 50 })]), m).length, 1);
  assert.match(errors(job([layer({ w: 50 })]), m)[0], /fractions of the frame/);
  assert.deepEqual(errors(job([layer({ w: plan.SIZE_MAX })]), m), []);
  assert.equal(errors(job([layer({ kind: 'shape', path: null, w: 0.2, h: 3 })]), m).length, 1);
});

// ---------- what a job may ask for ----------

test('a color nothing can draw is refused when the job is checked, not by ffmpeg mid-export', () => {
  const shape = (color) => job([layer({ kind: 'shape', path: null, color })]);
  assert.match(errors(shape('notacolor'), HD)[0], /not one this knows/);
  assert.match(errors(shape('red@x'), HD)[0], /not one this knows/);
  for (const ok of ['red', 'DarkGreen', '#ff8800', '0xff880080', 'black@0.5', 'white', 'random']) {
    assert.deepEqual(errors(shape(ok), HD), [], ok);
  }
});

test('a layer hanging almost entirely off the frame is noted', () => {
  const m = { ...HD, overlays: [{ width: 384, height: 128, duration: 0, hasAudio: false }] };
  const said = warnings(job([layer({ x: 0.99, y: 0.99, w: 0.2 })]), m).join('\n');
  assert.match(said, /only (under 1|\d+)% of it is inside the frame/);
  assert.deepEqual(warnings(job([layer({ x: 0.1, y: 0.1, w: 0.2 })]), m), []);
});

test('a shape with a tilt, and a picture told to travel, are refused rather than quietly dropped', () => {
  assert.match(errors(job([layer({ kind: 'shape', path: null, rotate: 10 })]), HD)[0], /cannot be tilted/);
  assert.match(errors(job([layer({ to: { x: 0.5 } })]), HD)[0], /only a shape travels/);
});

test('a file of the other kind from the layer is refused, once measured', () => {
  const movie = { width: 320, height: 240, duration: 6, hasAudio: false, moving: true, still: false };
  const photo = { width: 320, height: 240, duration: 0, hasAudio: false, moving: false, still: true };
  const gif = { ...movie, animatedPicture: true };
  const m = (x) => ({ ...HD, overlays: [x] });
  assert.match(errors(job([layer({ kind: 'image' })]), m(movie))[0], /is a video/);
  assert.match(errors(job([layer({ kind: 'video' })]), m(photo))[0], /still picture/);
  assert.deepEqual(errors(job([layer({ kind: 'image' })]), m(gif)), []);
  assert.deepEqual(errors(job([layer({ kind: 'video' })]), m(movie)), []);
});

test('the output check follows the file system: case matters only where the platform keeps it', () => {
  assert.equal(plan.isSafeOutput('/a/CLIP.mp4', ['/a/clip.mp4']), false, 'careful by default');
  assert.equal(plan.isSafeOutput('/a/CLIP.mp4', ['/a/clip.mp4'], { caseBlind: true }), false);
  assert.equal(plan.isSafeOutput('/a/CLIP.mp4', ['/a/clip.mp4'], { caseBlind: false }), true);
  assert.equal(plan.isSafeOutput('/a/clip.mp4', ['/a/clip.mp4'], { caseBlind: false }), false);
});

test('a folder scan skips only what this tool made, not a person\'s own "-overlay" file', () => {
  const folder = ['clip.mp4', 'clip-overlay.mp4', 'clip-overlay 2.mp4', 'brand-overlay.png', 'intro-overlay.mp4', 'intro.mov'];
  assert.equal(plan.isOwnOutput('clip-overlay.mp4', folder), true);
  assert.equal(plan.isOwnOutput('clip-overlay 2.mp4', folder), true);
  assert.equal(plan.isOwnOutput('intro-overlay.mp4', folder), true, 'a result of intro.mov');
  assert.equal(plan.isOwnOutput('brand-overlay.png', folder), false, 'nothing it could have been made from');
  assert.equal(plan.isOwnOutput('clip.mp4', folder), false);
});

// ---------- follow-up: step budget, cost message, preview parity ----------

test('a faded shape is the same count at 10, 30, 120 and 600 seconds: nine, one, nine', () => {
  for (const seconds of [10, 30, 120, 600]) {
    const l = layer({ kind: 'shape', start: 0, end: seconds, animIn: 'fade', animOut: 'fade' });
    assert.equal(plan.shapeStepCount(l, seconds), 19, `${seconds}s`);
  }
});

test('a moving shape with fades stays inside MAX_SHAPE_STEPS at every length, and the job count is true', () => {
  for (const seconds of [1, 2, 10, 30, 60, 120, 600]) {
    for (const fade of [0.35, 1, 1.6, 5]) {
      const l = layer({ kind: 'shape', start: 0, end: seconds, animIn: 'fade', animOut: 'fade', animInSeconds: fade, animOutSeconds: fade, to: { x: 0.5, y: 0.5, w: 0.2, h: 0.1 } });
      const w = plan.overlayWindow(l, seconds);
      const steps = plan.shapeSteps(l, w);
      assert.equal(steps.length <= plan.MAX_SHAPE_STEPS, true, `${seconds}s fade ${fade}: ${steps.length}`);
      assert.equal(plan.shapeStepCount(l, seconds), steps.length);
      assert.equal(plan.shapeStepTotal(job([l]), { video: { ...HD.video, duration: seconds }, overlays: [] }), steps.length);
      for (let i = 1; i < steps.length; i++) assert.equal(steps[i].from, steps[i - 1].to);
    }
  }
  // So the budget allows the 8 long ones it always allowed.
  const l = layer({ kind: 'shape', start: 0, end: 120, animIn: 'fade', animOut: 'fade', to: { x: 0.5 } });
  const eight = job(Array.from({ length: 8 }, () => ({ ...l })));
  assert.equal(errors(eight, { video: { ...HD.video, duration: 120 }, overlays: [] }).length, 0);
});

test('a long fade on a shape gets more steps, and a note when it still cannot be smooth', () => {
  const at = (sec) => layer({ kind: 'shape', start: 0, end: 60, animIn: 'fade', animInSeconds: sec });
  assert.equal(plan.shapeStepCount(at(1), 60) > plan.shapeStepCount(at(0.35), 60), true);
  const one = plan.shapeSteps(at(1.5), plan.overlayWindow(at(1.5), 60));
  assert.equal(one.filter((s) => s.from < 1.5 - 1e-9).length, 36, 'a second and a half is cut at 24 a second');
  const warned = (sec) => plan.validate(job([at(sec)]), HD).filter((p) => p.level === 'warning' && /steps rather than a smooth ramp/.test(p.message));
  assert.equal(warned(1.5).length, 0);
  assert.equal(warned(5).length, 1);
  assert.match(warned(5)[0].message, /^Layer 1 /);
});

test('a slide on a shape moves in the fine steps too', () => {
  const l = layer({ kind: 'shape', start: 0, end: 10, animIn: 'slide', animOut: 'none', slideFrom: 'left', slideBy: 0.2 });
  const w = plan.overlayWindow(l, 10);
  const steps = plan.shapeSteps(l, w);
  assert.equal(steps.length > 1, true);
  assert.equal(steps[0].x < steps[steps.length - 1].x, true);
});

test('the refusal says what costs: faded still shapes are not blamed on movement', () => {
  const faded = () => layer({ kind: 'shape', start: 0, end: 60, animIn: 'fade', animOut: 'fade' });
  const many = job(Array.from({ length: 41 }, faded));
  const said = errors(many, HD).join('\n');
  assert.match(said, /779 separate steps/);
  assert.match(said, /41 that fade or slide/);
  assert.doesNotMatch(said, /that travel/);
  assert.doesNotMatch(said, /Shorten the shapes that move/);
  assert.match(said, /fewer shapes a fade/i);
  const mixed = job([...Array.from({ length: 9 }, () => layer({ kind: 'shape', start: 0, end: 60, to: { x: 0.5 } })), faded()]);
  assert.match(errors(mixed, HD).join('\n'), /9 that travel .* and 1 that fade/);
});

test('the preview of a short clip fades and slides out where the clip ends, as the export does', () => {
  const l = layer({ kind: 'video', start: 0, end: 10, animIn: 'none', animOut: 'fade' });
  const w = plan.overlayWindow(l, 10);
  const at = (t) => plan.previewState(l, w, 4, t).alpha;
  assert.equal(at(3), 1);
  assert.equal(at(3.825) > 0.4 && at(3.825) < 0.6, true, 'half faded at 3.825');
  assert.equal(at(3.99) < 0.1, true);
  assert.equal(at(4.5), 0, 'gone after the clip');
  // Parity with the window the export uses.
  const fill = plan.clipWindow(l, w, 4);
  assert.equal(at(3.7), plan.opacityAt(l, fill, 3.7));
  // A clip that fills its window is unchanged, and a clip with a later start fades at its own end.
  assert.equal(plan.previewState(l, w, 10, 9.825).alpha, plan.opacityAt(l, w, 9.825));
  const late = layer({ kind: 'video', start: 2, end: 12, animIn: 'none', animOut: 'slide', slideFrom: 'left', slideBy: 0.2 });
  const lw = plan.overlayWindow(late, 12);
  assert.equal(plan.previewState(late, lw, 4, 5.9).drift.x < 0, true, 'slides out before 6s, not before 12s');
  assert.equal(plan.previewState(late, lw, 4, 5).drift.x, 0);
});

test('the window paints through previewState, not the bare window', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
  assert.match(src, /plan\.previewState\(/);
  assert.doesNotMatch(src, /plan\.opacityAt\(layer, w, playhead\)/);
});

test('a typed name keeps its dots: only a known extension counts as one', () => {
  assert.equal(plan.nameWithExtension('/o/Dr. Smith interview', 'mp4'), '/o/Dr. Smith interview.mp4');
  assert.equal(plan.nameWithExtension('/o/clip.MOV', 'mp4'), '/o/clip.mp4');
  assert.equal(plan.nameWithExtension('/o/clip.mov', 'mov'), '/o/clip.mov');
  assert.equal(plan.nameWithExtension('/o/a.b.c', 'mkv'), '/o/a.b.c.mkv');
  assert.equal(plan.nameWithExtension('/o/a.v2/talk', 'mp4'), '/o/a.v2/talk.mp4');
  assert.equal(plan.nameWithExtension('/o/holiday.', 'mov'), '/o/holiday.mov');
  assert.equal(plan.nameExtension('Dr. Smith interview'), '');
  assert.equal(plan.nameExtension('/o/x.MKV'), '.mkv');
});

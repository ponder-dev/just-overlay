'use strict';

/*
 * Golden tests for the filter graph.
 *
 *   node test/engine.test.cjs
 *
 * buildComposite is pure, so this needs no ffmpeg, no files and no fixtures.
 * It asserts the exact arguments the app would run, character for character.
 *
 * That exactness is the point. A wrong filter does not throw. It produces a
 * video with the logo an inch too far left, or a layer that pops on at full
 * strength and then fades, or one thing on top of another in the wrong order,
 * and the only way to catch any of that is to look at what was actually asked
 * of ffmpeg. Everything here is a change somebody has to make on purpose and
 * explain.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const engine = require('../src/engine.cjs');
const plan = require('../src/plan.js');

// ---------- fixtures ----------

const VIDEO = '/clips/base.mp4';
const LOGO = '/art/logo.png';
const PIP = '/clips/pip.mp4';

// A minute of 1080p 30fps with sound, which is what most footage is.
const measured = (over = {}) => ({
  video: { width: 1920, height: 1080, duration: 60, fps: 30, hasAudio: true, ...(over.video || {}) },
  overlays: over.overlays || [],
});

// A 400x200 picture, so the proportions are obvious in the numbers.
const picture = { width: 400, height: 200, duration: 0, hasAudio: false };
const clip = { width: 1920, height: 1080, duration: 30, hasAudio: true };

const layer = (over = {}) => ({ ...plan.DEFAULT_OVERLAY, path: LOGO, ...over });

const job = (overlays, over = {}) => ({ video: VIDEO, overlays, ...over });

// The stages of the graph, written out once, so the tests that are about
// something else stay readable.
const BASE = '[0:v]scale=1920:1080,setsar=1,format=yuv420p[base]';

const IMG = (i, src, width) =>
  `[${src}:v]scale=${width}:-1,loop=loop=-1:size=1:start=0,` +
  `fps=30,setpts=N/30/TB,format=yuva420p[ov${i}]`;

const VID = (i, src, dur, start, width) =>
  `[${src}:v]setpts=PTS-STARTPTS,trim=0:${dur},setpts=PTS+${start}/TB,` +
  `scale=${width}:-2,fps=30,format=yuva420p[ov${i}]`;

const OVER = (i, under, over, x, y, eof, from, to) =>
  `[${under}][${over}]overlay=x=${x}:y=${y}:eof_action=${eof}:` +
  `enable='between(t,${from},${to})'[vov${i}]`;

/** The filter graph, split back into its stages so a failure reads. */
const graph = (built) => built.filter.split(';');

function argAfter(built, flag) {
  return built.args[built.args.indexOf(flag) + 1];
}

/** Every -i in the order ffmpeg will number them. */
const inputs = (built) => built.args.filter((a, i, all) => all[i - 1] === '-i');

// ---------- the whole command, once ----------

test('one picture on one video is the whole command', () => {
  const built = engine.buildComposite(
    job([layer({ x: 0.05, y: 0.05, w: 0.2, start: 1, end: 5 })]),
    measured({ overlays: [picture] })
  );

  assert.deepEqual(built.args, [
    '-hide_banner', '-nostats', '-progress', 'pipe:1', '-y',
    '-i', VIDEO,
    '-i', LOGO,
    '-filter_complex', [
      BASE,
      IMG(0, 1, 384),
      OVER(0, 'base', 'ov0', 96, 54, 'repeat', '1.000', '5.000'),
    ].join(';'),
    '-map', '[vov0]',
    '-map', '0:a:0', '-c:a', 'copy',
    '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    '-t', '60.000',
  ]);
  assert.equal(built.durationSec, 60);
});

test('--lossless swaps the quality for quantiser 0, and changes nothing else', () => {
  // An intermediate for the next tool (CONTRACT.md section 6): the same
  // encoder, pixel format, container and sound, only the quantiser differs.
  const m = measured({ overlays: [picture] });
  const normal = engine.buildComposite(job([layer()]), m);
  const lossless = engine.buildComposite(job([layer()]), m, { lossless: true });
  assert.equal(argAfter(lossless, '-qp'), '0');
  assert.ok(!lossless.args.includes('-crf'));
  const without = (args, flag) => args.filter((a, i, all) => a !== flag && all[i - 1] !== flag);
  assert.deepEqual(without(lossless.args, '-qp'), without(normal.args, '-crf'));
  assert.equal(argAfter(lossless, '-pix_fmt'), 'yuv420p');
  assert.equal(argAfter(lossless, '-c:a'), 'copy');
});

test('the sound underneath is copied, never re-encoded for no reason', () => {
  const m = measured({ overlays: [picture] });
  const copied = engine.buildComposite(job([layer()]), m).args.join(' ');
  assert.ok(copied.includes('-map 0:a:0 -c:a copy'));

  const aac = engine.buildComposite(job([layer()]), m, { audio: 'aac' });
  assert.equal(argAfter(aac, '-c:a'), 'aac');
  assert.equal(argAfter(aac, '-b:a'), '256k');

  const silent = engine.buildComposite(job([layer()]), measured({ video: { hasAudio: false }, overlays: [picture] }));
  assert.ok(silent.args.includes('-an'), 'a video with no sound gets none, not an empty track');
  assert.ok(!silent.args.includes('0:a:0'));
});

// ---------- stacking ----------

test('layers composite in array order, so the last one is on top', () => {
  const built = engine.buildComposite(
    job([
      layer({ path: '/art/back.png', w: 0.5, start: 0, end: 10 }),
      layer({ path: '/art/middle.png', w: 0.5, start: 0, end: 10 }),
      layer({ path: '/art/front.png', w: 0.5, start: 0, end: 10 }),
    ]),
    measured({ overlays: [picture, picture, picture] })
  );

  /*
   * Each layer draws onto the result of the one before it. That chain, and
   * nothing else, is the stacking order: there is no z field anywhere in this
   * tool, so there is nothing that can fall out of step with the order things
   * are actually drawn in.
   */
  assert.deepEqual(graph(built), [
    BASE,
    IMG(0, 1, 960), OVER(0, 'base', 'ov0', 192, 108, 'repeat', '0.000', '10.000'),
    IMG(1, 2, 960), OVER(1, 'vov0', 'ov1', 192, 108, 'repeat', '0.000', '10.000'),
    IMG(2, 3, 960), OVER(2, 'vov1', 'ov2', 192, 108, 'repeat', '0.000', '10.000'),
  ]);

  assert.deepEqual(inputs(built), [VIDEO, '/art/back.png', '/art/middle.png', '/art/front.png']);
  assert.equal(argAfter(built, '-map'), '[vov2]', 'and the top layer is what gets written out');
});

test('reordering the array is the whole of reordering the stack', () => {
  const back = layer({ path: '/art/back.png', x: 0, y: 0, w: 0.5, start: 0, end: 10 });
  const front = layer({ path: '/art/front.png', x: 0.5, y: 0.5, w: 0.25, start: 0, end: 10 });
  const m = measured({ overlays: [picture, picture] });

  const before = engine.buildComposite(job([back, front]), m);
  const after = engine.buildComposite(job(plan.moveOverlay([back, front], 1, 0)), m);

  assert.deepEqual(inputs(before), [VIDEO, '/art/back.png', '/art/front.png']);
  assert.deepEqual(inputs(after), [VIDEO, '/art/front.png', '/art/back.png']);

  // The big one is drawn first before, and second after, which is the whole
  // difference between a logo on a backdrop and a backdrop over a logo.
  assert.match(before.filter, /\[base\]\[ov0\]overlay=x=0:y=0/);
  assert.match(after.filter, /\[base\]\[ov0\]overlay=x=960:y=540/);
});

// ---------- what is inside a layer ----------

test('a still is looped into a real stream so it can be faded and held', () => {
  /*
   * One frame is not a stream: it reaches its own end immediately, which is not
   * something that can be faded or kept on screen for ten seconds. loop turns
   * it endless, and from there a photograph behaves exactly like a clip.
   */
  const built = engine.buildComposite(job([layer({ w: 0.2, start: 0, end: 10 })]), measured({ overlays: [picture] }));
  assert.equal(graph(built)[1], IMG(0, 1, 384));
  assert.match(built.filter, /eof_action=repeat/);
});

test('a layer that is a video is trimmed and shifted to where it should appear', () => {
  const built = engine.buildComposite(
    job([layer({ kind: 'video', path: PIP, x: 0.5, y: 0.5, w: 0.4, start: 2, end: 12 })]),
    measured({ overlays: [clip] })
  );

  assert.deepEqual(graph(built), [
    BASE,
    VID(0, 1, '10.000', '2.000', 768),
    OVER(0, 'base', 'ov0', 960, 540, 'pass', '2.000', '12.000'),
  ]);

  // eof_action=pass, so a clip that runs out early lets the picture underneath
  // through rather than freezing on its last frame.
  assert.match(built.filter, /eof_action=pass/);
});

test('the sound inside a video layer is never mapped, so nothing is silently mixed', () => {
  /*
   * A second input carrying audio is right there in the graph, and the only
   * thing that stops it reaching the file is that nothing maps it. Worth
   * asserting rather than assuming: mixing it in would be an opinion about
   * sound, which is a job with its own tool.
   */
  const built = engine.buildComposite(
    job([layer({ kind: 'video', path: PIP, start: 0, end: 10 })]),
    measured({ overlays: [clip] })
  );
  const maps = built.args.filter((a, i, all) => all[i - 1] === '-map');
  assert.deepEqual(maps, ['[vov0]', '0:a:0'], 'the picture, and the sound from input 0 only');
  assert.ok(!built.filter.includes(':a]'), 'and no audio stage in the graph at all');
});

// ---------- size and rotation ----------

test('a width in fractions becomes an even number of pixels', () => {
  const m = measured({ overlays: [picture] });
  const widthOf = (w) => {
    const built = engine.buildComposite(job([layer({ w })]), m);
    return Number(/scale=(\d+):-1/.exec(built.filter)[1]);
  };
  assert.equal(widthOf(0.25), 480);
  assert.equal(widthOf(0.5), 960);
  // 0.1001 of 1920 is 192.19, and an odd scaled width fringes on some decoders.
  assert.equal(widthOf(0.1001), 192);
});

test('a tilt is written in radians, with transparent corners and room to turn in', () => {
  const built = engine.buildComposite(
    job([layer({ w: 0.2, rotate: -3, start: 0, end: 10 })]),
    measured({ overlays: [picture] })
  );

  assert.deepEqual(graph(built), [
    BASE,
    IMG(0, 1, 384),
    '[ov0]rotate=-0.05236:c=none:ow=rotw(-0.05236):oh=roth(-0.05236)[ovr0]',
    OVER(0, 'base', 'ovr0', 192, 108, 'repeat', '0.000', '10.000'),
  ]);
});

test('a tilt too small to see is left out of the graph entirely', () => {
  const built = engine.buildComposite(job([layer({ rotate: 0.05 })]), measured({ overlays: [picture] }));
  assert.ok(!built.filter.includes('rotate='));
});

// ---------- placement ----------

test('the corners and the centre land where a person would point at', () => {
  const m = measured({ overlays: [picture] });
  const at = (x, y) => {
    const built = engine.buildComposite(job([layer({ x, y, w: 0.1 })]), m);
    const [, px, py] = /overlay=x=(-?\d+):y=(-?\d+)/.exec(built.filter);
    return [Number(px), Number(py)];
  };

  assert.deepEqual(at(0, 0), [0, 0]);
  assert.deepEqual(at(1, 0), [1920, 0]);
  assert.deepEqual(at(0, 1), [0, 1080]);
  assert.deepEqual(at(1, 1), [1920, 1080]);
  assert.deepEqual(at(0.5, 0.5), [960, 540]);
});

test('the same job at two output sizes puts everything in the same relative place', () => {
  /*
   * The reason position is held as a fraction of the frame at all. A job that
   * looks right on 1080p footage has to look the same on 4K footage, or a
   * person who changes camera finds every logo they ever placed has moved.
   */
  const j = job([layer({ x: 0.25, y: 0.25, w: 0.5, start: 0, end: 10 })]);
  const read = (m) => {
    const built = engine.buildComposite(j, m);
    const [, w] = /scale=(\d+):-1/.exec(built.filter);
    const [, x, y] = /overlay=x=(\d+):y=(\d+)/.exec(built.filter);
    const [, fw, fh] = /scale=(\d+):(\d+),setsar=1/.exec(built.filter);
    return { w: Number(w), x: Number(x), y: Number(y), fw: Number(fw), fh: Number(fh) };
  };

  const hd = read(measured({ overlays: [picture] }));
  const uhd = read(measured({ video: { width: 3840, height: 2160 }, overlays: [picture] }));

  assert.deepEqual(hd, { w: 960, x: 480, y: 270, fw: 1920, fh: 1080 });
  assert.deepEqual(uhd, { w: 1920, x: 960, y: 540, fw: 3840, fh: 2160 });

  // The same fractions of two different frames, exactly.
  assert.equal(hd.x / hd.fw, uhd.x / uhd.fw);
  assert.equal(hd.y / hd.fh, uhd.y / uhd.fh);
  assert.equal(hd.w / hd.fw, uhd.w / uhd.fw);
});

// ---------- arriving and leaving ----------

test('nothing asked for means no fade filter at all, not a fade of zero', () => {
  const built = engine.buildComposite(job([layer({ start: 1, end: 5 })]), measured({ overlays: [picture] }));
  assert.equal(graph(built).length, 3);
  assert.ok(!built.filter.includes('fade='));
});

test('a fade in and a fade out are one stage, in output time', () => {
  const built = engine.buildComposite(
    job([layer({ w: 0.2, start: 1, end: 5, animIn: 'fade', animOut: 'fade' })]),
    measured({ overlays: [picture] })
  );

  assert.deepEqual(graph(built), [
    BASE,
    IMG(0, 1, 384),
    '[ov0]fade=t=in:st=1.000:d=0.350:alpha=1,fade=t=out:st=4.650:d=0.350:alpha=1[ova0]',
    OVER(0, 'base', 'ova0', 192, 108, 'repeat', '1.000', '5.000'),
  ]);
});

test('either end can fade on its own', () => {
  const m = measured({ overlays: [picture] });
  const onlyIn = engine.buildComposite(job([layer({ start: 1, end: 5, animIn: 'fade' })]), m);
  const onlyOut = engine.buildComposite(job([layer({ start: 1, end: 5, animOut: 'fade' })]), m);

  assert.match(onlyIn.filter, /fade=t=in:st=1\.000:d=0\.350:alpha=1\[ova0\]/);
  assert.ok(!onlyIn.filter.includes('t=out'));
  assert.match(onlyOut.filter, /fade=t=out:st=4\.650:d=0\.350:alpha=1\[ova0\]/);
  assert.ok(!onlyOut.filter.includes('t=in'));
});

test('the enable window and the fade windows agree, exactly', () => {
  /*
   * The one that matters most. A layer is only drawn while enable says so, and
   * it only fades while fade says so. If the two disagree by even a rounding,
   * the layer appears at full strength and then starts fading, or fades to
   * nothing and then hangs about invisible, and both read as a fault in the
   * video rather than in the settings.
   *
   * The app this came from wrote its trims to three decimal places and its
   * enable windows to two, which is up to 10ms of exactly this disagreement.
   */
  for (const [start, end] of [[0, 60], [1, 5], [0.125, 3.875], [2, 2.4], [59, 60]]) {
    const built = engine.buildComposite(
      job([layer({ start, end, animIn: 'fade', animOut: 'fade' })]),
      measured({ overlays: [picture] })
    );

    const window = /enable='between\(t,([\d.]+),([\d.]+)\)'/.exec(built.filter);
    const fadeIn = /fade=t=in:st=([\d.]+):d=([\d.]+)/.exec(built.filter);
    const fadeOut = /fade=t=out:st=([\d.]+):d=([\d.]+)/.exec(built.filter);

    assert.equal(fadeIn[1], window[1], `${start} to ${end}: the fade in starts when the layer does`);
    assert.equal(
      (Number(fadeOut[1]) + Number(fadeOut[2])).toFixed(3), window[2],
      `${start} to ${end}: the fade out finishes when the layer does`
    );
    // And neither fade runs past the middle, so they cannot overlap.
    assert.ok(Number(fadeIn[1]) + Number(fadeIn[2]) <= Number(fadeOut[1]) + 1e-9);
  }
});

test('a slide writes a position expression, and only on the axis it moves along', () => {
  const built = engine.buildComposite(
    job([layer({ x: 0.1, y: 0.5, w: 0.2, start: 1, end: 5, animIn: 'slide', animOut: 'slide', slideFrom: 'below' })]),
    measured({ overlays: [picture] })
  );

  // 0.06 of 1080 is 65 pixels: punctuation, not a journey.
  assert.deepEqual(graph(built), [
    BASE,
    IMG(0, 1, 384),
    '[ov0]fade=t=in:st=1.000:d=0.350:alpha=1,fade=t=out:st=4.650:d=0.350:alpha=1[ova0]',
    OVER(0, 'base', 'ova0', 192,
      "'if(gt(t,4.650),540+65*((t-4.650)/0.350),if(lt(t,1.350),540+65*(1-(t-1.000)/0.350),540))'",
      'repeat', '1.000', '5.000'),
  ]);

  // x is a plain number, because nothing moves it. An expression that always
  // answers 192 would be the same picture and a worse graph to read.
  assert.match(built.filter, /overlay=x=192:y='/);
});

test('a slide from the side moves x and leaves y alone', () => {
  const built = engine.buildComposite(
    job([layer({ x: 0.1, y: 0.5, start: 1, end: 5, animIn: 'slide', slideFrom: 'right' })]),
    measured({ overlays: [picture] })
  );
  // 0.06 of 1920 is 115 pixels, and positive, because it comes from the right.
  assert.match(built.filter, /overlay=x='if\(lt\(t,1\.350\),192\+115\*\(1-\(t-1\.000\)\/0\.350\)\,192\)':y=540:/);
});

test('a slide fades as well, because a hard edge appearing out of nothing reads as a glitch', () => {
  const built = engine.buildComposite(
    job([layer({ start: 1, end: 5, animIn: 'slide' })]),
    measured({ overlays: [picture] })
  );
  assert.match(built.filter, /fade=t=in:st=1\.000/);
});

test('a layer held below full strength fades up to that, not to full and then down', () => {
  const built = engine.buildComposite(
    job([layer({ start: 1, end: 5, animIn: 'fade', opacity: 0.8 })]),
    measured({ overlays: [picture] })
  );
  // colorchannelmixer after the fade, so the ceiling is applied to the ramp.
  assert.match(built.filter, /fade=t=in:st=1\.000:d=0\.350:alpha=1,colorchannelmixer=aa=0\.800\[ova0\]/);
});

test('full strength writes no opacity stage at all', () => {
  const built = engine.buildComposite(job([layer({ opacity: 1 })]), measured({ overlays: [picture] }));
  assert.ok(!built.filter.includes('colorchannelmixer'));
});

// ---------- awkward paths ----------

test('an awkward asset path is passed straight to ffmpeg and never reaches the filter graph', () => {
  /*
   * The strongest available answer to the awkward path problem, and it is
   * deliberate rather than luck: every file this tool reads arrives as an -i
   * argument, which is handed to the process directly and never parsed by
   * lavfi. Spaces, a colon, an apostrophe and a comma all survive untouched
   * because nothing touches them.
   *
   * The app this came from copied its awkward files to a temp folder under a
   * name it knew was safe, which works right up until the folder with the
   * awkward name is the one it cannot avoid.
   */
  const awkward = "/tmp/Photos/Holiday: O'Brien's, 2019/logo (final).png";
  const built = engine.buildComposite(
    job([layer({ path: awkward, start: 0, end: 5 })]),
    measured({ overlays: [picture] })
  );

  assert.deepEqual(inputs(built), [VIDEO, awkward], 'verbatim, byte for byte');
  assert.ok(!built.filter.includes('logo'), 'and nowhere in the graph to need escaping');
  assert.ok(!built.filter.includes(':'.repeat(1) + ' '), 'the graph has no path in it at all');
});

test('a value that does reach a filter option is escaped for both of lavfi passes', () => {
  // A color is typed by a person and does end up inside a filter argument, so
  // it goes through the escaping a sibling app checked against real ffmpeg.
  assert.equal(engine.escapeFilterValue("a:b"), 'a\\\\:b');
  assert.equal(engine.escapeFilterValue("O'Brien"), "O\\\\\\'Brien");
  assert.equal(engine.escapeFilterValue('a,b;c[d]'), 'a\\,b\\;c\\[d\\]');
});

// ---------- shapes ----------

test('a shape that sits still is one drawn box, straight onto the picture', () => {
  const built = engine.buildComposite(
    job([layer({ kind: 'shape', path: null, x: 0, y: 0.8, w: 1, h: 0.2, color: 'black', opacity: 0.5, start: 0, end: 60 })]),
    measured({ overlays: [null] })
  );

  assert.deepEqual(graph(built), [
    BASE,
    "[base]drawbox=x=0:y=864:w=1920:h=216:color=black@0.500:t=fill:enable='between(t,0.000,60.000)'[vov0]",
  ]);
  // No input of its own: a shape is drawn, not read.
  assert.deepEqual(inputs(built), [VIDEO]);
});

test('a shape can be drawn as an outline rather than filled', () => {
  const built = engine.buildComposite(
    job([layer({ kind: 'shape', path: null, x: 0.1, y: 0.1, w: 0.2, h: 0.2, outline: 4, start: 0, end: 5 })]),
    measured({ overlays: [null] })
  );
  assert.match(built.filter, /color=white@1\.000:t=4:/);
});

test('a moving shape is many gated boxes, because drawbox will not animate', () => {
  /*
   * The technique worth keeping from the app this came from, generalised.
   *
   * drawbox works its geometry out once, when the graph is built, so an
   * expression in x, y, w or h that mentions t is frozen at whatever t was
   * then: the obvious way to animate a box does nothing at all, and does it
   * silently. enable is the one option evaluated per frame. So the window is
   * cut into steps, each step gets its own box with its own fixed geometry,
   * and the gating does the animating.
   *
   * It is the only thing that works and it is expensive. Every step is a
   * filter node, capped at 96, and the original drew two boxes per step, a
   * progress bar and the marker riding on the end of it, which is 192 nodes
   * for one element on screen. An accent, not a habit.
   */
  const built = engine.buildComposite(
    job([layer({
      kind: 'shape', path: null,
      x: 0.1, y: 0.9, w: 0.1, h: 0.02, color: 'white', start: 0, end: 1,
      to: { x: 0.1, y: 0.9, w: 0.8, h: 0.02 },
    })]),
    measured({ overlays: [null] })
  );

  const stages = graph(built);
  assert.equal(stages.length, 9, 'the base, and one second at eight steps a second');

  // Sampled at the middle of each step rather than at its leading edge, which
  // halves the worst error for nothing: 0.1 to 0.8 across eight steps puts the
  // first box a sixteenth of the way along rather than at the very start.
  assert.equal(stages[1],
    "[base]drawbox=x=192:y=972:w=276:h=22:color=white@1.000:t=fill:enable='gte(t,0.000)*lt(t,0.125)'[vsh0_0]");
  assert.equal(stages[8],
    "[vsh0_6]drawbox=x=192:y=972:w=1452:h=22:color=white@1.000:t=fill:enable='between(t,0.875,1.000)'[vsh0_7]");

  // The gates tile the window with no gap, so the shape never blinks out
  // between two steps.
  const gates = [...built.filter.matchAll(/(?:between\(t,([\d.]+),([\d.]+)\)|gte\(t,([\d.]+)\)\*lt\(t,([\d.]+)\))/g)]
    .map((g) => [g[1] || g[3], g[2] || g[4]]);
  assert.equal(gates[0][0], '0.000');
  assert.equal(gates[gates.length - 1][1], '1.000');
  for (let i = 1; i < gates.length; i++) assert.equal(gates[i][0], gates[i - 1][1]);

  // Half-open: only the last step is inclusive of its end, so no frame sits in
  // two boxes at once.
  assert.equal((built.filter.match(/between\(t,/g) || []).length, 1);
  assert.equal((built.filter.match(/gte\(t,/g) || []).length, 7);

  // Each box is wider than the one before it, which is the animation.
  const widths = [...built.filter.matchAll(/drawbox=x=\d+:y=\d+:w=(\d+)/g)].map((w) => Number(w[1]));
  assert.deepEqual(widths, [...widths].sort((a, b) => a - b));
  assert.equal(new Set(widths).size, widths.length, 'and no two steps are the same');
});

test('a long moving shape is capped rather than building a graph nothing can parse', () => {
  const built = engine.buildComposite(
    job([layer({ kind: 'shape', path: null, w: 0.1, h: 0.1, start: 0, end: 60, to: { w: 0.9 } })]),
    measured({ overlays: [null] })
  );
  const boxes = built.filter.split(';').filter((s) => s.includes('drawbox'));
  assert.equal(boxes.length, plan.MAX_SHAPE_STEPS);
});

test('a shape fades by stepping its opacity, since a color is not an expression either', () => {
  const built = engine.buildComposite(
    job([layer({ kind: 'shape', path: null, w: 0.2, h: 0.2, start: 0, end: 2, animIn: 'fade', animOut: 'fade' })]),
    measured({ overlays: [null] })
  );
  const alphas = [...built.filter.matchAll(/@([\d.]+):t=fill/g)].map((a) => Number(a[1]));
  assert.ok(alphas[0] < 0.1, 'faint at the start');
  assert.ok(alphas.includes(1), 'full in the middle');
  assert.ok(alphas[alphas.length - 1] < 0.1, 'and faint again at the end');
  assert.ok(alphas.length < 25, 'a fade alone is a handful of steps, not ninety-six');
});

test('a fade on a two minute shape still ramps from nothing, in the graph itself', () => {
  const built = engine.buildComposite(
    job([layer({ kind: 'shape', path: null, w: 0.2, h: 0.2, start: 0, end: 120, animIn: 'fade', animOut: 'fade' })]),
    measured({ video: { duration: 120 }, overlays: [null] })
  );
  const alphas = [...built.filter.matchAll(/@([\d.]+):t=fill/g)].map((a) => Number(a[1]));
  assert.ok(alphas[0] > 0 && alphas[0] < 0.1, `first alpha ${alphas[0]}`);
  assert.ok(alphas[alphas.length - 1] < 0.1);
  assert.ok(alphas.some((a) => a === 1));
});

test('a clip shorter than its window fades out where the clip ends, not where the window does', () => {
  const built = engine.buildComposite(
    job([layer({ kind: 'video', path: PIP, w: 0.3, start: 0, animIn: 'none', animOut: 'fade' })]),
    measured({ overlays: [{ ...clip, duration: 6 }] })
  );
  // The window is the whole minute; the clip is six seconds. The fade-out
  // starts at 5.650, not at 59.650.
  assert.match(built.filter, /fade=t=out:st=5\.650:d=0\.350:alpha=1/);
});

test('a clip that fills its window still fades out at the end of the window', () => {
  const built = engine.buildComposite(
    job([layer({ kind: 'video', path: PIP, w: 0.3, start: 0, end: 20, animOut: 'fade' })]),
    measured({ overlays: [clip] })
  );
  assert.match(built.filter, /fade=t=out:st=19\.650:d=0\.350:alpha=1/);
});

test('the sound is retried as aac only when the container says it cannot hold it', () => {
  const re = engine.AUDIO_COPY_FAILURE;
  assert.ok(re.test('[mp4 @ 0x1] Could not find tag for codec pcm_s16le in stream #1, codec not currently supported in container'));
  assert.ok(re.test('Tag 0x6f707573 incompatible with output codec id 86076'));
  assert.equal(re.test('Cannot find color \'notacolor\''), false);
  assert.equal(re.test('Error opening output file: No space left on device (audio.mp4)'), false);
  assert.equal(re.test('Could not write header for output file #0'), false);
});

test('shapes and pictures stack together in one order', () => {
  const built = engine.buildComposite(
    job([
      layer({ kind: 'shape', path: null, x: 0, y: 0.8, w: 1, h: 0.2, color: 'black', start: 0, end: 10 }),
      layer({ path: LOGO, x: 0.05, y: 0.85, w: 0.1, start: 0, end: 10 }),
    ]),
    measured({ overlays: [null, picture] })
  );

  const stages = graph(built);
  assert.match(stages[1], /^\[base\]drawbox/, 'the bar is drawn onto the picture');
  assert.match(stages[3], /^\[vov0\]\[ov1\]overlay/, 'and the logo onto the bar');
  assert.deepEqual(inputs(built), [VIDEO, LOGO], 'the shape takes no input, so the logo is input 1');
});

// ---------- refusals ----------

test('it refuses to build a graph it cannot honestly build', () => {
  assert.throws(() => engine.buildComposite({ overlays: [layer()] }, measured()), /no video/);
  assert.throws(() => engine.buildComposite(job([]), measured()), /nothing to put on top/);
  assert.throws(() => engine.buildComposite(job([layer()]), {}), /has not been measured/);
  assert.throws(() => engine.buildComposite(job([layer()]), measured({ video: { duration: 0 } })), /has not been measured/);
  assert.throws(() => engine.buildComposite(job([layer({ path: null })]), measured({ overlays: [null] })), /no file behind it/);
  assert.throws(() => engine.buildComposite(job([layer()]), measured({ overlays: [picture] }), { audio: 'flac' }), /Unknown audio mode/);
});

test('an unmeasured video is refused rather than guessed at', () => {
  /*
   * Every layer is placed against the length of the video. Guessing a length
   * would put a watermark on the first ten seconds of a two minute film, and
   * nobody would find out until they watched it.
   */
  assert.throws(() => engine.buildComposite(job([layer()]), {}), /nowhere to put anything/);
});

// ---------- the length of the finished file ----------

test('the finished file is as long as the video underneath', () => {
  const built = engine.buildComposite(
    job([layer({ start: 0, end: 3 })]),
    measured({ video: { duration: 42.5 }, overlays: [picture] })
  );
  // A looped still has no end of its own, so something has to say when to stop.
  assert.equal(argAfter(built, '-t'), '42.500');
  assert.equal(built.durationSec, 42.5);
});

// ---------- the budget, asserted where the graph is actually built ----------

test('the engine refuses a job that would blow the shape budget', () => {
  /*
   * The same cap validate() carries, asserted again here, because a check that
   * only lives in the decision layer stops happening the day something calls
   * the engine directly. ffmpeg does not reject a graph for being long: it
   * accepts it and then spends the time building it, which reads as the app
   * having stopped rather than as a refusal.
   */
  const moving = () => layer({ kind: 'shape', start: 0, end: 60, to: { x: 0.5 } });
  const overBudget = job(Array.from({ length: 9 }, moving));
  assert.throws(
    () => engine.buildComposite(overBudget, measured({ overlays: Array(9).fill(null) })),
    /864 separate steps/);

  // Eight of them is 768, which is exactly the budget and is allowed through.
  const atBudget = job(Array.from({ length: 8 }, moving));
  const built = engine.buildComposite(atBudget, measured({ overlays: Array(8).fill(null) }));
  assert.equal((built.filter.match(/drawbox=/g) || []).length, plan.MAX_TOTAL_SHAPE_STEPS);
});

test('a shape color that carries its own strength is folded into one @', () => {
  // drawbox takes a single @, and "red@0.5@1.000" stopped the whole export.
  const shape = layer({ kind: 'shape', color: 'red@0.5', path: null, w: 0.1, h: 0.1 });
  const built = engine.buildComposite(job([shape]), measured({ overlays: [null] }));
  assert.match(built.filter, /color=red@0\.500:/);
  assert.doesNotMatch(built.filter, /@[\d.]+@/);
});

// ---------- the file underneath has to be a video ----------

test('a still or a sound file is refused as the video underneath, a JPEG and a PNG alike', async () => {
  const { spawnSync } = require('node:child_process');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  if (spawnSync('ffmpeg', ['-version']).status !== 0) return;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'justoverlay-still-'));
  const make = (name, args) => {
    const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args, path.join(dir, name)]);
    assert.equal(r.status, 0, String(r.stderr));
    return path.join(dir, name);
  };
  const colour = ['-f', 'lavfi', '-i', 'color=c=red:s=160x90:d=1:r=10', '-frames:v', '1'];
  const jpg = make('photo.jpg', colour);
  const png = make('logo.png', colour);
  const mp3 = make('music.mp3', ['-f', 'lavfi', '-i', 'sine=d=1']);
  const art = make('album.mp3', ['-f', 'lavfi', '-i', 'sine=d=1', '-i', jpg, '-map', '0', '-map', '1', '-c:a', 'libmp3lame', '-c:v', 'mjpeg', '-disposition:v', 'attached_pic']);
  const mp4 = make('real.mp4', ['-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=1:r=10', '-pix_fmt', 'yuv420p']);

  try {
    for (const bad of [jpg, png, mp3, art]) {
      await assert.rejects(
        engine.probe('ffprobe', { video: bad, overlays: [] }),
        (err) => err.code === 'not-a-video' && /has to be a video/.test(err.message)
          && (bad === art ? /sound file with a picture attached/.test(err.message) && !/still picture/.test(err.message)
            : bad === mp3 ? /no picture in it/.test(err.message)
              : /still picture/.test(err.message)),
        path.basename(bad));
    }
    const ok = await engine.probe('ffprobe', { video: mp4, overlays: [{ kind: 'image', path: png }] });
    assert.equal(ok.video.width, 160);
    assert.equal(ok.overlays.length, 1, 'a picture is still fine on top');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a folder that will not take a file is named in plain words before ffmpeg starts', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  if (process.platform === 'win32' || (process.getuid && process.getuid() === 0)) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'justoverlay-ro-'));
  fs.chmodSync(dir, 0o555);
  try {
    await assert.rejects(
      engine.composite('ffmpeg-that-is-never-run', job([layer({ kind: 'shape', path: null, w: 0.2, h: 0.2 })]),
        measured({ overlays: [null] }), { out: path.join(dir, 'x.mp4') }),
      (err) => /Nothing can be saved in .*permission/.test(err.message) && !/\.part/.test(err.message));
  } finally {
    fs.chmodSync(dir, 0o755);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a TIFF laid on top is read as a picture', async () => {
  const { spawnSync } = require('node:child_process');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  if (spawnSync('ffmpeg', ['-version']).status !== 0) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'justoverlay-tiff-'));
  try {
    const tif = path.join(dir, 'l.tiff');
    const mp4 = path.join(dir, 'b.mp4');
    assert.equal(spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=64x64', '-frames:v', '1', tif]).status, 0);
    assert.equal(spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=1:r=10', '-pix_fmt', 'yuv420p', mp4]).status, 0);
    const m = await engine.probe('ffprobe', { video: mp4, overlays: [{ kind: 'image', path: tif }] });
    assert.equal(m.overlays[0].width, 64);
    assert.equal(m.overlays[0].still, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the shapes refusal in the engine names what costs', () => {
  const faded = () => layer({ kind: 'shape', path: null, w: 0.1, h: 0.1, start: 0, end: 60, animIn: 'fade', animOut: 'fade' });
  const jobs = job(Array.from({ length: 41 }, faded));
  assert.throws(
    () => engine.buildComposite(jobs, measured({ overlays: Array.from({ length: 41 }, () => null) })),
    (err) => /41 that fade or slide/.test(err.message) && !/Shorten the shapes that move/.test(err.message));
});

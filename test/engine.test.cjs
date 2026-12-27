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
// With a layer that comes or goes, the frames of a still recording are filled in.
const TIMED = '[0:v]fps=30,scale=1920:1080,setsar=1,format=yuv420p[base]';

// A shape: how strong it is, drawn on a sheet cut from the video, becomes the
// see-through part of a flat sheet of its color, which is laid on.
const SHAPE = (i, under, { color = 'white', crop, draw, at, from, to }) => [
  `[${under}]split[under${i}][cut${i}]`,
  `[cut${i}]crop=${crop},split[blank${i}][bed${i}]`,
  `[blank${i}]lutyuv=y=16,${draw},lutyuv=y='(val-16)*255/219+0.5',extractplanes=y[sha${i}]`,
  `color=c=${color}:s=${crop.split(':').slice(0, 2).join('x')},trim=end_frame=1,format=rgb24,` +
  `scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=colorspace=unknown:range=tv[flat${i}]`,
  `[bed${i}][flat${i}]overlay=eof_action=repeat[shc${i}]`,
  `[shc${i}][sha${i}]alphamerge[sh${i}]`,
  `[under${i}][sh${i}]overlay=x=${at[0]}:y=${at[1]}:eof_action=repeat:enable='between(t,${from},${to})'[vov${i}]`,
];

/** How strong each drawn box of a shape is, 0 to 1. */
const strengths = (built) => [...built.filter.matchAll(/color=0x([0-9a-f]{2})\1\1:t=/g)].map((m) => parseInt(m[1], 16) / 255);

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
      TIMED,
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
    TIMED,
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
    TIMED,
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
    TIMED,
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
    TIMED,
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
    TIMED,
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

test('a shape that sits still is one drawn box, laid on as a sheet of its color', () => {
  const built = engine.buildComposite(
    job([layer({ kind: 'shape', path: null, x: 0, y: 0.8, w: 1, h: 0.2, color: 'black', opacity: 0.5, start: 0, end: 60 })]),
    measured({ overlays: [null] })
  );

  assert.deepEqual(graph(built), [
    BASE,
    ...SHAPE(0, 'base', {
      color: 'black', crop: '1920:216:0:864', at: [0, 864], from: '0.000', to: '60.000',
      draw: "drawbox=x=0:y=0:w=1920:h=216:color=0x808080:t=fill:enable='between(t,0.000,60.000)'",
    }),
  ]);
  // No input of its own: a shape is drawn, not read.
  assert.deepEqual(inputs(built), [VIDEO]);
});

test('a shape can be drawn as an outline rather than filled', () => {
  const built = engine.buildComposite(
    job([layer({ kind: 'shape', path: null, x: 0.1, y: 0.1, w: 0.2, h: 0.2, outline: 4, start: 0, end: 5 })]),
    measured({ overlays: [null] })
  );
  assert.match(built.filter, /color=0xffffff:t=4:/);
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

  assert.equal(graph(built).length, 8, 'the base, and the seven stages one shape takes');
  const drawn = built.filter.match(/drawbox=[^']*'[^']*'/g);
  assert.equal(drawn.length, 8, 'one second at eight steps a second');

  // Sampled at the middle of each step rather than at its leading edge, which
  // halves the worst error for nothing: 0.1 to 0.8 across eight steps puts the
  // first box a sixteenth of the way along rather than at the very start. The
  // sheet is as wide as the widest box, and starts where the boxes do.
  assert.match(built.filter, /crop=1452:22:192:972,/);
  assert.equal(drawn[0], "drawbox=x=0:y=0:w=276:h=22:color=0xffffff:t=fill:enable='gte(t,0.000)*lt(t,0.125)'");
  assert.equal(drawn[7], "drawbox=x=0:y=0:w=1452:h=22:color=0xffffff:t=fill:enable='between(t,0.875,1.000)'");

  // The gates tile the window with no gap, so the shape never blinks out
  // between two steps.
  const gates = [...drawn.join(',').matchAll(/(?:between\(t,([\d.]+),([\d.]+)\)|gte\(t,([\d.]+)\)\*lt\(t,([\d.]+)\))/g)]
    .map((g) => [g[1] || g[3], g[2] || g[4]]);
  assert.equal(gates[0][0], '0.000');
  assert.equal(gates[gates.length - 1][1], '1.000');
  for (let i = 1; i < gates.length; i++) assert.equal(gates[i][0], gates[i - 1][1]);

  // Half-open: only the last step is inclusive of its end, so no frame sits in
  // two boxes at once.
  assert.equal((drawn.join(',').match(/between\(t,/g) || []).length, 1);
  assert.equal((drawn.join(',').match(/gte\(t,/g) || []).length, 7);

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
  const boxes = built.filter.match(/drawbox=/g);
  assert.equal(boxes.length, plan.MAX_SHAPE_STEPS);
});

test('a shape fades by stepping its opacity, since a color is not an expression either', () => {
  const built = engine.buildComposite(
    job([layer({ kind: 'shape', path: null, w: 0.2, h: 0.2, start: 0, end: 2, animIn: 'fade', animOut: 'fade' })]),
    measured({ overlays: [null] })
  );
  const alphas = strengths(built);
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
  const alphas = strengths(built);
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
  assert.match(stages[7], /^\[under0\]\[sh0\]overlay/, 'the bar is laid onto the picture');
  assert.match(stages[9], /^\[vov0\]\[ov1\]overlay/, 'and the logo onto the bar');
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
  // ffmpeg takes a single @, and "red@0.5@1.000" stopped the whole export. The
  // strength goes to the see-through sheet and the name to the colored one.
  const shape = layer({ kind: 'shape', color: 'red@0.5', path: null, w: 0.1, h: 0.1 });
  const built = engine.buildComposite(job([shape]), measured({ overlays: [null] }));
  assert.match(built.filter, /color=c=red:s=/);
  assert.match(built.filter, /color=0x808080:t=/);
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

// ---------- what lands in the picture, rendered and measured ----------

/*
 * These run the ffmpeg the tool runs and read pixels back out of what it
 * wrote, because none of what follows shows in the command alone.
 */
const fs = require('node:fs');
const os = require('node:os');
const nodePath = require('node:path');
const { spawnSync: spawnNow } = require('node:child_process');
const binaries = require('../src/binaries.cjs');

const tool = (name) => binaries.resolve(name);
function ff(args) {
  const r = spawnNow(tool('ffmpeg'), ['-hide_banner', '-v', 'error', '-y', ...args], { maxBuffer: 1 << 28 });
  assert.equal(r.status, 0, String(r.stderr));
  return r.stdout;
}
async function inFolder(body) {
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'justoverlay-pixels-'));
  try { await body((name) => nodePath.join(dir, name), dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
async function render(composition, out) {
  const bins = { ffmpeg: tool('ffmpeg'), ffprobe: tool('ffprobe') };
  const m = await engine.probe(bins, composition);
  await engine.composite(bins.ffmpeg, composition, m, { out });
  return m;
}
/** One frame as RGB, read with the matrix and range the video says it has. */
function frameOf(file, { at = 0, matrix = 'bt709', range = 'tv' } = {}) {
  return ff(['-ss', String(at), '-i', file, '-frames:v', '1', '-vf', `scale=in_color_matrix=${matrix}:in_range=${range}:flags=accurate_rnd,format=rgb24`, '-f', 'rawvideo', '-']);
}
const pixel = (rgb, width, x, y) => [...rgb.subarray((y * width + x) * 3, (y * width + x) * 3 + 3)];
function near(got, want, what, slack = 3) {
  assert.ok(got.every((v, i) => Math.abs(v - want[i]) <= slack), `${what}: asked ${want}, measured ${got}`);
}
/** A short video of one color, tagged and converted the way a camera of that kind writes it. */
function flat(file, color, { size = '1280x720', matrix = 'bt709', range = 'tv', rate = 10, seconds = 1, tagged = true } = {}) {
  const tags = tagged ? `,setparams=colorspace=${matrix === 'bt709' ? 'bt709' : 'smpte170m'}` : '';
  ff(['-f', 'lavfi', '-i', `color=c=${color}:s=${size}:r=${rate}:d=${seconds},format=rgb24,scale=out_color_matrix=${matrix}:out_range=${range},format=yuv420p${tags}`,
    // Said to the encoder as well: some builds of ffmpeg drop the filter's tag from a full-range video.
    ...(tagged ? ['-colorspace', matrix === 'bt709' ? 'bt709' : 'smpte170m'] : []),
    '-c:v', 'libx264', '-qp', '0', '-pix_fmt', range === 'pc' ? 'yuvj420p' : 'yuv420p', file]);
  return file;
}
const box = (over) => layer({ kind: 'shape', path: null, w: 0.5, h: 0.5, x: 0, y: 0, ...over });

test('a see-through box leaves the color under it in proportion', () => inFolder(async (at) => {
  const video = flat(at('in.mp4'), '0xfd7e00');
  await render({ video, overlays: [box({ color: 'black', opacity: 0.55 }), box({ x: 0.5, color: 'white', opacity: 0.5 })] }, at('out.mp4'));
  const rgb = frameOf(at('out.mp4'));
  near(pixel(rgb, 1280, 300, 180), [114, 57, 0], 'black at 0.55 over orange');
  near(pixel(rgb, 1280, 900, 180), [254, 190, 128], 'white at 0.5 over orange');
  near(pixel(rgb, 1280, 300, 600), [253, 126, 0], 'outside the boxes');
}));

test('a shape is the color asked for, whatever the video it is drawn on uses', () => inFolder(async (at) => {
  const asked = { '0x008000': [0, 128, 0], '0xff0000': [255, 0, 0], black: [0, 0, 0], white: [255, 255, 255] };
  const kinds = [
    { matrix: 'bt709', range: 'tv' }, { matrix: 'bt709', range: 'pc' },
    { matrix: 'bt601', range: 'tv' }, { matrix: 'bt601', range: 'pc' },
    // Untagged, the size says which: high definition is BT.709, smaller is BT.601.
    { matrix: 'bt709', range: 'tv', tagged: false }, { matrix: 'bt601', range: 'tv', tagged: false, size: '640x360' },
  ];
  for (const [n, kind] of kinds.entries()) {
    const video = flat(at(`in${n}.mp4`), 'gray', kind);
    const width = Number((kind.size || '1280x720').split('x')[0]);
    const overlays = Object.keys(asked).map((color, i) => box({ color, x: i * 0.25, w: 0.25, h: 0.25 }));
    await render({ video, overlays }, at(`out${n}.mp4`));
    const rgb = frameOf(at(`out${n}.mp4`), kind);
    Object.values(asked).forEach((want, i) => near(pixel(rgb, width, Math.round((i + 0.5) * width / 4), 40), want, `${JSON.stringify(kind)} ${want}`));
  }
}));

test('a moving shape changes on the picture its step starts at', () => inFolder(async (at) => {
  const video = flat(at('in.mp4'), 'black', { size: '320x64', matrix: 'bt601', rate: '30000/1001', seconds: 2 });
  await render({ video, overlays: [box({ color: 'white', w: 0.1, h: 1, start: 0, end: 2, to: { x: 0.9 } })] }, at('out.mp4'));
  const rows = ff(['-i', at('out.mp4'), '-vf', 'crop=320:2:0:30,format=gray', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-']);
  const left = Array.from({ length: rows.length / 640 }, (_, n) => rows.subarray(n * 640, n * 640 + 320).findIndex((v) => v > 128));
  const steps = plan.shapeSteps({ ...box({ w: 0.1, h: 1, to: { x: 0.9 } }) }, { start: 0, end: 2, duration: 2 });
  left.forEach((x, n) => {
    const t = n * 1001 / 30000;
    const step = steps.find((s, i) => t >= s.from - 1e-9 && (i === steps.length - 1 || t < s.to - 1e-9));
    assert.equal(x, Math.round(step.x * 320), `picture ${n} at ${t.toFixed(4)} s`);
  });
}));

/** A JPEG tagged with an EXIF orientation, as a phone writes a turned photo. */
function turned(file, orientation) {
  const jpeg = fs.readFileSync(file);
  const tiff = Buffer.from([0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0]);
  const body = Buffer.concat([Buffer.from('Exif\0\0'), tiff]);
  const head = Buffer.from([0xff, 0xe1, 0, 0]);
  head.writeUInt16BE(body.length + 2, 2);
  fs.writeFileSync(file, Buffer.concat([jpeg.subarray(0, 2), head, body, jpeg.subarray(2)]));
}

test('a photo turned by its tag is measured and laid as it is shown', () => inFolder(async (at) => {
  const video = flat(at('in.mp4'), 'gray', { size: '640x640', matrix: 'bt601' });
  ff(['-f', 'lavfi', '-i', 'color=c=red:s=320x240', '-frames:v', '1', at('p.jpg')]);
  turned(at('p.jpg'), 6);
  const m = await render({ video, overlays: [layer({ path: at('p.jpg'), x: 0, y: 0, w: 0.3 })] }, at('out.mp4'));
  assert.deepEqual([m.overlays[0].width, m.overlays[0].height], [240, 320]);
  const rgb = frameOf(at('out.mp4'), { matrix: 'bt601' });
  assert.ok(pixel(rgb, 640, 180, 240)[0] > 180, 'upright, 192 wide and 256 tall');
  near(pixel(rgb, 640, 220, 100), [128, 128, 128], 'and no wider');
}));

test('a tiled HEIC photo is laid whole, and the window\'s thumbnail of it too', { skip: process.platform !== 'darwin' }, () => inFolder(async (at) => {
  // Four quarters in four colors, so that one tile alone cannot pass.
  ff(['-f', 'lavfi', '-i', 'color=c=red:s=1600x1200', '-vf', 'drawbox=x=800:y=0:w=800:h=600:color=0x00ff00:t=fill,drawbox=x=0:y=600:w=800:h=600:color=blue:t=fill,drawbox=x=800:y=600:w=800:h=600:color=white:t=fill', '-frames:v', '1', at('p.png')]);
  assert.equal(spawnNow('sips', ['-s', 'format', 'heic', at('p.png'), '--out', at('p.heic')]).status, 0);
  const video = flat(at('in.mp4'), 'gray', { size: '640x480', matrix: 'bt601' });
  const m = await render({ video, overlays: [layer({ path: at('p.heic'), x: 0, y: 0, w: 1 })] }, at('out.mp4'));
  assert.deepEqual([m.overlays[0].width, m.overlays[0].height], [1600, 1200]);
  const rgb = frameOf(at('out.mp4'), { matrix: 'bt601' });
  const quarters = (read) => [[160, 120], [480, 120], [160, 360], [480, 360]].map(read);
  const want = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 255]];
  quarters(([x, y]) => pixel(rgb, 640, x, y)).forEach((got, i) => near(got, want[i], `quarter ${i}`, 12));

  const thumb = ff(await engine.frameArgs(tool('ffprobe'), at('p.heic')));
  fs.writeFileSync(at('t.jpg'), thumb);
  const small = frameOf(at('t.jpg'), { matrix: 'bt601', range: 'pc' });
  assert.equal(small.length, 208 * 156 * 3, 'the whole picture, 208 wide');
  near(pixel(small, 208, 156, 117), [255, 255, 255], 'the far quarter is in it', 12);
}));

/** A PNG carrying the Mac's own Display P3 profile. */
function asP3(file) {
  const png = fs.readFileSync(file);
  const data = Buffer.concat([Buffer.from('P3\0\0'), require('node:zlib').deflateSync(fs.readFileSync('/System/Library/ColorSync/Profiles/Display P3.icc'))]);
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write('iCCP', 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(require('node:zlib').crc32(chunk.subarray(4, data.length + 8)), data.length + 8);
  fs.writeFileSync(file, Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)]));
}

test('a Display P3 picture keeps the colors it shows', { skip: process.platform !== 'darwin' }, () => inFolder(async (at) => {
  const video = flat(at('in.mp4'), 'gray', { size: '640x360', matrix: 'bt601' });
  ff(['-f', 'lavfi', '-i', 'color=c=0xc86432:s=64x64,format=rgb24', '-frames:v', '1', at('p.png')]);
  asP3(at('p.png'));
  await render({ video, overlays: [layer({ path: at('p.png'), x: 0, y: 0, w: 0.5 })] }, at('out.mp4'));
  near(pixel(frameOf(at('out.mp4'), { matrix: 'bt601' }), 640, 100, 100), [214, 94, 31], 'P3 200,100,50 in sRGB', 4);
}));

test('HDR video is converted to ordinary video, and it is said', () => inFolder(async (at) => {
  ff(['-f', 'lavfi', '-i', 'color=c=0x808080:s=320x180:r=10:d=1,format=yuv420p10le,setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc:range=tv',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p10le', at('in.mp4')]);
  const m = await render({ video: at('in.mp4'), overlays: [box({ h: 0.2 })] }, at('out.mp4'));
  const read = spawnNow(tool('ffprobe'), ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=color_transfer,color_space', '-of', 'csv=p=0', at('out.mp4')]);
  assert.equal(String(read.stdout).trim(), 'bt709,bt709');
  const notes = plan.validate({ video: at('in.mp4'), overlays: [box({})] }, m).map((p) => p.message);
  assert.ok(notes.includes('This is HDR video. It is converted to ordinary video.'), notes.join(' | '));
  near(pixel(frameOf(at('out.mp4')), 320, 40, 10), [255, 255, 255], 'a white box is still white');
}));

test('a layer timed inside a still stretch of a recording appears in it', () => inFolder(async (at) => {
  ff(['-f', 'lavfi', '-i', 'color=c=gray:s=320x180:r=30:d=8', '-vf', "select='lt(t,2)+gte(t,7)'", '-fps_mode', 'vfr', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', at('in.mp4')]);
  await render({ video: at('in.mp4'), overlays: [box({ color: 'white', start: 3, end: 6 })] }, at('out.mp4'));
  near(pixel(frameOf(at('out.mp4'), { at: 4, matrix: 'bt601' }), 320, 40, 40), [255, 255, 255], 'the box at 4 s');
}));

/** Each picture's brightness in the middle, one byte a picture. */
const middles = (file) => [...ff(['-i', file, '-vf', 'crop=2:2,format=gray', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-'])].filter((_, i) => i % 4 === 0);

test('a clip laid on top keeps its own pictures at a rate that is not whole', () => inFolder(async (at) => {
  const base = flat(at('in.mp4'), 'black', { size: '64x64', rate: '25/2', seconds: 4 });
  ff(['-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=25/2:d=4,format=gray,geq=lum=20+4*N', '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv420p', at('ramp.mp4')]);
  await render({ video: base, overlays: [layer({ kind: 'video', path: at('ramp.mp4'), x: 0, y: 0, w: 1 })] }, at('out.mp4'));
  const seen = middles(at('out.mp4'));
  assert.equal(seen.length, 50);
  assert.equal(seen.filter((v, i) => i && Math.abs(v - seen[i - 1]) < 2).length, 0, 'no picture twice');
}));

test('an animated GIF plays, over and over for as long as it shows, and a still one holds', () => inFolder(async (at) => {
  const base = flat(at('in.mp4'), 'gray', { size: '320x180', rate: 10, seconds: 4 });
  // Half a second black, half a second white.
  ff(['-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=10:d=1,drawbox=color=white:t=fill:enable=gte(n\\,5)', at('anim.gif')]);
  ff(['-f', 'lavfi', '-i', 'color=c=white:s=64x64', '-frames:v', '1', at('still.gif')]);
  await render({ video: base, overlays: [layer({ path: at('anim.gif'), x: 0, y: 0, w: 1, start: 1, end: 3.5 })] }, at('out.mp4'));
  const white = middles(at('out.mp4')).map((v) => (v > 200 ? 'w' : v < 60 ? 'b' : '.')).join('');
  assert.equal(white, '..........bbbbbwwwwwbbbbbwwwwwbbbbbb....');
  await render({ video: base, overlays: [layer({ path: at('still.gif'), x: 0, y: 0, w: 1 })] }, at('still.mp4'));
  assert.ok(middles(at('still.mp4')).every((v) => v > 200));
}));

// An animated PNG of one-gray pictures, see-through on the left half. It says it
// plays once, which makes no difference here, as it makes none for a GIF.
function animatedPng(file, pictures) {
  const zlib = require('node:zlib');
  const chunk = (type, data) => {
    const out = Buffer.alloc(data.length + 12);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'latin1');
    data.copy(out, 8);
    out.writeUInt32BE(zlib.crc32(out.subarray(4, data.length + 8)), data.length + 8);
    return out;
  };
  const words = (...n) => { const b = Buffer.alloc(n.length * 4); n.forEach((v, i) => b.writeUInt32BE(v, i * 4)); return b; };
  const header = Buffer.concat([words(64, 64), Buffer.from([8, 6, 0, 0, 0])]);
  const parts = [Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', header), chunk('acTL', words(pictures.length, 1))];
  let seq = 0;
  pictures.forEach(([gray, tenths], i) => {
    const delay = Buffer.from([0, tenths, 0, 10, 0, 0]); // tenths of a second, then nothing disposed or blended
    parts.push(chunk('fcTL', Buffer.concat([words(seq++, 64, 64, 0, 0), delay])));
    const row = Buffer.concat([Buffer.from([0]), ...Array.from({ length: 64 }, (_, x) => Buffer.from([gray, gray, gray, x < 32 ? 0 : 255]))]);
    const data = zlib.deflateSync(Buffer.concat(Array(64).fill(row)));
    parts.push(i ? chunk('fdAT', Buffer.concat([words(seq++), data])) : chunk('IDAT', data));
  });
  fs.writeFileSync(file, Buffer.concat([...parts, chunk('IEND', Buffer.alloc(0))]));
}

test('an animated PNG plays as a GIF does, at its own pace, and keeps what is see-through', { timeout: 120000 }, () => inFolder(async (at) => {
  const base = flat(at('in.mp4'), 'gray', { size: '320x320', rate: 10, seconds: 4 });
  animatedPng(at('anim.png'), [[0, 3], [255, 7]]);
  for (const kind of ['image', 'video']) {
    await render({ video: base, overlays: [layer({ kind, path: at('anim.png'), x: 0, y: 0, w: 1, start: 1, end: 3.5 })] }, at(`${kind}.mp4`));
    const read = (x) => [...ff(['-i', at(`${kind}.mp4`), '-vf', `format=gray,crop=2:2:${x}:160`, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-'])]
      .filter((_, i) => i % 4 === 0).map((v) => (v > 200 ? 'w' : v < 60 ? 'b' : '.')).join('');
    assert.equal(read(240), '..........bbbwwwwwwwbbbwwwwwwwbbbwww....', kind);
    assert.equal(read(80), '.'.repeat(40), `${kind}: see-through`);
  }
}));

test('a recording whose file does not say how long it is can be the video underneath', () => inFolder(async (at) => {
  // As a browser writes it: a webm sent down a pipe, so no length is ever filled in.
  fs.writeFileSync(at('rec.webm'), ff(['-f', 'lavfi', '-i', 'color=c=black:s=320x240:r=10:d=3', '-f', 'lavfi', '-i', 'sine=d=3',
    '-c:v', 'libvpx', '-c:a', 'libopus', '-f', 'webm', '-']));
  ff(['-f', 'lavfi', '-i', 'color=c=white:s=64x64', '-frames:v', '1', at('white.png')]);
  const m = await render({ video: at('rec.webm'), overlays: [layer({ path: at('white.png'), x: 0, y: 0, w: 1, start: 2 })] }, at('out.mp4'));
  assert.ok(Math.abs(m.video.duration - 3) < 0.05, `measured ${m.video.duration}`);
  assert.equal(m.video.fps, 10);
  const made = await engine.probe({ ffprobe: tool('ffprobe') }, { video: at('out.mp4') });
  assert.ok(Math.abs(made.video.duration - 3) < 0.05, `made ${made.video.duration}`);
  assert.equal(made.video.hasAudio, true);
  assert.equal(middles(at('out.mp4')).map((v) => (v > 200 ? 'w' : 'b')).join(''), `${'b'.repeat(20)}${'w'.repeat(10)}`);

  // A still is still refused, in the same words.
  for (const name of ['still.png', 'still.jpg', 'still.gif']) {
    ff(['-f', 'lavfi', '-i', 'color=c=white:s=64x64', '-frames:v', '1', at(name)]);
    await assert.rejects(engine.probe({ ffprobe: tool('ffprobe') }, { video: at(name) }),
      { message: `${name} is a still picture, not a video, so there is nothing to put anything on over time. The file underneath has to be a video. A picture goes on top.` });
  }
}));

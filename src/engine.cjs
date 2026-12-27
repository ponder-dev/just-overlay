'use strict';

/*
 * Turning a composition into one ffmpeg run.
 *
 * Knows nothing about Electron, so the whole thing can be driven from a plain
 * node script and a command line tool can exist at all. Whatever wraps this
 * supplies the binary paths and turns the callbacks into IPC or a progress bar.
 *
 * The file is split along the only line that matters for testing:
 *
 *   buildComposite()  pure. No spawn, no filesystem, no await. Given the job
 *                     and the measurements taken from its files, it returns the
 *                     exact ffmpeg argument list. That is the one thing worth
 *                     pinning character for character, because a wrong filter
 *                     does not throw. It produces a video with the logo an inch
 *                     too far left, or a layer that pops in at full strength and
 *                     then fades, or one thing on top of another in the wrong
 *                     order, and the only way to catch any of that is to look at
 *                     what was actually asked of ffmpeg.
 *
 *   probe()           impure. Reads the video and every asset.
 *   composite()       impure. Probes are already done; this spawns and renames
 *                     into place.
 *
 * The app this was ported from awaited its probes in the middle of assembling
 * the graph, which made the graph untestable for the sake of about six lines.
 * Everything else in it was already deterministic string work.
 *
 * Your files are only ever read, and that means the video underneath and every
 * asset laid on top of it. The one path this writes to is the one the caller
 * asked for, and even that is written beside itself first and renamed into
 * place, so an interrupted run cannot leave a half file where a good one was.
 *
 * This file makes no network calls and has no way to make one. See
 * test/safety.test.cjs, which reads this source back and fails if the
 * vocabulary of one ever appears in it.
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const plan = require('./plan.js');
const { hdr, canConvert } = require('./kit/hdr.cjs');
const { picture, graph } = require('./kit/picture.cjs');
const svg = require('./kit/svg.cjs');

// What this file says to a person goes through plan's words (plan.useWords):
// English for the command line, the window's language once main hands its
// words over. ffmpeg's and ffprobe's own lines are passed on as they wrote them.
const say = () => plan.words();

/*
 * crf 18 rather than the 19 a plain re-encode would use.
 *
 * A composited layer is hard edges on flat color, which is exactly what a
 * quantiser spends its bits worst on: the ringing that shows up around a logo
 * or the edge of a drawn box is the thing people notice. One crf step is cheap
 * next to it.
 */
const DEFAULTS = {
  crf: 18,
  preset: 'fast',
  audio: 'copy',
  audioKbps: 256,
};

/*
 * Sound is copied across untouched by default.
 *
 * Nothing here changes the audio, so re-encoding it would throw away quality
 * for no reason, and copying is instant. It only fails when the source carries
 * something the chosen container cannot hold (opus out of a browser recording,
 * pcm off a camera), and then aac is the fallback. See composite: the fallback
 * is a second run rather than a guess, because the codec list ffmpeg will
 * accept is ffmpeg's business and it already knows how to say no.
 */
const AUDIO_MODES = ['copy', 'aac', 'none'];

/** A handle the caller can cancel through. */
function control() {
  return {
    child: null,
    // The part file being written, while there is one, so a caller that has
    // to stop at once (a second Ctrl-C) can still remove it.
    part: null,
    cancelled: false,
    cancel() {
      this.cancelled = true;
      if (this.child) this.child.kill();
    },
  };
}

// Seconds are written to milliseconds everywhere, including in the enable
// windows. ffmpeg parses more, but three places is below a frame at any sane
// rate and it keeps the graph readable when something goes wrong and you have
// to read it. The app this came from wrote its trims to three places and its
// enable windows to two, so a window and the fade inside it were rounded
// differently and could disagree by up to 10ms, which is a third of a frame of
// a layer at full strength before it starts fading.
const secs = (n) => Number(n).toFixed(3);

/*
 * Putting an awkward value inside a filter argument.
 *
 * lavfi parses a filter graph in two passes and both of them eat characters.
 * The graph pass splits on , ; [ ] and unescapes \ and ' along the way; then
 * the filter's own option pass splits on : and unescapes \ and ' again. So a
 * character special to both has to be escaped twice, which is why a colon
 * comes out as \\: and an apostrophe as \\\'.
 *
 * This is the same table and the same function a sibling app uses, where it
 * was checked against real ffmpeg rather than reasoned about. The two must not
 * drift.
 *
 * Worth saying what does not go through here: an asset path. Every file this
 * tool reads arrives as an -i argument, which is handed to the process
 * directly and never parsed by lavfi at all, so a photograph in a folder
 * called "Holiday: O'Brien's, 2019" needs no escaping and gets none. That is
 * the strongest available answer to the awkward path problem, and it is worth
 * knowing it is deliberate rather than luck. The one thing that does reach a
 * filter option is a color, which somebody can type.
 */
const FILTER_ESCAPES = {
  '\\': '\\\\\\\\',
  "'": "\\\\\\'",
  ':': '\\\\:',
  ',': '\\,',
  ';': '\\;',
  '[': '\\[',
  ']': '\\]',
};

function escapeFilterValue(value) {
  return String(value).replace(/[\\':,;[\]]/g, (c) => FILTER_ESCAPES[c]);
}

/*
 * One layer's arrival and departure, as an ffmpeg position expression.
 *
 * `base` is where the layer sits when it is at rest, in pixels. `offset` is how
 * far out of place a slide puts it, also in pixels. The expression is read by
 * the overlay filter once per frame, which is what makes a slide possible at
 * all: overlay is one of the few filters that re-evaluates its geometry.
 *
 * Returns a plain number when nothing moves on this axis, so a graph with no
 * slide in it reads as x=120 rather than as an expression that always answers
 * 120. The quoting matters: an expression contains commas, and lavfi splits a
 * filter chain on commas unless the value is quoted.
 */
function positionExpression(overlay, window, anim, base, offset) {
  const at = Math.round(base);
  if (!offset || !Math.round(offset)) return String(at);

  const by = Math.round(offset);
  let expr = String(at);
  if (plan.slides(overlay, 'in') && anim.in > 0) {
    expr = `if(lt(t,${secs(window.start + anim.in)}),${at}+${by}*(1-(t-${secs(window.start)})/${secs(anim.in)}),${expr})`;
  }
  if (plan.slides(overlay, 'out') && anim.out > 0) {
    expr = `if(gt(t,${secs(window.end - anim.out)}),${at}+${by}*((t-${secs(window.end - anim.out)})/${secs(anim.out)}),${expr})`;
  }
  return expr === String(at) ? expr : `'${expr}'`;
}

// ffmpeg is given whole paths: it reads "12:30.mp4" as an address otherwise.
const whole = (file) => (path.isAbsolute(file) ? file : path.resolve(file));

/*
 * PURE. The job and the measurements in, ffmpeg arguments out.
 *
 * The returned args deliberately stop short of the destination path:
 * composite() appends the temp file it is about to write. That keeps this
 * function free of anything to do with the filesystem, and lets a test assert
 * the whole command apart from one name that changes every run.
 */
function buildComposite(job = {}, measurements = {}, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const videoPath = job.video;
  if (!videoPath) throw new Error(say().t('There is no video to put anything on'));
  if (!AUDIO_MODES.includes(o.audio)) throw new Error(say().t('Unknown audio mode: {mode}', { mode: o.audio }));

  const overlays = Array.isArray(job.overlays) ? job.overlays : [];
  if (!overlays.length) throw new Error(say().t('There is nothing to put on top of the video'));

  const durationSec = plan.timelineDuration(measurements);
  /*
   * Every layer is placed against the length of the video, so there is no
   * honest graph to build until the video has been measured. Guessing a length
   * here would put a watermark on the first ten seconds of a two minute film
   * and nobody would find out until they watched it.
   */
  if (!(durationSec > 0)) {
    throw new Error(say().t('The video has not been measured yet, so there is nowhere to put anything'));
  }

  /*
   * The many-drawbox trick, and where it stops being clever.
   *
   * plan.js holds one moving shape to 96 gated copies and the whole job to 768
   * between them. That second cap is asserted here as well as in validate(),
   * for the same reason the never-overwrite rule is: a check that only lives
   * in the decision layer stops happening the day something calls the engine
   * directly. Refusing is deliberate. A graph of ten thousand nodes is not
   * rejected by ffmpeg, it is accepted and then built, and the minutes that
   * takes look exactly like the app having stopped.
   */
  const steps = plan.shapeStepTotal(job, measurements);
  if (steps > plan.MAX_TOTAL_SHAPE_STEPS) {
    throw new Error(plan.shapeCostMessage(job, measurements, steps));
  }

  const frame = plan.frameSize(measurements);
  const W = frame.width;
  const H = frame.height;
  const FPS = plan.frameRate(measurements);
  const sizes = Array.isArray(measurements.overlays) ? measurements.overlays : [];

  /*
   * The inputs, in the order ffmpeg will number them.
   *
   * The base video is always 0. Then one input per layer that has a file
   * behind it, in stacking order, so the [n:v] labels below line up with the
   * layers by construction rather than by a lookup that could be wrong. A
   * shape has no file, so it takes no input and keeps no index.
   */
  const inputArgs = ['-i', whole(videoPath)];
  let inputs = 1; // an input can be more than two words
  const inputIndex = [];
  overlays.forEach((ov, i) => {
    if (ov && ov.kind !== 'shape' && ov.path) {
      const m = sizes[i] || {};
      inputIndex.push(inputs++);
      if (m.animated) inputArgs.push('-stream_loop', '-1');
      inputArgs.push(...(m.input || ['-i', whole(ov.path)]));
    } else {
      inputIndex.push(-1);
    }
  });

  const F = [];

  /*
   * The bottom layer, stated once.
   *
   * The scale is a no-op whenever the frame is already the size it was
   * measured at, which is nearly always, and it is here anyway for two
   * reasons: it pins the pixel size that every normalised coordinate in this
   * graph was worked out against, and it pushes an odd sized source to the
   * even dimensions h264 insists on. format=yuv420p in the same breath, so the
   * overlays below composite onto a known pixel format rather than onto
   * whatever the decoder happened to produce.
   */
  // A recording of a still screen holds few frames, so a layer timed inside the
  // stretch would never be drawn: the frames are filled in first.
  const timed = overlays.some((ov) => {
    const w = plan.overlayWindow(ov || {}, durationSec);
    return w.start > 0 || w.end < durationSec;
  });
  const base = measurements.video || {};
  const made = base.hdr ? `${base.hdr.filter},` : '';
  F.push(`[0:v]${made}${timed ? `fps=${FPS},` : ''}scale=${W}:${H},setsar=1,format=yuv420p[base]`);
  let vcur = 'base';

  /*
   * The layers, bottom of the stack first.
   *
   * The array order is the stacking order and this loop is where that becomes
   * true: each layer composites onto the result of the one before it, so the
   * last one in the array is the last one drawn and therefore the one on top.
   * There is no z field to keep in step, and reordering the array is the whole
   * of reordering the stack.
   */
  overlays.forEach((ov, i) => {
    const layer = ov || {};
    const window = plan.overlayWindow(layer, durationSec);
    // A clip that runs out before its window does fades out where it ends.
    const fill = plan.clipWindow(layer, window, sizes[i] && sizes[i].duration);
    const anim = plan.animSeconds(layer, fill.duration);
    const box = plan.pixelBox(layer, frame, sizes[i]);

    if (layer.kind === 'shape') {
      vcur = pushShape(F, vcur, layer, window, { frame, colors: colorsOf(base) }, i);
      return;
    }

    const src = inputIndex[i];
    if (src < 0) throw new Error(say().t('Layer {n} has no file behind it', { n: i + 1 }));

    // The stream to read, and what makes it upright, sRGB and not HDR.
    const m = sizes[i] || {};
    const filters = [...(m.filters || []), ...(m.hdr ? [m.hdr.filter] : [])];
    const from = `[${src}:${m.stream || 'v'}]${filters.map((f) => `${f},`).join('')}`;

    // A moving GIF or PNG plays as a clip does, repeating until its time is up.
    if (layer.kind === 'video' || m.animated || m.apng) {
      /*
       * A clip laid on top of another clip.
       *
       * trim takes it from its own beginning, and setpts then shifts what is
       * left so that its timestamps are the output timestamps at which it
       * should appear. That shift is what lets the fade below be written in
       * output time for a video and for a still alike.
       *
       * scale to an even height rather than any height, because a clip is
       * decoded in a chroma-subsampled format and an odd height would have the
       * scaler resample color that could have been copied straight across.
       *
       * The sound in this clip is not touched, mapped or mixed. See the audio
       * note further down: it is deliberate, and it is not silent about it,
       * because validate() raises it as a warning.
       */
      // ffmpeg cannot seek back in an animated PNG, as -stream_loop would, so
      // its pictures are kept, at the size they are laid, and repeated here. On
      // the video's own beat first: the ffmpeg for Linux does not count how long
      // the last picture shows, and would repeat the rest without ever ending.
      // One picture over, so the last moment has one too, as a clip's does.
      const size = `scale=${box.width}:${m.animated || m.apng ? -1 : -2},`;
      const trim = `trim=0:${secs(window.duration)},`;
      F.push(
        `${from}setpts=PTS-STARTPTS,${trim}` +
        (m.apng ? `${size}fps=${FPS},loop=loop=-1:size=32767,trim=0:${secs(window.duration + 1 / FPS)},` : '') +
        `setpts=PTS+${secs(window.start)}/TB,${m.apng ? '' : size}fps=${FPS},format=yuva420p[ov${i}]`
      );
    } else {
      /*
       * A still is one frame, and one frame is not a stream: it reaches its
       * own end immediately, which is not something that can be faded or held
       * on screen. loop turns it into an endless stream of that frame, fps and
       * setpts give the stream the timebase everything else is written in, and
       * from there a photograph behaves exactly like a clip.
       *
       * Height is left to the scaler, because a picture keeps the proportions
       * it arrived with and asking for a height would be inventing one.
       */
      F.push(
        `${from}scale=${box.width}:-1,loop=loop=-1:size=1:start=0,` +
        `fps=${FPS},setpts=N/${FPS}/TB,format=yuva420p[ov${i}]`
      );
    }

    let label = `ov${i}`;

    const degrees = Number(layer.rotate) || 0;
    if (Math.abs(degrees) > 0.1) {
      /*
       * A slight tilt reads as placed by hand rather than pasted on.
       *
       * c=none keeps the corners transparent instead of filling them black,
       * and ow/oh grow the frame to hold the rotated picture, or the corners
       * are cut off. rotate takes radians.
       */
      const rad = ((degrees * Math.PI) / 180).toFixed(5);
      F.push(`[${label}]rotate=${rad}:c=none:ow=rotw(${rad}):oh=roth(${rad})[ovr${i}]`);
      label = `ovr${i}`;
    }

    /*
     * Fading, and holding a layer below full strength.
     *
     * The fades are written in output time, and their windows sit exactly
     * inside the enable window below: in runs from the start, out ends at the
     * end. That agreement is the whole point. Get it wrong by even a rounding
     * and the layer pops on at full strength and then fades, which reads as a
     * fault in the video rather than as a fade.
     *
     * alpha=1 tells fade to work on the alpha channel rather than to fade
     * towards black, which is why every layer is put into yuva420p first.
     * colorchannelmixer comes after the fades, so a layer set to half strength
     * fades up to half rather than to full and then dropping.
     */
    const alpha = [];
    if (anim.in > 0) alpha.push(`fade=t=in:st=${secs(window.start)}:d=${secs(anim.in)}:alpha=1`);
    if (anim.out > 0) alpha.push(`fade=t=out:st=${secs(fill.end - anim.out)}:d=${secs(anim.out)}:alpha=1`);
    const opacity = Math.min(1, Math.max(0, Number.isFinite(Number(layer.opacity)) ? Number(layer.opacity) : 1));
    if (opacity < 1) alpha.push(`colorchannelmixer=aa=${opacity.toFixed(3)}`);
    if (alpha.length) {
      F.push(`[${label}]${alpha.join(',')}[ova${i}]`);
      label = `ova${i}`;
    }

    const offset = plan.slideOffset(layer);
    const x = positionExpression(layer, fill, anim, box.x, offset.x * W);
    const y = positionExpression(layer, fill, anim, box.y, offset.y * H);

    /*
     * eof_action decides what happens when the layer runs out before its
     * window does. A clip passes the frame underneath through, so it simply
     * stops being there, which is the honest thing; a still is looped and
     * never ends, and repeat costs nothing.
     */
    const eof = layer.kind === 'video' ? 'pass' : 'repeat';
    F.push(
      `[${vcur}][${label}]overlay=x=${x}:y=${y}:eof_action=${eof}:` +
      `enable='between(t,${secs(window.start)},${secs(window.end)})'[vov${i}]`
    );
    vcur = `vov${i}`;
  });

  /*
   * The sound.
   *
   * Copied straight through from the video underneath, and that is all. Two
   * things are deliberately not done here.
   *
   * A layer that is a video brings its own audio, and it is ignored rather
   * than mixed in. Mixing would be an opinion about how two pieces of sound
   * should sit against each other, which is a job with its own tool, and doing
   * it quietly here would mean somebody dropping a clip into a corner of the
   * frame suddenly hears two people talking at once with no way to say no.
   * validate() raises it as a warning so it is a decision rather than a
   * surprise.
   *
   * And nothing is normalised, ducked or repaired. This tool takes a video and
   * gives back the same video with things drawn on it.
   */
  let audioArgs;
  const hasAudio = !measurements.video || measurements.video.hasAudio !== false;
  if (o.audio === 'none' || !hasAudio) {
    // A video with no sound gets none rather than an empty stream, which some
    // players show as a broken track.
    audioArgs = ['-an'];
  } else if (o.audio === 'aac') {
    audioArgs = ['-map', '0:a:0', '-c:a', 'aac', '-b:a', `${o.audioKbps}k`];
  } else {
    audioArgs = ['-map', '0:a:0', '-c:a', 'copy'];
  }

  const filter = F.join(';');

  /*
   * --lossless: an intermediate for another tool to work on, not a file to
   * deliver (CONTRACT.md section 6). x264 at quantiser 0 is mathematically
   * lossless against the frames it is given, and the frames it is given are
   * already the composited yuv420p picture, so nothing past the compositing
   * itself is lost. Same encoder, same pixel format, same container, so the
   * next tool reads it like any other video; the cost is size, and that the
   * profile it needs (High 4:4:4 Predictive) is one some players will not open.
   * The sound is copied as it always is, which is already lossless.
   */
  const quality = o.lossless ? ['-qp', '0'] : ['-crf', String(o.crf)];

  const args = [
    '-hide_banner', '-nostats', '-progress', 'pipe:1', '-y',
    ...inputArgs,
    '-filter_complex', filter,
    '-map', `[${vcur}]`,
    ...audioArgs,
    '-c:v', 'libx264', '-preset', o.preset, ...quality, '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    // A looped still has no end of its own, so something has to say when the
    // finished file stops, and the length of the video underneath is that
    // something.
    '-t', secs(durationSec),
  ];

  return { args, filter, durationSec };
}

/*
 * A drawn shape, and the trick that makes a static filter move.
 *
 * drawbox works its geometry out once, when the graph is built. An expression
 * in x, y, w or h that mentions t is evaluated at whatever t was then and
 * frozen there, so the obvious way to animate a box does nothing at all and
 * does it silently. `enable` is the one option evaluated per frame.
 *
 * So a moving box is many boxes: the window is cut into steps, each step gets
 * its own drawbox with its own fixed geometry, and each is gated to its own
 * slice of time. The gating does the animating.
 *
 * It works, it is the only thing that works, and it is expensive. Every step
 * is a filter node. plan.js caps a single moving shape at 96 of them, and the
 * app this came from drew two boxes per step, a progress bar and the marker
 * riding on the end of it, which is 192 nodes for one element on screen. Long
 * graphs are slow to build, slow to run and miserable to read when something
 * goes wrong. Use this for an accent, not for everything.
 *
 * A shape that does not move is one step, one drawbox, and none of this cost.
 *
 * The boxes are not drawn on the video: drawbox writes its color by the SD
 * table whatever the video uses, and on 4:2:0 it blends each color sample four
 * times over, so a see-through box washes out what is under it. Instead the
 * boxes draw how strong the shape is, black for none to white for all, on a
 * sheet cut from the video (so it keeps the video's own times). That sheet is
 * the see-through part of a flat sheet in the shape's color, converted by the
 * video's own matrix and range, and the two are laid on as a picture is. The
 * flat color is first laid over the same cut, so that it too has the video's
 * own times: joined as it is, its own clock would set them.
 */
function pushShape(F, vcur, layer, window, { frame, colors }, i) {
  const steps = plan.shapeSteps(layer, window);
  // British spelling on the way in because that is the house spelling, and
  // ffmpeg's own on the way out because that is what the filter is called.
  // A color may carry its own strength, "red@0.5", the way ffmpeg writes it.
  // Folded into each step's alpha here, because drawbox takes one @ only and
  // "red@0.5@1.000" stops the whole export.
  const raw = String(layer.color == null ? 'white' : layer.color).trim();
  const own = /^(.*?)@(\d*\.?\d+)$/.exec(raw);
  const strength = own ? Math.min(1, Math.max(0, Number(own[2]))) : 1;
  const color = escapeFilterValue(own ? own[1] : raw);
  const outline = Number(layer.outline);
  const thickness = Number.isFinite(outline) && outline > 0 ? String(Math.round(outline)) : 'fill';

  const boxes = steps.map((step) => plan.pixelBox(
    { kind: 'shape', x: step.x, y: step.y, w: step.w, h: step.h },
    frame,
    null
  ));
  // The sheets cover only what the shape reaches inside the frame, from an even
  // pixel to an even pixel so the color samples line up with the video's.
  const span = (at, size, limit) => {
    const from = 2 * Math.floor(Math.min(Math.max(0, Math.min(...boxes.map((b) => b[at]))), limit - 2) / 2);
    const to = Math.min(limit, 2 * Math.ceil(Math.max(...boxes.map((b) => b[at] + b[size])) / 2));
    return [from, Math.max(2, to - from)];
  };
  const [left, width] = span('x', 'width', frame.width);
  const [top, height] = span('y', 'height', frame.height);

  const drawn = steps.map((step, s) => {
    const box = boxes[s];
    // Half-open: a step owns its start and not its end, which the next step
    // owns, so no frame is drawn twice. The last step keeps its end, as the
    // window of every other layer does.
    const gate = steps.length === 1 || s === steps.length - 1
      ? `between(t,${secs(step.from)},${secs(step.to)})`
      : `gte(t,${secs(step.from)})*lt(t,${secs(step.to)})`;
    const gray = Math.round(255 * Number((step.alpha * strength).toFixed(3))).toString(16).padStart(2, '0');
    return `drawbox=x=${box.x - left}:y=${box.y - top}:w=${box.width}:h=${box.height}:` +
      `color=0x${gray}${gray}${gray}:t=${thickness}:enable='${gate}'`;
  });
  const { matrix, range, tag } = colors;
  F.push(
    `[${vcur}]split[under${i}][cut${i}]`,
    `[cut${i}]crop=${width}:${height}:${left}:${top},split[blank${i}][bed${i}]`,
    `[blank${i}]lutyuv=y=16,${drawn.join(',')},` +
    `lutyuv=y='(val-16)*255/219+0.5',extractplanes=y[sha${i}]`,
    `color=c=${color}:s=${width}x${height},trim=end_frame=1,format=rgb24,` +
    `scale=out_color_matrix=${matrix}:out_range=${range},format=yuv420p,setparams=colorspace=${tag}:range=${range}[flat${i}]`,
    `[bed${i}][flat${i}]overlay=eof_action=repeat[shc${i}]`,
    `[shc${i}][sha${i}]alphamerge[sh${i}]`,
    `[under${i}][sh${i}]overlay=x=${left}:y=${top}:eof_action=repeat:` +
    `enable='between(t,${secs(window.start)},${secs(window.end)})'[vov${i}]`
  );
  return `vov${i}`;
}

/*
 * How the finished video's colors are written. What the file says, else what a
 * player takes it for: BT.709 for high definition, BT.601 below that.
 */
function colorsOf(video) {
  if (video.hdr) return { matrix: 'bt709', range: 'tv', tag: 'bt709' };
  const pix = video.pixFmt || '';
  const rgb = /^(rgb|bgr|gbr|argb|abgr|0rgb|0bgr|pal8)/.test(pix);
  const named = { bt709: 'bt709', bt470bg: 'bt601', smpte170m: 'bt601', bt2020nc: 'bt2020', bt2020c: 'bt2020', smpte240m: 'smpte240m', fcc: 'fcc' }[video.colorSpace];
  const hd = video.width >= 1280 || video.height >= 720;
  return {
    matrix: rgb ? 'bt601' : named || (hd ? 'bt709' : 'bt601'),
    range: !rgb && (video.colorRange === 'pc' || /^yuvj/.test(pix)) ? 'pc' : 'tv',
    tag: (!rgb && named && video.colorSpace) || 'unknown',
  };
}

// ---------- reading the files ----------

function runCapture(bin, args) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { windowsHide: true });
    let out = '';
    let err = '';
    if (child.stdout) child.stdout.on('data', (c) => { out += c; });
    if (child.stderr) child.stderr.on('data', (c) => { err += c; });
    child.on('error', () => resolve({ code: -1, out: '', err: '' }));
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

/** A probed stream's frame rate as a number, from "30000/1001" and the like. */
function rateOf(text) {
  const [n, d] = String(text || '').split('/').map(Number);
  const fps = d ? n / d : n;
  return Number.isFinite(fps) && fps > 0 ? fps : 0;
}

/*
 * The rate the layers are made at. r_frame_rate is the stream's timebase guess,
 * and a browser or screen recording often reports 1000/1 there, which would
 * have every picture laid on rendered a thousand times a second. The average
 * rate is the real one in that case, so above any rate a camera records at the
 * average wins.
 */
const MAX_PLAUSIBLE_FPS = 120;
function frameRateOf(video) {
  if (!video) return 30;
  const r = rateOf(video.r_frame_rate);
  const avg = rateOf(video.avg_frame_rate);
  if (r > 0 && r <= MAX_PLAUSIBLE_FPS) return r;
  if (avg > 0 && avg <= MAX_PLAUSIBLE_FPS) return avg;
  return r > 0 ? Math.min(r, MAX_PLAUSIBLE_FPS) : 30;
}

const isSvg = (file) => /\.svg$/i.test(String(file));
const svgOf = (file) => svg.text(fs.readFileSync(file));

/** An SVG by its own measure: no ffmpeg but the one for Windows reads one, so it is drawn to a PNG before the run (drawSvgs). */
function probeSvg(file) {
  let shown;
  try { shown = svg.size(svgOf(file)); } catch (err) {
    const name = path.basename(file);
    throw Object.assign(new Error(say().t('The layer {name} could not be read.', { name })), { unreadable: 'layer', file: name });
  }
  return {
    ...shown, input: ['-i', whole(file)], filters: [], hdr: null, svg: true, still: true, coverArt: false, format: 'svg',
    animated: false, apng: false, animatedPicture: false, moving: false, duration: 0, fps: 30, hasVideo: true, hasAudio: false,
  };
}

/** An SVG as a PNG, as wide as asked but never taller or wider than 8192, straight from the vector. */
function drawnSvg(file, width) {
  const source = svgOf(file);
  const { width: w, height: h } = svg.size(source);
  return svg.draw(source, Math.min(width, 8192, 8192 * w / h));
}

async function probeOne(ffprobe, file, asLayer) {
  if (asLayer && isSvg(file)) return probeSvg(file);
  const real = whole(file);
  const ask = (more) => runCapture(ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', ...more, real]);
  // A HEIC's tiles are told apart by their group, which ffprobe before 7.0 cannot show.
  let { code, out, err } = await ask(['-show_stream_groups']);
  if (code !== 0) ({ code, out, err } = await ask([]));
  if (code !== 0) {
    // ffprobe's own lines carry a demuxer tag and a memory address
    // ("[mov,mp4,... @ 0x1234] moov atom not found"), which changes every run
    // and means nothing to a person or a script. Keep its last plain line, the
    // reason, without the path it repeats, and say it once.
    const plain = String(err).split('\n').map((l) => l.trim())
      .filter((l) => l && !/^\[[^\]]* @ 0x[0-9a-f]+\]/i.test(l));
    const last = plain.length ? plain[plain.length - 1] : '';
    const reason = last.startsWith(`${real}: `) ? last.slice(real.length + 2) : last;
    const vars = { name: path.basename(file), reason };
    // `unreadable` and `file` say what this was about, so the window can word it
    // for a person in its own language (main does, through words).
    const about = { unreadable: asLayer ? 'layer' : 'video', file: vars.name };
    if (asLayer) throw Object.assign(new Error(reason ? say().t('The layer {name} could not be read: {reason}', vars) : say().t('The layer {name} could not be read.', vars)), about);
    throw Object.assign(new Error(reason ? say().t('{name} could not be read: {reason}', vars) : say().t('{name} could not be read.', vars)), about);
  }

  const info = JSON.parse(out);
  const video = (info.streams || []).find((s) => s.codec_type === 'video');
  const audio = (info.streams || []).find((s) => s.codec_type === 'audio');

  const fps = frameRateOf(video);

  // A picture is not a video, whatever ffprobe will say about its length: a
  // JPEG is read by the image demuxer and given a duration of a frame, a PNG
  // by a pipe demuxer and given none. Cover art on a sound file is a video
  // stream flagged as an attached picture. Both are named here, once.
  const formatName = String((info.format && info.format.format_name) || '');
  const coverArt = Boolean(video && video.disposition && Number(video.disposition.attached_pic) === 1);
  const oneFrame = Boolean(video && Number(video.nb_frames) === 1)
    && !(Number(info.format && info.format.duration) > 0.1);
  const still = Boolean(video) && !coverArt
    && (/^image2|_pipe$/i.test(formatName.split(',')[0]) || oneFrame);

  // Its size as shown, and how to read it whole and upright: a phone photo is
  // turned by a tag, and a HEIC is a grid of tiles. A sound file's cover is
  // measured as it is.
  const shown = coverArt ? null : picture(real, info);
  const { input, stream, filters } = shown || {};

  return {
    width: (shown || video || {}).width || 0,
    height: (shown || video || {}).height || 0,
    input,
    stream,
    filters,
    hdr: still ? null : hdr(video),
    pixFmt: video && video.pix_fmt,
    colorSpace: video && video.color_space,
    colorRange: video && video.color_range,
    animated: /^gif$/i.test(formatName) && Number(video && video.nb_frames) > 1,
    // Only a PNG that moves is read as this; its count of pictures is not told.
    apng: /^apng$/i.test(formatName),
    still,
    coverArt,
    format: formatName,
    // A real stretch of moving picture, as against a picture or a sound file.
    moving: Boolean(video) && !still && !coverArt && (Number(info.format && info.format.duration) || 0) > 0.1,
    // A gif or an apng is a picture that happens to move, and fine as either.
    animatedPicture: /^(gif|apng)$/i.test(formatName.split(',')[0]),
    duration: Number(info.format && info.format.duration) || 0,
    fps: Number.isFinite(fps) && fps > 0 ? fps : 30,
    hasVideo: Boolean(video),
    hasAudio: Boolean(audio),
  };
}

/*
 * The length of a recording whose file does not say it, as a browser's often
 * does not: the time of every packet is read, and nothing is decoded. Its rate
 * is then counted too, where the file only names its clock (1000 a second).
 */
async function readThrough(ffprobe, file, video) {
  const { out } = await runCapture(ffprobe, ['-v', 'error', '-show_entries', 'packet=stream_index,pts_time,duration_time', '-of', 'csv=p=0', whole(file)]);
  let first = Infinity;
  let end = 0;
  let from = Infinity;
  let to = 0;
  let pictures = 0;
  for (const line of out.split('\n')) {
    const [stream, at, lasts] = line.split(',').map(Number);
    if (!Number.isFinite(at)) continue;
    first = Math.min(first, at);
    end = Math.max(end, at + (lasts > 0 ? lasts : 0));
    if (stream !== Number(video.stream)) continue;
    pictures++;
    from = Math.min(from, at);
    to = Math.max(to, at);
  }
  if (!pictures) return;
  const gap = pictures > 1 && to > from ? (to - from) / (pictures - 1) : 1 / video.fps;
  if (video.fps >= MAX_PLAUSIBLE_FPS) video.fps = Math.min(MAX_PLAUSIBLE_FPS, Math.round(1000 / gap) / 1000);
  video.duration = Math.max(end, to + gap) - first;
  video.moving = video.duration > 0.1;
}

/**
 * Measure everything a job reads, once.
 *
 * `bins` is the ffprobe path, or an object carrying one. The base video is
 * measured because its size is the frame and its length is the timeline; every
 * asset is measured because a picture's proportions decide how tall it is on
 * screen, and a clip's length decides whether it can fill the window it was
 * given.
 *
 * A shape has nothing to measure, so its slot comes back null and stays lined
 * up with the layer it belongs to by position. A layer whose file cannot be
 * read comes back null as well rather than taking the whole probe down with
 * it: the rest of the composition is still worth showing, and validate() will
 * say what is missing.
 */
async function probe(bins, job) {
  const ffprobe = typeof bins === 'string' ? bins : bins.ffprobe;
  const j = job || {};

  const video = await probeOne(ffprobe, j.video);
  // The file underneath has to be a video. Refused here so the command line
  // and the window, which both measure through this, say the same thing.
  const name = path.basename(String(j.video));
  if (video.coverArt) {
    throw Object.assign(new Error(say().t('{name} is a sound file with a picture attached, not a video, so there is nothing to put anything on over time. The file underneath has to be a video.', { name })), { code: 'not-a-video' });
  }
  if (video.still) {
    throw Object.assign(new Error(say().t('{name} is a still picture, not a video, so there is nothing to put anything on over time. The file underneath has to be a video. A picture goes on top.', { name })), { code: 'not-a-video' });
  }
  if (!video.hasVideo) {
    throw Object.assign(new Error(say().t('{name} is not a video: there is no picture in it. The file underneath has to be a video.', { name })), { code: 'not-a-video' });
  }

  if (!(video.duration > 0) && /matroska/.test(video.format)) await readThrough(ffprobe, j.video, video);

  const overlays = [];
  for (const ov of Array.isArray(j.overlays) ? j.overlays : []) {
    if (!ov || ov.kind === 'shape' || !ov.path) {
      overlays.push(null);
      continue;
    }
    // A layer that can't be read is an error now, named. It used to be
    // dropped here as null, and the encode then failed later on with raw
    // ffmpeg output that never said which file was bad.
    const m = await probeOne(ffprobe, ov.path, true);
    // ffprobe "reads" a file that only looks like an image (a broken JPEG)
    // and reports a 0x0 picture, which ffmpeg then fails on mid-encode.
    if (!(m && m.width > 0 && m.height > 0)) {
      throw Object.assign(new Error(say().t('The layer {name} has no picture in it that can be read.', { name: path.basename(ov.path) })), { unreadable: 'layer', file: path.basename(ov.path), noPicture: !m.hasVideo });
    }
    overlays.push(m);
  }

  // An ffmpeg without the two filters leaves HDR as it was, and says so.
  if (bins.ffmpeg && !(await canConvert(bins.ffmpeg))) {
    for (const m of [video, ...overlays]) if (m && m.hdr) { m.hdr = null; m.hdrKept = true; }
  }

  return { video, overlays };
}

/** The arguments for one picture of a file, as a JPEG: small for a clip's layer tile, larger for a picture the page cannot decode. */
async function frameArgs(ffprobe, file, scale = 'scale=208:-2') {
  const m = await probeOne(ffprobe, file, true);
  return [
    '-hide_banner', '-loglevel', 'error', ...(m.still ? [] : ['-ss', '0.1']), ...m.input,
    '-filter_complex', graph(m, 0, scale),
    '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'mjpeg', '-q:v', '5', '-',
  ];
}

// ---------- running ffmpeg ----------

function run(bin, args, { onProgress, durationSec, ctl } = {}) {
  return new Promise((resolve, reject) => {
    // Cancelled before there was anything to kill, so start nothing.
    if (ctl && ctl.cancelled) return reject(Object.assign(new Error(say().t('Cancelled')), { cancelled: true }));
    const child = spawn(bin, args, { windowsHide: true });
    if (ctl) ctl.child = child;
    let stderr = '';

    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        if (!onProgress || !durationSec) return;
        // -progress emits key=value lines, which beats scraping the banner.
        for (const line of String(chunk).split('\n')) {
          const m = /^out_time_us=(\d+)/.exec(line.trim());
          if (m) onProgress(Math.max(0, Math.min(1, Number(m[1]) / 1e6 / durationSec)));
        }
      });
    }

    // Keep the tail only. A failing ffmpeg says why in the last few lines and a
    // working one can produce megabytes we would otherwise hold in memory.
    if (child.stderr) child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });

    child.on('error', reject);
    child.on('close', (code) => {
      if (ctl) ctl.child = null;
      if (ctl && ctl.cancelled) return reject(Object.assign(new Error(say().t('Cancelled')), { cancelled: true }));
      if (code !== 0) {
        const why = stderr.trim().split('\n').filter(Boolean).slice(-3).join('\n');
        return reject(Object.assign(new Error(why || say().t('ffmpeg exited with {code}', { code })), { code, stderr }));
      }
      resolve();
    });
  });
}

/**
 * Lay the layers on and write the result.
 *
 * ffmpegPath  the binary
 * job          the composition
 * opts.out     where the finished video goes
 *
 * Two safety rules apply here and are deliberately not delegated: the never
 * overwrite guarantee is worth more than the cost of checking it twice, and a
 * check that only happens in plan.js stops happening the day something calls
 * the engine directly.
 *
 *   1. The destination is put to plan.isSafeOutput before anything is spawned,
 *      against every file the job reads. Not just the video underneath: an
 *      overlay asset is somebody's logo or somebody's photograph, and it is
 *      exactly as irreplaceable as their footage. The list comes from
 *      plan.inputPaths rather than from a second list kept here, which cannot
 *      then fall behind the layers it is meant to describe.
 *   2. ffmpeg writes to a temp name beside the destination, which is then
 *      renamed into place. Cancelling or crashing halfway leaves a part file,
 *      never a truncated video sitting where a finished one was. If the
 *      destination appears in the meantime the rename is abandoned rather than
 *      forced.
 *
 * The temp file sits in the destination folder rather than the system temp
 * folder on purpose: rename is only atomic within one filesystem, and moving a
 * finished video across volumes is both slow and interruptible, which is the
 * exact thing being avoided. It keeps the destination's own extension too,
 * because ffmpeg picks the container from the name it is writing to, and a
 * temp file called .part.mp4 would put an mp4 inside a file named .mkv.
 */
// What ffmpeg says when a container cannot hold the codec being copied in.
// Only ffmpeg's own words for "this container cannot hold that sound". A loose
// pattern (anything mentioning audio, any failed header) would retry, and hide
// the real error behind the retry's, for a bad color or a full disk.
// Mac and Windows treat two names that differ only by case as one file.
const CASE_BLIND = process.platform === 'darwin' || process.platform === 'win32';

const AUDIO_COPY_FAILURE = /codec not currently supported in container|could not find tag for codec|tag \S+ incompatible with output codec/i;

/** The measurements with every SVG layer drawn into dir at the size it is laid, and read from there. */
function drawSvgs(job, measurements, dir) {
  const overlays = (measurements.overlays || []).map((m, i) => {
    if (!m || !m.svg) return m;
    const png = path.join(dir, `layer-${i + 1}.png`);
    fs.writeFileSync(png, drawnSvg(job.overlays[i].path, plan.pixelBox(job.overlays[i], measurements.video, m).width));
    return { ...m, input: ['-i', whole(png)] };
  });
  return { ...measurements, overlays };
}

async function composite(ffmpegPath, job = {}, measurements = {}, opts = {}, onProgress = () => {}) {
  const out = opts.out;
  if (!out) throw new Error(say().t('Nowhere to save to'));

  const problems = plan.validate(job, measurements, { caseBlind: CASE_BLIND }).filter((p) => p.level === 'error');
  if (problems.length) throw new Error(problems[0].message);

  const sources = plan.inputPaths(job);
  // Ahead of the safety check, which refuses it too but would give a reason
  // that is not true of it.
  if (plan.isDeviceName(out)) {
    throw new Error(say().t('{name} is a name Windows keeps for a device, so nothing would be saved. Choose another name.', { name: path.basename(out) }));
  }
  if (!plan.isSafeOutput(out, sources, { caseBlind: CASE_BLIND })) {
    throw new Error(say().t('That would write over one of the files this is reading'));
  }
  if (fs.existsSync(out)) throw new Error(say().t('There is already a file there'));
  // Before ffmpeg starts, whose own complaint would name the hidden part file.
  if (!fs.existsSync(path.dirname(out))) {
    throw new Error(say().t('The folder {folder} does not exist.', { folder: path.dirname(out) }));
  }

  const ctl = opts.ctl || control();
  const dir = path.dirname(out);
  const ext = plan.nameExtension(out) || ((plan.OUTPUT_FORMATS[job.output && job.output.format] || {}).ext) || '.mp4';
  // Hidden, and carrying the name it was meant to become, so one left behind
  // by a crash says what it was and can be moved by hand.
  const tmp = path.join(dir, `.justoverlay-unfinished-${path.basename(out, plan.nameExtension(out))}-${process.pid}-${Date.now()}.part${ext}`);
  // Before ffmpeg starts, whose own complaint would name the hidden part file
  // and not the folder: make the part file here, and say so in plain words if
  // the folder will not take it. ffmpeg then writes over this empty file.
  try {
    fs.closeSync(fs.openSync(tmp, 'wx'));
  } catch (err) {
    const vars = { folder: dir, reason: String(err.message || err.code) };
    if (err.code === 'EROFS') throw new Error(say().t('Nothing can be saved in {folder}: it is read only. Choose another folder.', vars));
    if (err.code === 'EACCES' || err.code === 'EPERM') throw new Error(say().t('Nothing can be saved in {folder}: you do not have permission to write there. Choose another folder.', vars));
    throw new Error(say().t('Nothing can be saved in {folder}: {reason}. Choose another folder.', vars));
  }
  ctl.part = tmp;

  let durationSec = 0;
  let drawnIn = null;
  try {
    if ((measurements.overlays || []).some((m) => m && m.svg)) drawnIn = fs.mkdtempSync(path.join(os.tmpdir(), 'justoverlay-'));
    const measured = drawnIn ? drawSvgs(job, measurements, drawnIn) : measurements;
    const attempt = (audio) => {
      const built = buildComposite(job, measured, { ...opts, audio });
      durationSec = built.durationSec;
      return run(ffmpegPath, [...built.args, whole(tmp)], {
        durationSec: built.durationSec,
        ctl,
        onProgress: (v) => onProgress({ stage: say().t('Laying it on'), progress: v }),
      });
    };

    const wanted = opts.audio || DEFAULTS.audio;
    try {
      await attempt(wanted);
    } catch (err) {
      // Copying the sound across is the right thing to try first and the wrong
      // thing to insist on: a container cannot hold every codec a camera or a
      // browser might have recorded. One retry, re-encoding to aac, and only
      // when copying was what was asked for and the run was not cancelled.
      if (err.cancelled || ctl.cancelled || wanted !== 'copy') throw err;
      // Only when the failure reads like the container refusing the sound.
      // Anything else (a bad color, a full disk) would fail the same way a
      // second time, after a whole second encode, and report the retry's
      // error rather than the real one.
      if (!AUDIO_COPY_FAILURE.test(String(err.stderr || err.message))) throw err;
      await attempt('aac');
    }
  } catch (err) {
    // A failed or cancelled run leaves a part file worth nothing, and it is the
    // only thing this function ever deletes.
    try { fs.unlinkSync(tmp); } catch { /* already gone, or never written */ }
    ctl.part = null;
    throw err;
  } finally {
    if (drawnIn) fs.rmSync(drawnIn, { recursive: true, force: true });
  }
  ctl.part = null;

  /*
   * Last look before the move.
   *
   * If something else claimed the name while ffmpeg was working, stop. The
   * finished video is right there in the temp file and can be moved by hand;
   * whatever appeared at the destination may be the only copy of itself. So the
   * part file is deliberately left in place here rather than cleaned up, and
   * the message says where it is.
   */
  if (fs.existsSync(out)) {
    throw Object.assign(
      new Error(say().t('Something else wrote to {name} while this was running, so it was left alone. Your video is at {tmp}', { name: path.basename(out), tmp })),
      { partial: tmp },
    );
  }
  try {
    fs.renameSync(tmp, out);
  } catch (err) {
    // Windows refuses the rename while a virus scanner or a player still has
    // the new file open. The video is finished, so say where it is rather
    // than leave a raw EPERM and a stray part file nobody can find.
    throw Object.assign(
      new Error(say().t('The video finished but could not be moved to {name} ({reason}). It is at {where}', { name: path.basename(out), reason: err.code || err.message, where: tmp })),
      { partial: tmp },
    );
  }

  onProgress({ stage: say().t('Done'), progress: 1 });
  return { path: out, durationSec };
}

module.exports = {
  DEFAULTS,
  AUDIO_MODES,
  buildComposite,
  AUDIO_COPY_FAILURE,
  CASE_BLIND,
  escapeFilterValue,
  positionExpression,
  probe,
  frameArgs,
  drawnSvg,
  composite,
  control,
};

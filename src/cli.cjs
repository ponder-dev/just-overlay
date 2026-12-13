#!/usr/bin/env node
'use strict';

/*
 * Just Overlay on the command line.
 *
 * The decisions live in plan.js and the ffmpeg work in engine.cjs, neither of
 * which knows anything about Electron, so this is a wrapper rather than a
 * second implementation. The app and this produce identical output for
 * identical input, which is the whole reason those two modules are kept
 * Electron free.
 *
 * --job matters more here than it does in the sibling tools. A composition is
 * a list of layers, each with a position, a size, a window and a way of
 * arriving, and that is genuinely awkward to say in flags and completely
 * natural to say in an object. The app hands out exactly that object, so a
 * composition built by hand in the window can be re-run here, or run against a
 * second video, or run against a hundred of them from a loop.
 *
 * It follows the command-line contract every Just tool keeps: --json is results out and only ever
 * output, the composition comes in with --job, and --help, --version and
 * --describe answer before anything else is looked at.
 *
 * Without --json the result path goes to stdout so it pipes, and progress goes
 * to stderr, so the two can be told apart by a script as easily as by a person.
 */

const fs = require('node:fs');
const path = require('node:path');

const plan = require('./plan.js');
const engine = require('./engine.cjs');
const binaries = require('./binaries.cjs');

// Inside a packaged app the extras sit in the app's resources folder (as
// extraResources put them), not in vendor/. Run that way, by the tool belt or
// anyone, process.resourcesPath says where; under plain node it is undefined
// and only vendor/ is looked in.
const packaged = (name) => (process.resourcesPath ? [path.join(process.resourcesPath, name)] : []);
const VENDOR = [...packaged('ffmpeg'), path.join(__dirname, '..', 'vendor', 'ffmpeg')];
const PKG = require('../package.json');
const VERSION = PKG.version;

// mac and windows treat two names differing only by case as the same file, so
// the overwrite guard has to as well, or it will wave through CLIP.MP4 as a
// place to write over clip.mp4.
const CASE_BLIND = process.platform === 'darwin' || process.platform === 'win32';

/* --- reading what plan.js offers --------------------------------------- */

// Keyed objects there so the app can show a label with each; the names are all
// the command line needs. Read rather than repeated, so a kind or an animation
// added to plan.js is offered here without this file being touched.
const FORMATS = Object.keys(plan.OUTPUT_FORMATS);
const ANIMATIONS = Object.keys(plan.ANIMATIONS);
const SLIDES = Object.keys(plan.SLIDE_DIRECTIONS);

// What goes in. The command line itself filters nothing by extension: ffmpeg
// is asked, and a file it cannot read is refused by name. These are the ones
// the window's pickers offer, which is what --describe can honestly promise.
const VIDEO_EXTENSIONS = ['.mp4', '.mov', '.m4v', '.mkv', '.webm', '.avi'];
const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.bmp', '.tif', '.tiff'];

/*
 * Every option, once. --help is printed from this and --describe is built from
 * it, so the two cannot drift apart (CONTRACT.md section 3). The group is the
 * heading it sits under in --help.
 */
const OPTIONS = [
  { group: 'layers', flags: ['--image'], name: 'image', metavar: 'file', type: 'path', repeatable: true, help: 'a picture: a logo, a signature, a photograph' },
  { group: 'layers', flags: ['--video'], name: 'video', metavar: 'file', type: 'path', repeatable: true, help: 'a clip, laid on top. Its own sound is not used' },
  { group: 'layers', flags: ['--shape'], name: 'shape', type: 'boolean', repeatable: true, help: 'a solid block of color' },

  { group: 'layer', flags: ['--at'], name: 'at', metavar: 'x,y', type: 'string', default: `${plan.DEFAULT_OVERLAY.x},${plan.DEFAULT_OVERLAY.y}`, help: 'the top left corner. 0,0 is the top left of the frame, 1,1 the bottom right. Each number runs from -0.4 to 1: a layer may hang off the edge as far as -0.4, and 1 is the far edge.' },
  { group: 'layer', flags: ['--size'], name: 'size', metavar: 'w[,h]', type: 'string', default: String(plan.DEFAULT_OVERLAY.w), help: 'width, as a fraction of the frame width. A picture or a clip keeps the proportions of the file inside it, so takes one number; a shape has a height of its own (0.12 unless given) and may take two.' },
  { group: 'layer', flags: ['--from'], name: 'from', metavar: 'time', type: 'string', default: '0', help: 'when it appears. Seconds, mm:ss or hh:mm:ss.' },
  { group: 'layer', flags: ['--until'], name: 'until', metavar: 'time', type: 'string', default: null, help: 'when it goes away. Left off, it stays to the end.' },
  { group: 'layer', flags: ['--arrive'], name: 'arrive', metavar: 'name', type: 'string', values: ANIMATIONS, default: plan.DEFAULT_OVERLAY.animIn, help: `how it appears. One of: ${ANIMATIONS.join(', ')}` },
  { group: 'layer', flags: ['--depart'], name: 'depart', metavar: 'name', type: 'string', values: ANIMATIONS, default: plan.DEFAULT_OVERLAY.animOut, help: 'how it goes away. Same list.' },
  { group: 'layer', flags: ['--slide-from'], name: 'slide-from', metavar: 'side', type: 'string', values: SLIDES, default: plan.DEFAULT_OVERLAY.slideFrom, help: `which side a slide comes from, and goes back to. One of: ${SLIDES.join(', ')}` },
  { group: 'layer', flags: ['--opacity'], name: 'opacity', metavar: 'n', type: 'number', default: plan.DEFAULT_OVERLAY.opacity, help: '0 to 1. A fade arrives at this rather than at full.' },
  { group: 'layer', flags: ['--rotate'], name: 'rotate', metavar: 'deg', type: 'number', default: 0, help: 'a tilt, clockwise. Not for shapes, which are refused if they carry one.' },
  { group: 'layer', flags: ['--color'], name: 'color', metavar: 'name', type: 'string', default: plan.DEFAULT_OVERLAY.color, help: 'shapes only. An ffmpeg color name, or a hex value.' },
  { group: 'layer', flags: ['--outline'], name: 'outline', metavar: 'px', type: 'number', default: null, help: 'shapes only. Pixels of edge, for a hollow shape.' },
  { group: 'layer', flags: ['--to'], name: 'to', metavar: 'x,y,w,h', type: 'string', default: null, help: 'shapes only. A rectangle to travel to while it is on screen. See "What a moving shape costs" below.' },

  { group: 'job', flags: ['--format'], name: 'format', metavar: 'name', type: 'string', values: FORMATS, default: 'mp4', help: `what to write. One of: ${FORMATS.join(', ')}. A file name ending in .mp4, .mov or .mkv decides it instead; any other ending is refused.` },
  { group: 'job', flags: ['-o', '--output', '--out'], name: 'output', metavar: 'path', type: 'path', default: null, help: 'where to write. Defaults to name-overlay.mp4 beside the video, then name-overlay 2.mp4 and so on. Never one of the files being read, and never a file that is already there: it refuses instead. "-" is refused, because a finished video has to be written to a file before it can be read.' },
  { group: 'job', flags: ['--job'], name: 'job', metavar: 'file|-', type: 'path', default: null, help: 'read the whole composition from a JSON file, "-" for standard input. A video named as well wins, which is how one composition runs against a folder full of footage. --format and --output win too.' },
  { group: 'job', flags: ['--lossless'], name: 'lossless', type: 'boolean', help: 'write a lossless intermediate (x264 at quantiser 0, sound copied) instead of a file to deliver, for something else to work on next. Much bigger, and not every player opens it.' },
  { group: 'job', flags: ['--dry-run'], name: 'dry-run', type: 'boolean', help: 'measure the files, print the layers and a fair copy of the ffmpeg command it would run, and write nothing at all. The copy is quoted for a POSIX shell and names the output, where a real run writes a temporary file beside it first. With --json, that plan is the result.' },

  { group: 'common', flags: ['--json'], name: 'json', type: 'boolean', help: 'results as JSON lines on stdout' },
  { group: 'common', flags: ['--progress'], name: 'progress', type: 'boolean', help: 'with --json, progress as JSON lines on stderr' },
  { group: 'common', flags: ['--quiet'], name: 'quiet', type: 'boolean', help: 'nothing on stderr but errors' },
  { group: 'common', flags: ['-h', '--help'], name: 'help', type: 'boolean', help: 'this, and nothing else' },
  { group: 'common', flags: ['-V', '--version'], name: 'version', type: 'boolean', help: 'the version number' },
  { group: 'common', flags: ['--describe'], name: 'describe', type: 'boolean', help: 'what this command line accepts, as JSON' },
];

const GROUPS = {
  layers: 'Layers',
  layer: 'Describing a layer',
  job: 'The whole job',
  common: 'Every Just tool has these',
};

const EXIT = [
  { code: 0, meaning: 'Done. The finished video was written, or with --dry-run, the plan was worked out.' },
  { code: 1, meaning: 'Failed. Nothing was written.' },
  { code: 2, meaning: 'Usage: a bad option or value, a bad composition, a missing file, or an output it will not write to. Nothing was started.' },
  { code: 129, meaning: 'Stopped by a hang-up. Part files removed.' },
  { code: 130, meaning: 'Stopped with Ctrl-C. Part files removed.' },
  { code: 143, meaning: 'Stopped by a terminate signal. Part files removed.' },
];

// The words on an error line's `code`, with the exit each comes with. A system
// error code such as ENOENT can also turn up, for something not foreseen; the
// exit is then 1.
const ERROR_CODES = [
  { code: 'usage', exit: 2, meaning: 'a bad option or value; nothing was started' },
  { code: 'no-such-file', exit: 2, meaning: 'a file named does not exist' },
  { code: 'bad-job', exit: 2, meaning: 'the composition (flags or --job) is wrong: it names something that cannot be done' },
  { code: 'output-refused', exit: 2, meaning: 'the output would write over a file, is a folder, an unwritable place or not mp4, mov or mkv' },
  { code: 'no-ffmpeg', exit: 1, meaning: 'ffmpeg or ffprobe was not found' },
  { code: 'unreadable', exit: 1, meaning: 'a file could not be read as media' },
  { code: 'not-a-video', exit: 1, meaning: 'the file underneath is a picture or a sound file, not a video' },
  { code: 'stopped', exit: '129, 130 or 143', meaning: 'stopped by a signal; nothing was written' },
  { code: 'failed', exit: 1, meaning: 'ffmpeg failed or something else went wrong' },
];

// Shown in --help and given in --describe, from the one object.
const EXAMPLE_JOB = {
  video: 'clip.mp4',
  overlays: [
    { kind: 'image', path: 'logo.png', x: 0.05, y: 0.05, w: 0.2, start: 0, end: 8, animIn: 'fade', animOut: 'fade', opacity: 0.9 },
    { kind: 'shape', color: 'black', opacity: 0.55, x: 0, y: 0.82, w: 1, h: 0.18 },
  ],
  output: { format: 'mp4' },
};

const JOB_HELP = 'The same object the app uses. Layers bottom of the stack first, last one on top. Anything left out takes its default, so a layer can be three fields long. "output" may name a "format" and a "path", which --format and -o override. Relative paths are read from the folder this is run in, not the folder the JSON file is in.';

/* --- help --------------------------------------------------------------- */

function wrap(text, width) {
  const lines = [];
  let line = '';
  for (const word of String(text).split(/\s+/)) {
    if (line && line.length + 1 + word.length > width) { lines.push(line); line = word; }
    else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines;
}

function renderOptions(group) {
  const LEFT = 24;
  return OPTIONS.filter((o) => o.group === group).map((o) => {
    const left = `  ${o.flags.join(', ')}${o.metavar ? ` <${o.metavar}>` : ''}`;
    const body = wrap(o.help, 78 - LEFT);
    const first = left.length < LEFT ? left.padEnd(LEFT) + body[0] : `${left}\n${' '.repeat(LEFT)}${body[0]}`;
    return [first, ...body.slice(1).map((l) => ' '.repeat(LEFT) + l)].join('\n');
  }).join('\n');
}

// The example composition as a person would write it: one line a layer where
// it fits, broken after a comma where it does not. Printed from the same
// object --describe gives, so the two cannot disagree.
function compactJson(job) {
  const flat = (o) => `{ ${Object.entries(o).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(', ')} }`;
  const fit = (text, first, rest) => {
    const lines = [];
    let line = first;
    for (const piece of text.split(/(?<=,) /)) {
      if (line.trim() && line.length + piece.length + 1 > 78) { lines.push(line.trimEnd()); line = rest; }
      line += `${piece} `;
    }
    lines.push(line.trimEnd());
    return lines.join('\n');
  };
  const out = ['  {'];
  const keys = Object.keys(job);
  keys.forEach((k, i) => {
    const comma = i < keys.length - 1 ? ',' : '';
    const v = job[k];
    if (Array.isArray(v)) {
      out.push(`    ${JSON.stringify(k)}: [`);
      v.forEach((o, j) => out.push(fit(flat(o) + (j < v.length - 1 ? ',' : ''), '      ', '        ')));
      out.push(`    ]${comma}`);
    } else {
      out.push(`    ${JSON.stringify(k)}: ${v && typeof v === 'object' ? flat(v) : JSON.stringify(v)}${comma}`);
    }
  });
  out.push('  }');
  return out.join('\n');
}

function usage() {
  return `Just Overlay ${VERSION}
Put things on top of a video.

  justoverlay <video> [options]
  justoverlay clip.mp4 --image logo.png --at 0.05,0.05 --size 0.2
  justoverlay clip.mp4 --job composition.json -o done.mp4
  cat composition.json | justoverlay clip.mp4 --job - --dry-run

${GROUPS.layers}
  Layers are stacked in the order you name them, so the last one named is the
  one on top. --at, --size and everything under "Describing a layer" belong
  to the layer they follow, so each one is set up right after it is named.

${renderOptions('layers')}

${GROUPS.layer}
  Positions and sizes are fractions of the frame, so the same composition
  works on a phone recording and on 4K without being redone.

${renderOptions('layer')}

${GROUPS.job}
${renderOptions('job')}

${GROUPS.common}
${renderOptions('common')}

The composition, for --job
${compactJson(EXAMPLE_JOB)}
${wrap(JOB_HELP, 76).map((l) => `  ${l}`).join('\n')}

What a moving shape costs
  ffmpeg works a drawn shape's geometry out once, so a shape cannot move. A
  shape given --to is emitted as many still copies instead, each shown for its
  own slice of time, and the gating does the animating. It works, it is the
  only thing that works, and it is expensive: every step is a filter node. One
  shape that travels is held to ${plan.MAX_SHAPE_STEPS} of them and the whole job to ${plan.MAX_TOTAL_SHAPE_STEPS} between them.
  A shape that only fades or slides costs a handful, not that many: it is cut
  finely for the third of a second of each fade and left as one box between.
  Past the limit this refuses, rather than building a graph that takes longer
  to set up than the video takes to make, because ffmpeg accepts a long graph
  without complaint and then spends the time. Use it for an accent.

  A picture given --arrive slide really does move, and costs nothing: the
  filter that places a picture re-reads its position every frame.

What this does not do
  Place things, time them, and animate them in and out. That is the whole of
  it, on purpose. No blend modes beyond opacity, no keyframes, no easing
  curves, no masks, no motion tracking, no chroma key. Those belong to a
  compositor, and there are good ones. A layer's own soundtrack is never
  mixed in either: this is a picture tool, and the sound under the video is
  copied across untouched.

Exit status: 0 done, 1 failed, 2 usage, 129, 130 or 143 stopped by a signal.
Your video and everything you put on it are only ever read. Nothing is written
over, and nothing is uploaded: this makes no network connection of any kind.`;
}

function describe() {
  return {
    schema: 'ponderdev.cli-describe/1',
    name: 'justoverlay',
    product: 'Just Overlay',
    version: VERSION,
    licence: PKG.license,
    // The kit the app is built with (decided 2026-11-20), from the kit's own copy.
    kit: require('./kit/scan.cjs').VERSION,
    command: 'justoverlay',
    job: 'Put pictures, a second video or shapes on top of a video, placed, timed and faded or slid in and out.',
    network: false,
    accepts: { mediaTypes: ['video/*'], extensions: VIDEO_EXTENSIONS },
    // Not the input the belt chains through, but files the command line reads.
    layerFiles: {
      image: { mediaTypes: ['image/*'], extensions: IMAGE_EXTENSIONS },
      video: { mediaTypes: ['video/*'], extensions: VIDEO_EXTENSIONS },
    },
    emits: {
      mediaTypes: ['video/mp4', 'video/quicktime', 'video/x-matroska'],
      extensions: FORMATS.map((f) => plan.OUTPUT_FORMATS[f].ext),
    },
    arguments: [{ name: 'video', type: 'path', required: false, repeatable: false, help: 'the video underneath. May be left out when --job names one; named as well, it wins' }],
    options: OPTIONS.map(({ group, ...o }) => o),
    jobFile: { flag: '--job', help: JOB_HELP, example: EXAMPLE_JOB },
    output: {
      default: 'name-overlay.mp4 beside the video, in the chosen format',
      taken: 'name-overlay 2.mp4, then 3, never over an existing file or anything the job reads',
    },
    result: {
      fields: {
        input: 'path', output: 'path', bytes: 'integer', format: 'string', lossless: 'boolean',
        width: 'integer', height: 'integer', durationSec: 'number', layers: 'integer', notes: 'array',
      },
      dryRunFields: { dryRun: 'boolean', input: 'path', output: 'path', format: 'string', lossless: 'boolean', width: 'integer', height: 'integer', durationSec: 'number', layers: 'array', command: 'array', notes: 'array' },
    },
    // The desktop app carries ffmpeg; the npm command line uses the one on the
    // PATH, and says how to install it if there is none.
    needs: [
      { id: 'ffmpeg', kind: 'binary', bundled: 'in the desktop app; the npm install uses ffmpeg from the PATH' },
      { id: 'ffprobe', kind: 'binary', bundled: 'in the desktop app; the npm install uses ffprobe from the PATH' },
    ],
    io: {
      stdin: 'read only with --job -',
      stdout: 'JSON lines with --json; otherwise the path written, or the plan with --dry-run',
      stderr: 'progress, notes and messages for people; progress as JSON lines with --json --progress',
    },
    exitCodes: EXIT,
    // The `code` word on an error line, which is what a script branches on.
    errorCodes: ERROR_CODES,
    guarantees: [
      'never writes over an input, any file laid on top included, or over an existing file',
      'writes to a temporary name beside the result and renames it at the end, so a stopped run leaves nothing at the result; a run killed outright (power loss, kill -9) can leave a hidden .justoverlay-unfinished-*.part file there, which is safe to delete',
      'the sound under the video is copied, never changed; a layer\'s own sound is never used',
      'nothing is uploaded: no network connection of any kind',
    ],
  };
}

/* --- parsing ----------------------------------------------------------- */

// Something the person asked for that cannot be done as asked. Exit 2, and
// nothing has been started when one is thrown.
class UsageError extends Error {
  constructor(message, code = 'usage') {
    super(message);
    this.code = code;
  }
}

/** Seconds from "12", "1:23" or "1:02:03.5". */
function parseTime(text) {
  const parts = String(text).trim().split(':');
  // Whole hours and minutes; only the seconds, the last part, may have a point.
  const wellFormed = parts.every((p, i) => (i === parts.length - 1 ? /^\d+(\.\d+)?$/ : /^\d+$/).test(p));
  if (parts.length > 3 || !wellFormed) {
    throw new UsageError(`"${text}" is not a time. Use seconds, mm:ss or hh:mm:ss.`);
  }
  // Only the first part may run past 59: "1:75" is a typo, not 2:15.
  if (parts.slice(1).some((p) => Number(p) >= 60)) {
    throw new UsageError(`"${text}" is not a time. Minutes and seconds after a colon run from 0 to 59.`);
  }
  return parts.reduce((totalSec, p) => totalSec * 60 + Number(p), 0);
}

function parseNumbers(flag, text, howMany) {
  const parts = String(text).split(',').map((p) => p.trim());
  const values = parts.map(Number);
  if (!howMany.includes(parts.length) || values.some((n) => !Number.isFinite(n)) || parts.some((p) => p === '')) {
    const wanted = howMany.join(' or ');
    throw new UsageError(`${flag} ${text}: ${wanted} numbers separated by commas.`);
  }
  return values;
}

function oneOf(what, value, allowed) {
  const found = allowed.find((a) => a.toLowerCase() === String(value).toLowerCase());
  if (!found) throw new UsageError(`${what} ${value}: pick one of ${allowed.join(', ')}.`);
  return found;
}

function parseArgs(argv) {
  const parsed = {
    video: null, overlays: [], format: undefined, output: null,
    job: null, dryRun: false, quiet: false, json: false, progress: false, lossless: false,
  };
  // Which layer the layer options are describing. Null until one is named,
  // which is what makes "--at before any layer" a sentence rather than a
  // silent no-op.
  let layer = null;
  let positional = false;

  const addLayer = (kind, file) => {
    layer = { ...plan.DEFAULT_OVERLAY, kind, path: file || null };
    if (kind === 'shape') layer.h = 0.12;
    parsed.overlays.push(layer);
    return layer;
  };
  const describes = (flag) => {
    if (!layer) {
      throw new UsageError(`${flag} describes a layer, so it goes after the layer it describes.`);
    }
    return layer;
  };

  for (let i = 0; i < argv.length; i++) {
    let flag = argv[i];
    let inline = null;
    if (!positional && flag.startsWith('--') && flag.indexOf('=') > 2) {
      inline = flag.slice(flag.indexOf('=') + 1);
      flag = flag.slice(0, flag.indexOf('='));
    }
    // Any value at all, because a position may well be negative: --at -0.1,0.
    const value = () => {
      if (inline !== null) return inline;
      if (++i >= argv.length) throw new UsageError(`${flag} needs a value.`);
      return argv[i];
    };
    // A path, where an empty value or the next flag is a mistake rather than a
    // name: a script passing an empty variable must not get a file called
    // "--quiet", or the folder it was run in. dashOk lets "-" through.
    const pathValue = (dashOk) => {
      const v = value();
      if (v === '' || (v.startsWith('-') && !(dashOk && v === '-'))) throw new UsageError(`${flag} needs a value.`);
      return v;
    };

    // A flag that is on or off takes no value: "--dry-run=no" would otherwise
    // be read as --dry-run, the opposite of what was written.
    const BOOLEAN = new Set(['--dry-run', '--quiet', '--json', '--progress', '--lossless', '--shape']);
    if (!positional && inline !== null && BOOLEAN.has(flag)) {
      throw new UsageError(`${flag} takes no value, so ${flag}=${inline} is refused. Leave it off to turn it off.`);
    }

    if (positional) flag = `\0${flag}`;

    switch (flag) {
      case '--': positional = true; break;
      case '--dry-run': parsed.dryRun = true; break;
      case '--quiet': parsed.quiet = true; break;
      case '--json': parsed.json = true; break;
      case '--progress': parsed.progress = true; break;
      case '--lossless': parsed.lossless = true; break;
      case '--job': parsed.job = pathValue(true); break;
      // --out as well, because Just Fits spells it that way and a script that
      // drives both should not have to remember which is which.
      case '-o': case '--output': case '--out': parsed.output = pathValue(true); break;
      case '--format': parsed.format = oneOf('--format', value(), FORMATS); break;

      /* --- naming a layer --- */
      case '--image': addLayer('image', pathValue(false)); break;
      case '--video': addLayer('video', pathValue(false)); break;
      case '--shape': addLayer('shape', null); break;

      /* --- describing the layer just named --- */
      case '--at': {
        // describes() first, always. If the flag is in the wrong place that is
        // the thing to say, and a complaint about the value would send
        // somebody off correcting a number that was never the problem.
        const target = describes('--at');
        const [x, y] = parseNumbers('--at', value(), [2]);
        Object.assign(target, { x, y });
        break;
      }
      case '--size': {
        const target = describes('--size');
        const got = parseNumbers('--size', value(), [1, 2]);
        target.w = got[0];
        // A picture and a clip keep the proportions of the file inside them,
        // so a height given for one would be a number nothing reads.
        if (got.length === 2) {
          if (target.kind !== 'shape') {
            throw new UsageError('--size takes one number for a picture or a clip, because it keeps the shape of the file inside it. Two numbers is for --shape.');
          }
          target.h = got[1];
        }
        break;
      }
      case '--from': { const target = describes('--from'); target.start = parseTime(value()); break; }
      case '--until': { const target = describes('--until'); target.end = parseTime(value()); break; }
      case '--arrive': { const target = describes('--arrive'); target.animIn = oneOf('--arrive', value(), ANIMATIONS); break; }
      case '--depart': { const target = describes('--depart'); target.animOut = oneOf('--depart', value(), ANIMATIONS); break; }
      case '--slide-from': { const target = describes('--slide-from'); target.slideFrom = oneOf('--slide-from', value(), SLIDES); break; }
      case '--opacity': {
        const target = describes('--opacity');
        const [o] = parseNumbers('--opacity', value(), [1]);
        if (o < 0 || o > 1) throw new UsageError('--opacity runs from 0 to 1.');
        target.opacity = o;
        break;
      }
      case '--rotate': {
        const target = describes('--rotate');
        const [deg] = parseNumbers('--rotate', value(), [1]);
        if (target.kind === 'shape') {
          throw new UsageError(`Layer ${parsed.overlays.length} has --rotate, which does not apply to a shape: the filter that draws one takes a rectangle and nothing else.`);
        }
        target.rotate = deg;
        break;
      }
      case '--color': {
        const target = describes(flag);
        const v = value();
        // The next flag is not a colour: "--color --json" is a missing value.
        if (v === '' || v.startsWith('-')) throw new UsageError(`${flag} needs a value.`);
        target.color = v;
        break;
      }
      case '--outline': {
        const target = describes('--outline');
        const [px] = parseNumbers('--outline', value(), [1]);
        target.outline = px > 0 ? Math.round(px) : null;
        break;
      }
      case '--to': {
        const target = describes('--to');
        const [x, y, w, h] = parseNumbers('--to', value(), [4]);
        if (target.kind !== 'shape') {
          throw new UsageError(`Layer ${parsed.overlays.length} has --to, which travels a shape to another rectangle, and only a shape.`);
        }
        target.to = { x, y, w, h };
        break;
      }

      default: {
        const name = flag.startsWith('\0') ? flag.slice(1) : flag;
        if (!flag.startsWith('\0') && flag.startsWith('-') && flag !== '-') {
          throw new UsageError(`Unknown option "${flag}". Try --help.`);
        }
        if (name === '-') {
          throw new UsageError('The video underneath has to be a file: it is read more than once, and standard input can only be read once. --job - reads a composition from standard input.');
        }
        if (parsed.video) {
          // The likeliest way here since --json became output only.
          const hint = /\.json$/i.test(name) ? ` A composition file is read with --job ${name}.` : '';
          throw new UsageError(`There can only be one video underneath, and "${parsed.video}" was already named. Things laid on top are named with --image, --video or --shape.${hint}`);
        }
        parsed.video = name;
      }
    }
  }
  return parsed;
}

/* --- building the job --------------------------------------------------- */

async function readStdin() {
  let text = '';
  process.stdin.setEncoding('utf8');
  // Asynchronous, so a signal is still heard while a stalled pipe is waited on.
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

async function readJob(where) {
  // Reading a terminal would wait for typing nobody knows is wanted.
  if (where === '-' && process.stdin.isTTY) {
    throw new UsageError('--job - reads the composition from standard input, and nothing is piped in.', 'bad-job');
  }
  if (where !== '-' && !fs.existsSync(where)) {
    throw new UsageError(`No such file: ${where}`, 'no-such-file');
  }
  const text = where === '-' ? await readStdin() : fs.readFileSync(where, 'utf8');
  let read;
  try {
    read = JSON.parse(text);
  } catch (err) {
    throw new UsageError(`${where === '-' ? 'stdin' : where} is not valid JSON: ${err.message}`, 'bad-job');
  }
  if (!read || typeof read !== 'object' || Array.isArray(read)) {
    throw new UsageError(`${where === '-' ? 'stdin' : where} is not a composition: it should be one JSON object with "overlays" in it.`, 'bad-job');
  }
  return read;
}

// What a layer in a job file may say. Anything else is a mistake worth naming,
// because "Anything left out takes its default" must not also mean "anything
// misspelled is thrown away".
const LAYER_KEYS = new Set([...Object.keys(plan.DEFAULT_OVERLAY), 'animInSeconds', 'animOutSeconds', 'slideBy']);
const FLAG_TO_KEY = { at: '"x" and "y"', size: '"w" (and "h" for a shape)', from: '"start"', until: '"end"', arrive: '"animIn"', depart: '"animOut"', 'slide-from': '"slideFrom"', image: '"kind": "image" with a "path"', video: '"kind": "video" with a "path"' };

function checkJobShape(read) {
  const bad = (message) => new UsageError(message, 'bad-job');
  if (read.video != null && typeof read.video !== 'string') throw bad('"video" in the composition should be a file name.');
  if (read.overlays != null && !Array.isArray(read.overlays)) throw bad('"overlays" in the composition should be a list of layers.');
  if (read.output != null && (typeof read.output !== 'object' || Array.isArray(read.output))) throw bad('"output" in the composition should be an object, like { "format": "mp4" }.');
  const out = read.output || {};
  if (out.path != null && typeof out.path !== 'string') throw bad('"output.path" in the composition should be a file name.');
  if (out.format != null) {
    if (typeof out.format !== 'string') throw bad('"output.format" in the composition should be one of ' + FORMATS.join(', ') + '.');
    const found = FORMATS.find((f) => f === out.format.toLowerCase());
    if (!found) throw bad(`"output.format" is "${out.format}": pick one of ${FORMATS.join(', ')}.`);
    out.format = found;
  }
  (read.overlays || []).forEach((o, i) => {
    const n = i + 1;
    if (!o || typeof o !== 'object' || Array.isArray(o)) throw bad(`Layer ${n} in the composition should be an object.`);
    for (const key of Object.keys(o)) {
      if (LAYER_KEYS.has(key)) continue;
      const hint = FLAG_TO_KEY[key] ? ` The flag --${key} is ${FLAG_TO_KEY[key]} in a file.` : '';
      throw bad(`Layer ${n} has "${key}", which a layer does not take.${hint}`);
    }
    if (o.kind != null && !plan.OVERLAY_KINDS[o.kind]) throw bad(`Layer ${n} is a "${o.kind}": pick one of ${Object.keys(plan.OVERLAY_KINDS).join(', ')}.`);
    if (o.path != null && typeof o.path !== 'string') throw bad(`Layer ${n} has a "path" that is not a file name.`);
    for (const key of ['x', 'y', 'w', 'h', 'rotate', 'opacity', 'start', 'end', 'outline', 'animInSeconds', 'animOutSeconds', 'slideBy']) {
      if (o[key] != null && !(typeof o[key] === 'number' && Number.isFinite(o[key]))) throw bad(`Layer ${n} has "${key}": ${JSON.stringify(o[key])}, which is not a number.`);
    }
    if (o.opacity != null && (o.opacity < 0 || o.opacity > 1)) throw bad(`Layer ${n} has an opacity of ${o.opacity}. Opacity runs from 0 to 1.`);
    for (const [key, allowed] of [['animIn', ANIMATIONS], ['animOut', ANIMATIONS], ['slideFrom', SLIDES]]) {
      if (o[key] != null && !allowed.includes(o[key])) throw bad(`Layer ${n} has ${key} "${o[key]}": pick one of ${allowed.join(', ')}.`);
    }
    if (o.color != null && typeof o.color !== 'string') throw bad(`Layer ${n} has a "color" that is not a color name.`);
    if (o.to != null) {
      const to = o.to;
      if (typeof to !== 'object' || Array.isArray(to) || Object.entries(to).some(([k, v]) => !['x', 'y', 'w', 'h'].includes(k) || !Number.isFinite(v))) {
        throw bad(`Layer ${n} has a "to" that should be { "x": 0, "y": 0, "w": 0.5, "h": 0.1 }.`);
      }
    }
    if ((o.kind || plan.DEFAULT_KIND) === 'shape' && Math.abs(o.rotate || 0) > 0.1) {
      throw bad(`Layer ${n} is a shape with a tilt, and a shape cannot be tilted.`);
    }
  });
}

async function buildJob(parsed) {
  const base = JSON.parse(JSON.stringify(plan.DEFAULT_JOB));
  let job;

  if (parsed.job !== null) {
    if (parsed.overlays.length) {
      throw new UsageError('Give layers as flags or with --job, not both. The file already lists them.');
    }
    const read = await readJob(parsed.job);
    checkJobShape(read);
    job = { ...base, ...read, output: { ...base.output, ...(read.output || {}) } };
    // Every field a layer can leave out, filled from the same defaults the app
    // starts a layer with, so a hand written file only has to say what it
    // actually means.
    job.overlays = (Array.isArray(job.overlays) ? job.overlays : []).map((o) => ({ ...plan.DEFAULT_OVERLAY, ...o }));
    // A video named on the command line as well wins, which is what makes one
    // composition runnable against a folder full of footage.
    if (parsed.video) job.video = parsed.video;
  } else {
    job = { ...base, video: parsed.video, overlays: parsed.overlays };
  }

  // Flags given alongside --job win, so a saved composition can be re-run to
  // a different container or a different file without editing the file.
  if (!job.output || typeof job.output !== 'object') job.output = { ...base.output };
  if (parsed.format !== undefined) job.output.format = parsed.format;
  return job;
}

/* --- refusing to clobber ------------------------------------------------ */

function samePath(a, b) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return CASE_BLIND ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/*
 * The third of the three places this is enforced: plan.js decides the name,
 * engine.cjs asserts before it spawns anything, and this refuses outright.
 * Three, because the footage somebody spent an afternoon shooting cannot be
 * made again, and neither can the photograph they laid on top of it.
 */
function resolveOutput(job, requested) {
  const sources = plan.inputPaths(job);
  const out = path.resolve(requested || plan.outputFor(job, fs.existsSync));
  const refuse = (message) => new UsageError(message, 'output-refused');

  // First, because on Windows the device "exists" and the checks below would
  // say something untrue about it, or let it through with an extension.
  if (plan.isDeviceName(out)) {
    throw refuse(`${path.basename(out)} is a name Windows keeps for a device, so nothing would be saved. Choose another name.`);
  }

  for (const src of sources) {
    if (samePath(out, src)) {
      throw refuse(`Refusing to write over ${src}, which is one of the files being read.`);
    }
  }
  if (fs.existsSync(out) && fs.statSync(out).isDirectory()) {
    throw refuse(`${out} is a folder. Give -o a file name, like ${path.join(requested || '.', 'overlay.mp4')}.`);
  }
  if (fs.existsSync(out)) {
    throw refuse(`${out} already exists. Just Overlay never writes over a file, so choose another name.`);
  }
  // Checked before the encode rather than left to ffmpeg, whose complaint
  // would name the hidden part file instead of the folder that is missing.
  if (!fs.existsSync(path.dirname(out))) {
    throw refuse(`The folder ${path.dirname(out)} does not exist.`);
  }
  if (!plan.isSafeOutput(out, sources, { caseBlind: CASE_BLIND })) {
    throw refuse(`${out} is not a safe place to write.`);
  }
  // Before the encode, in words about the folder: ffmpeg would name the
  // hidden part file instead.
  try {
    fs.accessSync(path.dirname(out), fs.constants.W_OK);
  } catch (err) {
    throw refuse(`Nothing can be saved in ${path.dirname(out)}: you do not have permission to write there. Choose another folder with -o.`);
  }
  return out;
}

/* --- the plan, for --dry-run -------------------------------------------- */

// Good enough to paste back into a shell, which is the only thing --dry-run is
// for. Anything with a space or a quote in it gets wrapped.
function shellQuote(arg) {
  const text = String(arg);
  return /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`;
}

function layerTable(job, measurements, durationSec) {
  const f = plan.frameSize(measurements);
  return job.overlays.map((layer, i) => {
    const w = plan.overlayWindow(layer, durationSec);
    const box = plan.pixelBox(layer, f, (measurements.overlays || [])[i]);
    return {
      n: i + 1,
      kind: layer.kind,
      file: layer.kind === 'shape' ? null : path.resolve(layer.path),
      color: layer.kind === 'shape' ? layer.color : undefined,
      outline: layer.kind === 'shape' ? layer.outline || null : undefined,
      x: box.x, y: box.y, width: box.width, height: box.height == null ? null : box.height,
      start: Number(w.start.toFixed(3)), end: Number(w.end.toFixed(3)),
      arrive: layer.animIn, depart: layer.animOut,
    };
  });
}

function dryRunText(job, measurements, layers, out, command, durationSec) {
  const f = plan.frameSize(measurements);
  const lines = [`Layers, bottom of the stack first, on a ${f.width} by ${f.height} frame`];
  for (const l of layers) {
    const what = l.kind === 'shape' ? `${l.outline ? 'outline' : 'solid'} ${l.color}` : path.basename(l.file);
    const size = l.height == null ? `${l.width} wide` : `${l.width}x${l.height}`;
    lines.push(
      `  ${String(l.n).padStart(2)}  ${what}` +
      `  ${size} at ${l.x},${l.y}` +
      `  ${l.start.toFixed(2)}s to ${l.end.toFixed(2)}s` +
      `  in ${l.arrive}, out ${l.depart}`);
  }

  const steps = plan.shapeStepTotal(job, measurements);
  if (steps) {
    lines.push(`  ${steps} drawn steps in total, of ${plan.MAX_TOTAL_SHAPE_STEPS} allowed`);
  }
  lines.push(`  ${durationSec.toFixed(3)}s in total, written as ${job.output.format}`);
  lines.push('', 'Output', `  ${out}`);
  lines.push('', 'Command', `  ${command.map(shellQuote).join(' ')}`);
  // Said out loud, because the command above is a fair copy rather than a
  // transcript: a real run writes to a hidden file in the same folder and
  // renames it at the end, so a run that is interrupted leaves no half video
  // sitting there looking finished.
  lines.push('', 'A fair copy, not a transcript: the real run writes to a hidden temporary file',
    'beside that and renames it when it finishes, and the quoting above is for a',
    'POSIX shell, so it is not ready to paste into PowerShell or cmd.', '');
  return lines.join('\n');
}

/* --- reporting ----------------------------------------------------------- */

/*
 * JSON lines (CONTRACT.md section 4): result and error lines, then a done
 * line, always. This tool never skips anything, so there are no skip lines,
 * and it never sends the video itself to stdout, so the lines always go there.
 */
const report = {
  on: false,
  counts: { results: 0, skipped: 0, failed: 0 },
  closed: false,
  // Nothing after the done line, which is last and only once.
  line(obj) {
    if (!this.on || this.closed) return;
    if (obj.type === 'done') this.closed = true;
    process.stdout.write(JSON.stringify(obj) + '\n');
  },
  result(obj) { this.counts.results++; this.line({ type: 'result', ok: true, ...obj }); },
  error(code, message, input) {
    this.counts.failed++;
    this.line({ type: 'error', ok: false, code, message, ...(input ? { input } : {}) });
  },
  done(exit) { this.line({ type: 'done', ok: exit === 0, ...this.counts, exit }); },
};

// Waits until everything written to stdout has been handed to the OS, so
// exiting straight after cannot cut the last line off.
function drainStdout() {
  return new Promise((resolve) => process.stdout.write('', () => resolve()));
}

/* --- stopping ------------------------------------------------------------ */

// Ctrl-C, a kill or a closed terminal should stop the encoder rather than
// orphan it, and the engine's control handle is the only thing that knows
// which child to kill. During an encode, exiting is left until composite has
// answered, because removing the part file happens on that path and exiting
// first would leave it in the folder. Before or after one there is nothing on
// the disk to tidy, so it stops at once. A second signal means stop now: the
// encoder is killed outright and its part file removed here instead.
const SIGNAL_EXIT = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
const stop = { by: null, ctl: null, finished: false };

function stopHard() {
  const ctl = stop.ctl;
  if (!ctl) return;
  try { if (ctl.child) ctl.child.kill('SIGKILL'); } catch (err) { /* gone already */ }
  try { if (ctl.part) fs.rmSync(ctl.part, { force: true }); } catch (err) { /* gone already */ }
}

async function stoppedNow(code) {
  report.error('stopped', 'Stopped. Nothing was written.');
  report.done(code);
  await drainStdout();
  process.exit(code);
}

function listenForSignals() {
  for (const signal of Object.keys(SIGNAL_EXIT)) {
    process.on(signal, () => {
      // The finished file is already in place and only the report is left to
      // write. Say nothing false about it: let that finish.
      if (stop.finished) return;
      if (stop.by || !stop.ctl) {
        if (!stop.by) process.stderr.write('Stopped. Nothing was written.\n');
        stopHard();
        stoppedNow(SIGNAL_EXIT[stop.by || signal]);
        return;
      }
      stop.by = signal;
      stop.ctl.cancel();
    });
  }
}

/* --- doing it ----------------------------------------------------------- */

async function main(argv) {
  // Answered before anything else is looked at: a bad option beside them still
  // gets an answer, no file is opened and stdin is never read. Help is asked
  // for to find out what went wrong, so a bad option must not stop it.
  if (argv.includes('-h') || argv.includes('--help')) { process.stdout.write(usage() + '\n'); return 0; }
  if (argv.includes('-V') || argv.includes('--version')) { process.stdout.write(VERSION + '\n'); return 0; }
  if (argv.includes('--describe')) { process.stdout.write(JSON.stringify(describe(), null, 2) + '\n'); return 0; }

  report.on = argv.some((a) => a === '--json' || a.startsWith('--json='));
  // Nothing at all asked is a request for the help, on stderr because it is
  // not the answer to anything.
  if (!argv.length) { process.stderr.write(usage() + '\n'); return 2; }

  const parsed = parseArgs(argv);
  const quiet = parsed.quiet;
  const human = !quiet && !parsed.json;

  if (parsed.output === '-') {
    throw new UsageError('-o - is not possible: an mp4, a mov or an mkv is finished off at the end, so it has to be written to a file before anything can read it. Give -o a file name.');
  }

  const job = await buildJob(parsed);
  if (!job.video) {
    // Layers asked for without a video under them is a mistake, and the help
    // alone would not say which.
    throw new UsageError('No video to put anything on. Name it first, without a flag: justoverlay clip.mp4 --image logo.png. --video lays a second clip on top.');
  }
  for (const file of plan.inputPaths(job)) {
    if (!fs.existsSync(file)) throw new UsageError(`No such file: ${file}`, 'no-such-file');
  }
  if (!job.overlays.length) {
    throw new UsageError('Nothing to put on the video. Name a layer with --image, --video or --shape, or give a composition with --job.');
  }
  const input = path.resolve(job.video);

  // Before anything is probed or spawned, because a refusal should cost
  // nothing and arrive immediately.
  // -o wins over a path the composition names, the same way --format does.
  // A name with no extension of its own, however many dots it has inside
  // ("Dr. Smith interview"), is given the format's.
  const asked = parsed.output || (job.output && job.output.path) || null;
  const askedFormat = parsed.format !== undefined ? parsed.format : (job.output && job.output.format) || plan.DEFAULT_FORMAT;
  // Left as given when it is already something on disk or a device name, so
  // the refusals below name what the person typed.
  const isThere = asked && (fs.existsSync(path.resolve(asked)) || plan.isDeviceName(path.resolve(asked)));
  const out = resolveOutput(job, asked && !isThere && !plan.nameExtension(asked) ? plan.nameWithExtension(asked, askedFormat) : asked);
  // The file's own extension decides the container, because ffmpeg picks it
  // from the name. So anything but mp4, mov or mkv is refused, and a
  // --format that disagrees with the name is said to have lost.
  const outExt = plan.nameExtension(out);
  const named = FORMATS.find((f) => plan.OUTPUT_FORMATS[f].ext === outExt);
  if (outExt && !named) {
    throw new UsageError(`${path.basename(out)} ends in "${outExt}", and this writes ${FORMATS.map((f) => plan.OUTPUT_FORMATS[f].ext).join(', ')} only. Name it with one of those, or leave the extension off and say --format.`, 'output-refused');
  }
  const formatNotes = [];
  if (named) {
    const asked = parsed.format !== undefined ? parsed.format : (job.output && job.output.format !== plan.DEFAULT_FORMAT ? job.output.format : undefined);
    if (asked && asked !== named) {
      formatNotes.push(`The file name ends in ${outExt}, so it is written as ${named} and --format ${asked} is not used.`);
    }
    job.output.format = named;
  }

  // Everything that can be said without opening a file is said now, before
  // ffmpeg is looked for and before anything is probed, so a bad value is
  // always a usage error and never hides behind a missing tool.
  {
    const early = plan.validate(job, { video: null, overlays: [] }, { caseBlind: CASE_BLIND }).filter((p) => p.level === 'error');
    if (early.length) throw new UsageError(early.map((p) => p.message).join('\n'), 'bad-job');
  }

  let ffprobe;
  let ffmpeg;
  try {
    ffprobe = binaries.resolve('ffprobe', VENDOR);
    ffmpeg = binaries.resolve('ffmpeg', VENDOR);
  } catch (err) {
    throw Object.assign(err, { code: 'no-ffmpeg' });
  }
  let measurements;
  try {
    measurements = await engine.probe({ ffprobe }, job);
  } catch (err) {
    throw Object.assign(err, { code: err.code === 'not-a-video' ? 'not-a-video' : 'unreadable' });
  }

  // A picture, a sound file or anything else with no length of picture to it
  // has nothing for a layer to be timed against. Said here, in words, rather
  // than left to the engine, whose refusal is about measuring.
  const base = measurements.video || {};
  if (!base.hasVideo || !(base.duration > 0) || !(base.width > 0)) {
    const what = base.hasVideo ? (base.coverArt ? 'a sound file with a picture attached, not a video' : 'a still picture, with no length to put anything on') : 'not a video: there is no picture in it';
    throw Object.assign(new Error(`${path.basename(job.video)} is ${what}. The file underneath has to be a video. A picture goes on top, with --image.`), { code: 'not-a-video' });
  }

  // Warnings are things that will still be made, just not the way the numbers
  // read, so they are said out loud and then got on with. Errors stop it.
  const problems = plan.validate(job, measurements, { caseBlind: CASE_BLIND });
  const errors = problems.filter((p) => p.level === 'error');
  if (errors.length) throw new UsageError(errors.map((p) => p.message).join('\n'), 'bad-job');
  const notes = [...formatNotes, ...problems.filter((p) => p.level !== 'error').map((p) => p.message)];
  if (!quiet) for (const note of notes) process.stderr.write(`Note: ${note}\n`);

  const common = {
    input, output: out, format: job.output.format, lossless: parsed.lossless,
    ...plan.frameSize(measurements),
  };

  if (parsed.dryRun) {
    // buildComposite stops short of the destination on purpose, because it is
    // pure and the real run writes to a temp file beside the destination first.
    // Adding it back here shows the command somebody could actually paste.
    const { args, durationSec } = engine.buildComposite(job, measurements, { lossless: parsed.lossless });
    const layers = layerTable(job, measurements, durationSec);
    const command = [ffmpeg, ...args, out];
    if (report.on) {
      report.result({ dryRun: true, ...common, durationSec: Number(durationSec.toFixed(3)), layers, command, notes });
    } else {
      process.stdout.write(dryRunText(job, measurements, layers, out, command, durationSec));
    }
    return 0;
  }

  let shown = '';
  const onProgress = ({ stage, progress }) => {
    if (parsed.json) {
      if (parsed.progress && stage !== 'Done') {
        process.stderr.write(JSON.stringify({ type: 'progress', stage: 'encode', percent: Math.round(progress * 100) }) + '\n');
      }
      return;
    }
    if (quiet || !process.stderr.isTTY) return;
    const line = `\r${stage} ${Math.round(progress * 100)}%   `;
    if (line !== shown) { process.stderr.write(line); shown = line; }
  };

  stop.ctl = engine.control();
  let done;
  try {
    done = await engine.composite(ffmpeg, job, measurements, { out, ctl: stop.ctl, lossless: parsed.lossless }, onProgress);
  } catch (err) {
    if (shown) process.stderr.write('\r\x1b[K');
    if (!stop.by) throw err;
    throw Object.assign(new Error('Stopped. Nothing was written.'), { code: 'stopped', exit: SIGNAL_EXIT[stop.by] });
  } finally {
    stop.ctl = null;
  }
  stop.finished = true;
  if (shown) process.stderr.write('\r\x1b[K');

  report.result({
    ...common,
    bytes: fs.statSync(out).size,
    durationSec: Number(done.durationSec.toFixed(3)),
    layers: job.overlays.length,
    notes,
  });
  if (human) process.stderr.write(`Wrote ${out}\n`);
  // The path on stdout, so this can be piped into whatever comes next.
  if (!parsed.json) process.stdout.write(out + '\n');
  return 0;
}

// A reader that stops early (`| head`) is not an error worth a stack trace.
process.stdout.on('error', (err) => {
  if (err.code === 'EPIPE') process.exit(0);
  process.stderr.write(String(err.message || err) + '\n');
  process.exit(1);
});

module.exports = { describe, usage, OPTIONS, EXIT, ERROR_CODES, parseTime };

if (require.main === module) {
  listenForSignals();
  main(process.argv.slice(2))
    .then(async (code) => { report.done(code); await drainStdout(); process.exit(code); })
    .catch(async (err) => {
      const usageError = err instanceof UsageError;
      const code = err.exit || (usageError ? 2 : 1);
      const message = String(err && err.message ? err.message : err);
      report.error(typeof err.code === 'string' ? err.code : (usageError ? 'usage' : 'failed'), message);
      process.stderr.write(message + '\n');
      report.done(code);
      await drainStdout();
      process.exit(code);
    });
}

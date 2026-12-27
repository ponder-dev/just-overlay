'use strict';

/*
 * The command line, driven as a command line.
 *
 *   node test/cli.test.cjs
 *
 * Everything here runs src/cli.cjs as a real process and reads what came back,
 * because the things worth testing about a command line are the things a
 * person meets: whether it refuses clearly, whether it exits with the right
 * code, and whether the reason lands on stderr rather than being swallowed.
 *
 * Nothing below reaches ffmpeg. Every case stops at parsing, at a missing
 * file, or at the refusal to write over something, all of which happen before
 * a binary is looked for. The graph itself is tested character for character
 * in engine.test.cjs, which does not need a process at all.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const CLI = path.join(__dirname, '..', 'src', 'cli.cjs');

function run(args, opts = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    input: opts.input || '',
    cwd: opts.cwd,
    env: opts.env,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

// A directory with real files in it, so the refusals are about paths that
// exist rather than about paths that do not.
function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'justoverlay-cli-'));
  fs.writeFileSync(path.join(dir, 'clip.mp4'), 'not really a video');
  fs.writeFileSync(path.join(dir, 'logo.png'), 'not really a picture');
  return dir;
}

test('--help says what it does and exits happy', () => {
  const r = run(['--help']);
  assert.equal(r.code, 0);
  assert.match(r.out, /^Just Overlay /);
  assert.match(r.out, /--image <file>/);
  assert.match(r.out, /--job <file\|->/);
});

test('the help says what the tool will not do, where somebody will read it', () => {
  // Decision 1 written where it is hardest to lose. A scope stated only in a
  // design note gets relitigated; one printed by --help is answered before
  // the question is asked.
  const said = run(['--help']).out;
  assert.match(said, /What this does not do/);
  for (const never of [/blend modes/, /keyframes/, /easing/, /masks/, /tracking/]) {
    assert.match(said, never);
  }
});

test('the help says what a moving shape costs, and the cap', () => {
  const said = run(['--help']).out;
  assert.match(said, /a shape cannot move/);
  assert.match(said, /768/);
});

test('--version is the version and nothing else', () => {
  const r = run(['--version']);
  assert.equal(r.code, 0);
  assert.equal(r.out.trim(), require('../package.json').version);
});

test('no arguments is the usage on stderr, and a usage exit', () => {
  const r = run([]);
  assert.equal(r.code, 2);
  assert.match(r.err, /Just Overlay/);
  assert.equal(r.out, '');
});

test('an option nobody has heard of says so and points at the help', () => {
  const r = run(['clip.mp4', '--blend-mode', 'multiply']);
  assert.equal(r.code, 2);
  assert.match(r.err, /Unknown option "--blend-mode". Try --help./);
});

test('a layer option before any layer is a sentence rather than a silent no-op', () => {
  for (const flag of ['--at', '--size', '--from', '--opacity']) {
    const r = run(['clip.mp4', flag, '0.5']);
    assert.equal(r.code, 2, flag);
    assert.match(r.err, /describes a layer, so it goes after the layer it describes/, flag);
  }
});

test('two videos underneath is refused, because there is only one underneath', () => {
  const r = run(['a.mp4', 'b.mp4']);
  assert.equal(r.code, 2);
  assert.match(r.err, /only be one video underneath/);
  assert.match(r.err, /--image, --video or --shape/);
});

test('the options that belong to a shape are refused on a picture', () => {
  const both = (args) => run(['clip.mp4', ...args]);
  assert.match(both(['--image', 'logo.png', '--to', '0,0,1,1']).err, /only a shape/);
  assert.match(both(['--image', 'logo.png', '--size', '0.5,0.5']).err, /Two numbers is for --shape/);
  assert.match(both(['--shape', '--rotate', '10']).err, /does not apply to a shape/);
});

test('a bad value says what a good one looks like', () => {
  const r = run(['clip.mp4', '--image', 'logo.png', '--at', '0.5']);
  assert.match(r.err, /--at 0.5: 2 numbers separated by commas/);

  assert.match(run(['clip.mp4', '--format', 'flv']).err, /pick one of mp4, mov, mkv/);
  assert.match(run(['clip.mp4', '--image', 'a.png', '--arrive', 'zoom']).err,
    /pick one of none, fade, slide/);
  assert.match(run(['clip.mp4', '--image', 'a.png', '--from', 'soon']).err,
    /"soon" is not a time/);
  assert.match(run(['clip.mp4', '--image', 'a.png', '--opacity', '4']).err,
    /--opacity runs from 0 to 1/);
});

test('a file that is not there is named, and it names the overlay too', () => {
  const dir = sandbox();
  try {
    assert.match(run([path.join(dir, 'nope.mp4')]).err, /No such file: .*nope.mp4/);
    // The layers are checked as well as the video, because an asset is exactly
    // as missing as a video is.
    const r = run([path.join(dir, 'clip.mp4'), '--image', path.join(dir, 'nope.png')]);
    assert.match(r.err, /No such file: .*nope.png/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('it will not write over the video, or over anything laid on it', () => {
  const dir = sandbox();
  const clip = path.join(dir, 'clip.mp4');
  const logo = path.join(dir, 'logo.png');
  try {
    assert.match(run([clip, '--image', logo, '-o', clip]).err,
      /Refusing to write over .*clip.mp4/);
    // The one people forget. A logo is somebody's only copy just as much as
    // their footage is, and it is sitting right there in the job.
    assert.match(run([clip, '--image', logo, '-o', logo]).err,
      /Refusing to write over .*logo.png/);
    // Case only, which is the same file on a mac and on windows.
    if (process.platform === 'darwin' || process.platform === 'win32') {
      assert.match(run([clip, '--image', logo, '-o', path.join(dir, 'CLIP.MP4')]).err,
        /Refusing to write over/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('it will not write over a file that is simply already there', () => {
  const dir = sandbox();
  try {
    const r = run([path.join(dir, 'clip.mp4'), '--shape', '-o', path.join(dir, 'logo.png')]);
    assert.match(r.err, /already exists. Just Overlay never writes over a file/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a name Windows keeps for a device is refused on every platform', () => {
  const dir = sandbox();
  try {
    for (const name of ['con.mp4', 'NUL.mp4', 'aux', 'com1.mov', 'Lpt9.webm', 'prn.backup.mp4']) {
      const r = run([path.join(dir, 'clip.mp4'), '--shape', '-o', path.join(dir, name)]);
      assert.equal(r.code, 2, name);
      assert.equal(r.err.trim(), `${name} is a name Windows keeps for a device, so nothing would be saved. Choose another name.`);
      assert.equal(fs.existsSync(path.join(dir, name)), false, `${name} was written`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an output in a folder that is not there names that folder, not a temp file', () => {
  const dir = sandbox();
  try {
    const r = run([path.join(dir, 'clip.mp4'), '--shape', '-o', path.join(dir, 'sub', 'x.mp4')]);
    assert.equal(r.code, 2);
    assert.equal(r.err.trim(), `The folder ${path.join(dir, 'sub')} does not exist.`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an output that is a folder asks for a file name', () => {
  const dir = sandbox();
  try {
    const r = run([path.join(dir, 'clip.mp4'), '--shape', '-o', dir]);
    assert.equal(r.code, 2);
    assert.match(r.err, /is a folder\. Give -o a file name/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--job and layer flags together is refused rather than half honoured', () => {
  const r = run(['clip.mp4', '--job', '-', '--image', 'logo.png'], { input: '{}' });
  assert.equal(r.code, 2);
  assert.match(r.err, /Give layers as flags or with --job, not both/);
});

test('JSON that is not JSON says where it came from', () => {
  const r = run(['clip.mp4', '--job', '-'], { input: '{ not json' });
  assert.equal(r.code, 2);
  assert.match(r.err, /stdin is not valid JSON/);
});

test('a composition read from JSON finds its own files', () => {
  // The point of --job: the whole job, including the video, comes out of the
  // object. This gets as far as looking for the files it names, which is proof
  // enough that the object was read and understood.
  const dir = sandbox();
  try {
    const composition = JSON.stringify({
      video: path.join(dir, 'clip.mp4'),
      overlays: [{ kind: 'image', path: path.join(dir, 'missing.png'), w: 0.2 }],
    });
    const r = run(['--job', '-'], { input: composition });
    assert.match(r.err, /No such file: .*missing.png/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a video named alongside --job wins, so one composition runs against many', () => {
  const dir = sandbox();
  try {
    const composition = JSON.stringify({
      video: path.join(dir, 'gone.mp4'),
      overlays: [{ kind: 'shape', w: 0.2, h: 0.2 }],
    });
    // The video on the command line is real and the one in the file is not, so
    // getting past the existence check is the proof that the flag won.
    const r = run([path.join(dir, 'clip.mp4'), '--job', '-', '-o', path.join(dir, 'clip.mp4')],
      { input: composition });
    assert.match(r.err, /Refusing to write over .*clip.mp4/);
    assert.doesNotMatch(r.err, /gone.mp4/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a composition file that is not there is named', () => {
  const r = run(['clip.mp4', '--job', 'nowhere.json']);
  assert.equal(r.code, 2);
  assert.match(r.err, /No such file: nowhere.json/);
});

test('a .json file where the video goes points at --job, since --json is output now', () => {
  const r = run(['clip.mp4', 'lower-third.json']);
  assert.equal(r.code, 2);
  assert.match(r.err, /A composition file is read with --job lower-third.json/);
});

test('-q is not a flag here: --quiet is the spelling', () => {
  const r = run(['clip.mp4', '--shape', '-q']);
  assert.equal(r.code, 2);
  assert.match(r.err, /Unknown option "-q"/);
});

test('-o - is refused, because a finished video cannot be streamed out', () => {
  const r = run(['clip.mp4', '--shape', '-o', '-']);
  assert.equal(r.code, 2);
  assert.match(r.err, /-o - is not possible/);
});

test('a path flag with no value, or the next flag as its value, is refused', () => {
  for (const args of [['--image'], ['--image', '--quiet'], ['--shape', '-o', ''], ['--shape', '--job', '--json']]) {
    const r = run(['clip.mp4', ...args]);
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.err, /needs a value/, args.join(' '));
  }
});

// ---------- refusals found before anything is probed ----------

test('a boolean flag takes no value, so --dry-run=no cannot turn a dry run on', () => {
  for (const flag of ['--dry-run=no', '--json=false', '--quiet=0', '--lossless=0', '--progress=1']) {
    const r = run(['clip.mp4', '--shape', flag]);
    assert.equal(r.code, 2, flag);
    assert.match(r.err, /takes no value/, flag);
  }
  assert.match(run(['clip.mp4', '--shape=1']).err, /--shape takes no value/);
});

test('a time is whole minutes and hours, and only the seconds may have a point', () => {
  const { parseTime } = require('../src/cli.cjs');
  assert.equal(parseTime('90'), 90);
  assert.equal(parseTime('1:30.5'), 90.5);
  assert.equal(parseTime('1:02:03.5'), 3723.5);
  for (const bad of ['1.5:00', '0:1.5:3', '1e3', '-1', '', '00:00:00:01', '1:75']) {
    assert.throws(() => parseTime(bad), /not a time/, JSON.stringify(bad));
  }
});

test('a bad value is a usage error even where ffmpeg is missing or the video unreadable', () => {
  const dir = sandbox();
  try {
    const clip = path.join(dir, 'clip.mp4');
    // clip.mp4 is not a video and there may be no ffmpeg: the refusal comes first.
    const until = run([clip, '--shape', '--until', '0']);
    assert.equal(until.code, 2);
    assert.match(until.err, /would never be seen/);
    const order = run([clip, '--shape', '--from', '5', '--until', '3']);
    assert.equal(order.code, 2);
    const color = run([clip, '--shape', '--color', 'notacolor', '--dry-run']);
    assert.equal(color.code, 2);
    assert.match(color.err, /not one this knows/);
    const tilt = run([clip, '--shape', '--job', '-', '-o', path.join(dir, 'x.mp4')], { input: '{}' });
    assert.equal(tilt.code, 2, 'layers as flags and a job together');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('-o with an ending that is not mp4, mov or mkv is refused', () => {
  const dir = sandbox();
  try {
    const r = run([path.join(dir, 'clip.mp4'), '--shape', '-o', path.join(dir, 'x.avi'), '--json']);
    assert.equal(r.code, 2);
    assert.match(r.err, /ends in ".avi"/);
    assert.match(r.out, /"code":"output-refused"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--color followed by another flag is a missing value, not a color called --json', () => {
  const r = run(['clip.mp4', '--shape', '--color', '--json']);
  assert.equal(r.code, 2);
  assert.match(r.err, /--color needs a value/);
});

test('a composition file is held to what the flags are held to', () => {
  const dir = sandbox();
  try {
    const clip = path.join(dir, 'clip.mp4');
    const job = (j) => run([clip, '--job', '-'], { input: JSON.stringify(j) });
    const cases = [
      [{ overlays: [{ kind: 'image', path: 'l.png', at: [0.5, 0.5] }] }, /has "at".*"x" and "y"/],
      [{ overlays: [{ kind: 'image', path: 'l.png', until: 5 }] }, /has "until".*"end"/],
      [{ overlays: [{ kind: 'image', path: 'l.png', animIn: 'nope' }] }, /animIn "nope": pick one of/],
      [{ overlays: [{ kind: 'image', path: 'l.png', opacity: 2 }] }, /opacity of 2/],
      [{ overlays: [{ kind: 'shape', rotate: 10 }] }, /cannot be tilted/],
      [{ video: 5, overlays: [] }, /"video".*file name/],
      [{ overlays: {} }, /"overlays".*list/],
      [{ overlays: ['x'] }, /Layer 1.*object/],
      [{ output: { path: 5 }, overlays: [] }, /output.path/],
      [{ output: { format: 'avi' }, overlays: [{ kind: 'shape' }] }, /pick one of mp4, mov, mkv/],
    ];
    for (const [input, want] of cases) {
      const r = job(input);
      assert.equal(r.code, 2, JSON.stringify(input));
      assert.match(r.err, want, JSON.stringify(input));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Windows has no signals to answer: kill ends the process outright.
test('--job - answers a signal while it waits on a pipe that never closes', { skip: process.platform === 'win32' }, () => {
  const { spawn } = require('node:child_process');
  return new Promise((resolve, reject) => {
    const dir = sandbox();
    const child = spawn(process.execPath, [CLI, path.join(dir, 'clip.mp4'), '--job', '-'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('still waiting on the pipe')); }, 5000);
    setTimeout(() => child.kill('SIGINT'), 400);
    child.on('close', (code) => {
      clearTimeout(timer);
      fs.rmSync(dir, { recursive: true, force: true });
      try { assert.equal(code, 130); resolve(); } catch (e) { reject(e); }
    });
  });
});

test('--describe lists the error codes, and the video is not required when a job names one', () => {
  const d = JSON.parse(run(['--describe']).out);
  const codes = d.errorCodes.map((e) => e.code);
  for (const want of ['usage', 'no-such-file', 'bad-job', 'output-refused', 'no-ffmpeg', 'unreadable', 'not-a-video', 'stopped', 'failed']) {
    assert.ok(codes.includes(want), want);
  }
  assert.equal(d.arguments[0].required, false);
});

test('the plan-time refusals for --rotate on a shape and --to on a picture name the layer', () => {
  const dir = sandbox();
  try {
    const clip = path.join(dir, 'clip.mp4');
    const logo = path.join(dir, 'logo.png');
    const rot = run([clip, '--image', logo, '--shape', '--rotate', '10', '--dry-run']);
    assert.equal(rot.code, 2);
    assert.match(rot.err, /^Layer 2 has --rotate/m);
    const to = run([clip, '--shape', '--image', logo, '--to', '0.1,0.1,0.2,0.2', '--dry-run']);
    assert.equal(to.code, 2);
    assert.match(to.err, /^Layer 2 has --to/m);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a composition with no output object, with -o, is built and not a TypeError', () => {
  const dir = sandbox();
  try {
    const job = path.join(dir, 'job.json');
    fs.writeFileSync(job, JSON.stringify({ overlays: [{ kind: 'shape', w: 0.2, h: 0.1 }] }));
    for (const body of [{ overlays: [{ kind: 'shape' }] }, { output: null, overlays: [{ kind: 'shape' }] }]) {
      fs.writeFileSync(job, JSON.stringify(body));
      const r = run([path.join(dir, 'clip.mp4'), '--job', job, '-o', path.join(dir, 'made.mov'), '--dry-run']);
      assert.doesNotMatch(r.err, /TypeError|Cannot set properties/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an SVG logo is laid on a video, sharp at the size it is laid at', () => {
  const dir = sandbox();
  const ffmpeg = require('../src/binaries.cjs').resolve('ffmpeg');
  spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=640x360:d=1:r=10', '-pix_fmt', 'yuv420p', path.join(dir, 'v.mp4')]);
  // Eight pixels wide by its own word: white on the left, a see-through right half.
  fs.writeFileSync(path.join(dir, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="4"><rect width="4" height="4" fill="#fff"/></svg>');
  const tmp = path.join(dir, 'tmp');
  fs.mkdirSync(tmp);
  const r = run(['v.mp4', '--image', 'logo.svg', '--at', '0,0', '--size', '0.5', '-o', 'out.mp4'], { cwd: dir, env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp } });
  assert.equal(r.code, 0, r.err);
  const row = spawnSync(ffmpeg, ['-v', 'error', '-ss', '0.5', '-i', path.join(dir, 'out.mp4'), '-frames:v', '1', '-vf', 'format=gray,crop=640:1:0:80', '-f', 'rawvideo', '-'], { encoding: 'buffer' }).stdout;
  assert.equal(row.length, 640);
  assert.ok(row[20] > 220 && row[150] > 220, `white where the logo is: ${row[20]}, ${row[150]}`);
  assert.ok(row[170] < 40 && row[300] < 40 && row[500] < 40, `the video where it is not: ${row[170]}, ${row[300]}, ${row[500]}`);
  // Blown up from 8 pixels, the edge would be a slope of about 40.
  assert.ok(row[154] > 200 && row[165] < 55, `a sharp edge at 160: ${row[154]}, ${row[165]}`);
  assert.deepEqual(fs.readdirSync(tmp), [], 'the drawn picture is gone again');
});

test('a name with a colon is a file, not an address', { skip: process.platform === 'win32' }, () => {
  const dir = sandbox();
  const binaries = require('../src/binaries.cjs');
  const made = spawnSync(binaries.resolve('ffmpeg'), ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=64x64:d=1:r=10', '-pix_fmt', 'yuv420p', path.join(dir, '12:30 meeting.mp4')]);
  assert.equal(made.status, 0);
  spawnSync(binaries.resolve('ffmpeg'), ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=32x32', '-frames:v', '1', path.join(dir, 'a:b.png')]);
  const r = run(['12:30 meeting.mp4', '--image', 'a:b.png'], { cwd: dir });
  assert.equal(r.code, 0, r.err);
  assert.ok(fs.existsSync(path.join(dir, '12:30 meeting-overlay.mp4')));
});

test('a folder or picker takes the same videos as every other Just tool', () => {
  const { describe } = require('../src/cli.cjs');
  assert.deepEqual(describe().accepts.extensions, require('../src/kit/scan.cjs').VIDEO);
});

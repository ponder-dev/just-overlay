'use strict';

/*
 * The command-line contract:
 * what every Just tool promises so a script, an assistant or the tool belt can
 * drive it without guessing. And, at the end, the one test the rest of the
 * suite cannot give: a real composite, made by real ffmpeg, with every file it
 * read checked afterwards byte for byte.
 *
 *   node test/contract.test.cjs
 *
 * The parts that need ffmpeg skip cleanly when there is none, bundled in
 * vendor/ffmpeg or on the PATH. The clips are generated, tiny and short.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CLI = path.join(__dirname, '..', 'src', 'cli.cjs');
const binaries = require('../src/binaries.cjs');
const VENDOR = [path.join(__dirname, '..', 'vendor', 'ffmpeg')];
let FFMPEG;
let FFPROBE;
try {
  FFMPEG = binaries.resolve('ffmpeg', VENDOR);
  FFPROBE = binaries.resolve('ffprobe', VENDOR);
} catch (e) {
  FFMPEG = null;
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'justoverlay-contract-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

function parseLines(text) {
  return (text || '').split('\n').flatMap((l) => {
    try { const o = JSON.parse(l); return o && o.type ? [o] : []; } catch (e) { return []; }
  });
}

function run(args, opts = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: dir, timeout: 120000, input: '', ...opts });
  return { ...r, lines: parseLines(r.stdout) };
}

const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function probe(file) {
  return JSON.parse(execFileSync(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]).toString());
}

// Generated once, for every test that needs real media.
let media = null;
function makeMedia() {
  if (media) return media;
  const sub = fs.mkdtempSync(path.join(dir, 'media '));
  const clip = path.join(sub, 'base clip.mp4');
  const logo = path.join(sub, "O'Brien logo.png");
  const pip = path.join(sub, 'pip.mov');
  execFileSync(FFMPEG, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=15', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', clip]);
  execFileSync(FFMPEG, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red@0.8:size=64x48,format=rgba', '-frames:v', '1', logo]);
  execFileSync(FFMPEG, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=15', '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', pip]);
  media = { sub, clip, logo, pip };
  return media;
}

/* --- answering first ---------------------------------------------------- */

test('--help, --version and --describe answer first and do no work', () => {
  for (const flag of ['--help', '-h', '--version', '-V', '--describe']) {
    const before = fs.readdirSync(dir).length;
    // A bad option, a missing file, a --job waiting on stdin and an open stdin
    // pipe that never closes: none of them may get in the way.
    const r = spawnSync(process.execPath, [CLI, '--no-such-option', 'missing.mp4', '--job', '-', flag],
      { cwd: dir, encoding: 'utf8', timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'] });
    assert.equal(r.status, 0, `${flag}: ${r.stderr}`);
    assert.equal(r.stderr, '', `${flag} said nothing on stderr`);
    assert.equal(fs.readdirSync(dir).length, before, `${flag} wrote nothing`);
  }
});

test('--describe is the shared schema and matches --help', () => {
  const d = JSON.parse(run(['--describe']).stdout);
  assert.equal(d.schema, 'ponderdev.cli-describe/1');
  assert.equal(d.name, 'justoverlay');
  assert.equal(d.command, 'justoverlay');
  assert.equal(d.version, require('../package.json').version);
  assert.equal(d.network, false);
  // The kit it is built with, the one kit.lock names.
  assert.equal(d.kit, JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'kit.lock'), 'utf8')).kit);
  assert.ok(d.accepts.extensions.includes('.mp4'));
  assert.deepEqual(d.emits.extensions, ['.mp4', '.mov', '.mkv']);
  assert.ok(d.jobFile && d.jobFile.example && Array.isArray(d.jobFile.example.overlays));
  assert.ok(d.result.fields.output && d.result.fields.bytes);
  assert.ok(d.needs.some((n) => n.id === 'ffmpeg'));
  assert.ok(d.guarantees.length);

  const help = run(['--help']).stdout;
  for (const o of d.options) for (const f of o.flags) assert.ok(help.includes(f), `--help lists ${f}`);
  assert.deepEqual(d.exitCodes.map((e) => e.code), [0, 1, 2, 129, 130, 143]);
});

test('--json is output only, --job is the composition, and -q is not a flag', () => {
  const d = JSON.parse(run(['--describe']).stdout);
  const by = (flag) => d.options.find((o) => o.flags.includes(flag));
  assert.equal(by('--json').type, 'boolean');
  assert.equal(by('--job').type, 'path');
  assert.ok(by('--lossless'), 'a video tool accepts --lossless');
  assert.equal(by('-q'), undefined);
  assert.equal(by('--overwrite'), undefined, 'nothing is ever replaced, so there is no --overwrite');
});

/* --- errors -------------------------------------------------------------- */

test('usage errors exit 2, as JSON under --json, with a done line', () => {
  const cases = [
    ['--bogus'],
    ['x.mp4', '--format', 'flv'],
    ['missing.mp4', '--shape'],
    ['a.mp4', 'b.mp4'],
    ['x.mp4', '--at', '0,0'],
    ['x.mp4', '--image'],
    ['x.mp4', '--shape', '-o', '-'],
    ['x.mp4', '-q'],
    ['--job', 'missing.json'],
  ];
  for (const args of cases) {
    const r = run([...args, '--json']);
    assert.equal(r.status, 2, args.join(' '));
    assert.equal(r.lines[0].type, 'error', args.join(' '));
    assert.equal(r.lines[0].ok, false);
    assert.equal(typeof r.lines[0].code, 'string');
    assert.equal(r.lines[0].message + '\n', r.stderr, 'the same sentence goes to stderr for a person');
    assert.deepEqual(r.lines.at(-1), { type: 'done', ok: false, results: 0, skipped: 0, failed: 1, exit: 2 });
    assert.equal(r.lines.length, 2);
  }
});

test('a bad composition read from stdin is a usage error under --json too', () => {
  const r = run(['--job', '-', '--json'], { input: '{ nope' });
  assert.equal(r.status, 2);
  assert.equal(r.lines[0].code, 'bad-job');
});

/* --- real media ---------------------------------------------------------- */

test('the base has to be a video: a picture underneath is said plainly', { skip: !FFMPEG }, () => {
  const { logo } = makeMedia();
  const r = run([logo, '--shape', '--json']);
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.lines[0].code, 'not-a-video');
  assert.match(r.lines[0].message, /has to be a video/);
});

test('--dry-run writes nothing, and with --json the plan is the result', { skip: !FFMPEG }, () => {
  const { sub, clip, logo } = makeMedia();
  const before = fs.readdirSync(sub).sort();
  const r = run([clip, '--image', logo, '--size', '0.2', '--dry-run', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const [result, done] = r.lines;
  assert.equal(result.type, 'result');
  assert.equal(result.dryRun, true);
  assert.equal(result.output, path.join(sub, 'base clip-overlay.mp4'));
  assert.equal(result.layers.length, 1);
  assert.equal(result.layers[0].width, 64);
  assert.ok(Array.isArray(result.command) && result.command.includes('-filter_complex'));
  assert.equal(done.type, 'done');
  assert.equal(done.exit, 0);
  assert.deepEqual(fs.readdirSync(sub).sort(), before);
});

test('-o names the container: the result says the format the file really is', { skip: !FFMPEG }, () => {
  const { sub, clip, logo } = makeMedia();
  for (const [name, format] of [['out.mov', 'mov'], ['out.mkv', 'mkv'], ['out.MOV', 'mov'], ['out.mp4', 'mp4']]) {
    const r = run([clip, '--image', logo, '--dry-run', '--json', '-o', path.join(sub, name)]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.lines[0].format, format, `-o ${name}`);
  }
  // With no -o the format flag still chooses the extension, as it always did.
  assert.equal(run([clip, '--image', logo, '--dry-run', '--json', '--format', 'mkv']).lines[0].format, 'mkv');
});

test('--at takes what the help says it takes, and refuses the rest before anything runs', { skip: !FFMPEG }, () => {
  const { clip, logo } = makeMedia();
  const edge = run([clip, '--image', logo, '--at', '-0.4,1', '--dry-run', '--json']);
  assert.equal(edge.status, 0, edge.stderr);
  for (const bad of ['-0.5,0.1', '0.1,1.2', '-3,-3', '40,10']) {
    const r = run([clip, '--image', logo, '--at', bad, '--dry-run', '--json']);
    assert.equal(r.status, 2, `--at ${bad}: ${r.stderr}`);
    assert.equal(r.lines[0].code, 'bad-job');
    assert.match(r.lines[0].message, /-0\.4 to 1/);
  }
});

test('a real composite: the result line is right and every source comes back byte identical', { skip: !FFMPEG, timeout: 120000 }, () => {
  const { sub, clip, logo, pip } = makeMedia();
  const sources = [clip, logo, pip];
  const before = sources.map(sha);

  const r = run([clip,
    '--shape', '--color', 'black', '--opacity', '0.5', '--at', '0,0.8', '--size', '1,0.2',
    '--image', logo, '--at', '0.05,0.05', '--size', '0.2', '--arrive', 'fade', '--from', '0.2', '--until', '1.8',
    '--video', pip, '--at', '0.6,0.6', '--size', '0.3', '--arrive', 'slide', '--slide-from', 'right',
    '--json']);
  assert.equal(r.status, 0, r.stderr);

  const result = r.lines.find((l) => l.type === 'result');
  const out = path.join(sub, 'base clip-overlay.mp4');
  assert.equal(result.ok, true);
  assert.equal(result.input, clip);
  assert.equal(result.output, out);
  assert.equal(result.bytes, fs.statSync(out).size);
  assert.equal(result.layers, 3);
  assert.equal(result.lossless, false);
  assert.deepEqual(r.lines.at(-1), { type: 'done', ok: true, results: 1, skipped: 0, failed: 0, exit: 0 });

  // The promise that cannot be undone, checked the only way that proves it.
  assert.deepEqual(sources.map(sha), before, 'every file read is byte for byte what it was');

  const info = probe(out);
  const video = info.streams.find((s) => s.codec_type === 'video');
  const audio = info.streams.find((s) => s.codec_type === 'audio');
  assert.equal(video.codec_name, 'h264');
  assert.equal(video.width, 320);
  assert.equal(video.height, 240);
  assert.ok(audio, 'the sound underneath came across');
  assert.ok(Math.abs(Number(info.format.duration) - 2) < 0.2, `about two seconds long, got ${info.format.duration}`);

  // No part file left behind beside it.
  assert.deepEqual(fs.readdirSync(sub).filter((f) => f.includes('.part')), []);

  // The same run again does not touch the first result: it numbers up.
  const again = run([clip, '--shape', '--json']);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.lines[0].output, path.join(sub, 'base clip-overlay 2.mp4'));
  assert.deepEqual(sources.map(sha), before);
});

test('--lossless writes quantiser 0 in the same container, with --progress on stderr', { skip: !FFMPEG, timeout: 120000 }, () => {
  const { sub, clip, logo } = makeMedia();
  const out = path.join(sub, 'lossless.mp4');
  const r = run([clip, '--image', logo, '--lossless', '--json', '--progress', '-o', out]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.lines[0].lossless, true);
  const progress = parseLines(r.stderr).filter((l) => l.type === 'progress');
  assert.ok(progress.length, 'progress lines on stderr');
  assert.equal(progress[0].stage, 'encode');
  assert.equal(typeof progress[0].percent, 'number');
  const video = probe(out).streams.find((s) => s.codec_type === 'video');
  assert.equal(video.codec_name, 'h264');
  assert.equal(video.profile, 'High 4:4:4 Predictive');
});

test('--quiet says nothing on stderr; without --json the path is on stdout', { skip: !FFMPEG, timeout: 120000 }, () => {
  const { sub, clip } = makeMedia();
  const out = path.join(sub, 'quiet.mkv');
  const r = run([clip, '--shape', '--format', 'mkv', '--quiet', '-o', out]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.equal(r.stdout, out + '\n');
});

// Windows has no POSIX signals: killing a process there ends it outright.
test('a terminate signal mid encode exits 143 and leaves no part file', { skip: !FFMPEG || (process.platform === 'win32' && 'no POSIX signals'), timeout: 120000 }, async () => {
  const { sub } = makeMedia();
  // Long enough that it is still encoding when the first progress line lands.
  const long = path.join(sub, 'long.mp4');
  execFileSync(FFMPEG, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-t', '20', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', long]);
  const out = path.join(sub, 'stopped.mp4');

  const child = spawn(process.execPath, [CLI, long, '--shape', '--lossless', '--json', '--progress', '-o', out], { cwd: dir });
  let stdout = '';
  child.stdout.on('data', (b) => { stdout += b; });
  // Once: a second signal is "stop now", which has its own test below.
  let sent = false;
  child.stderr.on('data', (b) => {
    if (!sent && String(b).includes('"progress"')) { sent = true; child.kill('SIGTERM'); }
  });
  const code = await new Promise((resolve) => child.on('close', (c) => resolve(c)));

  assert.equal(code, 143);
  const lines = parseLines(stdout);
  assert.equal(lines[0].code, 'stopped');
  assert.equal(lines.at(-1).exit, 143);
  assert.equal(fs.existsSync(out), false);
  assert.deepEqual(fs.readdirSync(sub).filter((f) => f.includes('.part')), []);
});

test('a second signal stops at once, and still leaves no part file', { skip: !FFMPEG || (process.platform === 'win32' && 'no POSIX signals'), timeout: 120000 }, async () => {
  const { sub } = makeMedia();
  const long = path.join(sub, 'long.mp4');
  if (!fs.existsSync(long)) {
    execFileSync(FFMPEG, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-t', '20', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', long]);
  }
  const out = path.join(sub, 'stopped twice.mp4');
  const child = spawn(process.execPath, [CLI, long, '--shape', '--lossless', '--json', '--progress', '-o', out], { cwd: dir });
  let sent = false;
  child.stdout.resume();
  child.stderr.on('data', (b) => {
    if (!sent && String(b).includes('"progress"')) { sent = true; child.kill('SIGINT'); child.kill('SIGINT'); }
  });
  const code = await new Promise((resolve) => child.on('close', (c) => resolve(c)));
  assert.equal(code, 130);
  assert.equal(fs.existsSync(out), false);
  assert.deepEqual(fs.readdirSync(sub).filter((f) => f.includes('.part')), []);
});

// Windows refuses the last move while a scanner or player holds the new file.
// The video is finished by then, so the message says where it is and the file
// is left there, not deleted.
test('a refused final move says where the finished video is and leaves it there', { skip: !FFMPEG, timeout: 120000 }, async () => {
  const engine = require('../src/engine.cjs');
  const plan = require('../src/plan.js');
  const { sub, clip } = makeMedia();
  const out = path.join(sub, 'moved.mp4');
  const job = { video: clip, overlays: [{ ...plan.DEFAULT_OVERLAY, kind: 'shape', path: null, w: 0.2, h: 0.2 }] };
  const measured = await engine.probe(FFPROBE, job);
  const rename = fs.renameSync;
  fs.renameSync = () => { throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' }); };
  let err;
  try {
    await engine.composite(FFMPEG, job, measured, { out });
  } catch (e) {
    err = e;
  } finally {
    fs.renameSync = rename;
  }
  assert.ok(err, 'the run should have failed');
  assert.match(err.message, /The video finished but could not be moved to moved\.mp4 \(EPERM\)\. It is at /);
  assert.ok(err.partial && err.message.endsWith(err.partial));
  assert.ok(fs.existsSync(err.partial) && fs.statSync(err.partial).size > 0, 'the finished video is still there');
  assert.ok(!fs.existsSync(out));
  fs.unlinkSync(err.partial);
});

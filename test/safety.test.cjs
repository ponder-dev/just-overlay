'use strict';

/*
 * The promise: your video and everything you put on it are only ever read.
 *
 *   node test/safety.test.cjs
 *
 * Just Overlay writes in one place, the path outputPath returns. So the
 * promise reduces to a single claim: that path can never be a file the job
 * reads from, and never a file that already exists. This tries hard to make it
 * be.
 *
 * "A file the job reads from" is the part that is easy to get half right. It
 * is the video underneath and every asset laid on top of it. A logo, a
 * photograph, a clip somebody dropped into the corner of the frame: each one
 * is exactly as irreplaceable as the footage, and each one is a file this tool
 * happily has a path to. So the tests below drive the whole list, not the
 * first entry in it, and one of them writes an output straight over an overlay
 * asset to watch it be refused.
 *
 * The engine enforces the same rule again on its own side, and it does it by
 * calling isSafeOutput, so this file is testing the thing they both rely on
 * rather than a description of it.
 *
 * The last few tests read src/plan.js and src/engine.cjs back as text. plan.js
 * is meant to have no way of reaching a disk at all, and neither file is meant
 * to have any way of reaching a network. Asserting that against the shipped
 * source is what stops it quietly ceasing to be true as they grow.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');

const plan = require('../src/plan.js');
const engine = require('../src/engine.cjs');

// plan.js joins paths itself, keeping the folder's own separator, so tests on
// a POSIX-style folder compare with POSIX joins on every platform.
const posix = path.posix;
const DIR = '/tmp/some folder';

// Names chosen to collide if the naming rule were sloppy: ones that already
// look like our output, ones differing only by case, ones already carrying the
// numbered suffix the collision handler adds, and ones with barely any name at
// all to build from.
const NASTY = [
  'clip.mp4', 'clip-overlay.mp4', 'clip-overlay 2.mp4', 'clip-overlay 999.mp4',
  'clip-overlay-overlay.mp4', 'CLIP.MP4', 'Clip-Overlay.mp4', 'clip.MP4', 'CLIP-OVERLAY 2.MP4',
  'a.mp4', '-overlay.mp4', 'overlay.mp4', '.mp4', 'no-extension', '',
  'two.dots.mp4', 'spaces everywhere.mp4', 'ünïcodé.mp4', "quote'name.mp4",
  'clip.mov', 'clip.MOV', 'clip.mkv', 'logo.png', 'LOGO.PNG', 'clip-overlay.png',
];

test('the output is never the video, whatever it is called', () => {
  for (const name of NASTY) {
    for (const ext of ['.mp4', '.mov', '.mkv']) {
      const source = posix.join(DIR, name);
      const out = plan.outputPath(source, DIR, ext);
      assert.notEqual(out, source, `${name} -> ${out}`);
      assert.notEqual(out.toLowerCase(), source.toLowerCase(),
        `${name} -> ${out} differs only by case, which is the same file on a mac`);
      assert.equal(plan.isSafeOutput(out, [source]), true, `${name} -> ${out}`);
    }
  }
});

test('the output is never one of the things being laid on top either', () => {
  // A job reads as many files as it has layers, and the one the output is
  // named after is only the first of them. This is the one people forget.
  const assets = NASTY.map((n) => posix.join(DIR, n)).filter((p) => p !== DIR);
  for (const name of NASTY) {
    const out = plan.outputPath(posix.join(DIR, name), DIR, '.mp4', () => false, assets);
    assert.equal(plan.isSafeOutput(out, assets), true, `${name} -> ${out}`);
  }
});

test('the whole job route lands somewhere safe as well', () => {
  // outputFor is what an app would actually call, so the guarantee has to hold
  // through it and not only through the function underneath it.
  for (const name of NASTY) {
    for (const format of Object.keys(plan.OUTPUT_FORMATS)) {
      const job = {
        video: posix.join(DIR, name),
        overlays: [
          { kind: 'image', path: posix.join(DIR, 'logo.png') },
          { kind: 'shape', color: 'black' },
          { kind: 'video', path: posix.join(DIR, 'clip.mov') },
        ],
        output: { dir: DIR, format },
      };
      const out = plan.outputFor(job);
      assert.equal(plan.isSafeOutput(out, plan.inputPaths(job)), true, `${name} ${format} -> ${out}`);
      assert.equal(path.extname(out), plan.OUTPUT_FORMATS[format].ext, `${name} ${format}`);
    }
  }
});

test('it stays away even when every name it tries is taken', () => {
  for (const name of NASTY) {
    const source = posix.join(DIR, name);
    // Claim every path in the world exists, so the collision loop runs out.
    const out = plan.outputPath(source, DIR, '.mp4', () => true);
    assert.notEqual(out, source);
    assert.notEqual(out.toLowerCase(), source.toLowerCase());
    assert.equal(posix.dirname(out), DIR, 'and it still lands where it was asked to');
  }
});

test('a taken name is numbered up until one is free', () => {
  const taken = new Set([
    posix.join(DIR, 'clip-overlay.mp4'),
    posix.join(DIR, 'clip-overlay 2.mp4'),
    posix.join(DIR, 'clip-overlay 3.mp4'),
  ]);
  const out = plan.outputPath(posix.join(DIR, 'clip.mp4'), DIR, '.mp4', (p) => taken.has(p));
  assert.equal(out, posix.join(DIR, 'clip-overlay 4.mp4'));
});

test('a video that already looks like an output gets its own name, not the same one', () => {
  const source = posix.join(DIR, 'clip-overlay.mp4');
  const out = plan.outputPath(source, DIR, '.mp4');
  assert.equal(out, posix.join(DIR, 'clip-overlay-overlay.mp4'));
  assert.notEqual(out, source);
});

test('a name that differs only by case is treated as the same file', () => {
  // macOS and Windows are both case insensitive by default, so returning
  // clip-overlay.mp4 while CLIP-OVERLAY.MP4 sits in the folder is an overwrite.
  const assets = [posix.join(DIR, 'CLIP-OVERLAY.MP4')];
  const out = plan.outputPath(posix.join(DIR, 'clip.mp4'), DIR, '.mp4', () => false, assets);
  assert.equal(out, posix.join(DIR, 'clip-overlay 2.mp4'));
  assert.notEqual(out.toLowerCase(), assets[0].toLowerCase());
});

test('it lands where it was told to, not beside the video', () => {
  const out = plan.outputPath('/tmp/somewhere else/clip.mp4', DIR, '.mp4');
  assert.equal(posix.dirname(out), DIR);
});

test('with no folder given it lands beside the video', () => {
  for (const dir of ['', null, undefined]) {
    const out = plan.outputPath('/tmp/a folder/clip.mp4', dir, '.mp4');
    assert.equal(out, '/tmp/a folder/clip-overlay.mp4');
  }
});

test('a video with no name at all still gets somewhere safe to go', () => {
  for (const src of ['', undefined, null, '/', '   ']) {
    const out = plan.outputPath(src, DIR, '.mp4');
    assert.ok(out.length > DIR.length, `${JSON.stringify(src)} -> ${out}`);
    assert.equal(plan.isSafeOutput(out, [src]), true);
    assert.match(out, /\.mp4$/);
  }
});

test('a missing extension becomes one rather than a file with no suffix', () => {
  assert.match(plan.outputPath('/tmp/clip.mov', DIR, ''), /\.mp4$/);
  assert.match(plan.outputPath('/tmp/clip.mov', DIR, undefined), /\.mp4$/);
  assert.equal(plan.outputPath('/tmp/clip.mov', DIR, 'mov'), posix.join(DIR, 'clip-overlay.mov'),
    'and an extension given without its dot still gets one');
});

test('windows paths keep their separator', () => {
  const out = plan.outputPath('C:\\Users\\me\\clip.mp4', 'C:\\Users\\me', '.mp4');
  assert.equal(out, 'C:\\Users\\me\\clip-overlay.mp4');
  assert.equal(plan.isSafeOutput(out, ['C:\\Users\\me\\clip.mp4']), true);
});

test('isSafeOutput says no to the file it was given', () => {
  assert.equal(plan.isSafeOutput('/tmp/a.mp4', ['/tmp/a.mp4']), false);
  assert.equal(plan.isSafeOutput('/tmp/a-overlay.mp4', ['/tmp/a.mp4']), true);
  assert.equal(plan.isSafeOutput('/tmp/c.png', ['/tmp/a.mp4', '/tmp/b.mov', '/tmp/c.png']), false);
});

test('isSafeOutput is not fooled by how a path is written', () => {
  const input = '/tmp/folder/a.mp4';
  for (const same of [
    '/tmp/folder/a.mp4', '/tmp//folder/a.mp4', '/tmp/./folder/a.mp4',
    '/tmp/folder/A.MP4', '/TMP/FOLDER/a.mp4', '\\tmp\\folder\\a.mp4',
  ]) {
    assert.equal(plan.isSafeOutput(same, [input]), false, `${same} is the same file as ${input}`);
  }
  assert.equal(plan.isSafeOutput('/tmp/folder/a.mp4', ['/tmp/folder/a.mp4/']), false,
    'a trailing slash does not make it a different file');
});

test('isSafeOutput refuses to call nothing a safe path', () => {
  for (const nothing of ['', undefined, null, '/', 0, false]) {
    assert.equal(plan.isSafeOutput(nothing, ['/tmp/a.mp4']), false, `${JSON.stringify(nothing)}`);
  }
});

test('isSafeOutput copes with a list that is not a list', () => {
  assert.equal(plan.isSafeOutput('/tmp/out.mp4', undefined), true);
  assert.equal(plan.isSafeOutput('/tmp/out.mp4', []), true);
  assert.equal(plan.isSafeOutput('/tmp/out.mp4', '/tmp/out.mp4'), false, 'one path, not wrapped');
  assert.equal(plan.isSafeOutput('/tmp/out.mp4', [null, undefined, '', '/tmp/in.mp4']), true,
    'gaps in the list are gaps, not matches');
});

test('outputPath and isSafeOutput agree with each other, always', () => {
  // The two enforcement points have to be the same rule, or one of them is a
  // decoration. Anything outputPath hands back must pass the cheap check.
  const assets = NASTY.map((n) => posix.join(DIR, n));
  for (const name of NASTY) {
    for (const exists of [() => false, () => true, (p) => p.includes(' 2.')]) {
      const out = plan.outputPath(posix.join(DIR, name), DIR, '.mp4', exists, assets);
      assert.equal(plan.isSafeOutput(out, assets), true, `${name} -> ${out}`);
    }
  }
});

// ---------- the engine's own copy of the rule ----------

const composeJob = {
  video: '/clips/base.mp4',
  overlays: [
    { kind: 'image', path: '/art/logo.png', x: 0.1, y: 0.1, w: 0.2, start: 0, end: 5 },
    { kind: 'video', path: '/clips/pip.mp4', x: 0.5, y: 0.5, w: 0.3, start: 0, end: 5 },
  ],
};

const composeMeasured = {
  video: { width: 1920, height: 1080, duration: 60, fps: 30, hasAudio: true },
  overlays: [
    { width: 400, height: 200, duration: 0, hasAudio: false },
    { width: 640, height: 360, duration: 30, hasAudio: false },
  ],
};

const refuses = async (out) => {
  // The binary path is deliberate nonsense: every one of these has to be
  // refused before anything is spawned, so it can never be reached.
  await assert.rejects(
    () => engine.composite('/nonexistent/ffmpeg', composeJob, composeMeasured, { out }),
    /write over one of the files this is reading/,
    `writing to ${out}`
  );
};

test('the engine refuses to write over the video it is working on', async () => {
  await refuses('/clips/base.mp4');
  // Only the same file on a disk that ignores case; elsewhere it is another file.
  if (engine.CASE_BLIND) await refuses('/CLIPS/BASE.MP4');
  await refuses('/clips//base.mp4');
});

test('the engine refuses to write over an asset being laid on top', async () => {
  /*
   * The case worth having its own test. The video underneath is the obvious
   * thing to protect and the one every check remembers. A logo is a file
   * somebody chose from their own folders, it is often the only copy, and it
   * is sitting right there in the job as a path this tool has already opened
   * once.
   */
  await refuses('/art/logo.png');
  if (engine.CASE_BLIND) await refuses('/ART/LOGO.PNG');
  await refuses('/clips/pip.mp4');
});

test('the engine refuses a destination that is not a path at all', async () => {
  for (const nothing of [null, undefined, '', 0]) {
    await assert.rejects(
      () => engine.composite('/nonexistent/ffmpeg', composeJob, composeMeasured, { out: nothing }),
      /Nowhere to save to/,
    );
  }
});

test('the engine puts the job through validate before it spawns anything', async () => {
  // A job that cannot work is stopped at the door rather than half written.
  await assert.rejects(
    () => engine.composite('/nonexistent/ffmpeg', { video: null, overlays: [] }, composeMeasured, { out: '/tmp/x.mp4' }),
    /no video/,
  );
  await assert.rejects(
    () => engine.composite('/nonexistent/ffmpeg', { video: '/clips/base.mp4', overlays: [] }, composeMeasured, { out: '/tmp/x.mp4' }),
    /nothing to put on top/,
  );
});

test('the engine refuses a destination that already exists', async () => {
  const existing = path.join(__dirname, 'safety.test.cjs');
  await assert.rejects(
    () => engine.composite('/nonexistent/ffmpeg', composeJob, composeMeasured, { out: existing }),
    /already a file there/,
  );
});

// ---------- asserted against the shipped source ----------

const read = (file) => fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8');

test('the decision layer cannot touch a file even if it wanted to', () => {
  // Reading the source is the point: this asserts on the code that ships
  // rather than on a promise about it. A module with no way to reach the disk
  // cannot break the rule by accident later.
  const source = read('plan.js');
  assert.doesNotMatch(source, /\brequire\s*\(/, 'no requires, so nothing can be pulled in');
  assert.doesNotMatch(source, /(^|\n)\s*import[\s{]/, 'and no imports either');
  assert.doesNotMatch(source, /\bfs\./, 'no filesystem');
  assert.doesNotMatch(source, /\bchild_process\b/, 'and nothing that could spawn one');
  assert.doesNotMatch(source, /\bspawn\b/, 'nor anything that could run a binary');
});

test('neither file can reach a network, which is the whole point of the app', () => {
  // No calls of any kind, no telemetry, no updater. It is a claim on the box,
  // so it is a claim worth asserting against the source rather than trusting.
  for (const name of ['plan.js', 'engine.cjs']) {
    const text = read(name);
    assert.doesNotMatch(text,
      /\b(fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon|axios)\b/, name);
    assert.doesNotMatch(text, /node:(https?|net|dgram|tls|dns)\b/, name);
    assert.doesNotMatch(text, /\brequire\(['"](https?|net|dgram|tls|dns)['"]\)/, name);
    assert.doesNotMatch(text, /https?:\/\//, `${name}: not even a URL in a comment`);
  }
});

test('the engine reaches for nothing but node and the decisions next door', () => {
  const text = read('engine.cjs');
  const pulled = [...text.matchAll(/require\((['"])(.*?)\1\)/g)].map((m) => m[2]);
  assert.deepEqual(pulled.sort(), ['./kit/hdr.cjs', './kit/picture.cjs', './kit/svg.cjs', './plan.js', 'node:child_process', 'node:fs', 'node:os', 'node:path']);

  // The list above already proves it, and these say what it is for: the whole
  // job has to be drivable from a plain node script, or a command line tool
  // cannot exist and nothing can be tested without a window on screen.
  assert.doesNotMatch(text, /require\(['"]electron/, 'nothing that would tie it to a window');
  assert.doesNotMatch(text, /\b(document|ipcRenderer|ipcMain|BrowserWindow|contextBridge)\b/, 'and no DOM or IPC either');
});

test('plan.js loads in a browser without claiming a name somebody else wants', () => {
  /*
   * Two sibling apps hit this for real. Two files were pulled into one page
   * with script tags, both declared a top level `const api`, and the second
   * declaration threw a SyntaxError that killed the page with no clue as to
   * why. Script tags share one global lexical scope, so every top level name
   * in this file is effectively a public name.
   */
  const context = vm.createContext({ window: {} });
  vm.runInContext(read('plan.js'), context);

  assert.equal(typeof context.window.JustOverlayPlan, 'object');
  assert.equal(typeof context.window.JustOverlayPlan.pixelBox, 'function');
  assert.equal(typeof context.window.JustOverlayPlan.isSafeOutput, 'function');

  // The obvious names a second file would reach for are all still free.
  assert.doesNotThrow(() => vm.runInContext(
    'const api = 1; const plan = 1; const engine = 1; const job = 1; const overlay = 1; const layer = 1;',
    context));
});

test('the tool stays inside its one job', () => {
  /*
   * Just Overlay puts things on top of a video. It does not edit the timeline
   * underneath, write captions, grade color or touch the sound, because every
   * one of those is a sibling tool with its own opinions, and a feature that
   * drifts in here is a second implementation of something that already exists.
   *
   * The words below are the ffmpeg filters and the vocabulary those jobs would
   * need. Their absence from the source is the boundary, checked rather than
   * remembered.
   */
  const outOfScope = [
    /\bxfade\b/, /\bacrossfade\b/, /\bconcat=/, /\batempo\b/,
    /\bsubtitles=/, /\bass=/, /\bdrawtext\b/, /\btranscri/i,
    /\blut3d\b/, /\bcurves=/, /\bloudnorm\b/, /\bsidechaincompress\b/,
    /\bamix\b/, /\bafade\b/, /\bapad\b/, /\bwhisper\b/i,
  ];
  for (const name of ['plan.js', 'engine.cjs']) {
    const text = read(name);
    for (const pattern of outOfScope) {
      assert.doesNotMatch(text, pattern, `${name} has drifted into another tool's job: ${pattern}`);
    }
  }
});

test('names Windows keeps for devices are never a safe output', () => {
  for (const name of ['con', 'CON.mp4', 'nul.mov', 'Aux.webm', 'prn', 'com1.mp4', 'LPT9.mp4',
    'com\u00b9.mp4', 'nul. ', 'CON .mp4', 'con.backup.mp4']) {
    const out = posix.join(DIR, name);
    assert.equal(plan.isDeviceName(out), true, `${name} was not seen as a device`);
    assert.equal(plan.isSafeOutput(out, ['/tmp/clip.mp4']), false, name);
  }
  for (const name of ['console.mp4', 'con-overlay.mp4', 'com0.mp4', 'com10.mp4', 'nully.mp4', 'my con.mp4']) {
    assert.equal(plan.isDeviceName(posix.join(DIR, name)), false, `${name} was taken for a device`);
  }
  assert.equal(plan.isDeviceName('C:\\Users\\me\\Videos\\NUL.mp4'), true);
});

test('a video whose name starts with a device name still gets a file to go to', () => {
  for (const src of ['/tmp/con.mp4', '/tmp/con.take2.mp4', '/tmp/NUL.final.mov']) {
    const out = plan.outputPath(src, DIR, '.mp4');
    assert.equal(plan.isDeviceName(out), false, `${src} -> ${out}`);
    assert.equal(plan.isSafeOutput(out, [src]), true, `${src} -> ${out}`);
  }
});

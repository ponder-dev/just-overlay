'use strict';

/*
 * Finding ffmpeg: the Tool Belt's shared copy, then the carried one (only if
 * it can run), then PATH for the command line alone, searched by walking it
 * rather than by asking which or where.
 *
 *   node test/binaries.test.cjs
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const binaries = require('../src/binaries.cjs');

const win = process.platform === 'win32';
const EXE = win ? '.exe' : '';

function scratch() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'binaries-'));
}

function put(dir, name, mode) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name + EXE);
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n');
  if (!win) fs.chmodSync(file, mode);
  return file;
}

// Each test gets its own folders: a tool folder with nothing in it (so a
// checkout's real vendor/ffmpeg is not looked at), and the environment back
// as it was afterwards.
function withFolders(run) {
  const root = scratch();
  const shared = scratch();
  const onPath = scratch();
  const saved = { PATH: process.env.PATH, JUST_SHARED_FFMPEG: process.env.JUST_SHARED_FFMPEG };
  delete process.env.JUST_SHARED_FFMPEG;
  try {
    run({ root, shared, onPath, vendor: path.join(root, 'vendor', 'ffmpeg') });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const d of [root, shared, onPath]) fs.rmSync(d, { recursive: true, force: true });
  }
}

test("the Tool Belt's shared copy wins over the carried one and PATH", () => withFolders(({ root, shared, onPath, vendor }) => {
  const theirs = put(shared, 'ffmpeg', 0o755);
  put(vendor, 'ffmpeg', 0o755);
  put(onPath, 'ffmpeg', 0o755);
  process.env.PATH = onPath;
  process.env.JUST_SHARED_FFMPEG = shared;
  assert.equal(binaries.resolve('ffmpeg', true, root), theirs);
  assert.equal(binaries.resolve('ffmpeg', false, root), theirs);
}));

test('a carried file that cannot run is skipped', { skip: win && 'no execute bit on Windows' }, () => withFolders(({ root, onPath, vendor }) => {
  put(vendor, 'ffmpeg', 0o644);
  const good = put(onPath, 'ffmpeg', 0o755);
  process.env.PATH = onPath;
  assert.equal(binaries.resolve('ffmpeg', true, root), good);
}));

test('a runnable carried file wins over one on PATH', () => withFolders(({ root, onPath, vendor }) => {
  const mine = put(vendor, 'ffmpeg', 0o755);
  put(onPath, 'ffmpeg', 0o755);
  process.env.PATH = onPath;
  assert.equal(binaries.resolve('ffmpeg', true, root), mine);
}));

test('a PATH entry is found without which or where, and a folder of that name is not a program', () => withFolders(({ shared, onPath }) => {
  fs.mkdirSync(path.join(shared, 'ffprobe' + EXE));
  const real = put(onPath, 'ffprobe', 0o755);
  // Only these two on PATH, so which and where could not have been run.
  process.env.PATH = [shared, onPath].join(path.delimiter);
  assert.equal(binaries.fromPath('ffprobe'), real);
  assert.equal(binaries.fromPath('not-a-program-here'), null);
}));

test('the current folder is never searched unless PATH names it', () => withFolders(({ root, shared, onPath }) => {
  put(shared, 'ffmpeg', 0o755);
  const back = process.cwd();
  process.env.PATH = onPath;
  process.chdir(shared);
  try {
    assert.equal(binaries.fromPath('ffmpeg'), null);
    assert.throws(() => binaries.resolve('ffmpeg', true, root), /not found/);
  } finally {
    process.chdir(back);
  }
}));

test('the desktop app never looks on PATH, and nothing found is a plain error', () => withFolders(({ root, onPath }) => {
  put(onPath, 'ffmpeg', 0o755);
  process.env.PATH = onPath;
  assert.throws(() => binaries.resolve('ffmpeg', false, root), /missing a part/);
}));

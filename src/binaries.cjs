'use strict';

/*
 * Finding ffmpeg and ffprobe.
 *
 * Where the carried copies are is the family's one lookup, kit/binaries.cjs:
 * the Tool Belt's shared copy first, then the part folder the belt names, the
 * packaged app's resources, and a checkout's vendor/ffmpeg.
 *
 * The command line may also use the one on PATH, and that search stays here.
 * PATH is walked rather than asked of `which` or `where`: minimal Linux images
 * do not have `which`, and `where` on Windows looks in the current folder
 * first, which would run whatever ffmpeg.exe happened to be lying there.
 */

const fs = require('node:fs');
const path = require('node:path');
const where = require('./kit/binaries.cjs');

const ROOT = path.join(__dirname, '..');
const EXE = process.platform === 'win32' ? '.exe' : '';

// Runnable, not only present: a copy unzipped by hand without its execute bit
// would otherwise win over a good one on PATH and fail at spawn.
function runnable(file) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch (err) {
    return false;
  }
}

function fromPath(name) {
  const dirs = String(process.env.PATH || process.env.Path || '').split(path.delimiter).filter((d) => d && path.isAbsolute(d)); // never the current folder
  for (const dir of dirs) {
    const full = path.join(dir, name + EXE);
    if (runnable(full)) return full;
  }
  return null;
}

/**
 * @param name       'ffmpeg' or 'ffprobe'
 * @param allowPath  false for the desktop app, which must not depend on the
 *                   machine having its own ffmpeg
 * @param root       the tool's own folder
 */
function resolve(name, allowPath = true, root = ROOT) {
  const carried = where.find(name, { root });
  if (carried && runnable(carried)) return carried;
  if (allowPath) {
    const hit = fromPath(name);
    if (hit) return hit;
  }
  const searched = allowPath ? 'bundled or on PATH' : 'bundled';
  throw new Error(
    `${name} not found (${searched}).\n` +
    (allowPath
      ? `Install it with your package manager, for example:\n` +
        `  arch    sudo pacman -S ffmpeg\n` +
        `  debian  sudo apt install ffmpeg\n` +
        `  mac     brew install ffmpeg\n` +
        `  windows winget install Gyan.FFmpeg`
      // Seen by a person when it happens in the app, where the binaries
      // should have come in the download, so the remedy for them comes first.
      : 'This copy of Just Overlay is missing a part it needs. Download it again from ponderdev.com.\n' +
        '(Working from the source? npm run fetch-ffmpeg puts it in vendor/.)'),
  );
}

module.exports = { resolve, fromPath };

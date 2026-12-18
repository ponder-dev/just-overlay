'use strict';

/*
 * Just Overlay: put things on top of a video.
 *
 * This file is only wiring. plan.js decides where a layer sits and when it is
 * on screen, engine.cjs turns that into one ffmpeg run, and neither of them
 * knows anything about Electron, so both run from a plain node script and
 * src/cli.cjs is a wrapper rather than a second app.
 *
 * The shell around that is shared across the family: lifecycle, window
 * options, the licences window, reveal, open-site and the media scheme are the
 * same in every tool in this family, and a change to any of them here is drift
 * rather than a decision. What is Just Overlay's own is the six handlers under
 * the marked heading, and MEDIA_TYPES, which carries pictures because half of
 * what this tool opens is a picture.
 *
 * Two rules hold throughout. The files you pick are only ever read, and the
 * app never touches the network: no updater, no telemetry, no version check.
 * The single thing that can leave this machine is a browser being told to open
 * ponderdev.com, from one hardcoded handler that takes no arguments.
 */

const { app, BrowserWindow, screen, ipcMain, dialog, shell, protocol, session } = require('electron');
// The frame: a dark title bar of the app's own on Windows and Linux, the traffic lights on a Mac.
const { frame, dress } = require('./kit/window.cjs');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { Readable } = require('node:stream');

const engine = require('./engine.cjs');
const { scan } = require('./kit/scan.cjs');
const plan = require('./plan.js');
const binaries = require('./binaries.cjs');

// The tool's own version, from its package.json. Not app.getVersion(): run by
// a test or a harness, Electron reports its own version instead.
const APP_VERSION = (() => {
  try { return require(path.join(__dirname, '..', 'package.json')).version; } catch (e) { return app.getVersion(); }
})();

// The window's language on this side too, so a picker's title and every
// message sent to the window say the same language as the page. The window
// tells it the language as it starts; until then it is English.
const { language } = require('./kit/lang.cjs');
const { offerMenuEntry } = require('./kit/desktop.cjs');
// Your turn in a flow (CONTRACT.md section 13): the belt opens this window with files handed in.
const { create: createTurn } = require('./kit/turn.cjs');
const { family } = require('./kit/family.cjs');
const words = language({
  ipcMain, shell,
  strings: require('./renderer/strings.js'),
  issues: 'https://github.com/ponder-dev/just-overlay/issues',
  tool: 'Just Overlay',
});
// plan and the engine say things through the same words, so the problems,
// refusals and errors that reach the window arrive in its language (the
// command line never hands words over, and stays English). ffmpeg's own lines
// are passed on as they are.
plan.useWords(words);
// "Try Just Fits": a sibling's page on ponderdev.com, by id only.
family({ ipcMain, shell });

let win = null;
let licenceWindow = null;
let running = null;
// The flow the window was opened for, if any (set in registerHandlers, before the first window).
let beltTurn = null;
// The folder of the last file chosen, from a dialog or a drop. Windows starts
// an Open window in Downloads otherwise, which is usually empty and, filtered
// to videos or pictures, shows nothing at all.
let lastOpenDir = null;

/* --- the bundled binaries --------------------------------------------- */

function vendorDir() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'ffmpeg')
    : path.join(__dirname, '..', 'vendor', 'ffmpeg');
}

// The app must never fall back to a system ffmpeg: someone who downloaded a
// finished app should not discover it needs a video encoder installing. The
// command line is the opposite and does fall back, which is why the two share
// a resolver with a flag rather than each having their own.
function binary(name) {
  return binaries.resolve(name, [vendorDir()], false);
}

/* --- serving the files to the page ------------------------------------- */

/*
 * The page is loaded from disk and has to show what the person using the app
 * picked, so something has to bridge the two. The tempting shortcut is
 * webSecurity: false, which lets any page read any file and is not a shortcut,
 * it is turning the wall off. Instead there is one scheme, and it serves
 * exactly the files that were chosen in the file dialog or dropped on the
 * window.
 *
 * The allowlist is the whole point. A protocol handler that will stream any
 * absolute path is a file read primitive dressed up as a convenience, so this
 * one resolves symlinks at both ends and refuses anything it was not handed.
 */
const MEDIA_SCHEME = 'justoverlay-media';
const allowed = new Set();
// What this app wrote itself, which the page may ask to see in the folder but
// which the media scheme does not serve.
const made = new Set();

function realOrNull(p) {
  try { return fs.realpathSync(path.resolve(p)); } catch (err) { return null; }
}

// Registered before the app is ready, which is the only time this can happen.
// standard so relative URLs and origins behave, secure so the page is not
// downgraded to mixed content, supportFetchAPI and stream so a <video> or an
// <audio> can ask for byte ranges and seek.
protocol.registerSchemesAsPrivileged([{
  scheme: MEDIA_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
}]);

/*
 * What the page is allowed to be shown, and as what.
 *
 * Pictures matter here as much as video, which is not true of every tool in
 * this family: an overlay is a logo, a signature, a photograph, as often as it
 * is a clip. An extension not on this table is still served, as
 * application/octet-stream, which a <video> or an <img> will refuse to draw.
 * Anything not on the allowlist is refused outright, which is a different
 * thing and is the security boundary.
 *
 * No audio types. Nothing in this app plays sound on its own, and the one
 * soundtrack there is arrives inside the base video.
 */
const MEDIA_TYPES = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime',
  '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.avif': 'image/avif',
  '.bmp': 'image/bmp', '.tif': 'image/tiff', '.tiff': 'image/tiff',
};

// What each picker offers. Kept beside the table above, because a format the
// dialog will hand over and the scheme will not serve is a file that opens and
// then shows as a blank rectangle.
const VIDEO_EXTENSIONS = ['mp4', 'mov', 'm4v', 'mkv', 'webm', 'avi'];
const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'bmp', 'tif', 'tiff'];

// What a file is by its name, so the window can say "that is a picture" or
// "that is a sound" instead of failing on it later.
const AUDIO_EXTENSIONS = ['mp3', 'wav', 'flac', 'aac', 'm4a', 'ogg', 'oga', 'opus', 'wma', 'aif', 'aiff'];
function kindOf(file) {
  const ext = path.extname(file).slice(1).toLowerCase();
  if (VIDEO_EXTENSIONS.includes(ext)) return 'video';
  if (IMAGE_EXTENSIONS.includes(ext) || ['heic', 'heif', 'svg'].includes(ext)) return 'picture';
  if (AUDIO_EXTENSIONS.includes(ext)) return 'sound';
  return 'other';
}

/** Add picked files to the set the media scheme will serve. */
function allowMedia(paths) {
  for (const p of paths) {
    try {
      allowed.add(fs.realpathSync(path.resolve(p)));
    } catch (err) {
      // A file that cannot be resolved cannot be served either, so there is
      // nothing to record and nothing to report here.
    }
  }
  return paths;
}

/*
 * A file that cannot be read, said for a person and in the window's language.
 * The engine's own line names the file and what ffprobe said; the window shows
 * this instead, which says what to try. Anything else passes on as it is.
 */
function friendlyError(err) {
  if (!err || !err.unreadable) return err;
  const name = err.file;
  return new Error(err.unreadable === 'layer'
    ? words.t('{name} could not be read as a picture or a clip. It may be damaged, or not really a picture. Check it opens somewhere else, or leave it out.', { name })
    : words.t('{name} could not be opened as a video. It may be empty, cut short or not really a video. Try playing it somewhere else; if it will not play there either, get a fresh copy.', { name }));
}

/** Throws unless every path came out of the file dialog or a drop. */
function requireAllowed(paths) {
  for (const p of paths) {
    let real;
    try {
      real = fs.realpathSync(path.resolve(p));
    } catch (err) {
      throw new Error(words.t('Cannot read {name}', { name: path.basename(String(p)) }));
    }
    if (!allowed.has(real)) throw new Error(words.t('That file was not one you chose, so it will not be opened'));
  }
}

function mediaUrl(file) {
  // Kept in the query rather than the path because a standard scheme
  // normalises its path, and a Windows path or one containing ".." must
  // survive the round trip byte for byte.
  return `${MEDIA_SCHEME}://file/?p=${encodeURIComponent(file)}`;
}

/**
 * Answers the media scheme, with byte ranges, so a long file can be scrubbed.
 * Called once the app is ready. Exported so the window test registers the
 * same handler the app uses rather than a stand-in written to pass.
 */
function serveMedia() {
  // Nothing in this app wants a camera, a microphone, a notification or a
  // location, so no request for one can be genuine. The one it does make is a
  // clipboard write, when Copy skill is pressed.
  session.defaultSession.setPermissionRequestHandler((_wc, perm, done) => done(perm === 'clipboard-sanitized-write'));

  protocol.handle(MEDIA_SCHEME, async (request) => {
    const asked = new URL(request.url).searchParams.get('p');
    if (!asked) return new Response('No file asked for', { status: 400 });

    let file;
    try {
      file = fs.realpathSync(path.resolve(asked));
    } catch (err) {
      return new Response('Not found', { status: 404 });
    }
    if (!allowed.has(file)) return new Response('Not yours to read', { status: 403 });

    const stat = await fsp.stat(file);
    // A folder can be in the set (a dropped or chosen folder is), but only
    // files are ever served out of it.
    if (!stat.isFile()) return new Response('Not a file', { status: 403 });
    const type = MEDIA_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';

    // Chromium asks for ranges as soon as anyone drags a playhead, and a
    // handler that answers 200 with the whole file every time makes scrubbing
    // a long file feel broken.
    let start = 0;
    let end = stat.size - 1;
    let status = 200;
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(request.headers.get('range') || '').trim());
    if (range && (range[1] || range[2])) {
      if (range[1]) {
        start = Number(range[1]);
        if (range[2]) end = Math.min(end, Number(range[2]));
      } else {
        start = Math.max(0, stat.size - Number(range[2]));
      }
      if (start > end || start >= stat.size) {
        return new Response('Range not satisfiable', {
          status: 416,
          headers: { 'Content-Range': `bytes */${stat.size}` },
        });
      }
      status = 206;
    }

    const headers = {
      'Content-Type': type,
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
      // Local files only, so there is nowhere for this to be cached to.
      'Cache-Control': 'no-store',
    };
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;

    return new Response(Readable.toWeb(fs.createReadStream(file, { start, end })), { status, headers });
  });
}

/* --- wiring ------------------------------------------------------------ */

// The window options live out here so the window test can build its window
// from the same object the app does. A test that writes its own options is
// testing its own options.
const WINDOW_OPTIONS = {
  width: 1100,
  height: 800,
  // Not 900: the kit's one-column page starts at max-width 900px, which matches
  // a 900 wide window, and the settings tabs then drop below the fold.
  minWidth: 920,
  minHeight: 640,
  // The kit's frame: the title bar, and backgroundColor (the kit's --bg, so
  // nothing flashes while the page loads). The window test compares them.
  ...frame(),
  webPreferences: {
    preload: path.join(__dirname, 'preload.cjs'),
    contextIsolation: true,
    nodeIntegration: false,
    // The version for the start screen: a sandboxed preload cannot read
    // package.json, so it comes across on argv.
    additionalArguments: ['--app-version=' + APP_VERSION],
  },
};

// A laptop at 1366x768 has about 728 pixels of height left for a window once
// the taskbar (or the menu bar and Dock) is taken off, and a window opened
// taller than that put the bottom of the screen, the main button included,
// out of reach under the taskbar. So the window, and its minimum, are fitted
// to the work area of the screen it opens on.
function fitToScreen(opts) {
  const area = screen.getPrimaryDisplay().workAreaSize;
  const fit = { ...opts };
  for (const [key, side] of [['width', 'width'], ['height', 'height'], ['minWidth', 'width'], ['minHeight', 'height']]) {
    if (typeof fit[key] === 'number') fit[key] = Math.min(fit[key], area[side]);
  }
  return fit;
}

/*
 * Exported so test/window.test.cjs can register the same handlers against its
 * own window. Without that the test would be checking a renderer that has
 * nothing to talk to, and would miss a handler going missing here.
 */
/*
 * The pictures a flow saved for this step, in the command line's own words:
 * --image <file>, each followed by its --at x,y and --size w. Only a picture
 * that is there, by a full path, is taken; it is allowed to be served the way
 * a chosen one is. Anything else in the list is left to the tool as it is.
 */
function turnLayers(args) {
  const layers = [];
  const list = Array.isArray(args) ? args.map(String) : [];
  const nums = (v, n) => { const a = String(v).split(',').map(Number); return a.length === n && a.every(Number.isFinite) ? a : null; };
  for (let i = 0; i < list.length; i++) {
    if (list[i] === '--image' && list[i + 1]) {
      const file = list[++i];
      let ok = false;
      try { ok = path.isAbsolute(file) && fs.statSync(file).isFile() && IMAGE_EXTENSIONS.includes(path.extname(file).slice(1).toLowerCase()); } catch (err) { ok = false; }
      if (ok) { allowMedia([file]); layers.push({ kind: 'image', path: file }); } else layers.push(null);
    } else if (list[i] === '--at' && list[i + 1]) {
      const v = nums(list[++i], 2); const last = layers[layers.length - 1];
      if (v && last) { last.x = v[0]; last.y = v[1]; }
    } else if (list[i] === '--size' && list[i + 1]) {
      const v = nums(list[++i], 1); const last = layers[layers.length - 1];
      if (v && last && v[0] > 0) last.w = v[0];
    }
  }
  return layers.filter(Boolean);
}

function registerHandlers({ argv = process.argv } = {}) {
  // Read before the first window is made. The video goes through the same door
  // a dropped file does, and the pictures the flow saved ride along as layers.
  // Once the person says Done or Skip the window closes itself (a test keeps it open).
  beltTurn = createTurn({
    app, ipcMain, tool: 'justoverlay', argv,
    admit: async (paths) => {
      // One turn of the event loop first: the first handoff is read inside createTurn, before beltTurn is set.
      await null;
      const list = paths.filter((p) => typeof p === 'string');
      allowMedia(list);
      const ok = list.filter((p) => { try { return allowed.has(fs.realpathSync(path.resolve(p))); } catch (err) { return false; } });
      if (ok.length) lastOpenDir = path.dirname(path.resolve(ok[0]));
      return { paths: ok, layers: turnLayers(beltTurn && beltTurn.handoff ? beltTurn.handoff.args : []) };
    },
    getWindow: () => win,
    afterAnswer: () => { if (process.env.JUST_TEST_NO_WINDOW !== '1') setTimeout(() => app.quit(), 1500); },
  });

  // Nothing in this app navigates and nothing opens a second window of its
  // own, so both are refused rather than filtered. There is no allowlist to
  // get wrong if there is no allowlist.
  app.on('web-contents-created', (_e, contents) => {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (e) => e.preventDefault());
  });

  // Dropping a file is the same act of choosing as picking one, so it grants
  // the same permission. The paths can only have come from webUtils in the
  // preload, and allowMedia drops anything that does not resolve on disk.
  ipcMain.handle('admit-dropped', async (_e, paths) => {
    const list = (Array.isArray(paths) ? paths : [paths]).filter((p) => typeof p === 'string');
    allowMedia(list);
    const admitted = list.filter((p) => {
      try { return allowed.has(fs.realpathSync(path.resolve(p))); } catch (err) { return false; }
    });
    if (admitted.length) lastOpenDir = path.dirname(path.resolve(admitted[0]));
    return admitted;
  });

  // Only a file the person chose, dropped or had made here: the page cannot
  // point Finder or Explorer at anything else.
  ipcMain.handle('reveal', (_e, file) => {
    if (typeof file !== 'string' || !file) return;
    const real = realOrNull(file);
    if (!real || !(allowed.has(real) || made.has(real))) return;
    shell.showItemInFolder(real);
  });

  // Takes no argument on purpose. A handler that accepts a URL and passes it
  // to the operating system hands the page whatever the OS will open, which
  // is a great deal more than a web address. There is one destination and it
  // is written here.
  ipcMain.handle('open-site', () => shell.openExternal('https://ponderdev.com'));
  // The start screen's "How it works", for the skill line: the same rule, one
  // fixed address written here and nothing taken from the page.
  ipcMain.handle('open-how-it-works', () => shell.openExternal('https://ponderdev.com/tools/just-overlay/how-it-works'));

  // The skill that ships with the app, as text, for the start screen's Copy
  // skill. One fixed file inside the app; the page names no path.
  ipcMain.handle('skill-text', () => fs.readFileSync(path.join(__dirname, '..', 'agents', 'skills', 'justoverlay', 'SKILL.md'), 'utf8'));

  // The GPL wants its notices readable by whoever has the app, not just by
  // whoever finds the repo, so they open in a local window of their own. Also
  // a local file, also no network.
  ipcMain.handle('open-licences', () => {
    if (licenceWindow && !licenceWindow.isDestroyed()) return licenceWindow.focus();
    licenceWindow = new BrowserWindow({
      width: 720,
      height: 680,
      title: words.t('Licences and credits'),
      ...frame(),
      webPreferences: { contextIsolation: true, nodeIntegration: false },
    });
    dress(licenceWindow);
    licenceWindow.setMenuBarVisibility(false);
    licenceWindow.loadFile(path.join(__dirname, 'renderer', 'licenses.html'));
  });

  /* === WHAT JUST OVERLAY ACTUALLY DOES =================================
   *
   * Everything above is shell and is the same in every tool. Six channels,
   * and the rule they all obey: a picker is the only thing that grants the
   * page permission to read a file, and anything that later takes a path from
   * the page checks it against that set before it goes near a disk.
   *
   * A composition reads more files than most jobs in this family. The base
   * video, and then every asset laid on top of it, each one somebody's logo or
   * somebody's photograph. plan.inputPaths is what enumerates them, so there
   * is no second list kept here to fall behind the layers it describes.
   * ==================================================================== */

  // A Mac's Open window can take files and folders in one go; Windows and
  // Linux cannot (asked for both, they show a folder picker), so there this
  // picks files and the start screen's Choose a folder (pick-folder) brings a
  // folder in.
  ipcMain.handle('pick-video', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: words.t('The video to put things on'),
      defaultPath: lastOpenDir || app.getPath('documents'),
      properties: process.platform === 'darwin'
        ? ['openFile', 'openDirectory', 'multiSelections']
        : ['openFile', 'multiSelections'],
      filters: [{ name: words.t('Video'), extensions: VIDEO_EXTENSIONS }],
    });
    if (r.canceled || !r.filePaths.length) return [];
    lastOpenDir = path.dirname(r.filePaths[0]);
    // Picking a file is the only thing that grants the page permission to see
    // it. Everything downstream checks against this set.
    return allowMedia(r.filePaths);
  });

  // Folders alone, for Windows and Linux, where pick-video cannot offer them.
  ipcMain.handle('pick-folder', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: words.t('A folder of videos'),
      defaultPath: lastOpenDir || app.getPath('documents'),
      properties: ['openDirectory', 'multiSelections'],
    });
    if (r.canceled || !r.filePaths.length) return [];
    lastOpenDir = path.dirname(r.filePaths[0]);
    return allowMedia(r.filePaths);
  });

  /*
   * What several paths, or a folder, hold (the kit's scan.cjs). The paths must
   * already be ones the person chose or dropped, so this can never be used to
   * walk a folder nobody offered, and what it finds inside a folder is added
   * to the set the media scheme will serve, because choosing a folder is
   * choosing what is in it.
   *
   * kind 'video' is for the video underneath: a file named on its own is taken
   * whatever it is called, so the probe can say why it cannot be read. kind
   * 'layers' is for things laid on top: only pictures and clips are taken, a
   * folder's or not. Just Overlay's own earlier results (name-overlay.mp4) are
   * passed over inside a folder, so one made from a folder is not taken back
   * in as the video to work on.
   */
  ipcMain.handle('gather', async (_e, { paths, kind } = {}) => {
    const list = (Array.isArray(paths) ? paths : []).filter((p) => typeof p === 'string');
    requireAllowed(list);
    const video = kind === 'video';
    const extensions = (video ? VIDEO_EXTENSIONS : [...IMAGE_EXTENSIONS, ...VIDEO_EXTENSIONS]).map((e) => `.${e}`);
    const found = await scan(list, { extensions, ours: /-overlay( \d+)?$/i, anyNamed: video });
    allowMedia(found.files.map((f) => f.path));
    // Files named on their own that were passed over for what they are, so
    // the page can name them rather than say "that" about a whole drop.
    const skipped = [];
    if (!video) {
      for (const p of list) {
        try {
          if (fs.statSync(p).isFile() && !extensions.includes(path.extname(p).toLowerCase())) {
            skipped.push({ name: path.basename(p), kind: kindOf(p), ext: path.extname(p).slice(1).toLowerCase() });
          }
        } catch (err) { /* gone since it was dropped: scan reports it as missing */ }
      }
    }
    return {
      files: found.files.map(({ path: file, name, bytes }) => ({ path: file, name, bytes, kind: kindOf(file) })),
      folders: found.folders,
      missing: found.missing.length,
      skipped,
    };
  });

  // Pictures and clips are picked through the same handler with a different
  // filter, because they are the same act: choosing something to lay on top.
  // A shape has no file, so it never comes through here at all.
  ipcMain.handle('pick-overlay', async (_e, kind) => {
    const video = kind === 'video';
    const r = await dialog.showOpenDialog(win, {
      title: video ? words.t('A video to lay on top') : words.t('A picture to lay on top'),
      defaultPath: lastOpenDir || app.getPath('documents'),
      properties: ['openFile', 'multiSelections'],
      filters: video
        ? [{ name: words.t('Video'), extensions: VIDEO_EXTENSIONS }]
        : [{ name: words.t('Pictures'), extensions: IMAGE_EXTENSIONS }],
    });
    if (r.canceled || !r.filePaths.length) return [];
    lastOpenDir = path.dirname(r.filePaths[0]);
    return allowMedia(r.filePaths);
  });

  /*
   * Measure the whole job at once.
   *
   * The base video's size is the frame and its length is the timeline, and
   * every asset's proportions decide how tall it sits on screen, so there is
   * no useful half measurement here. engine.probe keeps the answers lined up
   * with the layers by position and returns null for a shape, which has
   * nothing to measure.
   */
  ipcMain.handle('probe', async (_e, job) => {
    requireAllowed(plan.inputPaths(job));
    try {
      return await engine.probe({ ffprobe: binary('ffprobe') }, job);
    } catch (err) { throw friendlyError(err); }
  });

  /*
   * One small frame of a clip the person chose, as a picture the page can show
   * in the layer's tile. Made by ffmpeg, a little in from the start (a clip
   * often opens on black), kept for the rest of the run, and refused for any
   * file the person did not choose. A clip it cannot read has no picture,
   * and the tile keeps its icon.
   */
  const frames = new Map();
  ipcMain.handle('frame-of', async (_e, file) => {
    if (typeof file !== 'string') return '';
    requireAllowed([file]);
    if (frames.has(file)) return frames.get(file);
    const made = await new Promise((resolve) => {
      require('node:child_process').execFile(binary('ffmpeg'), [
        '-hide_banner', '-loglevel', 'error', '-ss', '0.1', '-i', file,
        '-frames:v', '1', '-vf', 'scale=208:-2', '-f', 'image2pipe', '-c:v', 'mjpeg', '-q:v', '5', '-',
      ], { encoding: 'buffer', maxBuffer: 4 * 1024 * 1024, timeout: 20000 }, (err, out) => {
        resolve(!err && out && out.length ? `data:image/jpeg;base64,${out.toString('base64')}` : '');
      });
    });
    frames.set(file, made);
    return made;
  });

  /*
   * Where the finished video goes.
   *
   * The name offered is plan.outputFor, which is the same name the command
   * line would choose, worked out against every file this job reads and
   * against what is already on the disk. A save dialog will still happily
   * offer a file that exists, so the refusal lives behind it rather than in
   * it, in the handler below.
   */
  ipcMain.handle('choose-output', async (_e, job) => {
    const suggested = plan.outputFor(job, fs.existsSync);
    const format = (job && job.output && job.output.format) || plan.DEFAULT_FORMAT;
    const shape = plan.OUTPUT_FORMATS[format] || plan.OUTPUT_FORMATS[plan.DEFAULT_FORMAT];
    // In a flow the result goes into the flow's folder, under a free name, with no dialog.
    const inTheFlow = beltTurn && beltTurn.outputFor(path.basename(suggested));
    if (inTheFlow) return inTheFlow;
    const r = await dialog.showSaveDialog(win, {
      defaultPath: suggested,
      filters: [{ name: ({ mov: words.t('MOV video'), mkv: words.t('MKV video') })[format] || words.t('MP4 video'), extensions: [shape.ext.slice(1)] }],
    });
    if (r.canceled || !r.filePath) return null;
    // Windows and Linux let a person type any name. The container is the one
    // the select says, so the name is made to match it rather than the file
    // quietly being a different kind from what the page was told.
    return plan.nameWithExtension(r.filePath, format);
  });

  ipcMain.handle('composite', async (_e, { job, out } = {}) => {
    if (running) return { ok: false, refused: true, error: words.t('Something is already being made') };
    let refused = true;
    try {
      if (typeof out !== 'string' || !out.trim() || !path.isAbsolute(out)) {
        throw new Error(words.t('No place was chosen to save the video. Press Make the video and pick one.'));
      }
      const sources = plan.inputPaths(job);
      if (!sources.length) throw new Error(words.t('There is no video to put anything on yet'));
      requireAllowed(sources);

      // Second of the three places the promise is enforced, and the one the
      // app goes through. plan.js names a safe path, this refuses an unsafe
      // one, and the engine asserts it again before it spawns.
      if (!plan.isSafeOutput(out, sources)) {
        throw new Error(words.t('That is one of the files this is reading. Just Overlay never writes over your video or anything you put on it, so pick another name.'));
      }
      if (fs.existsSync(out)) {
        throw new Error(words.t('There is already a file with that name, and Just Overlay never writes over one. Pick another name.'));
      }

      const ctl = engine.control();
      running = ctl;
      refused = false;
      const measurements = await engine.probe({ ffprobe: binary('ffprobe') }, job);
      const done = await engine.composite(binary('ffmpeg'), job, measurements, { out, ctl }, (p) => {
        if (win && !win.isDestroyed()) win.webContents.send('composite-progress', p);
      });
      const real = realOrNull(done.path);
      if (real) made.add(real);
      return { ok: true, path: done.path };
    } catch (err) {
      if (err && err.cancelled) return { ok: false, cancelled: true, error: words.t('Cancelled') };
      return { ok: false, refused, error: String(friendlyError(err).message || err) };
    } finally {
      running = null;
    }
  });

  ipcMain.handle('cancel-composite', () => {
    if (running) running.cancel();
  });
}

/*
 * Closing the window, Alt+F4, Cmd+Q and the quit that follows the last window
 * all come through the window's close. While a video is being made that asks
 * first; leaving means stopping it, and the half-written file goes with it
 * (the engine removes its part file when it is cancelled).
 */
let quitConfirmed = false;
let asking = false;

function isMaking() { return Boolean(running); }

function guardClose(w) {
  w.on('close', (e) => {
    if (quitConfirmed || !running) return;
    e.preventDefault();
    if (asking) return;
    asking = true;
    dialog.showMessageBox(w, {
      type: 'question',
      buttons: [words.t('Keep going'), words.t('Stop and quit')],
      defaultId: 0,
      cancelId: 0,
      title: 'Just Overlay',
      message: words.t('A video is still being made.'),
      detail: words.t('If you quit now it is stopped and nothing is saved. Your original is not touched.'),
    }).then(async ({ response }) => {
      asking = false;
      if (response !== 1) return;
      quitConfirmed = true;
      if (running) running.cancel();
      // The run's own clean-up removes the part file; give it a moment.
      for (let i = 0; i < 50 && running; i++) await new Promise((r) => setTimeout(r, 100));
      if (!w.isDestroyed()) w.close();
    }).catch(() => { asking = false; });
  });
}

function createWindow() {
  win = new BrowserWindow({
    ...fitToScreen(WINDOW_OPTIONS),
  });
  dress(win);
  guardClose(win);
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // A Linux AppImage asks once to be in the applications menu, after the page
  // has told main its language, so the question is in it.
  win.webContents.once('did-finish-load', () => {
    setTimeout(() => { offerMenuEntry({ app, dialog, win, words }).catch(() => {}); }, 1500);
  });
}

// The window test sets JUST_TEST_NO_WINDOW so requiring this file registers the
// handlers without also opening a window. require.main cannot be the guard:
// run from source on Electron 43 (npm start) it is not this file, so nothing
// would open.
if (process.env.JUST_TEST_NO_WINDOW !== '1') {
  registerHandlers();
  app.whenReady().then(() => {
    serveMedia();
    createWindow();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}

module.exports = {
  registerHandlers, serveMedia, allowMedia, requireAllowed, binary, mediaUrl, guardClose, isMaking,
  turn: () => beltTurn,
  WINDOW_OPTIONS, MEDIA_SCHEME,
};

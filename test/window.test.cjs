'use strict';
process.env.KIT_NO_EXTERNAL = '1';   // never the person's real browser: the kit's guard records every external open instead
const { fitCheck } = require('../scripts/kit/window-test.cjs');   // before main: this is what puts the guard in

/*
 * The shared conformance test. BRIDGE is the
 * only per-tool part of it; everything else should stay identical across the
 * family, so a fix found in one tool is a fix in all of them.
 *
 * Boots the real window offscreen and checks it renders.
 *
 *   node scripts/kit/electron.cjs test/window.test.cjs [screenshot.png]
 *
 * This layer exists for what nothing else catches, and every check below is
 * here because something got through without it: a policy that blocked its own
 * stylesheet, a preload that died silently because a sandboxed preload cannot
 * require a local file, a footer that quietly lost its credit, a window
 * background that drifted away from --bg and flashed the wrong color. It also
 * exercises the media scheme, because a protocol handler that will stream any
 * absolute path is a file read primitive dressed up as a convenience, and the
 * only proof it is not one is watching it refuse.
 */

const { app, BrowserWindow, session, ipcMain, dialog, shell } = require('electron');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const binaries = require('../src/binaries.cjs');

// Its own Electron profile for every run, removed on exit: a test that hangs
// cannot leave its language (localStorage) or anything else set for the next
// tool's test, and two runs at once never share a profile.
const profile = fs.mkdtempSync(path.join(os.tmpdir(), path.basename(path.resolve(__dirname, '..')) + '-window-test-'));
app.setPath('userData', profile);
process.on('exit', () => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* left for the system's temp clean-up */ } });

// The real handlers and the real window options, so this checks the window
// main actually builds rather than one written here to make the test pass.
// Set before the require: main opens its own window unless told not to.
process.env.JUST_TEST_NO_WINDOW = '1';
const main = require('../src/main.cjs');
if (!require('electron').shell.openExternal.kitGuard) throw new Error('shell.openExternal is not guarded, so a click in this test could open the real browser (KIT_NO_EXTERNAL and the kit guard in scripts/kit/window-test.cjs)');
const { dress } = require('../src/kit/window.cjs');
main.registerHandlers();

const ROOT = path.join(__dirname, '..');
const RENDERER = path.join(ROOT, 'src', 'renderer');
// A CI runner needs --no-sandbox, and Electron leaves its own switches in
// argv with the script path after them, so argv[2] is sometimes this file.
// Taking it at its word would write a PNG over this test, so anything starting
// with a dash, and this file itself, are not a screenshot.
const shot = process.argv.slice(2).find(
  (arg) => !arg.startsWith('-') && path.resolve(arg) !== __filename);
const problems = [];

/* === THE ONE PER-TOOL PART ===============================================
 * Every key the renderer is allowed to expect, and nothing else is promised.
 * The standard ones are in every tool; the rest are Just Overlay's own.
 *
 * This is checked in both directions on purpose. A key here and not on the
 * bridge is a renderer calling something that does not exist. A key on the
 * bridge and not here is surface nobody decided to expose.
 * ====================================================================== */
const BRIDGE = [
  // The window's language (the kit's, kit/lang.cjs): main follows it, a wrong translation opens
  // the tool's own issue page, main reloads the window, and a sibling is opened by id only.
  'language', 'translationMistake', 'openSibling', 'reloadWindow',
  'openSite', 'openLicences', 'revealFile', 'admitDropped', 'fileUrl',
  'skillText', 'openHowItWorks', 'version', 'folderButton', 'videoKinds',
  'pickVideo', 'pickFolder', 'gather', 'pickOverlay', 'probe', 'frameOf', 'chooseOutput',
  'composite', 'cancelComposite', 'onProgress',
  // Your turn in a flow (the kit's, kit/turn.cjs): an object of three functions.
  'turn',
];
// Not functions: the version string, and whether this platform needs a
// Choose a folder button.
const NOT_FUNCTIONS = ['version', 'folderButton', 'videoKinds', 'turn'];

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

/* --- checks that do not need a window ---------------------------------- */

function checkWindowOptions() {
  const opts = main.WINDOW_OPTIONS;
  const web = opts.webPreferences || {};
  // The page background is #12131a, and a window that does not match it
  // flashes the old color on launch and shows it around the content while
  // the window is being resized.
  if (String(opts.backgroundColor).toLowerCase() !== '#12131a') {
    problems.push(`window backgroundColor is ${opts.backgroundColor}, should be #12131a`);
  }
  if (web.contextIsolation !== true) problems.push('contextIsolation must be on');
  if (web.nodeIntegration) problems.push('nodeIntegration must be off');
  // The reason the media scheme exists at all. Turning this off to let a
  // local page read local files is not a shortcut, it is removing the wall.
  if (web.webSecurity === false) problems.push('webSecurity is disabled, which the media scheme exists to avoid');
  if (!web.preload) problems.push('no preload, so the page would have no bridge at all');
}

// The two halves of the same color, in two files, which is exactly how they
// came apart last time. Compared rather than assumed. The palette is the
// kit's, so it is read from the kit's copy.
function checkBackgroundMatchesPalette() {
  const file = path.join(RENDERER, 'kit', 'kit.css');
  if (!fs.existsSync(file)) return problems.push('src/renderer/kit/kit.css is missing');
  const declared = (/--bg:\s*(#[0-9a-f]{3,8})/i.exec(fs.readFileSync(file, 'utf8')) || [])[1];
  if (!declared) return problems.push('kit.css does not declare --bg, so the house palette is not there');
  if (declared.toLowerCase() !== String(main.WINDOW_OPTIONS.backgroundColor).toLowerCase()) {
    problems.push(`kit.css's --bg is ${declared} but the window opens ${main.WINDOW_OPTIONS.backgroundColor}, `
      + 'so the wrong color is painted before the page renders');
  }
}

function checkPolicy() {
  const file = path.join(RENDERER, 'index.html');
  if (!fs.existsSync(file)) return problems.push('src/renderer/index.html is missing');
  const html = fs.readFileSync(file, 'utf8');

  const meta = /<meta[^>]+http-equiv=["']Content-Security-Policy["'][^>]*>/i.exec(html);
  if (!meta) return problems.push('index.html has no Content-Security-Policy');
  // Matched on the quote it opened with, because a policy is full of the
  // other kind: "default-src 'none'" would otherwise be read as "default-src".
  const policy = (/content=(["'])([\s\S]*?)\1/i.exec(meta[0]) || [])[2] || '';

  if (/script-src[^;]*unsafe-(inline|eval)/i.test(policy)) {
    problems.push('the policy allows inline or eval scripts, which defeats it');
  }
  // No unsafe-inline for styles either. Every visual state has to be a class
  // or a custom property, which is what keeps style attributes out.
  if (/style-src[^;]*unsafe-inline/i.test(policy)) {
    problems.push("the policy allows unsafe-inline styles, so a style attribute would work and the rule would rot");
  }
  // If the page shows local files through the scheme, the policy has to say
  // so or they silently never load.
  const media = /media-src([^;]*)/i.exec(policy) || /default-src([^;]*)/i.exec(policy);
  if (!media || !media[1].includes(`${main.MEDIA_SCHEME}:`)) {
    problems.push(`the policy does not allow ${main.MEDIA_SCHEME}:, so local files will not play. `
      + `Add "media-src 'self' ${main.MEDIA_SCHEME}:;" to the meta in index.html`);
  }

  if (!fs.existsSync(path.join(RENDERER, 'licenses.html'))) {
    problems.push('licenses.html is missing, so the licences window would open on nothing');
  }
  // The policy has no inline styles, so the markup must not carry any either.
  // (A part setting a custom property from script is another matter: the
  // policy allows that, and it is how every dynamic value gets in.)
  if (/\sstyle=/i.test(html)) problems.push('index.html has a style attribute, which the policy blocks');
}

/* --- the media scheme --------------------------------------------------- */

async function checkMediaScheme() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'window-test-'));
  const picked = path.join(dir, 'picked.mp4');
  fs.writeFileSync(picked, Buffer.from('0123456789'));
  const stranger = path.join(dir, 'not-picked.mp4');
  fs.writeFileSync(stranger, Buffer.from('secret'));

  try {
    // Only what was chosen is servable, and this is the one place that grants
    // it. Nothing else in the app may add to that set.
    main.allowMedia([picked]);

    const served = await session.defaultSession.fetch(main.mediaUrl(picked));
    if (served.status !== 200) problems.push(`a picked file was not served, got ${served.status}`);
    else if ((await served.text()) !== '0123456789') problems.push('the picked file came back wrong');

    const ranged = await session.defaultSession.fetch(main.mediaUrl(picked), {
      headers: { Range: 'bytes=2-5' },
    });
    if (ranged.status !== 206) problems.push(`byte ranges are not answered, got ${ranged.status}, so scrubbing would crawl`);
    else if ((await ranged.text()) !== '2345') problems.push('a byte range came back with the wrong bytes');

    // The refusals matter more than the successes. A path that was never
    // chosen, a file outside the working directory entirely, and the same
    // forbidden file reached through a traversal that normalises back to it.
    const forbidden = [
      stranger,
      '/etc/hosts',
      path.join(dir, '..', path.basename(dir), 'not-picked.mp4'),
    ];
    for (const file of forbidden) {
      const refused = await session.defaultSession.fetch(main.mediaUrl(file));
      if (refused.status !== 403 && refused.status !== 404) {
        problems.push(`the media scheme served ${file} with ${refused.status}, which makes it a file read primitive`);
      }
    }

    // A chosen or dropped folder is in the set too, but only files are ever
    // served out of it: the folder itself is refused.
    main.allowMedia([dir]);
    const folder = await session.defaultSession.fetch(main.mediaUrl(dir));
    if (folder.status !== 403) problems.push(`a chosen folder was answered with ${folder.status}, not refused`);
  } catch (err) {
    problems.push('media scheme: ' + err.message);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/* --- your turn in a flow (CONTRACT.md section 13) ------------------------ */

/*
 * The belt opens the window with --belt-turn <handoff.json>. Drives the real
 * window the way a flow does: a handoff that is not understood leaves the
 * start screen alone; a good one loads the video as if dropped, lays the
 * picture the flow saved (where and how big it said) and shows the bar; Make
 * the video saves into the flow's folder with no Save window and nothing
 * beside the originals; Done writes the done file with the output; Skip
 * writes skipped. The bar is held to the window at its sizes.
 */
async function checkYourTurn(win, root) {
  const js = (code) => win.webContents.executeJavaScript(code);
  const until = async (code, tries = 80) => (await waitFor(win, code, tries));
  const realSave = dialog.showSaveDialog;
  let asked = 0;
  dialog.showSaveDialog = async () => { asked++; return { canceled: true }; };
  const belt = main.turn();
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(root, 'turn-')));
  const run = path.join(dir, 'run');
  const inDir = path.join(dir, 'in');
  const video = path.join(inDir, 'clip.mp4');
  const logo = path.join(inDir, 'logo.png');
  const handoff = (n, extra = {}) => {
    const work = path.join(run, `turn-${n}`);
    fs.mkdirSync(work, { recursive: true });
    const h = { schema: 'ponderdev.turn/1', flow: 'Promo short', step: n, of: 5, tool: 'justoverlay', files: [video], address: null,
      args: ['--image', logo, '--at', '0.6,0.5', '--size', '0.25'], workDir: work, done: path.join(run, `turn-${n}.done.json`),
      rest: [{ tool: 'justcaption', mode: 'turn' }, { tool: 'justmp3', mode: 'auto' }], ...extra };
    const file = path.join(run, `turn-${n}.json`);
    fs.writeFileSync(file, JSON.stringify(h));
    return { h, file };
  };
  const bar = () => js(`(() => { const b = document.querySelector('.k-turn'); if (!b || b.hidden) return null;
    return { where: b.querySelector('.k-turn-where').textContent, next: b.querySelector('.k-turn-next').textContent,
      done: b.querySelector('.k-turn-done').disabled, skip: b.querySelector('.k-turn-skip').disabled, actions: !b.querySelector('.k-turn-actions').hidden,
      high: Math.round(b.getBoundingClientRect().height) }; })()`);
  const open = async () => { await win.loadFile(path.join(RENDERER, 'index.html')); await sleep(800); };
  try {
    fs.mkdirSync(inDir, { recursive: true });
    makeVideo(video, 1);
    makePicture(logo);

    // 1. A handoff that is not understood: the app starts as it always did.
    const bad = handoff(1, { schema: 'ponderdev.turn/9' });
    if (belt.take(['app', '--belt-turn', bad.file])) problems.push('turn: a handoff with another schema was taken');
    if (belt.take(['app', '--belt-turn', path.join(run, 'nothing.json')])) problems.push('turn: a handoff that is not there was taken');
    if (belt.take(['app', '--belt-turn'])) problems.push('turn: a flag with no file was taken');
    await open();
    if (await bar()) problems.push('turn: a handoff that was not understood still showed the bar');
    if (!(await js(`!document.getElementById('start').hidden && document.getElementById('editor').hidden`))) problems.push('turn: a handoff that was not understood did not leave the start screen');
    if (belt.outputFor('x.mp4')) problems.push('turn: a handoff that was not understood still offered a folder');

    // 2. A good one: the video is loaded as if dropped, the picture laid, the bar says where this is.
    const one = handoff(2);
    if (!belt.take(['app', '--belt-turn', one.file])) problems.push('turn: a good handoff was refused');
    await open();
    if (!(await until(`document.querySelectorAll('#layer-list .k-tile').length === 1`))) problems.push('turn: the flow\'s picture was not laid on the video');
    const laid = await js(`({ x: document.getElementById('pos-x').value, y: document.getElementById('pos-y').value, w: document.getElementById('pos-w').value })`);
    if (laid.x !== '60' || laid.y !== '50' || laid.w !== '25') problems.push('turn: the picture is not where the flow said: ' + JSON.stringify(laid));
    let b = await bar();
    if (!b || b.where !== 'Step 2 of 5 in Promo short' || b.next !== 'Next: Just Caption, then 1 more step') problems.push('turn: the bar says ' + JSON.stringify(b));
    if (b && (!b.done || !b.actions)) problems.push('turn: Done was awake before there was a result: ' + JSON.stringify(b));
    if (b && b.high > 40) problems.push('turn: the bar is ' + b.high + ' pixels tall, it should be one slim strip');
    if ((await js(`document.getElementById('start').hidden`)) !== true) problems.push('turn: the start screen was not skipped');
    // the bar costs the window nothing, at both sizes and at the smallest
    await fitAndShoot(win, 'fit in a flow');
    {
      const least = win.getMinimumSize();
      win.setMinimumSize(320, 320);
      try { problems.push(...(await fitCheck(win, [[least[0], least[1]]])).filter((p) => /flow bar/.test(p)).map((p) => `fit in a flow (smallest): ${p}`)); } finally { win.setMinimumSize(...least); }
      win.setContentSize(main.WINDOW_OPTIONS.width, main.WINDOW_OPTIONS.height);
      await sleep(300);
    }
    // Make the video goes to the flow's folder with no Save window.
    await js(`document.getElementById('go').click()`);
    if (!(await until(`/Done\\./.test(document.getElementById('run').textContent)`, 300))) problems.push('turn: the video was not made: ' + await js(`document.getElementById('run').textContent + ' / ' + document.getElementById('error').textContent + ' / go disabled ' + document.getElementById('go').disabled`));
    if (asked) problems.push('turn: Make the video asked where to save, in a flow it should use the flow\'s folder');
    const made = fs.readdirSync(one.h.workDir);
    if (made.length !== 1 || !/\.mp4$/.test(made[0])) problems.push('turn: the flow\'s folder holds ' + JSON.stringify(made));
    if (fs.readdirSync(inDir).sort().join() !== 'clip.mp4,logo.png') problems.push('turn: something was written beside the originals: ' + fs.readdirSync(inDir).join());
    b = await bar();
    if (!b || b.done) problems.push('turn: Done did not wake up after the video was made: ' + JSON.stringify(b));
    if (fs.existsSync(one.h.done)) problems.push('turn: the done file was written before Done was pressed');
    await js(`document.querySelector('.k-turn-done').click()`);
    if (!(await until(`/carries on/.test(document.querySelector('.k-turn-next').textContent)`))) problems.push('turn: the bar did not say the flow carries on');
    if (!fs.existsSync(one.h.done)) problems.push('turn: Done wrote no done file');
    else {
      const o = JSON.parse(fs.readFileSync(one.h.done, 'utf8'));
      if (o.schema !== 'ponderdev.turn-done/1' || o.status !== 'done' || o.outputs.length !== 1 || o.outputs[0] !== path.join(one.h.workDir, made[0])) problems.push('turn: the done file says ' + JSON.stringify(o));
    }
    if (fs.readdirSync(run).some((f) => f.endsWith('.tmp'))) problems.push('turn: a .tmp file was left by the done file');
    if (belt.active) problems.push('turn: the turn is still open after Done');

    // 3. Skip: no result, nothing carried, and a second handoff takes the window over.
    const two = handoff(3, { args: [] });
    if (!belt.take(['app', '--belt-turn', two.file])) problems.push('turn: the second handoff was refused');
    await open();
    b = await bar();
    if (!b || b.where !== 'Step 3 of 5 in Promo short') problems.push('turn: the second bar says ' + JSON.stringify(b));
    await js(`document.querySelector('.k-turn-skip').click()`);
    if (!(await until(`/carries on/.test(document.querySelector('.k-turn-next').textContent)`))) problems.push('turn: Skip did not say the flow carries on');
    const sk = fs.existsSync(two.h.done) ? JSON.parse(fs.readFileSync(two.h.done, 'utf8')) : null;
    if (!sk || sk.status !== 'skipped' || sk.outputs.length) problems.push('turn: Skip wrote ' + JSON.stringify(sk));
    if (fs.readdirSync(two.h.workDir).length) problems.push('turn: a skipped step left files in the flow\'s folder');
  } catch (err) {
    problems.push('turn: ' + err.message);
  } finally {
    dialog.showSaveDialog = realSave;
    if (!win.isDestroyed()) { await win.loadFile(path.join(RENDERER, 'index.html')); await sleep(500); }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/* --- an iPhone picture as a layer --------------------------------------- */

// A JPEG that says it is to be shown turned a quarter clockwise, as a phone's is.
function turnedJpeg(file, from) {
  const tiff = Buffer.from([73, 73, 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 1, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0]);
  const data = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const jpeg = fs.readFileSync(from);
  fs.writeFileSync(file, Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0xff, 0xe1, 0, data.length + 2]), data, jpeg.subarray(2)]));
}

// A HEIC is offered by the picker, lies on the stage and in its tile upright,
// and the video made is the command line's, picture for picture. Only a Mac
// can write a HEIC to try it with.
async function checkPhonePicture(win, root) {
  const dir = fs.mkdtempSync(path.join(root, 'heic-'));
  const realOpen = dialog.showOpenDialog;
  let offered = [];
  dialog.showOpenDialog = async (_w, o) => { offered = o.filters[0].extensions; return { canceled: true, filePaths: [] }; };
  try {
    await js(win, `window.justoverlay.pickOverlay('image')`);
  } finally { dialog.showOpenDialog = realOpen; }
  for (const ext of ['heic', 'heif']) if (!offered.includes(ext)) problems.push(`the picture picker does not offer .${ext}: ${offered}`);
  if (process.platform !== 'darwin') return;

  const base = path.join(dir, 'base.mp4');
  makeVideo(base, 1, '640x480');
  const flat = path.join(dir, 'flat.jpg');
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=white:s=640x480,drawbox=x=0:y=0:w=640:h=120:color=red:t=fill', '-frames:v', '1', flat]);
  turnedJpeg(path.join(dir, 'turned.jpg'), flat);
  const photo = path.join(dir, 'IMG_0002.HEIC');
  execFileSync('sips', ['-s', 'format', 'heic', path.join(dir, 'turned.jpg'), '--out', photo], { stdio: 'ignore' });

  await win.loadFile(path.join(RENDERER, 'index.html'));
  await sleep(500);
  await dropOnWindow(win, [base]);
  await waitFor(win, `!document.getElementById('editor').hidden`);
  await dropOnWindow(win, [photo]);
  await waitFor(win, `document.querySelectorAll('#layer-list .k-tile').length === 1 || document.getElementById('error').textContent !== ''`);
  const loaded = `[...document.querySelectorAll('#layers img, #layer-list .k-tile-pic > img')].filter((i) => i.complete && i.naturalWidth).length === 2`;
  await waitFor(win, loaded);
  const got = await js(win, `({ error: document.getElementById('error').textContent, note: document.getElementById('preview-note').hidden,
    sizes: [...document.querySelectorAll('#layers img, #layer-list .k-tile-pic > img')].map((i) => i.naturalWidth + 'x' + i.naturalHeight) })`);
  if (got.error || !got.note || got.sizes.join() !== '480x640,480x640') {
    problems.push('a HEIC layer is not shown upright on the stage and in its tile: ' + JSON.stringify(got));
    return;
  }
  // Upright: the top of the sensor's picture is on the right once turned.
  const shown = path.join(dir, 'shown.jpg');
  fs.writeFileSync(shown, Buffer.from(await (await session.defaultSession.fetch(main.mediaUrl(photo))).arrayBuffer()));
  const rgb = execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-i', shown, '-vf', 'format=rgb24,scale=4:1:flags=area', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  if (!(rgb[1] > 200 && rgb[10] < 80 && rgb[9] > 200)) problems.push('the HEIC shown to the page is not turned upright: ' + [...rgb]);
  await sameAsCommandLine(win, dir, base, photo, 'a HEIC layer');
  // Back to the start screen for the checks that follow.
  await win.loadFile(path.join(RENDERER, 'index.html'));
  await sleep(500);
}

// The window's export of one picture layer and the command line's, frame by frame.
async function sameAsCommandLine(win, dir, base, picture, what) {
  const mine = path.join(dir, 'window.mp4');
  const theirs = path.join(dir, 'cli.mp4');
  const job = { video: base, overlays: [{ kind: 'image', path: picture, x: 0.08, y: 0.08, w: 0.3 }], output: { format: 'mp4' } };
  const made = await js(win, `window.justoverlay.composite(${JSON.stringify(job)}, ${JSON.stringify(mine)})`);
  if (!made.ok) return problems.push(`${what}: the window did not make the video: ${made.error}`);
  execFileSync(process.execPath, [path.join(__dirname, '..', 'src', 'cli.cjs'), base, '--image', picture, '--at', '0.08,0.08', '--size', '0.3', '-o', theirs, '--quiet'],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'ignore', 'pipe'] });
  const frames = (file) => execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-i', file, '-map', '0:v', '-f', 'framemd5', '-']).toString().split('\n').filter((l) => l && l[0] !== '#').join('\n');
  if (frames(mine) !== frames(theirs)) problems.push(`${what}: the window's video is not the command line's`);
}

// An SVG is offered, shown drawn large on the stage, and the video made is the command line's.
async function checkSvg(win, root) {
  const dir = fs.mkdtempSync(path.join(root, 'svg-'));
  const base = path.join(dir, 'base.mp4');
  makeVideo(base, 1, '320x240');
  const logo = path.join(dir, 'logo.svg');
  fs.writeFileSync(logo, '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><circle cx="10" cy="5" r="5" fill="#e00"/></svg>');
  const realOpen = dialog.showOpenDialog;
  let offered = [];
  dialog.showOpenDialog = async (_w, o) => { offered = o.filters[0].extensions; return { canceled: true, filePaths: [] }; };
  try { await js(win, `window.justoverlay.pickOverlay('image')`); } finally { dialog.showOpenDialog = realOpen; }
  if (!offered.includes('svg')) problems.push('the picture picker does not offer .svg: ' + offered);

  await win.loadFile(path.join(RENDERER, 'index.html'));
  await sleep(500);
  await dropOnWindow(win, [base]);
  await waitFor(win, `!document.getElementById('editor').hidden`);
  await dropOnWindow(win, [logo]);
  if (!(await waitFor(win, `[...document.querySelectorAll('#layers img')].some((i) => i.complete && i.naturalWidth === 1600 && i.naturalHeight === 800)`))) {
    problems.push('an SVG layer was not laid: ' + await js(win, `document.getElementById('error').textContent`));
  } else await sameAsCommandLine(win, dir, base, logo, 'an SVG layer');
  await win.loadFile(path.join(RENDERER, 'index.html'));
  await sleep(500);
}

// An animated PNG (and one named .apng) is offered, moves on the stage, and
// the video made is the command line's.
async function checkMovingPng(win, root) {
  const dir = fs.mkdtempSync(path.join(root, 'apng-'));
  const base = path.join(dir, 'base.mp4');
  makeVideo(base, 2, '320x240');
  const moving = path.join(dir, 'moving.apng');
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=5:duration=1', '-plays', '0', '-f', 'apng', moving]);

  await win.loadFile(path.join(RENDERER, 'index.html'));
  await sleep(500);
  await dropOnWindow(win, [base]);
  await waitFor(win, `!document.getElementById('editor').hidden`);
  await dropOnWindow(win, [moving]);
  if (!(await waitFor(win, `[...document.querySelectorAll('#layers img')].some((i) => i.complete && i.naturalWidth === 64)`))) {
    problems.push('an .apng layer was not laid: ' + await js(win, `document.getElementById('error').textContent`));
  } else {
    const at = await js(win, `(() => { const r = document.querySelector('#layers img').getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }; })()`);
    const seen = new Set();
    for (let i = 0; i < 12; i++) { seen.add((await win.webContents.capturePage(at)).toBitmap().toString('base64')); await sleep(130); }
    if (seen.size < 2) problems.push('an animated PNG does not move on the stage');
    await sameAsCommandLine(win, dir, base, moving, 'an animated PNG layer');
  }
  await win.loadFile(path.join(RENDERER, 'index.html'));
  await sleep(500);
}

// What the command line says about a file it will not lay on, the window says
// too, word for word.
async function sameRefusal(win, root, name, make) {
  const dir = fs.mkdtempSync(path.join(root, 'refusal-'));
  const base = path.join(dir, 'base.mp4');
  makeVideo(base, 1);
  const file = path.join(dir, name);
  make(file);
  let theirs = '';
  try {
    execFileSync(process.execPath, [path.join(__dirname, '..', 'src', 'cli.cjs'), base, '--image', file, '-o', path.join(dir, 'out.mp4')],
      { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (err) { theirs = String(err.stderr).trim(); }
  await win.loadFile(path.join(RENDERER, 'index.html'));
  await sleep(500);
  await dropOnWindow(win, [base]);
  await waitFor(win, `!document.getElementById('editor').hidden`);
  await dropOnWindow(win, [file]);
  await waitFor(win, `document.getElementById('error').textContent !== ''`);
  const mine = await js(win, `document.getElementById('error').textContent`);
  if (!theirs || mine !== theirs) problems.push(`${name}: the window said ${JSON.stringify(mine)}, the command line ${JSON.stringify(theirs)}`);
  await win.loadFile(path.join(RENDERER, 'index.html'));
  await sleep(500);
}

// A recording whose file does not say its length, as a browser writes one,
// opens as the video underneath, can be moved through, and makes what the
// command line makes.
async function checkRecording(win, root) {
  const dir = fs.mkdtempSync(path.join(root, 'recording-'));
  const base = path.join(dir, 'recording.webm');
  fs.writeFileSync(base, execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=15:duration=3',
    '-f', 'lavfi', '-i', 'sine=duration=3', '-c:v', 'libvpx', '-c:a', 'libopus', '-f', 'webm', '-'], { maxBuffer: 1 << 26 }));
  const logo = path.join(dir, 'logo.png');
  makePicture(logo);
  await win.loadFile(path.join(RENDERER, 'index.html'));
  await sleep(500);
  await dropOnWindow(win, [base]);
  await waitFor(win, `!document.getElementById('editor').hidden || document.querySelector('#start .k-error').textContent !== ''`);
  const got = await js(win, `({ open: !document.getElementById('editor').hidden, said: document.querySelector('#start .k-error').textContent, time: document.getElementById('time').textContent })`);
  if (!got.open || got.time !== '0:00.0 / 0:03.0') {
    problems.push('a recording with no length did not open with its length: ' + JSON.stringify(got));
    return;
  }
  await js(win, `const s = document.getElementById('scrub'); s.value = '1000'; s.dispatchEvent(new Event('input'))`);
  if (!(await waitFor(win, `Math.abs(document.getElementById('video').currentTime - 1.5) < 0.1 && !document.getElementById('video').seeking`))) {
    problems.push('the recording cannot be moved through: the preview is at ' + await js(win, `document.getElementById('video').currentTime`));
  }
  await dropOnWindow(win, [logo]);
  await waitFor(win, `document.querySelectorAll('#layer-list .k-tile').length === 1`);
  await sameAsCommandLine(win, dir, base, logo, 'a recording with no length');
  await win.loadFile(path.join(RENDERER, 'index.html'));
  await sleep(500);
}

// The video underneath is what the engine reads as one, whatever it is called.
async function checkUnderneath(win, root) {
  const dir = fs.mkdtempSync(path.join(root, 'under-'));
  const make = (name, ...args) => { const file = path.join(dir, name); execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args, file]); return file; };
  const source = (seconds) => ['-f', 'lavfi', '-i', `testsrc2=size=320x240:rate=10:duration=${seconds}`];
  const clip = ['-pix_fmt', 'yuv420p', '-c:v', 'libx264'];
  const moving = make('moving.gif', ...source(2));
  const bare = make('bare', ...source(2), ...clip, '-f', 'mp4');
  const odd = make('clip.dat', ...source(2), ...clip, '-f', 'matroska');
  const still = make('still.gif', ...source(1), '-frames:v', '1');
  const logo = path.join(dir, 'logo.png');
  makePicture(logo);
  const fresh = async () => { await win.loadFile(path.join(RENDERER, 'index.html')); await sleep(500); };
  const drop = async (file) => {
    await fresh();
    await dropOnWindow(win, [file]);
    await waitFor(win, `!document.getElementById('editor').hidden || document.querySelector('#start .k-error').textContent !== ''`);
    return js(win, `({ open: !document.getElementById('editor').hidden, said: document.querySelector('#start .k-error').textContent })`);
  };
  for (const file of [moving, bare, odd]) {
    const got = await drop(file);
    if (!got.open) { problems.push(`${path.basename(file)} did not open as the video underneath: ${got.said}`); continue; }
    await dropOnWindow(win, [logo]);
    await waitFor(win, `document.querySelectorAll('#layer-list .k-tile').length === 1`);
    const sub = fs.mkdtempSync(path.join(dir, 'same-'));
    await sameAsCommandLine(win, sub, file, logo, path.basename(file));
  }
  const got = await drop(still);
  if (got.open || !/^still\.gif is a picture\. Just Overlay lays things/.test(got.said)) problems.push('a one-picture GIF dropped as the video: ' + JSON.stringify(got));
  // With a video open, a moving GIF is a layer.
  await drop(bare);
  await dropOnWindow(win, [moving]);
  await waitFor(win, `document.querySelectorAll('#layer-list .k-tile').length === 1`);
  const laid = await js(win, `({ n: document.querySelectorAll('#layer-list .k-tile').length, video: decodeURIComponent(document.getElementById('video').src) })`);
  if (laid.n !== 1 || !laid.video.endsWith('bare')) problems.push('a moving GIF dropped on an open video: ' + JSON.stringify(laid));
  await fresh();
}

// The start screen and the refusal name every kind of video the picker takes,
// and the start screen still fits the smallest window.
async function checkKindsNamed(win, root) {
  const dir = fs.mkdtempSync(path.join(root, 'kinds-'));
  const real = dialog.showOpenDialog;
  let taken = [];
  dialog.showOpenDialog = async (_w, o) => { taken = o.filters[0].extensions; return { canceled: true, filePaths: [] }; };
  try { await js(win, `window.justoverlay.pickVideo()`); } finally { dialog.showOpenDialog = real; }
  await win.loadFile(path.join(RENDERER, 'index.html'));
  await sleep(500);
  const names = taken.map((e) => (e === 'webm' ? 'WebM' : e.toUpperCase()));
  const unnamed = (text) => names.filter((n) => !new RegExp(`(^|[ ,])${n}($|[ ,.])`).test(text));
  const takes = await js(win, `document.querySelector('#start .k-zone-takes').textContent`);
  if (!names.length || unnamed(takes).length) problems.push(`the start screen does not name ${unnamed(takes)}: ${takes}`);
  const srt = path.join(dir, 'words.srt');
  fs.writeFileSync(srt, '1\n00:00:00,000 --> 00:00:01,000\nhi\n');
  await dropOnWindow(win, [srt]);
  await waitFor(win, `document.querySelector('#start .k-error').textContent !== ''`);
  const said = await js(win, `document.querySelector('#start .k-error').textContent`);
  if (unnamed(said).length) problems.push(`the refusal does not name ${unnamed(said)}: ${said}`);

  const [w0, h0] = win.getContentSize();
  win.setContentSize(main.WINDOW_OPTIONS.minWidth, main.WINDOW_OPTIONS.minHeight);
  await sleep(600);
  const fit = await js(win, `(() => { const p = document.querySelector('#start .k-zone-takes'); const e = document.querySelector('#start .k-error');
    const r = (document.querySelector('#start .k-skill') || e).getBoundingClientRect(); return { wide: p.scrollWidth - p.clientWidth, sideways: document.documentElement.scrollWidth - innerWidth, below: Math.round(r.bottom - document.querySelector('.k-foot, footer').getBoundingClientRect().top) }; })()`);
  if (fit.wide > 1 || fit.sideways > 1 || fit.below > 0) problems.push('the start screen with its kinds named does not fit the smallest window: ' + JSON.stringify(fit));
  if (process.env.SHOTS_DIR) fs.writeFileSync(path.join(process.env.SHOTS_DIR, 'start-smallest.png'), (await win.webContents.capturePage()).toPNG());
  win.setContentSize(w0, h0);
  await win.loadFile(path.join(RENDERER, 'index.html'));
  await sleep(500);
}

/* --- the window --------------------------------------------------------- */

/* --- the window as a person uses it ------------------------------------ */

const FFMPEG = binaries.resolve('ffmpeg');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeVideo(file, seconds = 2, size = '320x240') {
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=15`,
    '-t', String(seconds), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]);
}
function makePicture(file, size = '64x48') {
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=${size}`, '-frames:v', '1', file]);
}

// A real drop through Chromium's own drop path (the same one a drag from
// Finder, Explorer or a Linux file manager takes), so the path comes from the
// bridge as it would for a person, with the veil and everything after it.
async function dropOnWindow(win, paths) {
  const cdp = win.webContents.debugger;
  cdp.attach('1.3');
  try {
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await cdp.sendCommand('Input.dispatchDragEvent', { type, x: 360, y: 300, data: { items: [], files: paths, dragOperationsMask: 1 } });
    }
  } finally {
    cdp.detach();
  }
}

// Waits, in the page, until a condition holds; the answer is whether it did.
function waitFor(win, expression, tries = 80) {
  return win.webContents.executeJavaScript(`(async () => {
    for (let i = 0; i < ${tries}; i++) { if (${expression}) return true; await new Promise((r) => setTimeout(r, 100)); }
    return false;
  })()`);
}

// A folder that exists on every machine but was never chosen.
const UNCHOSEN = process.platform === 'win32' ? (process.env.windir || 'C:\\Windows') : '/etc';

async function checkStart(win) {
  const kit = await win.webContents.executeJavaScript(`(async () => {
    let skill = '';
    try { skill = await window.justoverlay.skillText(); } catch (e) { skill = 'error: ' + e.message; }
    let unchosen = 'was answered';
    try { await window.justoverlay.gather([${JSON.stringify(UNCHOSEN)}], 'video'); } catch (e) { unchosen = e.message; }
    const foot = document.querySelector('footer');
    return {
      startBlock: !!document.querySelector('#start.k-start .k-zone') && !document.getElementById('start').hidden,
      editorHidden: document.getElementById('editor').hidden,
      chooseIsBrowse: !!document.querySelector('#start .k-zone #browse'),
      chooseText: (document.getElementById('browse') || {}).textContent,
      folderButton: (document.getElementById('browse-folder') || {}).textContent || null,
      say: (document.querySelector('#start .k-zone-say') || {}).textContent,
      skillLine: !!document.querySelector('#start .k-skill'),
      skill: skill.slice(0, 40),
      unchosen,
      promise: (foot && foot.querySelector('.k-footer-promise') || {}).textContent || null,
      inlineSvg: document.querySelectorAll('svg:not(.k-icon)').length,
    };
  })()`);
  if (!kit.startBlock) problems.push('the start screen is not the kit start block');
  if (!kit.editorHidden) problems.push('the studio shows before a video is open');
  if (!kit.chooseIsBrowse) problems.push('the start block has no Choose button with the id browse');
  if (kit.chooseText !== 'Choose a video') problems.push('the main button says ' + kit.chooseText);
  if (!/folder/i.test(kit.say)) problems.push('the drop line does not say a folder can be dropped: ' + kit.say);
  // Windows and Linux pickers cannot take files and folders in one, so there
  // the start screen has Choose a folder; a Mac's picker takes both.
  if (process.platform === 'darwin' ? kit.folderButton !== null : kit.folderButton !== 'Choose a folder') {
    problems.push(`Choose a folder on ${process.platform}: ${kit.folderButton}`);
  }
  if (!kit.skillLine) problems.push('the start block has no skill line');
  if (!/^---\nname: justoverlay\n/.test(kit.skill.replace(/\r\n/g, '\n'))) problems.push('skillText did not hand back the shipped SKILL.md: ' + kit.skill);
  if (!/not one you chose/.test(kit.unchosen)) problems.push('gather answered for a path nobody chose: ' + kit.unchosen);
  if (kit.promise !== 'Nothing is uploaded, and your originals are never touched.') problems.push('the footer does not say the family promise: ' + kit.promise);
  if (kit.inlineSvg) problems.push(kit.inlineSvg + ' icon(s) on the page not from the kit set');

  // Copy skill is pressed, not only read: the app denies every permission but
  // the clipboard write it needs, so a read-only check passed while the button
  // said "Could not copy". A hidden window is never focused, and the clipboard
  // refuses an unfocused page, so the test has Chromium treat it as focused.
  win.webContents.debugger.attach();
  await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  const copied = await win.webContents.executeJavaScript(`(async () => {
    const b = [...document.querySelectorAll('#start .k-skill button')].find((x) => /^Copy skill$/.test(x.textContent.trim()));
    if (!b) return 'no Copy skill button';
    b.click();
    for (let n = 0; n < 20 && b.textContent.trim() === 'Copy skill'; n++) await new Promise((r) => setTimeout(r, 100));
    return b.textContent.trim();
  })()`, true);
  await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false });
  win.webContents.debugger.detach();
  if (copied !== 'Copied') problems.push('pressing Copy skill did not copy: the button said ' + JSON.stringify(copied));
}

// A folder dropped on the start screen: the first video in it opens, the
// others are named as left alone, a Mac's AppleDouble file, a result of this
// tool's own and a note are passed over, and a folder with no video says so.
// The footage stays where it is: the next check works on the video it opened.
async function checkFolderDrop(win, root) {
  {
    const empty = path.join(root, 'Empty');
    fs.mkdirSync(empty);
    fs.writeFileSync(path.join(empty, 'notes.txt'), 'nothing to see');
    await dropOnWindow(win, [empty]);
    const said = await waitFor(win, `document.querySelector('#start .k-error').textContent !== ''`);
    const text = await win.webContents.executeJavaScript(`document.querySelector('#start .k-error').textContent`);
    if (!said || text !== 'There are no videos in that folder.') problems.push('a folder with no video in it said: ' + text);

    const dir = path.join(root, 'Footage');
    fs.mkdirSync(path.join(dir, 'more'), { recursive: true });
    makeVideo(path.join(dir, 'b-second.mp4'));
    makeVideo(path.join(dir, 'a-first.mp4'));
    makeVideo(path.join(dir, 'more', 'c-third.mov'));
    fs.copyFileSync(path.join(dir, 'a-first.mp4'), path.join(dir, '._a-first.mp4'));
    fs.copyFileSync(path.join(dir, 'a-first.mp4'), path.join(dir, '0-earlier-overlay.mp4'));
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'not a video');
    await dropOnWindow(win, [dir]);
    const opened = await waitFor(win, `!document.getElementById('editor').hidden`);
    const got = await win.webContents.executeJavaScript(`({
      startHidden: document.getElementById('start').hidden,
      src: decodeURIComponent(document.getElementById('video').src),
      note: document.getElementById('open-note').textContent,
      ar: document.getElementById('editor').style.getPropertyValue('--frame-ar'),
      veilGone: document.querySelector('.k-veil').hidden,
    })`);
    if (!opened) problems.push('a folder dropped on the start screen did not open a video');
    if (!got.startHidden) problems.push('the start screen is still showing over the studio');
    if (!got.src.replace(/\\/g, '/').endsWith('/Footage/a-first.mp4')) problems.push('the folder opened the wrong video: ' + got.src);
    if (got.note !== 'Opened a-first.mp4, the first of 3 videos. Just Overlay puts things on one video at a time.') problems.push('the note about the other videos said: ' + got.note);
    if (Math.abs(Number(got.ar) - 320 / 240) > 0.001) problems.push('the preview is not the video\'s shape: --frame-ar ' + got.ar);
    if (!got.veilGone) problems.push('the drag veil stayed up after the drop');
  }
}

// The run's card has no tab: it stands under the main button and the tool has
// scrolled it wholly into view. KIT_DONE_SHOTS names a folder for pictures.
async function cardCheck(win, label, shot) {
  const dir = process.env.KIT_DONE_SHOTS;
  const [w0, h0] = win.getContentSize();
  for (const h of [main.WINDOW_OPTIONS.height, main.WINDOW_OPTIONS.minHeight]) {
    win.setContentSize(main.WINDOW_OPTIONS.width, h);
    await new Promise((r) => setTimeout(r, 900));
    if (shot && dir) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `justoverlay-${shot}-${h}.png`), (await win.webContents.capturePage()).toPNG());
    }
    if (label === null) continue;
    const at = await win.webContents.executeJavaScript(`(() => {
      const go = document.getElementById('go').getBoundingClientRect(), card = document.getElementById('run').getBoundingClientRect();
      return { tab: !!document.querySelector('#side-tabs [data-value="k-run"]'), under: card.top >= go.bottom - 1, inView: card.top >= 0 && card.bottom <= innerHeight + 1, card: [Math.round(card.top), Math.round(card.bottom)], tall: innerHeight };
    })()`);
    if (at.tab) problems.push(`${label} ${h}: there should be no run tab`);
    if (!at.under) problems.push(`${label} ${h}: the card should be under the main button: ${JSON.stringify(at)}`);
    if (!at.inView) problems.push(`${label} ${h}: the card should be wholly in view: ${JSON.stringify(at)}`);
  }
  win.setContentSize(w0, h0);
  await new Promise((r) => setTimeout(r, 300));
}

// With a video open: a folder of pictures and clips lays all of them, a folder
// with none of them (or a stray file) says so, the studio fills the window,
// and a video is made end to end.
// With a folder in SHOTS_DIR, every settings tab is photographed at the opening
// size and at the smallest height. The fit itself is the kit's fitCheck, below.
async function fitAndShoot(win, label) {
  const dir = process.env.SHOTS_DIR;
  const sizes = [[main.WINDOW_OPTIONS.width, main.WINDOW_OPTIONS.height], [main.WINDOW_OPTIONS.width, main.WINDOW_OPTIONS.minHeight], [main.WINDOW_OPTIONS.minWidth, main.WINDOW_OPTIONS.minHeight]];
  problems.push(...(await fitCheck(win, sizes)).map((line) => label + ': ' + line));
  // The least window is the two-column studio, never the one-column page.
  {
    const [w1, h1] = win.getContentSize();
    win.setContentSize(main.WINDOW_OPTIONS.minWidth, main.WINDOW_OPTIONS.minHeight);
    await new Promise((r) => setTimeout(r, 300));
    const least = await win.webContents.executeJavaScript(`({ oneColumn: matchMedia('(max-width: 900px)').matches, tabsTop: Math.round(document.getElementById('side-tabs').getBoundingClientRect().top), tall: innerHeight })`);
    if (least.oneColumn || least.tabsTop > least.tall) problems.push(label + ': at the least window the settings tabs should be in view in two columns: ' + JSON.stringify(least));
    // The layer strip fits sideways too: no box cut at its edge, no button over another.
    const strip = await win.webContents.executeJavaScript(`(() => {
      const p = document.getElementById('layer-panel');
      if (!p || p.hidden) return null;
      const r = (id) => document.getElementById(id).getBoundingClientRect();
      return { over: p.scrollWidth - p.clientWidth, removeRight: Math.round(r('layer-remove').right), startLeft: Math.round(r('from-here').left), widthRight: Math.round(r('pos-w').right), stripRight: Math.round(p.getBoundingClientRect().right) };
    })()`);
    if (strip && (strip.over > 1 || strip.removeRight > strip.startLeft || strip.widthRight > strip.stripRight)) problems.push(label + ': at the least window the layer strip should fit sideways: ' + JSON.stringify(strip));
    win.setContentSize(w1, h1);
  }
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  const [w0, h0] = win.getContentSize();
  const sleepFor = (ms) => new Promise((r) => setTimeout(r, ms));
  for (const [w, h] of sizes) {
    win.setContentSize(w, h);
    await sleepFor(300);
    if (process.env.DEBUG_FIT) console.log(label, w, h, JSON.stringify(await win.webContents.executeJavaScript(`[...document.querySelectorAll('.k-studio-main > *, .k-side > *')].map((e) => [e.className.split(' ')[0] || e.tagName, Math.round(e.getBoundingClientRect().height), e.scrollHeight])`)));
    for (const tab of ['add', 'look', 'motion', 'save']) {
      await win.webContents.executeJavaScript(`document.getElementById('side-tabs-${tab}').click()`);
      await sleepFor(150);
      fs.writeFileSync(path.join(dir, `${label}-${tab}-${w}x${h}.png`), (await win.webContents.capturePage()).toPNG());
    }
  }
  await win.webContents.executeJavaScript(`document.getElementById('side-tabs-add').click()`);
  win.setContentSize(w0, h0);
  await sleepFor(300);
}

async function checkEditor(win) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'justoverlay-window-'));
  const rows = () => win.webContents.executeJavaScript(`[...document.querySelectorAll('#layer-list .k-tile')].map((r) => r.querySelector('.k-tile-caption').textContent)`);
  const errorLine = () => win.webContents.executeJavaScript(`document.getElementById('error').textContent`);
  try {
    const logos = path.join(root, 'Logos');
    fs.mkdirSync(path.join(logos, 'sub'), { recursive: true });
    makePicture(path.join(logos, 'logo.png'));
    makePicture(path.join(logos, 'tag.jpg'));
    makeVideo(path.join(logos, 'sub', 'clip.mp4'), 1, '160x120');
    makePicture(path.join(logos, '._logo.png'));
    fs.writeFileSync(path.join(logos, 'readme.txt'), 'words');
    await dropOnWindow(win, [logos]);
    await waitFor(win, `document.querySelectorAll('#layer-list .k-tile').length === 3`);
    const laid = await rows();
    // Top of the list is the top of the stack, which is the last one laid.
    const want = JSON.stringify(['tag.jpg', 'clip.mp4', 'logo.png']);
    if (JSON.stringify(laid) !== want) problems.push('a folder dropped on the studio laid ' + JSON.stringify(laid) + ', not ' + want);

    // Each layer is a picture tile: the picture itself, a frame grabbed from the clip (the video icon shows until it is there), and a number badge.
    const tilePics = () => win.webContents.executeJavaScript(`[...document.querySelectorAll('#layer-list .k-tile')].map((r) => [!!r.querySelector('.k-tile-pic > img'), r.querySelector('.k-tile-badge').textContent])`);
    await waitFor(win, `document.querySelectorAll('#layer-list .k-tile:nth-child(2) .k-tile-pic > img').length === 1`);
    if (JSON.stringify(await tilePics()) !== JSON.stringify([[true, '3'], [true, '2'], [true, '1']])) problems.push('the layer tiles did not each show a picture and the layer number: ' + JSON.stringify(await tilePics()));
    // A redraw keeps the clip's frame: choosing another layer redraws the list, and the frame stays.
    const clipTile = `[...document.querySelectorAll('#layer-list .k-tile')].find((r) => r.querySelector('.k-tile-caption').textContent === 'clip.mp4')`;
    await win.webContents.executeJavaScript(`document.querySelector('#layer-list .k-tile').click()`);
    if (!(await win.webContents.executeJavaScript(`!!${clipTile}.querySelector('.k-tile-pic > img')`))) problems.push('the clip tile lost its frame when another layer was chosen');
    await win.webContents.executeJavaScript(`document.getElementById('layer-down').click()`);
    if (!(await win.webContents.executeJavaScript(`!!${clipTile}.querySelector('.k-tile-pic > img')`))) problems.push('the clip tile lost its frame after Send back');
    await win.webContents.executeJavaScript(`document.getElementById('layer-up').click()`);
    // A shape's tile is the very colour the stage draws, for each of the six.
    await win.webContents.executeJavaScript(`document.getElementById('add-shape').click()`);
    await waitFor(win, `document.querySelectorAll('#layer-list .tile-swatch').length === 1`);
    for (const c of ['white', 'black', 'red', 'yellow', 'green', 'blue']) {
      await win.webContents.executeJavaScript(`document.querySelector('#color .k-swatch[data-value="${c}"]').click()`);
      const got = await win.webContents.executeJavaScript(`(() => {
        const bg = (n) => getComputedStyle(n).backgroundColor;
        return [bg(document.querySelector('#layer-list .tile-swatch')), bg(document.querySelector('#frame .layer-shape'))]; })()`);
      if (got[0] !== got[1]) problems.push('the ' + c + ' shape tile is ' + got[0] + ' and the stage ' + got[1]);
    }
    await win.webContents.executeJavaScript(`document.getElementById('layer-remove').click()`);
    await waitFor(win, `document.querySelectorAll('#layer-list .k-tile').length === 3`);
    const refused = await win.webContents.executeJavaScript(`window.justoverlay.frameOf('/etc/passwd').then(() => 'answered', () => 'refused')`);
    if (refused !== 'refused') problems.push('a frame was made for a file nobody chose');
    if (await win.webContents.executeJavaScript(`document.querySelectorAll('#layer-list .k-row').length`)) problems.push('the layer list still has text rows');

    const bare = path.join(root, 'Words');
    fs.mkdirSync(bare);
    fs.writeFileSync(path.join(bare, 'readme.txt'), 'words');
    await dropOnWindow(win, [bare]);
    await waitFor(win, `document.getElementById('error').textContent !== ''`);
    if (await errorLine() !== 'There are no pictures or clips in that folder to lay on the video.') problems.push('a folder with nothing to lay said: ' + await errorLine());
    fs.writeFileSync(path.join(root, 'stray.txt'), 'words');
    await win.webContents.executeJavaScript(`document.getElementById('error').textContent = ''`);
    await dropOnWindow(win, [path.join(root, 'stray.txt')]);
    await waitFor(win, `document.getElementById('error').textContent !== ''`);
    if (!/^stray\.txt is not a picture or a clip/.test(await errorLine())) problems.push('a stray file dropped on the studio said: ' + await errorLine());
    if ((await rows()).length !== 3) problems.push('a drop with nothing to lay added layers');
    await win.webContents.executeJavaScript(`document.getElementById('error').textContent = ''`);

    // The studio: its regions are where the kit puts them, and it is exactly
    // the window, so nothing scrolls and the export spot sits at the foot of
    // the side, level with the bottom of the main column.
    await win.webContents.executeJavaScript(`document.querySelector('#layer-list .k-tile:nth-child(2)').click()`);
    const layout = await win.webContents.executeJavaScript(`(() => {
      const box = (sel) => { const n = document.querySelector(sel); if (!n) return null; const r = n.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, width: r.width, height: r.height }; };
      const app = document.getElementById('app');
      return {
        scrolls: app.scrollHeight - app.clientHeight,
        main: box('.k-studio-main'), side: box('.k-side'), exp: box('.k-export'), preview: box('.k-preview'),
        transport: box('.k-transport'), track: box('.k-track'), detail: box('.k-detail'), tray: box('#panel-add'),
        regions: ['.k-preview', '.k-transport', '.k-timeline-head', '.k-track', '.k-detail', '#panel-add', '.k-side-settings', '.k-export'].filter((s) => !document.querySelector(s)),
        detailShown: !document.getElementById('layer-panel').hidden && !document.getElementById('look-fields').hidden,
        thumbs: document.querySelectorAll('#window-range input[type=range]').length,
        previewIsFrame: document.getElementById('frame').classList.contains('k-preview'),
        layersInPreview: document.querySelectorAll('#frame .layer').length,
        order: document.getElementById('layer-up').disabled + '/' + document.getElementById('layer-down').disabled,
      };
    })()`);
    if (layout.regions.length) problems.push('the studio is missing regions: ' + layout.regions.join(', '));
    if (layout.scrolls > 1) problems.push(`the studio scrolls by ${layout.scrolls}px inside the window`);
    if (Math.abs(layout.side.width - 304) > 1) problems.push('the side is ' + layout.side.width + 'px wide, not the kit\'s 304');
    if (Math.abs(layout.exp.bottom - layout.side.bottom) > 1) problems.push('the export spot is not at the foot of the side');
    if (Math.abs(layout.main.bottom - layout.side.bottom) > 1) problems.push('the main column and the side end at different heights');
    if (!(layout.preview.top < layout.transport.top && layout.transport.top < layout.track.top && layout.track.top < layout.detail.top)) problems.push('the preview, transport, track and detail are not in order down the column');
    if (!layout.detailShown) problems.push('a selected layer shows no detail strip or settings');
    if (layout.thumbs !== 2) problems.push('the layer\'s time on screen is not a two-thumb range: ' + layout.thumbs);
    if (!layout.previewIsFrame || layout.layersInPreview !== 3) problems.push('the layers are not drawn in the kit preview: ' + layout.layersInPreview);

    // Short windows: the export button stays in view, in the two-column studio
    // (at the least width) and in one column (800 wide), at the height an 800x600 screen
    // leaves (decided 2026-11-20).
    for (const width of [main.WINDOW_OPTIONS.minWidth, 800]) {
      const was = win.getContentSize();
      const least = win.getMinimumSize();
      win.setMinimumSize(320, 320);
      win.setContentSize(width, 520);
      await new Promise((r) => setTimeout(r, 300));
      const small = await win.webContents.executeJavaScript(`(() => {
        const b = document.getElementById('go').getBoundingClientRect();
        return { top: Math.round(b.top), bottom: Math.round(b.bottom), view: innerHeight };
      })()`);
      win.setMinimumSize(...least);
      win.setContentSize(...was);
      await new Promise((r) => setTimeout(r, 300));
      if (small.bottom > small.view || small.top < 0) problems.push(`in a ${width}x520 window Make the video is out of view: ` + JSON.stringify(small));
    }

    // Every setting and the main button in view, at the opening size and at the smallest height.
    await fitAndShoot(win, 'layer');

    if (layout.order !== 'false/false') problems.push('Bring forward and Send back should both be on for a layer in the middle: ' + layout.order);

    // The two-thumb range sets the layer's window, and the row and the pill follow.
    const windowed = await win.webContents.executeJavaScript(`(async () => {
      const [a, b] = document.querySelectorAll('#window-range input[type=range]');
      a.value = '0.6'; a.dispatchEvent(new Event('input', { bubbles: true }));
      b.value = '1.4'; b.dispatchEvent(new Event('input', { bubbles: true }));
      return {
        read: document.getElementById('window-read').textContent,
        row: document.querySelector('#layer-list .k-tile[aria-selected="true"] .k-tile-note').textContent,
      };
    })()`);
    if (windowed.read !== '0:00.6 to 0:01.4' || windowed.row !== '0:00.6 to 0:01.4') problems.push('the two-thumb range did not set the window: ' + JSON.stringify(windowed));

    // A shape has colours (six swatches) and an outline, and no tilt.
    await win.webContents.executeJavaScript(`document.getElementById('add-shape').click()`);
    await waitFor(win, `document.querySelectorAll('#layer-list .k-tile').length === 4`);
    const shape = await win.webContents.executeJavaScript(`(async () => {
      const sw = document.querySelectorAll('#color .k-swatch');
      sw[3].click();
      await new Promise((r) => setTimeout(r, 50));
      return {
        count: sw.length,
        shown: !document.getElementById('shape-field').hidden,
        tilt: document.getElementById('rotate-field').hidden,
        pressed: [...sw].findIndex((s) => s.getAttribute('aria-pressed') === 'true'),
        name: document.querySelector('#layer-list .k-tile .k-tile-caption').textContent,
      };
    })()`);
    if (shape.count !== 6 || !shape.shown || !shape.tilt || shape.pressed !== 3 || shape.name !== 'Shape, solid yellow' && !/yellow/.test(shape.name)) problems.push('the shape\'s settings are wrong: ' + JSON.stringify(shape));

    await fitAndShoot(win, 'shape');
    await cardCheck(win, null, 'file');

    // Made end to end through the real handlers, with the Save window
    // answered by the test (a native dialog cannot be driven offscreen).
    const out = path.join(root, 'made.mp4');
    ipcMain.removeHandler('choose-output');
    ipcMain.handle('choose-output', () => out);
    await win.webContents.executeJavaScript(`document.getElementById('go').click()`);
    const finished = await waitFor(win, `document.getElementById('run').dataset.state === 'done' || document.getElementById('run').dataset.state === 'failed'`, 300);
    const card = await win.webContents.executeJavaScript(`({
      state: document.getElementById('run').dataset.state,
      title: document.querySelector('#run .k-run-done-title').textContent,
      detail: document.querySelector('#run .k-run-done-detail').textContent,
      failed: document.querySelector('#run .k-error').textContent,
      reveal: document.getElementById('reveal').textContent,
      go: document.getElementById('go').disabled,
    })`);
    if (!finished || card.state !== 'done') problems.push('making the video did not finish: ' + JSON.stringify(card));
    else {
      if (card.title !== 'Done.' || card.detail !== out) problems.push('the done card said: ' + JSON.stringify(card));
      if (card.reveal !== 'Show me the file') problems.push('the reveal button said ' + card.reveal);
      if (card.go) problems.push('the button stayed off after the video was made');
      if (!fs.existsSync(out) || fs.statSync(out).size < 1000) problems.push('no finished video was written');
    }

    await cardCheck(win, 'done', 'done');
    await fitAndShoot(win, 'done');

    // Changing anything takes the done card away, since the file no longer
    // matches what is on screen.
    await win.webContents.executeJavaScript(`document.getElementById('whole').click()`);
    const stale = await win.webContents.executeJavaScript(`document.getElementById('run').dataset.state`);
    if (stale !== 'idle') problems.push('the done card stayed after the composition changed: ' + stale);

    // Start again brings back the start screen with nothing left over.
    // With layers on, the first press asks (it says so on the button), the second goes.
    const asked = await win.webContents.executeJavaScript(`(() => { const b = document.getElementById('clear'); b.click(); const t = b.textContent; return t; })()`);
    if (!/^Press again to drop the 4 layers$/.test(asked)) problems.push('Start again with layers did not ask first: ' + asked);
    await win.webContents.executeJavaScript(`document.getElementById('clear').click()`);
    const again = await win.webContents.executeJavaScript(`({
      start: !document.getElementById('start').hidden, editor: document.getElementById('editor').hidden,
      layers: document.querySelectorAll('#frame .layer').length, error: document.querySelector('#start .k-error').textContent,
    })`);
    if (!again.start || !again.editor || again.layers || again.error) problems.push('Start again left things behind: ' + JSON.stringify(again));
  } finally {
    ipcMain.removeHandler('choose-output');
    fs.rmSync(root, { recursive: true, force: true });
  }
}


/* --- the first red-team round ------------------------------------------- */

function makeSound(file) {
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', file]);
}

const js = (win, code) => win.webContents.executeJavaScript(code).catch((err) => { problems.push('script failed: ' + String(code).trim().slice(0, 90) + ' -> ' + err.message); throw err; });
const keyOn = (win, selector, init) => js(win, `(() => {
  const n = ${JSON.stringify(selector)} === '@active' ? document.activeElement : document.querySelector(${JSON.stringify(selector)});
  const ev = new KeyboardEvent('keydown', Object.assign({ bubbles: true, cancelable: true }, ${JSON.stringify(init)}));
  n.dispatchEvent(ev);
  return ev.defaultPrevented;
})()`);

// With the start screen showing: what is refused before the editor opens, the
// editor's keyboard, undo, errors that clear, and the run's states.
async function checkRoundOne(win, root) {
  const dir = path.join(root, 'round1');
  fs.mkdirSync(dir);
  const startError = () => js(win, `document.querySelector('#start .k-error').textContent`);
  const refused = async (file, pattern, what) => {
    await js(win, `document.querySelector('#start .k-error').textContent = ''`);
    await dropOnWindow(win, [file]);
    await waitFor(win, `document.querySelector('#start .k-error').textContent !== '' || !document.getElementById('editor').hidden`);
    const said = await startError();
    const opened = !(await js(win, `document.getElementById('editor').hidden`));
    if (opened) { problems.push(`${what} opened the editor`); await js(win, `document.getElementById('clear').click(); document.getElementById('clear').click()`); }
    else if (!pattern.test(said)) problems.push(`${what} said: ${said}`);
  };

  // Start again put focus on Choose a video.
  const focusId = await js(win, `document.activeElement && document.activeElement.id`);
  if (focusId !== 'browse') problems.push('after Start again focus is on ' + focusId + ', not Choose a video');

  makePicture(path.join(dir, 'photo.jpg'), '400x300');
  makeSound(path.join(dir, 'song.mp3'));
  makeSound(path.join(dir, 'sound-only.m4a'));
  fs.copyFileSync(path.join(dir, 'sound-only.m4a'), path.join(dir, 'audio-in-mp4.mp4'));
  fs.writeFileSync(path.join(dir, 'captions.srt'), '1\n00:00:00,000 --> 00:00:01,000\nhi\n');
  fs.writeFileSync(path.join(dir, 'broken.mp4'), Buffer.from('this is not a video at all'));
  await refused(path.join(dir, 'photo.jpg'), /^photo\.jpg is a picture\. .*choose a video/i, 'a photo dropped as the video');
  await refused(path.join(dir, 'song.mp3'), /^song\.mp3 is a sound file, not a video/, 'a song dropped as the video');
  await refused(path.join(dir, 'captions.srt'), /^captions\.srt is not a kind of video/, 'a subtitle file dropped as the video');
  await refused(path.join(dir, 'audio-in-mp4.mp4'), /^audio-in-mp4\.mp4 (has sound but no picture|is not a video)/, 'a sound-only mp4 dropped as the video');
  await refused(path.join(dir, 'broken.mp4'), /^broken\.mp4 could not be opened as a video\. It may be empty, cut short/, 'a broken video');
  const jargon = await startError();
  if (/Invalid data|ffprobe|moov/i.test(jargon)) problems.push('an unreadable video was explained in program words: ' + jargon);

  // Open a real video: focus goes to the editor's first control.
  const base = path.join(dir, 'base.mp4');
  makeVideo(base, 3);
  await dropOnWindow(win, [base]);
  await waitFor(win, `!document.getElementById('editor').hidden`);
  const where = await js(win, `document.activeElement && document.activeElement.id`);
  if (where !== 'add-image') problems.push('after the editor opens focus is on ' + where + ', not the first add control');
  const fmt = await js(win, `document.getElementById('format').value`);
  if (fmt !== 'mp4') problems.push('Save it as opened on ' + fmt);

  // A drop of a picture and a song: the good one is laid, and the other is
  // named with why.
  makePicture(path.join(dir, 'logo.png'));
  await dropOnWindow(win, [path.join(dir, 'logo.png')]);
  await waitFor(win, `document.querySelectorAll('#layer-list .k-tile').length === 1`);
  await dropOnWindow(win, [path.join(dir, 'song.mp3')]);
  await waitFor(win, `/song\.mp3/.test(document.getElementById('error').textContent)`);
  const song = await js(win, `document.getElementById('error').textContent`);
  if (!/^song\.mp3 is a sound file/.test(song)) problems.push('a song dropped on the studio said: ' + song);
  // The red line goes when something works: a later good drop clears it.
  makePicture(path.join(dir, 'second.png'));
  await dropOnWindow(win, [path.join(dir, 'second.png')]);
  await waitFor(win, `document.querySelectorAll('#layer-list .k-tile').length === 2`);
  const stillRed = await js(win, `document.getElementById('error').textContent`);
  if (stillRed) problems.push('the red line stayed after a good drop: ' + stillRed);

  // One bad file in a drop does not cost the good ones.
  const mixed = path.join(dir, 'mixed');
  fs.mkdirSync(mixed);
  makePicture(path.join(mixed, 'good.png'));
  fs.writeFileSync(path.join(mixed, 'bad.png'), 'not a picture');
  await dropOnWindow(win, [mixed]);
  await waitFor(win, `document.querySelectorAll('#layer-list .k-tile').length === 3`);
  const names = await js(win, `[...document.querySelectorAll('#layer-list .k-tile-caption')].map((n) => n.textContent)`);
  const bad = await js(win, `document.getElementById('error').textContent`);
  if (!names.includes('good.png') || names.includes('bad.png')) problems.push('a drop with one bad picture laid: ' + names.join(', '));
  if (!/bad\.png could not be read as a picture or a clip/.test(bad)) problems.push('the bad picture was not named in plain words: ' + bad);

  // Numbers: each row carries the number the messages use, counted from the bottom.
  const numbers = await js(win, `[...document.querySelectorAll('#layer-list .k-tile')].map((r) => r.querySelector('.k-tile-badge').textContent)`);
  if (numbers.join(',') !== '3,2,1') problems.push('the rows are numbered ' + numbers.join(',') + ', not 3,2,1 from the top');

  // Keys: Space on a focused button presses it and does not play the video, and
  // Delete on a button takes nothing off.
  const spaceOnButton = await keyOn(win, '#add-shape', { key: ' ' });
  if (spaceOnButton) problems.push('Space on a focused button was taken for play');
  const deleteOnButton = await keyOn(win, '#add-shape', { key: 'Delete' });
  const playLabel = await js(win, `document.getElementById('play').textContent`);
  const count = await js(win, `document.querySelectorAll('#layer-list .k-tile').length`);
  if (deleteOnButton || playLabel !== 'Play' || count !== 3) problems.push(`keys on a button reached the page: ${deleteOnButton} ${playLabel} ${count}`);
  const spaceOnPage = await js(win, `(() => { document.activeElement.blur(); const ev = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }); document.body.dispatchEvent(ev); return ev.defaultPrevented; })()`);
  if (!spaceOnPage) problems.push('Space on the page itself no longer plays');
  await js(win, `document.getElementById('play').click()`);

  // The list by keyboard: one row in the tab order, arrows choose, Alt+arrows
  // move, [ and ] resize, and every one keeps focus on the row.
  const tabbable = await js(win, `[...document.querySelectorAll('#layer-list .k-tile')].filter((r) => r.tabIndex === 0).length`);
  if (tabbable !== 1) problems.push('the layer list has ' + tabbable + ' rows in the tab order, not one');
  await js(win, `document.querySelector('#layer-list .k-tile').focus()`);
  await keyOn(win, '@active', { key: 'ArrowRight' });
  const chose = await js(win, `({ sel: document.querySelector('#layer-list [aria-selected="true"]').dataset.i, focus: document.activeElement.dataset.i, name: document.getElementById('layer-name').textContent })`);
  if (chose.sel !== '1' || chose.focus !== '1' || !/^Layer 2: /.test(chose.name)) problems.push('Arrow Right in the list did not choose the next layer and keep focus: ' + JSON.stringify(chose));
  // Left and Right move one tile, Up and Down a whole row (two columns here), the top layer first.
  const sel = () => js(win, `document.querySelector('#layer-list [aria-selected="true"]').dataset.i`);
  await keyOn(win, '@active', { key: 'ArrowLeft' });
  if (await sel() !== '2') problems.push('Arrow Left did not choose the layer above, chose ' + await sel());
  await js(win, `document.getElementById('layer-list').style.gridTemplateColumns = 'repeat(2, 1fr)'`);
  await keyOn(win, '@active', { key: 'ArrowDown' });
  if (await sel() !== '0') problems.push('Arrow Down in two columns did not move a row, chose ' + await sel());
  await keyOn(win, '@active', { key: 'ArrowUp' });
  if (await sel() !== '2') problems.push('Arrow Up in two columns did not move a row, chose ' + await sel());
  await js(win, `document.getElementById('layer-list').style.gridTemplateColumns = ''`);
  await keyOn(win, '@active', { key: 'ArrowRight' });
  await keyOn(win, '@active', { key: 'ArrowRight' });
  await keyOn(win, '@active', { key: 'ArrowLeft' });
  await keyOn(win, '@active', { key: 'ArrowLeft' });
  await keyOn(win, '@active', { key: 'ArrowRight' });
  if (await sel() !== '1') problems.push('the arrow keys ended on layer ' + await sel() + ', not 1');
  const pos = () => js(win, `[document.getElementById('pos-x').value, document.getElementById('pos-y').value, document.getElementById('pos-w').value].map(Number)`);
  const p0 = await pos();
  await keyOn(win, '@active', { key: 'ArrowRight', altKey: true });
  await keyOn(win, '@active', { key: 'ArrowDown', altKey: true, shiftKey: true });
  await keyOn(win, '@active', { key: ']' });
  const p1 = await pos();
  if (p1[0] !== p0[0] + 1 || p1[1] !== p0[1] + 5 || p1[2] !== p0[2] + 2) problems.push(`keyboard move and resize went ${p0} to ${p1}`);
  const keptFocus = await js(win, `document.activeElement.classList.contains('layer-row') && document.activeElement.dataset.i`);
  if (keptFocus !== '1') problems.push('focus left the list row after moving with the keyboard');
  // The boxes take a typed place, and keep it inside what validate accepts.
  await js(win, `(() => { const b = document.getElementById('pos-x'); b.value = '-90'; b.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const typed = await pos();
  if (!(typed[0] >= -40 && typed[0] < 0 && typed[0] + typed[2] > 0)) problems.push('a typed position past the edge was not held with part of the layer in the picture: ' + typed);

  // Resize by dragging a corner leftwards from the edge: x must stay legal.
  const cdp = win.webContents.debugger;
  cdp.attach('1.3');
  try {
    const at = await js(win, `(() => { const r = document.querySelector('.layer.picked .handle[data-corner="sw"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    await cdp.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: at.x, y: at.y, button: 'left', clickCount: 1 });
    await cdp.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x - 80, y: at.y, button: 'left' });
    await cdp.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x - 80, y: at.y, button: 'left', clickCount: 1 });
  } finally { cdp.detach(); }
  const dragged = await pos();
  if (dragged[0] < -40) problems.push('dragging a corner left put the layer at x ' + dragged[0] + ' per cent, which validate refuses');

  // The two-thumb range keeps focus through an arrow press.
  const focusRange = await js(win, `(() => {
    const a = document.querySelector('#window-range input[type=range]');
    a.focus();
    a.value = '0.5';
    a.dispatchEvent(new Event('input', { bubbles: true }));
    a.dispatchEvent(new Event('change', { bubbles: true }));
    const now = document.activeElement;
    return !!now && !!now.closest('#window-range');
  })()`);
  if (!focusRange) problems.push('the time range lost focus after an arrow step');

  // Delete takes a layer off and can be undone.
  await js(win, `document.querySelector('#layer-list .k-tile[data-i="1"]').focus()`);
  await keyOn(win, '@active', { key: 'Delete' });
  const gone = await js(win, `({ n: document.querySelectorAll('#layer-list .k-tile').length, undo: !document.getElementById('undo-note').hidden, text: document.getElementById('undo-text').textContent })`);
  if (gone.n !== 2 || !gone.undo || !/^Removed layer 2, /.test(gone.text)) problems.push('Delete did not take the layer off and offer undo: ' + JSON.stringify(gone));
  await js(win, `document.getElementById('undo').click()`);
  const back = await js(win, `({ n: document.querySelectorAll('#layer-list .k-tile').length, undo: !document.getElementById('undo-note').hidden })`);
  if (back.n !== 3 || back.undo) problems.push('Undo did not bring the layer back: ' + JSON.stringify(back));

  // Two deletes in a row: both can come back, and the note says so.
  await js(win, `document.querySelector('#layer-list .k-tile[data-i="2"]').focus()`);
  await keyOn(win, '@active', { key: 'Delete' });
  await js(win, `document.querySelector('#layer-list .k-tile[data-i="1"]').focus()`);
  await keyOn(win, '@active', { key: 'Delete' });
  const two = await js(win, `({ n: document.querySelectorAll('#layer-list .k-tile').length, text: document.getElementById('undo-text').textContent })`);
  if (two.n !== 1 || !/2 layers removed so far/.test(two.text)) problems.push('two deletes did not say both are kept: ' + JSON.stringify(two));
  await js(win, `document.getElementById('undo').click()`);
  const one = await js(win, `({ n: document.querySelectorAll('#layer-list .k-tile').length, shown: !document.getElementById('undo-note').hidden, text: document.getElementById('undo-text').textContent })`);
  if (one.n !== 2 || !one.shown || !/Undo again brings back layer 3/.test(one.text)) problems.push('the first undo did not offer the other: ' + JSON.stringify(one));
  await js(win, `document.getElementById('undo').click()`);
  const all = await js(win, `({ n: document.querySelectorAll('#layer-list .k-tile').length, shown: !document.getElementById('undo-note').hidden })`);
  if (all.n !== 3 || all.shown) problems.push('the second undo did not bring the layer back: ' + JSON.stringify(all));

  // A typed position that would put the layer off the picture is brought back, with a word.
  await js(win, `document.querySelector('#layer-list .k-tile[data-i="0"]').focus()`);
  await js(win, `(() => { const b = document.getElementById('pos-x'); b.value = '150'; b.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const off = await js(win, `({ x: Number(document.getElementById('pos-x').value), note: document.getElementById('pos-note').hidden ? '' : document.getElementById('pos-note').textContent })`);
  if (!(off.x < 100 && off.x >= 90) || !/off the picture/.test(off.note)) problems.push('typing 150 across was not adjusted with a word: ' + JSON.stringify(off));
  await js(win, `(() => { const b = document.getElementById('pos-x'); b.value = '-80'; b.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const off2 = await js(win, `Number(document.getElementById('pos-x').value)`);
  if (off2 < -40 || off2 > -5 && off2 !== 0) problems.push('typing -80 across was not held inside the limits: ' + off2);

  // A TIFF cannot be drawn by this window and says so.
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=64x48', '-frames:v', '1', path.join(dir, 'scan.tif')]);
  await dropOnWindow(win, [path.join(dir, 'scan.tif')]);
  await waitFor(win, `document.querySelectorAll('#layer-list .k-tile').length === 4`);
  const tiff = await js(win, `({ shown: !document.getElementById('preview-note').hidden, text: document.getElementById('preview-note').textContent })`);
  if (!tiff.shown || !/scan\.tif/.test(tiff.text)) problems.push('a TIFF layer showed blank with no word: ' + JSON.stringify(tiff));

  // The page cannot ask for a path it was not given: reveal and a loose out.
  const shown = [];
  const realShow = shell.showItemInFolder;
  shell.showItemInFolder = (f) => { shown.push(f); };
  try {
    const stranger = path.join(dir, 'never-chosen.txt');
    fs.writeFileSync(stranger, 'x');
    await js(win, `window.justoverlay.revealFile(${JSON.stringify(stranger)}).catch(() => {})`);
    await js(win, `window.justoverlay.revealFile(${JSON.stringify(base)})`);
    await js(win, `window.justoverlay.revealFile(42).catch(() => {})`);
  } finally { shell.showItemInFolder = realShow; }
  if (shown.length !== 1 || path.basename(shown[0]) !== 'base.mp4') problems.push('reveal showed ' + JSON.stringify(shown) + ' (only the chosen video should show)');
  const strict = await js(win, `window.justoverlay.composite({ video: ${JSON.stringify(base)}, overlays: [], output: {} }, 42)`);
  if (strict.ok || !strict.refused || !/No place was chosen/.test(strict.error)) problems.push('a composite with a non-string out said: ' + JSON.stringify(strict));

  // Another video underneath, by the button, keeps the layers.
  const other = path.join(dir, 'other.mp4');
  makeVideo(other, 2, '160x120');
  main.allowMedia([other]);
  const realOpen = dialog.showOpenDialog;
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [other] });
  try {
    await js(win, `document.getElementById('replace-base').click()`);
    await waitFor(win, `/other\.mp4/.test(decodeURIComponent(document.getElementById('video').src))`);
  } finally { dialog.showOpenDialog = realOpen; }
  const swapped = await js(win, `({ n: document.querySelectorAll('#layer-list .k-tile').length, ar: document.getElementById('editor').style.getPropertyValue('--frame-ar'), note: document.getElementById('open-note').textContent })`);
  if (swapped.n !== 4 || Math.abs(Number(swapped.ar) - 160 / 120) > 0.001 || !/^The video underneath is now other\.mp4/.test(swapped.note)) problems.push('changing the video underneath: ' + JSON.stringify(swapped));

  // The run: a failure says what happened in plain words and Try again keeps
  // the name; Cancel says it stopped and leaves no file.
  const long = path.join(dir, 'long.mp4');
  makeVideo(long, 45, '1280x720');
  await js(win, `document.getElementById('clear').click(); document.getElementById('clear').click()`);
  await dropOnWindow(win, [long]);
  await waitFor(win, `!document.getElementById('editor').hidden`);
  await dropOnWindow(win, [path.join(dir, 'logo.png')]);
  await waitFor(win, `document.querySelectorAll('#layer-list .k-tile').length === 1`);
  const blocked = path.join(dir, 'no-such-folder', 'made.mp4');
  let asked = 0;
  ipcMain.removeHandler('choose-output');
  ipcMain.handle('choose-output', () => { asked++; return blocked; });
  try {
    await js(win, `document.getElementById('go').click()`);
    await waitFor(win, `document.getElementById('run').dataset.state === 'failed' || document.getElementById('run').dataset.state === 'done'`, 200);
    const failed = await js(win, `({ state: document.getElementById('run').dataset.state, text: document.querySelector('#run .k-error').textContent })`);
    if (failed.state !== 'failed' || !/^The video did not get made, and no half-finished file was left behind\./.test(failed.text)) problems.push('a failed run said: ' + JSON.stringify(failed));
    await js(win, `document.getElementById('retry').click()`);
    await waitFor(win, `document.getElementById('run').dataset.state === 'failed'`, 200);
    if (asked !== 1) problems.push('Try again asked where to save again (' + asked + ' times)');
  } finally {
    ipcMain.removeHandler('choose-output');
  }

  const out = path.join(dir, 'long-made.mp4');
  ipcMain.handle('choose-output', () => out);
  try {
    await js(win, `document.getElementById('go').click()`);
    await waitFor(win, `document.getElementById('run').dataset.state === 'working'`, 50);
    await sleep(500);
    await js(win, `document.getElementById('cancel').click()`);
    await waitFor(win, `document.getElementById('run').dataset.state === 'done'`, 100);
    const stopped = await js(win, `({ title: document.querySelector('#run .k-run-done-title').textContent, reveal: document.getElementById('reveal').hidden })`);
    if (stopped.title !== 'Stopped.' || !stopped.reveal) problems.push('Cancel said: ' + JSON.stringify(stopped));
    const left = fs.readdirSync(dir).filter((f) => /^\.justoverlay-|long-made/.test(f));
    if (left.length) problems.push('Cancel left files behind: ' + left.join(', '));
  } finally {
    ipcMain.removeHandler('choose-output');
  }
  await js(win, `document.getElementById('clear').click(); document.getElementById('clear').click()`);
}

// A language switch keeps the person's work: the video, every layer with what
// was set on it and a finished result come back after main reloads the window.
// The language is picked through the footer's button and its menu.
// A shape's name is words and changes with the language; a file's name does not.
const fileNames = (names) => names.filter((n) => /\.\w+$/.test(n));

async function checkLanguageSwitch(win, root) {
  const dir = path.join(root, 'language');
  fs.mkdirSync(dir);
  try {
    const base = path.join(dir, 'base.mp4');
    makeVideo(base, 3);
    makePicture(path.join(dir, 'logo.png'));
    await dropOnWindow(win, [base]);
    await waitFor(win, `!document.getElementById('editor').hidden`);
    await dropOnWindow(win, [path.join(dir, 'logo.png')]);
    await waitFor(win, `document.querySelectorAll('#layer-list .k-tile').length === 1`);
    await js(win, `document.getElementById('add-shape').click()`);
    await waitFor(win, `document.querySelectorAll('#layer-list .k-tile').length === 2`);
    const out = path.join(dir, 'lang-made.mp4');
    ipcMain.handle('choose-output', () => out);
    try {
      await js(win, `document.getElementById('go').click()`);
      await waitFor(win, `document.getElementById('run').dataset.state === 'done' || document.getElementById('run').dataset.state === 'failed'`, 300);
    } finally { ipcMain.removeHandler('choose-output'); }
    const read = () => js(win, `(() => ({
      lang: document.documentElement.lang,
      editor: !document.getElementById('editor').hidden,
      names: [...document.querySelectorAll('#layer-list .k-tile-caption')].map((n) => n.textContent),
      state: document.getElementById('run').dataset.state,
      detail: (document.querySelector('#run .k-run-done-detail') || {}).textContent || '',
      reveal: !document.getElementById('reveal').hidden,
    }))()`);
    const was = await read();
    if (was.state !== 'done') return problems.push('the language check could not make a video to switch language on: ' + JSON.stringify(was));
    // Through the footer's language button, as a person does it.
    await js(win, `window.localStorage.removeItem('kit.settings'); document.getElementById('language').click()`);
    await js(win, `document.querySelector('.k-menu [data-value="es"]').click()`);
    // One look per call, from outside the page: a loop inside the page is lost with it when main reloads the window.
    for (let i = 0; i < 200; i++) {
      try { if (await js(win, `(() => { try { return document.documentElement.lang === 'es' && document.getElementById('run').dataset.state === 'done'; } catch (e) { return false; } })()`)) break; } catch (e) { /* page between loads */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    const now = await read();
    if (now.lang !== 'es') problems.push('the language switch did not reload the window in the language picked: ' + JSON.stringify(now));
    else if (!now.editor || now.names.length !== was.names.length || !fileNames(now.names).every((n, i) => n === fileNames(was.names)[i]) || now.state !== 'done' || now.detail !== was.detail || !now.reveal) problems.push('switching language dropped the work: ' + JSON.stringify({ was, now }));
  } finally {
    await js(win, `window.localStorage.removeItem('kit.settings')`).catch(() => {});
  }
}

// Closing the window while a video is being made asks first; leaving stops it
// and removes the half-written file. A window of its own, because the answer
// ends with it closed.
/* --- the walk fixes: the layer list grows, names wrap, the mislaid-clip error --- */
async function checkWalkFixes(win, root) {
  const dir = path.join(root, 'walkfix');
  fs.mkdirSync(dir);
  const base = path.join(dir, 'base.mp4');
  makeVideo(base, 3);
  const twoWords = 'Holiday sale banner with a rather long name that keeps going and going on and on and on well past the end of the row.png';
  const oneWord = 'Supercalifragilisticexpialidocious_Supercalifragilisticexpialidocious_Supercalifragilisticexpialidocious.png';
  makePicture(path.join(dir, 'logo.png'));
  makePicture(path.join(dir, twoWords));
  makePicture(path.join(dir, oneWord));
  makeVideo(path.join(dir, 'moving.mp4'), 1, '160x120');
  await dropOnWindow(win, [base]);
  await waitFor(win, `!document.getElementById('editor').hidden`);
  for (const f of ['logo.png', twoWords, oneWord]) {
    await dropOnWindow(win, [path.join(dir, f)]);
    await waitFor(win, `document.querySelectorAll('#layer-list .k-tile').length === ${['logo.png', twoWords, oneWord].indexOf(f) + 1}`);
  }
  // Pick the layer with the long two-word name so the This layer panel shows it too.
  await js(win, `[...document.querySelectorAll('#layer-list .k-tile')].find((r) => r.querySelector('.k-tile-caption').textContent === ${JSON.stringify(twoWords)}).click()`);

  const clipped = (label) => js(win, `(() => {
    const scroller = document.querySelector('.k-studio-main');
    const list = document.getElementById('layer-list');
    const rows = [...list.querySelectorAll('.k-tile')];
    const third = rows[rows.length - 1];
    const hints = [...document.querySelectorAll('.k-track .hint')].filter((n) => !n.hidden && n.textContent.trim());
    const help = hints[hints.length - 1];
    const sr = scroller.getBoundingClientRect();
    const out = { rows: rows.length, listOwnScroll: list.scrollHeight - list.clientHeight };
    // Whatever is below the fold is reached by scrolling the page as a whole.
    scroller.scrollTop = scroller.scrollHeight;
    const innerClip = (n) => { for (let a = n.parentElement; a && a !== scroller; a = a.parentElement) { const o = getComputedStyle(a).overflowY; if (o !== 'visible' && a.scrollHeight > a.clientHeight + 1) return a.className || a.tagName; } return null; };
    out.thirdBottom = Math.round(third.getBoundingClientRect().bottom - sr.bottom);
    out.helpBottom = Math.round(help.getBoundingClientRect().bottom - sr.bottom);
    out.thirdClippedBy = innerClip(third);
    out.helpClippedBy = innerClip(help);
    out.helpText = help.textContent.slice(0, 30);
    scroller.scrollTop = 0;
    return out;
  })()`);
  const sizes = [[1100, 800], [main.WINDOW_OPTIONS.minWidth, main.WINDOW_OPTIONS.minHeight]];
  const [w0, h0] = win.getContentSize();
  for (const [w, h] of sizes) {
    win.setContentSize(w, h);
    await sleep(400);
    const c = await clipped();
    const tag = `layer list at ${w}x${h}: `;
    if (c.rows !== 3) problems.push(tag + 'expected three layers, saw ' + c.rows);
    if (c.listOwnScroll > 1 || c.thirdClippedBy || c.helpClippedBy) problems.push(tag + 'the list or its help sentence sits in an inner scrolling box ' + JSON.stringify(c));
    if (c.thirdBottom > 1 || c.helpBottom > 1) problems.push(tag + 'the third layer or the help sentence is past the end of the page\'s scroll area ' + JSON.stringify(c));
    // The long two-word name breaks between words (the row grows past one line
    // or the name ends in an ellipsis), the one-word name is cut with an
    // ellipsis, and each has its full name as a title.
    const names = await js(win, `(() => [...document.querySelectorAll('#layer-list .k-tile-caption')].map((n) => ({ text: n.textContent, title: n.closest('.k-tile').title, cutSide: n.scrollHeight > n.clientHeight + 1, clamp: getComputedStyle(n).webkitLineClamp, lines: Math.round(n.getBoundingClientRect().height / parseFloat(getComputedStyle(n).lineHeight || 20)), ellipsis: getComputedStyle(n).textOverflow, wrap: getComputedStyle(n).whiteSpace, brk: getComputedStyle(n).wordBreak })))()`);
    for (const n of names) {
      if (n.title !== n.text) problems.push(tag + 'a layer name has no full-name title: ' + JSON.stringify(n));
      if (n.wrap === 'nowrap' || n.brk === 'break-all' || n.clamp !== '2') problems.push(tag + 'layer name wrapping is wrong: ' + JSON.stringify(n));
    }
    const mid = await js(win, `(() => {
      // Does any line of the long two-word name end inside a word? Each word's own rects are checked.
      const n = [...document.querySelectorAll('#layer-list .k-tile-caption')].find((x) => x.textContent === ${JSON.stringify(twoWords)});
      const tn = n.firstChild; const text = tn.textContent; const split = []; const re = /\S+/g; let m;
      while ((m = re.exec(text))) {
        const r = document.createRange(); r.setStart(tn, m.index); r.setEnd(tn, m.index + m[0].length);
        if (r.getClientRects().length > 1) split.push(m[0]);
      }
      const rr = document.createRange(); rr.selectNodeContents(tn);
      const lineTops = new Set([...rr.getClientRects()].map((x) => Math.round(x.top)));
      return { split, lines: lineTops.size };
    })()`);
    if (mid.split.length) problems.push(tag + 'a long layer name broke inside a word: ' + JSON.stringify(mid));
    if (mid.lines < 2) problems.push(tag + 'a long two-word name did not wrap onto a second line: ' + JSON.stringify(mid));
    const panel = await js(win, `(() => { const n = document.getElementById('layer-name'); return { title: n.title === n.textContent, brk: getComputedStyle(n).wordBreak }; })()`);
    if (!panel.title || panel.brk === 'break-all') problems.push(tag + 'the This layer name breaks anywhere or has no title: ' + JSON.stringify(panel));
    const one = names.find((n) => n.text === oneWord);
    if (!one || !one.cutSide) problems.push(tag + 'the one-word long name was not cut: ' + JSON.stringify(one));
  }
  win.setContentSize(w0, h0);
  await sleep(300);

  // A picture that is really a video: the window names the button, not a flag.
  const realOpen = dialog.showOpenDialog;
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path.join(dir, 'moving.mp4')] });
  try {
    await js(win, `document.getElementById('add-image').click()`);
    await waitFor(win, `document.querySelectorAll('#layer-list .k-tile').length === 4`);
  } finally { dialog.showOpenDialog = realOpen; }
  await js(win, `document.getElementById('error').textContent = ''; document.getElementById('go').click()`);
  await waitFor(win, `document.getElementById('error').textContent !== ''`);
  const said = await js(win, `document.getElementById('error').textContent`);
  if (!/is a video\. Lay it on with "A video" instead\./.test(said) || /--/.test(said)) problems.push('the mislaid-clip error said: ' + said);
  const box = await js(win, `(() => {
    const e = document.getElementById('error'); const tn = e.firstChild; const split = []; const re = /\S+/g; let m;
    while ((m = re.exec(tn.textContent))) {
      const r = document.createRange(); r.setStart(tn, m.index); r.setEnd(tn, m.index + m[0].length);
      if (r.getClientRects().length > 1) split.push(m[0]);
    }
    const cs = getComputedStyle(e);
    return { split, brk: cs.wordBreak, wrap: cs.overflowWrap };
  })()`);
  if (box.split.length || box.brk === 'break-all') problems.push('the red box broke inside a word: ' + JSON.stringify(box));
  await js(win, `document.getElementById('error').textContent = ''; document.getElementById('clear').click(); document.getElementById('clear').click()`);
  await waitFor(win, `!document.getElementById('start').hidden`);
}

async function checkClosingMidRun(root) {
  const dir = path.join(root, 'closing');
  fs.mkdirSync(dir);
  const base = path.join(dir, 'base.mp4');
  const logo = path.join(dir, 'logo.png');
  makeVideo(base, 60, '1280x720');
  makePicture(logo);
  main.allowMedia([base, logo]);
  const out = path.join(dir, 'made.mp4');
  const w = new BrowserWindow({
    ...main.WINDOW_OPTIONS,
    show: false,
    webPreferences: { ...main.WINDOW_OPTIONS.webPreferences, offscreen: true },
  });
  main.guardClose(w);
  await w.loadFile(path.join(RENDERER, 'index.html'));
  const realBox = dialog.showMessageBox;
  const answers = [0, 1];
  const asked = [];
  dialog.showMessageBox = async (...args) => { asked.push(args[1] && args[1].message); return { response: answers.shift() }; };
  try {
    const job = { video: base, overlays: [{ kind: 'image', path: logo, x: 0.1, y: 0.1, w: 0.3, start: 0, end: null }], output: { format: 'mp4' } };
    const running = w.webContents.executeJavaScript(`window.justoverlay.composite(${JSON.stringify(job)}, ${JSON.stringify(out)})`);
    for (let i = 0; i < 100 && !main.isMaking(); i++) await sleep(50);
    if (!main.isMaking()) { problems.push('the closing check could not start a run'); return; }
    await sleep(600);
    w.close();
    await sleep(500);
    if (w.isDestroyed()) problems.push('closing mid-run shut the window without asking');
    else if (!main.isMaking()) problems.push('answering Keep going still stopped the run');
    if (asked.length !== 1 || !/still being made/.test(asked[0] || '')) problems.push('closing mid-run asked: ' + JSON.stringify(asked));
    if (!w.isDestroyed()) {
      w.close();
      for (let i = 0; i < 80 && !w.isDestroyed(); i++) await sleep(100);
      if (!w.isDestroyed()) problems.push('answering Stop and quit did not close the window');
    }
    // A run's promise from a window that has been destroyed may never settle, so it is not waited on for ever:
    // what matters is that the run stopped and left nothing, which the lines below check.
    await Promise.race([running.catch(() => {}), sleep(5000)]);
    await sleep(300);
    if (main.isMaking()) problems.push('the run was still going after Stop and quit');
    const left = fs.readdirSync(dir).filter((f) => /^\.justoverlay-|^made/.test(f));
    if (left.length) problems.push('quitting mid-run left files behind: ' + left.join(', '));
  } finally {
    dialog.showMessageBox = realBox;
    if (!w.isDestroyed()) w.destroy();
  }
}

app.whenReady().then(async () => {
  main.serveMedia();

  checkWindowOptions();
  checkBackgroundMatchesPalette();
  checkPolicy();
  await checkMediaScheme();

  const win = new BrowserWindow({
    ...main.WINDOW_OPTIONS,
    show: false,
    webPreferences: { ...main.WINDOW_OPTIONS.webPreferences, offscreen: true },
  });
  // The kit's frame, as main gives every window (the kit check makes sure it does).
  dress(win);

  if (win.getBackgroundColor().toLowerCase() !== '#12131a') {
    problems.push(`the window came up ${win.getBackgroundColor()}, not #12131a`);
  }

  // Electron 35 moved the details onto the event. Read either shape, so this
  // keeps working across an upgrade rather than silently catching nothing.
  win.webContents.on('console-message', (...received) => {
    const first = received[0];
    const detail = first && typeof first === 'object' && 'level' in first
      ? first
      : { level: received[1], message: received[2] };
    const level = String(detail.level);
    // A blocked resource is reported here and nowhere else, so a policy that
    // refuses its own stylesheet looks like a page that simply came up wrong.
    if (/Content Security Policy/i.test(String(detail.message))) {
      problems.push('the policy blocked something the page needs: ' + detail.message);
    } else if (level === 'error' || level === 'warning' || Number(level) >= 2) {
      problems.push('console: ' + detail.message);
    }
  });
  win.webContents.on('preload-error', (_e, file, err) => {
    problems.push(`preload ${file}: ${err.message}`);
  });
  win.webContents.on('did-fail-load', (_e, code, why) => {
    problems.push(`the page did not load: ${why} (${code})`);
  });

  await win.loadFile(path.join(RENDERER, 'index.html'));
  await new Promise((r) => setTimeout(r, 1200));

  const checks = await win.webContents.executeJavaScript(`(() => {
    const bridge = window[${JSON.stringify('justoverlay')}] || {};
    const site = document.getElementById('site');
    const licences = document.getElementById('licences');
    return {
      bridgeIsThere: typeof window[${JSON.stringify('justoverlay')}] === 'object' && window[${JSON.stringify('justoverlay')}] !== null,
      turnBridge: bridge.turn && Object.keys(bridge.turn).sort().join(',') + ':' + Object.values(bridge.turn).every((f) => typeof f === 'function'),
      missing: ${JSON.stringify(BRIDGE)}.filter((k) => !${JSON.stringify(NOT_FUNCTIONS)}.includes(k) && typeof bridge[k] !== 'function'),
      version: bridge.version,
      startVersion: (document.querySelector('.k-start-head .k-version') || {}).textContent || null,
      footerText: (document.querySelector('footer') || {}).textContent || '',
      footerOrder: [...(document.querySelector('footer') || { children: [] }).children].map((n) => n.className),
      extra: Object.keys(bridge).filter((k) => !${JSON.stringify(BRIDGE)}.includes(k)),
      mediaUrl: typeof bridge.fileUrl === 'function' ? bridge.fileUrl('/tmp/a b.mp4') : null,
      node: typeof window.require + '/' + typeof window.process,
      bodyBackground: getComputedStyle(document.body).backgroundColor,
      accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
      radius: getComputedStyle(document.documentElement).getPropertyValue('--radius').trim(),
      titlebar: (() => {
        const t = document.querySelector('.titlebar');
        const n = t && t.querySelector('.k-titlebar-name');
        return t ? { h: t.offsetHeight, name: n ? n.textContent : null, title: document.title } : { h: null, name: null, title: document.title };
      })(),
      hasFooter: !!document.querySelector('footer'),
      siteText: site ? site.innerText.replace(/\\s+/g, ' ').trim() : null,
      licencesText: licences ? licences.innerText.replace(/\\s+/g, ' ').trim() : null,
      licencesFirst: site && licences
        ? !!(licences.compareDocumentPosition(site) & Node.DOCUMENT_POSITION_FOLLOWING)
        : false,
      inFooter: !!(site && site.closest('footer')) && !!(licences && licences.closest('footer')),
      title: document.title,
    };
  })()`);

  if (!checks.bridgeIsThere) problems.push('the preload did not expose window.justoverlay at all');
  if (checks.missing.length) problems.push('the bridge is missing: ' + checks.missing.join(', '));
  if (checks.turnBridge !== 'answer,current,onTurn:true') problems.push('the bridge\'s turn is not answer, current and onTurn: ' + checks.turnBridge);
  if (checks.extra.length) problems.push('the bridge exposes more than it promised: ' + checks.extra.join(', '));
  if (checks.node !== 'undefined/undefined') problems.push('node leaked into the page: ' + checks.node);
  if (!/^justoverlay-media:\/\//.test(String(checks.mediaUrl))) {
    problems.push('fileUrl does not return a media scheme URL: ' + checks.mediaUrl);
  }
  if (String(checks.mediaUrl).includes(' ')) problems.push('fileUrl left a space unencoded, so paths with spaces will not open');

  // A stylesheet that did not apply is the usual sign of a policy blocking
  // its own assets, so this reads a computed value rather than looking for
  // the tag, which would be there either way.
  if (checks.bodyBackground === 'rgba(0, 0, 0, 0)') {
    problems.push('the stylesheet did not apply, check the Content Security Policy');
  }
  if (!checks.accent) problems.push('--accent is not set, so the house palette is not loaded');
  if (!checks.radius) problems.push('--radius is not set, so the house palette is not loaded');
  // The title strip: under the traffic lights on a Mac; on Windows and Linux
  // the app's own dark title bar, the system buttons' height, with the
  // window's name in it (the kit's frame, decided 2026-11-20).
  if (checks.titlebar.h !== (process.platform === 'darwin' ? 28 : 32)) {
    problems.push(`the title strip on ${process.platform} is ${checks.titlebar.h}px high`);
  }
  if (process.platform === 'darwin' ? checks.titlebar.name !== null : (!checks.titlebar.title || checks.titlebar.name !== checks.titlebar.title)) {
    problems.push(`the title bar's name on ${process.platform}: ${JSON.stringify(checks.titlebar)}`);
  }
  const pkgVersion = require('../package.json').version;
  if (checks.version !== pkgVersion) problems.push(`the bridge's version is ${checks.version}, package.json says ${pkgVersion}`);
  // The version is at the top only (decided 2026-11-20); the footer is licences, promise, credit.
  if (checks.footerText.includes(pkgVersion)) problems.push('the footer still shows the version: ' + checks.footerText);
  // The kit's footer: the left place (the licences lead it, the language follows when there is a choice), the promise, the credit.
  if (checks.footerOrder.join(' ') !== 'k-footer-start k-footer-promise k-footer-credit') problems.push('the footer is not the left place, the promise, the credit: ' + checks.footerOrder.join(' '));
  if (checks.startVersion !== pkgVersion) problems.push('the start screen does not show ' + pkgVersion + ': ' + checks.startVersion);

  if (!checks.hasFooter) problems.push('there is no footer, and the footer is not optional');
  if (!checks.inFooter) problems.push('the two footer controls are not in the footer');
  if (!/^Powered by PonderDev$/.test(String(checks.siteText))) {
    problems.push('the PonderDev credit is wrong or missing: ' + checks.siteText);
  }
  if (!/^Licences and credits$/.test(String(checks.licencesText))) {
    problems.push('the licences control is wrong or missing: ' + checks.licencesText);
  }
  if (!checks.licencesFirst) problems.push('the footer controls are the wrong way round: the licences go on the left, the credit on the right');

  await checkStart(win);
  const footage = fs.mkdtempSync(path.join(os.tmpdir(), 'justoverlay-window-'));
  try {
    // Before the checks that swap the real Save handler for a stand-in.
    try { await checkYourTurn(win, footage); } catch (err) { problems.push('turn check stopped: ' + err.message); }
    await checkFolderDrop(win, footage);
    await checkEditor(win);
    try { await checkRoundOne(win, footage); } catch (err) { problems.push('round one stopped: ' + err.message); }
    try { await checkPhonePicture(win, footage); } catch (err) { problems.push('iPhone picture check stopped: ' + err.message); }
    try { await checkSvg(win, footage); } catch (err) { problems.push('SVG check stopped: ' + err.message); }
    try { await checkMovingPng(win, footage); } catch (err) { problems.push('animated PNG check stopped: ' + err.message); }
    try {
      await sameRefusal(win, footage, 'voice.mp4', makeSound);
    } catch (err) { problems.push('refusal check stopped: ' + err.message); }
    try { await checkRecording(win, footage); } catch (err) { problems.push('recording check stopped: ' + err.message); }
    try { await checkUnderneath(win, footage); } catch (err) { problems.push('video underneath check stopped: ' + err.message); }
    try { await checkKindsNamed(win, footage); } catch (err) { problems.push('kinds check stopped: ' + err.message); }
    try { await checkWalkFixes(win, footage); } catch (err) { problems.push('walk fix check stopped: ' + err.message); }
    try { await checkLanguageSwitch(win, footage); } catch (err) { problems.push('language check stopped: ' + err.message); }
    try { await checkClosingMidRun(footage); } catch (err) { problems.push('closing check stopped: ' + err.message); }
  } finally {
    fs.rmSync(footage, { recursive: true, force: true });
  }

  if (shot) fs.writeFileSync(shot, (await win.webContents.capturePage()).toPNG());

  console.log(problems.length
    ? 'PROBLEMS:\n  ' + problems.join('\n  ')
    : 'window ok: ' + JSON.stringify(checks));
  app.exit(problems.length ? 1 : 0);
// A check that throws still closes its window and Electron, at once.
}).catch((err) => { console.error(err); app.exit(1); });

setTimeout(() => { console.error('timed out'); console.error(problems.join('\n')); app.exit(2); }, 420000);

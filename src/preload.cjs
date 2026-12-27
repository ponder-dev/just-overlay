'use strict';

/*
 * The only surface the page gets.
 *
 * The first keys are the standard set every tool in this family exposes.
 * The ones under the marked heading are Just Overlay's own, and nothing else is promised: the
 * window test compares this list against BRIDGE in test/window.test.cjs and
 * fails on a key in one and not the other, in both directions.
 *
 * This is the only surface the page gets. No node, no filesystem, no network,
 * and no function here takes a URL: openSite goes to one hardcoded address
 * decided in main, and openLicences opens a local window. That is the whole of
 * what this app can reach outside itself.
 *
 * Keep this file free of require() calls for anything but 'electron'. A
 * sandboxed preload cannot require a local file, and when it tries it dies
 * silently: no error in the terminal, no bridge on the page, and a renderer
 * that looks like it simply stopped working. test/window.test.cjs catches it.
 */
const { contextBridge, ipcRenderer, webUtils } = require('electron');

// Kept in step with MEDIA_SCHEME in main.cjs by hand rather than by import,
// because a preload is sandboxed and can only require Electron's own modules.
// It is one short string, and main refuses anything the person using the app
// did not pick, so a mismatch fails loudly instead of quietly widening.
const MEDIA_SCHEME = 'justoverlay-media';

// The tool's version, put on argv by main (a sandboxed preload cannot read
// package.json), for the start screen.
const version = (process.argv.find((a) => a.startsWith('--app-version=')) || '').slice('--app-version='.length);

const videoKinds = (process.argv.find((a) => a.startsWith('--video-kinds=')) || '').slice('--video-kinds='.length).split(',').filter(Boolean);

contextBridge.exposeInMainWorld('justoverlay', {
  version,
  videoKinds,

  /* --- the standard five, in every tool -------------------------------- */

  // Your turn in a flow (the kit's, kit/turn.cjs): the flow this window was opened for, and the answer.
  turn: {
    current: () => ipcRenderer.invoke('kit:turn-current'),
    answer: (a) => ipcRenderer.invoke('kit:turn-answer', a),
    onTurn: (cb) => {
      const handler = (_e, info) => cb(info);
      ipcRenderer.on('kit:turn', handler);
      return () => ipcRenderer.removeListener('kit:turn', handler);
    },
  },

  openSite: () => ipcRenderer.invoke('open-site'),
  /* The window's language (the kit's, kit/lang.cjs): telling main which one
     the page is in, opening the tool's own issue page for a wrong translation,
     and reloading the window (a page cannot reload itself where every
     navigation is refused). openSibling takes only the id of another tool in
     the family. None of them takes a URL: main builds the one it opens. */
  language: (code) => ipcRenderer.invoke('kit:language', code),
  translationMistake: (code) => ipcRenderer.invoke('kit:translation-mistake', code),
  reloadWindow: () => ipcRenderer.invoke('kit:reload'),
  openSibling: (id) => ipcRenderer.invoke('kit:open-sibling', id),
  openLicences: () => ipcRenderer.invoke('open-licences'),
  // The start screen's skill line: the shipped SKILL.md as text, and its
  // how-it-works page. Neither takes an argument.
  skillText: () => ipcRenderer.invoke('skill-text'),
  openHowItWorks: () => ipcRenderer.invoke('open-how-it-works'),
  revealFile: (file) => ipcRenderer.invoke('reveal', file),

  /* Dropped files never went through the picker, so main has not been told it
     may read them. Electron 32 removed File.path, so the old trick of reading
     it off the File object returns undefined rather than failing, and the drop
     quietly does nothing. webUtils.getPathForFile is the replacement, and the
     same call registers the path with main, which is why this is one function
     and not two: the page can only ever hand over a File it was actually
     given, never a path it made up. */
  admitDropped: async (files) => {
    const paths = [];
    // Array.from because a FileList handed over as it is arrives as a plain
    // object with a length and no iterator.
    for (const f of Array.from(files || [])) {
      try {
        const p = webUtils.getPathForFile(f);
        if (p) paths.push(p);
      } catch (err) {
        // Not a real dropped file. Nothing to admit, nothing to say.
      }
    }
    if (!paths.length) return [];
    return ipcRenderer.invoke('admit-dropped', paths);
  },

  // A URL for the page to put in a <video>, an <audio> or an <img>.
  // Synchronous because it is only string building: main decides whether it
  // will actually serve the file, and refuses anything that was not chosen.
  fileUrl: (file) => `${MEDIA_SCHEME}://file/?p=${encodeURIComponent(file)}`,

  /* --- Just Overlay's own ---------------------------------------------- */

  // Two pickers rather than one taking a filter, because the filter is the
  // whole difference and main is the only place that should decide what this
  // app will open.
  pickVideo: () => ipcRenderer.invoke('pick-video'),
  // Folders alone, where the file picker cannot take them (Windows, Linux).
  pickFolder: () => ipcRenderer.invoke('pick-folder'),
  folderButton: process.platform !== 'darwin',
  // What several paths, or a folder, hold: the videos, or the pictures and
  // clips. Only paths that were picked or dropped are answered.
  gather: (paths, kind) => ipcRenderer.invoke('gather', { paths, kind }),
  pickOverlay: (kind) => ipcRenderer.invoke('pick-overlay', kind),

  // The whole job goes across, not a list of paths. plan.inputPaths on the
  // other side works out what to read from the layers themselves, so a layer
  // added here can never be missed by the check over there.
  probe: (job) => ipcRenderer.invoke('probe', job),
  // One small frame of a clip the person chose, for its tile in the layer list.
  frameOf: (file) => ipcRenderer.invoke('frame-of', file),
  chooseOutput: (job) => ipcRenderer.invoke('choose-output', job),
  composite: (job, out) => ipcRenderer.invoke('composite', { job, out }),
  cancelComposite: () => ipcRenderer.invoke('cancel-composite'),

  // Returns its own unsubscribe, so a page that wires this twice does not end
  // up with two listeners quietly doubling every update.
  onProgress: (cb) => {
    const handler = (_e, p) => cb(p);
    ipcRenderer.on('composite-progress', handler);
    return () => ipcRenderer.removeListener('composite-progress', handler);
  },

});

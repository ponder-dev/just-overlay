# Third party notices

Just Overlay is built on other people's work. This file records what it
carries, under what terms, and where to get the original source. The full
licence texts are in the `licenses/` folder and are also readable inside the
app under **Licences and credits** in the footer.

Just Overlay itself is **GPL-3.0-or-later**. See `LICENSE`.

Two things are worth saying up front, because they keep this list short. Just
Overlay has **one npm runtime dependency**, resvg-js, which draws SVGs; the
other packages listed there are build tooling. And it makes **no network calls**, so nothing here is a service, an API or a
hosted model. Every component below runs on the machine it was installed on.

The bundled components are FFmpeg and resvg.

---

## FFmpeg and ffprobe

FFmpeg does all of the work that changes pixels. Compositing is decoding every
frame of the video underneath, drawing the layers onto it, and encoding the
result, and that is one `ffmpeg` run with one filter graph. `ffprobe`, from the
same project, reads the duration, resolution and frame rate of the video, and
the proportions of every picture and clip laid on top of it, which is what
`src/plan.js` does its arithmetic on.

- Project: <https://ffmpeg.org>, source at <https://github.com/FFmpeg/FFmpeg>
- FFmpeg's own core is **LGPL v2.1 or later**, with some files under MIT, X11
  or BSD terms. Full text: `licenses/ffmpeg-license.txt`, with the LGPL itself
  in `licenses/lgpl-2.1.txt`.
- Every build bundled here is configured with `--enable-gpl`, which pulls in
  the GPL-licensed parts, including x264, and moves the whole binary to the
  GPL. Builds that also carry `--enable-version3` are **GPL v3 or later**;
  builds without it are **GPL v2 or later**. Both texts ship:
  `licenses/gpl-3.0.txt` and `licenses/gpl-2.0.txt`.

**The bundled binaries are not built here and are not modified.** They are
published builds, taken exactly as the publisher shipped them. The publishers
differ per platform, and so do their configure lines, so the effective licence
is stated per build rather than once for all of them:

| Platform and arch | Publisher | Licence, from the configure line |
| --- | --- | --- |
| macOS x86_64 | [evermeet.cx/ffmpeg](https://evermeet.cx/ffmpeg/) | `--enable-gpl --enable-version3`, so **GPL v3 or later** |
| macOS arm64 | [osxexperts.net](https://www.osxexperts.net) | `--enable-gpl`, no `--enable-version3`, so **GPL v2 or later** |
| Windows x86_64 | [BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds) (the `win64-gpl` build) | `--enable-gpl --enable-version3`, so **GPL v3 or later** |
| Linux x86_64 | [johnvansickle.com/ffmpeg](https://johnvansickle.com/ffmpeg/) (static) | `--enable-gpl --enable-version3`, so **GPL v3 or later** |

Those readings were taken from the builds those four sources served in August
2026, and checked again on 14 November 2026 against all eight binaries
`npm run fetch-ffmpeg -- --all` installed, with the same results. Publishers
change their configure lines, so the copy on your machine is the authoritative
answer for your copy, and asking it is one command:

```sh
# macOS, from inside the installed app
"/Applications/Just Overlay.app/Contents/Resources/ffmpeg/ffmpeg-darwin-arm64" -version

# from a checkout
./vendor/ffmpeg/ffmpeg-darwin-arm64 -version
```

`scripts/kit/fetch-ffmpeg.mjs` is what downloads them, and it is the complete
record of where they came from. It fetches every build, on every platform, from
unchanged copies of the publishers' files kept in this project's own releases
(github.com/ponder-dev/ffmpeg-builds), refuses any file whose SHA-256 is not
the one written in the script, and prints the licence it read out of each
binary as it installs it.

**On the command line, ffmpeg may not be bundled at all.** `src/binaries.cjs`
takes a bundled binary if one is sitting beside it and otherwise uses whatever
`ffmpeg` and `ffprobe` are on your PATH. When it uses your system's build, the
terms that apply are that build's, not anything shipped here. The desktop app
always carries its own copy, because somebody downloading a finished app should
not then be told to go and install a video encoder.

### The nonfree check

`scripts/kit/fetch-ffmpeg.mjs` refuses any build configured `--enable-nonfree`, or
any build carrying the string `nonfree and unredistributable` that such a build
prints about itself. A nonfree build combines FFmpeg with code whose terms
cannot be combined with the GPL, and the result may not be redistributed by
anybody, whatever licence the application around it uses.

This check exists because it caught a real one. The private app Just Overlay
was carved out of shipped an Apple Silicon ffmpeg built `--enable-nonfree` for
its entire life. The binary announced itself as "nonfree and unredistributable"
to anyone who ran `-version`, and nobody ever did. The check now runs on every
fetch and on every binary already present, so a build that cannot be shipped
cannot quietly become the one that ships. The same run also insists on
`--enable-gpl` and on `libx264` in ffmpeg, since compositing always re-encodes
and the app cannot finish a video without it.

## x264

The H.264 encoder. Every video Just Overlay writes comes out of it, because
drawing on a frame means decoding it and encoding it again: there is no
stream copy path through a composite.

- Project: <https://www.videolan.org/developers/x264.html>
- **Licence: GNU GPL v2 or later.** Full text: `licenses/gpl-2.0.txt`
- Compiled into the FFmpeg builds above, unmodified. It is the reason those
  builds are GPL rather than LGPL.

## x265

The H.265 encoder, compiled into the same builds. Just Overlay does not encode
H.265, but the binaries carry it, so it is listed.

- Project: <https://www.videolan.org/developers/x265.html>
- **Licence: GNU GPL v2 or later.** Full text: `licenses/gpl-2.0.txt`

## Everything else inside FFmpeg

These builds also carry libaom, libvpx, libopus, libvorbis, libmp3lame,
libwebp, libass, libfreetype, dav1d, libtheora, libzimg and several dozen more,
each under its own terms, mostly BSD, LGPL or MIT. They are not listed
individually here because the list belongs to the build rather than to this
app, and it changes when the build does. Which of them ends up in your copy is
not something this project decides, and `ffmpeg -version` prints the exact
configuration of the binary you have.

Two of them are worth naming anyway, because a composition can reach them
without anyone thinking about it. **libwebp** and **libaom** are what let a
`.webp` or an `.avif` be laid on top of a video at all: an overlay asset is
decoded by the same binary that does everything else, so the picture formats
this app accepts are that build's picture formats.

## resvg and resvg-js

Draws an SVG layer at the size it is laid, in the window and on the command line.

- Project: resvg, <https://github.com/RazrFalcon/resvg>, and its Node binding
  resvg-js (`@resvg/resvg-js` 2.6.2), source at
  <https://github.com/yisibl/resvg-js>
- **Licence: MPL-2.0** (Mozilla Public License 2.0). Full text:
  `licenses/mpl-2.0.txt`
- **Used unmodified**: the package is installed from npm as published (the
  version is pinned exactly in `package.json`) and nothing in it is changed,
  patched or recompiled here. The MPL asks that the source of the files it
  covers stay available, and it is, at the addresses above; this program's own
  files are GPL-3.0-or-later and are separate files.
- It ships as a prebuilt native module for each platform, installed beside the
  app.

## Electron, Chromium and Node.js

The application shell: Chromium draws the window, Node handles the files.

- Project: <https://www.electronjs.org>, source at
  <https://github.com/electron/electron>
- **Licence: MIT.** Full text: `licenses/electron-mit.txt`
- Electron is a devDependency here, because no source file in this repo needs
  it at runtime, but electron-builder packs the Electron runtime into the
  desktop app, so it is genuinely bundled and belongs in this list.
- Electron carries Chromium and Node.js, which are themselves hundreds of
  components under their own terms. Their combined licence text ships inside
  the packaged app as `LICENSES.chromium.html`, put there by Electron rather
  than by us, and it is far too large to reproduce here.
- Chromium is also what draws the preview. The layers you drag around are
  ordinary elements positioned by CSS, not a second renderer with its own
  licence: nothing is bundled to make the preview work.
- The command line does not use Electron at all.

## What is not here

No fonts are bundled: the interface uses the system UI font, and nothing this
app draws contains text. No models, no sounds, no icon sets, no shape library,
no stock artwork, no analytics, no crash reporter, no update checker. Every
picture and every clip that ends up in a finished video came off your own disk.
If any of that changes, this file changes in the same commit.

---

## Meeting the GPL terms

FFmpeg as shipped here is GPL, v3 or later on most platforms and v2 or later on
Apple Silicon. Distributing it inside an application carries obligations, and
Just Overlay meets them like this:

0. **Compatibility.** Just Overlay is `GPL-3.0-or-later`. GPL v2-or-later code
   can be combined with it, since "or later" permits v3, so there is no
   combination problem to solve in either direction.
1. **Notice.** This file, and the credits screen inside the app, name every
   bundled component, its licence and whether it was modified. Nothing was
   modified.
2. **Licence texts.** Shipped in full, in `licenses/`, in the packaged app, and
   readable from the footer without leaving the app. GPL v3, GPL v2 and LGPL
   v2.1 are all present, because all three are needed to cover what is here.
3. **Source.** Linked above, for every component. The FFmpeg binaries are
   published builds used as-is, so the upstream source at
   <https://github.com/FFmpeg/FFmpeg> is the complete corresponding source for
   them. Just Overlay's own source is the repository this file is in:
   <https://github.com/ponder-dev/just-overlay>.
4. **Replacing them.** The binaries live in `vendor/ffmpeg` in a checkout, and
   beside the app in `Resources/ffmpeg` once packaged. They are found by name
   at runtime and spawned as separate processes: nothing is statically linked
   into the app and nothing is patched. Drop your own GPL build in under the
   same filename and the app uses it instead.
5. **Provenance.** `scripts/kit/fetch-ffmpeg.mjs` records exactly where each binary
   came from, pins the one publisher that offers a hash, and checks every
   binary's own report of how it was built before allowing it to stay.

If you would rather have the source on a disk than a link, ask and it will be
sent.

## A note on H.264 patents

H.264 is covered by patents in some countries. Just Overlay encodes H.264 with
x264, an independent open source encoder, and the licences above cover the
copyright in that software and nothing else. Patent licensing is a separate
matter from the software licence. If you are redistributing Just Overlay
commercially or at scale, take your own advice on what that means where you
operate.

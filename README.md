# Just Overlay

Puts things on top of a video. A logo in the corner, a lower third behind some
other layer, a picture in picture, a watermark, a black bar to letterbox with.
Drag it where you want it, say when it comes and goes, and export. Everything
happens on your machine.

Built because the gap between "put my logo in the corner of this" and "learn a
compositor" is enormous, and almost every free answer in the middle is either a
website you upload your footage to or an ffmpeg `overlay` filter you have to get
right on the first go with no way to see where the thing landed.

**This is version 1.0.0.** Builds for Mac, Windows and Linux come from the
releases page once it is out. The pieces below all run from a checkout too.

## What it does

- **Place** a picture, a second video, or a solid shape, anywhere in the frame,
  at any size, at any tilt, at any opacity.
- **Stack** as many as you like. The list is the order, and the top of the list
  is the layer on top.
- **Time** each one: when it appears, when it goes away, independently of every
  other one.
- **Animate** each one in and out. Appear, fade, or slide in from a side and
  back out the way it came.
- **Preview** all of it, on the real video, by dragging the layers around on it.
- **Export** once, as one ffmpeg run.

Positions and sizes are held as fractions of the frame, so a composition built
against a phone recording lands in the same places on 4K footage. The command
line reads that composition as JSON with `--job`, which is what makes the same
layout runnable against a folder full of videos.

## What it deliberately does not do

**Place, time, and animate in and out. That is the whole of it, and the line is
drawn on purpose rather than discovered.**

Every other tool in this family has a natural stopping point. Trimming is done
when you can trim. Captions are done when they are burned in. Compositing has no
such edge: there is always another blend mode, another easing curve, another
transform, another thing worth animating. That is exactly how the overlay system
in the private app this came from ended up with six other features growing out
of it. So the finish line is written down here instead of being argued about one
feature at a time.

Not here, and not coming:

- **No blend modes** beyond plain opacity. No multiply, screen, overlay, add.
- **No keyframes.** A layer has a position, not a path. The one exception is a
  shape, which may travel to a second rectangle, and it is capped: see below.
- **No easing curves.** A fade and a slide are linear over a third of a second, or less: each is capped at half the time the layer is on screen, so the two never overlap. A clip shorter than its window fades out where the clip ends.
- **No masks, no chroma key, no rotoscoping.**
- **No motion tracking.** A layer does not follow anything in the picture.
- **No text layers.** Words on a video are Just Caption's job, and it burns them
  in with a real subtitle renderer rather than with a drawing filter.
- **No color work.** Grading the picture underneath is Just Color's job.
- **No audio.** See below.

If you need any of that you need a compositor, and there are good ones. The
point of this tool is the ninety percent case that a compositor makes you open a
project file for.

### A layer's own soundtrack is never used

An overlay that is a video brings its own audio, and it is not mixed in. The
video underneath is heard, and its sound is copied across untouched.

That is not an oversight, and the app says so out loud rather than leaving it to
be discovered: dropping a clip into the corner of the frame raises a note saying
the sound in it is being left out. Mixing it would be an opinion about how two
pieces of sound sit against each other, which is a job with its own tool. This is
a picture tool. **Just Sound** takes a video and gives back a video, same as this
one, so the two chain:

```sh
justsound "$(justoverlay clip.mp4 --image logo.png --quiet)"
```

### What a moving shape costs, and where it is refused

ffmpeg works a drawn shape's geometry out once, when the filter graph is built,
so a shape genuinely cannot move: an expression mentioning time is frozen at
whatever time it was when the graph was made. The only thing evaluated per frame
is whether a filter is enabled.

So a moving shape is emitted as many still copies of itself, each gated to its
own slice of time, and the gating does the animating. It works, it is the only
thing that works, and it is expensive: every step is a filter node. One shape is
held to 96 of them, and the whole job to 768 between them, which is eight shapes
each travelling for as long as one is allowed to be.

Only travelling (`--to`) costs that much. A shape that merely fades or slides is
cut finely for the third of a second of each fade, so the ramp is the same
whether the window is ten seconds or ten minutes, and left as one box in
between: a faded bar costs about seventeen steps, whatever its length. Each
step is gated half-open, so no frame is drawn twice.

**Past that it refuses**, with a message saying what to do instead. It does not
quietly build the graph, because ffmpeg does not reject a long graph: it accepts
it, says nothing, and spends the time. Measured on the machine this was written
on, over a ten second 1080p video, building the chain alone costs 0.54s at 768
nodes, 1.71s at 3072 and 4.16s at 6144, and running it roughly doubles the
length of that export by 1536. A composition that hits the cap has stopped being
an accent, which is what the technique is for.

A picture given a slide really does move, and costs nothing, because the filter
that places a picture is one of the few that re-reads its position every frame.

## The rules it follows

- **Your originals are only ever read**, and that means the video underneath
  **and every asset laid on top of it**. Somebody's logo or somebody's
  photograph is exactly as irreplaceable as their footage, and it is sitting
  right there in the job as a path this tool has already opened once. Output
  goes to `name-overlay.mp4` beside the video, then `name-overlay 2.mp4` and
  so on, never to a path that already exists, and never to any file the job
  reads. That is checked in three places
  on purpose: `plan.js` picks the name, `engine.cjs` asserts it again before it
  spawns anything, and the CLI refuses outright.
- **An interrupted export never leaves a half file where a good one was.**
  ffmpeg writes to a hidden temporary name in the destination folder,
  `.justoverlay-unfinished-<name>-<pid>-<time>.part.<ext>`, and it is renamed
  into place at the end. A cancelled run, a stop with Ctrl-C and an ordinary
  failure remove it. A run killed outright (power loss, `kill -9`, a crash)
  cannot, and leaves that hidden file beside the video: it is named for what it
  was meant to become, it is safe to delete, and nothing ever sweeps it for you.
- **Nothing is uploaded.** There is no network code in the app at all: no
  telemetry, no crash reporter, no update checker, no account. The only thing
  that can leave this machine is a browser being told to open ponderdev.com,
  from one hardcoded handler that takes no arguments.
- **What the preview says is what the export does.** Both read the same module.
  There is no second implementation to drift.
- GPL v3 or later, like the ffmpeg builds it carries.

## The preview, and what it is honest about

Placing things is inherently visual, so the interface is most of the value here,
and the preview is most of the interface. It is the real video with the layers
sitting on it as ordinary elements, dragged with the pointer.

That means there are two renderers: Chromium draws the preview and ffmpeg makes
the video. The duplication that actually causes bugs is not that, though. It is
two copies of the **arithmetic**, which is what the private app this came from
had, and when the two drifted the preview lied about the export and nobody found
out until the file was finished. So `src/plan.js` holds every piece of it, in one
copy, loaded by the window and by the engine alike:

- where a layer lands, in pixels, at any frame size
- how a drag and a corner resize move it, and what it snaps to
- how opaque it is and how far a slide has displaced it, at any second
- what a tilt does to the box, which is not nothing: the filter that rotates
  grows its output to hold the corners, and the grown box is what lands at the
  layer's position, so the picture inside it shifts. The preview applies exactly
  the same shift, from the same function.

What the preview does not claim is the last mile: scaler quality, compression,
and the exact edge of a rotated picture are ffmpeg's, and the window says so
under the frame. A layer that is not on screen at the current second is not
drawn at all, except for the one being edited, which appears as a dashed ghost,
because you cannot place a thing you cannot see.

## Running it from a checkout

```sh
nvm use                  # Node 22, per .nvmrc. Not optional, see below.
npm ci
npx install-electron     # Electron 43 has no postinstall, see below.
npm run fetch-ffmpeg     # puts ffmpeg and ffprobe in vendor/
npm start
```

Two steps there look redundant and are not, and both were found the hard way:

**`nvm use` matters.** Electron's installer does `require('@electron/get')`,
which is now an ES module, so it needs `require(esm)`. That arrived in Node
22.12. On Node 18 the install fails with `ERR_REQUIRE_ESM` and you get a checkout
that tests fine and cannot open a window.

**`npx install-electron` matters.** Electron 43 dropped its postinstall script:
its published `package.json` has no `scripts` field at all, only a bin named
`install-electron`. So `npm ci` completes in seconds, reports success, and
downloads none of the 295MB binary. Nothing warns you until `npm start` fails.

## The command line

The CLI is a wrapper around the same two modules the window uses, not a second
implementation, so it produces the same output for the same composition.

```sh
justoverlay clip.mp4 --image logo.png --at 0.72,0.06 --size 0.22 --opacity 0.85
```

`--job` matters more here than in the sibling tools. A composition is a list of
layers, each with a position, a size, a window and a way of arriving, which is
awkward in flags and natural as an object. It is the same object the app uses:

```json
{
  "video": "clip.mp4",
  "overlays": [
    { "kind": "shape", "color": "black", "opacity": 0.55,
      "x": 0, "y": 0.82, "w": 1, "h": 0.18 },
    { "kind": "image", "path": "logo.png",
      "x": 0.05, "y": 0.85, "w": 0.12,
      "start": 1, "end": 6, "animIn": "slide", "animOut": "fade" }
  ],
  "output": { "format": "mp4" }
}
```

Bottom of the stack first, last one on top, and anything left out takes its
default, so a layer can be three fields long. A video named on the command line
beats the one in the file, which is how one composition runs against a folder:

```sh
for f in footage/*.mp4; do justoverlay "$f" --job lower-third.json --quiet; done
```

`--job -` reads the composition from standard input instead. Nothing else ever
reads standard input, and nothing ever prompts.

It keeps the command-line contract every Just tool shares, so a script, an
assistant or Just Tool Belt can drive it without reading the help:

- **`--json`** writes results as JSON lines on stdout, one object a line, each
  with a `type`: a `result` for the file written (`input`, `output`, `bytes`,
  the frame size, the length, the number of layers, and any notes), an `error`
  with a `code` and the same sentence a person sees, and always a `done` line
  last. The codes are `usage`, `no-such-file`, `bad-job`, `output-refused`
  (exit 2), `no-ffmpeg`, `unreadable`, `not-a-video`, `failed` (exit 1) and
  `stopped` (129, 130 or 143); `--describe` lists them as `errorCodes`. With `--progress`, progress arrives on stderr as JSON lines too.
  Without `--json`, the path written goes to stdout so it pipes, and the rest
  goes to stderr for a person.
- **`--describe`** prints what the command line accepts as JSON, built from
  the same table as `--help`.
- **`--dry-run`** measures the files, prints the layer table and a fair copy of
  the ffmpeg command, and writes nothing. It is a copy and not a transcript: a
  real run writes to a hidden temporary file beside the output first, and the
  quoting is for a POSIX shell, so it will not paste into PowerShell or cmd.
  With `--json`, that plan is the result.
- **`--lossless`** writes an intermediate for another tool to work on rather
  than a file to deliver: x264 at quantiser 0, in the same container, with the
  sound copied as always. It is far bigger, and some players will not open it.
- **`--quiet`** leaves only errors on stderr. There is no `-q`.
- **`-o -`** is refused: an mp4, a mov or an mkv is finished off at the end, so
  it has to be a file before anything can read it.
- **Exit status** is 0 done, 1 failed, 2 for a usage problem (a bad option, a
  bad composition, a missing file, an output it will not write to, with nothing
  started), and 129, 130 or 143 when a signal stopped it, with the part file
  removed.

`justoverlay --help` on the copy you actually have is the list that counts.

**The video underneath has to be a video.** A picture there is refused with a
sentence saying so, because a still has no length for a layer to be timed
against; pictures go on top, with `--image`. A JPEG, a PNG or a sound file
(with or without cover art) there is refused the same way. A file of the wrong
kind for its flag (`--image` given a video, `--video` given a picture) is
refused too, and so is `-o` with an ending other than `.mp4`, `.mov` or
`.mkv`. A layer picture can be anything
the bundled ffmpeg decodes: PNG (with its transparency), JPEG, WebP, GIF, BMP,
TIFF and AVIF are the ones the window offers, and the bundled macOS build was
checked with TIFF and AVIF; a build of ffmpeg without a decoder for one refuses
that file by name. A file it
cannot read is refused by name before anything is encoded.

Unlike the desktop app, the CLI does not have to carry its own encoder:
`src/binaries.cjs` uses a bundled binary if one is beside it (run from inside
the app, that is the app's own) and otherwise
whatever `ffmpeg` and `ffprobe` are on your PATH, which on Linux is one package
away (`pacman -S ffmpeg`, `apt install ffmpeg`). The app is the opposite and
bundles its own, because somebody downloading a finished app should not then be
told to install a video encoder.

### For Claude and other assistants

The package carries an agent skill, `agents/skills/justoverlay/SKILL.md`, that
tells an AI assistant when to reach for Just Overlay and how to drive it.
Installing the command line with `npm install -g` links it in for the
assistants set up on the machine: into Claude Code's skills folder
(`~/.claude/skills/justoverlay`, or under `$CLAUDE_CONFIG_DIR`), and into
`~/.agents/skills/justoverlay`, the shared folder that Codex, Gemini CLI, Copilot,
Cursor, OpenCode, Amp and Goose read. Updating the package updates the skill
with it. It never replaces a folder or a link that is already there, and
`npm install -g --ignore-scripts` skips it. After uninstalling, remove the
leftover links with `rm ~/.claude/skills/justoverlay ~/.agents/skills/justoverlay`.

## How it is put together

Four layers, and the split is the reason any of it is testable:

- **`src/plan.js` decides.** Where a layer sits, how big it is, when it is on
  screen, how it arrives and leaves, which layer is on top of which, and which
  file it is safe to write to. Pure functions over plain objects: no ffmpeg, no
  filesystem, no Electron, no DOM, and no `require` at all. It loads as a
  CommonJS module in node and as a plain `<script>` in the renderer, so the
  window and the export path share one copy of the arithmetic.
- **`src/engine.cjs` does the work.** Turns a composition into one ffmpeg run.
  `buildComposite()` is pure and returns the exact argument list, which is what
  the golden tests pin down; `probe()` and `composite()` are the parts that touch
  the disk. It knows nothing about Electron, so it runs from a plain node script,
  which is the only reason a CLI is cheap.
- **`src/main.cjs` wires.** The window, the dialogs, the IPC, and handing the
  engine its binary paths. The page is shown local files through a custom scheme
  with a realpath allowlist, so it can see the video and the assets that were
  actually chosen and nothing else.
- **`src/renderer/` shows.** The frame, the layers on it, the list and the
  controls. It has no arithmetic of its own.

## ffmpeg

`vendor/` is not in git: the binaries are large, they are not ours to
redistribute through our own history, and they move on someone else's schedule.
`npm run fetch-ffmpeg` pulls them, `--all` gets every build a release needs, and
`--verify` re-checks what is already there without downloading anything.

Any GPL build with libx264 works. If a host moves, drop the binaries in by hand
as `ffmpeg-darwin-arm64`, `ffprobe-linux-x64` and so on, or with `.exe` on
Windows. The names carry the platform as well as the arch because Linux and
macOS both call themselves x64.

**Every build is asked how it was made before it is allowed to stay.** ffmpeg
embeds its configure line, so the script reads it and refuses anything built
`--enable-nonfree`, anything missing `--enable-gpl`, and any ffmpeg without
libx264. A nonfree build reports itself as "nonfree and unredistributable" and
may not be shipped by anybody. The private app this was carved out of shipped one
for its entire life because nothing ever looked, which is exactly why this looks
every time.

## Licences

Built with kit 1.2.0, the parts every Just tool shares (the start screen, the
studio layout, the run, the footer, the folder intake), from PonderDev's shared kit. The app's licences page and `justoverlay --describe` (`"kit"`) say
the same.

GPL-3.0-or-later, like the ffmpeg builds it carries. `THIRD-PARTY-NOTICES.md`
names every bundled component, its licence, where its source is, and how the
terms are met point by point. `licenses/` holds the full texts, fetched from the
licensors rather than retyped. Both are readable from inside the app under
**Licences and credits** in the footer.

`npm run licences` regenerates that screen from those two, and the dist scripts
run it first, so a credits screen that has drifted from what is bundled cannot
ship.

## Tests

```sh
npm test                 # the decisions, the filter graph, the promise, the CLI
npm run test:window      # the window boots offscreen and renders
npm run test:all         # both
```

- `plan.test.cjs` covers the decisions: geometry, timing, snapping, the caps.
- `engine.test.cjs` pins the exact ffmpeg arguments a composition produces,
  character for character, because a wrong filter does not throw. It produces a
  video with the logo an inch too far left.
- `safety.test.cjs` covers the one thing that cannot be undone, and it drives
  the whole list of files a job reads rather than just the video.
- `cli.test.cjs` runs the command line as a real process and reads what came
  back.
- `contract.test.cjs` holds the command line to the contract every Just tool
  shares, and then composites a real generated video with a picture, a clip
  and a shape on it, through real ffmpeg, and checks every file it read came
  back byte for byte identical. It also stops an encode with a signal and
  checks no part file is left. The parts that need ffmpeg skip when there is
  none.
- `window.test.cjs` boots the real window offscreen and checks the policy, the
  preload bridge, the palette, the footer, and that the media scheme refuses a
  file nobody chose.

## Still to do

- real Windows and Linux hardware to try the packaged builds on
- the site page and the download links

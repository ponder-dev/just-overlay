---
name: justoverlay
description: Put things on top of a video with Just Overlay (`justoverlay`), PonderDev's free command line and app. Use when the user wants to add a logo, watermark, signature, photo or picture-in-picture clip to a video, put a colored bar or box behind something (a lower third), make an overlay fade or slide in and out, or show it only for part of the video: "put my logo in the corner", "watermark this video", "add a black bar along the bottom", "picture in picture", "show this image from 0:05 to 0:10". Runs entirely on the user's machine. Covers checking it's installed, building the command or a composition file, reading its JSON result, and reporting back. Not for words on a video: that's Just Caption.
---

# Putting things on a video with Just Overlay

**Just Overlay** (`justoverlay`) lays pictures, clips and solid shapes over a
video, places and times each one, fades or slides it in and out, and writes a
new file, on the user's own machine. It is PonderDev's free tool, source
`ponder-dev/just-overlay`. Use it
instead of a hand-built ffmpeg filter graph: positions are fractions of the
frame, so one setup works at any resolution, and it never writes over a file.

## Is it installed?

    command -v justoverlay && justoverlay --version

If not, the command line installs with `npm install -g @ponderdev/justoverlay`
(Node 22 or newer). That install uses `ffmpeg` and `ffprobe` from the PATH, so
check `command -v ffmpeg ffprobe` too; if they're missing, say so and suggest
the system's package manager (`brew install ffmpeg`, `apt install ffmpeg`,
`winget install Gyan.FFmpeg`). The desktop app carries its own ffmpeg, but
there is no download for it yet, so don't point the user at one. Ask before
installing anything.

`justoverlay --help` and `justoverlay --describe` only print, so they're safe
to run to check a flag. `--describe` is the full, current list as JSON.

## Build the command

Layers stack in the order they're named: the last one named is on top. Every
option under a layer describes the layer it follows, so each layer's options
come straight after it.

    justoverlay clip.mp4 --image logo.png --at 0.72,0.06 --size 0.22 --opacity 0.85 --json
    justoverlay clip.mp4 --image logo.png --from 0:05 --until 0:10 --arrive fade --depart fade --json
    justoverlay clip.mp4 --shape --color black --opacity 0.55 --at 0,0.82 --size 1,0.18 \
      --image logo.png --at 0.05,0.85 --size 0.12 --arrive slide --slide-from left --json
    justoverlay clip.mp4 --video other.mp4 --at 0.65,0.65 --size 0.3 -o pip.mp4 --json

- **Layers:** `--image file` (PNG with transparency, JPEG, WebP, GIF, TIFF,
  AVIF and the rest ffmpeg reads), `--video file` (its own sound is never
  used), `--shape` (a solid block; `--color` takes a name like `black` or a hex
  value, `--outline px` makes it hollow).
- **`--at x,y`** is the layer's top left corner as fractions of the frame: 0,0
  top left, 1,1 bottom right. **`--size w`** is its width as a fraction of the
  frame width; a picture or clip keeps its own proportions, a shape takes
  `w,h`. For a corner logo, `--size 0.15` to `0.25` and an `--at` that leaves
  a small margin (0.03 to 0.05) usually look right.
- **`--from` / `--until`** (seconds, `mm:ss` or `hh:mm:ss`) set when it shows;
  left off, it's there for the whole video.
- **`--arrive` / `--depart none|fade|slide`**, with **`--slide-from
  below|above|left|right`**. `--opacity 0..1`. `--rotate deg` tilts a picture
  or clip, not a shape.
- **`--to x,y,w,h`** moves a shape across its time on screen. It's costly
  (each step is a filter node) and capped, so use it for an accent, not for
  everything.
- **`-o path`** writes somewhere else; `--format mp4|mov|mkv` picks the
  container. By default it's `name-overlay.mp4` beside the video, then
  `name-overlay 2.mp4` and so on. It refuses to write over any existing file
  or any file it's reading, and it can't write to stdout.
- **`--dry-run`** measures the files, prints the layers in pixels and a fair
  copy of the ffmpeg command (POSIX quoting, and the real run writes to a
  temporary name first), and writes nothing. Use it to check a busy
  composition.
- **`--lossless`** is only for handing the result to another tool in a chain
  (much bigger, some players won't open it). Don't use it for a file the user
  will watch or send.

More than two or three layers read better as a composition file, the same
object the app uses. Layers go bottom of the stack first; anything left out
takes its default. Relative paths are read from the folder you run it in.

    justoverlay clip.mp4 --job composition.json --json
    echo '{"overlays":[{"kind":"image","path":"logo.png","x":0.05,"y":0.05,"w":0.2,"start":0,"end":8,"animIn":"fade","animOut":"fade"}]}' | justoverlay clip.mp4 --job - --json

A video named on the command line beats the one in the file, so one
composition runs over a folder:
`for f in footage/*.mp4; do justoverlay "$f" --job lower-third.json --quiet; done`.

What it doesn't do, on purpose: text (words on a video are Just Caption's job,
`justcaption`), blend modes beyond opacity, keyframes, masks, motion tracking
or green screen. The video underneath must be a video, not a still. The sound
under the video is copied across untouched.

## Read the result

With `--json`, stdout is JSON lines: one `result` line (or an `error` line),
then a `done` line. The result carries `output` (the file written), `bytes`,
`width`, `height`, `durationSec`, `layers` (how many) and `notes`, such as a
layer that sits entirely outside the frame and so won't appear. Without
`--json`, stdout is just the output path, so it pipes into the next tool.
`--progress` with `--json` puts progress on stderr as JSON lines.

On an error line, `code` says which: `usage`, `no-such-file`, `bad-job`,
`output-refused` (all exit 2), `no-ffmpeg`, `unreadable`, `not-a-video`,
`failed` (exit 1), `stopped` (129, 130 or 143). `justoverlay --describe` lists
them.

Exit codes: 0 done; 2 a usage problem and nothing was started (a bad option, a
bad composition, a missing file, an output it won't write to); 1 it failed
(not a video underneath, a file ffmpeg can't read, an encode error) and left
nothing behind; 129, 130 or 143 stopped by a signal, with the part file
deleted. On a 2, read the message, fix the command and run it again; don't
retry a 1 unchanged.

Encoding uses every CPU core for a while on a long video; on a shared machine
`nice -n 19 justoverlay ...` keeps it polite.

## Report back

Give the output path in full and its size, say where each layer sits and when
it shows, in plain words ("logo top right, the whole video, at 85%"), and pass
on anything in `notes`. The video and the layers are only ever read, and
nothing is uploaded: Just Overlay makes no network connection. Don't send or
upload the result yourself unless the user asks.

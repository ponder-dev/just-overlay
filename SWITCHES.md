# Just Overlay: switches

## The dependency update

**Question:** do we take the clean dependency update (Electron 43.3.0 to 43.8.13,
electron-builder 26.15.3 to 26.18.0, and the packages beneath them)?

**Options:** take it (default), or leave it out.

**Default:** take it. The tool rehearsed green on Mac, Windows and Linux before
the update, and again after (see the build-out report). It is security and fix
releases within the same major, with no change to anything the tool calls.

**How to flip it:** the update is one commit that touches only `package.json` and
`package-lock.json` ("take the clean dependency update"). To leave it out, drop
that commit (or revert it) and run `npm ci` and `npx install-electron` again.
Nothing else depends on it.

**Tests that cover each side:** the same suites run on either side: `npm test` and
`npm run test:window`, and the three-platform rehearsal. Both sides were run green.

// Generates build/icon.svg.
//
// The subject is a screen with two things lying on top of it, one overhanging
// the corner, which is the whole of what this tool does: something underneath,
// something laid on it, placed where you put it.
//
// Why not something more literal. The obvious drawing for compositing is a
// stack of translucent sheets, and every one of them turns to a grey smear at
// 16 pixels because translucency is contrast thrown away. The second obvious
// one is two identical offset rectangles, which is already the copy glyph in
// every operating system, and the tool sheet is explicit that a shape which
// already means something will keep meaning it. So: one big dark object, two
// small bright ones, three different values, and a tilt on the front tile that
// nothing else in this family has in its silhouette.
//
// The rules it is drawn to:
//
//   * the house gradient, character for character, on a superellipse of
//     exponent 5 drawn at 824 inside a 1024 canvas. Not a rounded rectangle:
//     a circular-arc corner reads as subtly wrong next to real Mac icons and
//     nobody can say why. Not 1024 either, or it looks oversized in the Dock.
//   * an object with weight, in more than one color, with a direction of
//     light. The panel is slate because a screen is genuinely a dark object;
//     everything on it is paper and the warm accent.
//   * three or four fat shapes, because it has to survive 16 pixels in a
//     Finder list. Detail that only works at 1024 is detail that is lying.
//
// Generated from code rather than kept as SVG so the tile geometry, the
// gradient and every part of the subject are parameters rather than numbers
// buried in a path string.
//
//   node scripts/make-icon.mjs && electron scripts/icons.cjs && ./scripts/make-icns.sh

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const CANVAS = 1024;
const ART = 824;
const N = 5;

/*
 * The house gradient, shared with the PonderDev mark and with every other tool
 * icon. It is the one thing that makes a row of these read as a set rather
 * than as four apps that happen to be purple, so it is copied character for
 * character from the tool sheet and is not to be nudged.
 */
const GRADIENT = { from: '#6d8bff', to: '#8a5cf6' };

/*
 * How much of the tile the subject takes, on its longest side.
 *
 * Measured against the siblings rather than chosen: Just JPEG's card spans
 * about 60 percent of its tile, Just Fits' press about 68, Just Cut's board
 * about 63. Anything more and the blue margin closes up at 16 pixels and the
 * silhouette loses its outline, which is exactly what happened to Just Cut's
 * first pass.
 */
const SUBJECT = 0.62;

/*
 * The subject, drawn in a unit square and fitted onto the tile afterwards.
 *
 * Laying it out this way rather than in tile pixels means the numbers below
 * can be read as proportions, and it means the fitting is done by measuring
 * what was actually drawn, including the tilted corners, rather than by
 * nudging a translate until it looks centred. Just Cut carries an
 * eleven-pixel hand nudge for exactly that reason and it is the sort of number
 * nobody can check.
 */

// Underneath: the screen. Wide rather than square, because a 16:10 block reads
// as a screen where a square reads as a box.
const PANEL = { x: 0, y: 0.10, w: 0.80, h: 0.54, r: 0.05 };

/*
 * The lit top edge, at 18 percent white, fading out over the depth below.
 *
 * A flat band of it was the first attempt on Just Cut and it read as a paler
 * lid bolted onto the object, because a hard bottom line is a thing light does
 * not have. Fading it keeps the prescribed 18 at the lip, where the eye reads
 * the edge, and lets it go.
 */
const LIT = { depth: 0.045, color: '#ffffff', opacity: 0.18 };

/*
 * The two things lying on it, and why they are on opposite corners.
 *
 * The first pass had them overlapping each other in one corner. At 16 pixels
 * the paper one stopped being an object and became a grey smear against the
 * warm one, which is the failure the tool sheet describes and the reason it
 * says to look at 16 rather than to shrink the big one and assume. Moved onto
 * two corners they are two chips with clear blue and clear slate between them,
 * and each survives being four pixels across.
 *
 * Both are tilted, in opposite directions, because a thing placed by hand is
 * the thing this tool is for and a perfectly square one reads as a diagram.
 * Both hang off the edge, because half off the frame is a real composition and
 * this app allows it.
 */
const PAPER = { x: 0.50, y: 0.01, w: 0.30, h: 0.22, r: 0.04, fill: '#f4f4f8', tilt: -7 };
const ACCENT = { x: 0.44, y: 0.45, w: 0.44, h: 0.30, r: 0.05, fill: '#ffd93d', tilt: 9 };

/*
 * The shadow under the two tiles.
 *
 * Only they cast one. The panel lies flat on the tile and a shadow under it as
 * well would fill the blue margin, which is the mistake Just Cut had to undo:
 * at 16 pixels a shadow wider than the margin eats exactly the definition the
 * margin was bought to give. This one is small and sits under the objects that
 * are genuinely lifted off the panel.
 */
const SHADOW = { dy: 0.022, blur: 0.019, color: '#140d38', opacity: 0.34 };

/** The four corners of a rectangle, after its own tilt. */
function corners(r) {
  const box = [[r.x, r.y], [r.x + r.w, r.y], [r.x + r.w, r.y + r.h], [r.x, r.y + r.h]];
  if (!r.tilt) return box;
  const rad = (r.tilt * Math.PI) / 180;
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return box.map(([x, y]) => [
    cx + (x - cx) * cos - (y - cy) * sin,
    cy + (x - cx) * sin + (y - cy) * cos,
  ]);
}

/*
 * What was actually drawn, so the fitting is a measurement rather than a
 * guess. The shadow is deliberately not in it: it is a soft edge with no
 * silhouette, and including it would shrink the artwork to make room for
 * something nobody can see the boundary of.
 */
const points = [PANEL, PAPER, ACCENT].flatMap(corners);
const bounds = {
  left: Math.min(...points.map((p) => p[0])),
  right: Math.max(...points.map((p) => p[0])),
  top: Math.min(...points.map((p) => p[1])),
  bottom: Math.max(...points.map((p) => p[1])),
};
const SCALE = (ART * SUBJECT) / Math.max(bounds.right - bounds.left, bounds.bottom - bounds.top);
const originX = CANVAS / 2 - ((bounds.left + bounds.right) / 2) * SCALE;
const originY = CANVAS / 2 - ((bounds.top + bounds.bottom) / 2) * SCALE;

/** Superellipse |x/a|^n + |y/b|^n = 1, sampled densely enough to look smooth. */
function squirclePath(cx, cy, radius, exponent, steps = 720) {
  const points = [];
  for (let i = 0; i < steps; i++) {
    const t = (i / steps) * 2 * Math.PI;
    const cos = Math.cos(t);
    const sin = Math.sin(t);
    const x = cx + radius * Math.sign(cos) * Math.abs(cos) ** (2 / exponent);
    const y = cy + radius * Math.sign(sin) * Math.abs(sin) ** (2 / exponent);
    points.push(`${x.toFixed(2)},${y.toFixed(2)}`);
  }
  return `M${points.join('L')}Z`;
}

const rect = (r, extra = '') =>
  `<rect x="${r.x}" y="${r.y}" width="${r.w}" height="${r.h}" rx="${r.r}"${extra}/>`;

const band = (r, fill) =>
  `<rect x="${r.x}" y="${r.y}" width="${r.w}" height="${LIT.depth}" fill="${fill}"/>`;

const spin = (r) => `rotate(${r.tilt} ${r.x + r.w / 2} ${r.y + r.h / 2})`;

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS}" height="${CANVAS}" viewBox="0 0 ${CANVAS} ${CANVAS}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0.35" y2="1">
      <stop offset="0" stop-color="${GRADIENT.from}"/>
      <stop offset="1" stop-color="${GRADIENT.to}"/>
    </linearGradient>
    <!-- The panel is the only genuinely dark object here, so it gets a
         gradient of its own and a direction of light, rather than reading as a
         hole cut in the tile. -->
    <linearGradient id="panel" x1="0" y1="0" x2="0.3" y2="1">
      <stop offset="0" stop-color="#3a3a47"/>
      <stop offset="1" stop-color="#1b1b24"/>
    </linearGradient>
    <linearGradient id="lit" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${LIT.color}" stop-opacity="${LIT.opacity}"/>
      <stop offset="1" stop-color="${LIT.color}" stop-opacity="0"/>
    </linearGradient>
    <!-- The same lit edge on the accent tile, so the two lifted objects agree
         about where the light is coming from. -->
    <linearGradient id="litWarm" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.42"/>
      <stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
    </linearGradient>
    <!-- A lit edge on the paper too, weaker, because a bright object picks up
         less of a highlight than a dark one does. -->
    <linearGradient id="litPaper" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.5"/>
      <stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
    </linearGradient>
    <filter id="drop" x="-30%" y="-30%" width="170%" height="170%">
      <feDropShadow dx="0" dy="${SHADOW.dy}" stdDeviation="${SHADOW.blur}" flood-color="${SHADOW.color}" flood-opacity="${SHADOW.opacity}"/>
    </filter>
    <!-- Keeps the lit edges inside their own rounded corners. The clips live
         inside the scaled group with the shapes they clip, so they are in the
         same coordinates and the two cannot drift apart. -->
    <clipPath id="panelClip" clipPathUnits="userSpaceOnUse">${rect(PANEL)}</clipPath>
    <clipPath id="paperClip" clipPathUnits="userSpaceOnUse">${rect(PAPER)}</clipPath>
    <clipPath id="accentClip" clipPathUnits="userSpaceOnUse">${rect(ACCENT)}</clipPath>
  </defs>

  <path d="${squirclePath(CANVAS / 2, CANVAS / 2, ART / 2, N)}" fill="url(#bg)"/>

  <!-- One transform, from the unit square the subject was drawn in onto the
       tile, worked out by measuring the artwork rather than by nudging. -->
  <g transform="translate(${originX.toFixed(3)} ${originY.toFixed(3)}) scale(${SCALE.toFixed(3)})">

    <!-- Underneath. -->
    ${rect(PANEL, ' fill="url(#panel)"')}
    <g clip-path="url(#panelClip)">${band(PANEL, 'url(#lit)')}</g>

    <!-- Laid on it. Paper on the top corner, the warm one on the bottom, so
         neither is ever reading against the other. -->
    <g filter="url(#drop)" transform="${spin(PAPER)}">
      ${rect(PAPER, ` fill="${PAPER.fill}"`)}
      <g clip-path="url(#paperClip)">${band(PAPER, 'url(#litPaper)')}</g>
    </g>

    <g filter="url(#drop)" transform="${spin(ACCENT)}">
      ${rect(ACCENT, ` fill="${ACCENT.fill}"`)}
      <g clip-path="url(#accentClip)">${band(ACCENT, 'url(#litWarm)')}</g>
    </g>

  </g>
</svg>
`;

await fs.mkdir(path.join(root, 'build'), { recursive: true });
await fs.writeFile(path.join(root, 'build/icon.svg'), svg);
console.log('build/icon.svg written');

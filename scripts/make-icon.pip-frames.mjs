/*
 * Just Overlay's icon: a panel slapped onto a strip of film.
 *
 * Round 1 was things arranged on a panel, which describes forty tools. Round 2
 * was picture in picture, two grey rectangles, which was closer but still a
 * diagram and still a cousin of Just Caption's dark rectangle. Neither said
 * what was underneath.
 *
 * Film fixes the noun and the rest is one relationship: the panel overhangs the
 * strip on two sides and sits at an angle to it. The angle is the load bearing
 * part. Two axis aligned rectangles are a layout. One rectangle skewed across
 * another has been put there by somebody, which is exactly the verb.
 *
 * Yellow, so the two never merge. A grey panel on dark film would be one lumpy
 * shape by 32, which is how round 2 failed.
 *
 * The film part is fixed by the tool sheet and is byte identical in Just Cut
 * and Just Color. 724 wide carries 7 sprockets a side and 7 frames on the same
 * pitch; a longer strip carries more of them, never wider ones. Frames were
 * added on 2026-08-28: a strip with only sprockets is a perforated bar.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, '..', 'build', 'icon.svg');

const CANVAS = 1024;
const ART = 824;          // filling the canvas makes it look oversized in the Dock
const N = 5;              // about what macOS uses; a circular arc reads as wrong
const GRADIENT = { from: '#6d8bff', to: '#8a5cf6' };

function squirclePath(cx, cy, radius, exponent, steps = 720) {
  const pts = [];
  for (let i = 0; i < steps; i++) {
    const t = (i / steps) * 2 * Math.PI;
    const c = Math.cos(t), s = Math.sin(t);
    const x = cx + radius * Math.sign(c) * Math.abs(c) ** (2 / exponent);
    const y = cy + radius * Math.sign(s) * Math.abs(s) ** (2 / exponent);
    pts.push(`${x.toFixed(2)},${y.toFixed(2)}`);
  }
  return 'M' + pts.join('L') + 'Z';
}

// The shared film part. Fixed rendering, free composition.
//
// Revised 2026-08-28: the sprockets were too small and there were too many of
// them, so a strip read as a dotted bar rather than as film. Pitch went from 93
// to 200 and the perforation from 34 to 52, which is one sprocket per frame
// centred on it. On a 620 strip that is three frames and three sprockets a side
// instead of six and six. At 32 pixels a 178 unit frame is 5.6 px and a 52 unit
// sprocket is 1.6 px, where the old 34 unit one was 1.1 and mushed.
const FILM = {
  r: 26, perf: 52, step: 200, inset: 26, hole: 10, sheen: 14,
  gutter: 14,        // between a sprocket row and the frame band
  gap: 22,           // between one frame and the next
  base: '#565a6d',   // ungraded frame grey, shared across the video tools
};

// grid: frames and sprockets can be laid out relative to the strip, or pinned
// to an absolute x so that two pieces of one cut strip stay in register. Just
// Cut needs the second: its middle frame is severed, and half a frame has to
// line up with the other half across the gap.
function lattice(x, y, w, h, origin, vertical) {
  const along = vertical ? h : w;
  const from = vertical ? y : x;
  if (origin === null) {
    const count = Math.floor(along / FILM.step);
    const start = from + (along - count * FILM.step) / 2;
    return Array.from({ length: count }, (_, i) => start + i * FILM.step);
  }
  const first = Math.floor((from - origin) / FILM.step) - 1;
  const cells = [];
  for (let k = first; k <= first + Math.ceil(along / FILM.step) + 2; k++) {
    const at = origin + k * FILM.step;
    if (at + FILM.step > from && at < from + along) cells.push(at);
  }
  return cells;
}

function strip(x, y, w, h, opts = {}) {
  const { vertical = false, edges = 'both', frameFill = FILM.base,
          frameOrigin = null, id = 's' } = opts;
  const cells = lattice(x, y, w, h, frameOrigin, vertical);
  const lane = FILM.inset + FILM.perf + FILM.gutter;
  const clip = `clip${id}`;
  let perfs = '', band = '';

  for (const at of cells) {
    const mid = at + FILM.step / 2;
    const fo = at + FILM.gap / 2, fs = FILM.step - FILM.gap;
    if (vertical) {
      const bx = x + lane;
      const bw = (edges === 'both' ? x + w - lane : x + w - FILM.gutter) - bx;
      perfs += hole(x + FILM.inset, mid - FILM.perf / 2)
             + (edges === 'both' ? hole(x + w - FILM.inset - FILM.perf, mid - FILM.perf / 2) : '');
      if (frameFill) band += frame(bx, fo, bw, fs, frameFill);
    } else {
      const by = y + lane;
      const bh = (edges === 'both' ? y + h - lane : y + h - FILM.gutter) - by;
      perfs += hole(mid - FILM.perf / 2, y + FILM.inset)
             + (edges === 'both' ? hole(mid - FILM.perf / 2, y + h - FILM.inset - FILM.perf) : '');
      if (frameFill) band += frame(fo, by, fs, bh, frameFill);
    }
  }
  // Everything on the lattice is clipped to the strip, so a frame or a sprocket
  // that straddles a cut is severed rather than hanging in the air.
  return `<defs><clipPath id="${clip}">`
       + `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${FILM.r}"/></clipPath></defs>`
       + `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${FILM.r}" fill="url(#film)"/>`
       + `<g clip-path="url(#${clip})">${band}`
       + `<rect x="${x}" y="${y}" width="${w}" height="${FILM.sheen}" rx="${FILM.sheen / 2}" fill="#ffffff" opacity="0.18"/>`
       + `${perfs}</g>`;
}

function hole(x, y) {
  return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${FILM.perf}" height="${FILM.perf}" `
       + `rx="${FILM.hole}" fill="#eef0f6" opacity="0.95"/>`;
}
function frame(x, y, w, h, fill) {
  return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" `
       + `height="${h.toFixed(1)}" rx="8" fill="${fill}"/>`;
}

const STRIP = { x: 140, y: 300, w: 724, h: 280 };
// Overhangs the strip below and to the right. Less than about 70 and it stops
// reading as on top and starts reading as tucked into a corner.
const PANEL = { x: 486, y: 452, w: 372, h: 250, r: 30, angle: 9 };
const cx = PANEL.x + PANEL.w / 2, cy = PANEL.y + PANEL.h / 2;

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS}" height="${CANVAS}" viewBox="0 0 ${CANVAS} ${CANVAS}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0.35" y2="1">
      <stop offset="0" stop-color="${GRADIENT.from}"/><stop offset="1" stop-color="${GRADIENT.to}"/>
    </linearGradient>
    <linearGradient id="film" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#3b3b47"/><stop offset="1" stop-color="#1b1b23"/>
    </linearGradient>
    <linearGradient id="panel" x1="0" y1="0" x2="0.2" y2="1">
      <stop offset="0" stop-color="#ffe066"/><stop offset="1" stop-color="#ffd93d"/>
    </linearGradient>
    <filter id="drop" x="-30%" y="-30%" width="160%" height="160%">
      <feDropShadow dx="0" dy="12" stdDeviation="15" flood-color="#0b0910" flood-opacity="0.30"/>
    </filter>
    <filter id="lift" x="-40%" y="-40%" width="180%" height="180%">
      <feDropShadow dx="0" dy="18" stdDeviation="20" flood-color="#0b0910" flood-opacity="0.45"/>
    </filter>
  </defs>

  <path d="${squirclePath(CANVAS / 2, CANVAS / 2, ART / 2, N)}" fill="url(#bg)"/>

  <g filter="url(#drop)">
    ${strip(STRIP.x, STRIP.y, STRIP.w, STRIP.h, { id: 'o' })}
  </g>

  <g filter="url(#lift)" transform="rotate(${PANEL.angle} ${cx} ${cy})">
    <rect x="${PANEL.x}" y="${PANEL.y}" width="${PANEL.w}" height="${PANEL.h}" rx="${PANEL.r}" fill="url(#panel)"/>
    <rect x="${PANEL.x}" y="${PANEL.y}" width="${PANEL.w}" height="${PANEL.r}" rx="${PANEL.r / 2}" fill="#ffffff" opacity="0.18"/>
  </g>
</svg>
`;

fs.writeFileSync(out, svg);
console.log(`build/icon.svg written, tile ${ART} inside ${CANVAS}, exponent ${N}`);

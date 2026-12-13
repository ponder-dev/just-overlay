/*
 * Just Overlay's icon: a picture in a picture.
 *
 * Round 1 was rejected as unreadable, and the criticism was right. It drew
 * things arranged on a panel, which describes about forty tools and names none
 * of them. The old generator is kept beside this one as make-icon.round1.mjs
 * and nothing builds from it.
 *
 * The fix is to draw the relationship rather than the objects. This tool's one
 * job is putting something on top of a video, so the mark is a bright block
 * sitting on a dark frame and breaking out past its corner. Breaking the edge
 * is the whole point: two boxes side by side are two files, and a box that
 * overhangs another box is a box that is on top of it.
 *
 * The overlay is the yellow so that the two shapes never merge at small sizes.
 * A grey block on a dark frame would be one lumpy rectangle by 32.
 *
 * It has to stay distinct from Just Caption, which is the other dark frame in
 * the family. Caption puts two centred bars along the bottom edge; this puts
 * one block off the bottom right corner. Different position, different count.
 *
 * The tile is the house superellipse, exponent 5, drawn at 824 inside 1024, and
 * its path is byte identical to the other tools' because that is the only
 * family check worth trusting.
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

const BACK = { x: 150, y: 252, w: 620, h: 372, r: 40 };
// Overhangs BACK by 106 to the right and 116 below. Less than about 70 and it
// stops reading as on top and starts reading as tucked into the corner.
const FRONT = { x: 486, y: 490, w: 390, h: 250, r: 34 };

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

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS}" height="${CANVAS}" viewBox="0 0 ${CANVAS} ${CANVAS}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0.35" y2="1">
      <stop offset="0" stop-color="${GRADIENT.from}"/>
      <stop offset="1" stop-color="${GRADIENT.to}"/>
    </linearGradient>
    <linearGradient id="frame" x1="0" y1="0" x2="0.2" y2="1">
      <stop offset="0" stop-color="#3a3a47"/>
      <stop offset="1" stop-color="#1b1b24"/>
    </linearGradient>
    <linearGradient id="plate" x1="0" y1="0" x2="0.2" y2="1">
      <stop offset="0" stop-color="#ffe066"/>
      <stop offset="1" stop-color="#ffd93d"/>
    </linearGradient>
    <filter id="drop" x="-30%" y="-30%" width="160%" height="160%">
      <feDropShadow dx="0" dy="12" stdDeviation="15" flood-color="#0b0910" flood-opacity="0.30"/>
    </filter>
    <filter id="lift" x="-40%" y="-40%" width="180%" height="180%">
      <feDropShadow dx="0" dy="16" stdDeviation="18" flood-color="#0b0910" flood-opacity="0.42"/>
    </filter>
  </defs>

  <path d="${squirclePath(CANVAS / 2, CANVAS / 2, ART / 2, N)}" fill="url(#bg)"/>

  <g filter="url(#drop)">
    <rect x="${BACK.x}" y="${BACK.y}" width="${BACK.w}" height="${BACK.h}" rx="${BACK.r}" fill="url(#frame)"/>
    <rect x="${BACK.x}" y="${BACK.y}" width="${BACK.w}" height="${BACK.r * 2}" rx="${BACK.r}"
          fill="#ffffff" opacity="0.10"/>
  </g>

  <g filter="url(#lift)">
    <rect x="${FRONT.x}" y="${FRONT.y}" width="${FRONT.w}" height="${FRONT.h}" rx="${FRONT.r}" fill="url(#plate)"/>
    <rect x="${FRONT.x}" y="${FRONT.y}" width="${FRONT.w}" height="${FRONT.r}" rx="${FRONT.r / 2}"
          fill="#ffffff" opacity="0.34"/>
  </g>
</svg>
`;

fs.writeFileSync(out, svg);
console.log(`build/icon.svg written, tile ${ART} inside ${CANVAS}, exponent ${N}`);

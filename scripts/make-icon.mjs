/*
 * Just Overlay's icon: a panel slapped onto a strip of film, seen close.
 *
 * Round 5. Round 4 used Just Color's film at its own pitch, and it was wrong
 * here for a reason worth writing down: Just Color looks at a STACK, so its
 * film is seen from far enough away to read three strips at once. Just Overlay
 * has one strip and a thing sitting on it, and at that same pitch the strip
 * became a small busy band with six frames in it. The panel then had nothing
 * sensibly sized to sit against and looked arbitrary.
 *
 * So this stands close: pitch 340 against Just Color's 180. One whole frame in
 * the middle and a quarter frame running off each end, which is what a strip
 * looks like when you are near it. The panel is about one frame across, so the
 * two objects are in a stated relationship instead of an accidental one.
 *
 * That is possible because the shared film part is proportions rather than
 * sizes. Same stock, different distance. The fractions are exact at 180 and
 * Just Color renders identically to the pixel after they were made ratios.
 *
 * The angle is the load bearing part of the composition. Two axis aligned
 * rectangles are a layout. One rectangle skewed across another has been put
 * there by somebody, which is exactly the verb.
 *
 * Centring is measured, not eyeballed, and the obvious two answers are both
 * wrong, and they cannot both be satisfied. Centring the pair's bounding box
 * puts the film 50 left of the tile centre while the composition still leans 21
 * RIGHT, because the bright panel outweighs the dark film per unit area.
 * Centring the film moves the weight to +43. Measured, both ways:
 *
 *     box centred   film centre 462   optical centre 533
 *     film centred  film centre 512   optical centre 555
 *
 * The film is centred on 512 both ways, and the panel was SHRUNK rather than
 * the film being moved off centre to accommodate it. That order matters. The
 * film is the bottom of the stack and the thing being overlaid, so it is the
 * subject and the subject holds the centre. When centring it first made the
 * composition bottom heavy, the answer was to reduce the satellite, not to
 * slide the subject out of the way.
 *
 * Working, all measured against a difference map with the artwork removed:
 *
 *              film centre   panel   optical y   verdict
 *     step 1       445       330x268    533      film off centre
 *     step 2       512       330x268    602      bottom heavy
 *     step 3       512       288x232    ~570     panel pulled in
 *
 * Optical centring treats a mark as one blob of ink, which is right for a
 * single object and wrong here. A residual downward lean is correct: the
 * satellite genuinely hangs below, and a composition with a hanging element
 * that measures dead centre looks top heavy.
 *
 * The probe is a difference map against the same SVG with the artwork group
 * removed, weighted by luminance change. Bare tile against bare tile returns
 * nothing, which is what makes the number trustworthy.
 *
 * Judged at 32 and 128. Top light is 0.18, per the sheet.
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

// The shared film part. Settled on Just Color 2026-08-28.
//
// Everything is a RATIO of the frame pitch, not a fixed size. That is the
// difference between the part being shared and the part being one drawing: a
// tool picks how close it stands to the film, and the proportions come out the
// same. Just Color reads a stack from a distance at pitch 180; Just Overlay
// stands close at pitch 340. Both are the same stock.
//
// The fractions are exact at 180, which is where they were tuned, so Just Color
// renders identically before and after this was made proportional.
const FILM_R = {
  frameGap: 1 / 20, frameR: 1 / 45,
  perfStep: 1 / 3, perfW: 1 / 6, perfH: 7 / 45, perfR: 7 / 180,
  inset: 1 / 15,     // strip edge to perforation. Hard against it, like real stock.
  gutter: 1 / 18,    // perforation to frame band
  r: 1 / 9,          // strip corner
};
const FILM_BASE = '#565a6d';   // ungraded frame grey, shared across the video tools

function film(step) {
  const f = { step, base: FILM_BASE };
  for (const k in FILM_R) f[k] = FILM_R[k] * step;
  return f;
}

// fit:  whole cells centred inside the strip, nothing cut. A strip seen whole.
// zoom: one cell centred and the rest running off both ends, clipped by the
//       strip. A strip seen close, which is the only way to get one full frame
//       with partials either side.
// pin:  cells tiled from an absolute origin regardless of where the strip
//       starts. Just Cut needs this: its film is one strip severed in two, and
//       the halves only read as one cut frame if both are laid out on the same
//       grid rather than each centring its own.
function cells(from, along, pitch, mode, origin) {
  if (mode === 'pin') {
    const first = Math.floor((from - origin) / pitch) - 1;
    const n = Math.ceil(along / pitch) + 3;
    return Array.from({ length: n }, (_, i) => origin + (first + i) * pitch)
      .filter(at => at + pitch > from && at < from + along);
  }
  if (mode === 'fit') {
    const n = Math.floor(along / pitch);
    const start = from + (along - n * pitch) / 2;
    return Array.from({ length: n }, (_, i) => start + i * pitch);
  }
  const mid = from + along / 2;
  const n = Math.ceil(along / pitch) + 2;
  const start = mid - pitch / 2 - Math.ceil(n / 2) * pitch;
  return Array.from({ length: n * 2 + 1 }, (_, i) => start + i * pitch)
    .filter(at => at + pitch > from && at < from + along);
}

function strip(F, x, y, w, h, { frameFill = FILM_BASE, mode = 'fit', origin = 0, id = 's', under = '' } = {}) {
  const lane = F.inset + F.perfH + F.gutter;
  const perfs = cells(x, w, F.perfStep, mode, origin).map(at => {
    const px = (at + F.perfStep / 2 - F.perfW / 2).toFixed(1);
    // A perforation is a HOLE, so it must not tint toward the material around it. At
    // opacity 0.95 five percent of the film body showed through, and the body ramps from
    // #383842 at the top to #1c1c26 at the bottom, so the top row rendered 229,231,236
    // and the bottom row 227,229,235. Two levels, present in every film icon, and it
    // reads as the two rails being different shades of white. Fully opaque now.
    //
    // This moves off the tool sheet's stated "sprockets #eef0f6 at 95 percent". The
    // sheet's film numbers are already on its known drift list for a separate reason,
    // and this is the same section.
    return `<rect x="${px}" y="${(y + F.inset).toFixed(1)}" width="${F.perfW.toFixed(1)}" height="${F.perfH.toFixed(1)}" rx="${F.perfR.toFixed(1)}" fill="#eef0f6"/>`
         + `<rect x="${px}" y="${(y + h - F.inset - F.perfH).toFixed(1)}" width="${F.perfW.toFixed(1)}" height="${F.perfH.toFixed(1)}" rx="${F.perfR.toFixed(1)}" fill="#eef0f6"/>`;
  }).join('');
  const fh = h - lane * 2;
  const band = frameFill ? cells(x, w, F.step, mode, origin).map(at =>
    `<rect x="${(at + F.frameGap / 2).toFixed(1)}" y="${(y + lane).toFixed(1)}" `
    + `width="${(F.step - F.frameGap).toFixed(1)}" height="${fh.toFixed(1)}" rx="${F.frameR.toFixed(1)}" fill="${frameFill}"/>`).join('') : '';
  return `<defs><clipPath id="c${id}"><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${F.r.toFixed(1)}"/></clipPath></defs>`
       + `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${F.r.toFixed(1)}" fill="url(#film)"/>`
       + `<g clip-path="url(#c${id})">${band}${under}`
       // No lit top edge. It was a hard 14 unit band of #ffffff at 18 percent, which on a
       // bright surface reads as a highlight and on this one did not: film body is 50,50,61
       // and the band rendered 86,86,96, a 36 level step across 12 units, so it read as an
       // extra line of light grey laid on top of the strip rather than as light on its edge.
       // The same instrument had to be feathered on Just Zip's pull for the same reason,
       // dark material being the thing both have in common. Feathering was the alternative
       // here too; the strip is dark all the way to its edge on purpose instead.
       + `${perfs}</g>`;
}
const F = film(340);                       // close. Just Color stands at 180.
const STRIP = { x: 252, y: 317, w: 520, h: 390 };   // centred on 512 both ways
// One frame is 340, so at 520 wide the middle frame is whole and 90 of frame
// runs off each end: a quarter each side.
const PANEL = { x: 505, y: 555, w: 288, h: 232, r: 28, angle: 9 };
const cx = PANEL.x + PANEL.w / 2, cy = PANEL.y + PANEL.h / 2;

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS}" height="${CANVAS}" viewBox="0 0 ${CANVAS} ${CANVAS}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0.35" y2="1">
      <stop offset="0" stop-color="${GRADIENT.from}"/><stop offset="1" stop-color="${GRADIENT.to}"/>
    </linearGradient>
    <!-- Diagonal, not straight down. Both stops, same two sheet values, but the ramp now
         runs corner to corner instead of top to bottom. Straight down, the full range
         fell across the strip's 298 units of height, so the top perforation rail
         rendered 56,56,69 and the bottom 28,28,38: one surface reading as two
         materials, in every film icon in the family. Across the diagonal the vertical
         component is about 42 percent of the ramp, so the two rails are lit by the
         same light instead of by opposite ends of it. -->
    <linearGradient id="film" x1="0" y1="0" x2="2" y2="1">
      <stop offset="0" stop-color="#3b3b47"/><stop offset="1" stop-color="#1b1b23"/>
    </linearGradient>
    <linearGradient id="panel" x1="0" y1="0" x2="0.2" y2="1">
      <stop offset="0" stop-color="#ffd166"/><stop offset="1" stop-color="#f0a93c"/>
    </linearGradient>
    <filter id="drop" x="-30%" y="-30%" width="160%" height="160%">
      <feDropShadow dx="0" dy="12" stdDeviation="15" flood-color="#0b0910" flood-opacity="0.30"/>
    </filter>
    <filter id="lift" x="-40%" y="-40%" width="180%" height="180%">
      <feDropShadow dx="0" dy="12" stdDeviation="15" flood-color="#0b0910" flood-opacity="0.30"/>
    </filter>
  </defs>

  <path d="${squirclePath(CANVAS / 2, CANVAS / 2, ART / 2, N)}" fill="url(#bg)"/>

  <g filter="url(#drop)">
    ${strip(F, STRIP.x, STRIP.y, STRIP.w, STRIP.h, { mode: 'zoom', id: 'o' })}
  </g>

  <g filter="url(#lift)" transform="rotate(${PANEL.angle} ${cx} ${cy})">
    <rect x="${PANEL.x}" y="${PANEL.y}" width="${PANEL.w}" height="${PANEL.h}" rx="${PANEL.r}" fill="url(#panel)"/>
    <rect x="${PANEL.x}" y="${PANEL.y}" width="${PANEL.w}" height="${PANEL.r}" rx="${PANEL.r / 2}" fill="#ffffff" opacity="0.18"/>
  </g>
</svg>
`;

fs.writeFileSync(out, svg);
console.log(`build/icon.svg written, tile ${ART} inside ${CANVAS}, exponent ${N}`);

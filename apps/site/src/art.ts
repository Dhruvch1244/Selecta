// Covers for the page's own songs: they are synthesised, so nobody ever drew
// them one. Each is a print in two inks, of what its song does.

type Pen = CanvasRenderingContext2D;
const TAU = Math.PI * 2;
/** [paper, ink, what to print], on a square of side 1. */
const PRINTS: [string, string, (c: Pen) => void][] = [
  // Warm Rolling: a sun over rolling lines.
  ["#2a1a22", "#f0c48f", (c) => { disc(c, 0.5, 0.42, 0.24); for (let i = 0; i < 6; i++) wave(c, 0.6 + i * 0.07, 0.03, 1.5, i * 0.9, 0.022); }],
  // Reese Run: two detuned stripes beating.
  ["#ddd3c4", "#2b2230", (c) => { for (let i = 0; i < 17; i++) { c.fillRect(i / 17, 0, 0.026, 1); c.fillRect(i / 15.5, 0, 0.018, 1); } }],
  // Warehouse Rumble: a shed's lit windows.
  ["#17171d", "#b9c0c4", (c) => { for (let y = 0; y < 5; y++) for (let x = 0; x < 6; x++) if ((x * 7 + y * 5) % 4) c.fillRect(0.1 + x * 0.137, 0.12 + y * 0.16, 0.105, 0.1); }],
  // Acid Drone: one line that squelches.
  ["#d8d2a6", "#26301f", (c) => { for (let i = 0; i < 9; i++) wave(c, 0.12 + i * 0.095, 0.012 + 0.005 * i * i * 0.35, 1 + i * 0.6, i, 0.016); }],
  // Two Step: steps, one missing.
  ["#1c2430", "#d9c9b0", (c) => { for (let i = 0; i < 6; i++) if (i !== 3) c.fillRect(0.08 + i * 0.14, 0.78 - i * 0.12, 0.14, 0.12 + i * 0.02); }],
  // Speed Woo: a mouth, wide open.
  ["#c9b6a3", "#3a1f2b", (c) => { for (let r = 0.42; r > 0.05; r -= 0.09) ring(c, 0.5, 0.5, r, 0.035); }],
  // Slide 808: a long fall.
  ["#201a2e", "#cbb9e0", (c) => { for (let i = 0; i < 12; i++) { c.globalAlpha = 1 - i * 0.075; disc(c, 0.2 + i * 0.055, 0.18 + (i / 11) ** 2 * 0.62, 0.11); } }],
  // Wobble Three: three to the beat.
  ["#cfd0c8", "#24322f", (c) => { for (let i = 0; i < 3; i++) for (let r = 0.13; r > 0.02; r -= 0.04) ring(c, 0.22 + i * 0.28, 0.5, r, 0.016); }],
  // Liquid Forty-Five: a record under water.
  ["#132029", "#a9c9c8", (c) => { for (let r = 0.4; r > 0.12; r -= 0.035) ring(c, 0.5, 0.45, r, 0.012); c.fillStyle = "#132029"; c.fillRect(0, 0.62, 1, 0.4); c.fillStyle = "#a9c9c8"; for (let i = 0; i < 5; i++) wave(c, 0.66 + i * 0.07, 0.014, 3, i * 2, 0.014); }],
  // Foghorn: a beam through fog.
  ["#e0d6cc", "#33272b", (c) => { c.beginPath(); c.moveTo(0.16, 0.56); c.lineTo(1, 0.22); c.lineTo(1, 0.86); c.fill(); c.fillRect(0.08, 0.5, 0.1, 0.5); disc(c, 0.13, 0.5, 0.075); }],
  // Dhol Chaal: a drum from the side, its ropes.
  ["#3a1a16", "#edc98f", (c) => { ring(c, 0.5, 0.5, 0.33, 0.03); for (let i = 0; i < 8; i++) { const a = (i / 8) * TAU; line(c, 0.5, 0.5, 0.5 + Math.cos(a) * 0.33, 0.5 + Math.sin(a) * 0.33, 0.014); } disc(c, 0.5, 0.5, 0.12); }],
  // Desi 808: arches.
  ["#ead9bd", "#5a2a24", (c) => { for (let k = 0; k < 3; k++) for (let i = 0; i < 3; i++) { disc(c, 0.21 + i * 0.29, 0.24 + k * 0.29, 0.1); c.fillRect(0.11 + i * 0.29, 0.24 + k * 0.29, 0.2, 0.12); } }],
  // Hands Up: hands, up.
  ["#1b1830", "#e3c7c9", (c) => { for (let i = 0; i < 9; i++) { const h = 0.3 + 0.3 * Math.abs(Math.sin(i * 2.3)); c.fillRect(0.07 + i * 0.1, 1 - h, 0.045, h); disc(c, 0.092 + i * 0.1, 1 - h, 0.036); } }],
  // Hoover Field: a field, sucked to a point.
  ["#d3cfdc", "#2d2440", (c) => { for (let i = -8; i <= 8; i++) line(c, 0.5, 0.36, 0.5 + i * 0.16, 1, 0.012); for (let k = 1; k < 6; k++) c.fillRect(0, 0.36 + 0.022 * k * k, 1, 0.008); disc(c, 0.5, 0.3, 0.1); }],
  // Whole Field: a crowd of raised arms under one light.
  ["#c8461f", "#1d1016", (c) => { disc(c, 0.5, 0.3, 0.17); for (let i = 0; i < 13; i++) line(c, 0.02 + i * 0.08, 1, 0.04 + i * 0.077 + 0.03 * Math.sin(i * 2.1), 0.62 + 0.1 * Math.abs(Math.cos(i * 1.7)), 0.03); }],
  // Reverse Bass: wedges, each swelling into the next.
  ["#14171c", "#d8dfe2", (c) => { for (let i = 0; i < 5; i++) { c.beginPath(); c.moveTo(0.06, 0.1 + i * 0.175); c.lineTo(0.94, 0.02 + i * 0.175); c.lineTo(0.94, 0.18 + i * 0.175); c.fill(); } }],
];
const disc = (c: Pen, x: number, y: number, r: number) => { c.beginPath(); c.arc(x, y, r, 0, TAU); c.fill(); };
const ring = (c: Pen, x: number, y: number, r: number, w: number) => { c.lineWidth = w; c.beginPath(); c.arc(x, y, r, 0, TAU); c.stroke(); };
const line = (c: Pen, x: number, y: number, x1: number, y1: number, w: number) => { c.lineWidth = w; c.beginPath(); c.moveTo(x, y); c.lineTo(x1, y1); c.stroke(); };
const wave = (c: Pen, y: number, h: number, turns: number, at: number, w: number) => {
  c.lineWidth = w;
  c.beginPath();
  for (let i = 0; i <= 60; i++) c.lineTo(i / 60, y + Math.sin((i / 60) * turns * TAU + at) * h);
  c.stroke();
};

/** Covers a side, in the sheet below. */
export const SHEET = 4;
/** Every cover on one sheet, first song top left. */
export function covers(side = 256): HTMLCanvasElement {
  const el = document.createElement("canvas");
  el.width = el.height = side * SHEET;
  const c = el.getContext("2d")!;
  PRINTS.forEach(([paper, ink, print], i) => {
    c.save();
    c.translate((i % SHEET) * side, Math.floor(i / SHEET) * side);
    c.scale(side, side);
    c.beginPath();
    c.rect(0, 0, 1, 1);
    c.clip();
    c.fillStyle = paper;
    c.fillRect(0, 0, 1, 1);
    c.fillStyle = c.strokeStyle = ink;
    print(c);
    c.restore();
  });
  return el;
}

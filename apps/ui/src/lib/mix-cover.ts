// A mix's own cover, made from the covers of the songs in it: the sleeve of
// the song that played longest, a record sliding out of it with the mix's own
// waveform wound round, and every song's cover in a strip underneath. All in
// the same two inks, so covers that never met look like one print.

export interface CoverSong {
  /** Seconds from the start of the mix. */
  at: number;
  image: CanvasImageSource | null;
}

const SIDE = 1400;
const TAU = Math.PI * 2;
/** Strokes of the waveform, once round the record. */
const STROKES = 280;

/** The song that played longest, of those with a cover (-1: none has one). */
export function longest(songs: readonly CoverSong[], seconds: number): number {
  let [best, most] = [-1, -1];
  songs.forEach((s, i) => {
    const long = (songs[i + 1]?.at ?? seconds) - s.at;
    if (s.image && long > most) [best, most] = [i, long];
  });
  return best;
}

/** Loudness along the mix as `n` strokes, 0..1: quiet and loud parts apart, whatever the mix's level. */
export function strokes(levels: readonly number[], n = STROKES): number[] {
  if (!levels.length) return Array.from({ length: n }, () => 0.3);
  const rms = Array.from({ length: n }, (_, i) => {
    const a = Math.floor((i / n) * levels.length);
    const part = levels.slice(a, Math.max(a + 1, Math.floor(((i + 1) / n) * levels.length)));
    return Math.sqrt(part.reduce((s, x) => s + x * x, 0) / part.length);
  });
  const sorted = [...rms].sort((a, b) => a - b);
  const [floor, top] = [0.3 * sorted[n >> 1]!, sorted[Math.floor(n * 0.99)]!];
  return rms.map((r) => Math.min(1, Math.max(0.04, (r - floor) / Math.max(1e-6, top - floor))));
}

type Rgb = [number, number, number];
const rgb = (hex: string): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;

/** A cover in two inks, its darkest part in one and its lightest in the other. */
function print(image: CanvasImageSource, side: number, dark: Rgb, light: Rgb): HTMLCanvasElement {
  const el = document.createElement("canvas");
  el.width = el.height = side;
  const c = el.getContext("2d")!;
  c.imageSmoothingQuality = "high";
  c.drawImage(image, 0, 0, side, side);
  const data = c.getImageData(0, 0, side, side);
  const p = data.data;
  const grey = (i: number) => p[i]! * 0.3 + p[i + 1]! * 0.59 + p[i + 2]! * 0.11;
  const count = new Uint32Array(256);
  for (let i = 0; i < p.length; i += 4) count[Math.floor(grey(i))]!++;
  // From its 2nd to its 98th percentile, so a dull cover still has a black and a
  // white (but not one pulled so far apart that its compression shows).
  let [lo, hi, seen] = [0, 255, 0];
  for (let v = 0; v < 256; v++) {
    seen += count[v]!;
    if (seen < 0.02 * side * side) lo = v;
    if (seen < 0.98 * side * side) hi = v;
  }
  const span = Math.max(110, hi - lo);
  for (let i = 0; i < p.length; i += 4) {
    const t = Math.min(1, Math.max(0, (grey(i) - lo) / span)) ** 0.9;
    for (let k = 0; k < 3; k++) p[i + k] = dark[k]! + (light[k]! - dark[k]!) * t;
  }
  c.putImageData(data, 0, 0);
  return el;
}

/** Draw it. Its inks are tokens of their own (`--sleeve-*`): a print looks the same in either theme. */
export function drawMixCover(canvas: HTMLCanvasElement, title: string, songs: readonly CoverSong[], seconds: number, levels: readonly number[]): boolean {
  const front = longest(songs, seconds);
  canvas.width = canvas.height = SIDE;
  const c = canvas.getContext("2d");
  if (!c || front < 0) return false;
  const css = getComputedStyle(document.documentElement);
  const token = (name: string) => css.getPropertyValue(name).trim();
  const [ground, vinyl, ink, faint, warm] = ["ground", "vinyl", "ink", "faint", "warm"].map((n) => token(`--sleeve-${n}`)) as [string, string, string, string, string];
  const [dark, light] = [rgb(token("--sleeve-dark")), rgb(token("--sleeve-light"))];
  const [left, right] = [80, SIDE - 80];
  c.fillStyle = ground;
  c.fillRect(0, 0, SIDE, SIDE);

  // The record, half out of its sleeve.
  const [x, y, R] = [900, 560, 430];
  c.save();
  c.shadowColor = "black";
  c.shadowBlur = 60;
  c.fillStyle = vinyl;
  c.beginPath();
  c.arc(x, y, R, 0, TAU);
  c.fill();
  c.restore();
  c.strokeStyle = ink;
  c.lineWidth = 1.2;
  for (let r = 170, k = 0; r < R - 8; r += 5, k++) {
    c.globalAlpha = 0.05 + 0.06 * (((k * 7) % 11) / 11);
    c.beginPath();
    c.arc(x, y, r, 0, TAU);
    c.stroke();
  }
  c.globalAlpha = 0.8;
  c.strokeStyle = warm;
  c.lineWidth = 3;
  c.beginPath();
  // (Its beginning at the sleeve's edge, its end back there: the half you see is the whole mix.)
  strokes(levels).forEach((v, i) => {
    const a = ((i + 0.5) / STROKES) * (TAU / 2 - 0.1) - TAU / 4 + 0.05;
    const d = v * 66;
    c.moveTo(x + Math.cos(a) * (330 - d), y + Math.sin(a) * (330 - d));
    c.lineTo(x + Math.cos(a) * (330 + d), y + Math.sin(a) * (330 + d));
  });
  c.stroke();
  c.globalAlpha = 1;

  const sleeve = 860;
  c.save();
  c.shadowColor = "black";
  c.shadowBlur = 70;
  c.shadowOffsetX = 24;
  c.drawImage(print(songs[front]!.image!, sleeve, dark, light), left, 130);
  c.restore();

  // Every song, in the order they played; the one on the sleeve is marked.
  // A long set takes a second row before the covers get too small to know.
  const rows = songs.length > 20 ? 2 : 1;
  const per = Math.ceil(songs.length / rows);
  const gap = 8;
  const w = (right - left - gap * (per - 1)) / per;
  const h = rows > 1 ? 44 : Math.min(w, 92);
  songs.forEach((s, i) => {
    const [sx, sy] = [left + (i % per) * (w + gap), 1034 + Math.floor(i / per) * (h + gap)];
    const side = Math.ceil(Math.max(w, h));
    c.save();
    c.beginPath();
    c.rect(sx, sy, w, h);
    c.clip();
    c.fillStyle = vinyl;
    c.fill();
    if (s.image) c.drawImage(print(s.image, side, dark, light), sx + (w - side) / 2, sy + (h - side) / 2);
    c.restore();
    if (i === front) {
      c.fillStyle = warm;
      c.fillRect(sx, sy + h - (rows > 1 ? 5 : -6), w, 5);
    }
  });

  const name = title.toUpperCase();
  let size = 140;
  const set = () => (c.font = `600 ${size}px ${token("--font-display")}`);
  for (set(); size > 56 && c.measureText(name).width > right - left; set()) size -= 4;
  c.fillStyle = ink;
  c.fillText(name, left - 4, 1272, right - left);
  c.font = `500 34px ${token("--font-sans")}`;
  c.fillStyle = faint;
  c.fillText(`${songs.length} ${songs.length === 1 ? "song" : "songs"}, ${Math.max(1, Math.round(seconds / 60))} min`, left, 1334);
  c.fillStyle = warm;
  c.textAlign = "right";
  c.fillText("SELECTA", right, 1334);
  return true;
}

/** The cover as a JPEG, or null when no song has one. */
export async function mixCover(title: string, songs: readonly CoverSong[], seconds: number, levels: readonly number[]): Promise<Uint8Array | null> {
  // (A canvas doesn't wait for a font the page hasn't used yet.)
  const family = getComputedStyle(document.documentElement).getPropertyValue("--font-display");
  await document.fonts.load(`600 100px ${family}`).catch(() => []);
  const canvas = document.createElement("canvas");
  if (!drawMixCover(canvas, title, songs, seconds, levels)) return null;
  const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", 0.92));
  return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
}

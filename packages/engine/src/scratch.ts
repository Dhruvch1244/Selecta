// A record scratched in time: the hand moves the song back and forth under the
// needle in strokes that divide the beat, and the fader cuts it. Rendered as
// samples (a source node can't play backwards), as pure functions.

import type { ChannelBuffer } from "./loop";

export type Scratch = "baby" | "chirp" | "transform";

/** Where the hand is `t` seconds in (seconds of record from where it grabbed it), and how far the fader is open. */
export function hand(kind: Scratch, t: number, beat: number): { pos: number; open: number } {
  // Baby and chirp: a stroke there and back every half beat. Transform: one
  // slow drag over two beats, cut into sixteenths by the fader.
  const T = kind === "transform" ? 2 * beat : beat / 2;
  const reach = kind === "transform" ? 0.5 * beat : Math.min(0.16, 0.35 * beat);
  const x = ((t % T) + T) % T / T;
  const pos = (reach * (1 - Math.cos(2 * Math.PI * x))) / 2;
  // A record that slows down gets quieter; standing still it is silent.
  const speed = Math.abs((reach * Math.PI * Math.sin(2 * Math.PI * x)) / T);
  let open = Math.min(1, speed / 0.6);
  // A closed fader over the turn at the far end: two chirps, not one wave.
  if (kind === "chirp") open *= Math.min(1, Math.max(0, (Math.abs(x - 0.5) - 0.08) / 0.05));
  if (kind === "transform") {
    const step = beat / 4;
    const y = (((t % step) + step) % step) / step;
    open *= Math.min(1, y / 0.06, Math.max(0, (0.6 - y) / 0.06));
  }
  return { pos, open };
}

/** `secs` of the scratch, from every channel of `src`, starting at `from` (seconds). */
export function renderScratch(src: ChannelBuffer, from: number, secs: number, beat: number, kind: Scratch): Float32Array[] {
  const sr = src.sampleRate;
  const n = Math.max(1, Math.round(secs * sr));
  const at = new Float32Array(n);
  const open = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const h = hand(kind, i / sr, beat);
    at[i] = h.pos * sr;
    open[i] = h.open;
  }
  const s0 = Math.round(from * sr);
  return Array.from({ length: src.numberOfChannels }, (_, c) => {
    const d = src.getChannelData(c);
    const o = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const p = at[i]!;
      const k = Math.floor(p);
      const [a, b] = [d[s0 + k] ?? 0, d[s0 + k + 1] ?? 0];
      o[i] = open[i]! * (a + (p - k) * (b - a));
    }
    return o;
  });
}

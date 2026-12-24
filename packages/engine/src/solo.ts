// Bars where a song is only its singer. A vocal loop turns the host's own
// voice down to make room, and in such a bar the voice is all there is: on
// a real set the room fell 25 dB for a bar, right before a drop. There the
// host keeps its voice and the loop steps out.

import type { ChannelBuffer } from "./loop";
import type { Move } from "./schedule";

/** What is left of a host's voice under a vocal loop: nothing. (At a fifth it was a ghost in every gap between the loop's words, 18 dB down.) */
export const VOX_DUCK = 0;
/** With its voice down, the host must keep at least this much of its level (-9 dB). */
const LEFT = 0.35;
/** Every 8th sample is plenty for a level, and keeps 8 bars of stems to a millisecond or two. */
const STRIDE = 8;
/** Long enough not to click, short enough not to lose the first word. */
const EDGE = 0.03;

/** Stretches [from, to) in bars, of the bars [from, to) where ducking the voice would empty the song. */
export function soloBars(src: ChannelBuffer, secOfBar: (bar: number) => number, from: number, to: number): [number, number][] {
  // Stem tracks only: music, vocals (channels 2 and 3), drums.
  if (src.numberOfChannels < 4) return [];
  const chs = Array.from({ length: src.numberOfChannels }, (_, c) => src.getChannelData(c));
  const out: [number, number][] = [];
  for (let bar = from; bar < to; bar++) {
    const a = Math.max(0, Math.round(secOfBar(bar) * src.sampleRate));
    const b = Math.min(src.length, Math.round(secOfBar(bar + 1) * src.sampleRate));
    let [full, ducked] = [0, 0];
    for (let i = a; i < b; i += STRIDE) {
      let [rest, vox] = [0, 0];
      for (let c = 0; c < chs.length; c++) {
        if (c >> 1 === 1) vox += chs[c]![i]!;
        else rest += chs[c]![i]!;
      }
      full += (rest + vox) ** 2;
      ducked += (rest + VOX_DUCK * vox) ** 2;
    }
    // (Below -50 dB nobody is singing either: a stop is a stop.)
    if (b <= a || full / ((b - a) / STRIDE) < 4e-5 || ducked >= LEFT * LEFT * full) continue;
    const last = out.at(-1);
    if (last?.[1] === bar) last[1] = bar + 1;
    else out.push([bar, bar + 1]);
  }
  return out;
}

/** The host's voice under a loop over [t0, t1]: down, but up where it is alone (`solos`, in context time). */
export function hostVoice(t0: number, t1: number, beat: number, solos: readonly [number, number][]): Move[] {
  const m = (at: number, value: number, until?: number): Move => ({ side: "out", target: "vox", at, value, ...(until !== undefined ? { until } : {}) });
  const out = [m(t0 - beat, 1), m(t0 - beat, VOX_DUCK, t0)];
  for (const [a, b] of solos) {
    out.push(m(a, VOX_DUCK), m(a, 1, a + EDGE));
    // Alone to the end of the loop: it is up already.
    if (b >= t1 - EDGE) return out;
    out.push(m(b, 1), m(b, VOX_DUCK, b + EDGE));
  }
  return [...out, m(t1, VOX_DUCK), m(t1, 1, t1 + beat)];
}

/** The loop's fader (at `level`), closed while the host sings alone. */
export function loopFader(t1: number, level: number, solos: readonly [number, number][]): Move[] {
  const m = (at: number, value: number, until?: number): Move => ({ side: "in", target: "fader", at, value, ...(until !== undefined ? { until } : {}) });
  return solos.flatMap(([a, b]) => [m(a, level), m(a, 0, a + EDGE), ...(b >= t1 - EDGE ? [] : [m(b, 0), m(b, level, b + EDGE)])]);
}

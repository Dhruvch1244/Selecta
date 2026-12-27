// The voice of an acapella build: the incoming song's singer over the outgoing's
// beat, up to the incoming's own drop. As sung, never chopped from the start:
// four songs in five on a real library sing their own way into a drop, and
// 16 bars of stutters made of it was the move people liked least.

import { envelopes, findHook, findPhrase, type Hit, renderChops } from "./chops";
import { dryVoice } from "./dry";
import { levelOf } from "./level";
import { EQ_LOW_HZ, type LoadedTrack } from "./deck";

export interface BuildIn {
  sampleRate: number;
  /** Stem channels (instrumental, voice, ...) around the line. */
  channels: Float32Array[];
  /** The line's first downbeat and its end, in seconds into `channels`; a beat or more of margin on both sides. */
  from: number;
  to: number;
  beat: number;
  /** How long the build is. */
  bars: number;
  /** The line is a hook from elsewhere in the song: it has to be rendered. Otherwise the song just plays. */
  loop: boolean;
}

export interface BuildOut {
  /** Seconds before the downbeat the singer starts: a line's first word is often ahead of the bar. */
  pick: number;
  /** For how many beats before the drop the voice carries the room alone. */
  alone: number;
  /** The rendered hook, `pick` seconds and then `bars` bars. */
  channels: Float32Array[] | null;
}

const HOP = 0.005;
/** Under the loud parts by this much, nobody is singing. */
const QUIET_DB = 14;

/** Null where nobody clearly sings. */
export function voiceBuild({ sampleRate: sr, channels, from, to, beat, bars, loop }: BuildIn): BuildOut | null {
  const [l, r] = [channels[2]!, channels[3]!];
  const mono = l.map((x, i) => 0.5 * (x + r[i]!));
  const hook = findHook(mono, sr, from, to, beat);
  if (!hook && !findPhrase(mono, sr, from, to, beat)) return null;
  const { db } = envelopes(mono, sr);
  const f = (sec: number) => Math.max(0, Math.min(db.length - 1, Math.round(sec / HOP)));
  const loud = Float32Array.from(db.subarray(f(from), f(to))).sort()[Math.floor((f(to) - f(from)) * 0.95)]!;
  /** The quietest moment between two times. */
  const breath = (a: number, b: number) => {
    let best = f(b);
    for (let i = f(b); i >= f(a); i--) if (db[i]! < db[best]! - 0.5) best = i;
    return best * HOP;
  };
  // Mid-word on the downbeat? Then the line began before it.
  let pick = 0;
  if (db[f(from)]! > loud - QUIET_DB) {
    let i = f(from);
    while (i > f(from - beat) && db[i]! > loud - QUIET_DB) i--;
    pick = Math.max(0, from - (db[i]! > loud - QUIET_DB ? breath(from - beat, from) : i * HOP));
  }
  /** Four beats of voice alone only where it is there for them. */
  const held = () => {
    const on = [4, 3, 2, 1].map((k) => {
      let n = 0;
      const [a, b] = [f(to - k * beat), f(to - (k - 1) * beat)];
      for (let i = a; i < b; i++) if (db[i]! > loud - QUIET_DB) n++;
      return n >= 0.3 * (b - a);
    });
    return on[0] && on.filter(Boolean).length >= 3 ? 4 : 1;
  };
  if (!loop) return { pick, alone: held(), channels: null };

  const total = 4 * bars;
  const L = Math.max(4, Math.round((to - from) / beat));
  const p = pick / beat;
  // Its word again and again in the last bar (two at DnB tempos: a beat is a blip there).
  const u = beat < 0.4 && bars % 2 === 0 ? 2 : 1;
  const body = hook ? total - 4 * u : total;
  const hits: Hit[] = [];
  for (let at = 0; at < body; at += L) {
    const left = body - at;
    // The next round begins on its own first word; the last one ends on a breath.
    const end = from + left * beat;
    const len = left > L ? L : left === L && !hook ? L + p : (breath(end - 1.5 * beat, end) - from) / beat + p;
    hits.push({ at, len, src: 0, whole: true });
  }
  const src = (chs: Float32Array[]) => ({ numberOfChannels: chs.length, sampleRate: sr, length: chs[0]!.length, getChannelData: (c: number) => chs[c]! });
  const span = bars + p / 4;
  const out = renderChops(src(channels), [{ at: from - pick, score: 1 }], hits, beat, span);
  if (hook) {
    // (Dry: every repeat would bring the song's room again. The last half beat is empty for the drop.)
    const [dl, dr] = dryVoice(l, r, sr);
    const word: Hit[] = [[0, 1], [1, 1], [2, 0.5], [2.5, 0.5], [3, 0.5]].map(([at, len]) => ({ at: p + body + at! * u, len: len! * u, src: 0 }));
    const tail = renderChops(src([channels[0]!, channels[1]!, dl, dr, ...channels.slice(4)]), [hook[0]!], word, beat, span);
    out.forEach((o, c) => tail[c]!.forEach((x, i) => (o[i]! += x)));
  }
  return { pick, alone: hook ? 4 : held(), channels: out };
}

/**
 * How far a song thins out under someone else's voice, and still carries the room while the singer
 * breathes: to its hats and snares ("thin"), to its drums with their kick ("kick": hardstyle's is all
 * bass, and without it a breath was a hole of 30 dB), or not at all (in a break of its own).
 */
export type Bed = "thin" | "kick" | "full";

/** Under the whole song by more than this, a part doesn't carry it. */
const CARRIES_DB = 16;

/** What is left of `track` in the `beats` beats from `from` (seconds), two at a time (a light beat in every bar is a rhythm, not a hole), and a turn each: it is measured while a set plays. */
export async function bedOf(track: LoadedTrack, from: number, beat: number, beats: number): Promise<Bed> {
  const b = track.buffer;
  if (b.numberOfChannels < 6) return "full";
  const kit = { numberOfChannels: 2, sampleRate: b.sampleRate, length: b.length, getChannelData: (c: number) => b.getChannelData(4 + c) };
  const rows: [number, number, number][] = [];
  for (let k = 0; k < beats; k += 2) {
    const [at, two] = [from + k * beat, 2 * beat];
    rows.push([levelOf(b, at, two).rms, levelOf(kit, at, two).rms, levelOf(kit, at, two, EQ_LOW_HZ).rms]);
    await new Promise((ok) => setTimeout(ok, 0));
  }
  const loud = Math.max(...rows.map((r) => r[0]));
  const carries = (i: 1 | 2) => rows.filter((r) => r[i] > loud * 10 ** (-CARRIES_DB / 20)).length >= 0.85 * rows.length;
  return carries(2) ? "thin" : carries(1) ? "kick" : "full";
}

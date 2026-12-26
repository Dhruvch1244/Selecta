// Effect families. The catalog (ids, categories, default lengths) lives in
// Rust (crates/selecta-core/src/fx.rs) and is exported as fx-catalog.json; each
// family is implemented once here. Three shapes:
//   insert   processes the deck for [t0,t1] with its dry path muted
//   send     taps the deck into a delay/reverb whose tail rings on, post-fader
//   override replaces playback for a window in slip mode (rolls, tape, spins)
// plus master one-shots synthesised from oscillators and noise.
// Everything is scheduled on the AudioContext clock; nodes are released
// after the effect (and its tail) has finished.

import { gridOf, posOfBar } from "./grid";
import { switchAt, switchCurve } from "./ramp";
import { type Deck, EQ_KILL_DB, EQ_LOW_HZ } from "./deck";
import { bassCutGain, levelOf, makeup, thinned } from "./level";
import { loopBuffer } from "./loop";
import { hand, renderScratch, type Scratch } from "./scratch";

export interface FxContext {
  ctx: BaseAudioContext;
  /** Where master one-shots go (joins the mix before the limiter). */
  master: AudioNode;
}

export interface FireOptions {
  deck: Deck;
  /** Context time to start (callers quantise to the grid). */
  at: number;
  /** Length in beats; defaults to the catalog's. */
  beats: number;
  /** For rewinds: bar to drop back in at. */
  /** Also for a roll: where the deck lands when it ends (a "drop now"). */
  jumpTo?: number;
  /** For a switch-up: the incoming's tempo over this deck's. */
  ratio?: number;
}

type Impl = (fx: FxContext, o: FireOptions & { param: string; t0: number; t1: number; beat: number }) => boolean;

const frac = (p: string): number => {
  const [a, b] = p.split("/");
  return Number(a) / Number(b ?? 1);
};
const release = (ctx: BaseAudioContext, at: number, nodes: AudioNode[]) => {
  const ms = Math.max(0, (at - ctx.currentTime) * 1000 + 300);
  setTimeout(() => nodes.forEach((n) => { try { (n as AudioScheduledSourceNode).stop?.(); } catch { /* already stopped */ } n.disconnect(); }), ms);
};
const bq = (ctx: BaseAudioContext, type: BiquadFilterType, freq: number, q = 0) => {
  const f = ctx.createBiquadFilter();
  f.type = type;
  f.frequency.value = freq;
  f.Q.value = q;
  return f;
};
function lfo(ctx: BaseAudioContext, hz: number, depth: number, target: AudioParam, t0: number, t1: number, type: OscillatorType = "sine"): AudioNode[] {
  const o = ctx.createOscillator();
  o.type = type;
  o.frequency.value = hz;
  const g = ctx.createGain();
  g.gain.value = depth;
  o.connect(g).connect(target);
  o.start(t0);
  o.stop(t1 + 0.05);
  return [o, g];
}
let noiseCache: AudioBuffer | null = null;
function noise(ctx: BaseAudioContext): AudioBuffer {
  if (noiseCache && noiseCache.sampleRate === ctx.sampleRate) return noiseCache;
  const b = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
  const d = b.getChannelData(0);
  let seed = 1;
  for (let i = 0; i < d.length; i++) {
    seed = (seed * 16807) % 2147483647;
    d[i] = seed / 1073741823.5 - 1;
  }
  return (noiseCache = b);
}
const irCache = new Map<string, AudioBuffer>();
function impulse(ctx: BaseAudioContext, kind: string): AudioBuffer {
  const key = `${kind}@${ctx.sampleRate}`;
  const hit = irCache.get(key);
  if (hit) return hit;
  const [len, decay, bright] = ({ hall: [2.8, 2.2, 0.4], plate: [1.8, 2.6, 0.9], wash: [6, 1.3, 0.5] } as Record<string, number[]>)[kind] ?? [2, 2, 0.5];
  const n = Math.floor((len ?? 2) * ctx.sampleRate);
  const b = ctx.createBuffer(2, n, ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const d = b.getChannelData(ch);
    let lp = 0;
    let seed = 7 + ch;
    for (let i = 0; i < n; i++) {
      seed = (seed * 48271) % 2147483647;
      const x = seed / 1073741823.5 - 1;
      lp += (1 - (bright ?? 0.5) * 0.9) * (x - lp);
      d[i] = ((bright ?? 0.5) * x + (1 - (bright ?? 0.5)) * lp) * Math.pow(1 - i / n, decay ?? 2);
    }
  }
  irCache.set(key, b);
  return b;
}

/**
 * Measuring that needn't be done at once: a step a turn, in order, so the picture keeps moving
 * (16 beats of six channels in one go froze it for 260 ms). Effects are fired over a second
 * before `at`, and this is done in a fraction of that; one fired late, or offline, does it all now.
 */
function spread(ctx: BaseAudioContext, steps: readonly (() => void)[], at: number): void {
  if ("startRendering" in ctx || at - ctx.currentTime < 0.5) return steps.forEach((s) => s());
  const next = (i: number) => {
    steps[i]?.();
    if (i + 1 < steps.length) setTimeout(() => next(i + 1), 0);
  };
  next(0);
}

/** Insert: route slotIn -> chain -> slotOut for [t0,t1] with a short crossfade, dry muted. */
function insert(fx: FxContext, deck: Deck, t0: number, t1: number, build: (input: AudioNode, keep: AudioNode[]) => AudioNode): boolean {
  const { ctx } = fx;
  const input = ctx.createGain();
  const wet = ctx.createGain();
  // Closed until the window: a gain is 1 until its first event, and effects
  // are scheduled ~1 s ahead, so the effect used to play over the dry track
  // (+6 dB, then squashed by the limiter) for that whole lookahead.
  wet.gain.value = 0;
  wet.gain.setValueAtTime(0, Math.max(ctx.currentTime, t0 - 0.006));
  wet.gain.linearRampToValueAtTime(1, t0);
  wet.gain.setValueAtTime(1, t1 - 0.006);
  wet.gain.linearRampToValueAtTime(0, t1);
  deck.slotIn.connect(input);
  const keep: AudioNode[] = [];
  build(input, keep).connect(wet).connect(deck.slotOut);
  deck.addInsert(t0, t1);
  release(ctx, t1, [input, wet, ...keep]);
  return true;
}

/** Send: tap slotIn for [t0, close] into an effect whose output rings on the post-fader tail. */
function send(fx: FxContext, deck: Deck, t0: number, close: number, tailSecs: number, level: number, build: (input: AudioNode, keep: AudioNode[]) => AudioNode): boolean {
  const { ctx } = fx;
  const tap = ctx.createGain();
  tap.gain.value = 0; // closed until t0 (see insert)
  tap.gain.setValueAtTime(0, Math.max(ctx.currentTime, t0 - 0.005));
  tap.gain.linearRampToValueAtTime(level, t0);
  tap.gain.setValueAtTime(level, close);
  tap.gain.linearRampToValueAtTime(0, close + 0.01);
  deck.slotIn.connect(tap);
  const keep: AudioNode[] = [];
  build(tap, keep).connect(deck.tail);
  release(ctx, close + tailSecs, [tap, ...keep]);
  return true;
}

function delayNet(ctx: BaseAudioContext, input: AudioNode, keep: AudioNode[], time: number, feedback: number): AudioNode {
  const d = ctx.createDelay(4);
  d.delayTime.value = Math.min(3.9, Math.max(0.02, time));
  const fb = ctx.createGain();
  fb.gain.value = feedback;
  const tone = bq(ctx, "lowpass", 5500);
  const hp = bq(ctx, "highpass", 120);
  input.connect(d);
  d.connect(tone).connect(hp).connect(fb).connect(d);
  keep.push(d, fb, tone, hp);
  return d;
}

function convolver(ctx: BaseAudioContext, input: AudioNode, keep: AudioNode[], kind: string): AudioNode {
  const hp = bq(ctx, "highpass", 220);
  const cv = ctx.createConvolver();
  cv.buffer = impulse(ctx, kind);
  input.connect(hp).connect(cv);
  keep.push(hp, cv);
  return cv;
}

function loop(deck: Deck, t0: number, t1: number, lenBeats: number, gate = 0): boolean {
  const tr = deck.track;
  if (!tr) return false;
  const L = lenBeats * deck.beatSec(deck.bar(t0)) * deck.rate;
  return deck.override(
    t0,
    t1,
    (a, b, p0) => {
      // Its own crossfaded loop buffer (loop.ts): a native loop on the track
      // clicked on every repeat, 16 times a beat at the end of a roll.
      const s = deck.source(loopBuffer(deck.input.context, tr.buffer, p0, L));
      s.loop = true;
      s.loopStart = 0;
      s.loopEnd = L;
      s.start(a, 0);
      if (gate) {
        // Stutter: chop each repetition with a short gap, with ramps on both
        // edges (a gain step mid-waveform is a click).
        const per = L / deck.rate;
        const g = deck.input.context.createGain();
        // Start silent: a gain is 1 until its first event, and the source can
        // begin a sample before that event (float rounding of the start time).
        g.gain.value = 0;
        s.disconnect();
        s.connect(g).connect(deck.input);
        const ramp = Math.min(0.003, per * gate * 0.25);
        g.gain.setValueAtTime(0, a);
        for (let t = a; t < b; t += per) {
          g.gain.setValueAtTime(0, t);
          g.gain.linearRampToValueAtTime(1, t + ramp);
          g.gain.setValueAtTime(1, t + per * gate - ramp);
          g.gain.linearRampToValueAtTime(0, t + per * gate);
        }
      }
      return [s];
    },
    { posFn: (t, p0) => p0 + (((t - t0) * deck.rate) % L) },
  );
}

/**
 * A roll build's loops over `bars` bars: [loop length in beats, share of the time].
 * Never more than two bars: a roll replays the bar it started on, and a
 * 4-bar roll (a bar, then half of it twice...) was heard as the track
 * stopping ("nothing happens in the deck, it just pauses").
 */
export const ROLL_MAX_BARS = 2;
export function rollSteps(bars: number): [number, number][] {
  if (bars >= 2) return [[2, 0.375], [1, 0.25], [0.5, 0.1875], [0.25, 0.09375], [0.125, 0.0625], [0.0625, 0.03125]];
  return [[1, 0.4], [0.5, 0.25], [0.25, 0.15], [0.125, 0.1], [0.0625, 0.1]];
}

/** Where a high-pass sweep from 30 Hz up to `top` is at `x` (0..1) of its way. */
const sweepHz = (top: number, x: number) => 30 * Math.pow(top / 30, x);
/** How loud the hall of a wash out is: the room stays full as the song leaves it. */
const WASH_GAIN = 1;
/** A roll keeps its mids: thinned to 2.5 kHz only a tick was left of it. */
const ROLL_TOP_HZ = 1200;
/** ...and a sweep on its own: the song thins to its voice and snare, not to hiss. */
const SWEEP_TOP_HZ = 2500;

/**
 * One piece of the song going round in ever shorter loops, [beats, share of
 * the time] each, up to `o.t1`. With `word` (seconds into the song) it is that
 * word of the singer's and not what plays now, and stays as loud as it was sung.
 */
function rolled(o: FireOptions & { t0: number; t1: number; beat: number }, t0: number, steps: readonly [number, number][], word?: number): boolean {
  const tr = o.deck.track;
  if (!tr) return false;
  const total = o.t1 - t0;
  return o.deck.override(t0, o.t1, (a, _b, here) => {
    let t = a;
    const p0 = word ?? here;
    const ctx = o.deck.input.context;
    // It tightens and thins, but never fades: each step is brought back
    // to the level of the beats before the roll. (Ever shorter pieces of
    // one beat, high-passed: the last bar was 15-25 dB down.)
    const before = Math.min(p0, 4 * o.beat * o.deck.rate);
    const ref = levelOf(tr.buffer, p0 - before, before);
    // 8 ms: the rising high-pass (resonant) rings on a sharper corner.
    const x = 0.008;
    return steps.map(([len, share]) => {
      // Crossfaded loop buffers (no click per repeat) and a few ms of
      // overlap between steps (no step where one loop hands to the next).
      const L = len * o.beat * o.deck.rate;
      const s = o.deck.source(loopBuffer(ctx, tr.buffer, p0, L));
      const g = ctx.createGain();
      const lift = word !== undefined ? 1 : makeup(ref, levelOf(tr.buffer, p0, L, sweepHz(ROLL_TOP_HZ, (t + (share * total) / 2 - a) / total)));
      // Silent until its first event (a source can start a sample early, by rounding).
      g.gain.value = t === a ? lift : 0;
      s.disconnect();
      s.connect(g).connect(o.deck.input);
      s.loop = true;
      s.loopStart = 0;
      s.loopEnd = L;
      const end = t + share * total;
      const first = t === a;
      g.gain.setValueAtTime(first ? lift : 0, t);
      if (!first) g.gain.linearRampToValueAtTime(lift, t + x);
      g.gain.setValueAtTime(lift, end);
      g.gain.linearRampToValueAtTime(0, end + x);
      s.start(t, 0);
      s.stop(end + x);
      t = end;
      return s;
    });
  }, { posFn: (_t, p0) => word ?? p0, ...(o.jumpTo !== undefined ? { after: { pos: posOfBar(gridOf(tr.analysis), o.jumpTo) } } : {}) });
}

/** Three over four: a beat and a half round and round, then half of it, half again, and straight sixteenths. */
export const POLY_STEPS: [number, number][] = [[1.5, 6 / 16], [0.75, 6 / 16], [0.375, 3 / 16], [0.25, 1 / 16]];
/** Triplets over two bars: 4/3 of a beat three times, 2/3, 1/3, 1/6. */
export const TRIPLET_STEPS: [number, number][] = [[4 / 3, 0.5], [2 / 3, 0.25], [1 / 3, 0.125], [1 / 6, 0.125]];
/** A word: every two beats for two bars, every beat for one, then halves and quarters. */
export const WORD_STEPS: [number, number][] = [[2, 0.5], [1, 0.25], [0.5, 0.125], [0.25, 0.125]];

const words = new WeakMap<AudioBuffer, Map<number, number>>();
/** The word a "word_loop" at `at` (seconds into the song) goes round on, found ahead by the conductor. */
export const setLoopWord = (b: AudioBuffer, at: number, word: number): void => {
  words.set(b, (words.get(b) ?? new Map<number, number>()).set(Math.round(at), word));
};

const F: Record<string, Impl> = {
  // The Low knob killed for the beat(s) before a drop and slammed back on
  // the one. 10 ms edges: an isolator band stepped mid-waveform clicks.
  bass_cut: (_fx, o) => {
    const e = 0.01;
    // A song that is mostly bass keeps some of it: killed, a cut was a
    // second of silence before the drop.
    const tr = o.deck.track;
    const from = o.deck.position(o.t0);
    const secs = (o.t1 - o.t0) * o.deck.rate;
    const left = tr ? bassCutGain(...thinned(tr.buffer, from, secs, EQ_LOW_HZ)) : 0;
    const cut = left > 0 ? Math.max(EQ_KILL_DB, 20 * Math.log10(left)) : EQ_KILL_DB;
    o.deck.automate([
      { side: "out", target: "low", at: o.t0 - e, value: 0 },
      { side: "out", target: "low", at: o.t0 - e, value: cut, until: o.t0 },
      { side: "out", target: "low", at: o.t1 - e, value: cut },
      { side: "out", target: "low", at: o.t1 - e, value: 0, until: o.t1 },
    ]);
    return true;
  },
  echo: (fx, o) => send(fx, o.deck, o.t0, o.t1, 6, 0.7, (i, k) => delayNet(fx.ctx, i, k, frac(o.param) * 4 * o.beat, 0.45)),
  throw: (fx, o) => send(fx, o.deck, o.t0, o.t0 + o.beat, 4, 0.65, (i, k) => delayNet(fx.ctx, i, k, frac(o.param) * 4 * o.beat, 0.4)),
  pingpong: (fx, o) => send(fx, o.deck, o.t0, o.t0 + o.beat, 4, 0.65, (i, k) => {
    // Two delays that feed each other, one on each side.
    const T = frac(o.param) * 4 * o.beat;
    const { ctx } = fx;
    const [l, r, back, pl, pr, out] = [ctx.createDelay(4), ctx.createDelay(4), ctx.createGain(), ctx.createStereoPanner(), ctx.createStereoPanner(), ctx.createGain()];
    const [tone, hp, cross] = [bq(ctx, "lowpass", 5500), bq(ctx, "highpass", 150), ctx.createGain()];
    l.delayTime.value = T;
    r.delayTime.value = T;
    cross.gain.value = 0.62;
    back.gain.value = 0.62;
    pl.pan.value = -0.8;
    pr.pan.value = 0.8;
    i.connect(l);
    l.connect(pl).connect(out);
    l.connect(cross).connect(r);
    r.connect(pr).connect(out);
    r.connect(tone).connect(hp).connect(back).connect(l);
    k.push(l, r, back, pl, pr, out, tone, hp, cross);
    return out;
  }),
  spiral: (fx, o) => send(fx, o.deck, o.t0, o.t0 + o.beat, 3, 0.6, (i, k) => {
    // The delay is wound shorter while it repeats: every repeat is higher and closer than the last.
    const T = Math.min(1, frac(o.param) * 4 * o.beat);
    const d = delayNet(fx.ctx, i, k, T, 0.55) as DelayNode;
    d.delayTime.setValueAtTime(T, o.t0 + T);
    d.delayTime.linearRampToValueAtTime(T / 4, o.t0 + T + 4 * o.beat);
    return d;
  }),
  reverb: (fx, o) => send(fx, o.deck, o.t0, o.t1, 7, o.param === "wash" ? 1 : 0.6, (i, k) => convolver(fx.ctx, i, k, o.param)),
  rev_throw: (fx, o) => send(fx, o.deck, o.t0, o.t0 + o.beat, 7, 0.75, (i, k) => convolver(fx.ctx, i, k, o.param)),

  roll: (_fx, o) => loop(o.deck, o.t0, o.t1, frac(o.param)),
  stutter: (_fx, o) => loop(o.deck, o.t0, o.t1, frac(o.param) * 4, 0.55),
  roll_build: (fx, o) => {
    // 1 -> 1/2 -> 1/4 -> 1/8 -> 1/16 beat loops, accelerating into the drop,
    // with a rising HP filter. A longer roll starts from a whole bar (4
    // bars) or half a bar (2): the build is heard looping before it tightens.
    // A longer one (saved plans have roll_build:4) plays on and rolls its last two bars.
    const t0 = Math.max(o.t0, o.t1 - ROLL_MAX_BARS * 4 * o.beat);
    const ok = rolled(o, t0, rollSteps(Math.round((o.t1 - t0) / (4 * o.beat))));
    if (ok) F.hp_sweep!(fx, { ...o, t0, param: "roll" });
    return ok;
  },

  // The same in threes: the build trips over itself on the way up.
  tri_roll: (fx, o) => {
    const ok = rolled(o, o.t0, TRIPLET_STEPS);
    if (ok) F.hp_sweep!(fx, { ...o, param: "roll" });
    return ok;
  },
  poly_roll: (fx, o) => {
    const ok = rolled(o, o.t0, POLY_STEPS);
    if (ok) F.hp_sweep!(fx, { ...o, param: "roll" });
    return ok;
  },
  // (Without a word found ahead: the bar the singer is in.)
  word_roll: (_fx, o) => {
    const tr = o.deck.track;
    if (!tr) return false;
    const at = o.deck.position(o.t0);
    return rolled(o, o.t0, WORD_STEPS, words.get(tr.buffer)?.get(Math.round(at)) ?? Math.max(0, at - 4 * o.beat * o.deck.rate));
  },
  // The song into a hall that swells as its fader goes down, then silence for the drop.
  wash_out: ({ ctx }, o) => {
    const [tap, wet] = [ctx.createGain(), ctx.createGain()];
    tap.gain.value = 0;
    wet.gain.value = 0;
    tap.gain.setValueAtTime(0, o.t0);
    tap.gain.linearRampToValueAtTime(1, o.t0 + 4 * o.beat);
    tap.gain.setValueAtTime(1, o.t1 - o.beat);
    tap.gain.linearRampToValueAtTime(0, o.t1 - o.beat + 0.02);
    wet.gain.setValueAtTime(WASH_GAIN, o.t0);
    wet.gain.setValueAtTime(WASH_GAIN, o.t1 - 0.03);
    wet.gain.linearRampToValueAtTime(0, o.t1 - 0.005);
    o.deck.slotIn.connect(tap);
    const keep: AudioNode[] = [];
    convolver(ctx, tap, keep, "wash").connect(wet).connect(o.deck.tail);
    release(ctx, o.t1, [tap, wet, ...keep]);
    return true;
  },

  switch_up: (fx, o) => {
    // The pitch fader ridden all the way to another tempo. The song's own
    // build speeds up (or slows down) and arrives on the downbeat where its
    // drop would have been; the next song's drop lands there instead.
    const ratio = o.ratio ?? 1;
    const beats = Math.round((o.t1 - o.t0) / o.beat);
    const { extra, p } = switchCurve(beats, ratio);
    const sec = o.beat * o.deck.rate; // a beat of the song, in its own time
    const from = (p0: number) => Math.max(0, p0 - extra * sec);
    const at = (t: number) => switchAt(beats, ratio, p, (t - o.t0) / (o.t1 - o.t0));
    const ok = o.deck.override(o.t0, o.t1, (a, b, p0) => {
      const s = o.deck.source(o.deck.track!.buffer);
      const steps = beats * 4;
      s.playbackRate.setValueAtTime(o.deck.rate, a);
      for (let k = 1; k <= steps; k++) {
        const t = a + ((b - a) * k) / steps;
        s.playbackRate.linearRampToValueAtTime(o.deck.rate * at(t).speed, t);
      }
      s.start(a, from(p0));
      return [s];
    }, { posFn: (t, p0) => from(p0) + at(t).played * sec });
    // Thin out over the last two bars, so the new drop brings the low end back.
    if (ok) F.hp_sweep!(fx, { ...o, t0: Math.max(o.t0, o.t1 - 8 * o.beat), param: "x" });
    return ok;
  },

  hp_sweep: (fx, o) => insert(fx, o.deck, o.t0, o.t1, (i, k) => {
    // (A roll holds its own level.)
    const alone = o.param !== "roll";
    // A switch-up isn't where the grid says, but its deck knows; and its voice is out by now.
    const ride = o.param === "x";
    const top = o.param === "roll" ? ROLL_TOP_HZ : SWEEP_TOP_HZ;
    const f = bq(fx.ctx, "highpass", 30, 2);
    f.frequency.setValueAtTime(30, o.t0);
    f.frequency.exponentialRampToValueAtTime(top, o.t1);
    i.connect(f);
    k.push(f);
    const tr = o.deck.track;
    if (!alone || !tr) return f;
    // What the filter takes away, the level gives back, beat by beat: a sweep
    // to 5 kHz left the room 23 dB down for the last second before a drop.
    const g = fx.ctx.createGain();
    g.gain.setValueAtTime(1, o.t0);
    const n = Math.max(1, Math.round((o.t1 - o.t0) / o.beat));
    // (Where each beat is, now: a pull-up or a jump later on is not this sweep's.)
    const beats = Array.from({ length: n }, (_, b) => {
      const from = o.deck.position(o.t0 + b * o.beat);
      return { from, secs: ride ? (o.deck.position(o.t0 + (b + 0.9) * o.beat) - from) / 0.9 : o.beat * o.deck.rate };
    });
    spread(fx.ctx, beats.map(({ from, secs }, b) => () => {
      g.gain.linearRampToValueAtTime(makeup(...thinned(tr.buffer, from, secs, sweepHz(top, (b + 0.5) / n), ride)), o.t0 + ((b + 0.5) * (o.t1 - o.t0)) / n);
    }), o.t0);
    f.connect(g);
    k.push(g);
    return g;
  }),
  lp_sweep: (fx, o) => insert(fx, o.deck, o.t0, o.t1, (i, k) => {
    const f = bq(fx.ctx, "lowpass", 20000, 6);
    const mid = (o.t0 + o.t1) / 2;
    f.frequency.setValueAtTime(20000, o.t0);
    f.frequency.exponentialRampToValueAtTime(300, mid);
    f.frequency.exponentialRampToValueAtTime(20000, o.t1);
    i.connect(f);
    k.push(f);
    return f;
  }),
  gate: (fx, o) => insert(fx, o.deck, o.t0, o.t1, (i, k) => {
    const pats: Record<string, string> = { trance: "x.x.x.x.x.x.x.x.", half: "xxxxxxxx........", offbeat: "..x...x...x...x.", chop: "x.xx.x.xx.x.xxx." };
    const pat = pats[o.param] ?? pats.trance!;
    const g = fx.ctx.createGain();
    g.gain.value = 0;
    const step = (4 * o.beat) / pat.length;
    let n = 0;
    // Each open step ramps in and out over a few ms: a gain step mid-waveform
    // is a click, and a trance gate is 16 of them a bar.
    const ramp = Math.min(0.004, step * 0.1);
    g.gain.setValueAtTime(0, o.t0);
    for (let t = o.t0; t < o.t1 - 1e-4; t += step, n++) {
      if (pat[n % pat.length] !== "x") continue;
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(1, t + ramp);
      g.gain.setValueAtTime(1, t + step * 0.75 - ramp);
      g.gain.linearRampToValueAtTime(0, t + step * 0.75);
    }
    i.connect(g);
    k.push(g);
    return g;
  }),
  flanger: (fx, o) => insert(fx, o.deck, o.t0, o.t1, (i, k) => {
    const out = fx.ctx.createGain();
    const dry = fx.ctx.createGain();
    dry.gain.value = 0.75;
    const d = fx.ctx.createDelay(0.05);
    const fb = fx.ctx.createGain();
    const [base, depth, hz, f] = o.param === "jet" ? [0.003, 0.0027, 1 / (8 * o.beat), 0.85] : [0.004, 0.0025, 0.2, 0.6];
    d.delayTime.value = base;
    fb.gain.value = f;
    i.connect(dry).connect(out);
    i.connect(d);
    d.connect(fb).connect(d);
    d.connect(out);
    k.push(out, dry, d, fb, ...lfo(fx.ctx, hz, depth, d.delayTime, o.t0, o.t1));
    return out;
  }),
  phaser: (fx, o) => insert(fx, o.deck, o.t0, o.t1, (i, k) => {
    const out = fx.ctx.createGain();
    const dry = fx.ctx.createGain();
    dry.gain.value = 0.8;
    i.connect(dry).connect(out);
    let node: AudioNode = i;
    const n = o.param === "fast" ? 6 : 4;
    for (let s = 0; s < n; s++) {
      const ap = bq(fx.ctx, "allpass", 900, 0.6);
      node.connect(ap);
      node = ap;
      k.push(ap, ...lfo(fx.ctx, o.param === "fast" ? 1.4 : 0.3, 700, ap.frequency, o.t0, o.t1));
    }
    node.connect(out);
    k.push(out, dry);
    return out;
  }),
  crush: (fx, o) => insert(fx, o.deck, o.t0, o.t1, (i, k) => {
    const n = new AudioWorkletNode(fx.ctx, "selecta-crusher", { outputChannelCount: [2] });
    n.parameters.get("bits")!.value = Number(o.param);
    n.parameters.get("factor")!.value = Number(o.param) <= 4 ? 6 : 2;
    const g = fx.ctx.createGain();
    g.gain.value = 0.8;
    i.connect(n).connect(g);
    k.push(n, g);
    return g;
  }),

  tape_stop: (_fx, o) => {
    const tr = o.deck.track;
    if (!tr) return false;
    return o.deck.override(o.t0, o.t1 + o.beat, (a, b, p0) => {
      const s = o.deck.source(tr.buffer);
      s.playbackRate.setValueAtTime(o.deck.rate, a);
      s.playbackRate.exponentialRampToValueAtTime(0.01, a + (o.t1 - o.t0));
      s.start(a, p0);
      s.stop(b);
      return [s];
    }, { posFn: (t, p0) => p0 + (t - o.t0) * 0.5 });
  },
  backspin: (_fx, o) => spin(o, "slip"),
  scratch: (fx, o) => {
    const tr = o.deck.track;
    if (!tr) return false;
    const kind = o.param as Scratch;
    return o.deck.override(o.t0, o.t1, (a, b, p0) => {
      const chs = renderScratch(tr.buffer, p0, b - a, o.beat, kind);
      const buf = fx.ctx.createBuffer(chs.length, chs[0]!.length, tr.buffer.sampleRate);
      chs.forEach((c, i) => buf.copyToChannel(c as Float32Array<ArrayBuffer>, i));
      // As loud as the song around it: whatever is under the needle.
      const before = Math.min(p0, 4 * o.beat * o.deck.rate);
      const g = fx.ctx.createGain();
      g.gain.value = makeup(levelOf(tr.buffer, p0 - before, before), levelOf(buf, 0, b - a));
      const s = o.deck.source(buf, 1);
      s.disconnect();
      s.connect(g).connect(o.deck.input);
      s.start(a, 0);
      return [s];
    }, { posFn: (t, p0) => p0 + hand(kind, t - o.t0, o.beat).pos });
  },
  rewind: (fx, o) => {
    // "Pull up!": wheel the record back with a rising-then-falling whirr, then
    // drop back in N bars earlier, on the grid (the build and drop come round again).
    const tr = o.deck.track;
    if (!tr) return false;
    // (Fired on a bar line, the bar can read as 71.9999: round it, don't floor it.)
    const back = o.jumpTo ?? Math.max(0, Math.floor(o.deck.bar(o.t0) + 1e-3) - frac(o.param));
    const dur = o.t1 - o.t0;
    return o.deck.override(o.t0, o.t1, (a, _b, p0) => {
      // The whirr takes 60% of the window, then a breath of silence: the drop
      // landing again out of nothing is the pull-up. (A whirr filling the
      // whole bar at full level ran straight into it, and the second drop hit
      // no harder than the first.) At most 5x speed while it spins.
      // (Where a bar is long, no longer a breath than that: it was 1.6 s of nothing at 87 BPM.)
      const spin = Math.max(dur * 0.6, dur - 0.55);
      const s = o.deck.source(o.deck.reversedBefore(p0, spin * 3.5)!, 1);
      s.playbackRate.setValueAtTime(0.3, a);
      s.playbackRate.exponentialRampToValueAtTime(5, a + spin * 0.55);
      s.playbackRate.exponentialRampToValueAtTime(0.05, a + spin);
      // Its slowing tail is a low rumble ~10 dB under the drop: fade it, or
      // the breath before the drop isn't silent (measured in a real set).
      const g = fx.ctx.createGain();
      s.disconnect();
      s.connect(g).connect(o.deck.input);
      g.gain.setValueAtTime(1, a + spin * 0.65);
      g.gain.exponentialRampToValueAtTime(0.001, a + spin);
      s.start(a, 0);
      s.stop(a + spin);
      return [s];
    }, { after: { pos: posOfBar(gridOf(tr.analysis), back) }, posFn: (t, p0) => p0 - (t - o.t0) * 2.5 });
  },

  cut: (fx, o) => {
    // A breakdown cut short: on the downbeat the song goes on N bars later,
    // what it was playing fading out underneath over a beat.
    const tr = o.deck.track;
    if (!tr) return false;
    const grid = gridOf(tr.analysis);
    const to = posOfBar(grid, Math.round(o.deck.bar(o.t0)) + Number(o.param));
    const bar = (o.t1 - o.t0) * o.deck.rate;
    if (to + bar >= tr.buffer.duration) return false;
    return o.deck.override(o.t0, o.t1, (a, _b, p0) => {
      const on = o.deck.source(tr.buffer);
      on.start(a, to);
      const old = o.deck.source(tr.buffer);
      const g = fx.ctx.createGain();
      g.gain.value = 0.5;
      g.gain.setValueAtTime(0.5, a);
      g.gain.linearRampToValueAtTime(0, a + o.beat);
      old.disconnect();
      old.connect(g).connect(o.deck.input);
      old.start(a, p0);
      return [on, old];
    }, { after: { pos: to + bar }, posFn: (t) => to + (t - o.t0) * o.deck.rate });
  },

  riser: (fx, o) => {
    const { ctx } = fx;
    const n = ctx.createBufferSource();
    n.buffer = noise(ctx);
    n.loop = true;
    const f = bq(ctx, "bandpass", 300, 2.5);
    const g = ctx.createGain();
    f.frequency.setValueAtTime(250, o.t0);
    f.frequency.exponentialRampToValueAtTime(9000, o.t1);
    g.gain.setValueAtTime(0.0001, o.t0);
    // A hint of air under the build, not a wall of hiss over the track (it peaked at 0.5).
    g.gain.exponentialRampToValueAtTime(0.16, o.t1 - 0.02);
    g.gain.linearRampToValueAtTime(0, o.t1);
    n.connect(f).connect(g).connect(fx.master);
    n.start(o.t0);
    n.stop(o.t1 + 0.05);
    release(ctx, o.t1, [n, f, g]);
    return true;
  },
  mobius: (fx, o) => {
    // Sines an octave apart that climb (or fall) together, loud only in the
    // middle of their range: always rising, never arriving.
    const { ctx } = fx;
    const out = ctx.createGain();
    out.gain.setValueAtTime(0.0001, o.t0);
    out.gain.exponentialRampToValueAtTime(0.09, o.t1 - 0.02);
    out.gain.linearRampToValueAtTime(0, o.t1);
    out.connect(fx.master);
    const nodes: AudioNode[] = [out];
    const [low, span, climb, N] = [110, 5, 2, 33]; // octaves, over the whole effect
    const down = o.param === "down";
    for (let v = -climb; v < span; v++) {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      const [from, to] = down ? [v + climb, v] : [v, v + climb];
      osc.frequency.setValueAtTime(low * 2 ** from, o.t0);
      osc.frequency.exponentialRampToValueAtTime(low * 2 ** to, o.t1);
      const bell = Float32Array.from({ length: N }, (_, i) => {
        const oct = from + ((to - from) * i) / (N - 1);
        return oct <= 0 || oct >= span ? 0 : Math.sin((Math.PI * oct) / span) ** 2;
      });
      g.gain.value = 0;
      g.gain.setValueCurveAtTime(bell, o.t0, o.t1 - o.t0);
      osc.connect(g).connect(out);
      osc.start(o.t0);
      osc.stop(o.t1 + 0.02);
      nodes.push(osc, g);
    }
    release(ctx, o.t1, nodes);
    return true;
  },
  solo: (_fx, o) => {
    // The stem buttons. (A part a hand has switched off stays off: nothing is pressed.)
    const { deck } = o;
    const voice = o.param === "voice";
    if (voice ? !deck.hasStems : !deck.hasDrums) return false;
    const parts = voice ? (["inst"] as const) : (["music", "vox"] as const);
    if ((["inst", "vox"] as const).some((p) => deck.stemLevel(p) < 0.99) || (deck.hasDrums && (["music", "drums"] as const).some((p) => deck.stemLevel(p) < 0.99))) return false;
    const e = 0.008;
    deck.automate(parts.flatMap((target) => [
      { side: "out" as const, target, at: o.t0 - e, value: 1 },
      { side: "out" as const, target, at: o.t0 - e, value: 0, until: o.t0 },
      { side: "out" as const, target, at: o.t1 - e, value: 0 },
      { side: "out" as const, target, at: o.t1 - e, value: 1, until: o.t1 },
    ]));
    return true;
  },
  impact: (fx, o) => {
    const { ctx } = fx;
    const t = o.t0;
    const nodes: AudioNode[] = [];
    if (o.param === "boom") nodes.push(...kick(ctx, fx.master, t, 1));
    const n = ctx.createBufferSource();
    n.buffer = noise(ctx);
    const f = bq(ctx, o.param === "crash" ? "highpass" : "lowpass", o.param === "crash" ? 3000 : 2500);
    const g = ctx.createGain();
    env(g.gain, t, 0.002, 0.02, o.param === "crash" ? 1.1 : 0.6, o.param === "crash" ? 0.16 : 0.22);
    const cv = ctx.createConvolver();
    cv.buffer = impulse(ctx, "hall");
    const wet = ctx.createGain();
    wet.gain.value = 0.3;
    n.connect(f).connect(g).connect(fx.master);
    g.connect(cv).connect(wet).connect(fx.master);
    n.start(t);
    n.stop(t + 2.5);
    release(ctx, t + 4, [n, f, g, cv, wet, ...nodes]);
    return true;
  },
  sub_drop: (fx, o) => {
    const { ctx } = fx;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.frequency.setValueAtTime(95, o.t0);
    osc.frequency.exponentialRampToValueAtTime(28, o.t1);
    env(g.gain, o.t0, 0.005, (o.t1 - o.t0) * 0.3, (o.t1 - o.t0) * 0.7, 0.9);
    osc.connect(g).connect(fx.master);
    osc.start(o.t0);
    osc.stop(o.t1 + 0.05);
    release(ctx, o.t1, [osc, g]);
    return true;
  },
  horn: (fx, o) => {
    const b = o.beat;
    if (o.param === "single") horn(fx, o.t0, b * 2);
    else {
      horn(fx, o.t0, b / 2.6);
      horn(fx, o.t0 + b / 2, b / 2.6);
      horn(fx, o.t0 + b, b * 1.6);
    }
    return true;
  },
  siren: (fx, o) => {
    const { ctx } = fx;
    const dur = o.t1 - o.t0;
    const osc = ctx.createOscillator();
    osc.type = "square";
    osc.frequency.value = 600;
    const sweep = lfo(ctx, 1 / o.beat, -350, osc.frequency, o.t0, o.t1, "sawtooth");
    const g = ctx.createGain();
    env(g.gain, o.t0, 0.05, dur - 0.3, 0.25, 0.09);
    const d = ctx.createDelay(2);
    d.delayTime.value = o.beat * 0.75;
    const fb = ctx.createGain();
    fb.gain.value = 0.5;
    const lp = bq(ctx, "lowpass", 3500);
    osc.connect(lp).connect(g).connect(fx.master);
    g.connect(d);
    d.connect(fb).connect(d);
    d.connect(fx.master);
    osc.start(o.t0);
    osc.stop(o.t1 + 0.05);
    release(ctx, o.t1 + 4, [osc, g, d, fb, lp, ...sweep]);
    return true;
  },
};

function spin(o: FireOptions & { t0: number; t1: number; beat: number }, after: "slip" | "stop"): boolean {
  const tr = o.deck.track;
  if (!tr) return false;
  const dur = o.t1 - o.t0;
  return o.deck.override(o.t0, o.t1, (a, _b, p0) => {
    const s = o.deck.source(o.deck.reversedBefore(p0, dur * o.deck.rate * 3.2)!, o.deck.rate * 3);
    s.playbackRate.setValueAtTime(o.deck.rate * 3.2, a);
    s.playbackRate.exponentialRampToValueAtTime(0.02, a + dur);
    s.start(a, 0);
    return [s];
  }, { after, posFn: (t, p0) => p0 - (t - o.t0) * 1.5 });
}

function env(p: AudioParam, t: number, a: number, hold: number, rel: number, peak: number) {
  p.setValueAtTime(0.0001, t);
  p.linearRampToValueAtTime(peak, t + a);
  p.setValueAtTime(peak, t + a + hold);
  p.exponentialRampToValueAtTime(0.0001, t + a + hold + rel);
}

function kick(ctx: BaseAudioContext, out: AudioNode, t: number, level: number): AudioNode[] {
  const o = ctx.createOscillator();
  const g = ctx.createGain();
  o.frequency.setValueAtTime(160, t);
  o.frequency.exponentialRampToValueAtTime(42, t + 0.15);
  env(g.gain, t, 0.002, 0.02, 0.3, 0.9 * level);
  o.connect(g).connect(out);
  o.start(t);
  o.stop(t + 0.6);
  return [o, g];
}

function horn(fx: FxContext, t: number, dur: number) {
  const { ctx } = fx;
  const g = ctx.createGain();
  const f = bq(ctx, "bandpass", 1400, 0.6);
  const nodes: AudioNode[] = [g, f];
  for (const [mul, det] of [[1, 0], [1, 7], [1.5, -4], [2, 3]] as const) {
    const o = ctx.createOscillator();
    o.type = "sawtooth";
    o.detune.value = det;
    o.frequency.setValueAtTime(400 * mul, t);
    o.frequency.linearRampToValueAtTime(466 * mul, t + 0.06);
    o.connect(f);
    o.start(t);
    o.stop(t + dur + 0.1);
    nodes.push(o);
  }
  env(g.gain, t, 0.015, Math.max(0.01, dur - 0.06), 0.08, 0.2);
  f.connect(g).connect(fx.master);
  release(ctx, t + dur + 0.3, nodes);
}

/** Families implemented here, for the catalog-coverage test. */
export const FAMILIES = Object.keys(F);

/**
 * Fire one effect by catalog id (`family:param`). Returns false if the family
 * is unknown or the deck can't take it right now (e.g. already mid-roll).
 */
export function fire(fx: FxContext, id: string, o: FireOptions): boolean {
  const [family, param = ""] = id.split(":");
  const impl = F[family ?? ""];
  const tr = o.deck.track;
  if (!impl || !tr) return false;
  const beat = o.deck.beatSec(o.deck.bar(Math.max(o.at, fx.ctx.currentTime)));
  const t0 = Math.max(o.at, fx.ctx.currentTime + 0.01);
  try {
    return impl(fx, { ...o, param, t0, t1: t0 + o.beats * beat, beat });
  } catch (e) {
    console.warn("fx failed", id, e);
    return false;
  }
}

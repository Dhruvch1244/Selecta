// One deck: buffer playback on a beat grid, plus its mixer channel strip
// (trim, 3-band kill EQ, sweep filter, fader). Everything is scheduled on the
// AudioContext clock; nothing here uses setTimeout for audio timing.

import type { Analysis } from "@selecta/protocol";
import { type BaseLine, type GridSpec, barOfPos, beatAtBar, gridOf, nextGrid, posAt, posOfBar, timeOfPos } from "./grid";
import { type MeterState, newMeter, stepMeter } from "./meter";
import { type Waveform, waveformOf } from "./waveform";
import { loopBuffer } from "./loop";
import { type PartGains, switchPart } from "./stems";
import type { Move, Target } from "./schedule";

export type DeckId = "A" | "B";
/** The loop decks that layer other songs over A/B (see conductor layers). */
export type LayerDeckId = "C" | "D";
/** Any of the four decks: A/B carry the set, C/D layer over them (or play whatever you load). */
export type AnyDeckId = DeckId | LayerDeckId;
export const DECK_IDS: readonly AnyDeckId[] = ["A", "B", "C", "D"];
export type Band = "low" | "mid" | "high";

export interface LoadedTrack {
  id: string;
  artist: string;
  title: string;
  /** 2 channels, 4 for a stem track (instrumental L/R, vocals L/R) or 6 with drums (music, vocals, drums; see stems.ts). */
  buffer: AudioBuffer;
  analysis: Analysis;
  /** Loudness of the vocal stem alone (LUFS, before trim), for the isolation lift. */
  voxLufs?: number;
}

/**
 * Where a vocal on its own should sit (LUFS, after the track's trim): a
 * hair under the beds it's sung over. A stem's vocal alone is several dB
 * under its full mix, so rap vocals in acapella builds, bootlegs or a VOX
 * solo were buried under the other deck's beat.
 */
export const VOCAL_ALONE_LUFS = -12;
/** The isolation lift never adds more than this. */
export const MAX_VOX_LIFT_DB = 9;

/** dB the vocal stem is lifted by when the instrumental is muted. */
export function voxLiftDb(voxLufs: number | undefined, gainDb: number): number {
  if (voxLufs === undefined || !Number.isFinite(voxLufs) || voxLufs < -60) return 0;
  return Math.max(0, Math.min(MAX_VOX_LIFT_DB, VOCAL_ALONE_LUFS - (voxLufs + gainDb)));
}

/** `inst` is everything but the vocal; `music` and `drums` are its two parts (6-channel tracks). */
export type Stem = "vox" | "inst" | "music" | "drums";

const DECLICK = 0.004;
/** dB to linear for isolator bands; at or below the kill level the band is fully off. */
export const dbToGain = (db: number): number => (db <= EQ_KILL_DB ? 0 : Math.pow(10, db / 20));
/** Full kill: -40 dB is inaudible under a playing deck and avoids denormal tails. */
export const EQ_KILL_DB = -40;
/** Where the low band ends. */
export const EQ_LOW_HZ = 250;

export class Deck {
  readonly id: AnyDeckId;
  track: LoadedTrack | null = null;
  wave: Waveform | null = null;
  meter: MeterState = newMeter();

  private readonly ctx: BaseAudioContext;
  private src: AudioBufferSourceNode | null = null;
  private base: BaseLine = { t: 0, pos: 0, rate: 1 };
  private stoppedAt = Infinity;
  /** When the current playback started (or is scheduled to). */
  private startAt = 0;
  private readonly vca: GainNode;
  private readonly trimNode: GainNode;
  /**
   * Stem gains (linear). On a 2-channel track `inst` is the whole track and
   * `vox` has nothing to do; on a 4-channel one `music` is the whole
   * instrumental and `drums` has nothing to do. `music` and `drums` feed `inst`.
   */
  private readonly stem: Record<Stem, GainNode>;
  /** The last press of a stem button, and the gains it is on its way to. */
  private switched: { at: number; gains: PartGains } | null = null;
  /**
   * The isolation lift: the vocal stem's gain is `lift` when the
   * instrumental is muted and 1 when it plays, following the instrumental's
   * level continuously. Its intrinsic value is the lift, and
   * (1 - lift) x instrumental level is added through `instProbe`, a second
   * param that every instrumental change is mirrored onto.
   */
  private readonly voxIso: GainNode;
  private readonly instProbe: GainNode;
  private readonly isoScale: GainNode;
  /** Isolator band gains (linear; 0 = full kill). */
  private readonly eq: Record<Band, GainNode>;
  private readonly eqIn: GainNode;
  readonly slotIn: GainNode;
  readonly slotOut: GainNode;
  readonly tail: GainNode;
  private readonly slotDry: GainNode;
  private insertWindows: [number, number][] = [];
  /** End of the current playback override (loop roll, backspin...): another can't start before it. */
  busyUntil = 0;
  private ov: { t0: number; t1: number; posFn: ((t: number) => number) | null } | null = null;
  /**
   * The base line before a scheduled jump (a pull-up), until the jump: the
   * new one is set when the effect is scheduled, up to a second early, and
   * the deck mustn't read as if it had already jumped.
   */
  private before: { until: number; from: number; base: BaseLine } | null = null;
  private readonly bandSum: GainNode;
  private readonly filterHp: BiquadFilterNode;
  private readonly filterLp: BiquadFilterNode;
  readonly fader: GainNode;
  /** Crossfader gain, after the channel fader (the engine sets it from the crossfader position). */
  readonly xfade: GainNode;
  /** Headphone cue: pre-fader, post-EQ/filter, as on a club mixer (0 = off; the engine wires it to the cue bus). */
  readonly cueSend: GainNode;
  private readonly echoSend: GainNode;
  private readonly echoDelay: DelayNode;
  private readonly analyser: AnalyserNode;
  private readonly meterBuf: Float32Array<ArrayBuffer>;

  constructor(ctx: BaseAudioContext, id: AnyDeckId, out: AudioNode) {
    this.ctx = ctx;
    this.id = id;
    this.vca = ctx.createGain();
    this.trimNode = ctx.createGain();
    const band = (type: BiquadFilterType, freq: number) => {
      const f = ctx.createBiquadFilter();
      f.type = type;
      f.frequency.value = freq;
      return f;
    };
    // 3-band isolator, as on club DJ mixers: the signal is split by 4th-order
    // Linkwitz-Riley crossovers (two cascaded Butterworth biquads) at 250 Hz
    // and 2.5 kHz, each band gets its own gain, and the bands are summed.
    // Unlike shelving EQs, a kill really removes its band (the old
    // -40 dB low shelf also dulled the low mids, so bass swaps sounded muddy).
    const lr4 = (type: BiquadFilterType, freq: number): [BiquadFilterNode, BiquadFilterNode] => {
      const a = band(type, freq);
      const b = band(type, freq);
      // Butterworth. Web Audio gives lowpass/highpass Q *in dB*: a linear 0.7071
      // here is read as +0.7 dB resonance, and measured as +2..4 dB bumps
      // around both crossovers. 20*log10(1/sqrt 2) = -3.0103 dB is the real thing.
      a.Q.value = b.Q.value = 20 * Math.log10(Math.SQRT1_2);
      a.connect(b);
      return [a, b];
    };
    const split = ctx.createGain();
    this.bandSum = ctx.createGain();
    this.eq = { low: ctx.createGain(), mid: ctx.createGain(), high: ctx.createGain() };
    const [l1, l2] = lr4("lowpass", EQ_LOW_HZ);
    split.connect(l1);
    l2.connect(this.eq.low).connect(this.bandSum);
    const [m1, m2] = lr4("highpass", EQ_LOW_HZ);
    const [m3, m4] = lr4("lowpass", 2500);
    split.connect(m1);
    m2.connect(m3);
    m4.connect(this.eq.mid).connect(this.bandSum);
    const [h1, h2] = lr4("highpass", 2500);
    split.connect(h1);
    h2.connect(this.eq.high).connect(this.bandSum);
    this.eqIn = split;
    this.filterHp = band("highpass", 10);
    this.filterLp = band("lowpass", 22000);
    this.filterHp.Q.value = this.filterLp.Q.value = 0.9;
    this.fader = ctx.createGain();
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 1024;
    this.meterBuf = new Float32Array(this.analyser.fftSize);
    // Stems: split the (up to) 6-channel source into music, vocal and drum
    // pairs, each with its own gain, then sum. Music and drums go through
    // `inst` (the instrumental), so every move written for two stems still
    // works. A 2-channel track lands entirely on the music pair (discrete
    // up-mix zero-fills the rest).
    const split6 = ctx.createChannelSplitter(6);
    split6.channelInterpretation = "discrete";
    this.stem = { inst: ctx.createGain(), vox: ctx.createGain(), music: ctx.createGain(), drums: ctx.createGain() };
    const musicM = ctx.createChannelMerger(2);
    const voxM = ctx.createChannelMerger(2);
    const drumsM = ctx.createChannelMerger(2);
    split6.connect(musicM, 0, 0);
    split6.connect(musicM, 1, 1);
    split6.connect(voxM, 2, 0);
    split6.connect(voxM, 3, 1);
    split6.connect(drumsM, 4, 0);
    split6.connect(drumsM, 5, 1);
    musicM.connect(this.stem.music).connect(this.stem.inst);
    drumsM.connect(this.stem.drums).connect(this.stem.inst);
    this.stem.inst.connect(this.trimNode);
    this.voxIso = ctx.createGain();
    this.instProbe = ctx.createGain();
    this.isoScale = ctx.createGain();
    this.isoScale.gain.value = 0;
    const one = ctx.createConstantSource();
    one.connect(this.instProbe).connect(this.isoScale).connect(this.voxIso.gain);
    one.start();
    voxM.connect(this.stem.vox).connect(this.voxIso).connect(this.trimNode);
    this.vca.channelCountMode = "explicit";
    this.vca.channelCount = 6;
    this.vca.channelInterpretation = "discrete";
    this.vca.connect(split6);
    this.trimNode.connect(this.eqIn);
    // FX slot after the filters: inserts mute `slotDry` for their window and
    // feed `slotOut` themselves; sends tap `slotIn` and return on `tail`,
    // which is post-fader so echo/reverb tails ring on after a fader cut.
    this.slotIn = ctx.createGain();
    this.slotDry = ctx.createGain();
    this.slotOut = ctx.createGain();
    this.tail = ctx.createGain();
    this.bandSum.connect(this.filterHp).connect(this.filterLp).connect(this.slotIn);
    this.xfade = ctx.createGain();
    this.cueSend = ctx.createGain();
    this.cueSend.gain.value = 0;
    this.slotIn.connect(this.slotDry).connect(this.slotOut).connect(this.fader).connect(this.xfade).connect(out);
    this.slotOut.connect(this.cueSend);
    this.tail.connect(out);
    this.fader.connect(this.analyser);
    // Echo send taps pre-fader and returns straight to the mix bus, so an
    // echo-out tail keeps ringing after this deck's fader is cut.
    this.echoSend = ctx.createGain();
    this.echoSend.gain.value = 0;
    this.echoDelay = ctx.createDelay(4);
    const fb = ctx.createGain();
    fb.gain.value = 0.42; // three or four repeats, then gone (0.58 rang on over the next song)
    const tone = ctx.createBiquadFilter();
    tone.type = "lowpass";
    tone.frequency.value = 5000;
    this.filterLp.connect(this.echoSend).connect(this.echoDelay);
    this.echoDelay.connect(tone).connect(fb).connect(this.echoDelay);
    this.echoDelay.connect(out);
  }

  get grid(): GridSpec | null {
    return this.track ? gridOf(this.track.analysis) : null;
  }
  /** True when the loaded track has a vocal stem (vox/inst are separable). */
  get hasStems(): boolean {
    return (this.track?.buffer.numberOfChannels ?? 0) >= 4;
  }
  /** True when the loaded track also has a drum stem (music/drums are separable). */
  get hasDrums(): boolean {
    return (this.track?.buffer.numberOfChannels ?? 0) >= 6;
  }
  /**
   * Audible right now. A deck whose stop is *scheduled* (the outgoing deck
   * of a transition) is still playing until then: FX and the FX pad must
   * keep working on it, and an earlier stop must still be able to reach it.
   */
  get playing(): boolean {
    const now = this.ctx.currentTime;
    // Not before a scheduled start either (an incoming deck is armed a phrase
    // early). Its own field: overrides move `base` (a jump lands at t1).
    return this.src !== null && now >= this.startAt - 0.002 && now < this.stoppedAt;
  }
  /** Context time being heard now (the engine accounts for output latency); visuals use it. */
  heardTime: () => number = () => this.ctx.currentTime;

  /** Context time playback stops (Infinity while nothing is scheduled). */
  get stopsAt(): number {
    return this.stoppedAt;
  }
  /** Has a source with no stop scheduled: playing, or scheduled to start. */
  get armed(): boolean {
    return this.src !== null && this.stoppedAt === Infinity;
  }
  get rate(): number {
    return this.base.rate;
  }
  /** Current tempo after pitch/rate, in BPM. */
  get bpm(): number {
    if (!this.track) return 0;
    const a = this.track.analysis;
    return (a.change && this.bar() >= a.change.bar ? 60 / a.change.beat : a.bpm) * this.base.rate;
  }
  /** Seconds a beat lasts at this deck's rate, at bar `bar` (a track can switch tempo part-way). */
  beatSec(bar: number): number {
    return beatAtBar(this.gridOrThrow(), bar) / this.base.rate;
  }

  load(track: LoadedTrack): void {
    this.switched = null;
    this.stop();
    this.src = null;
    if (track.buffer.numberOfChannels === 1) {
      // The stem path maps channels discretely, so a mono file must be made
      // stereo here or it would play on the left only.
      const st = this.ctx.createBuffer(2, track.buffer.length, track.buffer.sampleRate);
      const m = track.buffer.getChannelData(0);
      st.copyToChannel(m, 0);
      st.copyToChannel(m, 1);
      track = { ...track, buffer: st };
    }
    this.track = track;
    const lift = Math.pow(10, voxLiftDb(track.voxLufs, track.analysis.gainDb) / 20);
    this.voxIso.gain.value = lift;
    this.isoScale.gain.value = 1 - lift;
    this.busyUntil = 0;
    this.before = null;
    this.ov = null;
    this.loop = null;
    this.wave = waveformOf(track.buffer);
    this.base = { t: this.ctx.currentTime, pos: posOfBar(this.gridOrThrow(), track.analysis.startBar), rate: 1 };
    this.stoppedAt = this.ctx.currentTime;
    // Loudness normalisation from analysis; the trim knob adds on top.
    this.setTrimDb(0);
  }

  /** Position in track seconds at context time `t` (defaults to now). Frozen while stopped. */
  position(t = this.ctx.currentTime): number {
    const tt = Math.min(t, this.stoppedAt);
    if (this.ov?.posFn && tt >= this.ov.t0 && tt < this.ov.t1) return this.ov.posFn(tt);
    if (this.before && tt < this.before.until) return posAt(this.before.base, tt);
    return posAt(this.base, tt);
  }
  bar(t = this.ctx.currentTime): number {
    const g = this.grid;
    return g ? barOfPos(g, this.position(t)) : 0;
  }
  timeOfBar(bar: number): number {
    const pos = posOfBar(this.gridOrThrow(), bar);
    // Before a scheduled jump, a bar it hasn't reached yet comes on the old
    // line; one it already passed comes round again after the jump.
    const b = this.before;
    const now = this.ctx.currentTime;
    if (b && now < b.until && pos < b.from) {
      const t = timeOfPos(b.base, pos);
      if (t >= now) return t;
    }
    return timeOfPos(this.base, pos);
  }
  nextBeat(beats = 1, after = this.ctx.currentTime): number {
    return nextGrid(this.gridOrThrow(), this.base, after, beats);
  }

  play(at = this.ctx.currentTime, from = this.position()): void {
    if (!this.track || (this.src && this.stoppedAt === Infinity)) return;
    const when = Math.max(at, this.ctx.currentTime);
    // A previous scheduled stop's fade must not land on this playback.
    this.vca.gain.cancelScheduledValues(when);
    this.base = { t: when, pos: from, rate: this.base.rate };
    this.before = null;
    const s = this.ctx.createBufferSource();
    s.buffer = this.track.buffer;
    s.playbackRate.value = this.base.rate;
    s.connect(this.vca);
    this.vca.gain.setValueAtTime(0, when);
    this.vca.gain.linearRampToValueAtTime(1, when + DECLICK);
    s.start(when, Math.max(0, from));
    s.onended = () => {
      if (this.src === s) {
        this.src = null;
        this.stoppedAt = Math.min(this.stoppedAt, this.ctx.currentTime);
      }
    };
    this.src = s;
    this.stoppedAt = Infinity;
    this.startAt = when;
  }

  stop(at = this.ctx.currentTime): void {
    if (!this.src) return;
    const when = Math.max(at, this.ctx.currentTime);
    if (when >= this.stoppedAt) return; // already stopping sooner
    // Replaces any later scheduled stop (an earlier stop always wins).
    this.vca.gain.cancelScheduledValues(when);
    this.vca.gain.setValueAtTime(1, when);
    this.vca.gain.linearRampToValueAtTime(0, when + DECLICK);
    try {
      this.src.stop(when + DECLICK);
    } catch {
      // already ended
    }
    this.stoppedAt = when;
  }

  /** Jump to a track position, keeping play state (quantised callers pass a grid time). */
  seek(pos: number, at = this.ctx.currentTime): void {
    const was = this.armed;
    this.stop(at);
    this.src = null;
    this.base = { t: Math.max(at, this.ctx.currentTime), pos, rate: this.base.rate };
    this.before = null;
    this.stoppedAt = this.base.t;
    if (was) this.play(this.base.t, pos);
  }

  /** Change playback rate at a grid-safe instant, re-anchoring the base line so the grid stays continuous. */
  setRate(rate: number, at = this.ctx.currentTime): void {
    // (A loop that starts on the next beat takes the new rate with it.)
    const when = Math.max(at, this.ctx.currentTime, this.loop ? (this.ov?.t0 ?? 0) : 0);
    const pos = this.position(when);
    if (this.loop && this.ov) {
      // Round the loop from where it is, at the new rate.
      const { a, len } = this.loop;
      this.ov = { ...this.ov, posFn: (t) => a + ((((pos - a + (t - when) * rate) % len) + len) % len) };
    }
    const b = this.before;
    if (b && when < b.until) {
      // Before a scheduled jump: both lines take the new rate, the jump stays.
      b.base = { t: when, pos, rate };
      this.base = { ...this.base, rate };
    } else this.base = { t: when, pos, rate };
    this.src?.playbackRate.setValueAtTime(rate, when);
  }

  setTrimDb(db: number): void {
    const norm = this.track?.analysis.gainDb ?? 0;
    this.trimNode.gain.setTargetAtTime(Math.pow(10, (norm + db) / 20), this.ctx.currentTime, 0.01);
  }
  setEq(band: Band, db: number): void {
    this.eq[band].gain.setTargetAtTime(dbToGain(db), this.ctx.currentTime, 0.008);
  }
  /** -1..1: negative sweeps a low-pass down, positive a high-pass up, 0 is bypass. */
  setFilter(v: number): void {
    const t = this.ctx.currentTime;
    const lp = v < 0 ? 22000 * Math.pow(250 / 22000, -v) : 22000;
    const hp = v > 0 ? 10 * Math.pow(6000 / 10, v) : 10;
    this.filterLp.frequency.setTargetAtTime(lp, t, 0.01);
    this.filterHp.frequency.setTargetAtTime(hp, t, 0.01);
  }
  /** Stem level 0..1 (a kill is 0). */
  setStem(stem: Stem, v: number): void {
    for (const p of this.stemParams(stem)) p.setTargetAtTime(v, this.ctx.currentTime, 0.008);
  }
  /** The music or the drums on or off by hand; the other one stays as it is. */
  setPart(part: "music" | "drums", on: boolean): void {
    if (!this.hasDrums) return part === "music" ? this.setStem("inst", on ? 1 : 0) : undefined;
    // (Two buttons pressed at once: the gains haven't moved yet for the second.)
    const now = this.ctx.currentTime;
    const was = this.switched && now - this.switched.at < 0.1 ? this.switched.gains : { inst: this.stemLevel("inst"), music: this.stemLevel("music"), drums: this.stemLevel("drums") };
    const g = switchPart(was, part, on);
    this.switched = { at: now, gains: g };
    for (const s of ["inst", "music", "drums"] as const) this.setStem(s, g[s]);
  }
  /** Whether the music or the drums can be heard, a set's own moves included. */
  hearsPart(part: "music" | "drums"): boolean {
    return this.stemLevel("inst") * this.stemLevel(part) > 0.5;
  }
  /** A stem's gain, plus the isolation probe that mirrors the instrumental (see `voxIso`). */
  private stemParams(stem: Stem): AudioParam[] {
    return stem === "inst" ? [this.stem.inst.gain, this.instProbe.gain] : [this.stem[stem].gain];
  }
  /**
   * What the mixer is really doing right now, automation included, in the
   * knobs' units: EQ in dB (kill reads as EQ_KILL_DB), filter -1..1, fader
   * 0..1. A set automates the params directly; the console draws these.
   */
  mixView(): { high: number; mid: number; low: number; filter: number; fader: number } {
    const db = (g: number) => (g <= 1e-4 ? EQ_KILL_DB : Math.max(EQ_KILL_DB, 20 * Math.log10(g)));
    const lp = this.filterLp.frequency.value;
    const hp = this.filterHp.frequency.value;
    const filter = lp < 21000 ? -Math.log(lp / 22000) / Math.log(250 / 22000) : hp > 11 ? Math.log(hp / 10) / Math.log(6000 / 10) : 0;
    return {
      high: db(this.eq.high.gain.value),
      mid: db(this.eq.mid.gain.value),
      low: db(this.eq.low.gain.value),
      filter: Math.max(-1, Math.min(1, filter)),
      fader: Math.pow(Math.max(0, this.fader.gain.value), 1 / 1.6),
    };
  }
  stemLevel(stem: Stem): number {
    return this.stem[stem].gain.value;
  }
  setFader(v: number): void {
    // Equal-power-ish curve: a fader at 50% should sound half as loud, not silent.
    this.fader.gain.setTargetAtTime(Math.pow(v, 1.6), this.ctx.currentTime, 0.008);
  }

  /**
   * Mute the dry path for [t0, t1] while an insert effect feeds `slotOut`.
   * Windows are merged and the automation rebuilt, so two overlapping
   * inserts never fight over the same AudioParam.
   */
  addInsert(t0: number, t1: number): void {
    const now = this.ctx.currentTime;
    this.insertWindows = this.insertWindows.filter((w) => w[1] > now - 0.05);
    this.insertWindows.push([t0, t1]);
    this.insertWindows.sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [];
    for (const w of this.insertWindows) {
      const last = merged.at(-1);
      if (last && w[0] <= last[1]) last[1] = Math.max(last[1], w[1]);
      else merged.push([w[0], w[1]]);
    }
    const g = this.slotDry.gain;
    g.cancelScheduledValues(now);
    g.setValueAtTime(g.value, now);
    for (const [a, b] of merged) {
      g.setValueAtTime(1, Math.max(now, a - 0.006));
      g.linearRampToValueAtTime(0, Math.max(now, a));
      g.setValueAtTime(0, Math.max(now, b - 0.006));
      g.linearRampToValueAtTime(1, Math.max(now, b));
    }
  }

  /**
   * The `sec` seconds before track position `pos`, reversed, for backspins
   * and rewinds. (Reversing the whole track took ~300 ms and another 230 MB,
   * right as the move was due.)
   */
  reversedBefore(pos: number, sec: number): AudioBuffer | null {
    const b = this.track?.buffer;
    if (!b) return null;
    const end = Math.min(b.length, Math.max(1, Math.round(pos * b.sampleRate)));
    const n = Math.max(1, Math.min(end, Math.ceil(sec * b.sampleRate)));
    const r = this.ctx.createBuffer(b.numberOfChannels, n, b.sampleRate);
    for (let ch = 0; ch < b.numberOfChannels; ch++) r.copyToChannel(new Float32Array(b.getChannelData(ch).subarray(end - n, end)).reverse(), ch);
    return r;
  }

  /**
   * Replace the playing audio with an equivalent buffer of the same length
   * (a keylock render of this track), seamlessly: the new source picks up at
   * exactly the position the old one is at, on the next beat.
   */
  swapBuffer(buffer: AudioBuffer): void {
    const t = this.track;
    if (!t || buffer.length !== t.buffer.length) return;
    this.track = { ...t, buffer };
    if (!this.src || this.stoppedAt !== Infinity) return;
    const loop = this.loop;
    const at = Math.max(this.ctx.currentTime + 0.05, loop ? (this.ov?.t0 ?? 0) : this.busyUntil);
    const pos = loop ? this.position(at) - loop.a : posAt(this.base, at);
    this.vca.gain.cancelScheduledValues(at - DECLICK);
    this.vca.gain.setValueAtTime(1, at - DECLICK);
    this.vca.gain.linearRampToValueAtTime(0, at);
    this.vca.gain.linearRampToValueAtTime(1, at + DECLICK);
    this.src.stop(at);
    // (A loop plays from a buffer of its own: cut from the new one, it goes on where it was.)
    const s = this.source(loop ? loopBuffer(this.ctx, buffer, loop.a, loop.len) : buffer);
    if (loop) {
      s.loop = true;
      s.loopStart = 0;
      s.loopEnd = loop.len;
    }
    s.start(at, Math.max(0, pos));
    s.onended = () => {
      if (this.src === s) {
        this.src = null;
        this.stoppedAt = Math.min(this.stoppedAt, this.ctx.currentTime);
      }
    };
    this.src = s;
  }

  /** Active loop (track seconds), if any. */
  loop: { a: number; len: number; beats: number } | null = null;

  /**
   * Loop the next `beats` beats from the next beat (quantised, as on a CDJ),
   * or exit the loop (`null`) on the next beat and play on from where the
   * loop playhead is. Native buffer looping: sample-accurate, never drifts.
   */
  setLoop(beats: number | null): boolean {
    const t = this.track;
    if (!t || !this.src || this.stoppedAt !== Infinity) return false;
    const g = this.gridOrThrow();
    const at = Math.max(this.nextBeat(1, this.ctx.currentTime + 0.02), this.busyUntil === Infinity ? 0 : this.busyUntil);
    const swap = (s: AudioBufferSourceNode) => {
      this.vca.gain.cancelScheduledValues(at - DECLICK);
      this.vca.gain.setValueAtTime(1, at - DECLICK);
      this.vca.gain.linearRampToValueAtTime(0, at);
      this.vca.gain.linearRampToValueAtTime(1, at + DECLICK);
      this.src?.stop(at);
      s.onended = () => {
        if (this.src === s) {
          this.src = null;
          this.stoppedAt = Math.min(this.stoppedAt, this.ctx.currentTime);
        }
      };
      this.src = s;
    };
    if (beats === null) {
      if (!this.loop) return false;
      const pos = this.position(at);
      const s = this.source(t.buffer);
      s.start(at, Math.max(0, pos));
      swap(s);
      this.base = { t: at, pos, rate: this.base.rate };
      this.loop = null;
      this.ov = null;
      this.busyUntil = 0;
      return true;
    }
    if (this.busyUntil > at && this.busyUntil !== Infinity) return false; // an effect owns playback
    // Loop from the beat the playhead reaches at `at`, snapped to the grid.
    const pos0 = this.loop ? this.position(at) : posAt(this.base, at);
    const bar0 = Math.round(barOfPos(g, pos0) * 4) / 4;
    const a = posOfBar(g, bar0);
    const len = beats * beatAtBar(g, bar0);
    // Its own buffer with the wrap crossfaded (see loop.ts): a native loop
    // on the track clicked on every wrap.
    const s = this.source(loopBuffer(this.ctx, t.buffer, a, len));
    s.loop = true;
    s.loopStart = 0;
    s.loopEnd = len;
    s.start(at, 0);
    swap(s);
    const rate = this.base.rate;
    this.loop = { a, len, beats };
    this.ov = { t0: at, t1: Infinity, posFn: (tt) => a + (((tt - at) * rate) % len) };
    this.busyUntil = Infinity;
    return true;
  }

  /**
   * Play `len` seconds of the track from `a` as a seamless native loop,
   * from context time `at` until `until` (a layer deck riding another
   * deck's grid). The position reads as the loop playhead.
   */
  playLoop(at: number, a: number, len: number, until: number): void {
    const t = this.track;
    if (!t) return;
    this.stop();
    const when = Math.max(at, this.ctx.currentTime);
    const s = this.source(loopBuffer(this.ctx, t.buffer, a, len));
    s.loop = true;
    s.loopStart = 0;
    s.loopEnd = len;
    this.vca.gain.cancelScheduledValues(when);
    this.vca.gain.setValueAtTime(0, when);
    this.vca.gain.linearRampToValueAtTime(1, when + DECLICK);
    // Started from where the loop would be at `when` (late scheduling keeps phase).
    s.start(when, ((when - at) * this.base.rate) % len);
    s.onended = () => {
      if (this.src === s) {
        this.src = null;
        this.stoppedAt = Math.min(this.stoppedAt, this.ctx.currentTime);
      }
    };
    this.src = s;
    this.stoppedAt = Infinity;
    this.startAt = when;
    const rate = this.base.rate;
    this.base = { t: at, pos: a, rate };
    this.loop = { a, len, beats: len / this.gridOrThrow().beat };
    this.ov = { t0: at, t1: Infinity, posFn: (tt) => a + (((tt - at) * rate) % len) };
    this.stop(until);
  }

  /** Jump `bars` (may be negative) on the next beat, keeping phase: the move every DJ uses to skip or repeat a phrase. */
  beatJump(bars: number): boolean {
    if (!this.track || !this.playing || this.loop) return false;
    const at = this.nextBeat(1, this.ctx.currentTime + 0.02);
    const g = this.gridOrThrow();
    const pos = Math.max(0, posOfBar(g, barOfPos(g, posAt(this.base, at)) + bars));
    this.seek(Math.min(pos, this.track.buffer.duration - 1), at);
    return true;
  }

  /** Head of the deck's chain: playback sources connect here. */
  get input(): AudioNode {
    return this.vca;
  }

  /** A source wired into this deck's chain (used by playback overrides). */
  source(buffer: AudioBuffer, rate = this.base.rate): AudioBufferSourceNode {
    const s = this.ctx.createBufferSource();
    s.buffer = buffer;
    s.playbackRate.value = rate;
    s.connect(this.vca);
    return s;
  }

  /**
   * Replace playback for [t0, t1] with sources from `build` (slip mode): the
   * base line keeps running, so afterwards the track resumes exactly where it
   * would have been, on the grid. `after: "stop"` ends the deck instead;
   * `{pos}` jumps (a rewind's pull-up). Returns false if the deck is busy.
   */
  override(
    t0: number,
    t1: number,
    build: (t0: number, t1: number, pos0: number) => AudioBufferSourceNode[],
    opts: { after?: "slip" | "stop" | { pos: number }; posFn?: (t: number, pos0: number) => number } = {},
  ): boolean {
    // Armed or playing (a set arms the incoming deck before its start time).
    if (!this.track || !this.src || !this.armed || t0 < Math.max(this.ctx.currentTime, this.busyUntil)) return false;
    const pos0 = posAt(this.base, t0);
    const declick = (t: number, up: boolean) => {
      this.vca.gain.setValueAtTime(up ? 0 : 1, t - (up ? 0 : DECLICK));
      this.vca.gain.linearRampToValueAtTime(up ? 1 : 0, t + (up ? DECLICK : 0));
    };
    declick(t0, false);
    this.src.stop(t0);
    const srcs = build(t0, t1, pos0);
    declick(t0 + 0.0001, true);
    for (const s of srcs) s.stop(t1);
    this.ov = { t0, t1, posFn: opts.posFn ? (t) => opts.posFn!(t, pos0) : null };
    this.busyUntil = t1;
    const after = opts.after ?? "slip";
    if (after === "stop") {
      this.stoppedAt = t1;
      return true;
    }
    if (after !== "slip") {
      this.before = { until: t0, from: pos0, base: { ...this.base } };
      this.base = { t: t1, pos: after.pos, rate: this.base.rate };
    }
    const resume = posAt(this.base, t1);
    declick(t1, false);
    const main = this.source(this.track.buffer);
    main.start(t1, Math.max(0, resume));
    declick(t1 + 0.0001, true);
    this.src = main;
    return true;
  }

  /** Neutral mixer state for a freshly loaded track that a set is about to automate. */
  resetMix(at = this.ctx.currentTime): void {
    for (const b of ["low", "mid", "high"] as const) {
      this.eq[b].gain.cancelScheduledValues(at);
      this.eq[b].gain.setValueAtTime(1, at);
    }
    this.filterHp.frequency.cancelScheduledValues(at);
    this.filterHp.frequency.setValueAtTime(10, at);
    this.filterLp.frequency.cancelScheduledValues(at);
    this.filterLp.frequency.setValueAtTime(22000, at);
    this.fader.gain.cancelScheduledValues(at);
    this.fader.gain.setValueAtTime(1, at);
    for (const g of [this.stem.vox.gain, this.stem.inst.gain, this.stem.music.gain, this.stem.drums.gain, this.instProbe.gain]) {
      g.cancelScheduledValues(at);
      g.setValueAtTime(1, at);
    }
  }

  /**
   * Drop whatever automation is still to come from `at` and glide every
   * mixer control to neutral over `len` seconds (0: step), holding the
   * value each one has at `at` so nothing jumps. A skip uses it to finish a
   * transition early; `fadeOutBy` instead takes the fader to silence.
   */
  settle(at: number, len: number, opts: { fadeOutBy?: number } = {}): void {
    const t = Math.max(at, this.ctx.currentTime);
    const hold = (p: AudioParam) => {
      // cancelAndHoldAtTime keeps a ramp's value at `t`; older engines lack it.
      const c = (p as AudioParam & { cancelAndHoldAtTime?: (t: number) => AudioParam }).cancelAndHoldAtTime;
      if (c) c.call(p, t);
      else {
        p.cancelScheduledValues(t);
        p.setValueAtTime(p.value, t);
      }
    };
    const glide = (p: AudioParam, v: number, exp = false) => {
      hold(p);
      if (len <= 0) p.setValueAtTime(v, t + 0.001);
      else if (exp) p.exponentialRampToValueAtTime(v, t + len);
      else p.linearRampToValueAtTime(v, t + len);
    };
    for (const b of ["low", "mid", "high"] as const) glide(this.eq[b].gain, 1);
    glide(this.filterHp.frequency, 10, true);
    glide(this.filterLp.frequency, 22000, true);
    glide(this.stem.vox.gain, 1);
    glide(this.stem.inst.gain, 1);
    glide(this.stem.music.gain, 1);
    glide(this.stem.drums.gain, 1);
    glide(this.instProbe.gain, 1);
    hold(this.fader.gain);
    if (opts.fadeOutBy !== undefined) this.fader.gain.linearRampToValueAtTime(0, Math.max(t + 0.01, opts.fadeOutBy));
    else if (len <= 0) this.fader.gain.setValueAtTime(1, t + 0.001);
    else this.fader.gain.linearRampToValueAtTime(1, t + len);
  }

  /** Apply scheduled moves from a transition schedule (see schedule.ts). */
  automate(moves: Move[]): void {
    for (const m of [...moves].sort((a, b) => a.at - b.at)) {
      const at = Math.max(m.at, this.ctx.currentTime);
      // EQ moves are written in dB (schedule.ts); the isolator bands take linear gain.
      const v = m.target === "low" || m.target === "mid" || m.target === "high" ? dbToGain(m.value) : m.value;
      // The instrumental's moves also drive the vocal's isolation lift.
      for (const p of m.target === "inst" ? this.stemParams("inst") : [this.param(m.target)]) {
        // A ramp starts from the previous event; schedules always place an
        // explicit step at the ramp's start. (Re-anchoring at `p.value` here used
        // to override that step with the value in force *now*, which silently
        // turned every incoming fade-in into "start at full volume".)
        if (m.until === undefined) p.setValueAtTime(v, at);
        else if (m.target === "hp" || m.target === "lp") p.exponentialRampToValueAtTime(Math.max(10, v), Math.max(at + 0.001, m.until));
        else p.linearRampToValueAtTime(v, Math.max(at + 0.001, m.until));
      }
    }
  }

  /** Feed the echo for [at, until] with a delay of `delaySec`; the tail decays on its own. `send`: how loud its first repeat is. */
  echo(at: number, until: number, delaySec: number, send = 0.7): void {
    const t0 = Math.max(at, this.ctx.currentTime);
    this.echoDelay.delayTime.setValueAtTime(Math.min(3.9, Math.max(0.02, delaySec)), t0);
    this.echoSend.gain.setValueAtTime(0, t0);
    this.echoSend.gain.linearRampToValueAtTime(send, t0 + 0.01);
    this.echoSend.gain.setValueAtTime(send, Math.max(t0 + 0.01, until - 0.01));
    this.echoSend.gain.linearRampToValueAtTime(0, until);
  }

  private param(t: Target): AudioParam {
    switch (t) {
      case "fader":
        return this.fader.gain;
      case "vox":
        return this.stem.vox.gain;
      case "inst":
        return this.stem.inst.gain;
      case "music":
        return this.stem.music.gain;
      case "drums":
        return this.stem.drums.gain;
      case "low":
        return this.eq.low.gain;
      case "mid":
        return this.eq.mid.gain;
      case "high":
        return this.eq.high.gain;
      case "hp":
        return this.filterHp.frequency;
      case "lp":
        return this.filterLp.frequency;
    }
  }

  tickMeter(nowMs: number, dtMs: number): MeterState {
    this.analyser.getFloatTimeDomainData(this.meterBuf);
    this.meter = stepMeter(this.meter, this.meterBuf, nowMs, dtMs);
    return this.meter;
  }

  private gridOrThrow(): GridSpec {
    const g = this.grid;
    if (!g) throw new Error(`deck ${this.id} has no track`);
    return g;
  }
}

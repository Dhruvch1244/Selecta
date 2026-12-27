// Performs a set plan on the two decks.
//
// Bar-driven, not wall-clock-driven: every tick it asks the playing deck
// "when is bar N?" and schedules what falls inside the lookahead, so the
// script follows whatever the deck actually does (a manual seek, a later
// PR's loop roll). Track audio is fetched through an injected `loadTrack`,
// so this package never touches Tauri or the network itself.

import type { Analysis, Layer, SetPlan, SetTrack } from "@selecta/protocol";
import { type Deck, type DeckId, EQ_KILL_DB, type LayerDeckId, type LoadedTrack } from "./deck";
import type { Engine } from "./engine";
import { barOfPos, beatAtBar, gridOf, matchRate, posOfBar } from "./grid";
import { inRamp, rateAtBar } from "./ramp";
import { fire, type FxContext, setLoopWord } from "./fx";
import { keylockSemitones, shiftPitch } from "./keylock";
import { scheduleTransition, type TransitionSchedule } from "./schedule";
import { setWaveform, waveformAsync } from "./waveform";
import { type Bed, bedOf } from "./acapella";
import { buildOf, chopsOf, readChannels, wordOf, writeChannels } from "./offload";
import { seedOf } from "./rng";
import { loopBuffer } from "./loop";
import { echoStep, type ChopStyle, renderChops } from "./chops";
import { floorPlan, SLOT_BARS, SLOTS, type Weight, weigh } from "./answers";
import { flipPattern } from "./bassflip";
import { TARGET_LUFS } from "./loudness";
import { POCKET_DB } from "./schedule";
import { freeBuffer } from "./free";
import { hostVoice, loopFader, soloBars } from "./solo";

/** Loudness a layered vocal hook is levelled to: 1 dB under the host's loud parts, over its pocket. */
const VOCAL_LUFS = TARGET_LUFS - 1;
/** Top-band lift on a layered vocal, so its words cut through the host. */
const VOCAL_PRESENCE_DB = 3;

/** How much of a vocal loop's last beat goes round once it has ended: a way out, not an echo. */
const LOOP_ECHO = 0.35;

const LOOKAHEAD = 1.2; // seconds: enough to schedule a transition sample-accurately
const TICK_MS = 40;

export type ConductorEvent =
  | { type: "track"; index: number; deck: DeckId }
  | { type: "transition"; index: number; deck: DeckId; kind: string; rate: number }
  | { type: "postponed"; index: number }
  | { type: "fx"; index: number; fx: string; reason: string }
  | { type: "layer"; index: number; deck: LayerDeckId; layer: Layer }
  | { type: "end" }
  | { type: "error"; message: string };

export interface ConductorHost {
  /** Audio for a set track, or for a layer's source (only these four fields are set). */
  loadTrack: (t: Pick<SetTrack, "id" | "path" | "artist" | "title">) => Promise<LoadedTrack>;
  onEvent?: (e: ConductorEvent) => void;
}

/** A layer's loop, rendered to the host's tempo and key, ready for a loop deck. */
interface LayerAudio {
  track: LoadedTrack;
  /** Loop start and length in the rendered buffer (seconds). */
  a: number;
  len: number;
}

/** A/B deck id (conductor events about the main decks). */
const ab = (d: Deck): DeckId => d.id as DeckId;

/** Bars in a layered chop rhythm; a longer layer plays it again. */
const CHOP_BARS = 8;
/** A flipped riff is 16 bars of edits (its 8-bar line twice, cut differently), then loops. */
const FLIP_BARS = 16;

/** A riff re-cut like a bootleg (bassflip.ts), as its own buffer starting on its first downbeat. */
function flipBuffer(src: AudioBuffer, a: number, beat: number, riffBeats: number, bars: number, seed: number): AudioBuffer | null {
  if (riffBeats < 8) return null;
  const chans = renderChops(src, [{ at: a, score: 1 }], flipPattern(bars, seed, riffBeats - (riffBeats % 8)), beat, bars);
  const out = new AudioBuffer({ numberOfChannels: chans.length, length: chans[0]!.length, sampleRate: src.sampleRate });
  chans.forEach((c, i) => out.copyToChannel(c as Float32Array<ArrayBuffer>, i));
  return out;
}

/**
 * The hook of `buffer`'s vocal between `from` and `to` (seconds) as a chop
 * rhythm, or null when it has no vocal stem or no clear hook word. `beat` is
 * a beat of the rhythm, in buffer seconds.
 */
async function chopBuffer(ctx: BaseAudioContext, buffer: AudioBuffer, from: number, to: number, beat: number, style: ChopStyle, bars: number, seed: number): Promise<{ buffer: AudioBuffer; lufs: number; peakDb: number; kind: string } | null> {
  if (buffer.numberOfChannels < 4) return null;
  // Only the hook itself, plus the longest chop (a bar) from its last word.
  const sr = buffer.sampleRate;
  const s0 = Math.max(0, Math.floor((from - 0.1) * sr));
  const s1 = Math.min(buffer.length, Math.ceil((to + 4 * beat + 0.1) * sr));
  const at = s0 / sr;
  const got = await chopsOf({ sampleRate: sr, channels: await readChannels(buffer, s0, s1), from: from - at, to: to - at, beat, style, bars, seed });
  if (!got) return null;
  const out = ctx.createBuffer(got.channels.length, got.channels[0]!.length, sr);
  await writeChannels(out, got.channels);
  return { buffer: out, lufs: got.lufs, peakDb: got.peakDb, kind: got.kind };
}

interface Pending {
  out: Deck;
  inn: Deck;
  index: number;
  sched: TransitionSchedule;
  handedOver: boolean;
  /** A skip already brought its end forward. */
  rushed?: boolean;
}

/** What `slotWeights` found, by first bar and slot. */
const weighed = new WeakMap<AudioBuffer, Map<string, Weight[]>>();

/** `slotWeights` ahead of the move, a slot a turn: 32 bars of stems at once froze the picture right on the drop. */
async function weighAhead(track: LoadedTrack, bar: number): Promise<void> {
  if (track.buffer.numberOfChannels < 6) return;
  for (let i = 0; i < SLOTS; i++) {
    slotWeights(track, bar, i, i + 1);
    await new Promise((ok) => setTimeout(ok, 0));
  }
}

/** How hard a stem track's bassline, top and kit hit in the 16 bars from `bar`; copies two bars at a time. */
function slotWeights(track: LoadedTrack, bar: number, first = 0, end = SLOTS): Weight[] {
  const [g, b] = [gridOf(track.analysis), track.buffer];
  const known = weighed.get(b) ?? new Map<string, Weight[]>();
  weighed.set(b, known);
  return Array.from({ length: end - first }, (_, i) => first + i).flatMap((i) => {
    const key = `${bar}:${i}`;
    const had = known.get(key);
    if (had) return had;
    const w = weighSlot(i);
    known.set(key, w);
    return w;
  });

  function weighSlot(i: number): Weight[] {
    const [a, z] = [i, i + 1].map((k) => Math.round(posOfBar(g, bar + k * SLOT_BARS) * b.sampleRate)) as [number, number];
    if (z > b.length) return [];
    const [music, drums] = [new Float32Array(z - a), new Float32Array(z - a)];
    b.copyFromChannel(music, 0, a);
    b.copyFromChannel(drums, 4, a);
    return [weigh(music, drums, b.sampleRate, track.analysis.gainDb)];
  }
}

export class Conductor {
  plan: SetPlan | null = null;
  index = 0;
  private live: Deck | null = null;
  private loaded = new Map<number, Promise<LoadedTrack>>();
  private pending: Pending | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ending = false;
  /** Cue keys already fired for the current track ("index:position"). */
  private fired = new Set<string>();
  private readonly fx: FxContext;
  /** Pitch-correct tempo changes (and apply planned key shifts) while preparing tracks. */
  keylock = false;
  /** Tracks whose audio failed to load: skipped when their turn comes. */
  private failed = new Set<SetTrack>();
  /** Each track's layer loops, rendered while the track itself is prepared (null = unavailable). */
  private layerAudio = new WeakMap<SetTrack, (LayerAudio | null | undefined)[]>();
  /** Each track's chopped hook for its own stem move, rendered while the track is prepared. */
  private buildAudio = new WeakMap<SetTrack, { bars: number; first: number; pick: number; alone: number; buffer: AudioBuffer | null; bed: Bed; swapAt: number } | null>();
  /** Until when each loop deck is taken (a layer is booked a lookahead before it sounds). */
  private layerBusy = new Map<Deck, number>();
  /** Loops the conductor put on C/D: anything else there was loaded by hand, and is left alone. */
  private layerTracks = new WeakSet<LoadedTrack>();

  constructor(
    private readonly engine: Engine,
    private readonly host: ConductorHost,
  ) {
    this.fx = { ctx: engine.ctx, master: engine.fxBus };
  }

  get running(): boolean {
    return this.timer !== null;
  }
  /** The deck the audience is hearing as "the" track (switches at the handover point). */
  get leadDeck(): Deck | null {
    return this.pending?.handedOver ? this.pending.inn : this.live;
  }

  /** Play the set, from its start or from bar `bar` of song `from`. */
  async start(plan: SetPlan, from = 0, bar?: number): Promise<void> {
    this.stop();
    if (!plan.tracks.length) throw new Error("This set has no tracks.");
    await this.engine.resume();
    this.plan = plan;
    this.index = from;
    this.loaded.clear();
    this.fired.clear();
    this.ending = false;
    // A first track that won't load is dropped, not a dead set.
    let track: LoadedTrack | null = null;
    while (plan.tracks.length > from && !track) {
      track = await this.prepare(from).catch(() => null);
      if (!track) {
        bar = undefined;
        plan.tracks.splice(from, 1);
        this.loaded.clear();
      }
    }
    if (!track) throw new Error("None of this set's tracks could be loaded.");
    const first = plan.tracks[from]!;
    first.trans = { ...first.trans, kind: "start" };
    const deck = this.engine.decks.A;
    this.engine.decks.B.stop();
    deck.load(track);
    deck.resetMix();
    deck.setRate(first.rate);
    const t = this.engine.ctx.currentTime + 0.15;
    deck.fader.gain.setValueAtTime(0, t);
    deck.fader.gain.linearRampToValueAtTime(1, t + 1.5);
    deck.play(t, posOfBar(deck.grid!, bar ?? first.inBar));
    this.live = deck;
    this.host.onEvent?.({ type: "track", index: from, deck: ab(deck) });
    void this.prepare(from + 1);
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  /**
   * Swap in a new plan from track `from` onwards while playing (the AI's
   * curated plan replacing the instant draft). Tracks up to `from` must be
   * the same ones; `from`'s cue points may change (its exit), later tracks
   * are replaced. Refused if the set already moved past `from`.
   */
  adopt(plan: SetPlan, from: number): boolean {
    const cur = this.plan;
    if (!cur || this.index > from || (this.pending && this.pending.index > from)) return false;
    for (let i = 0; i <= from; i++) if (cur.tracks[i]?.id !== plan.tracks[i]?.id) return false;
    // Same objects up to `from` (pending callbacks compare identity); fresh data.
    const last = cur.tracks[from]!;
    const was = { layers: JSON.stringify(last.layers), ramp: JSON.stringify(last.ramp), outBar: last.outBar };
    Object.assign(last, plan.tracks[from]);
    cur.tracks.splice(from + 1, cur.tracks.length, ...plan.tracks.slice(from + 1));
    Object.assign(cur, { ...plan, tracks: cur.tracks });
    for (const i of [...this.loaded.keys()]) if (i > from) this.loaded.delete(i);
    const ready = this.loaded.get(from);
    if (ready && JSON.stringify(last.layers) !== was.layers) {
      this.layerAudio.delete(last);
      void ready.then(() => this.prepareLayers(last)).catch(() => {});
    }
    // Its key was rendered along the old tempo ride, and only as far as the old exit. Not
    // started yet, it is rendered again; the old one stands in until that is done.
    const coming = this.index < from && this.pending?.index !== from;
    if (ready && coming && (JSON.stringify(last.ramp) !== was.ramp || last.outBar > was.outBar + 16)) {
      const again = this.load(last);
      again.then(() => this.plan === cur && this.loaded.get(from) === ready && this.index < from && this.pending?.index !== from && this.loaded.set(from, again)).catch(() => {});
    }
    void this.prepare(this.index + 1).catch(() => {});
    return true;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.pending = null;
    for (const d of Object.values(this.engine.decks)) d.stop();
    for (const d of this.engine.layers) if (this.ownsLayer(d)) d.stop();
    this.layerBusy.clear();
  }

  /**
   * Next track, now. What it does depends on where the set is:
   * - mid-transition: the move finishes on the next bar (the outgoing echoes
   *   out over a beat, the incoming's EQ/filters/stems glide to neutral),
   *   instead of being ignored as it used to be;
   * - the planned move starts within 4 bars anyway: it just plays;
   * - otherwise: an echo-out on the next bar into the next track.
   * Presses while a skip is already on its way are ignored, so mashing the
   * button can't stack cuts. Returns what happened, for the status line.
   */
  async skip(): Promise<"rushed" | "soon" | "cut" | "busy" | "none"> {
    const plan = this.plan;
    const live = this.live;
    if (!plan || !live) return "none";
    if (this.pending) return this.rush(this.pending) ? "rushed" : "busy";
    if (this.index + 1 >= plan.tracks.length) return "none";
    if (this.skipFor === this.index) return "busy";
    const next = plan.tracks[this.index + 1]!;
    if (next.trans.fromBar - live.bar() <= 4) return "soon";
    this.skipFor = this.index;
    await this.prepare(this.index + 1).catch(() => {});
    if (this.live !== live || this.pending) return "busy";
    this.cutSoon(live, plan.tracks[this.index]!, plan.tracks[this.index + 1]!);
    return "cut";
  }
  /** The track index a skip was already requested for. */
  private skipFor = -1;

  /** Re-cue the next move as an echo-out on the next bar (a skip, or a seek past the planned exit). */
  private cutSoon(live: Deck, cur: SetTrack, next: SetTrack): void {
    const b = Math.ceil(live.bar() + 0.3);
    cur.outBar = b + 1;
    next.trans = { kind: "echo_out", fromBar: b, len: 1, enterAt: b + 1, swapAt: null, echoDiv: 0.25, voxOut: null, loopFrom: null, loopBars: null, voxInFrom: null, air: null };
  }

  /** A transition involving this deck is running (manual seeks would tear its timing apart). */
  inTransition(d: Deck): boolean {
    return !!this.pending && (this.pending.out === d || this.pending.inn === d);
  }

  /**
   * Finish a running transition early, on the next bar of the incoming
   * deck. A hook loop that's still building waits for its drop (cutting
   * it would leave a lone acapella), and a cut-style move that hasn't
   * started is already imminent.
   */
  private rush(p: Pending): boolean {
    const now = this.engine.ctx.currentTime;
    if (p.rushed || now >= p.sched.outEndsAt - 0.3) return false;
    const { inn, out } = p;
    if (!inn.grid || !out.grid) return false;
    if (now < p.sched.startIn) return false; // cut-style move about to land, or not started
    if (inn.busyUntil > now && inn.busyUntil !== Infinity) return false; // hook loop until its drop
    const beat = inn.beatSec(inn.bar(now));
    const at = Math.max(now + 0.12, inn.timeOfBar(Math.ceil(inn.bar(now + 0.12))));
    if (at >= p.sched.outEndsAt - beat) return false;
    p.rushed = true;
    inn.settle(at, beat);
    out.settle(at, 0, { fadeOutBy: at + beat });
    out.echo(at - beat / 2, at + beat / 2, beat / 2);
    out.stop(at + beat + 0.02);
    p.sched = { ...p.sched, handoverAt: Math.min(p.sched.handoverAt, at), outEndsAt: at + beat + 0.02 };
    return true;
  }

  private prepare(i: number): Promise<LoadedTrack> {
    const t = this.plan?.tracks[i];
    if (!t) return Promise.reject(new Error("no such track"));
    let p = this.loaded.get(i);
    if (!p) {
      p = this.load(t);
      // Its layers' loops render alongside (a whole track ahead of use).
      void p.then(() => this.prepareLayers(t)).catch(() => {});
      p.catch((e) => {
        this.failed.add(t);
        this.host.onEvent?.({ type: "error", message: `Couldn't load ${t.title}: ${e instanceof Error ? e.message : e}. Skipping it.` });
      });
      this.loaded.set(i, p);
    }
    return p;
  }

  private async load(t: SetTrack): Promise<LoadedTrack> {
    const track = await this.keylocked(t, await this.host.loadTrack(t));
    // The display waveform is computed here, in slices, a track ahead: in
    // `Deck.load` it ran at the start of every transition and hitched the decks.
    await waveformAsync(track.buffer).catch(() => {});
    await this.prepareBuild(t, track).catch((e) => console.warn("no acapella prepared:", e));
    void this.weighDrops(t, track);
    return track;
  }

  /** Both songs of a double drop into or out of `t`, weighed long before they share the floor. */
  private async weighDrops(t: SetTrack, track: LoadedTrack): Promise<void> {
    const shared = (x: SetTrack | undefined) => (x?.trans.kind === "double_drop" ? x.trans.swapAt : null);
    const swap = shared(t);
    if (swap !== null) await weighAhead(track, t.inBar + swap - t.trans.enterAt);
    const tracks = this.plan?.tracks ?? [];
    const out = shared(tracks[tracks.indexOf(t) + 1]);
    if (out !== null) await weighAhead(track, out);
    const leaves = tracks[tracks.indexOf(t) + 1]?.trans;
    if (leaves?.kind === "word_loop") await this.findWord(track, leaves.fromBar + leaves.len - 4);
  }

  /** The word a word loop at `bar` goes round on: the clearest of the eight bars before it. */
  private async findWord(track: LoadedTrack, bar: number): Promise<void> {
    const [g, b] = [gridOf(track.analysis), track.buffer];
    if (b.numberOfChannels < 4) return;
    const at = posOfBar(g, bar);
    const from = Math.max(0, posOfBar(g, bar - 8) - 0.5);
    const beat = beatAtBar(g, bar - 1);
    const n = Math.min(b.length, Math.ceil((at + beat) * b.sampleRate)) - Math.floor(from * b.sampleRate);
    const v = new Float32Array(Math.max(0, n));
    b.copyFromChannel(v, 2, Math.floor(from * b.sampleRate));
    const word = await wordOf({ sampleRate: b.sampleRate, voice: v, from: 0.5, to: at - from, beat });
    console.info(`word loop at bar ${bar}: ${word === null ? "no clear word" : `the word at ${(from + word).toFixed(2)} s`}`);
    if (word !== null) setLoopWord(b, at, from + word);
  }

  /**
   * The track as it should sound in this set: pitch-shifted by the planned
   * rate (so the tempo change keeps its key) plus its harmonic key shift.
   * Only the part the set plays is rendered, during preparation, which
   * happens a whole track ahead. Any failure plays the original instead.
   */
  private async keylocked(t: SetTrack, track: LoadedTrack): Promise<LoadedTrack> {
    const g = gridOf(track.analysis);
    // A tempo ride gets the pitch that follows it, so the key holds while the tempo moves.
    const semis = t.ramp ? (sec: number) => keylockSemitones(rateAtBar(t, barOfPos(g, sec)), t.keyShift ?? 0) : keylockSemitones(t.rate, t.keyShift ?? 0);
    if (!this.keylock || (typeof semis === "number" && Math.abs(semis) < 0.01)) return track;
    const first = Math.min(t.inBar, t.trans.loopFrom ?? t.inBar);
    const from = posOfBar(g, Math.max(0, first - 2)) - 1;
    const to = posOfBar(g, t.outBar + 24);
    try {
      // Shifting the pitch doesn't change the picture: the waveform carries over.
      const wave = await waveformAsync(track.buffer);
      const buffer = await shiftPitch(track.buffer, semis, { from, to });
      setWaveform(buffer, wave);
      // (Loaded for this set alone, and never played.)
      if (buffer !== track.buffer) freeBuffer(track.buffer);
      return { ...track, buffer };
    } catch (e) {
      console.warn("keylock render failed, playing the original:", e);
      return track;
    }
  }

  /** The voice of an acapella build or bootleg: where it starts, and its hook where it isn't the song's own way into the drop. */
  private async prepareBuild(t: SetTrack, track: LoadedTrack): Promise<void> {
    const { kind, loopFrom, loopBars, swapAt, enterAt } = t.trans;
    const b = track.buffer;
    if (!["acapella_build", "bootleg"].includes(kind) || swapAt == null || b.numberOfChannels < 4) return;
    const g = gridOf(track.analysis);
    const bars = swapAt - enterAt;
    const loop = loopFrom != null && !!loopBars;
    const first = loop ? loopFrom : t.inBar;
    const [from, to, beat] = [posOfBar(g, first), posOfBar(g, first + (loop ? loopBars! : bars)), beatAtBar(g, first)];
    const s0 = Math.max(0, Math.floor((from - 2 * beat) * b.sampleRate));
    const s1 = Math.min(b.length, Math.ceil((to + 4 * beat) * b.sampleRate));
    const at = s0 / b.sampleRate;
    const got = await buildOf({ sampleRate: b.sampleRate, channels: await readChannels(b, s0, s1), from: from - at, to: to - at, beat, bars, loop });
    console.info(`acapella: ${t.title}: ${!got ? "nobody clearly sings" : `${loop ? "its hook" : "its own way into the drop"}, ${got.pick.toFixed(2)} s ahead of the bar, alone for ${got.alone} beats`}`);
    let buffer: AudioBuffer | null = null;
    if (got?.channels) {
      buffer = this.engine.ctx.createBuffer(got.channels.length, got.channels[0]!.length, b.sampleRate);
      await writeChannels(buffer, got.channels);
    }
    // The song it is sung over, in its last four bars.
    const i = this.plan?.tracks.indexOf(t) ?? -1;
    const under = got && (await this.loaded.get(i - 1)?.catch(() => null));
    const ug = under && gridOf(under.analysis);
    const bed = under && ug ? await bedOf(under, posOfBar(ug, swapAt - 4), beatAtBar(ug, swapAt - 4), 16) : "full";
    if (got) console.info(`acapella: the song under it: ${bed}`);
    this.buildAudio.set(t, got ? { bars, first, pick: got.pick, alone: got.alone, buffer, bed, swapAt } : null);
  }

  private prepareLayers(t: SetTrack): void {
    if (!t.layers?.length || this.layerAudio.has(t)) return;
    const slots: (LayerAudio | null | undefined)[] = t.layers.map(() => undefined);
    this.layerAudio.set(t, slots);
    // One at a time: renders share the CPU with decoding the next track.
    void t.layers.reduce<Promise<void>>(
      (chain, l, k) =>
        chain.then(async () => {
          try {
            slots[k] = await this.renderLayer(t, l, await this.host.loadTrack(l));
          } catch (e) {
            console.warn(`layer ${l.title} unavailable:`, e);
            slots[k] = null;
          }
        }),
      Promise.resolve(),
    );
  }

  /**
   * Cut a layer's loop (plus a margin) out of its source and render it to
   * the host's key: pitch-corrected for the rate it will play at, plus the
   * planned key shift. Always rendered (keylock or not): a loop riding a
   * track at the wrong pitch is a clash, not a tempo change.
   */
  private async renderLayer(host: SetTrack, l: Layer, src: LoadedTrack): Promise<LayerAudio | null> {
    const g = gridOf(src.analysis);
    const a0 = posOfBar(g, l.srcBar);
    const len = posOfBar(g, l.srcBar + l.srcBars) - a0;
    const b = src.buffer;
    if (l.part === "vocal" && b.numberOfChannels < 4) return null; // the vocal stem is the point
    if (l.part === "drop" && b.numberOfChannels < 6) return null; // its lead alone: needs the kit out of it
    const pad = 0.5;
    const s0 = Math.max(0, Math.floor((a0 - pad) * b.sampleRate));
    const s1 = Math.min(b.length, Math.ceil((a0 + len + pad) * b.sampleRate));
    if (s1 - s0 < len * b.sampleRate) return null;
    const part = new AudioBuffer({ numberOfChannels: b.numberOfChannels, length: s1 - s0, sampleRate: b.sampleRate });
    for (let c = 0; c < b.numberOfChannels; c++) part.copyToChannel(b.getChannelData(c).subarray(s0, s1), c);
    // (The rest of the song was loaded for these few bars.)
    freeBuffer(b);
    // The host's rate where the loop plays (a loop over the mix comes after its tempo ride).
    const hostBpm = host.change && l.fromBar >= host.change.bar ? 60 / host.change.beat : host.bpm;
    const hostBeat = 60 / (hostBpm * rateAtBar(host, l.fromBar));
    const srcBeat = beatAtBar(g, l.srcBar);
    const rate = srcBeat / (l.beatRatio * hostBeat);
    const shifted = await shiftPitch(part, keylockSemitones(rate, l.keyShift));
    const a = a0 - s0 / b.sampleRate;
    // The loop as its own seamless buffer (crossfaded wrap, see loop.ts),
    // starting on its first downbeat: the loop deck loops it whole.
    // A vocal is chopped instead: one hook word in a rhythm. No clear hook
    // word, no layer: a mumble looped over a drop is only clutter.
    const vocal = l.part === "vocal";
    const beat = srcBeat / l.beatRatio; // a host beat, in source seconds
    // Each layer its own rhythm: seeded by where it plays and what it chops.
    const seed = seedOf(host.id, l.id, l.fromBar, l.srcBar);
    // On a drop, the voice as it was sung. Else mostly whole bars going round;
    // now and then finger-drummed all through, or called and answered.
    const style: ChopStyle = l.sung ? "sung" : seed % 5 < 3 ? "bars" : seed % 5 === 3 ? "drums" : "call";
    const chop = vocal ? await chopBuffer(this.engine.ctx, shifted, a, a + len, beat, style, CHOP_BARS, seed) : null;
    if (chop) console.info(`layer vocal: ${l.title} over ${host.title}: ${chop.kind} (${style})`);
    // A riff is flipped like a bootleg most of the time (cuts, stabs,
    // repeats over the host's drums), a straight loop the rest.
    // (A triple drop lands as itself: cut up, it wouldn't read as that song's drop.)
    const flip = l.part === "riff" && seed % 4 !== 0 ? flipBuffer(shifted, a, beat, Math.round(len / beat), FLIP_BARS, seed) : null;
    if (flip) console.info(`layer riff: ${l.title} over ${host.title}: flipped`);
    const buffer = vocal ? chop?.buffer : (flip ?? loopBuffer(this.engine.ctx, shifted, a, len));
    if (!buffer) return null;
    // (Its picture too: `Deck.load` drew it as the loop came in, and the decks stood still for 120 ms.)
    await waveformAsync(buffer).catch(() => {});
    let gainDb = src.analysis.gainDb;
    if (chop) {
      // A sung hook alone is far quieter than the song it came from, and
      // stems differ a lot: some hooks came in 8-10 dB under the host and
      // were lost. Level the vocal itself to VOCAL_LUFS.
      if (chop.lufs > -50) gainDb = Math.max(-12, Math.min(9, VOCAL_LUFS - chop.lufs, 2 - chop.peakDb));
    }
    // (Leveled here already: no isolation lift on top.)
    return {
      track: { ...src, buffer, voxLufs: undefined, analysis: { ...src.analysis, beat: srcBeat, bpm: 60 / srcBeat, downbeat0: 0, change: null, gainDb } },
      a: 0,
      len: vocal ? CHOP_BARS * 4 * beat : flip ? FLIP_BARS * 4 * beat : len,
    };
  }

  /**
   * Start a layer on a free loop deck, phrase-locked to the host deck: its
   * rate is taken from what the host is really doing, so it can't drift.
   * Vocals come in through a quick high-pass sweep with the host's own
   * vocal ducked; riffs slam in on the one with the host's bass swapped
   * out. A vocal echoes out in time when it ends (its last beat only: an echo
   * over every loop was heard as echo all set long); a riff ends dry.
   */
  private playLayer(index: number, host: Deck, l: Layer, audio: LayerAudio, t0: number, t1: number): void {
    const now = this.engine.ctx.currentTime;
    const d = this.engine.layers.find((x) => this.ownsLayer(x) && (this.layerBusy.get(x) ?? 0) <= Math.max(now, t0 - 0.01));
    if (!d || !host.grid || t1 <= t0) return;
    if (l.part === "vocal" && audio.track.buffer.numberOfChannels < 4) return;
    this.layerBusy.set(d, t1 + 0.05);
    const hostBeat = host.beatSec(l.fromBar);
    d.load(audio.track);
    this.layerTracks.add(audio.track);
    d.resetMix(now);
    d.setRate(audio.track.analysis.beat / (l.beatRatio * hostBeat));
    const vocal = l.part === "vocal";
    const moves: Parameters<Deck["automate"]>[0] = [];
    // Where the host is only its singer, it keeps its voice and the loop steps out.
    const solos = vocal && !l.overMix && host.track && host.grid
      ? soloBars(host.track.buffer, (b) => posOfBar(host.grid!, b), l.fromBar, l.toBar).map(([a, b]): [number, number] => [host.timeOfBar(a), host.timeOfBar(b)])
      : [];
    if (solos.length) console.info(`layer vocal: ${l.title} leaves ${host.track?.title} alone for ${solos.length} stretch(es)`);
    if (vocal) {
      moves.push({ side: "in", target: "inst", at: t0, value: 0 });
      moves.push({ side: "in", target: "hp", at: t0, value: 1800 }, { side: "in", target: "hp", at: t0, value: 120, until: t0 + hostBeat });
      // Presence: a separated vocal over a full drop lost its consonants (the
      // words were heard as a smear). +3 dB on the top band brings them back.
      moves.push({ side: "in", target: "high", at: t0, value: VOCAL_PRESENCE_DB });
      // Over a double drop it sings over two full drops: a touch louder.
      moves.push({ side: "in", target: "fader", at: t0, value: l.overMix ? 1 : 0.9 }, ...loopFader(t1, 0.9, solos));
    } else if (l.part === "drop") {
      // A triple drop: the third record's lead takes the outgoing's place in
      // the double drop. Its bass, kit and singer are cut: the double drop
      // already has a bassline and two kits.
      moves.push({ side: "in", target: "vox", at: t0, value: 0 }, { side: "in", target: "drums", at: t0, value: 0 });
      moves.push({ side: "in", target: "low", at: t0, value: EQ_KILL_DB }, { side: "in", target: "mid", at: t0, value: 3 }, { side: "in", target: "fader", at: t0, value: 1 });
    } else {
      if (d.hasStems) moves.push({ side: "in", target: "vox", at: t0, value: 0 });
      // A riff is a bass swap: the loop brings its bass and mids, the host
      // keeps its drums' top. The loop's own hats are cut (two sets of hats
      // smeared the groove), and it sits under the host: at full level it
      // measured ~7 dB over the bass-swapped host and buried it.
      moves.push({ side: "in", target: "high", at: t0, value: EQ_KILL_DB }, { side: "in", target: "fader", at: t0, value: 0.7 });
    }
    d.automate(moves);
    d.playLoop(t0, audio.a, audio.len, t1);
    // (Not where the host sings on alone, or the loop has stepped out already.)
    if (vocal && !solos.some(([, b]) => b >= t1 - 0.05)) d.echo(t1 - hostBeat, t1, echoStep(hostBeat), LOOP_ECHO);
    // The host makes room: its bass for a riff, its vocal for a vocal.
    // Its mids dip into a pocket for the vocal, and its own singer ducks.
    const pocket: Parameters<Deck["automate"]>[0] = [
      { side: "out", target: "mid", at: t0 - hostBeat, value: 0 },
      { side: "out", target: "mid", at: t0 - hostBeat, value: POCKET_DB, until: t0 },
      { side: "out", target: "mid", at: t1, value: POCKET_DB },
      { side: "out", target: "mid", at: t1, value: 0, until: t1 + hostBeat },
    ];
    // Under a triple drop its own lead steps out for the third: three leads
    // at once was noise ("triple drop sound is very off").
    const hostMoves: Parameters<Deck["automate"]>[0] = l.part === "drop"
      ? [
          { side: "out", target: host.hasDrums ? "music" : "mid", at: t0, value: host.hasDrums ? 0 : 3 * POCKET_DB },
          ...(host.hasStems ? [{ side: "out", target: "vox", at: t0, value: 0 } as const] : []),
        ]
      : vocal
      ? [
          ...pocket,
          ...(host.hasStems ? hostVoice(t0, t1, hostBeat, solos) : []),
        ]
      : [
          { side: "out", target: "low", at: t0, value: EQ_KILL_DB },
          { side: "out", target: "low", at: t1, value: 0 },
        ];
    host.automate(hostMoves);
    // Over a double drop both decks are playing: the incoming makes room too.
    const other = l.overMix && this.pending?.out === host ? this.pending.inn : null;
    // Its mids dip for the third lead, which has no bass or kit to carry it.
    if (l.part === "drop" && other) other.automate(pocket);
    if (vocal && other) other.automate(hostMoves.filter((m) => m.target === "mid" || (other.hasStems && m.target === "vox")));
    this.host.onEvent?.({ type: "layer", index, deck: d.id as LayerDeckId, layer: l });
  }

  /** C/D is free for a layer: empty, or holding one of the conductor's own loops (not a track loaded by hand). */
  private ownsLayer(d: Deck): boolean {
    return !d.track || this.layerTracks.has(d.track);
  }

  /** Other songs' loops over the playing track, scheduled like its cues. */
  private scheduleLayers(cur: SetTrack, live: Deck, now: number): void {
    const audio = this.layerAudio.get(cur);
    cur.layers?.forEach((l, k) => {
      const key = `${this.index}:L${k}`;
      if (this.fired.has(key)) return;
      const t0 = live.timeOfBar(l.fromBar);
      if (t0 - now > LOOKAHEAD) return;
      this.fired.add(key);
      const got = audio?.[k];
      if (t0 < now - 0.05 || !got) {
        if (got === undefined) this.host.onEvent?.({ type: "error", message: `${l.title} loop wasn't ready in time; skipped it.` });
        return;
      }
      this.playLayer(this.index, live, l, got, t0, live.timeOfBar(l.toBar));
    });
  }

  private tick(): void {
    const plan = this.plan;
    const live = this.live;
    if (!plan || !live?.track) return;
    const now = this.engine.ctx.currentTime;

    // Layers on the playing track, also while a transition runs: a loop
    // over a double drop starts after the next track has come in.
    this.scheduleLayers(plan.tracks[this.index]!, live, now);

    if (this.pending) {
      const p = this.pending;
      if (!p.handedOver && now >= p.sched.handoverAt) {
        p.handedOver = true;
        this.host.onEvent?.({ type: "track", index: p.index, deck: ab(p.inn) });
      }
      if (now >= p.sched.outEndsAt + 0.1) {
        p.out.stop();
        this.live = p.inn;
        this.index = p.index;
        this.pending = null;
        this.loaded.delete(p.index - 1);
        void this.prepare(this.index + 1).catch(() => {});
      }
      return;
    }

    const cur = plan.tracks[this.index]!;
    this.ride(cur, live, now);
    // The director's cues for the playing track, scheduled within the lookahead.
    cur.fx.forEach((cue, k) => {
      const key = `${this.index}:${k}`;
      if (this.fired.has(key)) return;
      const t = live.timeOfBar(cue.bar);
      if (t - now > LOOKAHEAD) return;
      this.fired.add(key);
      if (t < now - 0.05) return; // missed (e.g. after a seek): skip rather than fire late
      if (fire(this.fx, cue.fx, { deck: live, at: t, beats: cue.beats })) this.host.onEvent?.({ type: "fx", index: this.index, fx: cue.fx, reason: cue.reason });
    });
    const next = plan.tracks[this.index + 1];
    if (!next) {
      if (!this.ending && live.timeOfBar(cur.outBar) - now < LOOKAHEAD) this.finish(live, cur);
      return;
    }
    // The next track couldn't be loaded: drop it and come into the one after
    // with an echo-out on the next phrase (any planned move assumed the dropped track).
    if (this.failed.has(next)) {
      plan.tracks.splice(this.index + 1, 1);
      this.loaded.delete(this.index + 1);
      for (const [k, v] of [...this.loaded.entries()].sort((a, b) => a[0] - b[0])) {
        if (k > this.index + 1) {
          this.loaded.delete(k);
          this.loaded.set(k - 1, v);
        }
      }
      const after = plan.tracks[this.index + 1];
      if (after) {
        const b = Math.ceil((live.bar() + 4) / 4) * 4;
        cur.outBar = b + 1;
        after.trans = { kind: "echo_out", fromBar: b, len: 1, enterAt: b + 1, swapAt: null, echoDiv: 0.25, voxOut: null, loopFrom: null, loopBars: null, voxInFrom: null, air: null };
        void this.prepare(this.index + 1).catch(() => {});
      }
      return;
    }
    let tFrom = live.timeOfBar(next.trans.fromBar);
    // Seeked or jumped past the planned exit: the move's times are in the
    // past, and running it would fire all its automation at once. Leave
    // on the next bar instead.
    if (tFrom < now - 0.05) {
      this.cutSoon(live, cur, next);
      tFrom = live.timeOfBar(next.trans.fromBar);
    }
    if (tFrom - now > LOOKAHEAD) return;
    const ready = this.loaded.get(this.index + 1);
    void ready?.then((track) => {
      if (this.pending || this.plan !== plan || this.live !== live || plan.tracks[this.index + 1] !== next) return;
      this.transition(live, track, this.index + 1);
    });
    // Not decoded in time: give the current track another phrase rather than cut early.
    if (tFrom - now < 0.25) {
      if (live.track) this.postpone(live.track.analysis, cur, next, 8);
      // About to run out of track while waiting: hold the current phrase in
      // a 4-bar loop on the grid (as a DJ would) instead of playing into silence.
      if (live.track && cur.outBar + 8 >= live.track.analysis.bars && !live.loop) live.setLoop(16);
      this.host.onEvent?.({ type: "postponed", index: this.index + 1 });
    }
  }

  /** Push the move out of `cur` (whose analysis is `a`) back `by` bars, or to the drop it needs, with everything timed with it. */
  private postpone(a: Analysis, cur: SetTrack, next: SetTrack, by: number): void {
    const tr = next.trans;
    // A drop-on-drop move waits for the outgoing's *next* drop, so both
    // drops still hit together. Pushing it 8 bars landed the incoming's
    // drop in the middle of the outgoing's (heard as "out of sync").
    if ((tr.kind === "double_drop" || tr.kind === "mashup" || tr.kind === "trade") && tr.swapAt !== null) {
      // (A trade starts on the shared drop; the others arrive at it.)
      const swap = tr.kind === "trade" ? tr.fromBar : tr.swapAt;
      const d = a.drops.find((x) => x >= swap + 8 && x <= swap + 48 && x + 16 < a.bars);
      if (d !== undefined) by = d - swap;
      else next.trans = { ...tr, kind: "bassswap" };
      // Its loop over the double drop moves with it.
      for (const l of cur.layers ?? []) if (l.overMix && l.fromBar >= swap) Object.assign(l, { fromBar: l.fromBar + by, toBar: l.toBar + by });
    }
    const t = next.trans;
    for (const k of ["fromBar", "enterAt"] as const) t[k] += by;
    if (t.swapAt !== null) t.swapAt += by;
    if (t.voxOut != null) t.voxOut += by;
    if (t.voxInFrom != null) t.voxInFrom += by;
    cur.outBar += by;
  }

  /** The playing deck and track, when nothing is in the way of a live move on it. */
  private free(): { live: Deck; cur: SetTrack; next: SetTrack | null; bar: number; exit: number } | null {
    const live = this.live;
    const cur = this.plan?.tracks[this.index];
    if (!live?.track || !cur || this.pending || !this.running) return null;
    const next = this.plan!.tracks[this.index + 1] ?? null;
    const now = this.engine.ctx.currentTime;
    if (live.busyUntil > now) return null;
    return { live, cur, next, bar: live.bar(), exit: next?.trans.fromBar ?? cur.outBar };
  }

  /**
   * "Drop now": the next bar rolls up and lands on this song's next drop. With
   * none left before the next move, the next song's drop slams in instead.
   */
  async dropNow(): Promise<"drop" | "next" | "busy" | "none"> {
    const f = this.free();
    if (!f || f.exit - f.bar < 2.5) return "busy";
    const drop = f.live.track!.analysis.drops.find((d) => d > f.bar + 2 && d + 8 <= f.exit);
    if (drop !== undefined) {
      const at = f.live.nextBeat(4, this.engine.ctx.currentTime + 0.15);
      const beat = f.live.beatSec(f.live.bar(at));
      if (!fire(this.fx, "roll_build:1", { deck: f.live, at, beats: 4, jumpTo: drop })) return "busy";
      fire(this.fx, "impact:boom", { deck: f.live, at: at + 4 * beat, beats: 2 });
      return "drop";
    }
    if (!f.next) return "none";
    const k = this.index + 1;
    const track = await this.prepare(k).catch(() => null);
    const g = this.free();
    if (!track || !g || g.live !== f.live || g.next !== f.next) return "busy";
    const a = track.analysis;
    const after = this.plan!.tracks[k + 1];
    const until = after?.trans.fromBar ?? f.next.outBar;
    const land = a.drops.find((d) => d + 8 <= until) ?? a.drops.find((d) => d + 24 <= a.bars);
    if (land === undefined) return "none";
    // Planned to leave before its drop: it stays for it now.
    if (until < land + 8) {
      const by = Math.ceil((land + 16 - until) / 8) * 8;
      if (after) this.postpone(a, g.next!, after, by);
      else g.next!.outBar = Math.min(a.bars, until + by);
    }
    const b = Math.ceil(g.live.bar() + 1.2);
    g.cur.outBar = b;
    g.next!.inBar = land;
    g.next!.trans = { kind: "slam", fromBar: b, len: 0, enterAt: b, swapAt: null, echoDiv: null, voxOut: null, loopFrom: null, loopBars: null, voxInFrom: null, air: 0.5 };
    return "next";
  }

  /** "Rewind that": pull up, and the last drop comes round again from its build. */
  pullUp(): "ok" | "busy" | "none" {
    const f = this.free();
    if (!f || f.exit - f.bar < 2.5) return "busy";
    const a = f.live.track!.analysis;
    const drop = [...a.drops].reverse().find((d) => d <= f.bar - 1);
    if (drop === undefined) return "none";
    const at = f.live.nextBeat(4, this.engine.ctx.currentTime + 0.15);
    return fire(this.fx, "rewind:8", { deck: f.live, at, beats: 4, jumpTo: Math.max(a.startBar, drop - 8) }) ? "ok" : "busy";
  }

  /** "Stay on this one": the next move waits 16 bars more (for its drop, if it lands on one). */
  stay(): "ok" | "busy" | "none" {
    const f = this.free();
    if (!f?.next) return f ? "none" : "busy";
    if (f.live.timeOfBar(f.exit) - this.engine.ctx.currentTime < LOOKAHEAD + 0.2) return "busy";
    // Only as far as the song goes: whole phrases, and none left means it can't.
    const room = f.live.track!.analysis.bars - 8 - f.cur.outBar;
    const by = room >= 16 ? 16 : room >= 8 ? 8 : 0;
    if (!by) return "none";
    this.postpone(f.live.track!.analysis, f.cur, f.next, by);
    return "ok";
  }

  /** The beat the last tempo-ride step was scheduled on (one step per beat). */
  private rideBeat = -1;

  /**
   * The planned tempo ride, a step on every beat (a few hundredths of a
   * percent each, like a DJ easing the pitch fader). Steps are scheduled
   * just ahead, sample-accurately, and only inside the ride, so a manual
   * tempo change anywhere else is left alone. The keylocked buffer carries
   * the matching pitch curve.
   */
  private ride(cur: SetTrack, live: Deck, now: number): void {
    if (!cur.ramp || !live.grid || live.loop) return;
    const at = live.nextBeat(1, now + 0.02);
    if (at - now > 0.2 || Math.abs(at - this.rideBeat) < 1e-3) return;
    const bar = live.bar(at);
    if (!inRamp(cur, bar)) return;
    const want = rateAtBar(cur, bar);
    this.rideBeat = at;
    if (Math.abs(want - live.rate) > 1e-6) live.setRate(want, at);
  }

  private transition(out: Deck, track: LoadedTrack, index: number): void {
    const plan = this.plan!;
    const next = plan.tracks[index]!;
    const inn = out === this.engine.decks.A ? this.engine.decks.B : this.engine.decks.A;
    let trans = next.trans;
    const beatmatched = ["blend", "bassswap", "double_drop", "filter", "acapella_build", "bootleg", "mashup", "trade", "chop_in", "melt", "roll_in", "poly_loop", "word_loop", "vocal_out", "drum_swap"].includes(trans.kind);
    // A stem move needs stems on both decks (a stem can fail to load, or the
    // plan predates a re-scan): degrade to the plain move with the same timing.
    if (["acapella_build", "bootleg", "mashup"].includes(trans.kind) && (track.buffer.numberOfChannels < 4 || !out.hasStems)) {
      trans = { ...trans, kind: trans.kind === "mashup" ? "double_drop" : "bassswap" };
    }
    // (Nor an acapella without a singer: stem bleed over a beat.)
    if (["acapella_build", "bootleg"].includes(trans.kind) && this.buildAudio.get(next) === null) trans = { ...trans, kind: "bassswap" };
    if (trans.kind === "word_loop" && !out.hasStems) trans = { ...trans, kind: "roll_in" };
    // A drum swap needs a drum stem on both (tracks separated before drums
    // were kept get theirs in the background): the same timing as a bass swap.
    if (trans.kind === "drum_swap" && (track.buffer.numberOfChannels < 6 || !out.hasDrums)) {
      console.info(`drum swap -> bass swap: no drum stem yet on ${!out.hasDrums ? "the outgoing" : "the incoming"}`);
      trans = { ...trans, kind: "bassswap" };
    }
    // Mid-track effects on the outgoing deck must not fight its exit move.
    for (let k = 0; k < (plan.tracks[index - 1]?.fx.length ?? 0); k++) this.fired.add(`${index - 1}:${k}`);
    let rate = 1;
    if (beatmatched) {
      // Recomputed live from what the outgoing deck is really doing; beyond
      // +-10% (no keylock yet) the pitch shift is ugly, so cut instead.
      // (The tempos where the move happens: either track may switch tempo elsewhere.)
      const r = matchRate(60 / out.beatSec(trans.fromBar), 60 / beatAtBar(gridOf(track.analysis), next.inBar), 0.1);
      if (r === null) {
        const end = trans.fromBar + Math.max(1, trans.len);
        trans = { ...trans, kind: "echo_out", fromBar: end - 1, len: 1, enterAt: end, echoDiv: 0.25 };
      } else rate = r;
    }
    const kits = out.hasDrums && track.buffer.numberOfChannels >= 6;
    // (Under a triple drop the third song's lead has the outgoing's place; under a voice nobody answers.)
    const over = (plan.tracks[index - 1]?.layers ?? []).filter((l) => l.overMix);
    const floor = kits && trans.kind === "double_drop" && trans.swapAt !== null && !over.some((l) => l.part === "drop")
      ? floorPlan(slotWeights(out.track!, trans.swapAt), slotWeights(track, next.inBar + trans.swapAt - trans.enterAt), !over.length)
      : [];
    if (floor.some((f) => f !== "in")) console.info(`double drop floor: ${floor.join(" ")}`);
    const stemMove = ["acapella_build", "bootleg"].includes(trans.kind);
    const made = stemMove ? this.buildAudio.get(next) : null;
    const voice = made?.bars === (trans.swapAt ?? 0) - trans.enterAt && made.first === (trans.loopFrom ?? next.inBar) ? made : null;
    // (Never before now: the move is scheduled just over a second ahead.)
    const pick = voice ? Math.max(0, Math.min(voice.pick / rate, out.timeOfBar(trans.enterAt) - this.engine.ctx.currentTime - 0.1)) : 0;
    const sched = scheduleTransition(trans, (b) => out.timeOfBar(b), 4 * out.beatSec(trans.fromBar), {
      kits,
      floor,
      bed: voice && voice.swapAt === trans.swapAt ? voice.bed : "full",
      pick,
      ...(voice ? { alone: voice.alone } : {}),
    });
    inn.load(track);
    inn.resetMix();
    inn.setRate(rate);
    out.automate(sched.moves.filter((m) => m.side === "out"));
    inn.automate(sched.moves.filter((m) => m.side === "in"));
    if (sched.echo) out.echo(sched.echo.at, sched.echo.until, sched.echo.delaySec);
    if (sched.exitFx) {
      const r = trans.kind === "switch_up" ? matchRate(60 / out.beatSec(trans.fromBar), 60 / beatAtBar(gridOf(track.analysis), next.inBar), 0.5) : null;
      const ratio = r ? 1 / r : null;
      const beat = out.beatSec(trans.fromBar);
      fire(this.fx, sched.exitFx.id, { deck: out, at: sched.exitFx.at, beats: (sched.exitFx.until - sched.exitFx.at) / beat, ...(ratio ? { ratio } : {}) });
    }
    const g = inn.grid!;
    if (stemMove && trans.loopFrom != null && trans.loopBars && trans.swapAt != null) {
      // Hook loop: the incoming's sung hook repeats, phrase-locked to the
      // outgoing, until the swap; then the deck jumps to its drop (slip-mode
      // override, so the grid never moves). Native buffer looping is
      // sample-accurate, so the loop can't drift against the other deck.
      const a = posOfBar(g, trans.loopFrom);
      const len = posOfBar(g, trans.loopFrom + trans.loopBars) - a;
      const t0 = sched.startIn;
      const drop = posOfBar(g, next.inBar + (trans.swapAt - trans.enterAt));
      const sung = voice?.buffer;
      inn.play(t0, a);
      inn.override(
        t0,
        sched.handoverAt,
        (start) => {
          if (sung) {
            const s = inn.source(sung);
            s.start(start, voice.pick - pick * inn.rate);
            return [s];
          }
          // The set was changed since: loop the phrase (crossfaded wrap: cut at the bar line it clicked).
          const s = inn.source(loopBuffer(this.engine.ctx, inn.track!.buffer, a, len));
          s.loop = true;
          s.loopStart = 0;
          s.loopEnd = len;
          s.start(start, 0);
          return [s];
        },
        { after: { pos: drop }, posFn: (t) => a + ((Math.max(0, t - t0 - pick) * inn.rate) % len) },
      );
    } else {
      inn.play(sched.startIn, Math.max(0, posOfBar(g, next.inBar) - pick * rate));
    }
    // (An acapella is its own build: a riser and a sweep on top of it drowned the words.)
    if (stemMove) fire(this.fx, "impact:boom", { deck: out, at: sched.handoverAt, beats: 2 });
    else if (trans.kind === "mashup") this.buildInto(out, sched.handoverAt);
    out.stop(sched.outEndsAt + 0.05);
    this.pending = { out, inn, index, sched, handedOver: false };
    // Start preparing the tracks after this one now, two ahead: decoding,
    // stems and the keylock render can take 10-35 s, and in a rapid set the
    // next move can be due ~25 s after this one (measured: 7 holds in a
    // 9-minute set preparing one ahead, and a held double drop lost its sync).
    const ahead = this.prepare(index + 1);
    void ahead.then(() => this.prepare(index + 2)).catch(() => {});
    this.host.onEvent?.({ type: "transition", index, deck: ab(inn), kind: trans.kind, rate });
  }

  /**
   * A proper build into a mashup's drop: a riser over the last bars, the
   * outgoing high-passed away, and an impact on the one. Same layering as the
   * FX director's builds into drops.
   */
  private buildInto(out: Deck, swap: number): void {
    const barSec = 4 * out.beatSec(out.bar(swap) - 0.5);
    const now = this.engine.ctx.currentTime;
    const bars = swap - now > 8 * barSec + 0.05 ? 8 : swap - now > 4 * barSec + 0.05 ? 4 : 0;
    if (bars) fire(this.fx, `riser:${bars}`, { deck: out, at: swap - bars * barSec, beats: bars * 4 });
    if (swap - now > 2 * barSec + 0.05) fire(this.fx, "hp_sweep:2", { deck: out, at: swap - 2 * barSec, beats: 8 });
    fire(this.fx, "impact:boom", { deck: out, at: swap, beats: 2 });
  }

  private finish(deck: Deck, cur: SetTrack): void {
    this.ending = true;
    const end = deck.timeOfBar(cur.outBar);
    const barSec = 4 * deck.beatSec(cur.outBar - 1);
    deck.automate([
      { side: "out", target: "fader", at: end - 4 * barSec, value: 1 },
      { side: "out", target: "fader", at: end - 4 * barSec, value: 0, until: end },
    ]);
    deck.stop(end + 0.05);
    const ms = Math.max(0, (end - this.engine.ctx.currentTime) * 1000 + 200);
    setTimeout(() => {
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
      this.host.onEvent?.({ type: "end" });
    }, ms);
  }
}

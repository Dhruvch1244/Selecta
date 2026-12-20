// The audio graph: four decks into a mix bus, a brick-wall-ish limiter, master
// volume and master metering, plus the crossfader, a headphone cue bus
// (split cue: mix in the left ear, cue in the right) and a recording tap.
// The UI talks to this object only; it never creates audio nodes itself.

import { type AnyDeckId, Deck, type DeckId } from "./deck";
import { type MeterState, newMeter, stepMeter } from "./meter";

/** Which side of the crossfader a deck is on ("thru": not affected). */
export type XfAssign = "L" | "R" | "thru";
/** Smooth: both sides full at the centre, a gentle fall to each end. Sharp: a scratch cut at the very ends. */
export type XfCurve = "smooth" | "sharp";

/** Gain of one crossfader side at position `x` (-1 = all left, 1 = all right). */
export function xfGain(side: "L" | "R", x: number, curve: XfCurve): number {
  const away = side === "L" ? x : -x; // 0 at the centre, 1 at the far end from this side
  if (away <= 0) return 1;
  if (curve === "sharp") return away >= 0.97 ? 0 : away > 0.9 ? (0.97 - away) / 0.07 : 1;
  return Math.cos((Math.min(1, away) * Math.PI) / 2);
}

export class Engine {
  readonly ctx: AudioContext;
  readonly decks: Record<DeckId, Deck>;
  /** Loop decks C and D: other songs' hooks and riffs layered over A/B. */
  readonly layers: readonly [Deck, Deck];
  /** All four decks by id (A/B are `decks`, C/D are `layers`). */
  readonly all: Record<AnyDeckId, Deck>;
  readonly limiterReady: Promise<void>;
  /** The limiter worklet is in the signal path (false: it failed to load and the mix runs unlimited). */
  limiterActive = false;
  /** Deepest limiter gain reduction over the last ~50 ms (dB, <= 0). */
  limiterReductionDb = 0;
  /** Master one-shots (horns, risers, impacts) join the mix before the limiter. */
  readonly fxBus: GainNode;
  master: MeterState = newMeter();
  /** Crossfader position (-1..1), side per deck and curve. */
  crossfader = { x: 0, curve: "smooth" as XfCurve, assign: { A: "L", B: "R", C: "thru", D: "thru" } as Record<AnyDeckId, XfAssign> };
  /** Decks sent to the headphone cue, and whether split cue is on. */
  readonly cue: Record<AnyDeckId, boolean> = { A: false, B: false, C: false, D: false };
  splitCue = false;
  private readonly mix: GainNode;
  /** The limited mix before the master volume: what a recording captures. */
  private readonly post: GainNode;
  private readonly volume: GainNode;
  private readonly outMain: GainNode;
  private readonly outSplit: GainNode;
  private readonly cueBus: GainNode;
  private readonly analyser: AnalyserNode;
  private readonly buf: Float32Array<ArrayBuffer>;
  private rec: { node: AudioWorkletNode; sink: GainNode; startedAt: number } | null = null;

  constructor(ctx = new AudioContext({ latencyHint: "interactive" })) {
    this.ctx = ctx;
    this.mix = ctx.createGain();
    this.post = ctx.createGain();
    this.volume = ctx.createGain();
    this.volume.gain.value = 0.85;
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 1024;
    this.buf = new Float32Array(this.analyser.fftSize);
    // Mix -> brickwall limiter (-1 dBFS ceiling) -> post -> master volume. Until
    // the worklet module has loaded (a few ms) the mix runs straight on, so
    // nothing is ever silent waiting on it.
    this.mix.connect(this.post).connect(this.volume);
    // Output: normally the stereo mix. Split cue puts the mix (mono) in the
    // left ear and the cue bus (mono) in the right, for headphones on the
    // one output a laptop has.
    this.outMain = ctx.createGain();
    this.outSplit = ctx.createGain();
    this.outSplit.gain.value = 0;
    this.volume.connect(this.outMain).connect(ctx.destination);
    const mono = () => {
      const g = ctx.createGain();
      g.channelCount = 1;
      g.channelCountMode = "explicit";
      g.channelInterpretation = "speakers";
      return g;
    };
    this.cueBus = ctx.createGain();
    this.cueBus.gain.value = 0.8;
    const merge = ctx.createChannelMerger(2);
    this.volume.connect(mono()).connect(merge, 0, 0);
    this.cueBus.connect(mono()).connect(merge, 0, 1);
    merge.connect(this.outSplit).connect(ctx.destination);
    this.fxBus = ctx.createGain();
    this.fxBus.gain.value = 0.7;
    this.fxBus.connect(this.mix);
    this.limiterReady = loadLimiter(ctx).then((lim) => {
      this.mix.disconnect(this.post);
      this.mix.connect(lim).connect(this.post);
      this.limiterActive = true;
      lim.port.onmessage = (e: MessageEvent<number>) => (this.limiterReductionDb = e.data);
    }).catch((e) => console.warn("limiter unavailable, running unlimited:", e));
    this.volume.connect(this.analyser);
    this.decks = { A: new Deck(ctx, "A", this.mix), B: new Deck(ctx, "B", this.mix) };
    this.layers = [new Deck(ctx, "C", this.mix), new Deck(ctx, "D", this.mix)];
    this.all = { ...this.decks, C: this.layers[0], D: this.layers[1] };
    for (const d of Object.values(this.all)) {
      d.heardTime = () => this.heardTime();
      d.cueSend.connect(this.cueBus);
    }
    this.applyCrossfader();
  }

  /** Move the crossfader, reassign a deck or change the curve; gains glide (no zipper noise). */
  setCrossfader(p: { x?: number; curve?: XfCurve; assign?: Partial<Record<AnyDeckId, XfAssign>> }): void {
    const c = this.crossfader;
    if (p.x !== undefined) c.x = Math.max(-1, Math.min(1, p.x));
    if (p.curve) c.curve = p.curve;
    if (p.assign) c.assign = { ...c.assign, ...p.assign };
    this.applyCrossfader();
  }
  private applyCrossfader(): void {
    const { x, curve, assign } = this.crossfader;
    for (const [id, d] of Object.entries(this.all) as [AnyDeckId, Deck][]) {
      const side = assign[id];
      d.xfade.gain.setTargetAtTime(side === "thru" ? 1 : xfGain(side, x, curve), this.ctx.currentTime, 0.004);
    }
  }

  /** Send a deck to the headphone cue (heard in the right ear when split cue is on). */
  setCue(id: AnyDeckId, on: boolean): void {
    this.cue[id] = on;
    this.all[id].cueSend.gain.setTargetAtTime(on ? 1 : 0, this.ctx.currentTime, 0.01);
  }
  /** Split cue: headphones only. On speakers it would play the mix on the left alone. */
  setSplitCue(on: boolean): void {
    this.splitCue = on;
    const t = this.ctx.currentTime;
    this.outMain.gain.setTargetAtTime(on ? 0 : 1, t, 0.01);
    this.outSplit.gain.setTargetAtTime(on ? 1 : 0, t, 0.01);
  }

  /** Recording in progress: context time it started (tracklist offsets count from it). */
  get recordingSince(): number | null {
    return this.rec?.startedAt ?? null;
  }
  /**
   * Record the limited mix (before the master volume, so the knob doesn't
   * change the file): `onBlock` gets interleaved 16-bit stereo PCM, about
   * five blocks a second.
   */
  async startRecording(onBlock: (pcm: Int16Array) => void): Promise<void> {
    if (this.rec) return;
    await this.resume();
    await this.ctx.audioWorklet.addModule(new URL("./recorder-worklet.js", import.meta.url));
    const node = new AudioWorkletNode(this.ctx, "selecta-recorder", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 2, channelCountMode: "explicit" });
    const sink = this.ctx.createGain();
    sink.gain.value = 0;
    node.port.onmessage = (e: MessageEvent<{ l: Float32Array; r: Float32Array } | string>) => {
      if (typeof e.data === "string") return;
      onBlock(interleave16(e.data.l, e.data.r));
    };
    this.post.connect(node);
    node.connect(sink).connect(this.ctx.destination);
    this.rec = { node, sink, startedAt: this.ctx.currentTime };
  }
  /** Stop recording; resolves once the last block has been handed to `onBlock`. */
  async stopRecording(): Promise<void> {
    const r = this.rec;
    if (!r) return;
    this.rec = null;
    await new Promise<void>((done) => {
      const prev = r.node.port.onmessage;
      r.node.port.onmessage = (e) => {
        if (e.data === "stopped") done();
        else prev?.call(r.node.port, e);
      };
      r.node.port.postMessage("stop");
      setTimeout(done, 1000); // the context may be suspended
    });
    this.post.disconnect(r.node);
    r.node.disconnect();
    r.sink.disconnect();
  }

  /** Browsers start contexts suspended until a user gesture. */
  async resume(): Promise<void> {
    if (this.ctx.state !== "running") await this.ctx.resume();
    await this.limiterReady;
  }

  decode(bytes: ArrayBuffer): Promise<AudioBuffer> {
    return this.ctx.decodeAudioData(bytes);
  }

  setVolume(v: number): void {
    this.volume.gain.setTargetAtTime(v, this.ctx.currentTime, 0.01);
  }

  tickMeters(nowMs: number, dtMs: number): void {
    this.analyser.getFloatTimeDomainData(this.buf);
    this.master = stepMeter(this.master, this.buf, nowMs, dtMs);
    for (const d of Object.values(this.all)) d.tickMeter(nowMs, dtMs);
  }

  /**
   * Extra delay of the speakers beyond what the browser reports (seconds):
   * Bluetooth codecs buffer 100-300 ms that WebKit doesn't know about (it
   * reported 3 ms on an SBC speaker). Calibrated in Settings.
   */
  outputDelay = 0;

  /** Context time of the audio being heard *now*: what every visual must show. */
  heardTime(): number {
    return this.smoothTime() - (this.ctx.outputLatency || 0) - this.ctx.baseLatency - this.outputDelay;
  }

  private clock = { off: NaN, last: 0 };
  /**
   * `currentTime`, smoothed for drawing (as Mixxx's visual play position).
   * The raw clock advances in steps of one audio callback: 10-20 ms under
   * WebKitGTK/GStreamer, so a 60 Hz waveform moved 0, 1 or 2 callbacks per
   * frame and the decks juddered, worst while two decks scroll during a
   * transition. Here the frame clock carries time between steps and a slow
   * loop pulls it onto the audio clock (it can't drift, and never runs backwards).
   */
  smoothTime(): number {
    const raw = this.ctx.currentTime;
    if (this.ctx.state !== "running") return (this.clock.last = raw);
    const now = performance.now() / 1000;
    const c = this.clock;
    const err = raw - (now + c.off);
    // First use, or a jump (resume, device change): snap to the audio clock.
    if (!Number.isFinite(c.off) || Math.abs(err) > 0.08) c.off = raw - now;
    else c.off += err * 0.03;
    const t = Math.max(c.last, now + c.off);
    c.last = t;
    return t;
  }

  /** Output latency the user actually hears, for the status bar. */
  get latencyMs(): number {
    return Math.round(((this.ctx.outputLatency || 0) + this.ctx.baseLatency + this.outputDelay) * 1000);
  }
}

/** Planar float stereo to interleaved 16-bit PCM (TPDF-dithered, clamped). */
export function interleave16(l: Float32Array, r: Float32Array): Int16Array {
  const out = new Int16Array(l.length * 2);
  for (let i = 0; i < l.length; i++) {
    const d1 = (Math.random() - Math.random()) / 32768;
    const d2 = (Math.random() - Math.random()) / 32768;
    out[2 * i] = Math.max(-32768, Math.min(32767, Math.round(((l[i] ?? 0) + d1) * 32767)));
    out[2 * i + 1] = Math.max(-32768, Math.min(32767, Math.round(((r[i] ?? 0) + d2) * 32767)));
  }
  return out;
}

/** Load the limiter worklet module and create a node (works for offline contexts too). */
export async function loadLimiter(ctx: BaseAudioContext, ceilingDb = -1): Promise<AudioWorkletNode> {
  await ctx.audioWorklet.addModule(new URL("./limiter-worklet.js", import.meta.url));
  await ctx.audioWorklet.addModule(new URL("./fx-worklets.js", import.meta.url));
  const node = new AudioWorkletNode(ctx, "selecta-limiter", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
  node.parameters.get("ceiling")!.value = ceilingDb;
  return node;
}

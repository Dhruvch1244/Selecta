// The audio graph: four decks into a mix bus, a brick-wall-ish limiter, master
// volume and master metering. The UI talks to this object only; it never
// creates audio nodes itself.

import { type AnyDeckId, Deck, type DeckId } from "./deck";
import { type MeterState, newMeter, stepMeter } from "./meter";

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
  private readonly mix: GainNode;
  private readonly volume: GainNode;
  private readonly analyser: AnalyserNode;
  private readonly buf: Float32Array<ArrayBuffer>;

  constructor(ctx = new AudioContext({ latencyHint: "interactive" })) {
    this.ctx = ctx;
    this.mix = ctx.createGain();
    this.volume = ctx.createGain();
    this.volume.gain.value = 0.85;
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 1024;
    this.buf = new Float32Array(this.analyser.fftSize);
    // Mix -> brickwall limiter (-1 dBFS ceiling) -> master volume. Until the
    // worklet module has loaded (a few ms) the mix runs straight to the
    // volume, so nothing is ever silent waiting on it.
    this.mix.connect(this.volume).connect(ctx.destination);
    this.fxBus = ctx.createGain();
    this.fxBus.gain.value = 0.7;
    this.fxBus.connect(this.mix);
    this.limiterReady = loadLimiter(ctx).then((lim) => {
      this.mix.disconnect(this.volume);
      this.mix.connect(lim).connect(this.volume);
      this.limiterActive = true;
      lim.port.onmessage = (e: MessageEvent<number>) => (this.limiterReductionDb = e.data);
    }).catch((e) => console.warn("limiter unavailable, running unlimited:", e));
    this.volume.connect(this.analyser);
    this.decks = { A: new Deck(ctx, "A", this.mix), B: new Deck(ctx, "B", this.mix) };
    this.layers = [new Deck(ctx, "C", this.mix), new Deck(ctx, "D", this.mix)];
    this.all = { ...this.decks, C: this.layers[0], D: this.layers[1] };
    for (const d of Object.values(this.all)) d.heardTime = () => this.heardTime();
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

/** Load the limiter worklet module and create a node (works for offline contexts too). */
export async function loadLimiter(ctx: BaseAudioContext, ceilingDb = -1): Promise<AudioWorkletNode> {
  await ctx.audioWorklet.addModule(new URL("./limiter-worklet.js", import.meta.url));
  await ctx.audioWorklet.addModule(new URL("./fx-worklets.js", import.meta.url));
  const node = new AudioWorkletNode(ctx, "selecta-limiter", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
  node.parameters.get("ceiling")!.value = ceilingDb;
  return node;
}

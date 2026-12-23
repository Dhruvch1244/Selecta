import workletUrl from "./deck-worklet.js?url";
import { eqDb, filterHz } from "./desk";
import { BAR, BARS, LEN, RATE, type Song } from "./music";

/**
 * The decks' clock. It always runs, sound or not: with the sound off it is a
 * plain integrator, with it on it follows the worklet's reported position, so
 * the record on screen is where the needle really is.
 */
export class Transport {
  /** Playback position in bars, 0..8. */
  pos = 0;
  rate = 1;
  /** The platter's own speed: 1 at 33⅓ rpm, 1.35 at 45. Moves and hands work in turns of it. */
  get speed(): number {
    return this.cut * this.tempo;
  }
  private cut = 1;
  /** The booth's tempo fader. */
  private tempo = 1;
  /** Deck B's lateness in beats. */
  offset = 0;
  sound = false;
  readonly gains = new Float32Array(10);
  private goal = 1;
  private slew = 0.002;
  private loop: { at: number; len: number } | null = null;
  private ctx: AudioContext | null = null;
  private delay: DelayNode | null = null;
  private node: AudioWorkletNode | null = null;
  private filter: BiquadFilterNode | null = null;
  /** Per deck: high, mid, low, then the filter knob's low-pass and high-pass. */
  private eq: BiquadFilterNode[][] = [];
  private pan: StereoPannerNode[] = [];
  private knobs: number[][] = [0, 1, 2, 3].map(() => [0, 0, 0, 0]);
  private volume = 1;
  private split = false;
  private tape: MediaRecorder | null = null;
  private send: GainNode | null = null;
  private master: GainNode | null = null;
  private heard: { pos: number; rate: number; t: number } | null = null;
  private sent = "";
  songs: [Song, Song] | null = null;
  private cued: [Song, Song] | null = null;
  /** Synthesises the songs when the sound is first turned on (set by the page). */
  load: (() => Promise<[Song, Song]>) | null = null;

  /** Must be called from a click: browsers only start audio for one. */
  async setSound(on: boolean): Promise<void> {
    if (on && !this.ctx) {
      // The context is made and resumed inside the click; the songs may take a moment.
      const ctx = new AudioContext({ latencyHint: "interactive" });
      this.ctx = ctx;
      void ctx.resume();
      const [songs] = await Promise.all([this.songs ?? this.load?.() ?? Promise.reject(new Error("no songs")), ctx.audioWorklet.addModule(workletUrl)]);
      this.songs ??= songs;
      const node = new AudioWorkletNode(ctx, "decks", { numberOfInputs: 0, numberOfOutputs: 4, outputChannelCount: [2, 2, 2, 2] });
      this.node = node;
      node.port.onmessage = (e) => (this.heard = e.data);
      this.filter = new BiquadFilterNode(ctx, { type: "lowpass", frequency: 20000, Q: 1 });
      this.send = new GainNode(ctx, { gain: 0 });
      const delay = new DelayNode(ctx, { delayTime: (0.75 * BAR) / 4 / RATE / this.speed });
      this.delay = delay;
      const back = new GainNode(ctx, { gain: 0.62 });
      this.master = new GainNode(ctx, { gain: 0 });
      const glue = new DynamicsCompressorNode(ctx, { threshold: -14, ratio: 4, attack: 0.004, release: 0.16 });
      this.eq = [0, 1, 2, 3].map((d) => {
        const chain = ([["highshelf", 2500], ["peaking", 900], ["lowshelf", 250], ["lowpass", 20000], ["highpass", 20]] as const).map(([type, frequency]) => new BiquadFilterNode(ctx, { type, frequency, Q: type === "peaking" ? 0.6 : 1 }));
        node.connect(chain[0]!, d);
        const pan = (this.pan[d] = new StereoPannerNode(ctx, { pan: this.split ? (d % 2) * 2 - 1 : 0 }));
        chain.reduce((a, b) => (a.connect(b), b)).connect(pan).connect(this.filter!);
        return chain;
      });
      this.knobs.forEach((k, d) => this.turn(d, k));
      this.filter.connect(glue);
      this.send.connect(delay).connect(back).connect(delay);
      this.filter.connect(this.send);
      delay.connect(glue);
      // Two drops at once overshoot the compressor: round them off below full scale.
      const curve = Float32Array.from({ length: 2049 }, (_, i) => Math.tanh((i / 1024 - 1) * 2) / Math.tanh(2) * 0.94);
      const trim = new GainNode(ctx, { gain: 0.36 });
      glue.connect(trim).connect(new WaveShaperNode(ctx, { curve, oversample: "2x" })).connect(this.master).connect(ctx.destination);
      node.port.postMessage({ stems: this.songs.flatMap((s) => s.stems), gains: this.gains, jump: this.pos * BAR, loop: this.loop && { at: this.loop.at * BAR, len: this.loop.len * BAR }, offset: this.offset * (BAR / 4) });
      this.setRate(this.goal, this.slew);
    }
    const { ctx, master } = this;
    if (!ctx || !master) return;
    // The crate changed while the sound was off: its songs are made now.
    if (on && !this.songs && this.load) this.setSongs(await this.load());
    this.sound = on;
    if (on) await ctx.resume();
    master.gain.setTargetAtTime(on ? this.volume : 0, ctx.currentTime, 0.04);
    if (!on) {
      this.heard = null;
      setTimeout(() => !this.sound && void ctx.suspend(), 250);
    }
  }

  /** Hands the audio thread the next crate early: copying ~40 MB at the drop itself was a hitch. */
  cueSongs(songs: [Song, Song]) {
    this.cued = songs;
    this.node?.port.postMessage({ cue: songs.flatMap((s) => s.stems) });
  }
  /** Another crate: the decks keep their place, the new songs fade in under the needle. */
  setSongs(songs: [Song, Song]) {
    this.songs = songs;
    this.node?.port.postMessage(this.cued === songs ? { use: true } : { stems: songs.flatMap((s) => s.stems) });
    this.cued = null;
  }

  setRate(rate: number, slew = 0.002) {
    this.goal = rate;
    this.slew = slew;
    this.node?.port.postMessage({ rate: rate * this.speed, slew });
  }
  /** 33⅓ or 45: the record under the needle was cut for another speed. */
  setSpeed(speed: number, slew = 0.05) {
    this.cut = speed;
    this.setRate(1, slew);
    this.timeEcho();
  }
  /** Whatever a move or a hand is doing to the record goes on, that much faster. */
  setTempo(tempo: number) {
    if (tempo === this.tempo) return;
    this.tempo = tempo;
    this.setRate(this.goal, this.slew);
    this.timeEcho();
  }
  private timeEcho() {
    if (this.ctx) this.delay?.delayTime.setTargetAtTime((0.75 * BAR) / 4 / RATE / this.speed, this.ctx.currentTime, 0.02);
  }
  jump(bar: number) {
    this.pos = ((bar % BARS) + BARS) % BARS;
    this.heard = null;
    this.node?.port.postMessage({ jump: this.pos * BAR });
  }
  setLoop(at: number, len: number) {
    this.loop = { at, len };
    this.node?.port.postMessage({ loop: { at: at * BAR, len: len * BAR } });
  }
  endLoop() {
    this.loop = null;
    this.node?.port.postMessage({ loop: null });
  }
  setOffset(beats: number) {
    if (Math.abs(beats - this.offset) < 1e-4) return;
    this.offset = beats;
    this.node?.port.postMessage({ offset: beats * (BAR / 4) });
  }
  setGains(g: ArrayLike<number>) {
    this.gains.set(g);
    const key = this.gains.join();
    if (key === this.sent) return;
    this.sent = key;
    this.node?.port.postMessage({ gains: this.gains });
  }
  /** The main fader, and deck A in one ear, deck B in the other. */
  setMain(volume: number, split: boolean) {
    if (volume === this.volume && split === this.split) return;
    this.volume = volume;
    this.split = split;
    if (!this.ctx) return;
    if (this.sound) this.master?.gain.setTargetAtTime(volume, this.ctx.currentTime, 0.02);
    this.pan.forEach((p, d) => p.pan.setTargetAtTime(split ? (d % 2) * 2 - 1 : 0, this.ctx!.currentTime, 0.02));
  }
  get recording(): boolean {
    return this.tape?.state === "recording";
  }
  /** Starts taping what is heard, or stops and hands the tape over. */
  record(done: (tape: Blob) => void): void {
    if (this.recording) return this.tape!.stop();
    if (!this.ctx || !this.master || !this.sound || typeof MediaRecorder === "undefined") return;
    const to = this.ctx.createMediaStreamDestination();
    this.master.connect(to);
    const tape = new MediaRecorder(to.stream);
    const parts: Blob[] = [];
    tape.ondataavailable = (e) => parts.push(e.data);
    tape.onstop = () => {
      this.master?.disconnect(to);
      done(new Blob(parts, { type: tape.mimeType }));
    };
    tape.start();
    this.tape = tape;
  }
  /** The mixer's knobs for a deck: high, mid, low and filter, each -1..1. */
  setKnobs(d: number, k: readonly number[]) {
    if (k.every((v, i) => v === this.knobs[d]![i])) return;
    this.knobs[d] = [...k];
    this.turn(d, k);
  }
  private turn(d: number, k: readonly number[]) {
    const nodes = this.eq[d];
    if (!nodes || !this.ctx) return;
    const now = this.ctx.currentTime;
    for (const i of [0, 1, 2]) nodes[i]!.gain.setTargetAtTime(eqDb(k[i]!), now, 0.015);
    filterHz(k[3]!).forEach((f, i) => nodes[3 + i]!.frequency.setTargetAtTime(f, now, 0.02));
  }
  /** Low-pass cutoff (20 kHz = open) and echo send, both glided. */
  setFx(cutoff: number, echo: number, glide = 0.05) {
    if (!this.ctx) return;
    this.filter?.frequency.setTargetAtTime(cutoff, this.ctx.currentTime, glide);
    this.send?.gain.setTargetAtTime(echo, this.ctx.currentTime, 0.02);
  }

  advance(dt: number) {
    const h = this.heard;
    if (this.sound && this.ctx && h) {
      this.rate = h.rate;
      const late = Math.min(0.1, this.ctx.currentTime - h.t - (this.ctx.outputLatency || 0));
      this.pos = (((h.pos + late * RATE * h.rate) / LEN) * BARS + BARS * 2) % BARS;
      return;
    }
    // The worklet's one-pole slew, over a frame's worth of samples.
    this.rate += (this.goal * this.speed - this.rate) * (1 - (1 - this.slew) ** (dt * RATE));
    let p = this.pos + (this.rate * dt * RATE) / BAR;
    if (this.loop) {
      const d = p - this.loop.at;
      if (d >= this.loop.len || d < 0) p = this.loop.at + (((d % this.loop.len) + this.loop.len) % this.loop.len);
    }
    this.pos = ((p % BARS) + BARS) % BARS;
  }
}

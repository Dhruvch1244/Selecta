// Master dynamics: a slow leveller, then a lookahead brickwall limiter
// (both stereo-linked). Plain JS on purpose: worklet modules load by URL and
// must run without a build step.
//
// Why not DynamicsCompressorNode: browsers apply automatic makeup gain and
// a soft knee to it, so it raises the level, pumps, and still lets
// overshoots through.
//
// 1. Leveller. Two normalised decks overlapping in a blend or a double drop
//    sum 3-6 dB over one deck. Feeding all of that to a 5 ms limiter made it
//    modulate the bass inside every kick (heard as grit/"noise" on
//    overlaps). The leveller rides the mix's RMS down slowly (soft knee,
//    3:1 above -6.5 dBFS RMS, 60 ms attack, 700 ms release), so the limiter
//    only ever sees peaks. A single normalised track (-11 LUFS) sits below
//    its knee and passes untouched.
// 2. Limiter. The signal is delayed by the lookahead; the required gain is
//    held as a running minimum over the lookahead window, released slowly,
//    and then box-averaged over the same window. The average of a hold that
//    already covers the peak is at or below the gain the peak needs when the
//    peak comes out, so the ceiling holds without the final clip doing any
//    work (the old one-pole attack reached only ~98% and hard-clipped the
//    rest of every peak).

class Limiter extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: "ceiling", defaultValue: -1, minValue: -24, maxValue: 0, automationRate: "k-rate" },
      { name: "release", defaultValue: 0.15, minValue: 0.005, maxValue: 1, automationRate: "k-rate" },
      { name: "level", defaultValue: 1, minValue: 0, maxValue: 1, automationRate: "k-rate" },
    ];
  }

  constructor() {
    super();
    const L = Math.max(16, Math.round(0.005 * sampleRate)); // 5 ms
    this.look = L;
    this.buf = [new Float32Array(L), new Float32Array(L)];
    this.req = new Float32Array(L).fill(1); // required gain per sample over the window
    this.box = new Float32Array(L).fill(1); // released hold, for the box average
    this.boxSum = L;
    this.pos = 0;
    this.env = 1; // released hold
    // Leveller state.
    this.ms = 0; // mean square (one-pole)
    this.lvl = 1; // leveller gain
    this.msK = 1 - Math.exp(-1 / (0.05 * sampleRate)); // 50 ms RMS window
    this.lvAtk = 1 - Math.exp(-1 / (0.06 * sampleRate));
    this.lvRel = 1 - Math.exp(-1 / (0.7 * sampleRate));
    this.worst = 0;
    this.blocks = 0;
    this.port.onmessage = () => {};
  }

  /** Leveller target gain (linear) for a mean square, soft knee. */
  levelGain(ms) {
    const db = 10 * Math.log10(ms + 1e-12);
    const T = -6.5, W = 4, R = 3;
    let over;
    if (db <= T - W / 2) return 1;
    if (db >= T + W / 2) over = db - T;
    else over = ((db - T + W / 2) * (db - T + W / 2)) / (2 * W);
    return Math.pow(10, (-over * (1 - 1 / R)) / 20);
  }

  process(inputs, outputs, params) {
    const inp = inputs[0];
    const out = outputs[0];
    if (!out || !out.length) return true;
    const ceil = Math.pow(10, params.ceiling[0] / 20);
    const rel = 1 - Math.exp(-1 / (params.release[0] * sampleRate));
    const leveling = params.level[0] > 0.5;
    const n = out[0].length;
    const L = this.look;
    let minGain = 1;
    for (let i = 0; i < n; i++) {
      let a = inp[0] ? inp[0][i] : 0;
      let b = inp[1] ? inp[1][i] : a;
      // 1. Leveller (no lookahead needed: it's slow by design).
      if (leveling) {
        const m = Math.max(a * a, b * b);
        this.ms += this.msK * (m - this.ms);
        const tg = this.levelGain(this.ms);
        this.lvl += (tg < this.lvl ? this.lvAtk : this.lvRel) * (tg - this.lvl);
        a *= this.lvl;
        b *= this.lvl;
      }
      // 2. Limiter.
      const peak = Math.max(Math.abs(a), Math.abs(b));
      this.req[this.pos] = peak > ceil ? ceil / peak : 1;
      let hold = 1;
      for (let k = 0; k < L; k++) if (this.req[k] < hold) hold = this.req[k];
      // Instant down, slow up.
      this.env = hold < this.env ? hold : this.env + rel * (hold - this.env);
      this.boxSum += this.env - this.box[this.pos];
      this.box[this.pos] = this.env;
      const g = Math.min(1, this.boxSum / L);
      const total = g * (leveling ? this.lvl : 1);
      if (total < minGain) minGain = total;
      // Output the delayed sample with the gain computed for it.
      const da = this.buf[0][this.pos];
      const db = this.buf[1][this.pos];
      this.buf[0][this.pos] = a;
      this.buf[1][this.pos] = b;
      for (let ch = 0; ch < out.length; ch++) {
        let v = (ch === 0 ? da : db) * g;
        // Safety net only (float rounding of the box sum).
        if (v > ceil) v = ceil;
        else if (v < -ceil) v = -ceil;
        out[ch][i] = v;
      }
      this.pos = (this.pos + 1) % L;
    }
    // Re-sum the box now and then so float error can't accumulate.
    if ((this.blocks & 255) === 0) {
      let s = 0;
      for (let k = 0; k < L; k++) s += this.box[k];
      this.boxSum = s;
    }
    // Report the deepest reduction ~20x a second, for the master readout.
    this.worst = Math.min(this.worst, 20 * Math.log10(Math.max(minGain, 1e-6)));
    if (++this.blocks % 18 === 0) {
      this.port.postMessage(this.worst);
      this.worst = 0;
    }
    return true;
  }
}

registerProcessor("selecta-limiter", Limiter);

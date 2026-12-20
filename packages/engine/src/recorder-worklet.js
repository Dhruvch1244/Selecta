// Recording tap: copies the master mix and posts it to the
// main thread in blocks (planar Float32, transferred, ~0.19 s at 44.1 kHz),
// which streams it to disk. Runs on the audio thread, so it can't drop
// samples the way a timer polling an AnalyserNode would.

const BLOCK = 8192;

class SelectaRecorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.l = new Float32Array(BLOCK);
    this.r = new Float32Array(BLOCK);
    this.n = 0;
    this.on = true;
    this.port.onmessage = (e) => {
      if (e.data === "stop") {
        this.flush();
        this.on = false;
        this.port.postMessage("stopped");
      }
    };
  }

  flush() {
    if (!this.n) return;
    const l = this.l.slice(0, this.n);
    const r = this.r.slice(0, this.n);
    this.port.postMessage({ l, r }, [l.buffer, r.buffer]);
    this.n = 0;
  }

  // A side tap (its output goes to a muted gain, only to keep it rendering).
  process(inputs) {
    if (!this.on) return false;
    const inp = inputs[0];
    const a = inp?.[0];
    const b = inp?.[1] ?? a;
    const len = a ? a.length : 128;
    for (let i = 0; i < len; i++) {
      this.l[this.n] = a ? a[i] : 0;
      this.r[this.n] = b ? b[i] : 0;
      if (++this.n === BLOCK) this.flush();
    }
    return true;
  }
}

registerProcessor("selecta-recorder", SelectaRecorder);

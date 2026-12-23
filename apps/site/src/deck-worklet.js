// All decks in one processor: 8 stereo stems (A's four, then B's) read at one
// shared position, so they can be scratched, looped, stopped and spun back
// together and never drift apart. AudioBufferSourceNode can't play backwards.
// The loop decks C and D play A's and B's voice again, on outputs of their own.
/* global registerProcessor, AudioWorkletProcessor, currentTime, sampleRate */
class Decks extends AudioWorkletProcessor {
  constructor() {
    super();
    this.stems = null;
    this.len = 1;
    this.pos = 0;
    this.rate = 1;
    this.goal = 1;
    this.slew = 0.002;
    this.gain = new Float32Array(10);
    this.want = new Float32Array(10);
    this.offset = 0;
    this.offsetNow = 0;
    this.loop = null;
    this.dip = 1;
    this.tick = 0;
    this.cued = null;
    this.port.onmessage = ({ data: m }) => {
      if (m.cue) this.cued = m.cue;
      if (m.use && this.cued) {
        m.stems = this.cued;
        this.cued = null;
      }
      if (m.stems) {
        this.stems = m.stems;
        this.len = m.stems[0].l.length;
        this.dip = 0; // a new crate fades in instead of clicking
      }
      if (m.rate !== undefined) {
        this.goal = m.rate;
        this.slew = m.slew ?? 0.002;
      }
      if (m.gains) this.want.set(m.gains);
      if (m.offset !== undefined) {
        this.offset = m.offset;
        // Drifting decks slide past each other, once round the songs and on; a
        // Sync from beats away is a cut, not a screech through all of them.
        if (Math.abs(this.offset - this.offsetNow) > this.len / 2) this.offsetNow += Math.sign(this.offset - this.offsetNow) * this.len;
        else if (Math.abs(this.offset - this.offsetNow) > this.len / 64) {
          this.offsetNow = this.offset;
          this.dip = 0;
        }
      }
      if (m.loop !== undefined) this.loop = m.loop;
      if (m.jump !== undefined) {
        this.pos = m.jump;
        this.dip = 0; // a few ms of fade-in hides the cut's click
      }
    };
  }
  process(_, out) {
    const s = this.stems;
    if (!s) return true;
    // Each deck has its own output: it goes through its own EQ.
    const size = out[0][0].length;
    const n = this.len;
    const step = 44100 / sampleRate; // the songs are at 44.1 kHz
    for (let i = 0; i < size; i++) {
      this.rate += (this.goal - this.rate) * this.slew;
      this.pos += this.rate * step;
      const lp = this.loop;
      if (lp) {
        const d = this.pos - lp.at;
        if (d >= lp.len || d < 0) {
          this.pos = lp.at + (((d % lp.len) + lp.len) % lp.len);
          this.dip = 0;
        }
      }
      if (this.pos >= n) this.pos -= n;
      else if (this.pos < 0) this.pos += n;
      this.dip = Math.min(1, this.dip + 1 / 128);
      this.offsetNow += (this.offset - this.offsetNow) * 0.0004;
      const move = Math.min(1, Math.abs(this.rate) * 6) * this.dip;
      // (The render quantum's outputs arrive as silence: stems add up in them.)
      for (let k = 0; k < 10; k++) {
        this.gain[k] += (this.want[k] - this.gain[k]) * 0.004;
        const g = this.gain[k];
        if (g < 0.0005) continue;
        let p = this.pos - ((k > 3 && k < 8) || k === 9 ? this.offsetNow : 0);
        if (p < 0) p += n;
        else if (p >= n) p -= n;
        const stem = s[k < 8 ? k : k === 8 ? 3 : 7];
        const [l, r] = out[k < 8 ? k >> 2 : k - 6];
        const a = p | 0;
        const f = p - a;
        const b = a + 1 >= n ? 0 : a + 1;
        // A stopped record is silent, not a held sample.
        l[i] += move * g * (stem.l[a] * (1 - f) + stem.l[b] * f);
        r[i] += move * g * (stem.r[a] * (1 - f) + stem.r[b] * f);
      }
    }
    if ((this.tick = (this.tick + 1) % 4) === 0) this.port.postMessage({ pos: this.pos, rate: this.rate, t: currentTime });
    return true;
  }
}
registerProcessor("decks", Decks);

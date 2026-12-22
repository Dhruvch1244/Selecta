// Loudness normalisation, measured on the exact audio the deck plays.
//
// ITU-R BS.1770 short-term loudness (K-weighted, 3 s windows, 1 s hop) over
// the decoded stereo buffer; a track's level is the 90th percentile of its
// non-silent windows, i.e. how loud its drops/choruses are, so quiet intros
// and breakdowns don't drag it up. Every track's loud parts are brought to
// TARGET_LUFS. The analyser's mono-downmix estimate was off by up to 3 dB on
// Opus files, hence measuring here.

export const TARGET_LUFS = -11;
/**
 * How far a boost may push a sample peak past 0 dBFS; the master's lookahead
 * limiter takes the rest. It was +3 dB with a -10 LUFS target: quiet, lossy
 * rips came up 8-10 dB, which raised their hiss and codec noise with them
 * ("sounds like noise" in intros and breakdowns), and the limiter was
 * working hard on every overlap.
 */
export const BOOST_PEAK_CEIL_DB = 1;
/** Never lift a track more than this: past ~6 dB a quiet master's noise floor becomes audible. */
export const MAX_BOOST_DB = 6;

export interface ChannelSource {
  numberOfChannels: number;
  sampleRate: number;
  getChannelData(ch: number): Float32Array;
}

/** One RBJ biquad, streamed sample by sample (state kept between chunks). */
class Biquad {
  private x1 = 0;
  private x2 = 0;
  private y1 = 0;
  private y2 = 0;
  private readonly b0: number;
  private readonly b1: number;
  private readonly b2: number;
  private readonly a1: number;
  private readonly a2: number;
  constructor(b: [number, number, number], a: [number, number, number]) {
    [this.b0, this.b1, this.b2] = [b[0] / a[0], b[1] / a[0], b[2] / a[0]];
    [this.a1, this.a2] = [a[1] / a[0], a[2] / a[0]];
  }
  step(v: number): number {
    const o = this.b0 * v + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = v;
    this.y2 = this.y1;
    this.y1 = o;
    return o;
  }
}

/** K-weighting: +4 dB high shelf at 1.5 kHz, then a 38 Hz high-pass (RBJ forms, as pyloudnorm). */
function kWeighting(rate: number): (v: number) => number {
  const A = 10 ** (4 / 40);
  let w = (2 * Math.PI * 1500) / rate;
  let c = Math.cos(w);
  const al = Math.sin(w) / (2 * Math.SQRT1_2), sa = 2 * Math.sqrt(A) * al;
  const shelf = new Biquad(
    [A * (A + 1 + (A - 1) * c + sa), -2 * A * (A - 1 + (A + 1) * c), A * (A + 1 + (A - 1) * c - sa)],
    [A + 1 - (A - 1) * c + sa, 2 * (A - 1 - (A + 1) * c), A + 1 - (A - 1) * c - sa],
  );
  w = (2 * Math.PI * 38) / rate;
  c = Math.cos(w);
  const al2 = Math.sin(w) / (2 * 0.5);
  const hp = new Biquad([(1 + c) / 2, -(1 + c), (1 + c) / 2], [1 + al2, -2 * c, 1 - al2]);
  return (v) => hp.step(shelf.step(v));
}

/**
 * The measurement as a generator that yields every ~`slice` samples, so the
 * UI can run it in small slices between frames: a whole-track pass took
 * 150-400 ms on the main thread and landed right in the middle of
 * transitions (the next track is prepared while the current one mixes),
 * where it stalled the decks' animation. Streams: no per-sample copies.
 */
function* loudnessSteps(buf: ChannelSource, slice = 1 << 16): Generator<void, { lufs: number; peakDb: number }> {
  const rate = buf.sampleRate;
  const n = buf.getChannelData(0).length;
  const ch = (i: number) => buf.getChannelData(Math.min(i, buf.numberOfChannels - 1));
  // A stem buffer (music L/R + vocals L/R [+ drums L/R]) is the full mix summed.
  const stems = buf.numberOfChannels >= 4;
  const [l, r] = [ch(0), ch(1)];
  const [vl, vr] = stems ? [ch(2), ch(3)] : [null, null];
  const [dl, dr] = buf.numberOfChannels >= 6 ? [ch(4), ch(5)] : [null, null];
  const kl = kWeighting(rate), kr = kWeighting(rate);
  const hop = Math.max(1, Math.round(rate));
  const power: number[] = [];
  let peak = 0;
  let acc = 0;
  let inHop = 0;
  for (let i = 0; i < n; i++) {
    const a = l[i]! + (vl ? vl[i]! : 0) + (dl ? dl[i]! : 0);
    const b = r[i]! + (vr ? vr[i]! : 0) + (dr ? dr[i]! : 0);
    const m = Math.max(a < 0 ? -a : a, b < 0 ? -b : b);
    if (m > peak) peak = m;
    const x = kl(a), y = kr(b);
    acc += x * x + y * y;
    if (++inHop === hop || i === n - 1) {
      power.push(acc / inHop);
      acc = 0;
      inHop = 0;
    }
    if (i % slice === slice - 1) yield;
  }
  const st: number[] = [];
  for (let k = 0; k + 3 <= power.length; k++) {
    const lv = -0.691 + 10 * Math.log10((power[k]! + power[k + 1]! + power[k + 2]!) / 3 + 1e-12);
    if (lv > -60) st.push(lv);
  }
  st.sort((x, y) => x - y);
  const lufs = st.length ? st[Math.round((st.length - 1) * 0.9)]! : -60;
  return { lufs, peakDb: 20 * Math.log10(peak + 1e-9) };
}

/** Drive a stepped computation to the end at once. */
export function runSync<T>(g: Generator<void, T>): T {
  for (;;) {
    const r = g.next();
    if (r.done) return r.value;
  }
}

/** Drive a stepped computation in ~4 ms slices, yielding to the event loop between them. */
export async function runSliced<T>(g: Generator<void, T>, budgetMs = 4): Promise<T> {
  for (;;) {
    const t0 = performance.now();
    for (;;) {
      const r = g.next();
      if (r.done) return r.value;
      if (performance.now() - t0 > budgetMs) break;
    }
    await new Promise<void>((ok) => setTimeout(ok, 0));
  }
}

/**
 * Loudness of the loud parts (LUFS) and sample peak (dBFS). A 4-channel stem
 * buffer (instrumental L/R + vocals L/R) is measured as the full mix; a mono
 * buffer as if on both speakers.
 */
export function measureLoudness(buf: ChannelSource): { lufs: number; peakDb: number } {
  return runSync(loudnessSteps(buf));
}

/** As `measureLoudness`, in small slices that never block a frame. */
export function measureLoudnessAsync(buf: ChannelSource): Promise<{ lufs: number; peakDb: number }> {
  return runSliced(loudnessSteps(buf));
}

/** Gain bringing the loud parts to TARGET_LUFS; a boost stops at the peak ceiling, a cut never does. */
export function normGain(lufs: number, peakDb: number): number {
  const want = TARGET_LUFS - lufs;
  if (want <= 0) return Math.max(want, -15);
  return Math.min(want, Math.max(0, BOOST_PEAK_CEIL_DB - peakDb), MAX_BOOST_DB);
}

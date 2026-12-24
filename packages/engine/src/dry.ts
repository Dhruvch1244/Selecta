// A dry voice, for loops. A separated vocal keeps the room and the delay it
// was mixed with: on half of a real library a word took over half a second to
// die away. In the song that is fine; cut up and repeated, every hit brought
// the end of the last word with it, and the loop was heard as "echo too much"
// with no echo of ours in it.
//
// So the voice falls faster than it was sung: band by band, once it is well
// under the word it follows, it is turned down by as much again and more. A
// held note stays at its level and a new word is a rise, so neither is
// touched. Both channels get one gain: the voice stays where it is.

const N = 1024;
const HOP = N / 4;
/** Band edges in Hz: about as wide as the ear's own. */
const EDGES = [0, 200, 320, 450, 600, 800, 1050, 1350, 1750, 2250, 2900, 3800, 5000, 6600, 9000, 13000, 30000];
/** A word may fall this far (dB) on its own: endings and soft syllables live here. */
const KNEE = 7;
/** Below that, each dB of fall becomes this many. */
const RATIO = 2.6;
const FLOOR_DB = -36;
/** What the last word's level is remembered by: dB per second. */
const FORGET = 5;
/** A rise this big (dB, over the lowest of the last frames) is a new word. */
const RISE = 6;

/** In-place radix-2 FFT of `re + i im`. */
function fft(re: Float64Array, im: Float64Array, cos: Float64Array, sin: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j]!, re[i]!];
      [im[i], im[j]] = [im[j]!, im[i]!];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const [half, step] = [len >> 1, n / len];
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < half; k++) {
        const [c, s] = [cos[k * step]!, sin[k * step]!];
        const [a, b] = [i + k, i + k + half];
        const x = re[b]! * c + im[b]! * s;
        const y = im[b]! * c - re[b]! * s;
        re[b] = re[a]! - x;
        im[b] = im[a]! - y;
        re[a]! += x;
        im[a]! += y;
      }
    }
  }
}

/** The voice in `l` and `r` with its ring taken down, as new arrays. */
export function dryVoice(l: Float32Array, r: Float32Array, sr: number): [Float32Array, Float32Array] {
  const out: [Float32Array, Float32Array] = [new Float32Array(l.length), new Float32Array(l.length)];
  const cos = Float64Array.from({ length: N / 2 }, (_, k) => Math.cos((2 * Math.PI * k) / N));
  const sin = Float64Array.from({ length: N / 2 }, (_, k) => Math.sin((2 * Math.PI * k) / N));
  // Square-root Hann both ways: at a quarter hop the squares add up to 2.
  const win = Float64Array.from({ length: N }, (_, i) => Math.sin((Math.PI * i) / N));
  const bins = EDGES.map((f) => Math.min(N / 2 + 1, Math.round((f * N) / sr)));
  const bands = bins.length - 1;
  const word = new Float64Array(bands).fill(-120);
  const past = Array.from({ length: bands }, () => new Float64Array(6).fill(-120));
  const gain = new Float64Array(bands).fill(1);
  const forget = (FORGET * HOP) / sr;
  const [re, im] = [new Float64Array(N), new Float64Array(N)];
  // One complex transform does both channels: left in the real part, right in the imaginary.
  for (let t = -N + HOP, f = 0; t < l.length; t += HOP, f++) {
    for (let i = 0; i < N; i++) {
      re[i] = (l[t + i] ?? 0) * win[i]!;
      im[i] = (r[t + i] ?? 0) * win[i]!;
    }
    fft(re, im, cos, sin);
    for (let b = 0; b < bands; b++) {
      const [lo, hi] = [bins[b]!, bins[b + 1]!];
      if (hi <= lo) continue;
      let p = 0;
      for (let k = lo; k < hi; k++) {
        const m = (N - k) % N;
        p += re[k]! ** 2 + im[k]! ** 2 + re[m]! ** 2 + im[m]! ** 2;
      }
      const db = 10 * Math.log10(p / (hi - lo) + 1e-12);
      const low = Math.min(...past[b]!);
      past[b]![f % 6] = db;
      word[b] = db > low + RISE ? Math.max(db, Math.min(word[b]!, db + KNEE)) : Math.max(db, word[b]! - forget);
      const under = word[b]! - db - KNEE;
      const want = under > 0 ? 10 ** (Math.max(FLOOR_DB, -(RATIO - 1) * under) / 20) : 1;
      // Opens at once for a word, closes over a few frames.
      gain[b] = want > gain[b]! ? want : gain[b]! + 0.5 * (want - gain[b]!);
      for (let k = lo; k < hi; k++) {
        re[k]! *= gain[b]!;
        im[k]! *= gain[b]!;
        if (k > 0 && k < N / 2) {
          re[N - k]! *= gain[b]!;
          im[N - k]! *= gain[b]!;
        }
      }
    }
    // Back again: the forward transform of the conjugate.
    for (let i = 0; i < N; i++) im[i] = -im[i]!;
    fft(re, im, cos, sin);
    for (let i = Math.max(0, -t); i < N && t + i < l.length; i++) {
      out[0][t + i]! += (re[i]! * win[i]!) / (2 * N);
      out[1][t + i]! -= (im[i]! * win[i]!) / (2 * N);
    }
  }
  return out;
}

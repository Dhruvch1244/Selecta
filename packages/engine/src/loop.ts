// Seamless loops. A native AudioBufferSourceNode loop jumps from the loop's
// last sample straight back to its first: unless both happen to sit on the
// same value, every wrap is a click, and a 4-bar vocal loop that ends
// mid-word clicks *and* chops the word every 4 bars (heard on loop decks C/D
// as "not a proper loop"). Here the loop is rendered into its own short
// buffer with the wrap crossfaded in: the head of the loop fades in over
// `xfade` seconds while what followed the loop's end in the track fades
// out, so the wrap continues the audio it cut and then blends into the
// loop's start, exactly as a looper pedal or Mixxx's loop crossfade does.

export interface ChannelBuffer {
  numberOfChannels: number;
  sampleRate: number;
  length: number;
  getChannelData(ch: number): Float32Array;
}

/**
 * Channels of a loop of `len` seconds from `a` (seconds) in `src`, with the
 * wrap crossfaded. Loop it over [0, len] (as seconds); sample 0 follows
 * the loop's end without a step.
 */
export function loopChannels(src: ChannelBuffer, a: number, len: number, xfade = 0.012): Float32Array[] {
  const sr = src.sampleRate;
  const n = Math.max(1, Math.ceil(len * sr));
  const s0 = Math.round(a * sr);
  const e0 = Math.round((a + len) * sr);
  const x = Math.min(Math.round(xfade * sr), Math.floor(n / 4), Math.max(0, src.length - e0));
  const out: Float32Array[] = [];
  for (let c = 0; c < src.numberOfChannels; c++) {
    const d = src.getChannelData(c);
    const o = new Float32Array(n);
    for (let i = 0; i < n; i++) o[i] = d[s0 + i] ?? 0;
    // Equal-power: the two sides are different moments of the song.
    for (let i = 0; i < x; i++) {
      const p = ((i + 0.5) / x) * (Math.PI / 2);
      o[i] = (d[s0 + i] ?? 0) * Math.sin(p) + (d[e0 + i] ?? 0) * Math.cos(p);
    }
    out.push(o);
  }
  return out;
}

/** `loopChannels` as an AudioBuffer for a context. */
export function loopBuffer(ctx: BaseAudioContext, src: AudioBuffer, a: number, len: number, xfade?: number): AudioBuffer {
  const chs = loopChannels(src, a, len, xfade);
  const b = ctx.createBuffer(chs.length, chs[0]!.length, src.sampleRate);
  chs.forEach((c, i) => b.copyToChannel(c as Float32Array<ArrayBuffer>, i));
  return b;
}

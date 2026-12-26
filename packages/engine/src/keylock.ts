// Keylock and key shifting, rendered offline.
//
// A deck changes tempo by playback rate, which also changes pitch (+4% tempo
// = +0.68 semitones: vocals go chipmunk). Real-time keylock would put a
// pitch shifter with ~100 ms of latency into the deck, and every grid,
// loop and FX time would have to compensate. Instead the track is
// pitch-shifted *before* it plays, by -12*log2(rate) (plus any harmonic key
// shift), keeping its length: played at `rate`, it has the new tempo and
// its own key. The deck, grid and FX never know. The cost is a render when
// the track is prepared (a set prepares the next track a whole track ahead).
//
// Signalsmith Stretch (MIT, WASM) does the shifting: it's one of the best
// open-source stretchers and runs in an AudioWorklet, so it works inside an
// OfflineAudioContext at faster than real time.

import SignalsmithStretch from "signalsmith-stretch";
import { freeBuffer } from "./free";
import { cloneBuffer, readChannels, writeChannels } from "./offload";

/** Semitones a track must be shifted so that, played at `rate`, it sounds at its original pitch plus `keyShift`. */
export function keylockSemitones(rate: number, keyShift = 0): number {
  return -12 * Math.log2(rate) + keyShift;
}

/** Below this the shift is inaudible (1/100 semitone) and the original is used as is. */
const EPS = 0.01;

/** A pitch that follows a tempo ride: semitones at each second of the buffer. */
export type SemitoneCurve = (sec: number) => number;
/** How often a curve's pitch is updated (it moves a few cents a bar at most). */
const CURVE_STEP = 0.25;

/** Samples [a, b) of the buffer, pitch-shifted. */
async function render(buffer: AudioBuffer, semitones: number | SemitoneCurve, a: number, b: number): Promise<AudioBuffer> {
  const ch = buffer.numberOfChannels;
  const off = a / buffer.sampleRate;
  const ctx = new OfflineAudioContext(ch, b - a, buffer.sampleRate);
  const node = await SignalsmithStretch(ctx, { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [ch] });
  node.connect(ctx.destination);
  // Tonality limit: above ~8 kHz the stretcher treats content as noise, which
  // keeps hats and air crisp instead of phasey.
  const curve = typeof semitones === "number" ? () => semitones : (t: number) => semitones(t + off);
  node.schedule({ output: 0, input: 0, rate: 1, semitones: curve(0), tonalityHz: 8000, active: true });
  // A curve is applied as the render runs: the worklet treats every
  // schedule() as "from now on" and drops the segments before it, so
  // segments queued up front all collapse into the last one. The render
  // pauses at each step, the new pitch is sent, and dropBuffers(0) (a no-op
  // with a reply on the same port) confirms it landed before resuming.
  if (typeof semitones !== "number") {
    let last = curve(0);
    const q = 128 / buffer.sampleRate;
    const dur = (b - a) / buffer.sampleRate;
    for (let t = CURVE_STEP; t < dur - CURVE_STEP; t += CURVE_STEP) {
      const v = curve(t);
      if (Math.abs(v - last) < 0.002) continue;
      last = v;
      void ctx.suspend(Math.round(t / q) * q).then(async () => {
        node.schedule({ semitones: v });
        await node.dropBuffers(0);
        await ctx.resume();
      });
    }
  }
  // schedule() is a message to the worklet; an offline render can finish
  // before it arrives (measured: a silent render, 76 ms). addBuffers replies
  // over the same ordered port, so once it resolves both have landed.
  // The audio goes over whole: given several pieces the library miscounts at
  // the first join and its worklet dies, so everything longer than one piece
  // rendered silent. Copied out in steps and transferred, it never stalls the UI.
  const chs = await readChannels(buffer, a, b);
  await node.addBuffers(chs, chs.map((c) => c.buffer));
  return ctx.startRendering();
}

/**
 * The buffer pitch-shifted by `semitones`. With a `region` only [from, to]
 * seconds are shifted (what a set will actually play, plus a margin): several
 * times faster than the whole track. Outside it the track keeps its original
 * pitch, which only a big manual jump would ever reach.
 */
export async function shiftPitch(buffer: AudioBuffer, semitones: number | SemitoneCurve, region?: { from: number; to: number }): Promise<AudioBuffer> {
  if (typeof semitones === "number" ? Math.abs(semitones) < EPS : flat(semitones, region?.from ?? 0, region?.to ?? buffer.duration)) return buffer;
  if (!region) return render(buffer, semitones, 0, buffer.length);
  const sr = buffer.sampleRate;
  const a = Math.max(0, Math.floor(region.from * sr));
  const b = Math.min(buffer.length, Math.ceil(region.to * sr));
  if (b - a < sr) return buffer;
  const shifted = await render(buffer, semitones, a, b);
  const chs = Array.from({ length: buffer.numberOfChannels }, (_, c) => shifted.getChannelData(c));
  // 20 ms crossfades at the region edges, so reaching one never clicks.
  const fade = Math.min(Math.floor(0.02 * sr), (b - a) >> 2);
  chs.forEach((sh, c) => {
    const src = buffer.getChannelData(c);
    for (let i = 0; i < fade; i++) {
      const w = i / fade;
      sh[i] = w * sh[i]! + (1 - w) * src[a + i]!;
      const j = b - a - 1 - i;
      sh[j] = w * sh[j]! + (1 - w) * src[a + j]!;
    }
  });
  const out = await cloneBuffer(buffer);
  await writeChannels(out, chs, a);
  freeBuffer(shifted);
  return out;
}

/** A curve that stays under the audible threshold over [from, to] seconds. */
function flat(curve: SemitoneCurve, from: number, to: number): boolean {
  for (let t = from; t <= to; t += CURVE_STEP) if (Math.abs(curve(t)) >= EPS) return false;
  return true;
}

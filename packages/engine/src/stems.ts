// Stem decks. A track with a vocal stem plays from one 4-channel buffer:
// channels 0-1 the instrumental, 2-3 the vocals, where
//
//     instrumental = original - vocals
//
// and with a drum stem too, from 6 channels: 0-1 the music, 2-3 the vocals,
// 4-5 the drums, where music = original - vocals - drums. With the kick in
// its own pair, the music's low end is the bassline alone.
//
// so with both stems up the deck outputs the untouched original, bit for
// bit, and every playback trick (loops, slip, backspin) keeps working on a
// single source node. Only the vocal stem is stored; this file derives the
// rest when the track loads.
//
// The original and the stem are decoded by different decoders (the browser
// for the file, ffmpeg + Vorbis for the stem), which can disagree by an
// encoder delay (AAC priming is 1024-2112 samples). A subtraction that is off
// by even a few samples leaves the vocal in the "instrumental", so the stem is
// aligned to the original first, by cross-correlation on a loud passage.

/** Gains of the instrumental and of its two parts, which feed it. */
export interface PartGains {
  inst: number;
  music: number;
  drums: number;
}

/**
 * The gains after switching the music or the drums on or off by hand, leaving
 * the other as it is heard now. (The Music button used to mute `inst`, which
 * takes the drums with it: drums alone was silence.) With both off, `inst` is
 * off too: that is what lifts a voice left on its own.
 */
export function switchPart(now: PartGains, part: "music" | "drums", on: boolean): PartGains {
  const heard = (p: "music" | "drums") => p === part ? on : now.inst * now[p] > 0.5;
  const [music, drums] = [heard("music"), heard("drums")];
  return { inst: music || drums ? 1 : 0, music: music ? 1 : 0, drums: drums ? 1 : 0 };
}

/** Lag (in samples) to shift `voc` by so it lines up with `full`: voc[i - lag] ~ part of full[i]. */
export function alignLag(full: Float32Array, voc: Float32Array, maxLag = 4096): number {
  const n = Math.min(full.length, voc.length);
  if (n < maxLag * 4) return 0;
  // Analyse the loudest stretch of the vocal: correlation needs vocal energy.
  const win = Math.min(32768, Math.floor(n / 4));
  let best = maxLag;
  let bestE = -1;
  for (let s = maxLag; s + win + maxLag < n; s += win >> 1) {
    let e = 0;
    for (let i = s; i < s + win; i += 16) e += (voc[i] ?? 0) * (voc[i] ?? 0);
    if (e > bestE) {
      bestE = e;
      best = s;
    }
  }
  if (bestE <= 1e-9) return 0;
  // Coarse: correlate 4x-decimated (box-averaged, so low-passed) copies, whose
  // correlation peak is ~4 samples wide and can't fall between coarse lags.
  const D = 4;
  const dec = (x: Float32Array, from: number, len: number) => {
    const o = new Float32Array(Math.floor(len / D));
    for (let k = 0; k < o.length; k++) {
      let acc = 0;
      for (let q = 0; q < D; q++) acc += x[from + k * D + q] ?? 0;
      o[k] = acc;
    }
    return o;
  };
  const fd = dec(full, best, win);
  const vd = dec(voc, best - maxLag, win + 2 * maxLag);
  const off = maxLag / D;
  let lag = 0;
  let top = -Infinity;
  for (let l = -off; l <= off; l++) {
    let c = 0;
    for (let k = 0; k < fd.length; k++) c += (fd[k] ?? 0) * (vd[k + off - l] ?? 0);
    if (c > top) {
      top = c;
      lag = l * D;
    }
  }
  const corr = (lg: number) => {
    let c = 0;
    for (let i = best; i < best + win; i++) c += (full[i] ?? 0) * (voc[i - lg] ?? 0);
    return c;
  };
  let fine = lag;
  top = -Infinity;
  for (let l = lag - 6; l <= lag + 6; l++) {
    const c = corr(l);
    if (c > top) {
      top = c;
      fine = l;
    }
  }
  return fine;
}

/** A stem lined up with the original: `stem` shifted by its own lag, L/R. */
function aligned(full: Float32Array[], stem: Float32Array[]): { l: Float32Array; r: Float32Array; lag: number } {
  const fl = full[0]!;
  const fr = full[1] ?? fl;
  const sl = stem[0]!;
  const sr = stem[1] ?? sl;
  const n = fl.length;
  const monoFull = new Float32Array(n);
  const monoStem = new Float32Array(sl.length);
  for (let i = 0; i < n; i++) monoFull[i] = 0.5 * ((fl[i] ?? 0) + (fr[i] ?? 0));
  for (let i = 0; i < sl.length; i++) monoStem[i] = 0.5 * ((sl[i] ?? 0) + (sr[i] ?? 0));
  const lag = alignLag(monoFull, monoStem);
  const l = new Float32Array(n);
  const r = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const j = i - lag;
    if (j >= 0 && j < sl.length) {
      l[i] = sl[j] ?? 0;
      r[i] = sr[j] ?? 0;
    }
  }
  return { l, r, lag };
}

/**
 * The stem-deck channels: music L/R, vocals L/R and, with a drum stem,
 * drums L/R (music = original minus the others). Pure, so it's unit-tested.
 */
export function buildStemChannels(full: Float32Array[], voc: Float32Array[], drums?: Float32Array[] | null): { channels: Float32Array[]; lag: number } {
  if (drums) {
    const v = aligned(full, voc);
    const d = aligned(full, drums);
    const fl = full[0]!;
    const fr = full[1] ?? fl;
    const ml = new Float32Array(fl.length);
    const mr = new Float32Array(fl.length);
    for (let i = 0; i < fl.length; i++) {
      ml[i] = (fl[i] ?? 0) - v.l[i]! - d.l[i]!;
      mr[i] = (fr[i] ?? 0) - v.r[i]! - d.r[i]!;
    }
    return { channels: [ml, mr, v.l, v.r, d.l, d.r], lag: v.lag };
  }
  return buildVocalChannels(full, voc);
}

function buildVocalChannels(full: Float32Array[], voc: Float32Array[]): { channels: Float32Array[]; lag: number } {
  const fl = full[0]!;
  const fr = full[1] ?? fl;
  const vl0 = voc[0]!;
  const vr0 = voc[1] ?? vl0;
  const n = fl.length;
  const monoFull = new Float32Array(n);
  const monoVoc = new Float32Array(vl0.length);
  for (let i = 0; i < n; i++) monoFull[i] = 0.5 * ((fl[i] ?? 0) + (fr[i] ?? 0));
  for (let i = 0; i < vl0.length; i++) monoVoc[i] = 0.5 * ((vl0[i] ?? 0) + (vr0[i] ?? 0));
  const lag = alignLag(monoFull, monoVoc);
  const il = new Float32Array(n);
  const ir = new Float32Array(n);
  const vl = new Float32Array(n);
  const vr = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const j = i - lag;
    const a = j >= 0 && j < vl0.length ? (vl0[j] ?? 0) : 0;
    const b = j >= 0 && j < vr0.length ? (vr0[j] ?? 0) : 0;
    vl[i] = a;
    vr[i] = b;
    il[i] = (fl[i] ?? 0) - a;
    ir[i] = (fr[i] ?? 0) - b;
  }
  return { channels: [il, ir, vl, vr], lag };
}

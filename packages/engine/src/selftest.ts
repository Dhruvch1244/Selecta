// In-browser self-test of the audio chain: renders real audio through the
// real Deck and limiter with an OfflineAudioContext and measures it. This is
// how sound-quality claims in PRs are backed by numbers rather than by ear.
// Run in a dev build: `await selectaSelfTest()` in the console (or via CDP).

import { switchAt, switchCurve } from "./ramp";
import type { Analysis } from "@selecta/protocol";
import { Deck, type Band, VOCAL_ALONE_LUFS } from "./deck";
import { loadLimiter } from "./engine";
import { fire } from "./fx";
import { shiftPitch } from "./keylock";
import catalog from "../../protocol/src/generated/fx-catalog.json";

const SR = 48000;
const db = (x: number) => 20 * Math.log10(Math.max(x, 1e-9));

function sine(ctx: BaseAudioContext, freq: number, amp: number, secs: number): AudioBuffer {
  const b = ctx.createBuffer(2, Math.round(secs * SR), SR);
  for (let ch = 0; ch < 2; ch++) {
    const d = b.getChannelData(ch);
    for (let i = 0; i < d.length; i++) d[i] = amp * Math.sin((2 * Math.PI * freq * i) / SR);
  }
  return b;
}

const fakeAnalysis = (secs: number): Analysis =>
  ({ beat: 0.5, downbeat0: 0, bpm: 120, startBar: 0, gainDb: 0, duration: secs, bars: Math.floor(secs / 2) }) as unknown as Analysis;

/** RMS of the steady middle of a rendered buffer (skips filter settling and fades). */
function rms(b: AudioBuffer): number {
  const d = b.getChannelData(0);
  const a = Math.floor(d.length * 0.4);
  const e = Math.floor(d.length * 0.9);
  let s = 0;
  for (let i = a; i < e; i++) s += (d[i] ?? 0) ** 2;
  return Math.sqrt(s / (e - a));
}

async function throughDeck(freq: number, eq: Partial<Record<Band, number>> = {}): Promise<number> {
  const secs = 0.6;
  const ctx = new OfflineAudioContext(2, secs * SR, SR);
  const deck = new Deck(ctx, "A", ctx.destination);
  deck.load({ id: "t", artist: "", title: "", buffer: sine(ctx, freq, 0.25, secs), analysis: fakeAnalysis(secs) });
  for (const [band, v] of Object.entries(eq)) deck.setEq(band as Band, v);
  deck.play(0, 0);
  const out = await ctx.startRendering();
  return db(rms(out)) - db(0.25 / Math.SQRT2);
}

async function throughLimiter(amp: number): Promise<{ peakDb: number; gainDb: number }> {
  const secs = 0.5;
  const ctx = new OfflineAudioContext(2, secs * SR, SR);
  const lim = await loadLimiter(ctx, -1);
  const src = ctx.createBufferSource();
  src.buffer = sine(ctx, 220, amp, secs);
  src.connect(lim).connect(ctx.destination);
  src.start();
  const out = await ctx.startRendering();
  let pk = 0;
  for (let ch = 0; ch < 2; ch++) for (const v of out.getChannelData(ch)) pk = Math.max(pk, Math.abs(v));
  return { peakDb: db(pk), gainDb: db(rms(out)) - db(amp / Math.SQRT2) };
}

/** A scheduled fade-in (step to 0, ramp to 1) must start silent: guards the automate() anchor bug. */
async function fadeInStartDb(): Promise<number> {
  const secs = 0.6;
  const ctx = new OfflineAudioContext(2, secs * SR, SR);
  const deck = new Deck(ctx, "A", ctx.destination);
  deck.load({ id: "t", artist: "", title: "", buffer: sine(ctx, 440, 0.25, secs), analysis: fakeAnalysis(secs) });
  deck.automate([
    { side: "in", target: "fader", at: 0, value: 0 },
    { side: "in", target: "fader", at: 0, value: 1, until: 0.5 },
  ]);
  deck.play(0, 0);
  const d = (await ctx.startRendering()).getChannelData(0);
  let s = 0;
  const n = Math.round(0.02 * SR); // first 20 ms
  for (let i = 0; i < n; i++) s += (d[i] ?? 0) ** 2;
  return db(Math.sqrt(s / n)) - db(0.25 / Math.SQRT2);
}

/**
 * Render one effect on a playing deck. Returns peak (NaN/∞ flagged), whether
 * it fired, and the RMS after the effect window, which must be audible again
 * for slip-mode overrides (the track resumes on its grid afterwards).
 */
/** The same sound as a stem track: a third of it each in the music, the voice and the drums. */
function stemmed(b: AudioBuffer): AudioBuffer {
  const out = new AudioBuffer({ numberOfChannels: 6, length: b.length, sampleRate: b.sampleRate });
  const third = b.getChannelData(0).map((v) => v / 3);
  for (let c = 0; c < 6; c++) out.copyToChannel(third, c);
  return out;
}

async function renderFx(id: string, beats: number, at = 0.25): Promise<{ fired: boolean; peak: number; afterDb: number; finite: boolean; jump: number; beforeDb: number }> {
  const secs = 3;
  const ctx = new OfflineAudioContext(2, secs * SR, SR);
  await loadLimiter(ctx); // also loads the crusher worklet module
  const deck = new Deck(ctx, "A", ctx.destination);
  // (A break cut lands up to 24 bars on.)
  const len = secs + (id.startsWith("cut:") ? 60 : 4);
  // The track must outlast the render, or "silent afterwards" means the file ran out, not that the effect broke it.
  deck.load({ id: "t", artist: "", title: "", buffer: id.startsWith("solo:") ? stemmed(sine(ctx, 220, 0.25, len)) : sine(ctx, 220, 0.25, len), analysis: fakeAnalysis(len) });
  deck.play(0, 0.5);
  // 120 BPM: beat = 0.5 s. Effects start at 0.25 s; at most 2 s long here.
  const fired = fire({ ctx, master: ctx.destination }, id, { deck, at, beats: Math.min(beats, 4) });
  const out = await ctx.startRendering();
  const d = out.getChannelData(0);
  let pk = 0;
  let finite = true;
  for (const v of d) {
    if (!Number.isFinite(v)) finite = false;
    else pk = Math.max(pk, Math.abs(v));
  }
  const a = Math.floor(2.6 * SR);
  let sq = 0;
  for (let i = a; i < d.length; i++) sq += (d[i] ?? 0) ** 2;
  // Worst second difference: a 220 Hz sine at 0.25 curves by ~2e-4 per
  // sample, a gain step mid-waveform jumps by up to 0.25. Clicks show here.
  let jump = 0;
  for (let i = Math.round(0.6 * SR); i < d.length - 1; i++) jump = Math.max(jump, Math.abs((d[i + 1] ?? 0) - 2 * (d[i] ?? 0) + (d[i - 1] ?? 0)));
  // Level before the effect's window: must be the plain track (an effect is
  // scheduled ahead and must stay silent until it starts).
  const b0 = Math.round(0.1 * SR);
  const b1 = Math.max(b0 + 1, Math.round((at - 0.05) * SR));
  let pre = 0;
  for (let i = b0; i < b1; i++) pre += (d[i] ?? 0) ** 2;
  const beforeDb = db(Math.sqrt(pre / (b1 - b0))) - db(0.25 / Math.SQRT2);
  return { fired, peak: pk, afterDb: db(Math.sqrt(sq / (d.length - a))) - db(0.25 / Math.SQRT2), finite, jump, beforeDb };
}

export interface SelfTestResult {
  name: string;
  value: number;
  pass: boolean;
  expect: string;
}

/** `onResult` sees each check as it completes (the in-app runner streams them, so a hang shows where). */
export async function selfTest(onResult?: (r: SelfTestResult) => void): Promise<SelfTestResult[]> {
  const r: SelfTestResult[] = [];
  const add = (name: string, value: number, pass: boolean, expect: string) => {
    const x = { name, value: Math.round(value * 100) / 100, pass, expect };
    r.push(x);
    onResult?.(x);
  };
  for (const f of [60, 150, 500, 1000, 4000, 10000]) {
    const g = await throughDeck(f);
    add(`isolator flat @ ${f} Hz (dB)`, g, Math.abs(g) <= 1.0, "within ±1 dB");
  }
  const lowKill = await throughDeck(60, { low: -40 });
  add("low kill @ 60 Hz (dB)", lowKill, lowKill <= -35, "≤ -35 dB");
  const midKill = await throughDeck(1000, { mid: -40 });
  add("mid kill @ 1 kHz (dB)", midKill, midKill <= -30, "≤ -30 dB");
  const highKill = await throughDeck(10000, { high: -40 });
  add("high kill @ 10 kHz (dB)", highKill, highKill <= -35, "≤ -35 dB");
  const lowKillMids = await throughDeck(1000, { low: -40 });
  add("low kill leaves 1 kHz (dB)", lowKillMids, Math.abs(lowKillMids) <= 1.5, "within ±1.5 dB");
  const fade = await fadeInStartDb();
  add("fade-in first 20 ms vs full (dB)", fade, fade <= -25, "≤ -25 dB (starts near silent)");
  const hot = await throughLimiter(4);
  add("limiter peak, +12 dB input (dBFS)", hot.peakDb, hot.peakDb <= -0.95, "≤ -0.95 dBFS (ceiling -1)");
  const clean = await throughLimiter(0.5);
  add("limiter transparent, -6 dB input (dB)", clean.gainDb, Math.abs(clean.gainDb) <= 0.1, "within ±0.1 dB");
  // Every effect in the catalog: fires, stays finite, and (except the ones
  // that end the deck) leaves the track playing afterwards.
  const ends = new Set(["tape_stop", "backspin", "rewind"]);
  let ok = 0;
  const bad: string[] = [];
  for (const f of catalog) {
    const res = await renderFx(f.id, f.beats);
    // "Still playing" = louder than -12 dB: a broken override measures ~-165 dB,
    // while an echo tail summing with the pure test tone can comb-cancel to ~-10.
    const resumes = ends.has(f.family) || f.target === "master" || res.afterDb > -12;
    if (res.fired && res.finite && res.peak < 4 && resumes) ok++;
    else bad.push(`${f.id}(fired=${res.fired} finite=${res.finite} peak=${res.peak.toFixed(2)} after=${res.afterDb.toFixed(1)}dB)`);
  }
  add(`effects render cleanly (${catalog.length})`, ok, ok === catalog.length, `all ${catalog.length}${bad.length ? `; failing: ${bad.join(", ")}` : ""}`);
  // A pull-up: scheduled ahead, the deck still reads its old line until the
  // rewind starts, then plays on from 8 bars back, on the grid.
  {
    const ctx = new OfflineAudioContext(2, SR, SR);
    const deck = new Deck(ctx, "A", ctx.destination);
    deck.load({ id: "t", artist: "", title: "", buffer: sine(ctx, 220, 0.25, 60), analysis: fakeAnalysis(60) });
    deck.play(0, 20); // 120 BPM from t=0: bar 10, 2 s a bar
    const fired = fire({ ctx, master: ctx.destination }, "rewind:8", { deck, at: 2, beats: 4 });
    const err = Math.max(
      Math.abs(deck.position(1) - 21), // before the rewind: the old line
      Math.abs(deck.timeOfBar(10.75) - 1.5), // a bar not reached yet: old line
      Math.abs(deck.position(4) - 6), // after it: bar 3 (8 back from bar 11)
      Math.abs(deck.position(5) - 7),
      Math.abs(deck.timeOfBar(4) - 6), // a passed bar comes round again after the jump
    );
    add("pull-up keeps its line (s off)", err, fired && err < 1e-6, "< 1 µs, rewind fired");
  }
  // A break cut: the old line up to the downbeat, then 8 bars on, on the grid.
  {
    const ctx = new OfflineAudioContext(2, SR, SR);
    const deck = new Deck(ctx, "A", ctx.destination);
    deck.load({ id: "t", artist: "", title: "", buffer: sine(ctx, 220, 0.25, 60), analysis: fakeAnalysis(60) });
    deck.play(0, 20);
    const fired = fire({ ctx, master: ctx.destination }, "cut:8", { deck, at: 2, beats: 4 });
    const err = Math.max(
      Math.abs(deck.position(1) - 21),
      Math.abs(deck.timeOfBar(10.75) - 1.5),
      Math.abs(deck.position(2.5) - 38.5), // in the cut's own bar: bar 19 and a quarter
      Math.abs(deck.position(5) - 41),
      Math.abs(deck.timeOfBar(20) - 4),
    );
    add("break cut stays on the grid (s off)", err, fired && err < 1e-6, "< 1 µs, cut fired");
  }
  // Builds thin a song out but never empty it: a roll and a sweep hold their level
  // into the drop, and a bass cut leaves something of a song that is all sub.
  {
    const quietest = async (id: string, beats: number, high: number, ratio?: number) => {
      const ctx = new OfflineAudioContext(2, 8 * SR, SR);
      const buf = ctx.createBuffer(2, 20 * SR, SR);
      for (let c = 0; c < 2; c++) {
        const d = buf.getChannelData(c);
        for (let i = 0; i < d.length; i++) d[i] = 0.4 * Math.sin((2 * Math.PI * 60 * i) / SR) + high * Math.sin((2 * Math.PI * 900 * i) / SR);
      }
      const deck = new Deck(ctx, "A", ctx.destination);
      deck.load({ id: "t", artist: "", title: "", buffer: buf, analysis: fakeAnalysis(20) });
      deck.play(0, 4);
      const fired = fire({ ctx, master: ctx.destination }, id, { deck, at: 2, beats, ...(ratio ? { ratio } : {}) });
      const d = (await ctx.startRendering()).getChannelData(0);
      const level = (t: number, secs: number) => {
        let s = 0;
        for (let i = Math.round(t * SR); i < Math.round((t + secs) * SR); i++) s += d[i]! * d[i]!;
        return db(Math.sqrt(s / (secs * SR)));
      };
      const before = level(1, 1);
      let low = Infinity;
      for (let t = 2.05; t < 2 + beats * 0.5 - 0.25; t += 0.1) low = Math.min(low, level(t, 0.2) - before);
      return fired ? low : -Infinity;
    };
    const [roll, cut, sweep] = [await quietest("roll_build:2", 8, 0.08), await quietest("bass_cut:2", 2, 0.01), await quietest("hp_sweep:2", 8, 0.3)];
    const poly = await quietest("poly_roll:4", 11, 0.3);
    const wash = await quietest("wash_out:hall", 8, 0.3);
    add("a loop of a beat and a half keeps the room, quietest moment (dB)", poly, poly > -10, "> -10");
    add("a song in the big reverb stays in the room until the drop (dB)", wash, wash > -10, "> -10");
    const ride = await quietest("switch_up:x", 8, 0.3, 175 / 150);
    add("a ride into another tempo keeps the room, quietest moment (dB)", ride, ride > -10, "> -10");
    add(
      "a roll, a sweep and a bass cut keep the room, quietest moment (dB)",
      Math.min(roll, cut, sweep),
      roll > -10 && sweep > -10 && cut > -11 && cut < -6,
      `roll and sweep > -10, cut -6..-11; got ${roll.toFixed(1)} / ${sweep.toFixed(1)} / ${cut.toFixed(1)}`,
    );
  }
  // A switch-up (120 to 149 BPM over 8 bars): every beat of the ride is heard
  // where the curve says, and the last one meets the old grid's downbeat.
  {
    const beats = 32;
    const ratio = 149 / 120;
    const ctx = new OfflineAudioContext(2, SR * 20, SR);
    const buf = ctx.createBuffer(2, SR * 60, SR);
    for (const d of [buf.getChannelData(0), buf.getChannelData(1)]) for (let i = 0; i < 120; i++) d[i * SR * 0.5] = 1;
    const deck = new Deck(ctx, "A", ctx.destination);
    deck.load({ id: "t", artist: "", title: "", buffer: buf, analysis: fakeAnalysis(60) });
    deck.play(0, 20);
    const fired = fire({ ctx, master: ctx.destination }, "switch_up:x", { deck, at: 2, beats, ratio });
    const out = (await ctx.startRendering()).getChannelData(0);
    const { extra, p } = switchCurve(beats, ratio);
    let worst = 0;
    // The high-pass closes over the last two bars: listen to the six before it.
    for (let b = 1; b < beats + extra; b++) {
      let [lo, hi] = [0, 1];
      for (let k = 0; k < 40; k++) {
        const mid = (lo + hi) / 2;
        if (switchAt(beats, ratio, p, mid).played < b) lo = mid;
        else hi = mid;
      }
      const t = 2 + lo * beats * 0.5;
      if (t > 13.9) break;
      const c = Math.round(t * SR);
      let at = c;
      for (let i = c - 2000; i < c + 2000; i++) if (Math.abs(out[i]!) > Math.abs(out[at]!)) at = i;
      worst = Math.max(worst, Math.abs(at - c) / SR);
    }
    add("switch-up beats on the curve (worst, ms)", worst * 1000, fired && worst < 0.003, "< 3 ms, fired");
  }
  // Scheduled ahead (as the conductor does, ~1 s), no deck effect may touch
  // the track before its window opens.
  {
    let worst = 0;
    const early: string[] = [];
    for (const f of catalog.filter((x) => x.target !== "master")) {
      const { beforeDb } = await renderFx(f.id, Math.min(f.beats, 2), 1.4);
      worst = Math.max(worst, Math.abs(beforeDb));
      if (Math.abs(beforeDb) > 0.1) early.push(`${f.id}=${beforeDb.toFixed(1)}dB`);
    }
    add("effects silent before their window (worst level change, dB)", worst, early.length === 0, `within ±0.1 dB${early.length ? `; early: ${early.join(", ")}` : ""}`);
  }
  // Gates, stutters and rolls only change gain or loop the audio: none may
  // click (a gain step mid-waveform, or a loop wrap that jumps).
  {
    const gated = catalog.filter((f) => ["gate", "stutter", "roll", "roll_build", "tri_roll", "scratch"].includes(f.family));
    let worst = 0;
    const clicky: string[] = [];
    for (const f of gated) {
      const { jump } = await renderFx(f.id, f.beats);
      worst = Math.max(worst, jump);
      if (jump >= 0.01) clicky.push(`${f.id}=${jump.toFixed(3)}`);
    }
    add(`gates and rolls click-free (worst 2nd difference, ${gated.length} effects)`, worst, clicky.length === 0, `< 0.01${clicky.length ? `; clicking: ${clicky.join(", ")}` : ""}`);
  }

  // Keylock: +1 semitone on 440 Hz must give 466.16 Hz (and needs the WASM
  // worklet to load, which a strict CSP can silently block in the app).
  try {
    const shifted = await shiftPitch(sine(new OfflineAudioContext(2, SR, SR), 440, 0.3, 4), 1);
    const d = shifted.getChannelData(0);
    let z = 0;
    for (let i = SR + 1; i < 3 * SR; i++) if ((d[i - 1] ?? 0) < 0 && (d[i] ?? 0) >= 0) z++;
    const hz = z / 2;
    add("keylock +1 semitone on 440 Hz (Hz)", hz, Math.abs(hz - 466.16) < 2.5, "466.16 ± 2.5");
  } catch (e) {
    add(`keylock +1 semitone on 440 Hz (Hz): ${e instanceof Error ? e.message : e}`, 0, false, "466.16 ± 2.5");
  }
  // Keylock on a tempo ride: the pitch follows a curve (0 -> +1 semitone
  // over 4..8 s here); both ends must land on their pitch.
  try {
    const shifted = await shiftPitch(sine(new OfflineAudioContext(2, 12 * SR, SR), 440, 0.3, 12), (t) => Math.min(1, Math.max(0, (t - 4) / 4)));
    const d = shifted.getChannelData(0);
    const hzAt = (a: number, b: number) => {
      let z = 0;
      for (let i = a * SR + 1; i < b * SR; i++) if ((d[i - 1] ?? 0) < 0 && (d[i] ?? 0) >= 0) z++;
      return z / (b - a);
    };
    const lo = hzAt(1, 3), hi = hzAt(9, 11);
    add("keylock follows a tempo ride, before / after (Hz)", hi, Math.abs(lo - 440) < 2.5 && Math.abs(hi - 466.16) < 2.5, `440 then 466.16 ± 2.5, got ${lo.toFixed(1)} / ${hi.toFixed(1)}`);
  } catch (e) {
    add(`keylock follows a tempo ride: ${e instanceof Error ? e.message : e}`, 0, false, "440 then 466.16");
  }

  // Keylock on part of a stem track, as sets do it: every second of the
  // region must still sound, on every channel (a silent render once muted a
  // whole song).
  try {
    const long = new OfflineAudioContext(4, SR, SR).createBuffer(4, 90 * SR, SR);
    for (let c = 0; c < 4; c++) {
      const d = long.getChannelData(c);
      for (let i = 0; i < d.length; i++) d[i] = 0.3 * Math.sin((2 * Math.PI * 440 * i) / SR);
    }
    const out = await shiftPitch(long, -0.1, { from: 5, to: 85 });
    let quiet = Infinity;
    for (let c = 0; c < 4; c++) {
      const d = out.getChannelData(c);
      for (let s = 0; s < 90; s++) {
        let e = 0;
        for (let i = s * SR; i < (s + 1) * SR; i += 7) e += d[i]! * d[i]!;
        quiet = Math.min(quiet, db(Math.sqrt((e * 7) / SR) / (0.3 / Math.SQRT2)));
      }
    }
    add("keylock on a region of a stem track, quietest second (dB)", quiet, quiet > -1.5, "0 ± 1.5");
  } catch (e) {
    add(`keylock on a region of a stem track: ${e instanceof Error ? e.message : e}`, 0, false, "0 ± 1.5");
  }

  // Stems: a 4-channel deck plays instrumental + vocals; each kill removes its half.
  const stem = async (kill?: "vox" | "inst", voxLufs?: number, auto = false) => {
    const ctx = new OfflineAudioContext(2, SR, SR);
    const b = ctx.createBuffer(4, SR, SR);
    for (let c = 0; c < 4; c++) {
      const d = b.getChannelData(c);
      for (let i = 0; i < SR; i++) d[i] = (c < 2 ? 0.5 : 0.25) * Math.sin((2 * Math.PI * 440 * i) / SR);
    }
    const deck = new Deck(ctx, "A", ctx.destination);
    deck.load({ id: "s", artist: "", title: "", buffer: b, analysis: fakeAnalysis(1), ...(voxLufs !== undefined ? { voxLufs } : {}) });
    if (kill && auto) deck.automate([{ side: "in", target: kill, at: 0, value: 0 }]);
    else if (kill) deck.setStem(kill, 0);
    deck.play(0, 0);
    return rms(await ctx.startRendering()) * Math.SQRT2;
  };
  const [both, noVox, noInst] = [await stem(), await stem("vox"), await stem("inst")];
  const stemOk = Math.abs(both - 0.75) < 0.02 && Math.abs(noVox - 0.5) < 0.02 && Math.abs(noInst - 0.25) < 0.02;
  // With a drum stem: 6 channels (music 0.4, vocals 0.25, drums 0.2, all in
  // phase); each part's kill removes exactly that part, and "inst" both.
  const six = async (kill?: "music" | "drums" | "inst" | "vox", button?: "music" | "drums") => {
    const ctx = new OfflineAudioContext(2, SR, SR);
    const b = ctx.createBuffer(6, SR, SR);
    for (let c = 0; c < 6; c++) {
      const d = b.getChannelData(c);
      for (let i = 0; i < SR; i++) d[i] = [0.4, 0.25, 0.2][c >> 1]! * Math.sin((2 * Math.PI * 440 * i) / SR);
    }
    const deck = new Deck(ctx, "A", ctx.destination);
    deck.load({ id: "s6", artist: "", title: "", buffer: b, analysis: fakeAnalysis(1) });
    if (kill) deck.automate([{ side: "in", target: kill, at: 0, value: 0 }]);
    // (As the deck's Music and Drums buttons do it.)
    if (button) deck.setPart(button, false);
    deck.play(0, 0);
    return rms(await ctx.startRendering()) * Math.SQRT2;
  };
  const [all6, noMusic, noDrums, noInst6] = [await six(), await six("music"), await six("drums"), await six("inst")];
  add(
    "6-channel stems: all / no music / no drums / no instrumental",
    all6,
    Math.abs(all6 - 0.85) < 0.02 && Math.abs(noMusic - 0.45) < 0.02 && Math.abs(noDrums - 0.65) < 0.02 && Math.abs(noInst6 - 0.25) < 0.02,
    `0.85, 0.45 (${noMusic.toFixed(2)}), 0.65 (${noDrums.toFixed(2)}), 0.25 (${noInst6.toFixed(2)})`,
  );
  const [drumsAlone, musicAlone] = [await six("vox", "music"), await six("vox", "drums")];
  add(
    "stem buttons: drums alone / music alone",
    drumsAlone,
    Math.abs(drumsAlone - 0.2) < 0.02 && Math.abs(musicAlone - 0.4) < 0.02,
    `0.2, 0.4 (${musicAlone.toFixed(2)})`,
  );
  // Loops: a track whose level ramps up over time, looped for 1 beat (0.5 s):
  // the output must repeat exactly, beat after beat, and stay at the level of
  // the looped beat instead of carrying on up the ramp.
  {
    const secs = 6;
    const ctx = new OfflineAudioContext(2, secs * SR, SR);
    const b = ctx.createBuffer(2, secs * SR, SR);
    for (let c = 0; c < 2; c++) {
      const d = b.getChannelData(c);
      for (let i = 0; i < d.length; i++) d[i] = (0.05 + (0.9 * i) / d.length) * Math.sin((2 * Math.PI * 440 * i) / SR);
    }
    const deck = new Deck(ctx, "A", ctx.destination);
    deck.load({ id: "l", artist: "", title: "", buffer: b, analysis: fakeAnalysis(secs) });
    deck.play(0, 1); // from 1 s in
    const looped = deck.setLoop(1); // next beat: t = 0.5 s, track pos 1.5 s
    const out = await ctx.startRendering();
    const d = out.getChannelData(0);
    const env = (t0: number) => {
      let m = 0;
      for (let i = Math.round(t0 * SR); i < Math.round((t0 + 0.45) * SR); i++) m = Math.max(m, Math.abs(d[i] ?? 0));
      return m;
    };
    const first = env(0.52);
    const later = env(4.52); // 8 loops later; without the loop the ramp would be ~65% higher here
    const ratio = later / Math.max(first, 1e-9);
    add("loop repeats the beat (level 8 beats later / first)", ratio, looped && Math.abs(ratio - 1) < 0.02, "1.00 ± 0.02");
  }
  // Layer loop: a loop deck riding a host at another tempo must land every
  // beat on the host's grid, for the whole layer (native looping, rate from
  // the beat periods): source clicks every 0.52 s looped for a bar, host
  // playing a 0.5 s beat at rate 1.04. Max onset error over 20 s.
  {
    const secs = 21;
    const ctx = new OfflineAudioContext(2, secs * SR, SR);
    const srcBeat = 0.52;
    const b = ctx.createBuffer(2, 12 * SR, SR);
    for (let c = 0; c < 2; c++) {
      const d = b.getChannelData(c);
      for (let k = 0; k * srcBeat < 12; k++) for (let i = 0; i < 48; i++) d[Math.round(k * srcBeat * SR) + i] = 0.8;
    }
    const layer = new Deck(ctx, "C", ctx.destination);
    layer.load({ id: "s", artist: "", title: "", buffer: b, analysis: { ...fakeAnalysis(12), beat: srcBeat } as Analysis });
    const hostBeat = 0.5 / 1.04;
    layer.setRate(srcBeat / hostBeat);
    const t0 = 0.5;
    layer.playLoop(t0, 4 * srcBeat, 4 * srcBeat, 20.5);
    const out = await ctx.startRendering();
    const d = out.getChannelData(0);
    let worst = 0;
    let n = 0;
    for (let k = 1; t0 + k * hostBeat < 20.3; k++) {
      const want = t0 + k * hostBeat;
      const lo = Math.round((want - 0.1) * SR);
      let i = lo;
      while (i < lo + 0.2 * SR && Math.abs(d[i] ?? 0) < 0.4) i++;
      worst = Math.max(worst, Math.abs(i / SR - want) * 1000);
      n++;
    }
    add("layer loop on the host grid, 40 beats (max ms off)", worst, n > 35 && worst < 1, "< 1 ms");
  }
  // The tempo fader inside a loop: a click on every beat, looped for a bar,
  // sped up 6%, keylock's buffer swapped in, then out of the loop. Every click
  // must sound where the deck says it is.
  {
    const secs = 12;
    const ctx = new OfflineAudioContext(2, 9 * SR, SR);
    const b = ctx.createBuffer(2, secs * SR, SR);
    for (let c = 0; c < 2; c++) for (let k = 0; k < secs * 2; k++) b.getChannelData(c).fill(0.8, Math.round(k * 0.5 * SR), Math.round(k * 0.5 * SR) + 48);
    const deck = new Deck(ctx, "A", ctx.destination);
    deck.load({ id: "tl", artist: "", title: "", buffer: b, analysis: fakeAnalysis(secs) });
    deck.play(0, 1);
    deck.setLoop(4);
    const said: number[] = [];
    // What the deck says between two hands on it (it takes one up to a beat to act).
    const listen = (from: number, to: number) => {
      for (let t = from; t < to; t += 0.0005) if (Math.floor(deck.position(t) / 0.5) !== Math.floor(deck.position(t + 0.0005) / 0.5)) said.push(t);
    };
    const copy = ctx.createBuffer(2, b.length, SR);
    for (let c = 0; c < 2; c++) copy.copyToChannel(b.getChannelData(c), c);
    const steps: [at: number, act: () => void, from: number, to: number][] = [
      [3.1, () => deck.setRate(1.06), 3.15, 5],
      [5.05, () => deck.swapBuffer(copy), 5.2, 6.7],
      [6.75, () => deck.setLoop(null), 7.4, 8.9],
    ];
    for (const [at, act, from, to] of steps)
      void ctx.suspend(at).then(() => {
        act();
        listen(from, to);
        void ctx.resume();
      });
    const d = (await ctx.startRendering()).getChannelData(0);
    let worst = 0;
    for (const t of said) {
      let i = Math.round((t - 0.1) * SR);
      const end = i + 0.2 * SR;
      while (i < end && Math.abs(d[i] ?? 0) < 0.4) i++;
      worst = Math.max(worst, Math.abs(i / SR - t) * 1000);
    }
    add("tempo changed inside a loop: clicks where the deck says (max ms off)", worst, said.length >= 9 && worst < 1.5, `< 1.5 ms, ${said.length} clicks`);
  }
  add("stem kills: both / vox off / inst off (amplitude)", both, stemOk, `0.75 / 0.50 / 0.25, got ${both.toFixed(2)} / ${noVox.toFixed(2)} / ${noInst.toFixed(2)}`);
  // Isolation lift: a vocal 6 dB under VOCAL_ALONE_LUFS comes up 6 dB when
  // the instrumental is muted (by hand or by a set's automation), and not at
  // all while the instrumental plays.
  {
    const quiet = VOCAL_ALONE_LUFS - 6 - fakeAnalysis(1).gainDb;
    const [full, solo, soloAuto] = [await stem(undefined, quiet), await stem("inst", quiet), await stem("inst", quiet, true)];
    const want = 0.25 * Math.pow(10, 6 / 20);
    add("isolated vocal lift: full / VOX solo / automated (amplitude)", solo, Math.abs(full - 0.75) < 0.02 && Math.abs(solo - want) < 0.02 && Math.abs(soloAuto - want) < 0.02, `0.75 / ${want.toFixed(2)} / ${want.toFixed(2)}, got ${full.toFixed(2)} / ${solo.toFixed(2)} / ${soloAuto.toFixed(2)}`);
  }
  return r;
}

/**
 * Whether a real (not offline) AudioContext runs: its clock advances only
 * when the platform audio output works (an AppImage without GStreamer
 * plugins stayed silent here). Not part of selfTest(), which must work
 * without audio hardware.
 */
export async function outputCheck(): Promise<SelfTestResult> {
  const ctx = new AudioContext();
  try {
    await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, 1000))]);
    const t0 = ctx.currentTime;
    await new Promise((r) => setTimeout(r, 400));
    const adv = ctx.currentTime - t0;
    return { name: `audio output clock advances (s in 0.4 s, state ${ctx.state})`, value: Math.round(adv * 100) / 100, pass: adv > 0.2, expect: "> 0.2" };
  } finally {
    void ctx.close();
  }
}

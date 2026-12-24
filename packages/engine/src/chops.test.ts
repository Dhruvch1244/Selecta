import { describe, expect, it } from "vitest";
import { barPattern, drumPattern, echoStep, findHook, findPhrase, lineBuild, linePattern, longestHole, pattern, renderChops, ringOn, type Slice, sungPattern } from "./chops";

const SR = 22050;
const BEAT = 0.5;

/** A "vocal": words as harmonic tones with a sharp start, `[start, length, pitch, level]`. */
function vocal(words: [number, number, number, number][], seconds = 16): Float32Array {
  const v = new Float32Array(seconds * SR);
  for (const [at, len, hz, level] of words) {
    const s = Math.round(at * SR);
    for (let i = 0; i < len * SR; i++) {
      const env = Math.min(1, i / (0.01 * SR), (len * SR - i) / (0.03 * SR));
      v[s + i]! += level * env * (Math.sin((2 * Math.PI * hz * i) / SR) + 0.5 * Math.sin((2 * Math.PI * hz * 3 * i) / SR));
    }
  }
  return v;
}

describe("vocal chops", () => {
  it("picks the word that repeats, on its start", () => {
    // A held 250 Hz word every 4 s, among one-off words of other pitches and lengths.
    const hook = [1, 5, 9, 13];
    const v = vocal([...hook.map((t): [number, number, number, number] => [t, 0.48, 250, 0.3]), [2.2, 0.12, 900, 0.3], [3.1, 0.2, 1500, 0.25], [6.4, 0.15, 500, 0.3], [11, 0.1, 2200, 0.3]]);
    const found = findHook(v, SR, 0, 16, BEAT);
    expect(found).not.toBeNull();
    const d = Math.min(...hook.map((t) => Math.abs(found![0]!.at - t)));
    expect(d).toBeLessThan(0.03);
  });

  it("finds nothing in silence or steady stem bleed", () => {
    expect(findHook(new Float32Array(16 * SR), SR, 0, 16, BEAT)).toBeNull();
    const hum = Float32Array.from({ length: 16 * SR }, (_, i) => 0.004 * Math.sin((2 * Math.PI * 200 * i) / SR));
    expect(findHook(hum, SR, 0, 16, BEAT)).toBeNull();
  });

  it("every rhythm stays in its bars, never overlaps, and leaves room", () => {
    for (let seed = 0; seed < 300; seed++) {
      for (const [style, bars] of [["call", 8], ["bounce", 8], ["call", 16], ["build", 8], ["build", 16], ["build", 32]] as const) {
        const hits = pattern(style, bars, seed);
        let end = 0;
        for (const h of hits) {
          expect(h.at, `${style} ${bars} seed ${seed}`).toBeGreaterThanOrEqual(end - 1e-9);
          end = h.at + h.len;
        }
        expect(end).toBeLessThanOrEqual(bars * 4 + 1e-9);
        if (style !== "build") expect(hits.reduce((s, h) => s + h.len, 0)).toBeLessThan(bars * 4 * 0.75);
      }
    }
  });

  it("layers don't all play the same pattern", () => {
    const key = (seed: number) => JSON.stringify(pattern("bounce", 8, seed));
    const seen = new Set(Array.from({ length: 40 }, (_, i) => key(i * 7919)));
    expect(seen.size).toBeGreaterThan(15);
    // The same seed plays the same way (a set can be heard again).
    expect(key(5)).toBe(key(5));
  });

  it("is one rhythm that comes back, not a new one every bar", () => {
    for (let seed = 0; seed < 100; seed++) {
      const hits = pattern("bounce", 8, seed);
      const bar = (b: number) => hits.filter((h) => h.at >= 4 * b && h.at < 4 * b + 4).map((h) => `${h.at - 4 * b}:${h.len}`).join();
      const bars = Array.from({ length: 8 }, (_, b) => bar(b));
      expect(new Set(bars).size, `seed ${seed}`).toBeLessThanOrEqual(3);
      expect(bars.slice(4, 7)).toEqual(bars.slice(0, 3));
    }
  });

  it("a build tightens into silence right before the drop", () => {
    for (let seed = 0; seed < 20; seed++) {
    const hits = pattern("build", 16, seed);
    const last = hits.at(-1)!;
    expect(last.len).toBe(0.25);
    expect(last.at + last.len).toBeCloseTo(16 * 4 - 0.5);
    expect(hits.filter((h) => h.at >= 48 && h.at < 52).every((h) => h.len === 1)).toBe(true);
    }
  });

  it("renders hits on the beat with silent gaps and no clicks", () => {
    const tone = Float32Array.from({ length: 8 * SR }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 220 * i) / SR));
    const src = { numberOfChannels: 1, sampleRate: SR, length: tone.length, getChannelData: () => tone };
    const s: Slice = { at: 1.234, score: 1 };
    const [o] = renderChops(src, [s, s], [{ at: 0, len: 0.5, src: 0 }, { at: 2, len: 0.5, src: 0 }], BEAT, 1);
    const at = (beat: number) => Math.round(beat * BEAT * SR);
    const peak = (a: number, b: number) => o!.subarray(at(a), at(b)).reduce((m, x) => Math.max(m, Math.abs(x)), 0);
    expect(o!.length).toBe(at(4));
    expect(peak(0, 0.45)).toBeGreaterThan(0.45);
    expect(peak(0.5, 2)).toBe(0);
    expect(peak(2, 2.45)).toBeGreaterThan(0.45);
    let step = 0;
    for (let i = 1; i < o!.length; i++) step = Math.max(step, Math.abs(o![i]! - o![i - 1]!));
    expect(step).toBeLessThan(0.04); // the tone's own slope is 0.031
  });

  it("a chop rings on, on the beat, until the next one", () => {
    // Half a beat of tone on the one and on the 4: two and a half beats between them.
    const beat = (n: number) => Math.round(n * BEAT * SR);
    const hits = [{ at: 0, len: 0.5, src: 0 }, { at: 3, len: 0.5, src: 0 }];
    const dry = new Float32Array(beat(4));
    for (const x of hits) for (let i = 0; i < beat(x.len); i++) dry[beat(x.at) + i] = 0.5 * Math.sin((2 * Math.PI * 700 * i) / SR) * Math.min(1, i / 60, (beat(x.len) - i) / 60);
    const wet = dry.slice();
    ringOn([wet], SR, hits, BEAT, echoStep(BEAT));
    const level = (o: Float32Array, a: number, b: number) => Math.sqrt(o.subarray(beat(a), beat(b)).reduce((s, x) => s + x * x, 0) / (beat(b) - beat(a)));
    // No hole up to the next word, each echo quieter than the last.
    const steps = [0.5, 1, 1.5, 2, 2.5].map((b) => level(wet, b, b + 0.5));
    expect(steps[0]! / level(dry, 0, 0.5)).toBeGreaterThan(0.2);
    for (let i = 1; i < steps.length; i++) {
      expect(steps[i]!).toBeLessThan(0.8 * steps[i - 1]!);
      expect(steps[i]!).toBeGreaterThan(0.4 * steps[i - 1]!);
    }
    // The words themselves are untouched.
    expect(wet.subarray(0, beat(0.5))).toEqual(dry.subarray(0, beat(0.5)));
    expect(wet.subarray(beat(3), beat(3.5))).toEqual(dry.subarray(beat(3), beat(3.5)));
    let step = 0;
    for (let i = 1; i < wet.length; i++) step = Math.max(step, Math.abs(wet[i]! - wet[i - 1]!));
    expect(step).toBeLessThan(0.11); // the tone's own slope is 0.1
  });

  it("at a fast tempo it echoes on whole beats", () => {
    expect(echoStep(60 / 128)).toBeCloseTo(30 / 128);
    expect(echoStep(60 / 175)).toBeCloseTo(60 / 175);
  });

  it("finds the song's line, where it starts and how long it runs", () => {
    // "push the tempo": three syllables over two beats, every 8 beats, among one-off words.
    const lines = [1, 5, 9, 13];
    const words: [number, number, number, number][] = [];
    for (const t of lines) words.push([t, 0.2, 300, 0.3], [t + 0.25, 0.2, 400, 0.3], [t + 0.5, 0.45, 520, 0.3]);
    words.push([2.6, 0.15, 900, 0.3], [3.3, 0.3, 1500, 0.25], [6.8, 0.2, 700, 0.3], [11.2, 0.12, 2200, 0.3], [14.6, 0.2, 650, 0.3]);
    const found = findPhrase(vocal(words), SR, 0, 16, BEAT);
    expect(found).not.toBeNull();
    expect(Math.min(...lines.map((t) => Math.abs(found!.at - t)))).toBeLessThan(0.03);
    expect(found!.beats).toBeCloseTo(2, 0);
  });

  it("at 175 BPM a line is a bar of words, not a syllable", () => {
    const beat = 60 / 175;
    // "go back, go back": four syllables over a bar, every two bars, with one-off words between.
    const words: [number, number, number, number][] = [];
    const lines = [0.5, 0.5 + 8 * beat, 0.5 + 16 * beat, 0.5 + 24 * beat];
    for (const t of lines) words.push([t, 0.25, 320, 0.3], [t + beat, 0.25, 420, 0.3], [t + 2 * beat, 0.25, 320, 0.3], [t + 3 * beat, 0.3, 520, 0.3]);
    words.push([0.5 + 5 * beat, 0.2, 900, 0.3], [0.5 + 13.5 * beat, 0.2, 1500, 0.25], [0.5 + 21 * beat, 0.2, 2200, 0.3]);
    const found = findPhrase(vocal(words), SR, 0, 0.5 + 32 * beat, beat);
    expect(found).not.toBeNull();
    expect(found!.beats * beat).toBeGreaterThan(0.9);
    expect(Math.min(...lines.map((t) => Math.abs(found!.at - t)))).toBeLessThan(0.03);
  });

  it("finds no line in silence, bleed or one-off words", () => {
    expect(findPhrase(new Float32Array(16 * SR), SR, 0, 16, BEAT)).toBeNull();
    const random = vocal([[1, 0.2, 300, 0.3], [3.1, 0.4, 800, 0.3], [6.2, 0.3, 1300, 0.3], [9.7, 0.2, 2100, 0.3], [12.4, 0.5, 450, 0.3]]);
    expect(findPhrase(random, SR, 0, 16, BEAT)).toBeNull();
  });

  it("line patterns stay in their bars, leave room and differ from layer to layer", () => {
    const seen = new Set<string>();
    for (let seed = 0; seed < 200; seed++) {
      for (const P of [1, 2, 3, 4, 6, 8]) {
        for (const style of ["call", "bounce"] as const) {
          const hits = linePattern(style, 8, seed, P);
          expect(hits.length).toBeGreaterThan(0);
          for (const x of hits) expect(x.at + x.len, `${style} P${P} seed ${seed}`).toBeLessThanOrEqual(32 + 1e-9);
          const sorted = [...hits].sort((a, b) => a.at - b.at);
          for (let i = 1; i < sorted.length; i++) expect(sorted[i]!.at).toBeGreaterThanOrEqual(sorted[i - 1]!.at + sorted[i - 1]!.len - 1e-9);
          expect(hits.reduce((t, x) => t + x.len, 0)).toBeLessThanOrEqual(32 * 0.75);
          if (P === 2 && style === "bounce") seen.add(JSON.stringify(hits));
        }
      }
      const b = lineBuild(16, seed, 2);
      const last = b.at(-1)!;
      expect(last.at + last.len).toBeCloseTo(16 * 4 - 0.5);
    }
    expect(seen.size).toBeGreaterThan(5);
  });

  it("a line loop never goes quiet for a bar: something answers before the echoes are gone", () => {
    for (let seed = 0; seed < 100; seed++) {
      for (const style of ["call", "bounce"] as const) {
        for (const [P, phase, words, most] of [[1.5, 0, [], 3.1], [3, 0.65, [1, 2], 3.1], [3, 2, [1.2], 3.1], [3.85, 0.08, [0.8, 2.7], 4.3], [3, 0.65, [], 5.1], [6.5, 1, [2, 4.5], 3.1]] as const) {
          const hits = linePattern(style, 8, seed, P, phase, false, words);
          hits.forEach((x, i) => expect((hits[i + 1]?.at ?? 32) - x.at - x.len, `${style} ${P}@${phase} seed ${seed} beat ${x.at}`).toBeLessThanOrEqual(most));
        }
      }
    }
  });

  it("finger drums: the passage first, then its words, each one whole", () => {
    const seen = new Set<string>();
    for (let seed = 0; seed < 200; seed++) {
      for (const fast of [false, true]) {
        for (const [P, phase, words, on] of [[1.5, 0, [], 1.5], [2, 1.9, [1], 7], [3, 2.96, [1, 1.6, 2.2], 7.8], [3.9, 1.4, [1.4, 2.6], 7.8], [4, 0.06, [1, 2], 4], [6.5, 1, [2, 4.5], 6.5]] as const) {
          const say = `P${P}@${phase} seed ${seed}${fast ? " fast" : ""}`;
          const hits = drumPattern(8, seed, P, phase, fast, words, on);
          const edges = [0, ...words, P, on];
          hits.forEach((x, i) => {
            const next = hits[i + 1]?.at ?? 32;
            expect(x.at, say).toBeGreaterThanOrEqual(0);
            // One voice, inside the loop.
            expect(x.at + x.len, say).toBeLessThanOrEqual(next + 1e-9);
            // It starts at a word, and is over at one unless the next hit takes its place.
            const [a, z] = [x.off ?? 0, (x.off ?? 0) + x.len];
            expect(edges.some((e) => Math.abs(e - a) < 1e-6), `${say}: from ${a}`).toBe(true);
            expect(edges.some((e) => Math.abs(e - z) < 1e-6) || next - x.at - x.len < 1e-6, `${say}: to ${z}`).toBe(true);
          });
          // The first thing heard is the singer going on, not a stutter.
          expect(hits[0]!.len, say).toBeGreaterThanOrEqual(Math.min(on, 8) - 2.2);
          if (P === 3) seen.add(JSON.stringify(hits));
        }
      }
    }
    expect(seen.size).toBeGreaterThan(12);
  });

  it("a line keeps the place in the bar where it was sung", () => {
    for (let seed = 0; seed < 60; seed++) {
      // Sung as a pickup, just after the "and" of 4; and a hair before the 2.
      for (const [phase, P] of [[3.52, 4], [0.95, 3.4], [0, 4], [2.5, 7.2]] as const) {
        for (const hits of [linePattern("call", 8, seed, P, phase), linePattern("bounce", 8, seed, P, phase, true)]) {
          for (const x of hits) expect((x.at - phase + 32) % 0.5).toSatisfy((d: number) => d < 1e-6 || d > 0.5 - 1e-6);
          expect(hits[0]!.at).toBeCloseTo(phase, 6);
          // Said more than once, always on the same beat of the bar.
          const said = hits.filter((x) => x.len > 0.8 * P);
          expect(said.length).toBeGreaterThan(0);
          for (const x of said.filter((y) => P > 2 && y.len === P)) expect(x.at % 4).toBeCloseTo(phase, 6);
        }
        const b = lineBuild(8, seed, P, phase);
        expect(b.at(-1)!.at + b.at(-1)!.len).toBeLessThanOrEqual(32 - 0.5 + 1e-9);
      }
    }
  });

  it("repeats of a line are cut between its words, or not at all", () => {
    // Four words over two bars' worth of line, with clear gaps after 0.8, 1.9 and 2.7 beats.
    const [P, words] = [3.6, [0.8, 1.9, 2.7]] as const;
    const shapes = new Set<string>();
    for (let seed = 0; seed < 80; seed++) {
      for (const style of ["call", "bounce"] as const) {
        for (const fast of [false, true]) {
          const hits = linePattern(style, 8, seed, P, 0.25, fast, words);
          // Each piece starts at a word and ends at one: a hit is the line, its opening, or its last words.
          for (const x of hits) {
            const [a, z] = [x.off ?? 0, (x.off ?? 0) + x.len];
            expect([0, ...words]).toContain(a);
            expect([...words, P].some((w) => Math.abs(w - z) < 1e-6), `${style} ${seed}: ends at ${z}`).toBe(true);
            shapes.add(a ? "last word" : z === P ? "line" : "opening");
          }
          // Sung in one breath: only ever the whole line.
          for (const x of linePattern(style, 8, seed, P, 0.25, fast)) expect(x.len).toBe(P);
        }
      }
    }
    expect([...shapes].sort()).toEqual(["last word", "line", "opening"]);
  });

  it("finds the gaps between a line's words", () => {
    const words: [number, number, number, number][] = [];
    for (const t of [1, 5, 9, 13]) words.push([t, 0.35, 320, 0.3], [t + 0.5, 0.35, 900, 0.3], [t + 1, 0.4, 500, 0.3]);
    const found = findPhrase(vocal(words), SR, 0, 16, BEAT)!;
    expect(found).not.toBeNull();
    // Each word is over 0.35 s in; the gap runs to the next at 0.5 s.
    const at = found.words.map((w) => w * BEAT);
    for (const k of [0, 0.5]) expect(at.some((t) => t > k + 0.33 && t < k + 0.52), JSON.stringify(at)).toBe(true);
  });

  it("a cut from the middle of a line starts there", () => {
    const tone = Float32Array.from({ length: 8 * SR }, (_, i) => (i < 1.5 * SR ? 0.5 * Math.sin((2 * Math.PI * 220 * i) / SR) : 0.5 * Math.sin((2 * Math.PI * 660 * i) / SR)));
    const src = { numberOfChannels: 1, sampleRate: SR, length: tone.length, getChannelData: () => tone };
    // A 2-beat line at 1 s: its last half beat (1.5-1.75 s) is the 660 Hz word.
    const [o] = renderChops(src, [{ at: 1, score: 1 }], [{ at: 0, len: 0.5, src: 0, off: 1 }], BEAT, 1);
    const seg = o!.subarray(Math.round(0.03 * SR), Math.round(0.2 * SR));
    let z = 0;
    for (let i = 1; i < seg.length; i++) if (seg[i - 1]! < 0 !== seg[i]! < 0) z++;
    expect(z / 2 / (seg.length / SR)).toBeCloseTo(660, -1);
  });
});

describe("whole bars", () => {
  const line = { P: 3, phase: 0.5, words: [1.1, 2], on: 7, gaps: [1.1, 2, 3, 5.2, 7, 11.1, 14.9], room: 30 };
  const from = (x: { phase: number }) => (x.phase > 2.5 ? x.phase - 4 : x.phase);

  it("goes round on the bar line for six bars, then the last two are played", () => {
    const lengths = new Set<number>();
    for (let seed = 0; seed < 40; seed++) {
      for (const l of [line, { ...line, phase: 3.7 }]) {
        const hits = barPattern(8, seed, l)!;
        const body = hits.filter((x) => x.at < 24 - 0.5 && !x.off);
        const gap = body.length > 1 ? body[1]!.at - body[0]!.at : 16;
        lengths.add(gap / 4);
        // Every round starts a whole number of bars from the last, where it was sung.
        for (const x of body) expect((((x.at - from(l)) % 4) + 4) % 4).toBeCloseTo(0, 6);
        expect([1, 2, 4]).toContain(Math.round(1e6 * (gap / 4)) / 1e6);
        // It stops between two words, or where the next round cuts it off.
        for (const x of body) if (x.whole) expect(l.gaps.some((g) => Math.abs(g - x.len) < 0.01) || x.len === l.P).toBe(true);
        expect(hits[0]!.at).toBeLessThan(1.1);
        expect(hits.some((x) => x.at >= 24)).toBe(true);
        hits.forEach((x, i) => expect(x.at + x.len).toBeLessThanOrEqual((hits[i + 1]?.at ?? 32) + 1e-6));
      }
    }
    expect(lengths.size).toBeGreaterThan(1);
  });

  it("is refused when the singing leaves most of the loop empty", () => {
    expect(barPattern(8, 1, { P: 1, phase: 0, words: [], on: 1, gaps: [1], room: 30 })).toBeNull();
    // At 175 BPM a one-bar loop is over in 1.4 s: two bars at least.
    const fast = barPattern(8, 1, line, true)!;
    expect(fast[1]!.at - fast[0]!.at).toBeGreaterThan(7.9);
  });

  it("builds loop whole bars and tighten in the last two", () => {
    const b = lineBuild(8, 3, 3, 0.5, [1.1, 2], (n) => barPattern(n, 3, line));
    expect(b.filter((x) => x.at < 23 && x.len < 1)).toHaveLength(0);
    expect(b.filter((x) => x.at >= 24).length).toBeGreaterThan(8);
    expect(Math.max(...b.map((x) => x.at + x.len))).toBeLessThanOrEqual(31.5 + 1e-6);
  });

  it("a voice as sung plays through once, a short one twice", () => {
    expect(sungPattern(8, 32)).toEqual([{ at: 0, len: 32, src: 0, whole: true }]);
    expect(sungPattern(8, 16).map((x) => [x.at, x.len])).toEqual([[0, 16], [16, 16]]);
    expect(sungPattern(8, 64)[0]!.len).toBe(32);
  });

  it("finds the longest hole in a voice", () => {
    const v = new Float32Array(44100 * 4).map((_, i) => (i > 44100 && i < 2.5 * 44100 ? 0 : 0.3 * Math.sin(i / 20)));
    expect(longestHole(v, 44100)).toBeCloseTo(1.5, 1);
  });
});

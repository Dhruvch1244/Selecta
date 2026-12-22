import { describe, expect, it } from "vitest";
import { type Booth, MOVES, Performer } from "./moves";
import { CRATES, compose } from "./crates";
import { BAR, BARS, COLS, LEN, RATE } from "./music";
import { Transport } from "./transport";

describe("the record", () => {
  it("turns once per bar at 33⅓ rpm", () => expect(BAR / RATE).toBeCloseTo(60 / (100 / 3), 6));
  it.each(CRATES.map((c, i) => [c.name, i] as const))("%s: sound in every stem and a groove for it, and loops without a click", (_name, i) => {
    for (const { stems, env } of compose(i))
      stems.forEach((s, c) => {
        const peak = s.l.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
        expect(peak).toBeGreaterThan(0.1);
        expect(peak).toBeLessThan(2);
        expect(Math.max(...Array.from({ length: COLS * BARS }, (_, k) => env[k * 4 + c]!))).toBe(255);
        if (c) expect(Math.abs(s.l[0]! - s.l[LEN - 1]!)).toBeLessThan(0.1 * peak);
      });
  });
});

describe("the decks", () => {
  const run = (t: Transport, sec: number, each = (_: number) => {}) => {
    for (let i = 0; i < sec * 60; i++) {
      each(1 / 60);
      t.advance(1 / 60);
    }
  };
  it("keeps time and holds a loop", () => {
    const t = new Transport();
    run(t, 1.8);
    expect(t.pos).toBeCloseTo(1, 3);
    t.setLoop(1, 0.25);
    run(t, 5);
    expect(t.pos).toBeGreaterThanOrEqual(1);
    expect(t.pos).toBeLessThan(1.25);
  });
  it("comes out of every move with one or both decks playing at normal speed", () => {
    MOVES.forEach((m, i) => {
      const t = new Transport();
      const b: Booth = { t, deck: [1, 0], stems: [[1, 1, 1, 1], [1, 1, 1, 1]], lead: 0, punch: 0, melt: 0 };
      const p = new Performer();
      p.play(b, i);
      run(t, (m.beats + 2) * 0.45, (dt) => p.advance(dt));
      expect(p.active, m.name).toBe(-1);
      expect(Math.max(...b.deck), m.name).toBe(1);
      expect(t.rate, m.name).toBeCloseTo(1, 2);
      expect(b.melt, m.name).toBe(0);
    });
  });
});

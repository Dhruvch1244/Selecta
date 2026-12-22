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
  it("turns once a bar at 45 too, and a move there keeps its beat", () => {
    const t = new Transport();
    t.setSpeed(1.35);
    run(t, 60 / 45 + 0.01);
    expect(t.pos).toBeCloseTo(1, 1);
    // A switch-up rides to the next crate's speed, puts it on, and drops at bar five.
    const slow = new Transport();
    let on = false;
    const b: Booth = { t: slow, deck: [1, 0], stems: [[1, 1, 1, 1], [1, 1, 1, 1]], lead: 0, punch: 0, melt: 0, next: { ratio: 1.35, put: () => ((on = true), slow.setSpeed(1.35)) } };
    const p = new Performer();
    p.play(b, MOVES.findIndex((m) => m.name === "Switch up"));
    let before = 0;
    run(slow, 8 * 0.45 + 0.1, (dt) => {
      if (!on) before = slow.rate;
      p.advance(dt, slow.speed);
    });
    expect(before).toBeGreaterThan(1.3);
    expect(slow.rate).toBeCloseTo(1.35, 2);
    expect(slow.pos).toBeGreaterThan(4);
    expect(slow.pos).toBeLessThan(4.2);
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

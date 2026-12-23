import { describe, expect, it } from "vitest";
import { type Booth, MOVES, Performer } from "./moves";
import { CRATES, compose } from "./crates";
import { type Control, Desk, eqDb, filterHz, layout } from "./desk";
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

describe("the booth you can play", () => {
  const rig = () => {
    const t = new Transport();
    const b: Booth = { t, deck: [1, 0], stems: [[1, 1, 1, 1], [1, 1, 1, 1]], lead: 0, punch: 0, melt: 0 };
    const moves: number[] = [];
    let sound = false;
    const desk: Desk = new Desk(b, { move: (i) => moves.push(i), stop: () => {}, auto: () => (desk.auto = !desk.auto), play: () => !sound && (sound = true) });
    return { t, b, desk, moves };
  };
  it.each([["wide", false], ["tall", true]] as const)("%s: every control has room of its own on the desk", (_n, tall) => {
    const { controls, w, d, z } = layout(tall);
    expect(new Set(controls.map((c) => c.id)).size).toBe(controls.length);
    for (const c of controls) {
      expect(Math.abs(c.x) + c.w / 2, c.id).toBeLessThanOrEqual(w / 2);
      expect(Math.abs(c.z - z) + c.d / 2, c.id).toBeLessThanOrEqual(d / 2);
    }
    const hit = (a: Control, b: Control) => Math.abs(a.x - b.x) < (a.w + b.w) / 2 - 1e-6 && Math.abs(a.z - b.z) < (a.d + b.d) / 2 - 1e-6;
    controls.forEach((a, i) => controls.slice(i + 1).forEach((b) => expect(hit(a, b), `${a.id} on ${b.id}`).toBe(false)));
  });
  it("every button does something, and every trick on it is one of the page's moves", () => {
    for (const c of layout(false).controls.filter((k) => k.kind === "button")) {
      const { t, desk, moves } = rig();
      desk.press("a.play"); // the first press only turns the sound on
      const state = () => JSON.stringify([desk.on, desk.stems, desk.loop, desk.auto, moves, t.pos]);
      if (c.id.endsWith("pad.1")) t.jump(3);
      const before = state();
      desk.press(c.id);
      expect(state(), c.id).not.toBe(before);
      for (const i of moves) expect(MOVES[i], c.id).toBeDefined();
    }
  });
  it("a hot cue lands on the same beat of another bar", () => {
    const { t, desk } = rig();
    t.jump(1.3);
    desk.press("a.pad.5");
    expect(t.pos).toBeCloseTo(4.05, 5);
  });
  it("a loop button lets go of its own loop, and a cue leaves it", () => {
    const { t, desk } = rig();
    t.jump(2.1);
    desk.press("b.loop.1");
    for (let i = 0; i < 200; i++) t.advance(1 / 60);
    expect(t.pos).toBeGreaterThanOrEqual(2);
    expect(t.pos).toBeLessThan(2.25);
    desk.press("b.loop.1");
    for (let i = 0; i < 60; i++) t.advance(1 / 60);
    expect(t.pos).toBeGreaterThan(2.25);
    desk.press("a.loop.2");
    desk.press("a.pad.1");
    expect(desk.loop).toBe("");
  });
  it("the crossfader keeps both decks full in the middle, and reads back where it was put", () => {
    const { b, desk } = rig();
    for (const x of [0, 0.25, 0.5, 0.8, 1]) {
      desk.set("cross", x);
      expect(desk.get("cross")).toBeCloseTo(x, 6);
      expect(Math.max(...b.deck)).toBe(1);
    }
    desk.set("cross", 0.5);
    expect(b.deck).toEqual([1, 1]);
  });
  it("a muted stem stays muted whatever the moves do", () => {
    const { desk } = rig();
    desk.press("a.stem.3");
    expect(desk.level(0, 3)).toBe(0);
    expect(desk.level(0, 0)).toBe(1);
    desk.set("a.fader", 0.5);
    expect(desk.level(0, 0)).toBe(0.5);
  });
  it("a knob clicks into its middle, where it does nothing", () => {
    const { desk } = rig();
    desk.set("a.knob.3", 0.04);
    expect(desk.get("a.knob.3")).toBe(0);
    expect(eqDb(0)).toBe(0);
    expect(filterHz(0)).toEqual([20000, 20]);
    expect(filterHz(-1)[0]).toBeCloseTo(180);
    expect(filterHz(1)[1]).toBeCloseTo(3500);
  });
});

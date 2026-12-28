import { describe, expect, it } from "vitest";
import { type Booth, MOVES, Performer } from "./moves";
import { CRATES, compose } from "./crates";
import { type Control, Desk, eqDb, filterHz, layout } from "./desk";
import { BAR, BARS, COLS, LEN, RATE } from "./music";
import { GUIDES, pieces } from "./install";
import { Transport } from "./transport";
import page from "../index.html?raw";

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
    let crate = 0;
    const said: string[] = [];
    const desk: Desk = new Desk(b, { move: (i) => moves.push(i), stop: () => {}, auto: () => (desk.auto = !desk.auto), play: () => !sound && (sound = true), crate: (i) => (crate = i), crateOn: () => crate, stage: () => said.push("stage"), record: () => said.push("record"), recording: () => said.includes("record") });
    return { t, b, desk, moves, said, crate: () => crate };
  };
  it.each([["wide", false], ["tall", true]] as const)("%s: every control has room of its own on the desk", (_n, tall) => {
    const { controls, w, d, z, screen } = layout(tall, CRATES);
    expect(new Set(controls.map((c) => c.id)).size).toBe(controls.length);
    for (const c of controls) {
      expect(Math.abs(c.x) + c.w / 2, c.id).toBeLessThanOrEqual(w / 2);
      // (The screen stands up: its controls count from its foot.)
      const [mid, half] = c.on === "desk" ? [z, d / 2] : [-screen.h / 2, screen.h / 2];
      expect(Math.abs(c.z - mid) + c.d / 2, c.id).toBeLessThanOrEqual(half + 1e-6);
    }
    const hit = (a: Control, b: Control) => a.on === b.on && (!a.tab || !b.tab || a.tab === b.tab) && Math.abs(a.x - b.x) < (a.w + b.w) / 2 - 1e-6 && Math.abs(a.z - b.z) < (a.d + b.d) / 2 - 1e-6;
    controls.forEach((a, i) => controls.slice(i + 1).forEach((b) => expect(hit(a, b), `${a.id} on ${b.id}`).toBe(false)));
  });
  it("every button does something, and every trick on it is one of the page's moves", () => {
    for (const c of layout(false, CRATES).controls.filter((k) => k.kind === "button")) {
      const { t, b, desk, moves, said, crate } = rig();
      desk.press("a.play"); // the first press only turns the sound on
      const state = () => JSON.stringify([desk, desk.loop, moves, said, crate(), b.deck, t.pos]);
      // One of several: from another of them.
      const n = c.id.slice(0, 2);
      for (const other of c.id.includes(".tab.") ? [`${n}tab.${{ 0: 2, 2: 0, 1: 3, 3: 1 }[Number(c.id.slice(-1))]}`] : c.id.includes(".side.") ? [`${n}side.L`, `${n}side.T`].filter((x) => x !== c.id) : c.id === "dock.fx" ? ["dock.crates"] : c.id === "crate.0" || c.id === "song.0.0" ? ["crate.1"] : []) desk.press(other);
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
    desk.press("a.stem.0");
    expect(desk.level(0, 3)).toBe(0);
    expect(desk.level(0, 0)).toBe(1);
    desk.set("a.fader", 0.5);
    expect(desk.level(0, 0)).toBe(0.5);
  });
  it("synced decks share a tempo; without Sync they drift apart, and Sync brings them back", () => {
    const { desk } = rig();
    desk.set("a.tempo", 1);
    expect([desk.speed(0), desk.speed(1)]).toEqual([1.08, 1.08]);
    desk.drift(4);
    expect(desk.slip).toBe(0);
    desk.press("b.sync");
    desk.set("b.tempo", 0.51); // near the middle is the middle
    expect([desk.speed(0), desk.speed(1)]).toEqual([1.08, 1]);
    desk.drift(1.08); // deck A has gone a beat and a bit, deck B one
    expect(desk.slip).toBeCloseTo(0.08, 6);
    for (let i = 0; i < 5000; i++) desk.drift(1);
    expect(Math.abs(desk.slip)).toBeLessThanOrEqual(16);
    desk.press("b.sync");
    expect([desk.speed(1), desk.slip]).toEqual([1.08, 0]);
  });
  it("a tempo carries through whatever the record is doing", () => {
    const t = new Transport();
    t.setSpeed(1.35);
    t.setTempo(1.08);
    for (let i = 0; i < 120; i++) t.advance(1 / 60);
    expect(t.rate).toBeCloseTo(1.35 * 1.08, 4);
    t.setRate(0);
    t.setTempo(0.95);
    for (let i = 0; i < 120; i++) t.advance(1 / 60);
    expect(t.rate).toBeCloseTo(0, 4);
  });
  it("a loop deck brings only a voice, through its own strip", () => {
    const { desk } = rig();
    expect(desk.gain(0, 4)).toBe(0);
    desk.press("a.tab.2");
    expect(desk.gain(0, 4)).toBe(1);
    desk.press("b.pfl"); // heard alone, as in headphones
    expect([desk.gain(0, 0), desk.gain(0, 4), desk.gain(1, 0)]).toEqual([0, 0, 1]);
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

describe("the install steps", () => {
  it("there are three for every download on the page", () => {
    const files = [...page.matchAll(/data-file="(\w+)"/g)].map((m) => m[1]!);
    expect(files.length).toBeGreaterThan(3);
    expect(files.sort()).toEqual(Object.keys(GUIDES).sort());
    for (const g of Object.values(GUIDES)) expect(g.steps).toHaveLength(3);
  });
  it("tells words from commands", () => expect(pieces("Do it: `ls -l` or not")).toEqual([["Do it: ", false], ["ls -l", true], [" or not", false]]));
});

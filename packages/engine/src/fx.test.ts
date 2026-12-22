import { describe, expect, it } from "vitest";
// Written by the Rust core's tests (crates/selecta-core/src/fx.rs): the single source of effect ids.
import catalog from "../../protocol/src/generated/fx-catalog.json";
import { FAMILIES, rollSteps } from "./fx";

describe("fx catalog coverage", () => {
  it("implements every effect family the Rust catalog (and so the director) can emit", () => {
    const missing = [...new Set(catalog.map((c) => c.family))].filter((f) => !FAMILIES.includes(f));
    expect(missing).toEqual([]);
  });
});

describe("roll builds", () => {
  it("fill their bars, halve each step and end on 1/16 beat loops", () => {
    for (const bars of [1, 2, 4]) {
      const steps = rollSteps(bars);
      expect(steps.reduce((s, [, share]) => s + share, 0)).toBeCloseTo(1, 9);
      expect(steps.at(-1)![0]).toBe(0.0625);
      for (let i = 1; i < steps.length; i++) expect(steps[i]![0]).toBe(steps[i - 1]![0] / 2);
    }
    expect(rollSteps(4)[0]![0]).toBe(4);
  });
});

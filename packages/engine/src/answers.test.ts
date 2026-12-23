import { describe, expect, it } from "vitest";
import { floorPlan, SLOTS, type Weight, weigh } from "./answers";

const SR = 44100;
const tone = (hz: number, amp: number) => Float32Array.from({ length: SR }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / SR));
const none = new Float32Array(SR);
const full: Weight = { bass: -12, top: -17, drums: -14 };
const all = (w: Partial<Weight> = {}) => Array.from({ length: SLOTS }, () => ({ ...full, ...w }));
const some = (at: number[], w: Partial<Weight>) => all().map((x, i) => (at.includes(i) ? { ...x, ...w } : x));

describe("the floor in a double drop", () => {
  it("weighs the bass, the rest and the drums apart", () => {
    const [low, high] = [weigh(tone(45, 0.5), none, SR), weigh(tone(1000, 0.5), none, SR)];
    expect(low.bass).toBeGreaterThan(-13);
    expect(low.bass - high.bass).toBeGreaterThan(20);
    expect(high.top).toBeGreaterThan(-11);
    expect(low.drums).toBeLessThan(-100);
    expect(weigh(none, tone(1000, 0.5), SR, -6).drums).toBeCloseTo(-15, 0);
  });

  it("two equal drops: the basslines answer each other", () => {
    expect(floorPlan(all(), all())).toEqual(["in", "in", "in", "in", "answer", "in", "answer", "in"]);
    expect(floorPlan(all(), all(), false)).toEqual(all().map(() => "in"));
  });

  it("a kick with no bassline, or a bassline with nothing over it, isn't an answer", () => {
    expect(floorPlan(all({ bass: -42 }), all())).not.toContain("answer");
    expect(floorPlan(all({ top: -30 }), all())).not.toContain("answer");
    expect(floorPlan(some([0, 1, 2, 4, 5, 6, 7], { bass: -30 }), all())).toEqual(["in", "in", "in", "answer", "in", "in", "in", "in"]);
  });

  it("where the incoming's drop has no bass, or no kit, the outgoing's plays on", () => {
    const plan = floorPlan(all(), some([0, 1], { bass: -48 }));
    expect(plan.slice(0, 3)).toEqual(["bass", "bass", "in"]);
    expect(floorPlan(all(), some([4, 5], { bass: -45, drums: -29 })).slice(3, 6)).toEqual(["in", "thin", "thin"]);
    // Neither has one: nothing to lend.
    expect(floorPlan(all({ bass: -46 }), all({ bass: -50 }))).toEqual(all().map(() => "in"));
    // The outgoing is fading by the last two bars.
    expect(floorPlan(all(), all({ bass: -50 })).at(-1)).toBe("in");
  });
});

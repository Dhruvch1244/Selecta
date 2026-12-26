import { expect, test } from "vitest";
import { freeChannels } from "./free";

test("freed samples are gone at once, and freeing twice or a shared array is harmless", () => {
  const a = new Float32Array(1000);
  const b = new Float32Array(a.buffer, 0, 10);
  freeChannels([a, b]);
  expect([a.length, b.length]).toEqual([0, 0]);
  freeChannels([a]);
  freeChannels(null);
});

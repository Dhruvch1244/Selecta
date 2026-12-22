// Seeded randomness for musical choices: the same set plays the same way
// every time (so a bug can be heard again), but each layer, track and
// transition gets its own seed, so they don't all play the same pattern.

/** A 32-bit hash of the parts (FNV-1a over their text). */
export function seedOf(...parts: (string | number)[]): number {
  let h = 0x811c9dc5;
  for (const ch of parts.join("|")) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export interface Rng {
  /** 0 <= x < 1 */
  next(): number;
  /** One of `xs`, by optional weights. */
  pick<T>(xs: readonly T[], weights?: readonly number[]): T;
  chance(p: number): boolean;
}

/** mulberry32: small, fast and good enough for picking rhythms. */
export function rng(seed: number): Rng {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    pick<T>(xs: readonly T[], weights?: readonly number[]): T {
      if (!weights) return xs[Math.floor(next() * xs.length)]!;
      const total = weights.reduce((a, b) => a + b, 0);
      let r = next() * total;
      for (let i = 0; i < xs.length; i++) {
        r -= weights[i] ?? 0;
        if (r < 0) return xs[i]!;
      }
      return xs[xs.length - 1]!;
    },
    chance: (p) => next() < p,
  };
}

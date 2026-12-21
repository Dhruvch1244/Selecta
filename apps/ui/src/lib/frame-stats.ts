// Frame and main-thread stall statistics for autoplay runs: the numbers
// behind "it lags during transitions", measured in the app's own webview.

export interface Stall {
  at: number;
  ms: number;
}

/** Watches frame gaps and timer drift until stopped; `take()` returns and clears what was seen. */
export function watchFrames() {
  let on = true;
  let last = performance.now();
  let gaps: number[] = [];
  const tick = () => {
    const now = performance.now();
    gaps.push(now - last);
    last = now;
    if (on) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  // A 10 ms timer that fires late means the main thread was blocked that long.
  let due = performance.now() + 10;
  let stalls: Stall[] = [];
  const timer = setInterval(() => {
    const now = performance.now();
    if (now - due > 40) stalls.push({ at: now, ms: Math.round(now - due) });
    due = now + 10;
  }, 10);
  return {
    take() {
      const g = gaps.sort((a, b) => a - b);
      const s = stalls;
      gaps = [];
      stalls = [];
      const total = g.reduce((x, y) => x + y, 0);
      return {
        fps: total ? (g.length * 1000) / total : 0,
        p95: g[Math.floor(g.length * 0.95)] ?? 0,
        worst: g.at(-1) ?? 0,
        late: g.filter((x) => x > 34).length,
        stalls: s,
      };
    },
    stop() {
      on = false;
      clearInterval(timer);
    },
  };
}

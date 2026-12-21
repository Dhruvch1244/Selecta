import * as React from "react";
import { barOfPos, gridOf, posOfBar, type Deck, type Waveform } from "@selecta/engine";
import { onFrame } from "@/lib/frame";
import { getConductor } from "@/lib/set-store";
import { hintProps } from "@/lib/hint";
import { cn } from "@/lib/utils";

const SPAN = 6; // seconds visible each side of the playhead
/** Width of one pre-rendered strip of the scrolling waveform (device px). */
const TILE = 1024;
const MAX_TILES = 10;

/** Canvas can't resolve CSS custom properties; `fillStyle = "var(--cyan)"` is silently ignored. */
export function resolveColor(css: CSSStyleDeclaration, color: string): string {
  const m = /^var\((--[\w-]+)\)$/.exec(color);
  return m?.[1] ? css.getPropertyValue(m[1]).trim() : color;
}

/** Canvas sizes in CSS px, kept by an observer: reading clientWidth after any text changed forces a layout, once per canvas per frame. */
const sizes = new WeakMap<Element, { w: number; h: number }>();
const observer = new ResizeObserver((es) => {
  for (const e of es) sizes.set(e.target, { w: e.contentRect.width, h: e.contentRect.height });
});

/** Match a canvas's pixel size to its box. Resizing clears it, so `w`/`h` belong in any "nothing changed" key. */
export function fit(cv: HTMLCanvasElement) {
  let s = sizes.get(cv);
  if (!s) {
    sizes.set(cv, (s = { w: cv.clientWidth, h: cv.clientHeight }));
    observer.observe(cv);
  }
  const dpr = Math.min(2, devicePixelRatio || 1);
  const w = Math.round(s.w * dpr);
  const h = Math.round(s.h * dpr);
  if (cv.width !== w || cv.height !== h) {
    cv.width = w;
    cv.height = h;
  }
  return { w, h, dpr };
}

interface Palette {
  deck: string;
  ink: string;
  violet: string;
  warm: string;
  accent: string;
  background: string;
  mono: string;
}

/**
 * The colours a canvas needs, resolved from CSS. Re-read about once a second
 * (cheap) so a theme switch repaints, instead of calling getPropertyValue
 * dozens of times per frame as the old renderer did.
 */
function usePalette(ref: React.RefObject<HTMLCanvasElement | null>, color: string) {
  const cache = React.useRef<{ p: Palette; key: string; at: number } | null>(null);
  return React.useCallback(
    (nowMs: number): { p: Palette; key: string } | null => {
      const c = cache.current;
      if (c && nowMs - c.at < 1000) return c;
      if (!ref.current) return null;
      const s = getComputedStyle(ref.current);
      const v = (n: string) => s.getPropertyValue(n).trim();
      const p: Palette = { deck: resolveColor(s, color), ink: v("--ink"), violet: v("--violet"), warm: v("--warm"), accent: v("--accent"), background: v("--background"), mono: v("--font-mono") };
      const key = Object.values(p).join("|");
      cache.current = { p, key, at: nowMs };
      return cache.current;
    },
    [ref, color],
  );
}

function newCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

/**
 * Paint one strip of the detail view: waveform body, beat grid, bar
 * numbers and drop markers for track seconds [t0, t0 + TILE / pxs).
 */
function paintTile(c: CanvasRenderingContext2D, wv: Waveform, deck: Deck, t0: number, pxs: number, h: number, dpr: number, p: Palette) {
  const tr = deck.track;
  if (!tr) return;
  const a = tr.analysis;
  const mid = h / 2;
  // One path per layer instead of three fillRects per pixel column.
  const layer = (val: (i: number) => number, scale: number, style: string, alpha: number) => {
    c.globalAlpha = alpha;
    c.fillStyle = style;
    c.beginPath();
    for (let x = 0; x < TILE; x += dpr) {
      const i = Math.floor((t0 + x / pxs) * wv.fps);
      if (i < 0 || i >= wv.peak.length) continue;
      const v = val(i) * mid * scale;
      if (v > 0.25) c.rect(x, mid - v, dpr, 2 * v);
    }
    c.fill();
  };
  layer((i) => wv.peak[i] ?? 0, 0.92, p.deck, 0.28);
  layer((i) => wv.low[i] ?? 0, 0.92, p.deck, 0.95);
  layer((i) => (wv.high[i] ?? 0) / 2, 0.7, p.ink, 0.55);
  const g = gridOf(a);
  const b0 = Math.floor(barOfPos(g, t0) * 4) - 1;
  const b1 = Math.ceil(barOfPos(g, t0 + TILE / pxs) * 4) + 1;
  c.font = `${10 * dpr}px ${p.mono}`;
  for (let b = b0; b <= b1; b++) {
    if (b < 0) continue;
    const x = (posOfBar(g, b / 4) - t0) * pxs;
    const isBar = b % 4 === 0;
    const isPhrase = b % 32 === 0;
    c.fillStyle = isPhrase ? p.violet : p.ink;
    c.globalAlpha = isPhrase ? 0.9 : isBar ? 0.38 : 0.12;
    c.fillRect(Math.round(x), 0, isPhrase ? 2 * dpr : dpr, isBar ? h : h * 0.16);
    if (isBar) {
      c.globalAlpha = 0.55;
      c.fillText(String(b / 4), Math.round(x) + 3 * dpr, 11 * dpr);
    }
  }
  c.globalAlpha = 1;
  c.fillStyle = p.warm;
  for (const d of a.drops) {
    const x = (posOfBar(g, d) - t0) * pxs;
    if (x > -8 * dpr && x < TILE + 8 * dpr) {
      c.beginPath();
      c.moveTo(x - 5 * dpr, h);
      c.lineTo(x + 5 * dpr, h);
      c.lineTo(x, h - 7 * dpr);
      c.fill();
    }
  }
}

/**
 * Scrolling detail waveform, drawn the way Mixxx does it: the waveform and
 * grid are painted once into strips ("tiles") at a fixed scale, and each
 * frame only blits the strips under the view at the playhead's offset, on a
 * smoothed clock (Engine.smoothTime). The old renderer repainted every
 * pixel column with three fillRects and re-read CSS variables each frame:
 * two decks scrolling through a transition cost ~10k canvas calls a frame
 * and dropped frames in WebKitGTK.
 */
export function DetailWave({ deck, color, className }: { deck: Deck; color: string; className?: string }) {
  const ref = React.useRef<HTMLCanvasElement>(null);
  const palette = usePalette(ref, color);
  React.useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    let tiles = new Map<number, HTMLCanvasElement>();
    let sig = "";
    let drawn = "";
    return onFrame((nowMs) => {
      const { w, h, dpr } = fit(cv);
      const c = cv.getContext("2d");
      const pal = palette(nowMs);
      if (!c || !pal || !w || !h) return;
      const wv = deck.wave;
      const tr = deck.track;
      const pxs = w / (2 * SPAN);
      // A stopped or empty deck looks the same every frame: leave it alone.
      const still = !tr || !wv ? `empty|${w}|${h}` : deck.playing ? "" : `${tr.id}|${wv.peak.length}|${Math.round(deck.position(deck.heardTime()) * pxs)}|${w}|${h}|${pal.key}`;
      if (still && still === drawn) return;
      drawn = still;
      c.clearRect(0, 0, w, h);
      if (!wv || !tr) return;
      const p = pal.p;
      const key = `${tr.id}|${wv.peak.length}|${w}|${h}|${pal.key}`;
      if (key !== sig || (tiles as Map<number, HTMLCanvasElement> & { wave?: Waveform }).wave !== wv) {
        tiles = new Map();
        (tiles as Map<number, HTMLCanvasElement> & { wave?: Waveform }).wave = wv;
        sig = key;
      }
      const pos = deck.position(deck.heardTime());
      const x0 = pos - SPAN;
      // Whole device pixels: crisp, and still 0.5 CSS px steps on HiDPI.
      const shift = Math.round(x0 * pxs);
      const k0 = Math.floor(shift / TILE);
      const k1 = Math.floor((shift + w) / TILE);
      let painted = 0;
      for (let k = k0; k <= k1 + 1; k++) {
        let t = tiles.get(k);
        // The strip just ahead is painted a frame early, one per frame at most.
        if (!t && (k <= k1 || painted === 0)) {
          t = newCanvas(TILE, h);
          const tc = t.getContext("2d");
          if (tc) paintTile(tc, wv, deck, (k * TILE) / pxs, pxs, h, dpr, p);
          tiles.set(k, t);
          painted++;
        }
        if (t && k <= k1) c.drawImage(t, k * TILE - shift, 0);
      }
      if (tiles.size > MAX_TILES) for (const k of [...tiles.keys()]) if (k < k0 - 2 || k > k1 + 3) tiles.delete(k);

      const a = tr.analysis;
      const g = gridOf(a);
      const X = (s: number) => s * pxs - shift;
      // An active loop, shaded like a CDJ/Mixxx loop region.
      const lp = deck.loop;
      if (lp && deck.playing) {
        c.globalAlpha = 0.16;
        c.fillStyle = p.deck;
        c.fillRect(X(lp.a), 0, lp.len * pxs, h);
        c.globalAlpha = 0.9;
        c.fillRect(X(lp.a), 0, dpr, h);
        c.fillRect(X(lp.a + lp.len) - dpr, 0, dpr, h);
      }
      // The director's effect cues for this track: a bar along the top for each.
      const plan = getConductor()?.plan;
      const cues = plan?.tracks.find((t) => t.id === tr.id)?.fx ?? [];
      if (cues.length) c.font = `${9 * dpr}px ${p.mono}`;
      for (const cue of cues) {
        const x = X(posOfBar(g, cue.bar));
        const xe = X(posOfBar(g, cue.bar + cue.beats / 4));
        if (xe < 0 || x > w) continue;
        c.fillStyle = p.accent;
        c.globalAlpha = 0.85;
        c.fillRect(x, 14 * dpr, Math.max(2 * dpr, xe - x), 3 * dpr);
        c.globalAlpha = 0.9;
        c.fillText(cue.fx.replace(":", " "), x + 2 * dpr, 26 * dpr);
      }
      c.globalAlpha = 1;
      c.fillStyle = p.ink;
      c.fillRect(Math.round(w / 2) - dpr, 0, 2 * dpr, h);
    });
  }, [deck, color, palette]);
  return <canvas ref={ref} aria-hidden className={cn("block w-full rounded-sm bg-muted", className)} />;
}

/** Whole-track strip: click jumps to the nearest bar, so a seek never lands off-grid. */
export function OverviewWave({ deck, color, onSeek, className, cues = [] }: { deck: Deck; color: string; onSeek: (pos: number) => void; className?: string; cues?: { slot: number; pos: number }[] }) {
  const ref = React.useRef<HTMLCanvasElement>(null);
  const palette = usePalette(ref, color);
  React.useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    // The static strip is painted once per track/size/theme; frames only add the playhead.
    let img: HTMLCanvasElement | null = null;
    let sig = "";
    let drawn = "";
    return onFrame((nowMs) => {
      const { w, h, dpr } = fit(cv);
      const c = cv.getContext("2d");
      const pal = palette(nowMs);
      if (!c || !pal || !w || !h) return;
      const tr = deck.track;
      // The playhead crosses a pixel every quarter second or so; nothing else moves.
      const px = tr ? Math.round((deck.position(deck.heardTime()) / tr.analysis.duration) * w * 2) / 2 : 0;
      const now = `${tr?.id ?? "empty"}|${px}|${w}|${h}|${pal.key}`;
      if (now === drawn) return;
      drawn = now;
      c.clearRect(0, 0, w, h);
      if (!tr) return;
      const p = pal.p;
      const a = tr.analysis;
      const key = `${tr.id}|${w}|${h}|${pal.key}|${cues.map((q) => `${q.slot}@${q.pos}`).join(",")}`;
      if (key !== sig || !img) {
        sig = key;
        img = newCanvas(w, h);
        const ic = img.getContext("2d");
        if (ic) {
          const peak = a.wave.peak;
          const n = peak.length;
          ic.fillStyle = p.deck;
          ic.globalAlpha = 0.75;
          ic.beginPath();
          for (let x = 0; x < w; x++) {
            const v = ((peak[Math.floor((x / w) * n)] ?? 0) / 255) * h;
            ic.rect(x, (h - v) / 2, 1, v);
          }
          ic.fill();
          ic.globalAlpha = 1;
          ic.fillStyle = p.warm;
          const bx = (bar: number) => (posOfBar(gridOf(a), bar) / a.duration) * w;
          for (const d of a.drops) ic.fillRect(bx(d), 0, dpr, h);
          // Hot cues: a numbered flag at the top of the strip.
          ic.font = `${Math.round(8 * dpr)}px ui-monospace, monospace`;
          ic.textBaseline = "top";
          for (const q of cues) {
            const x = (q.pos / a.duration) * w;
            ic.fillStyle = p.ink;
            ic.fillRect(x, 0, dpr, h);
            ic.fillRect(x, 0, 9 * dpr, 9 * dpr);
            ic.fillStyle = p.background;
            ic.fillText(String(q.slot + 1), x + 2 * dpr, dpr);
          }
        }
      }
      c.drawImage(img, 0, 0);
      c.fillStyle = p.background;
      c.globalAlpha = 0.45;
      c.fillRect(0, 0, px, h);
      c.globalAlpha = 1;
      c.fillStyle = p.ink;
      c.fillRect(px - dpr / 2, 0, 1.5 * dpr, h);
    });
  }, [deck, color, palette, cues]);
  return (
    <canvas
      ref={ref}
      {...hintProps({ label: "Track overview", value: "Click to jump (snaps to the nearest bar, in phase)" })}
      onClick={(e) => {
        const tr = deck.track;
        if (!tr) return;
        const r = e.currentTarget.getBoundingClientRect();
        const pos = ((e.clientX - r.left) / r.width) * tr.analysis.duration;
        const g = gridOf(tr.analysis);
        onSeek(posOfBar(g, Math.max(0, Math.round(barOfPos(g, pos)))));
      }}
      className={cn("block w-full cursor-pointer rounded-sm bg-muted", className)}
    />
  );
}

/**
 * A loop deck's loop as a looper shows it: the whole loop's waveform with
 * its beats marked, the part already played this pass lit, and the playhead
 * wrapping round. Painted once per loop; frames add the playhead.
 */
export function LoopWave({ deck, color, className }: { deck: Deck; color: string; className?: string }) {
  const ref = React.useRef<HTMLCanvasElement>(null);
  const palette = usePalette(ref, color);
  React.useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    let img: HTMLCanvasElement | null = null;
    let sig = "";
    let drawn = "";
    return onFrame((nowMs) => {
      const { w, h, dpr } = fit(cv);
      const c = cv.getContext("2d");
      const pal = palette(nowMs);
      if (!c || !pal || !w || !h) return;
      const lp = deck.loop;
      const wv = deck.wave;
      const still = !lp || !wv || !deck.track ? `empty|${w}|${h}` : deck.playing ? "" : `${deck.track.id}|${lp.a}|${lp.len}|${w}|${h}|${pal.key}`;
      if (still && still === drawn) return;
      drawn = still;
      c.clearRect(0, 0, w, h);
      if (!lp || !wv || !deck.track) return;
      const p = pal.p;
      const key = `${deck.track.id}|${lp.a}|${lp.len}|${wv.peak.length}|${w}|${h}|${pal.key}`;
      if (key !== sig || !img) {
        sig = key;
        img = newCanvas(w, h);
        const ic = img.getContext("2d");
        if (ic) {
          const mid = h / 2;
          ic.fillStyle = p.deck;
          ic.beginPath();
          for (let x = 0; x < w; x += dpr) {
            const i = Math.floor((lp.a + (x / w) * lp.len) * wv.fps);
            const v = Math.max(0.5, (wv.peak[i] ?? 0) * mid * 0.9);
            ic.rect(x, mid - v, dpr, 2 * v);
          }
          ic.fill();
          ic.fillStyle = p.ink;
          const beats = Math.round(lp.beats);
          for (let b = 1; b < beats; b++) {
            ic.globalAlpha = b % 4 === 0 ? 0.6 : 0.2;
            ic.fillRect(Math.round((b / beats) * w), 0, dpr, h);
          }
          ic.globalAlpha = 1;
        }
      }
      const playing = deck.playing;
      const frac = playing ? (((deck.position(deck.heardTime()) - lp.a) / lp.len) % 1 + 1) % 1 : 0;
      // Dim, with this pass's played part lit.
      c.globalAlpha = 0.35;
      c.drawImage(img, 0, 0);
      if (playing) {
        c.globalAlpha = 1;
        const px = Math.round(frac * w);
        c.drawImage(img, 0, 0, px, h, 0, 0, px, h);
        c.fillStyle = p.ink;
        c.fillRect(px - dpr / 2, 0, 1.5 * dpr, h);
      }
      c.globalAlpha = 1;
    });
  }, [deck, color, palette]);
  return <canvas ref={ref} aria-hidden className={cn("block rounded-sm bg-muted", className)} />;
}

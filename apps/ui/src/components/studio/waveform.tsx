import * as React from "react";
import { barOfPos, gridOf, posOfBar, type Deck } from "@selecta/engine";
import { onFrame } from "@/lib/frame";
import { hintProps } from "@/lib/hint";
import { cn } from "@/lib/utils";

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

export interface Palette {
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
export function usePalette(ref: React.RefObject<HTMLCanvasElement | null>, color: string) {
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

export function newCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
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
      className={cn("block w-full cursor-pointer rounded-md bg-muted", className)}
    />
  );
}

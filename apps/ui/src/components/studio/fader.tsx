import * as React from "react";
import { onFrame } from "@/lib/frame";
import { cn } from "@/lib/utils";
import { useDragValue, type DragValueOptions } from "./use-drag-value";

export interface FaderProps extends Omit<DragValueOptions, "format" | "travel"> {
  format?: (v: number) => string;
  color?: string;
  className?: string;
}

/** Vertical channel fader. With `live` the cap follows the engine, moved by a transform and no React render. */
export function Fader({ color = "var(--accent)", className, format = (v) => `${Math.round(v * 100)}%`, live, ...opts }: FaderProps) {
  const drag = useDragValue({ ...opts, format, travel: 140, ...(live ? { live } : {}) });
  const { value, min, max } = opts;
  const track = React.useRef<HTMLDivElement>(null);
  const paint = React.useCallback((v: number) => {
    // The track is as tall as the cap's travel, so a percentage of it is the cap's place.
    if (track.current) track.current.style.transform = `translateY(${(-100 * Math.min(1, Math.max(0, (v - min) / (max - min)))).toFixed(1)}%)`;
  }, [min, max]);
  React.useLayoutEffect(() => paint(live ? live() : value), [paint, live, value]);
  React.useEffect(() => {
    if (!live) return;
    let shown = NaN;
    return onFrame(() => {
      const v = live();
      if (Math.abs(v - shown) < (max - min) / 250) return;
      shown = v;
      paint(v);
    });
  }, [live, paint, min, max]);
  return (
    <div className={cn("relative h-full w-7 cursor-ns-resize outline-none", className)} {...drag}>
      <div className="absolute inset-y-1 left-1/2 w-1 -translate-x-1/2 rounded-full bg-muted" />
      {[0, 0.5, 1].map((m) => (
        <div key={m} className="absolute left-0 h-px w-1.5 bg-[var(--ink-faint)]" style={{ bottom: `calc(${m} * (100% - 20px) + 10px)` }} />
      ))}
      <div ref={track} className="pointer-events-none absolute inset-x-0 bottom-0 h-[calc(100%-20px)]">
        <div className="absolute -bottom-5 left-1/2 flex h-5 w-6 -translate-x-1/2 items-center rounded-[4px] border border-border bg-[var(--ink-soft)]" style={{ bottom: 0, transform: "translate(-50%, 0)" }}>
          <div className="h-[3px] w-full" style={{ background: color }} />
        </div>
      </div>
    </div>
  );
}

/** Horizontal crossfader: groove, centre tick, a cap that drags left/right. With `live` the cap follows the mix; `onRelease` when a hand lets go. */
export function Crossfader({ className, format = (v) => (Math.abs(v) < 0.02 ? "centre" : v < 0 ? `left ${Math.round(-v * 100)}%` : `right ${Math.round(v * 100)}%`), live, onRelease, ...opts }: FaderProps & { onRelease?: () => void }) {
  const drag = useDragValue({ ...opts, format, travel: 160, axis: "x", ...(live ? { live } : {}) });
  const { value, min, max } = opts;
  const track = React.useRef<HTMLDivElement>(null);
  const paint = React.useCallback((v: number) => {
    // The track is as wide as the cap's travel (see Fader).
    if (track.current) track.current.style.transform = `translateX(${(100 * Math.min(1, Math.max(0, (v - min) / (max - min)))).toFixed(1)}%)`;
  }, [min, max]);
  React.useLayoutEffect(() => paint(live ? live() : value), [paint, live, value]);
  React.useEffect(() => {
    if (!live) return;
    let shown = NaN;
    return onFrame(() => {
      const v = live();
      if (Math.abs(v - shown) < (max - min) / 250) return;
      shown = v;
      paint(v);
    });
  }, [live, paint, min, max]);
  return (
    <div
      className={cn("relative h-7 w-full cursor-ew-resize outline-none", className)}
      {...drag}
      onPointerUp={(e) => {
        drag.onPointerUp(e);
        onRelease?.();
      }}
    >
      <div className="absolute inset-x-1 top-1/2 h-1 -translate-y-1/2 rounded-full bg-muted" />
      {[0, 0.25, 0.5, 0.75, 1].map((m) => (
        <div key={m} className={cn("absolute top-0 w-px bg-[var(--ink-faint)]", m === 0.5 ? "h-2" : "h-1.5")} style={{ left: `calc(${m} * (100% - 22px) + 11px)` }} />
      ))}
      <div ref={track} className="pointer-events-none absolute inset-y-0 left-0 w-[calc(100%-22px)]">
        <div className="absolute left-0 top-1/2 h-6 w-[22px] -translate-y-1/2 rounded-[4px] border border-border bg-[var(--ink-soft)]">
          <div className="mx-auto h-full w-[3px] bg-background" />
        </div>
      </div>
    </div>
  );
}

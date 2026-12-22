import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { onFrame } from "@/lib/frame";
import { cn } from "@/lib/utils";
import { useDragValue, type DragValueOptions } from "./use-drag-value";

const knob = cva("group relative flex select-none flex-col items-center outline-none", {
  variants: { size: { xs: "w-[26px] [@media(max-height:760px)]:w-[21px]", sm: "w-8", md: "w-10", lg: "w-12" } },
  defaultVariants: { size: "md" },
});

const SWEEP = 270;
const START = 135; // degrees, clockwise from +x: the gap sits at the bottom
const R = 16;
const ROUND = 2 * Math.PI * R;

export interface KnobProps extends Omit<DragValueOptions, "format">, VariantProps<typeof knob> {
  /** Short caption under the knob, display face. */
  caption: string;
  format?: (v: number) => string;
  /** Arc grows from the centre (EQ, filter, pan) instead of from the minimum. */
  bipolar?: boolean;
  color?: string;
  className?: string;
  /** The value the engine really has right now: the knob follows it (a set turns knobs too) without React rendering. */
  live?: () => number;
}

/**
 * Rotary control. Arc colour is the owning channel's colour, so a glance at
 * a strip says which deck it belongs to. The value lives in the hint bar.
 */
export function Knob({ caption, size, bipolar, color = "var(--accent)", className, format = (v) => v.toFixed(2), live, ...opts }: KnobProps) {
  const drag = useDragValue({ ...opts, format, ...(live ? { live } : {}) });
  const { value, min, max } = opts;
  const arc = React.useRef<SVGCircleElement>(null);
  const pointer = React.useRef<SVGGElement>(null);
  const paint = React.useCallback(
    (v: number) => {
      const t = Math.min(1, Math.max(0, (v - min) / (max - min)));
      const mid = bipolar ? (0 - min) / (max - min) : 0;
      const [a, b] = t < mid ? [t, mid] : [mid, t];
      const deg = (x: number) => (x * SWEEP * ROUND) / 360;
      arc.current?.setAttribute("stroke-dasharray", `${deg(b - a).toFixed(2)} ${ROUND}`);
      arc.current?.setAttribute("stroke-dashoffset", `${(-deg(a)).toFixed(2)}`);
      pointer.current?.setAttribute("transform", `rotate(${(START + t * SWEEP).toFixed(1)} 20 20)`);
    },
    [min, max, bipolar],
  );
  React.useLayoutEffect(() => paint(live ? live() : value), [paint, live, value]);
  React.useEffect(() => {
    if (!live) return;
    let shown = NaN;
    const step = (max - min) / 200;
    return onFrame(() => {
      const v = live();
      if (Math.abs(v - shown) < step) return;
      shown = v;
      paint(v);
    });
  }, [live, paint, min, max]);
  return (
    <div className={cn(knob({ size }), className)} {...drag}>
      <svg viewBox="0 0 40 40" className="w-full cursor-ns-resize">
        <circle cx="20" cy="20" r={R} fill="none" stroke="var(--secondary)" strokeWidth="4" strokeDasharray={`${(SWEEP * ROUND) / 360} ${ROUND}`} transform={`rotate(${START} 20 20)`} />
        <circle ref={arc} cx="20" cy="20" r={R} fill="none" stroke={color} strokeWidth="4" transform={`rotate(${START} 20 20)`} />
        <circle cx="20" cy="20" r="11.5" fill="var(--glass-strong)" />
        <g ref={pointer}>
          <line x1="25" y1="20" x2="30.5" y2="20" stroke="var(--ink)" strokeWidth="2.5" strokeLinecap="round" />
        </g>
      </svg>
      <span className="-mt-0.5 text-[10px] leading-[11px] text-muted-foreground group-focus-visible:text-foreground">{caption}</span>
    </div>
  );
}

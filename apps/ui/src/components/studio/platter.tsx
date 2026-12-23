import * as React from "react";
import type { Deck } from "@selecta/engine";
import { onFrame } from "@/lib/frame";
import { hintProps } from "@/lib/hint";
import { cn } from "@/lib/utils";
import { fit, newCanvas, usePalette } from "./waveform";

/** One turn of a 33⅓ rpm record. */
const TURN = 1.8;

/**
 * The record. Its groove is the whole song, wound once round from twelve
 * o'clock and lit up to where the needle is; the label turns with the audio,
 * so a rewind spins it back. The song's level glows round the rim. Only
 * transforms and opacity change per frame: the drawing itself changes when
 * the needle crosses a degree.
 */
export function Platter({ deck, color, cover, playing, enabled, onToggle }: { deck: Deck; color: string; cover: string | null; playing: boolean; enabled: boolean; onToggle: () => void }) {
  const cv = React.useRef<HTMLCanvasElement>(null);
  const label = React.useRef<HTMLDivElement>(null);
  const glow = React.useRef<HTMLDivElement>(null);
  const palette = usePalette(cv, color);
  React.useEffect(() => {
    let dim: HTMLCanvasElement | null = null;
    let lit: HTMLCanvasElement | null = null;
    let sig = "";
    let drawn = "";
    let turned = "";
    let shone = -1;
    return onFrame((now) => {
      const el = cv.current;
      const c = el?.getContext("2d");
      const pal = palette(now);
      if (!el || !c || !pal) return;
      const { w, h, dpr } = fit(el);
      if (!w || !h) return;
      const tr = deck.track;
      const pos = tr ? deck.position(deck.heardTime()) : 0;
      const turn = `rotate(${(((pos / TURN) % 1) * 360).toFixed(1)}deg)`;
      if (turn !== turned && label.current) label.current.style.transform = turned = turn;
      const level = tr && deck.playing ? Math.round(Math.min(1, Math.max(0, (deck.meter.rmsDb + 30) / 24)) * 20) / 20 : 0;
      if (level !== shone && glow.current) glow.current.style.opacity = String((shone = level));
      const deg = tr ? Math.round((pos / tr.analysis.duration) * 360) : 0;
      const what = `${tr?.id}|${deg}|${w}|${pal.key}`;
      if (what === drawn) return;
      drawn = what;
      const R = Math.min(w, h) / 2;
      const key = `${tr?.id}|${w}|${pal.key}`;
      if (key !== sig || !dim || !lit) {
        sig = key;
        dim = newCanvas(w, h);
        lit = newCanvas(w, h);
        for (const [img, on] of [[dim, false], [lit, true]] as const) {
          const g = img.getContext("2d");
          if (!g) continue;
          g.translate(w / 2, h / 2);
          g.strokeStyle = on ? pal.p.deck : pal.p.ink;
          g.lineWidth = dpr;
          if (!on) {
            g.globalAlpha = 0.07;
            for (let r = R * 0.46; r < R; r += 4 * dpr) {
              g.beginPath();
              g.arc(0, 0, r, 0, Math.PI * 2);
              g.stroke();
            }
          }
          const peak = tr?.analysis.wave.peak;
          if (!peak?.length) continue;
          g.globalAlpha = on ? 1 : 0.28;
          g.beginPath();
          const n = 540;
          for (let i = 0; i < n; i++) {
            let v = 0;
            for (let k = Math.floor((i / n) * peak.length); k < Math.ceil(((i + 1) / n) * peak.length); k++) v = Math.max(v, (peak[k] ?? 0) / 255);
            const a = (i / n) * Math.PI * 2 - Math.PI / 2;
            const m = R * 0.73;
            const d = Math.max(dpr, v * R * 0.24);
            g.moveTo(Math.cos(a) * (m - d), Math.sin(a) * (m - d));
            g.lineTo(Math.cos(a) * (m + d), Math.sin(a) * (m + d));
          }
          g.stroke();
        }
      }
      c.clearRect(0, 0, w, h);
      c.drawImage(dim, 0, 0);
      if (!tr) return;
      const a = (deg / 360) * Math.PI * 2 - Math.PI / 2;
      c.save();
      c.beginPath();
      c.moveTo(w / 2, h / 2);
      c.arc(w / 2, h / 2, R, -Math.PI / 2, a);
      c.closePath();
      c.clip();
      c.drawImage(lit, 0, 0);
      c.restore();
      c.strokeStyle = pal.p.ink;
      c.lineWidth = 2 * dpr;
      c.beginPath();
      c.moveTo(w / 2 + Math.cos(a) * R * 0.44, h / 2 + Math.sin(a) * R * 0.44);
      c.lineTo(w / 2 + Math.cos(a) * R, h / 2 + Math.sin(a) * R);
      c.stroke();
    });
  }, [deck, palette]);
  return (
    <button
      type="button"
      disabled={!enabled}
      onClick={onToggle}
      aria-label={playing ? `Pause deck ${deck.id}` : `Play deck ${deck.id}`}
      className="relative block h-full w-full rounded-full"
      {...hintProps({ label: playing ? `Stop the record on deck ${deck.id}` : `Start the record on deck ${deck.id}`, value: "The ring is the whole song; the lit part has been played" })}
    >
      <div ref={glow} aria-hidden className="absolute inset-1 rounded-full opacity-0 will-change-[opacity]" style={{ boxShadow: `0 0 18px 1px ${color}` }} />
      <div className="absolute inset-0 rounded-full border border-border bg-muted" />
      <canvas ref={cv} aria-hidden className="absolute inset-1 h-[calc(100%-0.5rem)] w-[calc(100%-0.5rem)]" />
      <div className="absolute inset-[29%]">
        <div ref={label} aria-hidden className={cn("relative h-full w-full rounded-full will-change-transform", !enabled && "opacity-40")} style={{ background: color }}>
          {cover ? (
            // The song's cover is the label, with a ring of the deck's colour round it.
            <img src={cover} alt="" draggable={false} className="absolute inset-[3px] h-[calc(100%-6px)] w-[calc(100%-6px)] rounded-full object-cover" />
          ) : (
            <span className="absolute left-1/2 top-[6%] h-[22%] w-[3px] -translate-x-1/2 rounded-full bg-background" />
          )}
          <span className="absolute left-1/2 top-1/2 h-2 w-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-background" />
        </div>
      </div>
    </button>
  );
}

import * as React from "react";
import { type AnyDeckId, type DeckId, switchesTempo } from "@selecta/engine";
import { TheatreCanvas } from "@/components/studio/theatre-canvas";
import { DECK_COLOR, MOVE_LABEL } from "@/lib/decks";
import { onFrame, setText } from "@/lib/frame";
import { hintProps } from "@/lib/hint";
import { useLayout, ZOOMS } from "@/lib/layout";
import { getConductor, useSet } from "@/lib/set-store";
import { getEngine, useApp } from "@/lib/store";
import { leadDeck } from "@/lib/now-playing";
import { cn } from "@/lib/utils";

const PHRASE = 16;
const clock = (s: number) => `${Math.floor(Math.max(0, s) / 60)}:${String(Math.floor(Math.max(0, s) % 60)).padStart(2, "0")}`;

/**
 * The booth's window: every deck's waveform on one time axis, where in the
 * phrase the music is, and the next move counting down. Labels float in their
 * own layer over the canvas; what moves is written by the frame loop.
 */
export function Theatre() {
  const [extra, setExtra] = React.useState({ c: false, d: false });
  const onLanes = React.useCallback((c: boolean, d: boolean) => setExtra({ c, d }), []);
  const zoom = useLayout((s) => s.zoom);
  return (
    <section aria-label="Waveforms" className="relative flex min-h-0 flex-col overflow-hidden rounded-lg border border-border bg-card [contain:layout_paint] will-change-transform">
      <PhraseBar />
      <div className="relative min-h-0 flex-1">
        <TheatreCanvas onLanes={onLanes} />
        <div className="pointer-events-none absolute inset-0 will-change-transform">
          <LaneLabel id="A" className={extra.c ? "top-[calc(min(40px,16%)+4px)]" : "top-1"} />
          <LaneLabel id="B" className={extra.d ? "bottom-[calc(min(40px,16%)+4px)]" : "bottom-1"} />
          {extra.c && <LoopLabel id="C" className="top-1" />}
          {extra.d && <LoopLabel id="D" className="bottom-1" />}
        </div>
        <div className="absolute right-2 top-2 flex flex-col overflow-hidden rounded-md border border-border bg-card">
          <button type="button" aria-label="Zoom in" disabled={zoom === 0} onClick={() => useLayout.getState().zoomBy(-1)} className="h-6 w-6 text-muted-foreground hover:text-foreground disabled:opacity-30" {...hintProps({ label: "Zoom in", value: `${ZOOMS[zoom]! * 2} seconds on screen`, keys: "scroll" })}>
            +
          </button>
          <button type="button" aria-label="Zoom out" disabled={zoom === ZOOMS.length - 1} onClick={() => useLayout.getState().zoomBy(1)} className="h-6 w-6 border-t border-border text-muted-foreground hover:text-foreground disabled:opacity-30" {...hintProps({ label: "Zoom out", value: `${ZOOMS[zoom]! * 2} seconds on screen`, keys: "scroll" })}>
            −
          </button>
        </div>
      </div>
    </section>
  );
}

/** Beat, bar and phrase of the leading deck, and the countdown to the next move. */
function PhraseBar() {
  const beats = React.useRef<HTMLDivElement>(null);
  const bars = React.useRef<HTMLDivElement>(null);
  const move = React.useRef<HTMLSpanElement>(null);
  const when = React.useRef<HTMLSpanElement>(null);
  const into = React.useRef<HTMLSpanElement>(null);
  const fill = React.useRef<HTMLSpanElement>(null);
  React.useEffect(() => {
    let lastBeat = -1;
    let lastBar = -1;
    let lastFill = -1;
    return onFrame(() => {
      const id = leadDeck();
      const deck = id ? getEngine().decks[id] : null;
      const on = !!deck?.track && deck.playing;
      const bar = on ? deck.bar(deck.heardTime()) : -1;
      const beat = on ? Math.floor((((bar % 1) + 1) % 1) * 4) : -1;
      if (beat !== lastBeat && beats.current) {
        lastBeat = beat;
        [...beats.current.children].forEach((c, i) => c.toggleAttribute("data-on", i === beat));
      }
      const ph = on ? ((Math.floor(bar) % PHRASE) + PHRASE) % PHRASE : -1;
      if (ph !== lastBar && bars.current) {
        lastBar = ph;
        [...bars.current.children].forEach((c, i) => c.toggleAttribute("data-on", i <= ph));
      }
      const set = useSet.getState();
      const plan = getConductor()?.plan;
      const next = set.playing ? plan?.tracks[set.index + 1] : null;
      if (!next || !on) {
        setText(move.current, "");
        setText(when.current, set.playing && on ? "Last song of the set" : "");
        setText(into.current, "");
        if (fill.current && lastFill !== 0) fill.current.style.transform = `scaleX(${(lastFill = 0)})`;
        return;
      }
      const to = next.trans.fromBar - bar;
      setText(move.current, MOVE_LABEL[next.trans.kind] ?? next.trans.kind);
      setText(when.current, to > 0 ? `in ${Math.ceil(to)} bar${Math.ceil(to) === 1 ? "" : "s"}` : "now");
      setText(into.current, `${next.title} · ${next.artist}`);
      // The line fills over the last 16 bars (steps of 1/64: about a beat).
      const f = Math.round(Math.min(1, Math.max(0, 1 - to / 16)) * 64) / 64;
      if (f !== lastFill && fill.current) fill.current.style.transform = `scaleX(${(lastFill = f)})`;
    });
  }, []);
  return (
    <div className="relative flex h-8 shrink-0 items-center gap-3 border-b border-border px-3">
      <div ref={beats} className="flex gap-1" aria-hidden>
        {[0, 1, 2, 3].map((i) => (
          <span key={i} className="h-3 w-3 rounded-full bg-secondary data-[on]:bg-foreground" />
        ))}
      </div>
      <div ref={bars} className="flex gap-0.5" aria-hidden {...hintProps({ label: "Phrase", value: "Where the song is in its 16-bar phrase" })}>
        {Array.from({ length: PHRASE }, (_, i) => (
          <span key={i} className={cn("h-3 w-2 rounded-[2px] bg-secondary data-[on]:bg-[var(--violet)]", i % 4 === 0 && i > 0 && "ml-1")} />
        ))}
      </div>
      <div className="ml-auto flex min-w-0 items-baseline gap-2">
        <span ref={move} className="shrink-0 font-display text-[17px] font-semibold uppercase leading-none tracking-wide text-accent" />
        <span ref={when} className="shrink-0 font-mono text-[12px] tabular-nums text-foreground" />
        <span ref={into} className="truncate text-[12px] text-muted-foreground" />
      </div>
      <span ref={fill} aria-hidden className="absolute inset-x-0 -bottom-px h-0.5 origin-left scale-x-0 bg-accent" />
    </div>
  );
}

const plate = "absolute left-2 flex max-w-[46%] items-center gap-2 rounded-md bg-background/80 px-2 py-1";

function LaneLabel({ id, className }: { id: DeckId; className: string }) {
  const view = useApp((s) => s.decks[id]);
  const deck = getEngine().decks[id];
  const time = React.useRef<HTMLSpanElement>(null);
  const bpm = React.useRef<HTMLSpanElement>(null);
  React.useEffect(
    () =>
      onFrame(() => {
        const tr = deck.track;
        if (!tr) return;
        const pos = deck.position(deck.heardTime());
        setText(time.current, `${clock(pos)} / −${clock((tr.analysis.duration - pos) / deck.rate)}`);
        setText(bpm.current, deck.bpm.toFixed(1));
      }),
    [deck],
  );
  const a = view.analysis;
  return (
    <div className={cn(plate, className)}>
      <span className="font-display text-[22px] font-semibold leading-none" style={{ color: DECK_COLOR[id] }}>{id}</span>
      {view.loading ? (
        <span role="status" className="text-muted-foreground">Analysing and decoding…</span>
      ) : view.error ? (
        <span role="alert" className="truncate text-destructive">{view.error}</span>
      ) : a ? (
        <>
          <span className="min-w-0 leading-tight">
            <span className="block truncate text-[13px] font-semibold text-foreground">{view.title}</span>
            <span className="block truncate text-[11px] text-muted-foreground">{view.artist}</span>
          </span>
          <span className="shrink-0 pl-2 text-right font-mono text-[11px] leading-tight tabular-nums text-muted-foreground">
            <span className="block"><span ref={bpm} className="text-foreground" /> · <span className="text-foreground">{a.camelot}</span>{a.change && switchesTempo(a) ? ` · ${a.bpm.toFixed(0)}→${(60 / a.change.beat).toFixed(0)}` : ""}</span>
            <span ref={time} className="block" />
          </span>
        </>
      ) : (
        <span className="text-muted-foreground">{id === "A" ? "Drop a song on a deck, or double-click one in the library" : "Empty"}</span>
      )}
    </div>
  );
}

const PART = { vocal: "vocal", riff: "riff", drop: "triple drop" } as const;

function LoopLabel({ id, className }: { id: Extract<AnyDeckId, "C" | "D">; className: string }) {
  const view = useApp((s) => s.decks[id]);
  const layer = useSet((s) => s.layers[id]?.layer);
  return (
    <div className={cn(plate, "py-0", className)}>
      <span className="font-display text-[15px] font-semibold leading-tight" style={{ color: DECK_COLOR[id] }}>{id}</span>
      <span className="truncate text-[11px]"><span className="font-medium text-foreground">{view.title}</span> <span className="text-muted-foreground">{layer ? PART[layer.part] : view.artist}</span></span>
    </div>
  );
}

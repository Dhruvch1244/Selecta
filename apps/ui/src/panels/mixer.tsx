import * as React from "react";
import { type AnyDeckId, EQ_KILL_DB, type Band, type XfAssign, type XfCurve } from "@selecta/engine";
import { Crossfader, Fader } from "@/components/studio/fader";
import { Knob } from "@/components/studio/knob";
import { Meter } from "@/components/studio/meter";
import { DECK_COLOR } from "@/lib/decks";
import { onFrame, setText } from "@/lib/frame";
import { hintProps } from "@/lib/hint";
import { getConductor } from "@/lib/set-store";
import { getEngine, peekEngine } from "@/lib/store";
import { cn } from "@/lib/utils";

const db = (v: number) => (v <= EQ_KILL_DB ? "kill" : `${v > 0 ? "+" : ""}${v.toFixed(1)} dB`);

/**
 * The mixer, between the two sides as on a real desk: one strip per deck plus
 * master. Knobs and faders follow the engine by themselves (a set turns them
 * too: bass swaps, filter sweeps, fades), written straight to the DOM.
 */
export function Mixer() {
  return (
    <section aria-label="Mixer" className="flex min-h-0 flex-col gap-1.5 overflow-hidden rounded-lg border border-border bg-card p-2 [contain:layout_paint] will-change-transform">
      <div className="grid min-h-0 flex-1 grid-cols-[repeat(4,4.75rem)_4.25rem] gap-1.5">
        <Strip id="C" />
        <Strip id="A" />
        <Strip id="B" />
        <Strip id="D" />
        <MasterStrip />
      </div>
      <CrossfaderRow />
    </section>
  );
}

const strip = "flex min-h-0 flex-col gap-1 rounded-md bg-[var(--glass)] p-1";

function Strip({ id }: { id: AnyDeckId }) {
  const color = DECK_COLOR[id];
  const deck = getEngine().all[id];
  const [trim, setTrim] = React.useState(0);
  const read = React.useCallback(() => (deck.track ? deck.meter : null), [deck]);
  const live = React.useMemo(() => {
    const of = (k: "high" | "mid" | "low" | "filter" | "fader") => () => deck.mixView()[k];
    return { high: of("high"), mid: of("mid"), low: of("low"), filter: of("filter"), fader: of("fader") };
  }, [deck]);
  const band = (b: Band, label: string) => (
    <Knob caption={label} size="xs" bipolar color={color} label={`Deck ${id} ${label} EQ`} min={EQ_KILL_DB} max={6} defaultValue={0} value={0} live={live[b]} format={db} onChange={(v) => deck.setEq(b, v)} />
  );
  return (
    <div className={strip}>
      <span className="text-center font-display text-[16px] font-semibold leading-none" style={{ color }}>{id}</span>
      <div className="flex min-h-0 flex-1 justify-between">
        <div className="flex flex-col justify-between">
          <Knob caption="Trim" size="xs" color={color} label={`Deck ${id} trim`} min={-12} max={12} defaultValue={0} value={trim} bipolar format={db} onChange={(v) => { setTrim(v); deck.setTrimDb(v); }} />
          {band("high", "High")}
          {band("mid", "Mid")}
          {band("low", "Low")}
          <Knob
            caption="Filter"
            size="xs"
            bipolar
            color={color}
            label={`Deck ${id} filter`}
            min={-1}
            max={1}
            defaultValue={0}
            value={0}
            live={live.filter}
            format={(v) => (Math.abs(v) < 0.02 ? "off" : v < 0 ? `low-pass ${Math.round(-v * 100)}%` : `high-pass ${Math.round(v * 100)}%`)}
            onChange={(v) => deck.setFilter(v)}
          />
        </div>
        <div className="flex gap-0.5">
          <Fader color={color} label={`Deck ${id} volume`} min={0} max={1} defaultValue={1} value={1} live={live.fader} onChange={(v) => deck.setFader(v)} />
          <Meter label={`Deck ${id}`} read={read} className="w-1.5" onResetClip={() => (deck.meter = { ...deck.meter, clipped: false })} />
        </div>
      </div>
      <CueButton id={id} color={color} />
      <XfAssignToggle id={id} color={color} />
    </div>
  );
}

function MasterStrip() {
  const [vol, setVol] = React.useState(0.85);
  const read = React.useCallback(() => peekEngine()?.master ?? null, []);
  const gr = React.useRef<HTMLSpanElement>(null);
  React.useEffect(
    () =>
      onFrame(() => {
        const e = peekEngine();
        if (e) setText(gr.current, e.limiterActive ? (e.limiterReductionDb <= -0.05 ? e.limiterReductionDb.toFixed(1) : "0.0") : "off");
      }),
    [],
  );
  return (
    <div className={strip}>
      <span className="text-center font-display text-[16px] font-semibold leading-none">Main</span>
      <div className="flex min-h-0 flex-1 justify-center gap-1.5">
        <Fader color="var(--ink)" label="Master volume" min={0} max={1} defaultValue={0.85} value={vol} onChange={(v) => { setVol(v); getEngine().setVolume(v); }} />
        <Meter label="Master" read={read} onResetClip={() => { const e = peekEngine(); if (e) e.master = { ...e.master, clipped: false }; }} />
      </div>
      <span className="flex justify-between px-0.5 font-mono text-[10px] tabular-nums text-muted-foreground" {...hintProps({ label: "Limiter", value: "How many dB the -1 dBFS brickwall is taking off right now" })}>
        <span>Lim</span>
        <span ref={gr}>0.0</span>
      </span>
      <SplitCueToggle />
      <CurveToggle />
    </div>
  );
}

const pill = "h-5 rounded-[4px] border text-[10px] font-medium";

/**
 * Headphone cue (PFL): send this deck, pre-fader, to the cue bus. Heard in
 * the right ear once split cue is on in the master section.
 */
function CueButton({ id, color }: { id: AnyDeckId; color: string }) {
  const [on, setOn] = React.useState(false);
  return (
    <button
      type="button"
      aria-pressed={on}
      aria-label={`Deck ${id} headphone cue`}
      onClick={() => {
        getEngine().setCue(id, !on);
        setOn(!on);
      }}
      {...hintProps({ label: `Cue deck ${id} in the headphones`, value: "Pre-fader. You hear it in the right ear when Split cue (master) is on" })}
      className={cn(pill, "w-full", on ? "border-transparent text-background" : "border-border bg-secondary text-muted-foreground hover:text-foreground")}
      style={on ? { background: color } : undefined}
    >
      Cue
    </button>
  );
}

const SIDES: [XfAssign, string][] = [["L", "L"], ["thru", "T"], ["R", "R"]];

/** Which side of the crossfader this deck sits on (T: thru, not affected). */
function XfAssignToggle({ id, color }: { id: AnyDeckId; color: string }) {
  const [side, setSide] = React.useState<XfAssign>(() => getEngine().crossfader.assign[id]);
  return (
    <div className="flex w-full gap-px" role="radiogroup" aria-label={`Deck ${id} crossfader side`}>
      {SIDES.map(([v, label]) => (
        <button
          key={v}
          type="button"
          role="radio"
          aria-checked={side === v}
          onClick={() => {
            getEngine().setCrossfader({ assign: { [id]: v } });
            setSide(v);
          }}
          {...hintProps({ label: `Deck ${id} on the crossfader`, value: v === "thru" ? "Thru: the crossfader doesn't touch it" : `Left/right side: ${v === "L" ? "left" : "right"}` })}
          className={cn(pill, "flex-1", side === v ? "border-transparent text-background" : "border-border bg-secondary text-muted-foreground")}
          style={side === v ? { background: color } : undefined}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

/** Split cue: the mix in the left ear, the cued decks in the right. Headphones only. */
function SplitCueToggle() {
  const [on, setOn] = React.useState(false);
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={() => {
        getEngine().setSplitCue(!on);
        setOn(!on);
      }}
      {...hintProps({ label: on ? "Split cue on" : "Split cue (headphones)", value: "Mix in the left ear, cued decks in the right. Only on headphones: speakers would play the mix on one side" })}
      className={cn(pill, "w-full", on ? "border-transparent bg-accent text-accent-foreground" : "border-border bg-secondary text-muted-foreground hover:text-foreground")}
    >
      Split cue
    </button>
  );
}

function CurveToggle() {
  const [curve, setCurve] = React.useState<XfCurve>(() => getEngine().crossfader.curve);
  const next: XfCurve = curve === "smooth" ? "sharp" : "smooth";
  return (
    <button
      type="button"
      onClick={() => {
        getEngine().setCrossfader({ curve: next });
        setCurve(next);
      }}
      {...hintProps({ label: `Crossfader curve: ${curve}`, value: curve === "smooth" ? "Gentle blend to each end. Click for a sharp scratch cut" : "Full until the very end (scratching). Click for a smooth blend" })}
      className={cn(pill, "w-full border-border bg-secondary text-muted-foreground hover:text-foreground")}
    >
      {curve === "smooth" ? "Smooth" : "Sharp"}
    </button>
  );
}

/**
 * Where the mix is, left to right. A hand on the crossfader wins; otherwise a
 * playing set shows on it which side is up (it mixes on the channel faders,
 * and a crossfader parked in the middle all night looked broken).
 */
function mixPosition(): number {
  const e = peekEngine();
  if (!e) return 0;
  if (e.crossfader.x !== 0 || !getConductor()?.running) return e.crossfader.x;
  let [l, r] = [0, 0];
  for (const id of ["A", "B"] as const) {
    const [side, d] = [e.crossfader.assign[id], e.decks[id]];
    const up = d.playing ? d.mixView().fader : 0;
    if (side === "L") l = Math.max(l, up);
    else if (side === "R") r = Math.max(r, up);
  }
  return l + r > 0.01 ? (r - l) / Math.max(l, r) : 0;
}

/** The crossfader, under the whole console. Centre: every deck at full. During a set it goes back to following the mix when let go. */
function CrossfaderRow() {
  const [x, setX] = React.useState(() => getEngine().crossfader.x);
  const move = (v: number) => {
    setX(v);
    getEngine().setCrossfader({ x: v });
  };
  return (
    <div className="flex items-center gap-2 rounded-md bg-[var(--glass)] px-3">
      <span className="font-display text-[13px] font-semibold text-muted-foreground">L</span>
      <Crossfader
        label="Crossfader"
        min={-1}
        max={1}
        defaultValue={0}
        value={x}
        live={mixPosition}
        onChange={(v) => move(Math.abs(v) < 0.03 ? 0 : v)}
        onRelease={() => {
          if (getConductor()?.running) move(0);
        }}
      />
      <span className="font-display text-[13px] font-semibold text-muted-foreground">R</span>
    </div>
  );
}

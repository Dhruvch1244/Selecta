import * as React from "react";
import { type AnyDeckId, EQ_KILL_DB, type Band, type XfAssign, type XfCurve } from "@selecta/engine";
import { Crossfader, Fader } from "@/components/studio/fader";
import { Knob } from "@/components/studio/knob";
import { Lcd } from "@/components/studio/lcd";
import { Meter } from "@/components/studio/meter";
import { Panel } from "@/components/studio/panel";
import { onFrame, setText } from "@/lib/frame";
import { hintProps } from "@/lib/hint";
import { getEngine, peekEngine } from "@/lib/store";
import { cn } from "@/lib/utils";
import { DECK_COLOR } from "./deck-lane";

const db = (v: number) => (v <= EQ_KILL_DB ? "kill" : `${v > 0 ? "+" : ""}${v.toFixed(1)} dB`);

/**
 * Mixer: one strip per deck plus master, left to right in signal order
 * (trim, EQ, filter, fader). Values are local UI state pushed into the
 * engine; the engine stays the source of truth for audio.
 */
export function Mixer() {
  // One grid for the whole console, flowing by column: 10 shared rows
  // (name, trim, hi, mid, low, filter, stems, cue, fader, crossfader side).
  // Every control sits on the same row as its neighbour's, and all five
  // faders start and end level (the master's readouts span the knob rows).
  // The crossfader runs under it all.
  return (
    <Panel title="Mixer" bodyClassName="flex flex-col gap-1.5 p-1.5">
      <div className="grid min-h-0 flex-1 grid-flow-col grid-cols-[repeat(4,3.75rem)_3.5rem] grid-rows-[repeat(8,auto)_minmax(6rem,1fr)_auto] justify-center gap-x-1 gap-y-1">
        <Strip id="A" />
        <Strip id="B" />
        <Strip id="C" />
        <Strip id="D" />
        <MasterStrip />
      </div>
      <CrossfaderRow />
    </Panel>
  );
}

/** A console cell: one row of one channel. */
const cell = "flex justify-center items-center";

function Strip({ id }: { id: AnyDeckId }) {
  const color = DECK_COLOR[id];
  const deck = getEngine().all[id];
  const [trim, setTrim] = React.useState(0);
  // EQ, filter and fader show what the deck is really doing: a set
  // automates them directly (bass swaps, filter sweeps, fades), and knobs
  // that only showed your last touch looked like the AI never used them.
  const live = useLiveMix(deck);
  const eq = { high: live.high, mid: live.mid, low: live.low };
  const { filter, fader } = live;
  const read = React.useCallback(() => (deck.track ? deck.meter : null), [deck]);
  const band = (b: Band, label: string) => (
    <Knob
      caption={label}
      size="sm"
      bipolar
      color={color}
      label={`Deck ${id} ${label} EQ`}
      min={EQ_KILL_DB}
      max={6}
      defaultValue={0}
      value={eq[b]}
      format={db}
      onChange={(v) => {
        deck.setEq(b, v);
      }}
    />
  );
  return (
    <>
      <div className={cn(cell, "rounded-t-sm border-t-2 bg-[var(--glass)] py-1")} style={{ borderColor: color }}>
        <span className="font-display text-[13px] font-semibold tracking-wider" style={{ color }}>{id}</span>
      </div>
      <div className={cell}><Knob caption="Trim" size="sm" color={color} label={`Deck ${id} trim`} min={-12} max={12} defaultValue={0} value={trim} bipolar format={db} onChange={(v) => { setTrim(v); deck.setTrimDb(v); }} /></div>
      <div className={cell}>{band("high", "Hi")}</div>
      <div className={cell}>{band("mid", "Mid")}</div>
      <div className={cell}>{band("low", "Low")}</div>
      <div className={cell}><Knob
        caption="Filter"
        size="sm"
        bipolar
        color={color}
        label={`Deck ${id} filter`}
        min={-1}
        max={1}
        defaultValue={0}
        value={filter}
        format={(v) => (Math.abs(v) < 0.02 ? "off" : v < 0 ? `low-pass ${Math.round(-v * 100)}%` : `high-pass ${Math.round(v * 100)}%`)}
        onChange={(v) => deck.setFilter(v)}
      /></div>
      <div className={cell}><StemKills id={id} color={color} /></div>
      <div className={cell}><CueButton id={id} color={color} /></div>
      <div className="flex min-h-0 items-stretch justify-center gap-1 bg-[var(--glass)] py-1.5">
        <Fader color={color} label={`Deck ${id} volume`} min={0} max={1} defaultValue={1} value={fader} onChange={(v) => deck.setFader(v)} />
        <Meter label={`Deck ${id}`} read={read} onResetClip={() => (deck.meter = { ...deck.meter, clipped: false })} />
      </div>
      <div className={cn(cell, "rounded-b-sm bg-[var(--glass)] pb-1")}><XfAssignToggle id={id} color={color} /></div>
    </>
  );
}

/**
 * The deck's live mixer values (see `Deck.mixView`), redrawn only when one
 * moves, and at most ~25 times a second: a transition moves a dozen knobs at
 * once, and re-rendering both strips every frame took time from the waveforms.
 */
function useLiveMix(deck: ReturnType<typeof getEngine>["all"][AnyDeckId]) {
  const [v, setV] = React.useState(() => deck.mixView());
  React.useEffect(() => {
    let drawn = 0;
    return onFrame((now) => {
        if (now - drawn < 38) return;
        drawn = now;
        const n = deck.mixView();
        setV((p) =>
          Math.abs(p.high - n.high) < 0.2 && Math.abs(p.mid - n.mid) < 0.2 && Math.abs(p.low - n.low) < 0.2 && Math.abs(p.filter - n.filter) < 0.01 && Math.abs(p.fader - n.fader) < 0.005 ? p : n,
        );
    });
  }, [deck]);
  return v;
}

/**
 * Stem kills, as on stem-capable DJ mixers: mute the vocal, the
 * instrumental or (with a drum stem) the drums of this deck. They read the
 * engine's real gains each frame, so they also light up when a set's
 * mashup and drum-swap moves automate them.
 */
function StemKills({ id, color }: { id: AnyDeckId; color: string }) {
  const deck = getEngine().all[id];
  const [st, setSt] = React.useState({ has: false, hasDrums: false, vox: 1, inst: 1, drums: 1 });
  React.useEffect(
    () =>
      onFrame(() => {
        const next = { has: deck.hasStems, hasDrums: deck.hasDrums, vox: deck.stemLevel("vox"), inst: deck.stemLevel("inst"), drums: deck.stemLevel("drums") };
        setSt((p) =>
          p.has === next.has && p.hasDrums === next.hasDrums && Math.abs(p.vox - next.vox) < 0.02 && Math.abs(p.inst - next.inst) < 0.02 && Math.abs(p.drums - next.drums) < 0.02
            ? p
            : next,
        );
      }),
    [deck],
  );
  const NAME = { vox: "vocals", inst: "instrumental", drums: "drums" } as const;
  const TITLE = { vox: "Vocal stem", inst: "Instrumental stem", drums: "Drum stem" } as const;
  const btn = (stem: "vox" | "inst" | "drums", label: string) => {
    const on = st[stem] > 0.5;
    const has = stem === "drums" ? st.hasDrums : st.has;
    return (
      <button
        type="button"
        aria-pressed={!on}
        aria-label={`Deck ${id} ${NAME[stem]} ${on ? "on" : "muted"}`}
        disabled={!has}
        onClick={() => deck.setStem(stem, on ? 0 : 1)}
        {...hintProps({
          label: TITLE[stem],
          value: !has
            ? stem === "drums" && st.has
              ? "No drum stem for this track yet: it's being separated in the background"
              : "No stems for this track yet (Settings → Stems)"
            : on
              ? "Click to mute it"
              : "Muted: click to bring it back",
        })}
        className={cn(
          "h-5 flex-1 rounded-[2px] border font-mono text-[9px] tracking-wider transition-colors duration-100 disabled:opacity-30",
          on ? "border-border bg-secondary text-foreground" : "border-transparent text-background",
        )}
        style={on ? undefined : { background: color }}
      >
        {label}
      </button>
    );
  };
  return (
    <div className="flex w-full gap-0.5 px-1" role="group" aria-label={`Deck ${id} stems`}>
      {btn("vox", "VOX")}
      {btn("inst", "INS")}
      {btn("drums", "DRM")}
    </div>
  );
}

function MasterStrip() {
  const [vol, setVol] = React.useState(0.85);
  const read = React.useCallback(() => peekEngine()?.master ?? null, []);
  const gr = React.useRef<HTMLSpanElement>(null);
  const lat = React.useRef<HTMLSpanElement>(null);
  React.useEffect(
    () =>
      onFrame(() => {
        const e = peekEngine();
        if (!e) return;
        setText(gr.current, e.limiterActive ? `${e.limiterReductionDb <= -0.05 ? e.limiterReductionDb.toFixed(1) : "0.0"}` : "off");
        setText(lat.current, `${e.latencyMs}`);
      }),
    [],
  );
  return (
    <>
      <div className={cn(cell, "rounded-t-sm border-t-2 border-accent bg-[var(--glass)] py-1")}>
        <span className="font-display text-[13px] font-semibold tracking-wider text-accent">MST</span>
      </div>
      <div className="row-span-7 flex flex-col items-center justify-start gap-3 pt-1">
        <Lcd label="Lim dB" valueRef={gr} width="w-[3.25rem]" hint="Limiter gain reduction: how hard the -1 dBFS brickwall is working">--</Lcd>
        <Lcd label="Out ms" valueRef={lat} width="w-[3.25rem]" hint="Output delay the visuals allow for (Settings → Output to calibrate)">--</Lcd>
        <SplitCueToggle />
      </div>
      <div className="flex min-h-0 items-stretch justify-center gap-1 bg-[var(--glass)] py-1.5">
        <Fader label="Master volume" min={0} max={1} defaultValue={0.85} value={vol} onChange={(v) => { setVol(v); getEngine().setVolume(v); }} />
        <Meter label="Master" read={read} onResetClip={() => { const e = peekEngine(); if (e) e.master = { ...e.master, clipped: false }; }} />
      </div>
      <div className={cn(cell, "rounded-b-sm bg-[var(--glass)] pb-1")}><CurveToggle /></div>
    </>
  );
}

const pill = "h-5 rounded-[2px] border font-mono text-[9px] tracking-wider transition-colors duration-100";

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
      className={cn(pill, "mx-1 w-full", on ? "border-transparent text-background" : "border-border bg-secondary text-muted-foreground hover:text-foreground")}
      style={on ? { background: color } : undefined}
    >
      CUE
    </button>
  );
}

const SIDES: [XfAssign, string][] = [["L", "L"], ["thru", "T"], ["R", "R"]];

/** Which side of the crossfader this deck sits on (T: thru, not affected). */
function XfAssignToggle({ id, color }: { id: AnyDeckId; color: string }) {
  const [side, setSide] = React.useState<XfAssign>(() => getEngine().crossfader.assign[id]);
  return (
    <div className="flex w-full gap-px px-1" role="radiogroup" aria-label={`Deck ${id} crossfader side`}>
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
      className={cn(pill, "w-[3.25rem] leading-tight", on ? "border-transparent bg-accent text-accent-foreground" : "border-border bg-secondary text-muted-foreground hover:text-foreground")}
    >
      SPLIT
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
      className={cn(pill, "mx-1 w-full border-border bg-secondary text-muted-foreground hover:text-foreground")}
    >
      {curve === "smooth" ? "SMTH" : "SHRP"}
    </button>
  );
}

/** The crossfader, under the whole console. Centre: every deck at full. */
function CrossfaderRow() {
  const [x, setX] = React.useState(() => getEngine().crossfader.x);
  return (
    <div className="flex items-center gap-2 rounded-sm bg-[var(--glass)] px-2 py-1">
      <span className="font-display text-[10px] uppercase tracking-wider text-muted-foreground">L</span>
      <Crossfader
        label="Crossfader"
        min={-1}
        max={1}
        defaultValue={0}
        value={x}
        onChange={(v) => {
          const snapped = Math.abs(v) < 0.03 ? 0 : v;
          setX(snapped);
          getEngine().setCrossfader({ x: snapped });
        }}
      />
      <span className="font-display text-[10px] uppercase tracking-wider text-muted-foreground">R</span>
    </div>
  );
}

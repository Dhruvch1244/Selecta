import * as React from "react";
import { type AnyDeckId, autoCues, barOfPos, CUE_SLOTS, type Cue, fire, jumpToCue, mergeCues, posOfBar, snapToBeat, switchesTempo, type Deck } from "@selecta/engine";
import type { Analysis } from "@selecta/protocol";
import { api } from "@/lib/api";
import { getConductor, useSet } from "@/lib/set-store";
import { Button } from "@/components/dsgn/button";
import { Panel } from "@/components/studio/panel";
import { DetailWave, LoopWave, OverviewWave } from "@/components/studio/waveform";
import { onFrame, setText } from "@/lib/frame";
import { hintProps, useHintStore } from "@/lib/hint";
import { cn } from "@/lib/utils";
import { getEngine, useApp } from "@/lib/store";

export const DECK_COLOR: Record<AnyDeckId, string> = { A: "var(--cyan)", B: "var(--magenta)", C: "var(--violet)", D: "var(--warm)" };
/** Transport keys, one keyboard column per deck (as on a 4-deck controller). */
export const DECK_KEYS: Record<AnyDeckId, { play: string; cue: string; sync: string }> = {
  A: { play: "Q", cue: "A", sync: "Z" },
  B: { play: "W", cue: "S", sync: "X" },
  C: { play: "E", cue: "D", sync: "C" },
  D: { play: "R", cue: "F", sync: "V" },
};
const KEYS = DECK_KEYS;
const KIND_LABEL = { callback: "Callback", tease: "Tease", anthem: "Anthem", tool: "Tool" } as const;

const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/**
 * One deck as a playlist lane: transport, live readouts, detail + overview
 * waveforms. Drop a track on it to load. All four decks are full decks; during
 * a set, C and D also carry the hooks and riffs it layers over A/B (shown
 * in the header), unless you've loaded a track there yourself.
 */
export function DeckLane({ id }: { id: AnyDeckId }) {
  const view = useApp((s) => s.decks[id]);
  const tracks = useApp((s) => s.tracks);
  const { togglePlay, cue, sync, load } = useApp.getState();
  const deck = getEngine().all[id];
  const color = DECK_COLOR[id];
  /** C and D sit side by side. */
  const half = id === "C" || id === "D";
  const layer = useSet((s) => (id === "C" || id === "D" ? s.layers[id]?.layer : undefined));
  const { cues, setMine } = useDeckCues(view.trackId, view.analysis);
  const readout = React.useRef<HTMLSpanElement>(null);
  const bpmRef = React.useRef<HTMLSpanElement>(null);
  const [over, setOver] = React.useState(false);

  React.useEffect(
    () =>
      onFrame(() => {
        const el = readout.current;
        const tr = deck.track;
        if (!el || !tr) return;
        const t = deck.heardTime();
        const pos = deck.position(t);
        const lp = deck.loop;
        if ((id === "C" || id === "D") && useSet.getState().layers[id]) {
          // A set's loop on this deck: bars left until it echoes out, and free the slot once it has.
          if (!deck.playing && t > deck.stopsAt) {
            useSet.setState((s) => ({ layers: { ...s.layers, [id]: undefined } }));
            setText(el, "");
            return;
          }
          const barSec = lp ? (4 * (lp.len / lp.beats)) / deck.rate : 0;
          setText(el, deck.playing && lp && Number.isFinite(deck.stopsAt) ? `loop · ${Math.ceil((deck.stopsAt - t) / barSec)} bars left` : "loop booked");
          return;
        }
        if (tr.analysis.change) setText(bpmRef.current, deck.bpm.toFixed(2)); // it moves mid-song
        setText(el, `${fmt(pos)} / -${fmt(Math.max(0, (tr.analysis.duration - pos) / deck.rate))} · bar ${Math.floor(deck.bar(t))}`);
      }),
    [deck, id],
  );

  const a = view.analysis;
  const pct = (view.rate - 1) * 100;
  return (
    <Panel
      title={`Deck ${id}`}
      swatch={color}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("application/x-selecta-track")) {
          e.preventDefault();
          setOver(true);
        }
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        setOver(false);
        const t = tracks.find((x) => x.id === e.dataTransfer.getData("application/x-selecta-track"));
        if (t) void load(id, t);
      }}
      className={over ? "border-accent shadow-glow" : undefined}
      tools={
        a && (
          <span className="flex min-w-0 items-center gap-1.5 font-mono text-[11px] tabular-nums text-muted-foreground">
            {layer && (
              <span
                className="shrink-0 rounded-sm border border-border px-1 font-display text-[10px] uppercase tracking-wider"
                style={{ color }}
                {...hintProps({ label: `Set layer on deck ${id}`, value: layer.reason })}
              >
                {layer.part === "drop" ? "Triple drop" : `${KIND_LABEL[layer.kind]} · ${layer.part === "vocal" ? "Vocal" : "Riff"}`}
              </span>
            )}
            <span className="truncate">
            <span ref={bpmRef} className="text-foreground">{(a.bpm * view.rate).toFixed(2)}</span> BPM
            {a.change && switchesTempo(a) && <span {...hintProps({ label: "This song changes tempo", value: `${a.bpm.toFixed(0)} BPM, then ${(60 / a.change.beat).toFixed(0)} from bar ${a.change.bar}` })}> ({a.bpm.toFixed(0)}→{(60 / a.change.beat).toFixed(0)})</span>}
            {Math.abs(pct) > 0.005 && <span className={pct > 0 ? "text-[var(--warm)]" : "text-[var(--cyan)]"}> {pct > 0 ? "+" : ""}{pct.toFixed(2)}%</span>}
            {" · "}
            <span className="text-[var(--cyan)]">{a.camelot}</span> {a.key}
            {a.gridConf < 2 && <span className="text-[var(--warm)]" {...hintProps({ label: "Unsteady beat grid", value: `confidence ${a.gridConf.toFixed(1)}: beatmatching may drift` })}> · grid?</span>}
            </span>
          </span>
        )
      }
      bodyClassName="flex flex-col gap-1.5 p-1.5"
    >
      <div className="flex items-center gap-2">
        <div className="flex gap-1">
          <Button size="xs" variant={view.playing ? "accent" : "secondary"} className="w-14" disabled={!a} onClick={() => void togglePlay(id)} {...hintProps({ label: view.playing ? `Pause deck ${id}` : `Play deck ${id}`, keys: KEYS[id].play })}>
            {view.playing ? "Pause" : "Play"}
          </Button>
          <Button size="xs" variant="secondary" disabled={!a} onClick={() => cue(id)} {...hintProps({ label: `Cue deck ${id}`, value: "Back to the first bar with music", keys: KEYS[id].cue })}>
            Cue
          </Button>
          <Button size="xs" variant="secondary" disabled={!a} onClick={() => sync(id)} {...hintProps({ label: `Sync deck ${id}`, value: id === "A" || id === "B" ? "Match tempo and land on the other main deck's next downbeat" : "Match tempo to the playing main deck (A or B) and land on its next downbeat", keys: KEYS[id].sync })}>
            Sync
          </Button>
        </div>
        <div className="min-w-0 flex-1 truncate">
          {view.trackId ? (
            <>
              <span className="font-medium text-foreground">{view.title}</span>
              <span className="text-muted-foreground"> · {view.artist}</span>
            </>
          ) : (
            <span className="text-[var(--ink-faint)]">{id === "A" ? "Drop a track here, or double-click one in the browser" : `Drop a track here, or right-click one in the browser → deck ${id}`}</span>
          )}
        </div>
        <span ref={readout} className="font-mono text-[11px] tabular-nums text-muted-foreground" />
      </div>
      {/* In a short window the waveforms win: C/D lose their pads first, then every deck its cue row (keys 1-8 still work). */}
      <div className={half ? "[@media(max-height:1080px)]:hidden" : "[@media(max-height:780px)]:hidden"}>
        <PerformRow deck={deck} color={color} enabled={!!a} compact={half} />
      </div>
      {!layer && (
        <div className={half ? "[@media(max-height:1080px)]:hidden" : "[@media(max-height:980px)]:hidden"}>
          <HotCueRow id={id} deck={deck} color={color} cues={cues} setMine={setMine} compact={half} />
        </div>
      )}
      <div className="relative min-h-0 flex-1">
        <DetailWave deck={deck} color={color} className="h-full" />
        {view.loading && <Overlay>Analysing and decoding…</Overlay>}
        {view.error && <Overlay tone="error">{view.error}</Overlay>}
      </div>
      {layer ? (
        <LoopWave deck={deck} color={color} className="h-6" />
      ) : (
        <OverviewWave deck={deck} color={color} className="h-6" cues={cues} onSeek={(pos) => seekInPhase(deck, pos)} />
      )}
    </Panel>
  );
}

/** False (with a hint) while a set's transition is running on this deck: a jump would tear its timing apart. */
function guarded(deck: Deck): boolean {
  if (!getConductor()?.inTransition(deck)) return true;
  useHintStore.getState().set({ label: "Mid-transition", value: "Press N to finish the transition now, then jump" });
  return false;
}

/**
 * Jump to a bar without losing the beat: on the next beat, landing at the
 * same place in the bar, so the other deck and any loop deck riding this
 * one stay in phase (an instant seek put the set off-beat until the next track).
 */
function seekInPhase(deck: Deck, pos: number) {
  if (!guarded(deck)) return;
  const g = deck.grid;
  if (!g || !deck.playing) return deck.seek(pos);
  const at = deck.nextBeat(1, getEngine().ctx.currentTime + 0.03);
  const b = deck.bar(at);
  deck.seek(posOfBar(g, Math.max(0, Math.round(barOfPos(g, pos))) + (b - Math.floor(b))), at);
}

const LOOPS: [string, number][] = [["½", 0.5], ["1", 1], ["2", 2], ["4", 4], ["8", 8], ["16", 16]];

/**
 * Performance controls, as on a CDJ/Mixxx deck: beat loops, beat jumps and
 * the turntable moves. Everything quantises to the next beat, so a hand
 * move lands like a planned one. Loops are native buffer loops on the grid,
 * so a looped deck stays locked to the other one.
 */
function PerformRow({ deck, color, enabled, compact }: { deck: Deck; color: string; enabled: boolean; compact?: boolean }) {
  const [loop, setLoop] = React.useState<number | null>(null);
  React.useEffect(
    () =>
      onFrame(() => {
        const b = deck.loop?.beats ?? null;
        setLoop((p) => (p === b ? p : b));
      }),
    [deck],
  );
  const busy = (msg: string) => useHintStore.getState().set({ label: msg, value: "Wait for the current move to finish" });
  const move = (id: string, beats: number, jumpTo?: number) => {
    if (!deck.playing) return useHintStore.getState().set({ label: "Play the deck first" });
    const eng = getEngine();
    const at = deck.nextBeat(1, eng.ctx.currentTime + 0.03);
    if (!fire({ ctx: eng.ctx, master: eng.fxBus }, id, { deck, at, beats, ...(jumpTo !== undefined ? { jumpTo } : {}) })) busy("Deck busy");
  };
  // "Pull up": back to the build before the last drop, so the drop comes round again.
  const rewind = () => {
    const a = deck.track?.analysis;
    if (!a) return;
    const bar = Math.floor(deck.bar());
    const drop = [...a.drops].reverse().find((d) => d <= bar - 2);
    move("rewind:8", 8, drop !== undefined ? Math.max(a.startBar, drop - 8) : Math.max(a.startBar, bar - 16));
  };
  // Half-width lanes (C/D) drop the row labels and tighten the pads to keep one row.
  const pad = cn("h-6 rounded-[2px] border font-mono text-[10px] tracking-wide transition-colors duration-100 disabled:opacity-30 active:translate-y-px", compact ? "px-1" : "px-1.5");
  const label = cn("font-display text-[10px] uppercase tracking-wider text-[var(--ink-faint)]", compact && "sr-only");
  return (
    <div className={cn("flex items-center", compact ? "gap-1" : "flex-wrap gap-1.5")} role="group" aria-label={`Deck ${deck.id} performance`}>
      <span className={label}>Loop</span>
      <div className="flex gap-0.5">
        {LOOPS.map(([label, beats]) => {
          const on = loop === beats;
          return (
            <button
              key={label}
              type="button"
              disabled={!enabled}
              aria-pressed={on}
              onClick={() => (deck.setLoop(on ? null : beats) ? undefined : busy(on ? "Can't exit now" : "Can't loop now"))}
              {...hintProps({ label: on ? `Release the ${label}-beat loop` : `Loop ${label} beat${beats === 1 ? "" : "s"}`, value: "Starts on the next beat; locked to the grid" })}
              className={cn(pad, compact ? "min-w-6" : "min-w-7", on ? "border-transparent text-background" : "border-border bg-secondary text-foreground hover:border-[var(--ink-faint)]")}
              style={on ? { background: color } : undefined}
            >
              {label}
            </button>
          );
        })}
      </div>
      <span className={cn(label, "ml-1")}>Jump</span>
      <div className="flex gap-0.5">
        <button type="button" disabled={!enabled} onClick={() => guarded(deck) && deck.beatJump(-4)} className={cn(pad, "border-border bg-secondary")} {...hintProps({ label: "Jump back 4 bars", value: "On the next beat, in phase" })}>
          −4
        </button>
        <button type="button" disabled={!enabled} onClick={() => guarded(deck) && deck.beatJump(4)} className={cn(pad, "border-border bg-secondary")} {...hintProps({ label: "Jump ahead 4 bars", value: "On the next beat, in phase" })}>
          +4
        </button>
      </div>
      <div className="ml-auto flex gap-0.5">
        <button type="button" disabled={!enabled} onClick={rewind} className={cn(pad, "border-accent/60 bg-accent/15 text-accent hover:bg-accent/25")} {...hintProps({ label: "Rewind (pull up!)", value: "Wheels the track back and drops in again at the build before the last drop" })}>
          REWIND
        </button>
        <button type="button" disabled={!enabled} onClick={() => move("backspin:2", 2)} className={cn(pad, "border-border bg-secondary")} {...hintProps({ label: "Backspin", value: "Spins back 2 beats, then plays on in place" })}>
          SPIN
        </button>
        <button type="button" disabled={!enabled} onClick={() => move("tape_stop:2", 2)} className={cn(pad, "border-border bg-secondary")} {...hintProps({ label: "Brake", value: "Turntable power-down over 2 beats, then plays on in place" })}>
          BRAKE
        </button>
        <button type="button" disabled={!enabled} onClick={() => move("echo:1/2", 4)} className={cn(pad, "border-border bg-secondary")} {...hintProps({ label: "Echo throw", value: "Half-beat echo on the last beat of the phrase" })}>
          ECHO
        </button>
      </div>
    </div>
  );
}

type MyCue = { slot: number; pos: number; label: string };
/** Hit a deck's hot cue from the keyboard (registered by each lane). */
export const cueTriggers: Partial<Record<AnyDeckId, (slot: number) => void>> = {};

/** A track's cues: automatic ones from its analysis, yours (saved per track) on top. */
function useDeckCues(trackId: string | null, analysis: Analysis | null) {
  const [mine, setMineState] = React.useState<MyCue[]>([]);
  React.useEffect(() => {
    setMineState([]);
    if (!trackId) return;
    let live = true;
    api.cuesGet(trackId).then((c) => live && setMineState(c)).catch(() => {});
    return () => {
      live = false;
    };
  }, [trackId]);
  const cues = React.useMemo(() => (analysis ? mergeCues(autoCues(analysis), mine) : []), [analysis, mine]);
  const setMine = React.useCallback(
    (next: MyCue[]) => {
      setMineState(next);
      if (trackId) void api.cuesSet(trackId, next).catch((e) => useHintStore.getState().set({ label: "Couldn't save the cue", value: String(e) }));
    },
    [trackId],
  );
  return { cues, mine, setMine: (f: (m: MyCue[]) => MyCue[]) => setMine(f(mine)) };
}

/**
 * Eight hot cues, as on a CDJ: the analysis fills them (start, drops,
 * breaks, outro: outlined pads), yours override them (filled pads). Hit one
 * to jump on the next beat, in phase; an empty pad saves a cue at the
 * playhead; Shift-click saves over a pad; right-click clears yours.
 */
function HotCueRow({ id, deck, color, cues, setMine, compact }: { id: AnyDeckId; deck: Deck; color: string; cues: Cue[]; setMine: (f: (m: MyCue[]) => MyCue[]) => void; compact: boolean }) {
  const enabled = !!deck.track;
  const save = (slot: number) => {
    const tr = deck.track;
    if (!tr) return;
    const pos = snapToBeat(tr.analysis, deck.position(deck.heardTime()));
    const label = `Cue ${slot + 1}`;
    setMine((m) => [...m.filter((c) => c.slot !== slot), { slot, pos, label }]);
    useHintStore.getState().set({ label: `Cue ${slot + 1} saved on deck ${id}`, value: `bar ${Math.floor(barOfPos(deck.grid!, pos))}` });
  };
  const hit = (slot: number, shift = false) => {
    const c = cues.find((x) => x.slot === slot);
    if (!c || shift) return save(slot);
    if (!guarded(deck)) return;
    jumpToCue(deck, c.pos);
  };
  React.useEffect(() => {
    cueTriggers[id] = (slot) => hit(slot);
    return () => {
      delete cueTriggers[id];
    };
  });
  const pad = "h-5 min-w-0 flex-1 truncate rounded-[2px] border px-1 text-left font-mono text-[9.5px] tracking-wide transition-colors duration-100 disabled:opacity-30 active:translate-y-px";
  return (
    <div className="flex gap-0.5" role="group" aria-label={`Deck ${id} hot cues`}>
      {Array.from({ length: CUE_SLOTS }, (_, slot) => {
        const c = cues.find((x) => x.slot === slot);
        const key = id === "A" ? `${slot + 1}` : id === "B" ? `Shift+${slot + 1}` : undefined;
        return (
          <button
            key={slot}
            type="button"
            disabled={!enabled}
            onClick={(e) => hit(slot, e.shiftKey)}
            onContextMenu={(e) => {
              if (c && !c.auto) {
                e.preventDefault();
                setMine((m) => m.filter((x) => x.slot !== slot));
              }
            }}
            {...hintProps({
              label: c ? `${c.label} (cue ${slot + 1})` : `Cue ${slot + 1}: empty`,
              value: c
                ? `${c.auto ? "Placed from the analysis" : "Yours"} · bar ${Math.floor(barOfPos(deck.grid ?? { beat: 1, downbeat0: 0 }, c.pos))}. Jumps on the next beat, in phase.${c.auto ? " Shift-click to save over it." : " Right-click to clear."}`
                : "Click to save a cue at the playhead (snapped to the beat)",
              ...(key ? { keys: key } : {}),
            })}
            className={cn(pad, c ? (c.auto ? "border-[var(--ink-faint)] bg-transparent text-foreground" : "border-transparent text-background") : "border-dashed border-border bg-transparent text-[var(--ink-faint)]")}
            style={c && !c.auto ? { background: color } : c ? { borderColor: color } : undefined}
          >
            <span className="opacity-70">{slot + 1}</span>
            {!compact && c && <span> {c.label}</span>}
          </button>
        );
      })}
    </div>
  );
}

function Overlay({ children, tone }: { children: React.ReactNode; tone?: "error" }) {
  return (
    <div role={tone === "error" ? "alert" : "status"} className="absolute inset-0 flex items-center justify-center rounded-sm bg-background/70 text-[12px]">
      <span className={tone === "error" ? "text-destructive" : "text-muted-foreground"}>{children}</span>
    </div>
  );
}

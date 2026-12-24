import * as React from "react";
import { type AnyDeckId, autoCues, barOfPos, CUE_SLOTS, type Cue, type Deck, fire, jumpToCue, mergeCues, snapToBeat } from "@selecta/engine";
import type { Analysis } from "@selecta/protocol";
import { Fader } from "@/components/studio/fader";
import { Platter } from "@/components/studio/platter";
import { OverviewWave } from "@/components/studio/waveform";
import { api } from "@/lib/api";
import { useCover } from "@/lib/covers";
import { cueTriggers, DECK_COLOR, DECK_KEYS, guarded, seekInPhase } from "@/lib/decks";
import { onFrame } from "@/lib/frame";
import { hintProps, useHintStore } from "@/lib/hint";
import { useSet } from "@/lib/set-store";
import { getEngine, TEMPO_RANGE, useApp } from "@/lib/store";
import { cn } from "@/lib/utils";

/**
 * One side of the booth. Like a 4-deck controller, each side plays two decks:
 * A or C on the left, B or D on the right, a tap apart. The platter sits on
 * the outside, the pads next to the mixer.
 */
export function DeckPod({ side }: { side: "left" | "right" }) {
  const ids: [AnyDeckId, AnyDeckId] = side === "left" ? ["A", "C"] : ["B", "D"];
  const [id, setId] = React.useState<AnyDeckId>(ids[0]);
  const [over, setOver] = React.useState(false);
  const view = useApp((s) => s.decks[id]);
  const cover = useCover(view.trackId);
  const layer = useSet((s) => (id === "C" || id === "D" ? s.layers[id]?.layer : undefined));
  const deck = getEngine().all[id];
  const color = DECK_COLOR[id];
  const { cues, setMine } = useDeckCues(view.trackId, view.analysis);
  return (
    <section
      aria-label={`Deck ${id}`}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("application/x-selecta-track")) {
          e.preventDefault();
          setOver(true);
        }
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        setOver(false);
        const t = useApp.getState().tracks.find((x) => x.id === e.dataTransfer.getData("application/x-selecta-track"));
        if (t) void useApp.getState().load(id, t);
      }}
      className={cn("flex min-h-0 min-w-0 flex-col gap-2 overflow-hidden rounded-lg border bg-card p-2 [contain:layout_paint] will-change-transform", over ? "border-accent" : "border-border")}
    >
      <header className={cn("flex h-7 shrink-0 items-center gap-2", side === "right" && "flex-row-reverse")}>
        <div className="flex shrink-0 overflow-hidden rounded-md border border-border" role="radiogroup" aria-label={`${side} side deck`}>
          {ids.map((x) => (
            <LayerTab key={x} id={x} on={x === id} onPick={() => setId(x)} />
          ))}
        </div>
        <p className={cn("min-w-0 flex-1 truncate", side === "right" && "text-right")}>
          {view.trackId ? (
            <>
              <span className="text-[13px] font-semibold text-foreground">{view.title}</span> <span className="text-muted-foreground">{view.artist}</span>
            </>
          ) : (
            <span className="text-[var(--ink-faint)]">Drop a song here</span>
          )}
        </p>
        <Tempo deck={deck} enabled={!!view.analysis} native={view.analysis?.bpm} />
      </header>
      <div className={cn("flex min-h-0 flex-1 gap-2", side === "right" && "flex-row-reverse")}>
        <div className="hidden aspect-square h-full max-h-[184px] shrink-0 self-center min-[1360px]:block">
          <Platter deck={deck} color={color} cover={cover} playing={view.playing} enabled={!!view.analysis} onToggle={() => void useApp.getState().togglePlay(id)} />
        </div>
        <TempoFader id={id} deck={deck} color={color} enabled={!!view.analysis} />
        <div className="flex min-w-0 flex-1 flex-col justify-between gap-1.5">
          <OverviewWave deck={deck} color={color} className="h-7 shrink-0" cues={cues} onSeek={(pos) => seekInPhase(deck, pos)} />
          <Transport id={id} deck={deck} color={color} enabled={!!view.analysis} playing={view.playing} />
          <HotCues key={id} id={id} deck={deck} color={color} cues={cues} setMine={setMine} locked={!!layer} />
          <Moves deck={deck} color={color} enabled={!!view.analysis} />
        </div>
      </div>
    </section>
  );
}

/** A deck's tab: lit while it plays, so a loop on the hidden deck still shows. */
function LayerTab({ id, on, onPick }: { id: AnyDeckId; on: boolean; onPick: () => void }) {
  const playing = useApp((s) => s.decks[id].playing);
  const c = DECK_COLOR[id];
  return (
    <button
      type="button"
      role="radio"
      aria-checked={on}
      onClick={onPick}
      className={cn("relative h-6 w-9 font-display text-[16px] font-semibold leading-none", on ? "text-background" : "bg-secondary")}
      style={on ? { background: c } : { color: c }}
      {...hintProps({ label: `Deck ${id}`, value: `${on ? "Shown here" : "Show it here"}${playing ? " · playing" : ""}` })}
    >
      {id}
      {playing && !on && <span aria-hidden className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full" style={{ background: c }} />}
    </button>
  );
}

/** Heard tempo, and how far it is from the song's own. */
function Tempo({ deck, enabled, native }: { deck: Deck; enabled: boolean; native: number | undefined }) {
  const [t, setT] = React.useState({ bpm: 0, pct: 0 });
  React.useEffect(
    () =>
      onFrame(() => {
        if (!deck.track) return;
        const n = { bpm: Math.round(deck.bpm * 10) / 10, pct: Math.round((deck.rate - 1) * 1000) / 10 };
        setT((p) => (p.bpm === n.bpm && p.pct === n.pct ? p : n));
      }),
    [deck],
  );
  if (!enabled) return null;
  return (
    <span className="flex shrink-0 items-baseline gap-1.5 font-mono tabular-nums" {...hintProps({ label: "Tempo", value: `${t.bpm.toFixed(1)} BPM; the song's own is ${native?.toFixed(1)}` })}>
      <span className="text-[17px] leading-none text-foreground">{t.bpm.toFixed(1)}</span>
      <span className="text-[10px] text-muted-foreground">{t.pct ? `${t.pct > 0 ? "+" : ""}${t.pct.toFixed(1)}%` : "BPM"}</span>
    </span>
  );
}

const ownTempo = (v: number) => Math.abs(v - 1) < 0.0015;

/**
 * The tempo fader: up is faster, a double click is the song's own tempo. While
 * a set plays it follows what the set does: its moves are timed on that tempo.
 */
function TempoFader({ id, deck, color, enabled }: { id: AnyDeckId; deck: Deck; color: string; enabled: boolean }) {
  const setPlaying = useSet((s) => s.playing);
  const live = React.useCallback(() => deck.rate, [deck]);
  return (
    <div className={cn("flex w-6 shrink-0 flex-col items-center gap-1", !enabled && "pointer-events-none opacity-35")}>
      <Fader
        className="min-h-0 w-6 flex-1"
        color={color}
        label={`Deck ${id} tempo`}
        min={1 - TEMPO_RANGE}
        max={1 + TEMPO_RANGE}
        defaultValue={1}
        value={deck.rate}
        live={live}
        onChange={(v) => enabled && !setPlaying && useApp.getState().setTempo(id, ownTempo(v) ? 1 : v)}
        format={(v) => (setPlaying ? "The set rides it. Stop the set to take over" : ownTempo(v) ? "The song's own" : `${v > 1 ? "+" : "−"}${(Math.abs(v - 1) * 100).toFixed(1)}%`)}
      />
      <span className="text-[10px] leading-none text-muted-foreground">Tempo</span>
    </div>
  );
}

const key = "h-7 min-w-0 rounded-md border border-border bg-secondary px-1 text-[11px] font-medium text-foreground hover:border-[var(--ink-faint)] disabled:pointer-events-none disabled:opacity-35 active:translate-y-px";
const LOOPS: [string, number][] = [["½", 0.5], ["1", 1], ["2", 2], ["4", 4], ["8", 8], ["16", 16]];
const busy = (msg: string) => useHintStore.getState().set({ label: msg, value: "Wait for the current move to finish" });

/** Play, cue and sync, then beat loops. Loops start on the next beat and stay locked to the grid. */
function Transport({ id, deck, color, enabled, playing }: { id: AnyDeckId; deck: Deck; color: string; enabled: boolean; playing: boolean }) {
  const { togglePlay, cue, sync } = useApp.getState();
  const [loop, setLoop] = React.useState<number | null>(null);
  React.useEffect(
    () =>
      onFrame(() => {
        const b = deck.loop?.beats ?? null;
        setLoop((p) => (p === b ? p : b));
      }),
    [deck],
  );
  return (
    <div className="grid shrink-0 grid-cols-[1.5fr_1fr_1fr_3fr] gap-1">
      <button type="button" disabled={!enabled} onClick={() => void togglePlay(id)} className={cn(key, "font-semibold", playing && "border-transparent text-background")} style={playing ? { background: color } : undefined} {...hintProps({ label: playing ? `Pause deck ${id}` : `Play deck ${id}`, keys: DECK_KEYS[id].play })}>
        {playing ? "Pause" : "Play"}
      </button>
      <button type="button" disabled={!enabled} onClick={() => cue(id)} className={key} {...hintProps({ label: `Cue deck ${id}`, value: "Back to the first bar with music", keys: DECK_KEYS[id].cue })}>
        Cue
      </button>
      <button type="button" disabled={!enabled} onClick={() => sync(id)} className={key} {...hintProps({ label: `Sync deck ${id}`, value: id === "A" || id === "B" ? "Match tempo and land on the other main deck's next downbeat" : "Match tempo to the playing main deck (A or B) and land on its next downbeat", keys: DECK_KEYS[id].sync })}>
        Sync
      </button>
      <div className="grid grid-cols-6 gap-0.5" role="group" aria-label={`Deck ${id} loops`}>
        {LOOPS.map(([label, beats]) => {
          const on = loop === beats;
          return (
            <button
              key={label}
              type="button"
              disabled={!enabled}
              aria-pressed={on}
              onClick={() => (deck.setLoop(on ? null : beats) ? undefined : busy(on ? "Can't exit now" : "Can't loop now"))}
              className={cn(key, "px-0 font-mono", on && "border-transparent text-background")}
              style={on ? { background: color } : undefined}
              {...hintProps({ label: on ? `Release the ${label}-beat loop` : `Loop ${label} beat${beats === 1 ? "" : "s"}`, value: "Starts on the next beat; locked to the grid" })}
            >
              {label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

type MyCue = { slot: number; pos: number; label: string };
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
function HotCues({ id, deck, color, cues, setMine, locked }: { id: AnyDeckId; deck: Deck; color: string; cues: Cue[]; setMine: (f: (m: MyCue[]) => MyCue[]) => void; locked: boolean }) {
  const enabled = !!deck.track && !locked;
  const save = (slot: number) => {
    const tr = deck.track;
    if (!tr) return;
    const pos = snapToBeat(tr.analysis, deck.position(deck.heardTime()));
    const label = `Cue ${slot + 1}`;
    setMine((m) => [...m.filter((c) => c.slot !== slot), { slot, pos, label }]);
    useHintStore.getState().set({ label: `Cue ${slot + 1} saved on deck ${id}`, value: `bar ${Math.floor(barOfPos(deck.grid!, pos)) + 1}` });
  };
  const hit = (slot: number, shift = false) => {
    if (locked) return;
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
  return (
    <div className="grid min-h-0 flex-1 grid-cols-4 grid-rows-2 gap-1" role="group" aria-label={`Deck ${id} hot cues`}>
      {Array.from({ length: CUE_SLOTS }, (_, slot) => {
        const c = cues.find((x) => x.slot === slot);
        const k = id === "A" ? `${slot + 1}` : id === "B" ? `Shift+${slot + 1}` : undefined;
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
                ? `${c.auto ? "Placed from the analysis" : "Yours"} · bar ${Math.floor(barOfPos(deck.grid ?? { beat: 1, downbeat0: 0 }, c.pos)) + 1}. Jumps on the next beat, in phase.${c.auto ? " Shift-click to save over it." : " Right-click to clear."}`
                : "Click to save a cue at the playhead (snapped to the beat)",
              ...(k ? { keys: k } : {}),
            })}
            className={cn(
              "flex min-h-[26px] min-w-0 items-center gap-1 truncate rounded-md border px-1 text-left text-[11px] font-medium disabled:opacity-35 active:translate-y-px",
              c ? (c.auto ? "text-foreground" : "border-transparent text-background") : "border-dashed border-border text-[var(--ink-faint)]",
            )}
            style={c ? (c.auto ? { borderColor: `color-mix(in srgb, ${color} 55%, transparent)`, background: `color-mix(in srgb, ${color} 14%, transparent)` } : { background: color }) : undefined}
          >
            <span className="font-mono text-[10px] opacity-70">{slot + 1}</span>
            <span className="truncate">{c?.label ?? ""}</span>
          </button>
        );
      })}
    </div>
  );
}

const STEMS = [
  ["vox", "Vocal", "Vocals"],
  ["music", "Music", "Music"],
  ["drums", "Drums", "Drums"],
] as const;

/**
 * Stem mutes and the turntable moves. The stems read the engine's real gains,
 * so they also light up and go out when a set's mashups and drum swaps move them.
 */
function Moves({ deck, color, enabled }: { deck: Deck; color: string; enabled: boolean }) {
  const [st, setSt] = React.useState({ has: false, drumsToo: false, vox: true, music: true, drums: true });
  React.useEffect(
    () =>
      onFrame(() => {
        const n = { has: deck.hasStems, drumsToo: deck.hasDrums, vox: deck.stemLevel("vox") > 0.5, music: deck.hearsPart("music"), drums: deck.hearsPart("drums") };
        setSt((p) => ((Object.keys(n) as (keyof typeof n)[]).every((k) => p[k] === n[k]) ? p : n));
      }),
    [deck],
  );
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
  return (
    <div className="flex shrink-0 flex-col gap-1" role="group" aria-label={`Deck ${deck.id} stems and moves`}>
      <div className="grid grid-cols-[repeat(3,1.3fr)_repeat(2,1fr)] gap-1">
      {STEMS.map(([stem, label, name]) => {
        const has = enabled && (stem === "drums" ? st.drumsToo : st.has);
        const on = st[stem];
        return (
          <button
            key={stem}
            type="button"
            aria-pressed={on}
            disabled={!has}
            onClick={() => (stem === "vox" ? deck.setStem(stem, on ? 0 : 1) : deck.setPart(stem, !on))}
            className={cn(key, "truncate")}
            style={has && on ? { borderColor: color, color } : has ? { opacity: 0.55, textDecoration: "line-through" } : undefined}
            {...hintProps({ label: `${name} of deck ${deck.id}`, value: !has ? "Not separated yet (Settings → Stems)" : on ? "Click to mute" : "Muted: click to bring it back" })}
          >
            {label}
          </button>
        );
      })}
      <button type="button" disabled={!enabled} onClick={() => guarded(deck) && deck.beatJump(-4)} className={cn(key, "font-mono")} {...hintProps({ label: "Jump back 4 bars", value: "On the next beat, in phase" })}>−4</button>
      <button type="button" disabled={!enabled} onClick={() => guarded(deck) && deck.beatJump(4)} className={cn(key, "font-mono")} {...hintProps({ label: "Jump ahead 4 bars", value: "On the next beat, in phase" })}>+4</button>
      </div>
      <div className="grid grid-cols-4 gap-1">
      <button type="button" disabled={!enabled} onClick={rewind} className={cn(key, "truncate")} {...hintProps({ label: "Rewind (pull up!)", value: "Wheels the track back and drops in again at the build before the last drop" })}>Pull up</button>
      <button type="button" disabled={!enabled} onClick={() => move("backspin:2", 2)} className={cn(key, "truncate")} {...hintProps({ label: "Backspin", value: "Spins back 2 beats, then plays on in place" })}>Spin</button>
      <button type="button" disabled={!enabled} onClick={() => move("tape_stop:2", 2)} className={cn(key, "truncate")} {...hintProps({ label: "Brake", value: "Turntable power-down over 2 beats, then plays on in place" })}>Brake</button>
      <button type="button" disabled={!enabled} onClick={() => move("echo:1/2", 4)} className={cn(key, "truncate")} {...hintProps({ label: "Echo throw", value: "Half-beat echo on the last beat of the phrase" })}>Echo</button>
      </div>
    </div>
  );
}

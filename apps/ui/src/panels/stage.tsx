import * as React from "react";
import type { DeckId } from "@selecta/engine";
import type { FxDef, LyricLine, SetPlan, SetTrack } from "@selecta/protocol";
import catalog from "@selecta/protocol/fx-catalog.json";
import { fit, resolveColor } from "@/components/studio/waveform";
import { onFrame, setText } from "@/lib/frame";
import { api } from "@/lib/api";
import { hintProps } from "@/lib/hint";
import { leadDeck } from "@/lib/now-playing";
import { getConductor, useSet } from "@/lib/set-store";
import { getEngine, useApp } from "@/lib/store";
import { DECK_COLOR } from "@/panels/deck-lane";

/** Bars in a phrase, for the phrase counter. */
const PHRASE = 8;

const MOVE_LABEL: Record<string, string> = {
  start: "Start",
  blend: "Blend",
  bassswap: "Bass swap",
  double_drop: "Double drop",
  filter: "Filter fade",
  echo_out: "Echo out",
  slam: "Slam",
  backspin: "Backspin",
  tape_stop: "Tape stop",
  rewind: "Rewind",
  loop_roll: "Loop roll",
  acapella_build: "Acapella build",
  bootleg: "Bootleg",
  mashup: "Mashup",
  trade: "Drop trade",
  chop_in: "Chop in",
  melt: "Melt",
  roll_in: "Roll in",
  vocal_out: "Vocal out",
  drum_swap: "Drum swap",
  switch_up: "Switch up",
};

const FX_LABEL = new Map((catalog as FxDef[]).map((f) => [f.id, f.label]));

/** "a bass swap", "an echo out". */
const withArticle = (w: string) => `${/^[aeiou]/.test(w) ? "an" : "a"} ${w}`;

const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(Math.max(0, s) % 60)).padStart(2, "0")}`;

/**
 * The plan the conductor is really performing (it moves cue points on skips
 * and holds), falling back to the one on screen.
 */
function livePlan(): SetPlan | null {
  return getConductor()?.plan ?? useSet.getState().plan;
}


/**
 * Stage view: the set as an audience-facing screen. What's playing, where in
 * the bar and phrase, the next move counting down, what comes next and the
 * last thing the director did. Everything that moves is written to the DOM by
 * the frame loop; React only renders when the track changes.
 */
export function StageView({ onClose }: { onClose: () => void }) {
  const playing = useSet((s) => s.playing);
  const index = useSet((s) => s.index);
  const lead = useSet((s) => s.leadDeck);
  const status = useApp((s) => s.status);
  const decks = useApp((s) => s.decks);

  // Outside a set, follow whichever deck is audible (as MPRIS does).
  const [manualLead, setManualLead] = React.useState<DeckId | null>(() => leadDeck());
  React.useEffect(() => {
    if (playing) return;
    return onFrame(() => {
      const id = leadDeck();
      setManualLead((p) => (p === id ? p : id));
    });
  }, [playing]);
  const id = playing ? lead : manualLead;
  const view = id ? decks[id] : null;

  const plan = playing ? livePlan() : null;
  const cur = plan?.tracks[index] ?? null;
  const next = plan?.tracks[index + 1] ?? null;

  const barRef = React.useRef<HTMLSpanElement>(null);
  const beatDots = React.useRef<HTMLDivElement>(null);
  const phraseDots = React.useRef<HTMLDivElement>(null);
  const timeRef = React.useRef<HTMLSpanElement>(null);
  const bpmRef = React.useRef<HTMLSpanElement>(null);
  const nextWhen = React.useRef<HTMLSpanElement>(null);
  const setClock = React.useRef<HTMLSpanElement>(null);
  const energy = React.useRef<HTMLCanvasElement>(null);

  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  React.useEffect(() => {
    if (!id) return;
    const deck = getEngine().decks[id];
    let lastBeat = -1;
    let lastPhrase = -1;
    return onFrame(() => {
      const a = deck.track?.analysis;
      if (!a) return;
      const t = deck.heardTime();
      const bar = deck.bar(t);
      const whole = Math.floor(bar);
      const beat = Math.floor((bar - whole) * 4);
      const pos = deck.position(t);
      setText(barRef.current, `${Math.max(0, whole + 1)}`);
      setText(timeRef.current, `${clock(pos)} / ${clock(deck.track!.buffer.duration)}`);
      setText(bpmRef.current, deck.bpm.toFixed(1));
      if (beat !== lastBeat && beatDots.current) {
        lastBeat = beat;
        [...beatDots.current.children].forEach((c, i) => c.toggleAttribute("data-on", i === beat));
      }
      const ph = ((whole % PHRASE) + PHRASE) % PHRASE;
      if (ph !== lastPhrase && phraseDots.current) {
        lastPhrase = ph;
        [...phraseDots.current.children].forEach((c, i) => c.toggleAttribute("data-on", i <= ph));
      }
      // The next move: bars to go, or how far through it we are.
      const p = livePlan();
      const k = useSet.getState().index;
      const nx = useSet.getState().playing ? p?.tracks[k + 1] : null;
      if (nextWhen.current) {
        if (!nx) setText(nextWhen.current, "");
        else {
          const to = nx.trans.fromBar - bar;
          const inMove = to <= 0 && to > -Math.max(1, nx.trans.len);
          setText(nextWhen.current, inMove ? "now" : to > 0 ? `in ${Math.ceil(to)} bar${Math.ceil(to) === 1 ? "" : "s"}` : "");
        }
      }
      if (setClock.current && p && useSet.getState().playing) {
        const done = p.tracks.slice(0, k).reduce((s, x) => s + x.estSec, 0) + pos / Math.max(0.5, deck.rate);
        setText(setClock.current, `${clock(done)} / ${clock(p.estTotalSec)}`);
      }
      drawEnergy(energy.current, a.barEnergy, a.drops, bar, DECK_COLOR[id]);
    });
  }, [id]);

  const color = id ? DECK_COLOR[id] : "var(--ink-faint)";
  const title = view?.title || "Nothing playing";
  const artist = view?.artist || (id ? "" : "Start a set or play a deck");

  return (
    <div role="dialog" aria-modal="true" aria-label="Stage view" className="fixed inset-0 z-50 flex flex-col bg-background text-foreground">
      <header className="flex h-11 shrink-0 items-center gap-3 border-b border-border bg-card px-4 shadow-ambient">
        <span className="font-display text-[15px] font-semibold uppercase tracking-[0.18em]">Selecta</span>
        <span className="font-display text-[12px] uppercase tracking-wider text-muted-foreground">{plan?.title ?? "Stage"}</span>
        {plan && (
          <span className="font-mono text-[13px] tabular-nums text-muted-foreground">
            Track {index + 1} / {plan.tracks.length} · <span ref={setClock} />
          </span>
        )}
        <button
          type="button"
          onClick={onClose}
          className="ml-auto h-8 rounded-sm border border-border bg-secondary px-3 font-display text-[11px] uppercase tracking-wider text-muted-foreground hover:text-foreground"
          {...hintProps({ label: "Back to the decks", keys: "Esc" })}
        >
          Close
        </button>
      </header>

      <main className="grid min-h-0 flex-1 grid-rows-[1fr_auto_auto] gap-6 p-8">
        <section className="flex min-h-0 flex-col justify-center gap-4">
          <div className="flex items-center gap-3">
            <span className="h-3 w-3 rounded-full" style={{ background: color }} />
            <span className="font-display text-[13px] uppercase tracking-[0.25em] text-muted-foreground">
              {id ? `Deck ${id}` : "Idle"}
              {cur ? (cur.trans.kind === "start" ? " · Opening track" : ` · Came in on ${withArticle((MOVE_LABEL[cur.trans.kind] ?? cur.trans.kind).toLowerCase())}`) : ""}
            </span>
          </div>
          <h1 className="truncate font-display text-7xl font-semibold leading-none" style={{ color }}>
            {title}
          </h1>
          <p className="truncate text-3xl text-muted-foreground">{artist}</p>
          {view?.analysis && (
            <div className="flex items-baseline gap-6 font-mono text-xl tabular-nums text-muted-foreground">
              <span>
                <span ref={bpmRef}>{view.analysis.bpm.toFixed(1)}</span> BPM
              </span>
              <span>{view.analysis.camelot}</span>
              <span ref={timeRef} />
            </div>
          )}
          {id && view?.trackId && <Lyrics deckId={id} trackId={view.trackId} />}
        </section>

        {id && view?.analysis && (
          <section className="grid grid-cols-[auto_1fr] items-center gap-8">
            <div className="flex flex-col gap-3">
              <div className="flex items-baseline gap-3">
                <span className="font-display text-[13px] uppercase tracking-[0.25em] text-muted-foreground">Bar</span>
                <span ref={barRef} className="w-24 font-mono text-5xl tabular-nums" />
              </div>
              <div ref={beatDots} className="flex gap-2" aria-hidden>
                {[0, 1, 2, 3].map((i) => (
                  <span key={i} className="h-4 w-8 rounded-sm bg-muted data-[on]:bg-[var(--warm)]" />
                ))}
              </div>
              <div ref={phraseDots} className="flex gap-1" aria-label={`${PHRASE}-bar phrase`}>
                {Array.from({ length: PHRASE }, (_, i) => (
                  <span key={i} className="h-1.5 w-3.5 rounded-sm bg-muted data-[on]:bg-[var(--violet)]" />
                ))}
              </div>
            </div>
            <canvas ref={energy} className="h-24 w-full" aria-label="Energy of this track, bar by bar; drops marked" />
          </section>
        )}

        <section className="grid grid-cols-2 gap-6 border-t border-border pt-6">
          <div className="min-w-0">
            <div className="font-display text-[13px] uppercase tracking-[0.25em] text-muted-foreground">Up next</div>
            {next ? (
              <>
                <div className="mt-2 flex items-baseline gap-3">
                  <span className="font-display text-2xl text-[var(--warm)]">{MOVE_LABEL[next.trans.kind] ?? next.trans.kind}</span>
                  <span ref={nextWhen} className="font-mono text-xl tabular-nums text-muted-foreground" />
                </div>
                <div className="mt-1 truncate text-2xl">{next.title}</div>
                <div className="truncate text-lg text-muted-foreground">
                  {next.artist} · {Math.round(next.bpm * next.rate)} BPM · {next.camelot}
                </div>
              </>
            ) : (
              <div className="mt-2 text-xl text-muted-foreground">{playing ? "Last track of the set" : "—"}</div>
            )}
          </div>
          <div className="min-w-0">
            <div className="font-display text-[13px] uppercase tracking-[0.25em] text-muted-foreground">Now</div>
            <div className="mt-2 line-clamp-3 text-xl text-muted-foreground">{status || "—"}</div>
            {cur && cur.fx.length > 0 && <UpcomingFx track={cur} deckId={id} />}
          </div>
        </section>
      </main>
    </div>
  );
}

/**
 * Synced lyrics: the line being sung large, the one before and after
 * faint. Timed on the deck's heard position, so they stay on the words at
 * any tempo and through the speaker delay.
 */
function Lyrics({ deckId, trackId }: { deckId: DeckId; trackId: string }) {
  const [lines, setLines] = React.useState<LyricLine[] | null>(null);
  const prev = React.useRef<HTMLDivElement>(null);
  const now = React.useRef<HTMLDivElement>(null);
  const after = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    let live = true;
    setLines(null);
    api.lyrics(trackId).then((l) => live && setLines(l?.length ? l : null), () => live && setLines(null));
    return () => {
      live = false;
    };
  }, [trackId]);
  React.useEffect(() => {
    if (!lines) return;
    const deck = getEngine().decks[deckId];
    let shown = -2;
    return onFrame(() => {
      const pos = deck.position(deck.heardTime());
      // Last line that has started (lines are sorted by time).
      let lo = 0;
      let hi = lines.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (lines[mid]!.t <= pos) lo = mid + 1;
        else hi = mid;
      }
      const i = lo - 1;
      if (i === shown) return;
      shown = i;
      setText(prev.current, lines[i - 1]?.text ?? "");
      setText(now.current, i >= 0 ? lines[i]!.text || "♪" : "");
      setText(after.current, lines[i + 1]?.text ?? "");
    });
  }, [lines, deckId]);
  if (!lines) return null;
  return (
    <div className="mt-6 flex flex-col gap-2" aria-live="off">
      <div ref={prev} className="min-h-[1.5em] truncate text-2xl text-[var(--ink-faint)]" />
      <div ref={now} className="min-h-[1.25em] truncate font-display text-5xl font-semibold" />
      <div ref={after} className="min-h-[1.5em] truncate text-2xl text-muted-foreground" />
    </div>
  );
}

/** The director's next effect on this track, counting down. */
function UpcomingFx({ track, deckId }: { track: SetTrack; deckId: DeckId | null }) {
  const ref = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    if (!deckId) return;
    const deck = getEngine().decks[deckId];
    return onFrame(() => {
      if (!ref.current || !deck.track) return;
      const bar = deck.bar(deck.heardTime());
      const cue = track.fx.find((c) => c.bar + c.beats / 4 > bar);
      if (!cue) {
        setText(ref.current, "");
        return;
      }
      const to = cue.bar - bar;
      const name = FX_LABEL.get(cue.fx) ?? cue.fx;
      setText(ref.current, to > 0 ? `Next FX: ${name} in ${Math.ceil(to)} bar${Math.ceil(to) === 1 ? "" : "s"}` : `FX: ${name}`);
    });
  }, [track, deckId]);
  return <div ref={ref} className="mt-2 font-mono text-[15px] text-[var(--violet)]" />;
}

/** Bar energy as columns, drops in the accent, the played part solid, a playhead. */
function drawEnergy(cv: HTMLCanvasElement | null, e: number[], drops: number[], bar: number, deckColor: string) {
  if (!cv || !e.length) return;
  const { w, h } = fit(cv);
  const ctx = cv.getContext("2d");
  if (!ctx) return;
  // Redrawn when the playhead crosses a pixel, or once a second (a theme switch).
  const now = `${e.length}|${drops.length}|${Math.round((bar / e.length) * w)}|${w}|${h}|${deckColor}|${Math.floor(performance.now() / 1000)}`;
  if (cv.dataset.drawn === now) return;
  cv.dataset.drawn = now;
  const css = getComputedStyle(cv);
  const col = resolveColor(css, deckColor);
  const faint = css.getPropertyValue("--rule").trim();
  const warm = css.getPropertyValue("--warm").trim();
  ctx.clearRect(0, 0, w, h);
  const bw = w / e.length;
  const dropSet = new Set(drops);
  for (let i = 0; i < e.length; i++) {
    const v = Math.max(0.04, Math.min(1, e[i]!));
    ctx.fillStyle = i < bar ? col : faint;
    ctx.globalAlpha = i < bar ? 0.85 : 1;
    ctx.fillRect(i * bw, h - v * h, Math.max(1, bw - 1), v * h);
    if (dropSet.has(i)) {
      ctx.globalAlpha = 1;
      ctx.fillStyle = warm;
      ctx.fillRect(i * bw, 0, Math.max(2, bw * 0.4), h);
    }
  }
  ctx.globalAlpha = 1;
  ctx.fillStyle = css.getPropertyValue("--ink").trim();
  ctx.fillRect(Math.min(w - 2, Math.max(0, bar * bw)), 0, 2, h);
}

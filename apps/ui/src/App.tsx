import * as React from "react";
import { HintBar } from "@/components/studio/hint-bar";
import { inTauri } from "@/lib/api";
import { onFrame } from "@/lib/frame";
import { startNowPlaying } from "@/lib/now-playing";
import { getEngine, useApp } from "@/lib/store";
import { Browser } from "@/panels/browser";
import { cueTriggers, DECK_KEYS, DeckLane } from "@/panels/deck-lane";
import { DECK_IDS } from "@selecta/engine";
import { Mixer } from "@/panels/mixer";
import { SetPanel } from "@/panels/set-panel";
import { FxPad } from "@/panels/fx-pad";
import { useSet } from "@/lib/set-store";
import { useLayout } from "@/lib/layout";
import { hintProps } from "@/lib/hint";
import { StageView } from "@/panels/stage";
import { Toolbar } from "@/panels/toolbar";

/**
 * One workspace, no pages (FL principle): browser left, deck lanes centre,
 * mixer right, every panel visible at once. Keyboard-first: each deck's
 * transport has a key, shown in the hint bar when you point at it.
 */
export function App() {
  React.useEffect(() => {
    const eng = getEngine();
    const stop = onFrame((now, dt) => {
      eng.tickMeters(now, dt);
      useApp.getState().syncPlaying();
    });
    if (inTauri()) {
      // Every launch: new files show up, and songs analysed by an older version
      // are re-analysed in the background (their old grid stays until then).
      // Without this an update's beat-grid fixes only arrived on a manual Rescan.
      useApp.getState().refreshLibrary().then(() => useApp.getState().scan()).catch((e) => useApp.getState().setStatus(String(e)));
    } else {
      useApp.getState().setStatus("UI-only mode: start the full app with `npm run dev` to load your library.");
    }
    const stopNowPlaying = startNowPlaying();
    return () => {
      stop();
      stopNowPlaying();
    };
  }, []);

  React.useEffect(() => {
    // One keyboard column per deck: play on the top row, cue below, sync below that.
    const keys: Record<string, () => void> = {
      n: () => useSet.getState().skip(),
      l: () => useLayout.getState().toggleLibrary(),
      p: () => useLayout.getState().toggleStage(),
    };
    for (const id of DECK_IDS) {
      const k = DECK_KEYS[id];
      keys[k.play.toLowerCase()] = () => void useApp.getState().togglePlay(id);
      keys[k.cue.toLowerCase()] = () => useApp.getState().cue(id);
      keys[k.sync.toLowerCase()] = () => useApp.getState().sync(id);
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.ctrlKey || e.metaKey || e.altKey) return;
      // Hot cues: 1-8 on deck A, Shift+1-8 on deck B (by key position, so Shift's symbols don't matter).
      const digit = /^Digit([1-8])$/.exec(e.code);
      if (digit) {
        e.preventDefault();
        cueTriggers[e.shiftKey ? "B" : "A"]?.(Number(digit[1]) - 1);
        return;
      }
      const f = keys[e.key.toLowerCase()];
      if (f) {
        e.preventDefault();
        f();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const libraryOpen = useLayout((s) => s.libraryOpen);
  const stageOpen = useLayout((s) => s.stageOpen);
  return (
    <div className="flex h-full flex-col">
      {stageOpen && <StageView onClose={() => useLayout.getState().toggleStage()} />}
      <Toolbar />
      <HintBar />
      <main className={`grid min-h-0 flex-1 gap-1.5 p-1.5 ${libraryOpen ? "grid-cols-[minmax(240px,300px)_1fr_auto]" : "grid-cols-[1.75rem_1fr_auto]"}`}>
        {libraryOpen ? (
          <Browser />
        ) : (
          <button
            type="button"
            onClick={() => useLayout.getState().toggleLibrary()}
            className="flex items-center justify-center rounded-sm border border-border bg-[var(--glass)] text-muted-foreground hover:text-foreground"
            {...hintProps({ label: "Show the library", keys: "L" })}
          >
            <span className="font-display text-[11px] uppercase tracking-[0.25em] [writing-mode:vertical-rl]">Library ▸</span>
          </button>
        )}
        {/* A and B carry the set, full width so their beat grids line up; C and D side by side below. */}
        <div className="grid min-h-0 grid-rows-[auto_minmax(130px,1.1fr)_minmax(130px,1.1fr)_minmax(180px,1fr)_auto] [@media(max-height:1080px)]:grid-rows-[auto_minmax(130px,1fr)_minmax(130px,1fr)_122px_auto] gap-1.5">
          <SetPanel />
          <DeckLane id="A" />
          <DeckLane id="B" />
          <div className="grid min-h-0 grid-cols-2 gap-1.5">
            <DeckLane id="C" />
            <DeckLane id="D" />
          </div>
          <div className="min-w-0 [@media(max-height:780px)]:hidden">
            <FxPad />
          </div>
        </div>
        <Mixer />
      </main>
    </div>
  );
}

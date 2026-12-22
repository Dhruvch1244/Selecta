import * as React from "react";
import { HintBar } from "@/components/studio/hint-bar";
import { inTauri } from "@/lib/api";
import { onFrame } from "@/lib/frame";
import { startNowPlaying } from "@/lib/now-playing";
import { getEngine, useApp } from "@/lib/store";
import { cueTriggers, DECK_KEYS } from "@/lib/decks";
import { DeckPod } from "@/panels/deck-pod";
import { Dock } from "@/panels/dock";
import { DECK_IDS } from "@selecta/engine";
import { Mixer } from "@/panels/mixer";
import { SetPanel } from "@/panels/set-panel";
import { Theatre } from "@/panels/theatre";
import { cn } from "@/lib/utils";
import { useSet } from "@/lib/set-store";
import { useLayout } from "@/lib/layout";
import { StageView } from "@/panels/stage";
import { Toolbar } from "@/panels/toolbar";

/**
 * One workspace, no pages, laid out as a booth: the set along the top, every
 * deck's waveform on one time axis, then deck, mixer, deck, and the library or
 * the effects in a dock underneath. Keyboard-first: every control's key shows
 * in the hint bar when you point at it.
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
    const keys: Record<string, () => unknown> = {
      n: () => useSet.getState().skip(),
      g: () => useSet.getState().playing && useSet.getState().dropNow(),
      h: () => useSet.getState().playing && useSet.getState().pullUp(),
      j: () => useSet.getState().playing && useSet.getState().stay(),
      l: () => useLayout.getState().toggleDock("library"),
      k: () => useLayout.getState().toggleDock("fx"),
      "?": () => useLayout.getState().toggleKeys(),
      "+": () => useLayout.getState().zoomBy(-1),
      "=": () => useLayout.getState().zoomBy(-1),
      "-": () => useLayout.getState().zoomBy(1),
      "/": () => {
        if (useLayout.getState().dock !== "library") useLayout.getState().toggleDock("library");
        requestAnimationFrame(() => document.getElementById("library-search")?.focus());
      },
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

  const dock = useLayout((s) => s.dock);
  const stageOpen = useLayout((s) => s.stageOpen);
  return (
    <div className="flex h-full flex-col">
      {stageOpen && <StageView onClose={() => useLayout.getState().toggleStage()} />}
      <Toolbar />
      <main
        className={cn(
          "grid min-h-0 flex-1 gap-1.5 px-1.5",
          dock ? "grid-rows-[auto_minmax(150px,1.35fr)_19.5rem_minmax(130px,1fr)]" : "grid-rows-[auto_minmax(110px,1fr)_19.5rem_auto] [@media(max-height:760px)]:grid-rows-[auto_minmax(110px,1fr)_18rem_auto]",
          // A short window can't hold it all: an open dock takes the console's place.
          dock && "[@media(max-height:840px)]:grid-rows-[auto_minmax(150px,1fr)_minmax(200px,1.2fr)]",
        )}
      >
        <SetPanel />
        <Theatre />
        <div className={cn("grid min-h-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] gap-1.5", dock && "[@media(max-height:840px)]:hidden")}>
          <DeckPod side="left" />
          <Mixer />
          <DeckPod side="right" />
        </div>
        <Dock />
      </main>
      <HintBar />
    </div>
  );
}

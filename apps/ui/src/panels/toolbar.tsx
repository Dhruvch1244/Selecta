import * as React from "react";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuShortcut, DropdownMenuTrigger } from "@/components/dsgn/dropdown-menu";
import { useLayout } from "@/lib/layout";
import { onFrame, setText } from "@/lib/frame";
import { hintProps } from "@/lib/hint";
import { getEngine, peekEngine, useApp } from "@/lib/store";
import { useRecording } from "@/lib/recording";
import { useSet } from "@/lib/set-store";
import { cn } from "@/lib/utils";
import { SettingsDialog } from "./settings-dialog";
import { KeysDialog } from "./keys-dialog";
import { SetupDialog } from "./setup-dialog";
import { useDailyUpdateCheck } from "./updates";
import { api } from "@/lib/api";

/**
 * Top bar: the menu, and the few things that matter whatever you're doing:
 * is it recording, is it clipping, who's picking the songs.
 */
export function Toolbar() {
  const lat = React.useRef<HTMLSpanElement>(null);
  const [theme, setTheme] = React.useState(() => document.documentElement.dataset.theme ?? "dark");
  const [settingsOpen, setSettingsOpen] = React.useState(false);
  const dock = useLayout((s) => s.dock);
  const autoHide = useLayout((s) => s.autoHideLibrary);
  const ai = useApp((s) => s.settings?.ai);
  const stemming = useApp((s) => s.stemming);
  const analysing = useApp((s) => s.analysing);
  const update = useDailyUpdateCheck();
  const aiLabel = ai?.provider === "claude" ? `Claude ${ai.model}` : ai?.provider === "local" ? ai.model.split(":")[0]!.slice(0, 14) || "Local AI" : "Rules only";

  React.useEffect(
    () =>
      onFrame(() => {
        const e = peekEngine();
        if (e) setText(lat.current, `${e.latencyMs} ms`);
      }),
    [],
  );

  const applyTheme = (t: string) => {
    document.documentElement.dataset.theme = t;
    setTheme(t);
    try {
      localStorage.setItem("selecta.theme", t);
    } catch {
      /* private mode: the theme just won't persist */
    }
  };

  return (
    <div className="flex h-11 shrink-0 items-center gap-1.5 px-3 [contain:layout_paint] will-change-transform">
      <SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />
      <SetupDialog />
      <KeysDialog />
      <DropdownMenu>
        <DropdownMenuTrigger className="-ml-1 flex h-8 items-center gap-2 rounded-md px-1.5 hover:bg-secondary" {...hintProps({ label: "Selecta menu" })}>
          <Logo />
          <span className="font-display text-[21px] font-semibold uppercase leading-none tracking-[0.04em]">Selecta</span>
          <span aria-hidden className="text-[10px] text-muted-foreground">▾</span>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuItem onSelect={() => setSettingsOpen(true)}>Settings…</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => useLayout.getState().toggleKeys()}>
            Keyboard
            <DropdownMenuShortcut>?</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuLabel>View</DropdownMenuLabel>
          <DropdownMenuItem onSelect={() => useLayout.getState().toggleDock("library")}>
            {dock === "library" ? "Hide library" : "Show library"}
            <DropdownMenuShortcut>L</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => useLayout.getState().toggleDock("fx")}>
            {dock === "fx" ? "Hide effects" : "Show effects"}
            <DropdownMenuShortcut>K</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => useLayout.getState().toggleStage()}>
            Stage view
            <DropdownMenuShortcut>P</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuCheckboxItem checked={autoHide} onCheckedChange={(v) => useLayout.getState().setAutoHide(v === true)}>
            Swap the library for effects during sets
          </DropdownMenuCheckboxItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => void useApp.getState().scan()}>Rescan music folders</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => void getEngine().resume()}>Wake the audio engine</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuLabel>Theme</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={theme} onValueChange={applyTheme}>
            <DropdownMenuRadioItem value="dark">Dark</DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="light">Light</DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <div className="ml-auto flex items-center gap-1.5">
        {(stemming || analysing) && (
          <button type="button" onClick={() => useLayout.getState().dock !== "library" && useLayout.getState().toggleDock("library")} className="px-2 text-[12px] tabular-nums text-muted-foreground hover:text-foreground" {...hintProps({ label: "Working in the background", value: "Click to see it in the library" })}>
            {analysing ? `Analysing ${analysing.done}/${analysing.total}` : `Separating stems ${stemming!.done}/${stemming!.total}`}
          </button>
        )}
        {update && (
          <button type="button" className={cn(tool, "border-accent text-accent")} onClick={() => void api.openLink(update.url)} {...hintProps({ label: `Selecta ${update.latest} is out`, value: "Open the release page to download it" })}>
            Update
          </button>
        )}
        <span className="px-2 font-mono text-[11px] tabular-nums text-muted-foreground" {...hintProps({ label: "Output delay", value: "What the picture allows for so it matches the sound (Settings → Output to calibrate)" })} ref={lat}>
          -- ms
        </span>
        <button type="button" onClick={() => setSettingsOpen(true)} className={tool} {...hintProps({ label: "Who picks the songs", value: ai?.provider === "claude" ? `Claude CLI (${ai.model}). Click for settings` : ai?.provider === "local" ? `Local model (${ai.model}). Click for settings` : "The built-in rules. Click to connect an AI" })}>
          {aiLabel}
        </button>
        <button type="button" className={tool} onClick={() => useLayout.getState().toggleStage()} {...hintProps({ label: "Stage view", value: "Full-screen now playing, bar count and next move", keys: "P" })}>
          Stage
        </button>
        <RecButton />
      </div>
    </div>
  );
}

const tool = "h-7 rounded-md border border-border bg-secondary px-3 text-[12px] font-medium text-foreground hover:border-[var(--ink-faint)]";

/**
 * Record the mix to a WAV and an MP3 (with a tracklist), from the limiter: what the
 * audience hears, whatever the master volume. Shows the elapsed time.
 */
function RecButton() {
  const recording = useRecording((s) => s.recording);
  const error = useRecording((s) => s.error);
  const clock = React.useRef<HTMLSpanElement>(null);
  React.useEffect(
    () =>
      onFrame(() => {
        const since = useRecording.getState().since;
        const e = peekEngine();
        if (!clock.current || since === null || !e) return;
        const t = Math.max(0, e.ctx.currentTime - since);
        setText(clock.current, `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`);
      }),
    [],
  );
  const toggle = () => {
    const r = useRecording.getState();
    if (r.recording) void r.stop();
    else void r.start(useSet.getState().plan?.title ?? "Live set");
  };
  return (
    <button
      type="button"
      onClick={toggle}
      aria-pressed={recording}
      className={cn(tool, "flex items-center gap-2", recording && "border-destructive text-destructive")}
      {...hintProps({
        label: recording ? "Stop recording" : "Record the mix",
        value: error ?? "Saves a WAV, an MP3 with a chapter per song and the tracklist to Music/Selecta Recordings. The master volume doesn't change the recording.",
      })}
    >
      <span aria-hidden className={cn("h-2 w-2 rounded-full", recording ? "bg-destructive" : "bg-[var(--ink-faint)]")} />
      {recording ? <span ref={clock} className="font-mono tabular-nums">0:00</span> : "Record"}
    </button>
  );
}

function Logo() {
  return (
    <svg viewBox="0 0 24 24" className="h-5 w-5" aria-hidden>
      <circle cx="12" cy="12" r="10" fill="var(--secondary)" stroke="var(--rule)" />
      <path d="M12 2 A10 10 0 0 1 22 12" fill="none" stroke="var(--accent)" strokeWidth="2.5" strokeLinecap="round" />
      <circle cx="12" cy="12" r="3" fill="var(--accent)" />
    </svg>
  );
}

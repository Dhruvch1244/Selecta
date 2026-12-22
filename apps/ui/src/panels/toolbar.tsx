import * as React from "react";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuShortcut, DropdownMenuTrigger } from "@/components/dsgn/dropdown-menu";
import { useLayout } from "@/lib/layout";
import { Lcd } from "@/components/studio/lcd";
import { Meter } from "@/components/studio/meter";
import { onFrame, setText } from "@/lib/frame";
import { hintProps } from "@/lib/hint";
import { getEngine, peekEngine, useApp } from "@/lib/store";
import { useRecording } from "@/lib/recording";
import { useSet } from "@/lib/set-store";
import { cn } from "@/lib/utils";
import { SettingsDialog } from "./settings-dialog";
import { SetupDialog } from "./setup-dialog";
import { useDailyUpdateCheck } from "./updates";
import { api } from "@/lib/api";

/**
 * Top bar, FL-style: app menu, master tempo/time/key LCDs for whichever deck
 * is loudest in the mix right now, master meter, audio latency. LCD text is
 * written by the frame loop straight into the DOM, never through React state.
 */
export function Toolbar() {
  const bpm = React.useRef<HTMLSpanElement>(null);
  const time = React.useRef<HTMLSpanElement>(null);
  const key = React.useRef<HTMLSpanElement>(null);
  const lat = React.useRef<HTMLSpanElement>(null);
  const [theme, setTheme] = React.useState(() => document.documentElement.dataset.theme ?? "dark");
  const [settingsOpen, setSettingsOpen] = React.useState(false);
  const libraryOpen = useLayout((s) => s.libraryOpen);
  const autoHide = useLayout((s) => s.autoHideLibrary);
  const ai = useApp((s) => s.settings?.ai);
  const readMaster = React.useCallback(() => peekEngine()?.master ?? null, []);
  const update = useDailyUpdateCheck();
  const aiLabel = ai?.provider === "claude" ? ai.model : ai?.provider === "local" ? ai.model.split(":")[0]!.slice(0, 10) || "local" : "off";

  React.useEffect(
    () =>
      onFrame(() => {
        const e = peekEngine();
        if (!e) return;
        const live = (["A", "B"] as const).map((id) => e.decks[id]).filter((d) => d.playing && d.track);
        const lead = live.sort((x, y) => y.meter.rmsDb - x.meter.rmsDb)[0];
        setText(bpm.current, lead ? lead.bpm.toFixed(2) : "---.--");
        setText(key.current, lead?.track ? lead.track.analysis.camelot : "--");
        if (time.current && lead) {
          const p = lead.position(lead.heardTime());
          setText(time.current, `${Math.floor(p / 60)}:${String(Math.floor(p % 60)).padStart(2, "0")}.${Math.floor((p % 1) * 10)}`);
        }
        setText(lat.current, `${e.latencyMs} ms`);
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
    <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border bg-card px-2 shadow-ambient [contain:layout_paint] will-change-transform">
      <SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />
      <SetupDialog />
      <DropdownMenu>
        <DropdownMenuTrigger className="flex h-8 items-center gap-2 rounded-sm px-2 outline-none hover:bg-muted focus-visible:ring-1 focus-visible:ring-ring" {...hintProps({ label: "Selecta menu" })}>
          <Logo />
          <span className="font-display text-[15px] font-semibold uppercase tracking-[0.18em]">Selecta</span>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuItem onSelect={() => setSettingsOpen(true)}>Settings…</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuLabel>Library</DropdownMenuLabel>
          <DropdownMenuItem onSelect={() => void useApp.getState().scan()}>Rescan music folders</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => useLayout.getState().toggleLibrary()}>
            {libraryOpen ? "Hide library" : "Show library"}
            <DropdownMenuShortcut>L</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => useLayout.getState().toggleStage()}>
            Stage view
            <DropdownMenuShortcut>P</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuCheckboxItem checked={autoHide} onCheckedChange={(v) => useLayout.getState().setAutoHide(v === true)}>
            Auto-hide library during sets
          </DropdownMenuCheckboxItem>
          <DropdownMenuSeparator />
          <DropdownMenuLabel>Theme</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={theme} onValueChange={applyTheme}>
            <DropdownMenuRadioItem value="dark">Dark</DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="light">Light</DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <div className="mx-1 h-6 w-px bg-border" />
      <Lcd label="Tempo" valueRef={bpm} hint="Tempo of the deck leading the mix">---.--</Lcd>
      <Lcd label="Time" valueRef={time} width="w-24" hint="Position of the deck leading the mix">0:00.0</Lcd>
      <Lcd label="Key" valueRef={key} width="w-14" hint="Camelot key of the deck leading the mix">--</Lcd>
      <div className="ml-auto flex h-full items-center gap-3 py-1.5">
        <div className="flex h-full items-center gap-1" {...hintProps({ label: "Master output" })}>
          <Meter label="Master" read={readMaster} className="w-2" />
        </div>
        <button type="button" onClick={() => setSettingsOpen(true)} className="text-left" aria-label="AI settings">
          <Lcd label="AI" width="w-20" hint={ai?.provider === "claude" ? `Claude CLI (${ai.model}). Click for settings` : ai?.provider === "local" ? `Local model (${ai.model}). Click for settings` : "Off: rules only. Click for settings"}>
            {aiLabel}
          </Lcd>
        </button>
        {update && (
          <button
            type="button"
            className="h-8 rounded-sm border border-[var(--cyan)] px-2 font-display text-[11px] uppercase tracking-wider text-[var(--cyan)] hover:bg-muted"
            onClick={() => void api.openLink(update.url)}
            {...hintProps({ label: `Selecta ${update.latest} is out`, value: "Open the release page to download it" })}
          >
            Update
          </button>
        )}
        <button
          type="button"
          className="h-8 rounded-sm border border-border bg-secondary px-2 font-display text-[11px] uppercase tracking-wider text-muted-foreground hover:text-foreground"
          onClick={() => useLayout.getState().toggleStage()}
          {...hintProps({ label: "Stage view", value: "Full-screen now playing, bar count and next move", keys: "P" })}
        >
          Stage
        </button>
        <RecButton />
        <Lcd label="Latency" valueRef={lat} width="w-16" hint="Audio output latency you actually hear">-- ms</Lcd>
        <button
          type="button"
          className="h-8 rounded-sm border border-border bg-secondary px-2 font-display text-[11px] uppercase tracking-wider text-muted-foreground hover:text-foreground"
          onClick={() => void getEngine().resume()}
          {...hintProps({ label: "Audio engine", value: "Click if audio was blocked by the system" })}
        >
          Audio
        </button>
      </div>
    </div>
  );
}

/**
 * Record the mix to a WAV (with a tracklist), from the limiter: what the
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
      className={cn(
        "flex h-8 items-center gap-1.5 rounded-sm border px-2 font-display text-[11px] uppercase tracking-wider",
        recording ? "border-destructive bg-destructive/15 text-destructive" : "border-border bg-secondary text-muted-foreground hover:text-foreground",
      )}
      {...hintProps({
        label: recording ? "Stop recording" : "Record the mix",
        value: error ?? "Saves a WAV and its tracklist to Music/Selecta Recordings. The master volume doesn't change the recording.",
      })}
    >
      <span aria-hidden className={cn("h-2 w-2 rounded-full", recording ? "animate-pulse bg-destructive" : "bg-[var(--ink-faint)]")} />
      {recording ? <span ref={clock} className="font-mono tabular-nums">0:00</span> : "Rec"}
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

import * as React from "react";
import type { AiConfig, AiStatus } from "@selecta/protocol";
import { open } from "@tauri-apps/plugin-dialog";
import { Button } from "@/components/dsgn/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/dsgn/dialog";
import { Switch } from "@/components/dsgn/switch";
import { refreshCovers } from "@/lib/covers";
import { api } from "@/lib/api";
import { useApp } from "@/lib/store";
import { cn } from "@/lib/utils";
import { LocalAiPicker } from "./local-ai";
import { Row } from "./settings-dialog";

const STEPS = ["Welcome", "Music", "AI", "Privacy", "Ready"] as const;

/**
 * First run: where the music is, which AI plans the sets (the user's Claude
 * CLI, a model on this computer, or none), and what may go online. Shown
 * once; everything here is also in Settings, and every step can be skipped.
 */
export function SetupDialog() {
  const settings = useApp((s) => s.settings);
  const { saveSettings, setMusicDirs } = useApp.getState();
  const [step, setStep] = React.useState(0);
  const [status, setStatus] = React.useState<AiStatus | null>(null);
  const ai = settings?.ai;
  React.useEffect(() => {
    if (step === 2) api.aiStatus().then(setStatus, () => setStatus(null));
  }, [step, ai]);
  if (!settings || settings.setupDone || !ai) return null;
  const setAi = (patch: Partial<AiConfig>) => void saveSettings({ ...settings, ai: { ...ai, ...patch } });
  const finish = () => void saveSettings({ ...settings, setupDone: true }).then(() => useApp.getState().scan());
  const addFolder = async () => {
    const dir = await open({ directory: true, multiple: false, title: "Where is your music?" });
    if (typeof dir === "string" && !settings.musicDirs.includes(dir)) await setMusicDirs([...settings.musicDirs, dir]);
  };

  return (
    <Dialog open onOpenChange={(o) => !o && finish()}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] max-w-lg overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="font-display text-lg uppercase tracking-wider">Set up Selecta</DialogTitle>
          <DialogDescription>
            Step {step + 1} of {STEPS.length}: {STEPS[step]}
          </DialogDescription>
        </DialogHeader>
        <ol className="flex gap-1" aria-hidden>
          {STEPS.map((s, i) => (
            <li key={s} className={cn("h-1 flex-1 rounded-full", i <= step ? "bg-[var(--cyan)]" : "bg-muted")} />
          ))}
        </ol>

        {step === 0 && (
          <div className="flex flex-col gap-2 text-[12px] leading-relaxed">
            <p>Selecta is a DJ that plays your own music files: it reads each track (tempo, key, drops, vocals) and mixes them into a set from one line, like "crazy DnB, double drops, 30 min".</p>
            <p className="text-muted-foreground">Everything runs on this computer. Four short steps; you can change all of it later in Settings.</p>
          </div>
        )}

        {step === 1 && (
          <div className="flex flex-col gap-2">
            <p className="text-[12px] text-muted-foreground">The folders with your music. Selecta reads them and never changes your files.</p>
            <ul className="flex flex-col gap-1">
              {settings.musicDirs.map((d) => (
                <li key={d} className="flex items-center gap-2 rounded-sm border border-border bg-muted px-2 py-1">
                  <span className="min-w-0 flex-1 truncate font-mono text-[11px]">{d}</span>
                  <Button size="xs" variant="ghost" onClick={() => void setMusicDirs(settings.musicDirs.filter((x) => x !== d))} aria-label={`Remove ${d}`}>
                    Remove
                  </Button>
                </li>
              ))}
            </ul>
            <Button size="xs" variant="secondary" className="self-start" onClick={() => void addFolder()}>
              Add folder
            </Button>
          </div>
        )}

        {step === 2 && (
          <div className="flex flex-col gap-2">
            <p className="text-[12px] text-muted-foreground">An AI reads your request, picks the order and the moments. Without one, sets are planned by rules (still beatmatched, still in key).</p>
            <div className="grid grid-cols-3 gap-2" role="radiogroup" aria-label="AI">
              {(
                [
                  ["claude", "Claude CLI", "Your signed-in Claude Code"],
                  ["local", "Local model", "Ollama, LM Studio, llama.cpp…"],
                  ["off", "No AI", "Rules only"],
                ] as const
              ).map(([id, name, sub]) => (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={ai.provider === id}
                  onClick={() => setAi({ provider: id, ...(id === "claude" && !["opus", "sonnet", "haiku"].includes(ai.model) ? { model: "sonnet" } : {}) })}
                  className={cn("flex flex-col gap-0.5 rounded-sm border px-2 py-2 text-left", ai.provider === id ? "border-[var(--cyan)] bg-muted" : "border-border hover:bg-muted")}
                >
                  <span className="text-[12px]">{name}</span>
                  <span className="text-[10px] leading-snug text-muted-foreground">{sub}</span>
                </button>
              ))}
            </div>
            {ai.provider === "local" && <LocalAiPicker ai={ai} setAi={setAi} />}
            {status && ai.provider !== "off" && (
              <p role="status" className={cn("text-[11px]", status.available ? "text-[var(--cyan)]" : "text-muted-foreground")}>
                {status.detail}
              </p>
            )}
          </div>
        )}

        {step === 3 && (
          <div className="flex flex-col gap-3">
            <p className="text-[12px] text-muted-foreground">Selecta works offline. These go online only if you turn them on.</p>
            <Row label="Stage lyrics" hint="Look up synced lyrics on lrclib.net (sends each played track's artist, title, album and length).">
              <Switch checked={settings.lyricsOnline} onCheckedChange={(v) => void saveSettings({ ...settings, lyricsOnline: v })} aria-label="Look up stage lyrics on lrclib.net" />
            </Row>
            <Row
              label="Album covers"
              hint="Look up each song's own cover in Apple's iTunes search, instead of the picture inside its file (a video's thumbnail, in a rip). This sends the artist and title to Apple; covers are kept on this computer."
            >
              <Switch checked={settings.coversOnline ?? false} onCheckedChange={(v) => void saveSettings({ ...settings, coversOnline: v }).then(refreshCovers)} aria-label="Look up album covers on iTunes" />
            </Row>
            <Row label="Check for updates" hint="Once a day, ask GitHub whether a newer Selecta is out. Nothing about you or your music is sent.">
              <Switch checked={settings.checkUpdates} onCheckedChange={(v) => void saveSettings({ ...settings, checkUpdates: v })} aria-label="Check for updates" />
            </Row>
          </div>
        )}

        {step === 4 && (
          <div className="flex flex-col gap-2 text-[12px] leading-relaxed">
            <p>Ready. Selecta now reads your music: tempo, key and drops first, then vocal stems in the background (a few minutes for a few hundred tracks).</p>
            <p className="text-muted-foreground">Type what you want in the set box, for example "warm-up house, 30 min" or "crazy DnB, double drops".</p>
          </div>
        )}

        <div className="flex items-center gap-2 pt-1">
          <Button size="xs" variant="ghost" onClick={finish}>
            Skip setup
          </Button>
          <div className="flex-1" />
          {step > 0 && (
            <Button size="xs" variant="ghost" onClick={() => setStep(step - 1)}>
              Back
            </Button>
          )}
          {step < STEPS.length - 1 ? (
            <Button size="xs" variant="secondary" onClick={() => setStep(step + 1)} disabled={step === 1 && settings.musicDirs.length === 0}>
              Next
            </Button>
          ) : (
            <Button size="xs" variant="secondary" onClick={finish}>
              Start
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

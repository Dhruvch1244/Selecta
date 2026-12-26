import * as React from "react";
import { type AnyDeckId, fire } from "@selecta/engine";
import catalog from "@selecta/protocol/fx-catalog.json";
import { hintProps, useHintStore } from "@/lib/hint";
import { getEngine, useApp } from "@/lib/store";
import { useSet } from "@/lib/set-store";
import { cn } from "@/lib/utils";

const GROUPS: [string, string][] = [["build", "Builds"], ["roll", "Rolls"], ["stems", "Stems"], ["echo", "Echoes"], ["space", "Space"], ["filter", "Filters"], ["gate", "Gates"], ["mod", "Modulation"], ["dist", "Dirt"], ["tape", "Turntable"], ["hit", "Hits"], ["horn", "Horns"]];
const QUANT: [string, number][] = [["Beat", 1], ["Bar", 4], ["Off", 0]];

/**
 * Every effect the director can use, on one board, playable live. Pads are
 * quantised to the playing deck's grid (beat or bar) so a hand-fired roll
 * lands like a scripted one. Targets the deck you pick, or the one leading
 * the mix.
 */
export function FxPad() {
  const [target, setTarget] = React.useState<"lead" | AnyDeckId>("lead");
  const [quant, setQuant] = React.useState(1);
  const [flash, setFlash] = React.useState<string | null>(null);
  const lead = useSet((s) => s.leadDeck);
  const decks = useApp((s) => s.decks);

  const play = (id: string, beats: number) => {
    const eng = getEngine();
    const want: AnyDeckId | null = target === "lead" ? (lead ?? (decks.A.playing ? "A" : decks.B.playing ? "B" : null)) : target;
    const deck = want ? eng.all[want] : null;
    if (!deck?.track || !deck.playing) {
      useHintStore.getState().set({ label: "Nothing playing on that deck", value: "Play a deck or a set first" });
      return;
    }
    const at = quant ? deck.nextBeat(quant, eng.ctx.currentTime + 0.03) : eng.ctx.currentTime + 0.03;
    const ok = fire({ ctx: eng.ctx, master: eng.fxBus }, id, { deck, at, beats });
    setFlash(id);
    setTimeout(() => setFlash((f) => (f === id ? null : f)), 220);
    if (!ok) useHintStore.getState().set({ label: "Deck busy", value: "Another loop or turntable move is still running" });
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-4 px-3 pb-2 text-[11px]">
        <Segmented label="Play on" value={target} options={[["Leading deck", "lead"], ["A", "A"], ["B", "B"], ["C", "C"], ["D", "D"]]} onChange={(v) => setTarget(v as typeof target)} />
        <Segmented label="Land on" value={String(quant)} options={QUANT.map(([l, v]) => [l, String(v)])} onChange={(v) => setQuant(Number(v))} />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-1">
        <div className="columns-[19rem] gap-4">
        {GROUPS.map(([cat, name]) => (
          <section key={cat} aria-label={name} className="mb-2.5 break-inside-avoid">
            <h3 className="mb-1 text-[11px] font-medium text-muted-foreground">{name}</h3>
            <div className="grid grid-cols-3 gap-1">
              {catalog.filter((c) => c.category === cat && c.family !== "cut").map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => play(f.id, f.beats)}
                  {...hintProps({ label: f.label, value: `${f.beats} beat${f.beats === 1 ? "" : "s"}${f.target === "master" ? " · over the whole mix" : ""} · lands on ${quant === 4 ? "the next bar" : quant ? "the next beat" : "your click"}` })}
                  className={cn("h-7 truncate rounded-md border px-1.5 text-left text-[11.5px] font-medium active:translate-y-px", flash === f.id ? "border-accent bg-accent text-accent-foreground" : "border-border bg-secondary text-foreground hover:border-[var(--ink-faint)]")}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </section>
        ))}
        </div>
      </div>
    </div>
  );
}

function Segmented({ label, value, options, onChange }: { label: string; value: string; options: [string, string][]; onChange: (v: string) => void }) {
  return (
    <div className="flex items-center gap-2" role="radiogroup" aria-label={label}>
      <span className="text-muted-foreground">{label}</span>
      <div className="flex overflow-hidden rounded-md border border-border">
        {options.map(([l, v]) => (
          <button key={v} type="button" role="radio" aria-checked={value === v} onClick={() => onChange(v)} className={cn("px-2 py-0.5 text-[11px]", value === v ? "bg-accent text-accent-foreground" : "bg-muted text-muted-foreground hover:text-foreground")}>
            {l}
          </button>
        ))}
      </div>
    </div>
  );
}

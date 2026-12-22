import { hintProps } from "@/lib/hint";
import { type DockTab, useLayout } from "@/lib/layout";
import { cn } from "@/lib/utils";
import { Browser } from "./browser";
import { FxPad } from "./fx-pad";

const TABS: [DockTab, string, string, string][] = [
  ["library", "Library", "L", "Your songs: double-click or drag one onto a deck"],
  ["fx", "Effects", "K", "Every effect, landing on the beat"],
];

/** Under the booth: the library or the effects, or just the tabs when the waveforms should have the room. */
export function Dock() {
  const dock = useLayout((s) => s.dock);
  const { toggleDock } = useLayout.getState();
  return (
    <section aria-label="Library and effects" className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-border bg-card [contain:layout_paint] will-change-transform">
      <div className={cn("flex h-8 shrink-0 items-center gap-1 px-2", dock && "h-9")} role="tablist">
        {TABS.map(([id, label, keys, value]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={dock === id}
            onClick={() => toggleDock(id)}
            className={cn("h-6 rounded-md px-3 text-[12.5px] font-semibold", dock === id ? "bg-secondary text-foreground" : "text-muted-foreground hover:text-foreground")}
            {...hintProps({ label, value: dock === id ? "Click to put it away" : value, keys })}
          >
            {label}
          </button>
        ))}
      </div>
      {dock && <div className="min-h-0 flex-1">{dock === "library" ? <Browser /> : <FxPad />}</div>}
    </section>
  );
}

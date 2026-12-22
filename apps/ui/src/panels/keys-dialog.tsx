import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/dsgn/dialog";
import { DECK_COLOR, DECK_KEYS } from "@/lib/decks";
import { useLayout } from "@/lib/layout";
import { DECK_IDS } from "@selecta/engine";

const SET: [string, string][] = [["G", "Drop now"], ["H", "Pull up: the last drop again"], ["J", "Stay on this song"], ["N", "Next song"]];
const VIEW: [string, string][] = [["L", "Library"], ["K", "Effects"], ["P", "Stage view"], ["/", "Search the library"], ["+  −", "Zoom the waveforms"], ["?", "This list"]];

const Key = ({ children }: { children: React.ReactNode }) => <kbd className="inline-block min-w-6 rounded-md border border-border bg-secondary px-1.5 py-0.5 text-center font-mono text-[11px] text-foreground">{children}</kbd>;

/** Every key, on one card. */
export function KeysDialog() {
  const open = useLayout((s) => s.keysOpen);
  const list = (title: string, rows: [string, string][]) => (
    <section>
      <h3 className="mb-2 text-[13px] font-semibold">{title}</h3>
      <dl className="grid grid-cols-[3.5rem_1fr] items-center gap-y-1.5 text-[12.5px] text-muted-foreground">
        {rows.map(([k, what]) => (
          <div key={k} className="contents">
            <dt><Key>{k}</Key></dt>
            <dd>{what}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
  return (
    <Dialog open={open} onOpenChange={() => useLayout.getState().toggleKeys()}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Keyboard</DialogTitle>
          <DialogDescription>Each deck has a column of keys, top to bottom.</DialogDescription>
        </DialogHeader>
        <table className="w-full text-left text-[12.5px] text-muted-foreground">
          <thead>
            <tr>
              <th className="pb-2 font-normal">Deck</th>
              {DECK_IDS.map((id) => <th key={id} className="pb-2 font-display text-[18px] font-semibold" style={{ color: DECK_COLOR[id] }}>{id}</th>)}
            </tr>
          </thead>
          <tbody>
            {(["play", "cue", "sync"] as const).map((k) => (
              <tr key={k}>
                <td className="py-1">{{ play: "Play or pause", cue: "Back to the start", sync: "Sync" }[k]}</td>
                {DECK_IDS.map((id) => <td key={id}><Key>{DECK_KEYS[id][k]}</Key></td>)}
              </tr>
            ))}
            <tr>
              <td className="py-1">Hot cues 1 to 8</td>
              <td><Key>1–8</Key></td>
              <td><Key>⇧ 1–8</Key></td>
            </tr>
          </tbody>
        </table>
        <div className="mt-2 grid grid-cols-2 gap-6">
          {list("While a set plays", SET)}
          {list("View", VIEW)}
        </div>
      </DialogContent>
    </Dialog>
  );
}

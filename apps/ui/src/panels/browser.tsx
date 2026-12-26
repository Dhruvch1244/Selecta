import * as React from "react";
import type { AnyDeckId } from "@selecta/engine";
import type { TrackSummary } from "@selecta/protocol";
import { open } from "@tauri-apps/plugin-dialog";
import { Button } from "@/components/dsgn/button";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuShortcut, ContextMenuTrigger } from "@/components/dsgn/context-menu";
import { Input } from "@/components/dsgn/input";
import { Progress } from "@/components/dsgn/progress";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/dsgn/select";
import { useCover } from "@/lib/covers";
import { folderOf, foldersOf } from "@/lib/folders";
import { hintProps } from "@/lib/hint";
import { useSet } from "@/lib/set-store";
import { useApp } from "@/lib/store";
import { cn } from "@/lib/utils";

const ROW = 26;
/** Every folder: "/" can't be a folder's name. */
const ALL = "/";
/** Title, artist, genre, mood, tempo, key, length, stems. The middle ones go first when it's narrow. */
const COLS = "grid grid-cols-[minmax(0,2.2fr)_minmax(0,1.6fr)_minmax(0,1fr)_minmax(0,0.9fr)_4rem_3rem_3.5rem_4rem] items-center gap-3 px-3";
type SortKey = "title" | "artist" | "genreTag" | "mood" | "bpm" | "camelot" | "duration" | "stems";
const HEADS: [SortKey, string, string?][] = [["title", "Title"], ["artist", "Artist"], ["genreTag", "Genre"], ["mood", "Mood"], ["bpm", "BPM", "text-right"], ["camelot", "Key", "text-right"], ["duration", "Length", "text-right"], ["stems", "Stems", "text-right"]];
/** Camelot keys in the order of the wheel (2A before 10A). */
const rank = (t: TrackSummary, k: SortKey): string | number => {
  if (k === "camelot") return t.camelot ? parseInt(t.camelot) * 2 + (t.camelot.endsWith("B") ? 1 : 0) : 99;
  if (k === "stems") return t.stems ? 0 : 1;
  const v = t[k];
  return typeof v === "number" ? v : v === null ? (k === "bpm" ? 999 : "\uffff") : String(v).toLowerCase() || "\uffff";
};
const length = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/**
 * The library, as a table you can sort. The list is windowed by hand (only visible rows are in the
 * DOM): libraries run to tens of thousands of files, and a fixed row height
 * makes this a few lines rather than a virtualisation dependency.
 */
export function Browser() {
  const tracks = useApp((s) => s.tracks);
  const settings = useApp((s) => s.settings);
  const scanning = useApp((s) => s.scanning);
  const analysing = useApp((s) => s.analysing);
  const tagging = useApp((s) => s.tagging);
  const stemming = useApp((s) => s.stemming);
  const { scan, load, setMusicDirs } = useApp.getState();
  const [q, setQ] = React.useState("");
  const [picked, setPicked] = React.useState(ALL);
  const [scrollTop, setScrollTop] = React.useState(0);
  const [height, setHeight] = React.useState(400);
  const [sort, setSort] = React.useState<{ by: SortKey; down: boolean } | null>(null);
  const [selected, setSelected] = React.useState<string | null>(null);
  const listRef = React.useRef<HTMLDivElement>(null);

  React.useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setHeight(el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const folders = React.useMemo(() => foldersOf(tracks), [tracks]);
  // (A folder that has gone since shows everything, not nothing.)
  const folder = folders.some((f) => f.name === picked) ? picked : ALL;
  const rows = React.useMemo(() => {
    const here = folder === ALL ? tracks : tracks.filter((t) => folderOf(t) === folder);
    const n = q.trim().toLowerCase();
    const found = n ? here.filter((t) => `${t.artist} ${t.title} ${t.album} ${t.genreTag} ${t.mood ?? ""} ${t.camelot ?? ""} ${t.taste > 0 ? "favourite" : t.taste < 0 ? "never" : ""}`.toLowerCase().includes(n)) : here;
    if (!sort) return found;
    const keyed = found.map((t) => [rank(t, sort.by), t] as const);
    keyed.sort(([a], [b]) => (typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b))) * (sort.down ? -1 : 1));
    return keyed.map((x) => x[1]);
  }, [tracks, folder, q, sort]);
  const first = Math.max(0, Math.floor(scrollTop / ROW) - 4);
  const visible = rows.slice(first, first + Math.ceil(height / ROW) + 8);
  const analysed = tracks.filter((t) => t.analyzed).length;
  const failed = tracks.filter((t) => t.error).length;

  const pickFolder = async () => {
    const dir = await open({ directory: true, multiple: false, title: "Add a music folder" });
    if (typeof dir === "string") await setMusicDirs([...(settings?.musicDirs ?? []), dir].filter((d, i, a) => a.indexOf(d) === i));
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 px-3 pb-2">
        <Input id="library-search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search title, artist, genre, mood or key" aria-label="Search library" className="h-7 max-w-sm text-[12px]" {...hintProps({ label: "Search library", keys: "/" })} />
        {folders.length > 1 && (
          <Select
            value={folder}
            onValueChange={(f) => {
              setPicked(f);
              listRef.current?.scrollTo({ top: 0 });
            }}
          >
            <SelectTrigger className="h-7 w-44 shrink-0 px-2 text-[12px]" aria-label="Folder" {...hintProps({ label: "Folder", value: "Show one folder of your library. Its name works in a prompt too" })}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All folders</SelectItem>
              {folders.map((f) => (
                <SelectItem key={f.name} value={f.name}>
                  {f.name} ({f.songs})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        <span className="text-[11px] tabular-nums text-muted-foreground" {...hintProps({ label: "Analysed songs", value: `${analysed} of ${tracks.length}${failed ? `, ${failed} unreadable (point at the ⚠ for why)` : ""}` })}>
          {rows.length === tracks.length ? `${tracks.length} songs` : `${rows.length} of ${tracks.length} songs`}
          {failed > 0 && <span className="ml-2 text-destructive">⚠ {failed}</span>}
        </span>
        <div className="ml-auto flex items-center gap-4">
          {analysing && <Job name="Analysing" {...analysing} hint="Tempo, key and structure, on your machine" />}
          {tagging && <Job name="Tagging" {...tagging} hint="Genre, mood and language, by the AI" />}
          {stemming && <Job name="Stems" {...stemming} hint="Splitting vocals and drums from the music" />}
          <Button size="xs" variant="secondary" onClick={pickFolder} {...hintProps({ label: "Add a music folder" })}>
            Add folder
          </Button>
          <Button size="xs" variant="secondary" onClick={() => void scan()} disabled={scanning} {...hintProps({ label: "Rescan folders", value: settings?.musicDirs.join(", ") || "no folders yet" })}>
            {scanning ? "Scanning…" : "Rescan"}
          </Button>
        </div>
      </div>
      <div ref={listRef} className="relative min-h-0 flex-1 overflow-y-auto" onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)} role="listbox" aria-label="Songs">
      <div className={cn(COLS, "sticky top-0 z-10 h-6 border-y border-border bg-card text-[11px] text-muted-foreground")}>
        {HEADS.map(([k, label, cls]) => (
          <button
            key={k}
            type="button"
            onClick={() => setSort((s) => (s?.by !== k ? { by: k, down: false } : s.down ? null : { by: k, down: true }))}
            className={cn("truncate text-left hover:text-foreground", cls, sort?.by === k && "text-foreground")}
            {...hintProps({ label: `Sort by ${label.toLowerCase()}`, value: sort?.by === k ? (sort.down ? "Last to first; click for the library's own order" : "First to last; click to reverse") : "" })}
          >
            {label}
            {sort?.by === k && (sort.down ? " ↓" : " ↑")}
          </button>
        ))}
      </div>
        {rows.length === 0 ? (
          tracks.length ? <p className="p-4 text-center text-muted-foreground">Nothing in {folder === ALL ? "your library" : folder} matches “{q}”.</p> : <EmptyLibrary hasDirs={!!settings?.musicDirs.length} onAdd={pickFolder} onScan={scan} scanning={scanning} />
        ) : (
          <div style={{ height: rows.length * ROW }} className="relative">
            {visible.map((t, k) => (
              <TrackRow key={t.id} t={t} top={(first + k) * ROW} selected={selected === t.id} onSelect={() => setSelected(t.id)} onLoad={(d) => void load(d, t)} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/** One kind of background work: what, how far. */
function Job({ name, done, total, hint }: { name: string; done: number; total: number; hint: string }) {
  return (
    <div className="flex items-center gap-2 text-[11px] text-muted-foreground" {...hintProps({ label: `${name}: ${done} of ${total} songs`, value: hint })}>
      <span>{name}</span>
      <Progress value={(done / Math.max(1, total)) * 100} className="h-1 w-16" />
      <span className="font-mono text-[10px] tabular-nums">{done}/{total}</span>
    </div>
  );
}

function Cover({ id }: { id: string }) {
  const url = useCover(id);
  return <span aria-hidden className="h-5 w-5 shrink-0 overflow-hidden rounded-[3px] bg-muted">{url && <img src={url} alt="" draggable={false} className="h-full w-full object-cover" />}</span>;
}

function TrackRow({ t, top, selected, onSelect, onLoad }: { t: TrackSummary; top: number; selected: boolean; onSelect: () => void; onLoad: (d: AnyDeckId) => void }) {
  const canAdd = useSet((s) => !!s.plan && !s.draft) && t.analyzed;
  const { setTaste } = useApp.getState();
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          role="option"
          aria-selected={selected}
          tabIndex={selected ? 0 : -1}
          draggable
          onDragStart={(e) => e.dataTransfer.setData("application/x-selecta-track", t.id)}
          onClick={onSelect}
          onDoubleClick={() => onLoad("A")}
          onKeyDown={(e) => {
            if (e.key === "Enter") onLoad(e.shiftKey ? "B" : "A");
          }}
          {...hintProps({ label: `${t.artist} – ${t.title}`, value: t.error ? `Can't analyse: ${t.error}` : t.analyzed ? `${t.bpm?.toFixed(1)} BPM · ${t.key} (${t.camelot})${t.mood ? ` · ${t.mood}` : ""}${t.stems ? " · stems ready" : ""}` : "not analysed yet", keys: "Enter → A · Shift+Enter → B" })}
          style={{ top, height: ROW }}
          className={cn(COLS, "absolute inset-x-0 cursor-default text-[12px] text-muted-foreground outline-none", selected ? "bg-accent/15" : "hover:bg-secondary")}
        >
          <span className="flex min-w-0 items-center gap-2">
            <Cover id={t.id} />
            <span className={cn("truncate font-medium text-foreground", t.taste < 0 && "text-muted-foreground line-through")}>{t.title}</span>
            {t.taste > 0 && <span role="img" aria-label="Favourite" className="shrink-0 text-accent">♥</span>}
          </span>
          <span className="truncate">{t.artist || "Unknown artist"}</span>
          <span className="truncate">{t.genreTag}</span>
          <span className="truncate">{t.mood}</span>
          {t.error ? (
            <span className="text-right text-destructive" aria-label={`Can't analyse: ${t.error}`}>⚠</span>
          ) : (
            <span className="text-right font-mono text-[11px] tabular-nums text-foreground">{t.bpm ? t.bpm.toFixed(1) : "···"}</span>
          )}
          <span className="text-right font-mono text-[11px] text-foreground">{t.camelot ?? ""}</span>
          <span className="text-right font-mono text-[11px] tabular-nums">{length(t.duration)}</span>
          <span className="text-right text-[11px]">{t.stems ? "Ready" : ""}</span>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => onLoad("A")}>
          Load to deck A<ContextMenuShortcut>Enter</ContextMenuShortcut>
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => onLoad("B")}>
          Load to deck B<ContextMenuShortcut>⇧Enter</ContextMenuShortcut>
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => onLoad("C")}>Load to deck C</ContextMenuItem>
        <ContextMenuItem onSelect={() => onLoad("D")}>Load to deck D</ContextMenuItem>
        <ContextMenuSeparator />
        {canAdd && (
          <ContextMenuItem onSelect={() => void useSet.getState().edit({ kind: "add", id: t.id })}>Add to the set</ContextMenuItem>
        )}
        <ContextMenuItem onSelect={() => void setTaste(t.id, t.taste > 0 ? 0 : 1)}>{t.taste > 0 ? "Not a favourite any more" : "Favourite: play it more often"}</ContextMenuItem>
        <ContextMenuItem onSelect={() => void setTaste(t.id, t.taste < 0 ? 0 : -1)}>{t.taste < 0 ? "Allow it in sets again" : "Never play it in a set"}</ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem disabled>{t.path.split(/[\\/]/).slice(-2).join("/")}</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

function EmptyLibrary({ hasDirs, onAdd, onScan, scanning }: { hasDirs: boolean; onAdd: () => void; onScan: () => void; scanning: boolean }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center">
      <p className="text-muted-foreground">{hasDirs ? "No tracks found yet." : "No music folders yet."}</p>
      <p className="text-[11px] text-[var(--ink-faint)]">Selecta reads files you own (MP3, FLAC, M4A, OGG, WAV) and analyses tempo, key and structure on your machine.</p>
      <Button size="xs" variant="accent" onClick={hasDirs ? onScan : onAdd} disabled={scanning}>
        {hasDirs ? (scanning ? "Scanning…" : "Scan now") : "Add a music folder"}
      </Button>
    </div>
  );
}

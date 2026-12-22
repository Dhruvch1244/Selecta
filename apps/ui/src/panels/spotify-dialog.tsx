import * as React from "react";
import type { PlaylistExport, PlaylistImport, SpotifyPlaylist } from "@selecta/protocol";
import { Button } from "@/components/dsgn/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/dsgn/dialog";
import { Input } from "@/components/dsgn/input";
import { api } from "@/lib/api";
import { useSet } from "@/lib/set-store";
import { useApp } from "@/lib/store";
import { hintProps } from "@/lib/hint";

const text = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Spotify in and out: pick a playlist and build a set from the songs of it
 * you own (with shop links for the rest), or save the current set as a
 * playlist. Signing in lives in Settings.
 */
export function SpotifyDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] max-w-lg flex-col gap-4 overflow-hidden">
        <DialogHeader>
          <DialogTitle>Spotify</DialogTitle>
          <DialogDescription>Selecta plays the files you own: a playlist picks which of them to use.</DialogDescription>
        </DialogHeader>
        {/* Mounted per opening, so nothing stale from the last account shows. */}
        <Body close={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function Body({ close }: { close: () => void }) {
  const [connected, setConnected] = React.useState<boolean | null>(null);
  const [lists, setLists] = React.useState<SpotifyPlaylist[] | null>(null);
  const [picked, setPicked] = React.useState<SpotifyPlaylist | null>(null);
  const [got, setGot] = React.useState<PlaylistImport | null>(null);
  const [picking, setPicking] = React.useState(false);
  const [pickedUp, setPickedUp] = React.useState("");
  const [filter, setFilter] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const st = await api.spotifyStatus();
        if (!alive) return;
        setConnected(st.connected);
        const l = st.connected ? await api.spotifyPlaylists() : null;
        if (alive) setLists(l);
      } catch (e) {
        if (alive) setError(text(e));
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  // Only the last playlist picked may fill the list.
  const turn = React.useRef(0);
  const pick = async (p: SpotifyPlaylist | null) => {
    const me = ++turn.current;
    setPicked(p);
    setGot(null);
    setError(null);
    if (!p) return;
    try {
      const r = await api.spotifyImport(p.id);
      if (me === turn.current) setGot(r);
    } catch (e) {
      if (me === turn.current) setError(text(e));
    }
  };

  if (connected === false) return <p className="text-[12px] text-muted-foreground">Connect your account first: Selecta menu → Settings → Spotify.</p>;

  // The same file can stand twice in a playlist; a set plays it once.
  const owned = [...new Set((got?.tracks ?? []).flatMap((t) => (t.id ? [t.id] : [])))];
  const missing = (got?.tracks ?? []).filter((t) => !t.id);
  const build = () => {
    if (!picked) return;
    useSet.setState({ source: { name: picked.name, ids: owned } });
    close();
    void useSet.getState().build(picked.name, {});
  };

  return (
    <div className="flex min-h-0 flex-col gap-3">
      {error && <p role="alert" className="text-[11px] text-destructive">{error}</p>}
      {!picked ? (
        <>
          <SaveSet />
          <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Find a playlist" aria-label="Find a playlist" className="h-8 text-[12px]" />
          {!lists && !error && <p role="status" className="text-[11px] text-muted-foreground">Reading your playlists…</p>}
          <ul className="flex min-h-0 flex-col overflow-y-auto" aria-label="Your playlists">
            {(lists ?? [])
              .filter((p) => p.name.toLowerCase().includes(filter.trim().toLowerCase()))
              .map((p) => (
                <li key={p.id}>
                  <button type="button" onClick={() => void pick(p)} className="flex w-full items-baseline gap-2 rounded-sm px-2 py-1 text-left text-[12px] outline-none hover:bg-muted focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring">
                    <span className="min-w-0 flex-1 truncate text-foreground">{p.name}</span>
                    <span className="max-w-32 truncate text-[11px] text-muted-foreground">{p.owner}</span>
                    <span className="w-14 text-right font-mono text-[10px] text-muted-foreground">{p.tracks} trk</span>
                  </button>
                </li>
              ))}
          </ul>
        </>
      ) : (
        <>
          <div className="flex items-center gap-2">
            <Button size="xs" variant="ghost" onClick={() => void pick(null)}>← Playlists</Button>
            <span className="min-w-0 flex-1 truncate font-display text-[14px] font-semibold tracking-wide">{picked.name}</span>
            <Button size="xs" variant="accent" disabled={owned.length < 2} onClick={build}>
              Build set{got ? ` (${owned.length})` : ""}
            </Button>
          </div>
          {!got && !error && <p role="status" className="text-[11px] text-muted-foreground">Looking for its songs in your library…</p>}
          {got && (
            <p role="status" className="text-[11px] text-muted-foreground">
              {got.tracks.length - missing.length} of {got.tracks.length} songs are in your library.{got.unread > 0 ? ` The last ${got.unread} weren't read: the playlist is too long.` : ""}
              {missing.length > 0 ? " Get the others:" : ""}
            </p>
          )}
          {missing.length > 0 && (
            <ul className="flex min-h-0 flex-col overflow-y-auto" aria-label="Songs you don't have">
              {missing.map((t, i) => (
                <li key={i} className="flex items-baseline gap-2 border-b border-border/50 px-1 py-1 text-[12px]">
                  <span className="min-w-0 flex-1 truncate" title={`${t.artist} – ${t.title}`}>
                    {t.title} <span className="text-muted-foreground">{t.artist}</span>
                  </span>
                  {t.links.map((l) => (
                    <button key={l.store} type="button" onClick={() => void api.openLink(l.url).catch((e) => setError(text(e)))} className="shrink-0 text-[11px] text-muted-foreground underline underline-offset-2 hover:text-foreground">
                      {l.store}
                    </button>
                  ))}
                </li>
              ))}
            </ul>
          )}
          {missing.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="xs"
                variant="secondary"
                disabled={picking}
                onClick={async () => {
                  setPicking(true);
                  try {
                    const got = await api.pickUpDownloads(missing.map((t) => ({ artist: t.artist, title: t.title })));
                    setPickedUp(got.length ? `Copied ${got.length} song${got.length === 1 ? "" : "s"} into your music folder.` : "None of these are in Downloads yet.");
                    if (got.length) {
                      await useApp.getState().scan();
                      await pick(picked);
                    }
                  } catch (e) {
                    setError(text(e));
                  } finally {
                    setPicking(false);
                  }
                }}
                {...hintProps({ label: "Pick up from Downloads", value: "After buying songs, copy the files from Downloads into your music folder" })}
              >
                {picking ? "Looking…" : "Pick up from Downloads"}
              </Button>
              {pickedUp && <span role="status" className="text-[11px] text-muted-foreground">{pickedUp}</span>}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function SaveSet() {
  const plan = useSet((s) => s.plan);
  const [busy, setBusy] = React.useState(false);
  const [done, setDone] = React.useState<PlaylistExport | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  if (!plan) return null;
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      setDone(await api.spotifyExport(plan.title, plan.tracks.map((t) => t.id)));
    } catch (e) {
      setError(text(e));
    }
    setBusy(false);
  };
  return (
    <div className="flex flex-col gap-1 rounded-sm border border-border p-2">
      <div className="flex items-center gap-2 text-[12px]">
        <span className="min-w-0 flex-1 truncate">
          {plan.title} <span className="text-muted-foreground">{plan.tracks.length} tracks</span>
        </span>
        {done ? (
          <Button size="xs" variant="secondary" onClick={() => void api.openLink(done.url).catch((e) => setError(text(e)))}>Open playlist</Button>
        ) : (
          <Button size="xs" variant="secondary" disabled={busy} onClick={() => void save()}>{busy ? "Saving…" : "Save as playlist"}</Button>
        )}
      </div>
      {done && (
        <p role="status" className="text-[11px] text-muted-foreground">
          Saved {done.added} songs to a private playlist.{done.missing.length > 0 ? ` Not on Spotify: ${done.missing.join("; ")}.` : ""}
        </p>
      )}
      {error && <p role="alert" className="text-[11px] text-destructive">{error}</p>}
    </div>
  );
}

import * as React from "react";
import type { SetTrack } from "@selecta/protocol";
import { Button } from "@/components/dsgn/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/dsgn/dropdown-menu";
import { Input } from "@/components/dsgn/input";
import { Knob } from "@/components/studio/knob";
import { MOVE_LABEL } from "@/lib/decks";
import { onFrame } from "@/lib/frame";
import { useCover } from "@/lib/covers";
import { foldersOf } from "@/lib/folders";
import { hintProps } from "@/lib/hint";
import { getConductor, useSet } from "@/lib/set-store";
import { useApp } from "@/lib/store";
import { DJ_STYLES, styleOf } from "@/lib/styles";
import { switchesTempo } from "@selecta/engine";
import { cn } from "@/lib/utils";
import { SpotifyDialog } from "./spotify-dialog";

const CHIPS: [string, string][] = [
  ["Crazy DnB", "crazy DnB set, double drops"],
  ["Friends over: Bollywood", "my friends are coming, make a bollywood party set"],
  ["Seedhe Maut", "hip hop set, Seedhe Maut and desi hip hop"],
  ["Punjabi bangers", "punjabi party bangers"],
  ["House party", "house party, groovy tech house"],
  ["Liquid sunset", "chill liquid drum and bass for sunset"],
  ["Rapid-fire DnB", "hedex style rapid fire dnb, double drops"],
  ["Bollywood mashups", "bollywood mashups and bootlegs for friends"],
];

type StyleKey = "rapid" | "mashups" | "smooth" | "turntablism";
const STYLES: [StyleKey, string, string][] = [
  ["rapid", "Rapid fire", "Quick mixing: ~40 bars a tune, drop to drop, stacked double drops"],
  ["mashups", "Mashups", "Vocals over other beats: looped hooks, bootlegs, acapella builds"],
  ["smooth", "Smooth", "Long seamless blends, hardly any cuts"],
  ["turntablism", "Scratchy", "Rewinds, backspins, brakes and loop rolls"],
];

/** Stem moves get the accent: they're the moments a set is remembered for. */
const STEM_KINDS = new Set(["acapella_build", "bootleg", "mashup", "vocal_out", "drum_swap"]);

const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;

/**
 * The set: say what you want, then steer it. Idle, the strip is a composer.
 * Playing, the same box changes the set's direction from the next song on, and
 * beside it are the things you'd shout at a DJ: drop it, pull it up, stay on
 * this one, next. The arc below is the whole night, as tall as each song's energy.
 */
export function SetPanel() {
  const { plan, planning, playing, index, error, recent, progress, draft, source } = useSet();
  const { build, play, stop, open, refreshRecent } = useSet.getState();
  const [prompt, setPrompt] = React.useState("");
  const [minutes, setMinutes] = React.useState(0);
  const [chaos, setChaos] = React.useState(-0.05);
  const [dj, setDj] = React.useState<string | null>(null);
  const [spotifyOpen, setSpotifyOpen] = React.useState(false);

  React.useEffect(() => {
    void refreshRecent();
  }, [refreshRecent]);

  const [style, setStyle] = React.useState<Record<StyleKey, boolean>>({ rapid: false, mashups: false, smooth: false, turntablism: false });
  // Only switched-on styles are sent: off means "let the prompt decide".
  const opts = () => ({
    ...(minutes > 0 ? { durationMin: Math.round(minutes) } : {}),
    ...(chaos >= 0 ? { chaos } : {}),
    ...(dj ? { style: dj } : {}),
    ...Object.fromEntries(Object.entries(style).filter(([, on]) => on)),
  });
  const tracks = useApp((s) => s.tracks);
  // The listener's own playlists first, then as many of ours as the row holds.
  const chips = React.useMemo(() => {
    const own = foldersOf(tracks).slice(0, 5).map(({ name }): [string, string] => [name, `${name} set`]);
    return [...own, ...CHIPS].slice(0, 5);
  }, [tracks]);
  const submit = (reroll = false) => {
    const mid = useSet.getState().playing;
    void build(prompt || (source || mid ? "" : (plan?.prompt ?? "")), opts(), reroll).then(() => mid && !useSet.getState().error && setPrompt(""));
  };

  return (
    <section aria-label="Set" className="flex min-w-0 flex-col gap-2 overflow-hidden rounded-lg border border-border bg-card p-2 [contain:layout_paint] will-change-transform">
      <SpotifyDialog open={spotifyOpen} onOpenChange={setSpotifyOpen} />
      <div className="flex items-center gap-2">
        <form
          className="flex min-w-0 flex-1 gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <Input
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder={playing ? "Change direction: harder, more Bollywood, back to dnb…" : "What's the night? Crazy DnB, tech house into hardstyle, Seedhe Maut takeover…"}
            aria-label={playing ? "Change the set's direction" : "Describe the set"}
            className="h-9 text-[14px]"
            {...hintProps(playing ? { label: "Change direction", value: "The songs after the next one are picked again for this", keys: "Enter" } : { label: "Describe the set", value: "Genre, artists, mood, length", keys: "Enter" })}
          />
          <Button type="submit" size="xs" variant={playing ? "secondary" : plan && !prompt ? "secondary" : "accent"} className="h-9 px-4 text-[13px]" disabled={planning || (playing && !prompt.trim())}>
            {planning ? "Building…" : playing ? "Steer" : "Build"}
          </Button>
        </form>
        {playing ? (
          <LiveControls onStop={stop} planned={plan?.intent.chaos ?? 0.5} style={plan?.intent.style ?? null} />
        ) : (
          <>
            {plan && (
              <Button size="xs" variant="accent" className="h-9 px-5 text-[13px]" onClick={() => void play()} {...hintProps({ label: "Play the set", value: "Takes over both main decks" })}>
                Play set
              </Button>
            )}
            <Knob caption="Length" size="sm" label="Set length" min={0} max={120} defaultValue={0} value={minutes} onChange={setMinutes} format={(v) => (v < 2.5 ? "auto (from prompt)" : `${Math.round(v)} min`)} />
            <Knob caption="Chaos" size="sm" label="Chaos" min={-0.05} max={1} defaultValue={-0.05} value={chaos} onChange={setChaos} format={(v) => (v < 0 ? "auto (from prompt)" : `${Math.round(v * 100)}%: ${v > 0.7 ? "slams and double drops" : v > 0.35 ? "mixed" : "smooth blends"}`)} />
          </>
        )}
      </div>

      {/* Styles, presets and past sets are for building one: while a set plays the room goes to the decks. */}
      {!playing && (
        <div className="flex flex-wrap items-center gap-1">
          <StyleMenu value={dj} onChange={setDj} className="h-6 rounded-full px-3 text-[12px] font-medium" />
          <KeepGoing className="h-6 rounded-full px-3 text-[12px] font-medium" />
          <span aria-hidden className="mx-1.5 h-4 w-px bg-border" />
          {STYLES.map(([key, label, hint]) => (
            <button
              key={key}
              type="button"
              aria-pressed={style[key]}
              onClick={() => setStyle((s) => ({ ...s, [key]: !s[key], ...(key === "smooth" && !s.smooth ? { rapid: false, turntablism: false } : {}), ...((key === "rapid" || key === "turntablism") && !s[key] ? { smooth: false } : {}) }))}
              className={cn("h-6 rounded-full border px-3 text-[12px] font-medium", style[key] ? "border-accent bg-accent text-accent-foreground" : "border-border bg-secondary text-foreground hover:border-[var(--ink-faint)]")}
              {...hintProps({ label, value: `${hint}${style[key] ? " · on" : " · off: the prompt decides"}` })}
            >
              {label}
            </button>
          ))}
          <span aria-hidden className="mx-1.5 h-4 w-px bg-border" />
          {chips.map(([label, p]) => (
            <button key={label} type="button" onClick={() => setPrompt(p)} className="h-6 rounded-full px-2 text-[12px] text-muted-foreground hover:bg-secondary hover:text-foreground" {...hintProps({ label: "Use this prompt", value: p })}>
              {label}
            </button>
          ))}
          <div className="ml-auto flex items-center gap-1">
            {source && (
              <span className="flex items-center gap-1.5 rounded-full border border-accent px-2.5 text-[12px]">
                <span className="max-w-64 truncate text-foreground">Only from {source.name}</span>
                <button type="button" onClick={() => useSet.setState({ source: null })} aria-label="Use the whole library again" className="text-muted-foreground hover:text-foreground" {...hintProps({ label: "Use the whole library again" })}>
                  ✕
                </button>
              </span>
            )}
            <button type="button" onClick={() => setSpotifyOpen(true)} className="h-6 rounded-md px-2 text-[12px] text-muted-foreground hover:bg-secondary hover:text-foreground" {...hintProps({ label: "Spotify", value: "Build a set from one of your playlists, or save this set as one" })}>
              Spotify
            </button>
            <DropdownMenu onOpenChange={(o) => o && void refreshRecent()}>
              <DropdownMenuTrigger className="h-6 rounded-md px-2 text-[12px] text-muted-foreground hover:bg-secondary hover:text-foreground" {...hintProps({ label: "Recent sets" })}>
                Recent sets ▾
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="max-h-80 overflow-y-auto">
                <DropdownMenuLabel>Recent sets</DropdownMenuLabel>
                {recent.length === 0 && <DropdownMenuItem disabled>No sets yet</DropdownMenuItem>}
                {recent.map((s) => (
                  <DropdownMenuItem key={s.id} onSelect={() => void open(s.id)}>
                    <span className="truncate">{s.title}</span>
                    <span className="ml-auto pl-3 text-[11px] text-muted-foreground">{s.tracks} songs</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      )}

      {error && <p role="alert" className="text-[12px] text-destructive">{error}</p>}
      {planning && <p role="status" className="truncate text-[12px] text-muted-foreground">{progress.at(-1) ?? "Starting…"}</p>}

      {plan && (
        <>
          <Timeline tracks={plan.tracks} notes={plan.notes} current={playing ? index : -1} />
          <div className="flex min-w-0 items-baseline gap-3 px-0.5 text-[12px] text-muted-foreground">
            <span className="shrink-0 text-[13px] font-semibold text-foreground">{plan.title}</span>
            <span className="shrink-0 tabular-nums">
              {plan.tracks.length} songs, {fmt(plan.estTotalSec)}
              {plan.curated && !draft ? ", picked by the AI" : ""}
            </span>
            {draft && (
              <span className="shrink-0 text-accent" {...hintProps({ label: "Instant draft", value: "Planned by the rules in a moment. Press Play now: Claude's curated order takes over from the next track when it's ready." })}>
                Draft: the AI is still picking
              </span>
            )}
            {!playing && plan.intent.vibe && <span className="shrink truncate italic">{plan.intent.vibe}</span>}
            <Notes notes={plan.notes} />
            {!playing && (
              <button type="button" onClick={() => submit(true)} disabled={planning} className="ml-auto shrink-0 text-foreground underline-offset-4 hover:underline disabled:opacity-50" {...hintProps({ label: "Shuffle the choices", value: "Same prompt, different songs and moves" })}>
                Try another version
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}

const live = "h-9 rounded-md border border-border bg-secondary px-3 text-[13px] font-semibold text-foreground hover:border-[var(--ink-faint)] active:translate-y-px";

/** `quiet`: beside "Drop now", the one button that is filled. */
const switchLook = (on: boolean, quiet = false) => (on ? (quiet ? "border-accent bg-secondary text-accent" : "border-accent bg-accent text-accent-foreground") : "border-border bg-secondary text-foreground hover:border-[var(--ink-faint)]");

/** Which kind of DJ mixes the set. */
function StyleMenu({ value, onChange, className, quiet }: { value: string | null; onChange: (id: string | null) => void; className: string; quiet?: boolean }) {
  const now = styleOf(value);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger className={cn("shrink-0 whitespace-nowrap border", switchLook(!!now, quiet), className)} {...hintProps({ label: "DJ style", value: now ? `${now.label}: ${now.about}` : "Auto: the prompt and the genre decide" })}>
        {now?.label ?? "DJ style"} ▾
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-80">
        <DropdownMenuLabel>Mix it like</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={value ?? "auto"} onValueChange={(v) => onChange(v === "auto" ? null : v)}>
          {[{ id: "auto", label: "Auto", about: "The prompt and the genre decide" }, ...DJ_STYLES].map((s) => (
            <DropdownMenuRadioItem key={s.id} value={s.id} className="group">
              <span className="flex flex-col leading-tight">
                <span className={cn("text-[13px] font-medium", s.id === (value ?? "auto") && "text-accent group-focus:text-accent-foreground")}>{s.label}</span>
                <span className="text-[11.5px] text-muted-foreground group-focus:text-accent-foreground">{s.about}</span>
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The set never runs out while this is on. */
function KeepGoing({ className, quiet }: { className: string; quiet?: boolean }) {
  const on = useSet((s) => s.keepGoing);
  return (
    <button type="button" aria-pressed={on} onClick={() => useSet.getState().setKeepGoing(!on)} className={cn("shrink-0 whitespace-nowrap border", switchLook(on, quiet), className)} {...hintProps({ label: "Keep going", value: `Adds songs of the same kind before the set runs out, until you stop it · ${on ? "on" : "off"}` })}>
      Keep going
    </button>
  );
}

/** What you'd shout at the DJ. Each lands on the next bar. */
function LiveControls({ onStop, planned, style }: { onStop: () => void; planned: number; style: string | null }) {
  const { dropNow, pullUp, stay, skip, steer, restyle } = useSet.getState();
  const [chaos, setChaos] = React.useState(planned);
  React.useEffect(() => setChaos(planned), [planned]);
  // Re-script once the knob rests, not at every step of a drag.
  const wait = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  React.useEffect(() => () => void (wait.current && clearTimeout(wait.current)), []);
  return (
    <div className="flex shrink-0 items-center gap-1" role="group" aria-label="Live controls">
      <button type="button" onClick={dropNow} className={cn(live, "border-transparent bg-accent text-accent-foreground")} {...hintProps({ label: "Drop now", value: "The next bar rolls up and lands on the drop", keys: "G" })}>Drop now</button>
      <button type="button" onClick={pullUp} className={live} {...hintProps({ label: "Pull up", value: "Rewind: the last drop comes round again", keys: "H" })}>Pull up</button>
      <button type="button" onClick={stay} className={live} {...hintProps({ label: "Stay on this one", value: "The next move waits 16 more bars", keys: "J" })}>Stay</button>
      <button type="button" onClick={skip} className={live} {...hintProps({ label: "Next song", value: "Echo out on the next bar", keys: "N" })}>Next</button>
      <Knob
        className="mx-1"
        caption="Chaos"
        size="sm"
        label="Chaos from here on"
        min={0}
        max={1}
        defaultValue={planned}
        value={chaos}
        onChange={(v) => {
          setChaos(v);
          if (wait.current) clearTimeout(wait.current);
          wait.current = setTimeout(() => void steer(v), 700);
        }}
        format={(v) => `${Math.round(v * 100)}%: the moves still to come are planned again`}
      />
      <StyleMenu value={style} onChange={(s) => void restyle(s)} quiet className="h-9 rounded-md px-3 text-[13px] font-semibold" />
      <KeepGoing quiet className="h-9 rounded-md px-3 text-[13px] font-semibold" />
      <button type="button" onClick={onStop} className={live} {...hintProps({ label: "Stop the set" })}>Stop</button>
    </div>
  );
}

/** A note about one song ("4 · Title: what happens there"): it shows on that song's tile. */
const SONG_NOTE = /^\d+ · /;
const noteFor = (notes: string[], title: string) => {
  const n = notes.find((x) => SONG_NOTE.test(x) && x.replace(SONG_NOTE, "").startsWith(`${title}: `));
  return n ? `${n.replace(SONG_NOTE, "").slice(title.length + 2)} · ` : "";
};

/** What the planner has to say about the whole set: one line here, whole in the hint bar. */
function Notes({ notes }: { notes: string[] }) {
  const all = notes.filter((n) => !SONG_NOTE.test(n)).map((n) => n.replace(/^DJ idea · /, "")).join(" ");
  if (!all) return null;
  return (
    <span className="min-w-0 flex-1 truncate" {...hintProps({ label: "Notes", value: all })}>
      {all}
    </span>
  );
}

const switches = (t: SetTrack) => switchesTempo({ beat: 60 / t.bpm, change: t.change });

/** A song's block in the timeline: its cover, tinted by its deck and dark enough under the words. */
function Clip({ id, deck, on, height }: { id: string; deck: string; on: boolean; height: number }) {
  const cover = useCover(id);
  const tint = (strong: number) => `color-mix(in srgb, ${deck} ${strong}%, var(--card))`;
  return (
    <span aria-hidden className="absolute inset-x-0 bottom-0 overflow-hidden" style={{ height: `${height}%`, background: tint(on ? 46 : 20), borderTop: `2px solid ${deck}` }}>
      {cover && <img src={cover} alt="" draggable={false} className="absolute inset-0 h-full w-full object-cover" style={{ opacity: on ? 0.95 : 0.6 }} />}
      {cover && <span className="absolute inset-0" style={{ background: `linear-gradient(to top, ${tint(on ? 30 : 12)} 38%, color-mix(in srgb, ${tint(on ? 30 : 12)} 82%, transparent) 64%, transparent)` }} />}
    </span>
  );
}

function Timeline({ tracks, notes, current }: { tracks: SetTrack[]; notes: string[]; current: number }) {
  const total = tracks.reduce((s, t) => s + Math.max(20, t.estSec), 0);
  const head = React.useRef<HTMLDivElement>(null);

  React.useEffect(
    () =>
      onFrame(() => {
        const el = head.current;
        const c = getConductor();
        const deck = c?.leadDeck;
        if (!el || !c?.running || !deck?.track || current < 0) {
          if (el && el.style.opacity !== "0") el.style.opacity = "0";
          return;
        }
        const t = tracks[current];
        if (!t) return;
        const before = tracks.slice(0, current).reduce((s, x) => s + Math.max(20, x.estSec), 0);
        const span = Math.max(1, t.outBar - t.inBar);
        const frac = Math.min(1, Math.max(0, (deck.bar(deck.heardTime()) - t.inBar) / span));
        if (el.style.opacity !== "1") el.style.opacity = "1";
        // To 0.05%: under a pixel, and it only moves every second or so.
        const left = `${(((before + frac * Math.max(20, t.estSec)) / total) * 100).toFixed(2)}%`;
        if (el.style.left !== left) el.style.left = left;
      }),
    [tracks, current, total],
  );

  return (
    <div className="relative flex h-[4.25rem] shrink-0 items-end gap-px overflow-hidden rounded-md bg-muted" role="list" aria-label="Set timeline">
      {tracks.map((t, i) => {
        const deck = i % 2 === 0 ? "var(--cyan)" : "var(--magenta)";
        const on = i === current;
        const past = i < current;
        return (
          <div
            key={`${t.id}-${i}`}
            role="listitem"
            aria-current={on || undefined}
            className="relative h-full min-w-0 overflow-hidden"
            style={{ flex: `${Math.max(20, t.estSec)} 1 0`, opacity: past ? 0.45 : 1 }}
            {...hintProps({
              label: `${i + 1}. ${t.artist} – ${t.title}`,
              value: `${noteFor(notes, t.title)}${t.genreLabel || "?"} · ${t.bpm.toFixed(1)} BPM${t.change && switches(t) ? ` (switches to ${(60 / t.change.beat).toFixed(0)} at bar ${t.change.bar})` : ""}${t.rate !== 1 ? ` → ${(t.bpm * t.rate).toFixed(1)}` : ""} · ${t.camelot}${t.keyShift ? ` → shifted ${t.keyShift > 0 ? "+" : ""}${t.keyShift} st to mix in key` : ""} · ${fmt(t.estSec)}${t.trans.kind !== "start" ? ` · in by ${(MOVE_LABEL[t.trans.kind] ?? t.trans.kind).toLowerCase()}` : ""}${t.fx.length ? ` · ${t.fx.length} effects` : ""}${(t.layers ?? []).map((l) => ` · loop over bars ${l.fromBar}–${l.toBar}: ${l.reason}`).join("")}`,
            })}
          >
            {/* The arc: each song stands as tall as its energy. */}
            <Clip id={t.id} deck={deck} on={on} height={46 + 54 * t.energy} />
            {(t.layers ?? []).map((l, k) => {
              // Where the loop rides this track, along the clip.
              const span = Math.max(1, (tracks[i + 1]?.trans.enterAt ?? t.outBar) - t.inBar);
              // A loop over a double drop rides the hand-off, past this clip's
              // end: it sits at the clip's right edge (it was clamped away).
              const w0 = Math.min(0.5, Math.max(0.1, (l.toBar - l.fromBar) / span));
              const x = l.overMix ? 1 - w0 : Math.min(1, Math.max(0, (l.fromBar - t.inBar) / span));
              const w = l.overMix ? w0 : Math.min(1 - x, (l.toBar - l.fromBar) / span);
              return <span key={k} aria-hidden className="absolute bottom-0 h-1" style={{ left: `${x * 100}%`, width: `${w * 100}%`, marginBottom: k ? 5 : 0, background: { vocal: "var(--violet)", riff: "var(--warm)", drop: "var(--ink)" }[l.part] }} />;
            })}
            <span className="absolute inset-x-1.5 bottom-1.5 block leading-tight">
              {t.trans.kind !== "start" && <span className={cn("block truncate text-[10px]", STEM_KINDS.has(t.trans.kind) || t.trans.kind === "switch_up" ? "text-accent" : "text-muted-foreground")}>{MOVE_LABEL[t.trans.kind]}</span>}
              <span className="block truncate text-[11.5px] font-semibold text-foreground">{t.title}</span>
            </span>
          </div>
        );
      })}
      <div ref={head} aria-hidden className="pointer-events-none absolute inset-y-0 w-0.5 bg-foreground opacity-0" />
    </div>
  );
}

// Set state: planning, the current plan, and the conductor performing it.
// Kept apart from the deck store so manual DJing and set playback stay
// independent; while a set plays the conductor owns both decks.

import { type AnyDeckId, Conductor, type ConductorEvent, type DeckId, type LayerDeckId } from "@selecta/engine";
import type { Layer, SetEdit, SetPlan, SetSummary } from "@selecta/protocol";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { styleOf } from "./styles";
import { MOVE_LABEL } from "./decks";
import { api, type PlanOptions } from "./api";
import { loadTrackAudio } from "./track-audio";
import { read, useLayout, write } from "./layout";
import { useRecording } from "./recording";
import { getEngine, useApp } from "./store";

interface SetState {
  plan: SetPlan | null;
  /** The plan on screen is the instant rules draft; Claude's curated plan is still coming. */
  draft: boolean;
  planning: boolean;
  /** Live lines from the backend while a set is being planned. */
  progress: string[];
  playing: boolean;
  index: number;
  leadDeck: DeckId | null;
  /** What each loop deck is layering right now (cleared by the strip when it ends). */
  layers: Partial<Record<LayerDeckId, { layer: Layer; host: number }>>;
  recent: SetSummary[];
  /** Build from these tracks only (an imported playlist), until it's cleared. */
  source: { name: string; ids: string[] } | null;
  error: string | null;
  build: (prompt: string, opts: PlanOptions, reroll?: boolean) => Promise<void>;
  open: (id: string) => Promise<void>;
  refreshRecent: () => Promise<void>;
  /** Play the set: from its start, or from eight bars before song `into` comes in. */
  play: (into?: number) => Promise<void>;
  stop: () => void;
  skip: () => void;
  /** The next bar rolls up and lands on a drop: this song's next one, else the next song's. */
  dropNow: () => void;
  /** The last drop again, from its build. */
  pullUp: () => void;
  /** Keep this song on for longer. */
  stay: () => void;
  /** Re-script the moves still to come at another chaos; the songs stay. */
  steer: (chaos: number) => Promise<void>;
  /** Mix the moves still to come like another kind of DJ (null: as the genre has it). */
  restyle: (style: string | null) => Promise<void>;
  /** The set adds songs of the same kind before it runs out, until it's stopped. */
  keepGoing: boolean;
  setKeepGoing: (on: boolean) => void;
  /** Swap, move, take out or add a song. While the set plays, only after the next song. */
  edit: (edit: SetEdit) => Promise<void>;
  /** The set before each edit, oldest first (not while it plays). */
  before: SetPlan[];
  undo: () => void;
}

/** How many songs from the start an edit has to leave alone: those played, the one playing and the next, which is loading. */
export const lockedSongs = (s: Pick<SetState, "playing" | "index">): number => (s.playing ? s.index + 2 : 0);

let conductor: Conductor | null = null;
export const getConductor = (): Conductor | null => conductor;

export const useSet = create<SetState>((set, get) => {
  const onEvent = (e: ConductorEvent) => {
    const status = useApp.getState().setStatus;
    const plan = get().plan;
    if (e.type === "track") {
      set({ index: e.index, leadDeck: e.deck });
      const t = plan?.tracks[e.index];
      if (t) syncDeckView(e.deck, t.id, t.artist, t.title);
      if (t) useRecording.getState().noteTrack(t.artist, t.title, t.trans.kind);
      void addMore();
    } else if (e.type === "transition") {
      const t = plan?.tracks[e.index];
      // The incoming deck is audible from now on, so its lane header updates now, not at the handover.
      if (t) syncDeckView(e.deck, t.id, t.artist, t.title);
      const pct = (e.rate - 1) * 100;
      status(`${e.kind.replace("_", " ")} → ${t?.title ?? ""}${Math.abs(pct) > 0.01 ? ` (${pct > 0 ? "+" : ""}${pct.toFixed(2)}%)` : ""}`);
    } else if (e.type === "fx") {
      const label = e.fx.replace(":", " ").replace(/_/g, " ");
      status(`✦ ${label}: ${e.reason}`);
    } else if (e.type === "layer") {
      set({ layers: { ...get().layers, [e.deck]: { layer: e.layer, host: e.index } } });
      syncDeckView(e.deck, e.layer.id, e.layer.artist, e.layer.title);
      const what = { vocal: "vocal hook", riff: "riff", drop: "drop" }[e.layer.part];
      if (e.layer.part === "drop") status(`⟲ triple drop: ${e.layer.title} joins on deck ${e.deck}`);
      else status(`⟲ ${e.layer.kind}: ${e.layer.title} ${what} on deck ${e.deck}`);
    } else if (e.type === "postponed") status("Next track still decoding; holding this one for another phrase.");
    else if (e.type === "end") {
      set({ playing: false, leadDeck: null });
      useLayout.getState().setStopped();
      status("Set complete.");
    } else if (e.type === "error") status(e.message);
  };

  // With two songs to go there is time to plan, and to decode what comes.
  let adding = false;
  const addMore = async () => {
    const c = conductor;
    const cur = c?.plan;
    if (!c || !cur || !get().keepGoing || !get().playing || adding || c.index < cur.tracks.length - 2) return;
    adding = true;
    const last = cur.tracks.length - 1;
    const status = useApp.getState().setStatus;
    try {
      const tail = await api.planMore(cur.intent, cur.tracks[last]!, cur.tracks.map((t) => t.id), get().source?.ids);
      // Stopped, steered or switched off meanwhile: this answer is for a set that's gone.
      if (conductor?.plan !== cur || cur.tracks.length - 1 !== last || !get().playing || !get().keepGoing) return;
      // Asked during the very last song, its new exit may already have gone by.
      const bar = c.index === last ? (c.leadDeck?.bar() ?? 0) : 0;
      const exit = tail[1]?.trans.fromBar ?? 0;
      if (exit < bar + 8) return status("Too late to add songs after this one: turn Keep going on a song earlier.");
      const merged: SetPlan = { ...cur, tracks: [...cur.tracks.slice(0, last), ...tail] };
      merged.estTotalSec = merged.tracks.reduce((s, t) => s + t.estSec, 0);
      if (!c.adopt(structuredClone(merged), last)) return;
      set({ plan: merged });
      void api.stemsPrioritise(tail.map((t) => t.id)).catch(() => {});
      status(`Keeping it going: ${tail.length - 1} more songs.`);
    } catch (e) {
      status(`Couldn't add more songs: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      adding = false;
    }
  };

  /** Re-script the moves still to come with something about the intent changed. */
  const respin = async (change: Partial<SetPlan["intent"]>, what: string) => {
    const c = conductor;
    if (!c?.plan || !get().playing || get().planning) return;
    set({ planning: true });
    try {
      const plan = await spliceIntoPlaying({ ...c.plan, intent: { ...c.plan.intent, ...change } }, what);
      if (plan) set({ plan });
      else useApp.getState().setStatus("Too late for the next move; try again after it.");
    } finally {
      set({ planning: false });
    }
  };

  const ensureConductor = () => {
    conductor ??= new Conductor(getEngine(), {
      loadTrack: (t) => loadTrackAudio(t),
      onEvent,
    });
    return conductor;
  };

  return {
    plan: null,
    draft: false,
    planning: false,
    progress: [],
    playing: false,
    index: 0,
    leadDeck: null,
    layers: {},
    recent: [],
    source: null,
    error: null,
    before: [],

    build: async (prompt, opts, reroll) => {
      const source = get().source;
      prompt = prompt.trim() || (source?.name ?? "");
      if (!prompt) return set({ error: "Describe the set you want first." });
      if (get().planning) return;
      set({ planning: true, error: null, progress: [] });
      const unlisten = await listen<string>("plan-progress", (e) => set((s) => ({ progress: [...s.progress, e.payload] }))).catch(() => () => {});
      const seeded = { ...opts, ...(source ? { only: source.ids } : {}), ...(reroll ? { seed: Date.now() } : {}) };
      // Claude takes a while (and sometimes fails): put an instant rules draft
      // on screen first, playable at once; the curated plan takes over from it.
      let curated = false;
      if (!opts.noAi && !get().playing) {
        void api
          .aiStatus()
          .then((ai) => (ai.available ? api.planSet(prompt, { ...seeded, draft: true }) : null))
          .then((d) => {
            if (d && !curated && get().planning && !get().playing) set({ plan: d, draft: true, index: 0 });
          })
          .catch(() => {});
      }
      try {
        let plan = await api.planSet(prompt, seeded);
        curated = true;
        // While a set plays, a new plan takes over from the next track: the
        // draft's curated version, or a change of direction typed mid-set.
        if (get().playing && conductor?.plan) plan = (await spliceIntoPlaying(plan, get().draft ? "Claude's curation took over" : "New direction")) ?? conductor.plan;
        set({ plan, before: [], draft: false, index: get().playing ? get().index : 0 });
        // Separate this set's stems first, so its mashup moves have their vocals in time.
        void api.stemsPrioritise(plan.tracks.map((t) => t.id)).catch(() => {});
        useApp.getState().setStatus(`${plan.title}: ${plan.tracks.length} tracks, about ${Math.round(plan.estTotalSec / 60)} min.`);
        void get().refreshRecent();
      } catch (e) {
        curated = true;
        const msg = e instanceof Error ? e.message : String(e);
        // A failed curation leaves the draft standing: it is a whole set already.
        if (get().draft) useApp.getState().setStatus(`Claude couldn't curate this one (${msg}); keeping the rules draft.`);
        else set({ error: msg });
      } finally {
        unlisten();
        set({ planning: false, draft: false });
      }
    },

    open: async (id) => {
      const plan = await api.set(id);
      set({ plan, before: [], index: 0, source: null });
      void api.stemsPrioritise(plan.tracks.map((t) => t.id)).catch(() => {});
    },
    refreshRecent: async () => set({ recent: await api.sets().catch(() => []) }),

    play: async (into) => {
      const plan = get().plan;
      if (!plan) return;
      try {
        set({ playing: true, error: null, before: [] });
        // The conductor mutates cue points (skips, postponements); give it its own copy.
        useLayout.getState().setStarted();
        const c = ensureConductor();
        c.keylock = useApp.getState().settings?.keylock ?? true;
        const next = into ? plan.tracks[into] : undefined;
        if (into && next) await c.start(structuredClone(plan), into - 1, Math.max(plan.tracks[into - 1]!.inBar, Math.min(next.trans.fromBar, next.trans.enterAt) - 8));
        else await c.start(structuredClone(plan));
      } catch (e) {
        set({ playing: false, error: e instanceof Error ? e.message : String(e) });
      }
    },
    stop: () => {
      conductor?.stop();
      useLayout.getState().setStopped();
      set({ playing: false, leadDeck: null });
      for (const id of ["A", "B"] as const) useApp.setState((s) => ({ decks: { ...s.decks, [id]: { ...s.decks[id], playing: false } } }));
    },
    skip: () => {
      const status = useApp.getState().setStatus;
      void conductor?.skip().then((r) => {
        if (r === "rushed") status("Skipping: finishing this transition on the next bar.");
        else if (r === "soon") status("The next transition is only a few bars away; letting it play.");
        else if (r === "cut") status("Skipping: echo out on the next bar.");
        else if (r === "busy") status("Already on the way to the next track.");
      });
    },
    dropNow: () => {
      if (!conductor) return;
      // The next song may still be decoding: say so rather than seem deaf.
      const slow = setTimeout(() => useApp.getState().setStatus("Getting the next song's drop ready…"), 400);
      void conductor.dropNow().then((r) => (clearTimeout(slow), useApp.getState().setStatus({ drop: "Rolling into the drop.", next: "The next song's drop slams in on the bar.", busy: "A move is already on its way.", none: "No drop left to go to." }[r])));
    },
    pullUp: () => {
      const r = conductor?.pullUp();
      if (r) useApp.getState().setStatus({ ok: "Pull up! The last drop comes round again.", busy: "A move is already on its way.", none: "No drop to go back to yet." }[r]);
    },
    stay: () => {
      const r = conductor?.stay();
      // The countdown reads the conductor's plan; the timeline shows this copy.
      if (r) useApp.getState().setStatus({ ok: "Staying on this one for longer.", busy: "The next move is already on its way.", none: "The next move already comes at this song's end: there's nothing more of it to play." }[r]);
    },
    edit: async (edit) => {
      const status = useApp.getState().setStatus;
      const { playing, plan: shown, planning, draft } = get();
      const c = conductor;
      const cur = playing ? c?.plan : shown;
      if (!cur || draft) return;
      if (planning) return status("One change at a time: the last one is still being worked in.");
      const was = edit.kind === "add" ? null : cur.tracks[edit.at];
      set({ planning: true });
      try {
        const plan = await api.planEdit(cur, edit, lockedSongs(get()), !playing);
        if (get().playing !== playing || (playing ? c?.plan : get().plan) !== cur) return status("The set changed meanwhile: try that again.");
        if (playing) {
          const same = plan.tracks.findIndex((t, i) => t.id !== cur.tracks[i]?.id);
          const from = (edit.kind === "enter" ? edit.at : same < 0 ? plan.tracks.length : same) - 1;
          if (!c || c.index >= from || !c.adopt(structuredClone(plan), from)) return status("Too late for that one: its hand-over is being set up.");
          set({ plan });
        } else set((s) => ({ plan, before: [...s.before, cur].slice(-20) }));
        void api.stemsPrioritise(plan.tracks.map((t) => t.id)).catch(() => {});
        const now = "id" in edit ? plan.tracks.find((t) => t.id === edit.id) : null;
        status(
          { swap: `“${now?.title}” plays instead of “${was?.title}”.`, remove: `“${was?.title}” is out.`, move: `“${was?.title}” moved.`, enter: `“${was?.title}” comes in by ${(MOVE_LABEL[edit.kind === "enter" ? edit.how : ""] ?? "").toLowerCase()}.`, add: `“${now?.title}” is in, as song ${plan.tracks.findIndex((t) => t === now) + 1}.` }[edit.kind] +
            (edit.kind === "enter" ? "" : " The hand-overs around it are planned again."),
        );
      } catch (e) {
        status(e instanceof Error ? e.message : String(e));
      } finally {
        set({ planning: false });
      }
    },
    undo: () => {
      const plan = get().before.at(-1);
      if (!plan || get().playing || get().planning) return;
      set((s) => ({ plan, before: s.before.slice(0, -1) }));
      void api.saveSet(plan).catch(() => {});
      useApp.getState().setStatus("The last change is taken back.");
    },
    steer: (chaos) => respin({ chaos }, `Chaos ${Math.round(chaos * 100)}%`),
    restyle: (style) => respin({ style }, styleOf(style)?.label ?? "The genre's own style"),
    keepGoing: read("selecta.keepGoing", "0") === "1",
    setKeepGoing: (on) => {
      write("selecta.keepGoing", on ? "1" : "0");
      set({ keepGoing: on });
      if (on) void addMore();
    },
  };
});

/**
 * A new plan while one is playing (the curated one, or a change of
 * direction): keep everything up to the next (already loading) track,
 * re-script the new order after it,
 * and hand the result to the conductor. Returns the plan now playing, or
 * null if the conductor moved on in the meantime (the draft keeps playing).
 */
async function spliceIntoPlaying(final: SetPlan, what: string): Promise<SetPlan | null> {
  const c = conductor;
  if (!c?.plan) return null;
  const k = Math.min(c.index + 1, c.plan.tracks.length - 1);
  const locked = c.plan.tracks.slice(0, k + 1);
  const ids = new Set(locked.map((t) => t.id));
  const rest = final.tracks.map((t) => t.id).filter((id) => !ids.has(id));
  try {
    const tail = await api.planSplice(final.intent, locked[k]!, rest);
    const merged: SetPlan = { ...final, tracks: [...locked.slice(0, k), ...tail] };
    merged.estTotalSec = merged.tracks.reduce((s, t) => s + t.estSec, 0);
    if (!c.adopt(structuredClone(merged), k)) return null;
    useApp.getState().setStatus(`${what}, from after “${locked[k]!.title}”.`);
    return merged;
  } catch (e) {
    console.warn("couldn't splice the curated plan in:", e);
    return null;
  }
}

/** Mirror conductor-loaded tracks into the deck lanes' header state. */
function syncDeckView(id: AnyDeckId, trackId: string, artist: string, title: string) {
  const d = getEngine().all[id];
  useApp.setState((s) => ({
    decks: { ...s.decks, [id]: { ...s.decks[id], trackId, artist, title, analysis: d.track?.analysis ?? null, loading: false, playing: true, rate: d.rate, error: null } },
  }));
}

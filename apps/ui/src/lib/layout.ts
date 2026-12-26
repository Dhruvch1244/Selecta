// Layout preferences (per machine, so localStorage). One dock under the
// booth holds the library or the effects; it gives its room to the waveforms
// when it's shut, and swaps the library for the effects while a set plays.

import { create } from "zustand";

export type DockTab = "library" | "fx";

export const read = (k: string, d: string) => {
  try {
    return localStorage.getItem(k) ?? d;
  } catch {
    return d;
  }
};
export const write = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* storage unavailable: preference lasts this session */
  }
};

/** Seconds of music on screen each side of the playhead. */
export const ZOOMS = [2, 3, 4, 6, 9, 14] as const;

/** Up to this window height an open dock takes the console's place (App.tsx has the same number in its media query). */
const SHORT = 840;

interface Layout {
  dock: DockTab | null;
  autoHideLibrary: boolean;
  /** What a starting set put away (so stopping it brings it back). */
  putAway: boolean;
  /** The full-screen stage view is up (session only: it never opens by itself on launch). */
  stageOpen: boolean;
  keysOpen: boolean;
  zoom: number;
  toggleStage: () => void;
  toggleKeys: () => void;
  /** Open a tab, or shut the dock if it's the one showing. */
  toggleDock: (t: DockTab) => void;
  setAutoHide: (v: boolean) => void;
  zoomBy: (steps: number) => void;
  setStarted: () => void;
  setStopped: () => void;
}

export const useLayout = create<Layout>((set, get) => ({
  dock: ((d) => (d === "library" || d === "fx" ? d : null))(read("selecta.dock", "library")),
  autoHideLibrary: read("selecta.autoHideLibrary", "1") === "1",
  putAway: false,
  stageOpen: false,
  keysOpen: false,
  zoom: Math.min(ZOOMS.length - 1, Math.max(0, Number(read("selecta.zoom", "2")) || 0)),
  toggleStage: () => set({ stageOpen: !get().stageOpen }),
  toggleKeys: () => set({ keysOpen: !get().keysOpen }),
  toggleDock: (t) => {
    const dock = get().dock === t ? null : t;
    write("selecta.dock", dock ?? "shut");
    set({ dock, putAway: false });
  },
  setAutoHide: (v) => {
    write("selecta.autoHideLibrary", v ? "1" : "0");
    set({ autoHideLibrary: v });
  },
  zoomBy: (steps) => {
    const zoom = Math.min(ZOOMS.length - 1, Math.max(0, get().zoom + steps));
    write("selecta.zoom", String(zoom));
    set({ zoom });
  },
  setStarted: () => {
    // In a short window the dock would sit where the decks are: shut it instead.
    if (get().autoHideLibrary && get().dock === "library") set({ dock: innerHeight > SHORT ? "fx" : null, putAway: true });
  },
  setStopped: () => {
    if (get().putAway) set({ dock: "library", putAway: false });
  },
}));

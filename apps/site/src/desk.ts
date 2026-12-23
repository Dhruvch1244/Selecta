import { type Booth, MOVES } from "./moves";
import { STEMS } from "./music";

/**
 * The app's booth as a list of controls. The 3D console is built from it, the
 * pointer is matched against it, and the same list makes the plain buttons
 * that a keyboard, a screen reader or a browser without WebGL uses.
 */
export interface Control {
  id: string;
  /** Said in full ("Deck A, mute drums"); the cap has room for `cap` only. */
  label: string;
  cap: string;
  kind: "button" | "knob" | "fader" | "cross" | "platter";
  deck: 0 | 1 | null;
  colour: "cyan" | "magenta" | "warm" | "violet";
  /** Centre and size on the console's top, in its own units (x right, z towards you). */
  x: number;
  z: number;
  w: number;
  d: number;
}
export interface Layout {
  tall: boolean;
  w: number;
  d: number;
  /** Middle of the console, front to back. */
  z: number;
  /** The screen standing at the back: its width and height. */
  screen: { w: number; h: number };
  controls: Control[];
}

const KNOBS = ["High", "Mid", "Low", "Filter"] as const;
const LOOPS = [["½", 0.5], ["1", 1], ["2", 2], ["4", 4]] as const;
/** The app's names for them, and the page's moves behind them. */
const TRICKS = [["Pull up", "Rewind"], ["Brake", "Tape stop"], ["Roll", "Loop roll"], ["Echo", "Echo out"]] as const;
const MIXER = [["Drop", "Double drop", "Drop both songs together"], ["Style", "Switch up", "Switch up into another style"], ["Auto", "auto", "Let it mix by itself"]] as const;
const STEM_CAP = { drums: "Drums", bass: "Bass", music: "Synth", vocals: "Voice" } as const;

/** Desktop: decks either side of the mixer, as in the app. Tall (a phone): the same parts, stacked, big enough for a thumb. */
export function layout(tall: boolean): Layout {
  const c: Control[] = [];
  const S = tall ? { row: -1.55, step: 0.8, d: 0.68, w: 3.4, x: 1.78, px: 1.78, pz: -3.6, r: 1.55 } : { row: -1.55, step: 0.62, d: 0.52, w: 2.95, x: 2.98, px: 6.15, pz: 0, r: 1.6 };
  for (const deck of [0, 1] as const) {
    const [n, colour, side] = deck ? (["b", "magenta", 1] as const) : (["a", "cyan", -1] as const);
    const D = deck ? "Deck B" : "Deck A";
    const row = (k: number, items: { id: string; cap: string; label: string }[], tint: Control["colour"] = colour) => {
      const w = S.w / items.length;
      items.forEach((it, i) => c.push({ ...it, id: `${n}.${it.id}`, label: `${D}, ${it.label}`, kind: "button", deck, colour: tint, x: side * S.x - S.w / 2 + w * (i + 0.5), z: S.row + k * S.step, w: w - 0.09, d: S.d }));
    };
    c.push({ id: `${n}.platter`, label: `${D}, platter: drag to scratch`, cap: "", kind: "platter", deck, colour, x: side * S.px, z: S.pz, w: 2 * S.r, d: 2 * S.r });
    row(0, [{ id: "play", cap: deck ? "Play B" : "Play A", label: "play" }]);
    row(1, LOOPS.map(([cap, len]) => ({ id: `loop.${len}`, cap, label: `loop ${cap} ${len > 1 ? "beats" : "beat"}` })), "warm");
    for (const k of [0, 1]) row(2 + k, [1, 2, 3, 4].map((i) => ({ id: `pad.${4 * k + i}`, cap: ["Start", "2", "3", "4", "Drop", "6", "7", "8"][4 * k + i - 1]!, label: `jump to bar ${4 * k + i}` })));
    row(4, STEMS.map((s, i) => ({ id: `stem.${i}`, cap: STEM_CAP[s], label: STEM_CAP[s].toLowerCase() })));
    row(5, TRICKS.map(([cap, move]) => ({ id: `move.${move}`, cap, label: cap.toLowerCase() })), "warm");
    KNOBS.forEach((k, i) => {
      const at = tall ? { x: side * S.x + (i - 1.5) * 0.85, z: 3.32 } : { x: side * 0.56, z: -1.62 + i * 0.6 };
      c.push({ ...at, id: `${n}.knob.${i}`, label: `${D}, ${k.toLowerCase()}`, cap: k, kind: "knob", deck, colour, w: tall ? 0.72 : 0.54, d: tall ? 0.72 : 0.54 });
    });
    if (!tall) c.push({ id: `${n}.fader`, label: `${D}, volume`, cap: "", kind: "fader", deck, colour, x: side * 1.13, z: -0.72, w: 0.5, d: 2.1 });
  }
  const mw = tall ? 6.9 : 2.6;
  MIXER.forEach(([cap, move, label], i) => c.push({ id: `mix.${move}`, label, cap, kind: "button", deck: null, colour: move === "auto" ? "violet" : "warm", x: (i - 1) * (mw / 3), z: tall ? 4.35 : 0.95, w: mw / 3 - 0.09, d: S.d }));
  c.push({ id: "cross", label: "Crossfader, A to B", cap: "", kind: "cross", deck: null, colour: "warm", x: 0, z: tall ? 5.2 : 1.6, w: tall ? 5.6 : 2.3, d: 0.6 });
  return tall ? { tall, w: 7.3, d: 11.2, z: 0.2, screen: { w: 7.1, h: 1.7 }, controls: c } : { tall, w: 15.9, d: 4.2, z: 0, screen: { w: 15.6, h: 2.1 }, controls: c };
}

const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));
const deckOf = (id: string): 0 | 1 => (id.startsWith("b.") ? 1 : 0);

/** What the hands have set. Moves drive `Booth`; this is laid over it, so a muted voice stays muted through a drop. */
export class Desk {
  readonly on: [boolean, boolean] = [true, true];
  readonly fader: [number, number] = [1, 1];
  /** High, mid, low, filter: -1..1, 0 in the middle. */
  readonly knobs: [number[], number[]] = [[0, 0, 0, 0], [0, 0, 0, 0]];
  readonly stems: [number[], number[]] = [[1, 1, 1, 1], [1, 1, 1, 1]];
  /** The loop held on the decks: which button, or none. */
  loop = "";
  auto = false;
  private shown = 0;

  constructor(private b: Booth, private host: { move: (i: number) => void; stop: () => void; auto: () => void; play: () => boolean }) {}

  /** Gain the hands leave a stem of a deck. */
  level(deck: 0 | 1, stem: number): number {
    return (this.on[deck] ? 1 : 0) * this.fader[deck] * this.stems[deck][stem]!;
  }

  press(id: string): void {
    const d = deckOf(id);
    const [, what, arg = ""] = /^(?:[ab]\.|mix\.)?([^.]+)(?:\.(.+))?$/.exec(id) ?? [];
    const { t } = this.b;
    if (id === "mix.auto") return this.host.auto();
    if (id.startsWith("mix.") || what === "move") {
      this.letGo();
      return this.host.move(MOVES.findIndex((m) => m.name === (what === "move" ? arg : what)));
    }
    if (what === "play") {
      // Press play on a silent page and it plays; after that it is the deck's own button.
      if (!this.host.play()) this.on[d] = !this.on[d];
    } else if (what === "stem") this.stems[d][Number(arg)] = this.stems[d][Number(arg)] ? 0 : 1;
    else if (what === "pad") {
      this.host.stop();
      this.letGo();
      // Lands in time: the same place in the beat, in another bar.
      t.jump(Number(arg) - 1 + (t.pos % 0.25));
      this.b.punch = 0.8;
    } else if (what === "loop") {
      this.host.stop();
      const again = this.loop === id;
      this.letGo();
      if (again) return;
      t.setLoop(Math.floor(t.pos * 4) / 4, Number(arg) / 4);
      this.loop = id;
    }
  }
  /** Out of the loop, if the hands hold one. */
  letGo() {
    if (!this.loop) return;
    this.loop = "";
    this.b.t.endLoop();
  }

  /** 0..1 for faders and the crossfader, -1..1 for knobs. */
  set(id: string, v: number): void {
    const d = deckOf(id);
    if (id === "cross") {
      this.host.stop();
      const x = clamp(v, 0, 1);
      // Both full in the middle, as the app's is.
      this.b.deck = [Math.min(1, 2 - 2 * x), Math.min(1, 2 * x)];
      this.b.stems = [[1, 1, 1, 1], [1, 1, 1, 1]];
      this.b.lead = x > 0.5 ? 1 : 0;
    } else if (id.endsWith("fader")) this.fader[d] = clamp(v, 0, 1);
    else if (id.includes("knob")) {
      // A knob clicks into its middle.
      const x = clamp(v, -1, 1);
      this.knobs[d][Number(id.split(".")[2])] = Math.abs(x) < 0.06 ? 0 : x;
    }
  }
  get(id: string): number {
    const d = deckOf(id);
    if (id === "cross") {
      const [a, b] = this.b.deck;
      // (Both down, in the breath before a drop: it stays where it was.)
      if (a || b) this.shown = a >= b ? b / 2 / a : 1 - a / 2 / b;
      return this.shown;
    }
    if (id.endsWith("fader")) return this.fader[d];
    return this.knobs[d][Number(id.split(".")[2])] ?? 0;
  }
  /** Is this button lit? */
  lit(id: string, move: number): boolean {
    const d = deckOf(id);
    if (id === "mix.auto") return this.auto;
    if (id.endsWith(".play")) return this.on[d];
    if (id.includes(".loop.")) return this.loop === id;
    if (id.includes(".stem.")) return !!this.stems[d][Number(id.split(".")[2])];
    if (id.includes(".pad.")) return this.on[d] && Math.floor(this.b.t.pos) === Number(id.split(".")[2]) - 1;
    const name = id.startsWith("mix.") ? id.slice(4) : id.split(".move.")[1];
    return move >= 0 && MOVES[move]!.name === name && (id.startsWith("mix.") || this.b.lead === d);
  }
  /** What a control reads, in words. */
  say(c: Control): string {
    if (c.kind === "cross") {
      const v = this.get(c.id);
      return v < 0.02 ? "Deck A" : v > 0.98 ? "Deck B" : Math.abs(v - 0.5) < 0.03 ? "Both decks" : `${Math.round((1 - v) * 100)}% A, ${Math.round(v * 100)}% B`;
    }
    if (c.kind === "fader") return `${Math.round(this.get(c.id) * 100)}%`;
    if (c.kind !== "knob") return "";
    const v = this.get(c.id);
    if (!v) return c.cap === "Filter" ? "open" : "flat";
    if (c.cap === "Filter") return `${v < 0 ? "low-pass" : "high-pass"} ${Math.round(Math.abs(v) * 100)}%`;
    return `${v > 0 ? "+" : ""}${eqDb(v).toFixed(0)} dB`;
  }
}

/** An EQ knob in dB: a cut goes deep, a boost doesn't. */
export const eqDb = (v: number) => (v < 0 ? v * 28 : v * 6);
/** The one-knob filter: left closes from the top, right from the bottom. */
export const filterHz = (v: number): [low: number, high: number] => [v < 0 ? 20000 * (180 / 20000) ** -v : 20000, v > 0 ? 20 * (3500 / 20) ** v : 20];

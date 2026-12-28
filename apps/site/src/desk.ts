import { type Booth, MOVES } from "./moves";

/**
 * The app's window as a list of controls, in the app's own pixels (1440 wide).
 * The 3D console is built from it, the pointer is matched against it, and the
 * same list makes the plain buttons that a keyboard, a screen reader or a
 * browser without WebGL uses.
 */
export type Tint = "cyan" | "magenta" | "warm" | "violet" | "ink";
export interface Control {
  id: string;
  /** Said in full ("Deck A, mute drums"); the cap has room for `cap` only. */
  label: string;
  cap: string;
  /** What the cap says while it is lit, when that is something else (Play, Pause). */
  capOn?: string;
  kind: "button" | "knob" | "fader" | "cross" | "platter" | "strip";
  deck: 0 | 1 | null;
  colour: Tint;
  /** Lit all over, or a tinted face with a bright edge (the app's pads and stems). */
  soft?: boolean;
  /** Which part of the console it is on: the desk, or the screen standing behind it. */
  on: "desk" | "screen";
  /** Only there while the dock shows this tab. */
  tab?: "fx" | "crates";
  /** Centre and size on its part, in console units (x right, z towards you). */
  x: number;
  z: number;
  w: number;
  d: number;
}
export interface Word {
  text: string;
  /** Its left edge, middle or right edge, by `align`. */
  x: number;
  z: number;
  /** Height of the type, in the app's pixels. */
  size: number;
  colour: Tint | "soft";
  align?: "left" | "center" | "right";
  face?: "display" | "mono";
  on: "desk" | "screen";
}
export interface Box {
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
  /** The app's panels, and the mixer's strips lying on them. */
  panels: (Box & { on: "desk" | "screen"; raised?: boolean })[];
  words: Word[];
  /** Meters: which strip (0-3: A, B, C, D; 4: main). */
  meters: (Box & { strip: number })[];
  /** The two songs scrolling past the line. */
  waves: Box;
  /** Room for a deck's song and tempo. */
  heads: (Box & { deck: 0 | 1 })[];
  /** Room for what the app is doing. */
  news: Box;
}

/** The app's pixels in one unit of the console. */
export const PX = 90;
export const STRIPS = ["A", "B", "C", "D"] as const;
const COLOUR_OF = ["cyan", "magenta", "violet", "warm"] as const;
/** By number, as the mixer keeps them; Trim is on top but came last. */
const KNOBS = ["High", "Mid", "Low", "Filter", "Trim"] as const;
const LOOPS = [["½", 0.5], ["1", 1], ["2", 2], ["4", 4], ["8", 8], ["16", 16]] as const;
const CUES = ["Start", "Bar 2", "Bar 3", "Bar 4", "Drop", "Bar 6", "Bar 7", "Bar 8"] as const;
/** The app's names for them, and the page's moves behind them. */
const TRICKS = [["Pull up", "Rewind"], ["Spin", "Spin"], ["Brake", "Tape stop"], ["Echo", "Echo out"]] as const;
/** The app's three stems, in the page's four voices (drums, bass, synth, voice). */
const STEMS = [["Vocal", [3]], ["Music", [1, 2]], ["Drums", [0]]] as const;
/** What the set's button row asks for. */
const SET = [["Steer", "steer", 60, "Another kind of night"], ["Drop now", "Double drop", 84, "Drop both songs together, now"], ["Pull up", "Rewind", 66, "Pull it up and drop it again"], ["Stay", "stay", 52, "Stay on this song longer"], ["Next", "Switch up", 52, "On to the next style"]] as const;
/** The dock's pads: the page's moves, by the app's names. */
const PADS = ["Double drop", "Trade", "Loop roll", "Chop in", "Melt", "Drum swap", "Switch up", "Echo out", "Tape stop", "Rewind"] as const;
/** How far a tempo fader goes, as the app's: past 8% a voice stops sounding like itself. */
export const TEMPO = 0.08;
/** What the page can be asked for, and the crates each goes round. */
export const NIGHTS = [
  { say: "house into drum & bass, a bit of everything", tour: [0, 7, 4, 6, 5, 3, 1, 2] },
  { say: "dark warehouse, techno and rave only", tour: [1, 6] },
  { say: "friends over for bhangra, then garage", tour: [5, 2, 3] },
  { say: "crazy dnb set, no breaks", tour: [4, 3, 4, 6] },
  { say: "150 and up: hardstyle into drum & bass", tour: [7, 4] },
] as const;

type Put = Omit<Control, "x" | "z" | "w" | "d" | "on">;

/** The app at 1440 x 900: its decks, mixer and dock lie on the desk, its set and waveforms stand behind. */
function wide(crates: readonly { name: string; titles: readonly string[] }[]): Layout {
  const DEPTH = 406;
  const c: Control[] = [];
  const words: Word[] = [];
  const panels: Layout["panels"] = [];
  const meters: Layout["meters"] = [];
  /** A box given by its left, top, width and height in the app's pixels. */
  const box = (x: number, y: number, w: number, h: number, screen = 0) => ({ x: (x + w / 2 - 720) / PX, z: (y + h / 2 - (screen || DEPTH / 2)) / PX, w: w / PX, d: h / PX });
  const add = (x: number, y: number, w: number, h: number, k: Put) => c.push({ ...k, on: "desk", ...box(x, y, w, h) });
  const word = (text: string, x: number, y: number, size: number, colour: Word["colour"], more: Partial<Word> = {}) => words.push({ text, size, colour, x: (x - 720) / PX, z: (y - DEPTH / 2) / PX, on: "desk", ...more });

  panels.push({ on: "desk", ...box(6, 0, 501, 312) }, { on: "desk", ...box(513, 0, 414, 312) }, { on: "desk", ...box(933, 0, 501, 312) }, { on: "desk", ...box(6, 318, 1428, 88) });

  for (const deck of [0, 1] as const) {
    const [n, colour, D] = deck ? (["b", "magenta", "Deck B"] as const) : (["a", "cyan", "Deck A"] as const);
    // Deck B is deck A in a mirror, but its buttons still read left to right.
    const left = deck ? 942 : 245;
    const row = (y: number, h: number, items: readonly (readonly [w: number, id: string, cap: string, label: string, more?: Partial<Put>])[], gap = 4) => {
      let x = left;
      const all = items.reduce((s, i) => s + i[0], 0);
      const room = 253 - gap * (items.length - 1);
      for (const [w, id, cap, label, more] of items) {
        const px = (w / all) * room;
        add(x, y, px, h, { id: `${n}.${id}`, cap, label: `${D}, ${label}`, kind: "button", deck, colour, ...more });
        x += px + gap;
      }
    };
    add(deck ? 1235 : 15, 78, 190, 190, { id: `${n}.platter`, label: `${D}, platter: drag to scratch`, cap: "", kind: "platter", deck, colour });
    // The tempo fader stands between the platter and the buttons.
    add(deck ? 1202 : 212, 44, 26, 240, { id: `${n}.tempo`, label: `${D}, tempo`, cap: "Tempo", kind: "fader", deck, colour });
    word("Tempo", deck ? 1215 : 225, 294, 10, "soft");
    const tabs = deck ? ([[1352, "B", 1], [1388, "D", 3]] as const) : ([[16, "A", 0], [52, "C", 2]] as const);
    for (const [x, cap, s] of tabs) add(x, 9, 36, 25, { id: `${n}.tab.${s}`, cap, label: s > 1 ? `Deck ${cap}: loop this song's voice over the mix` : `${D} alone, without its loop deck`, kind: "button", deck, colour: COLOUR_OF[s] });
    add(left, 44, 253, 28, { id: `${n}.strip`, cap: "", label: `${D}, the whole song: press to jump there`, kind: "strip", deck, colour });
    row(78, 28, [[62, "play", "Play", "play", { capOn: "Pause" }], [41, "cue", "Cue", "back to the cue"], [42, "sync", "Sync", "take the other deck's tempo and beat"], ...LOOPS.map(([cap, len]) => [18.5, `loop.${len}`, cap, `loop ${cap} ${len > 1 ? "beats" : "beat"}`] as const)]);
    for (const k of [0, 1]) row(112 + 64 * k, 60, [0, 1, 2, 3].map((i) => [1, `pad.${4 * k + i + 1}`, `${4 * k + i + 1}  ${CUES[4 * k + i]}`, `jump to bar ${4 * k + i + 1}`, { soft: true }] as const));
    row(242, 28, [...STEMS.map(([cap], i) => [58, `stem.${i}`, cap, cap.toLowerCase(), { soft: true }] as const), [45, "beat.-4", "−4", "back four beats"], [45, "beat.4", "+4", "on four beats"]]);
    row(274, 28, TRICKS.map(([cap, move]) => [1, `move.${move}`, cap, cap.toLowerCase()] as const));
  }

  // The mixer: loop decks outside, as in the app.
  for (const [k, s] of [2, 0, 1, 3].entries()) {
    const x = 522 + 82 * k;
    const [n, colour] = [STRIPS[s]!.toLowerCase(), COLOUR_OF[s]!];
    const deck = (s % 2) as 0 | 1;
    panels.push({ on: "desk", raised: true, ...box(x, 8, 76, 261) });
    word(STRIPS[s]!, x + 38, 21, 17, colour, { face: "display" });
    for (const [row, i] of [4, 0, 1, 2, 3].entries()) {
      add(x + 3, 29 + 38 * row, 27, 27, { id: `${n}.knob.${i}`, label: `Deck ${STRIPS[s]}, ${KNOBS[i]!.toLowerCase()}`, cap: KNOBS[i]!, kind: "knob", deck, colour });
      word(KNOBS[i]!, x + 16.5, 61 + 38 * row, 10, "soft");
    }
    add(x + 33, 36, 24, 180, { id: `${n}.fader`, label: `Deck ${STRIPS[s]}, volume`, cap: "", kind: "fader", deck, colour });
    meters.push({ strip: s, ...box(x + 65, 40, 6, 174) });
    add(x + 4, 221, 68, 19, { id: `${n}.pfl`, label: `Hear only deck ${STRIPS[s]}, as in the headphones`, cap: "Cue", kind: "button", deck, colour });
    (["L", "T", "R"] as const).forEach((side, i) => add(x + 4 + 23 * i, 245, 22, 20, { id: `${n}.side.${side}`, label: `Deck ${STRIPS[s]}: ${side === "T" ? "past the crossfader" : `${side === "L" ? "left" : "right"} side of the crossfader`}`, cap: side, kind: "button", deck, colour }));
  }
  panels.push({ on: "desk", raised: true, ...box(850, 8, 68, 261) }, { on: "desk", raised: true, ...box(522, 275, 396, 31) });
  word("Main", 884, 21, 17, "ink", { face: "display" });
  add(852, 36, 24, 164, { id: "main.fader", label: "Main volume", cap: "", kind: "fader", deck: null, colour: "ink" });
  meters.push({ strip: 4, ...box(896, 40, 10, 158) });
  word("Lim", 856, 209, 10, "soft", { face: "mono", align: "left" });
  word("0.0", 912, 209, 10, "soft", { face: "mono", align: "right" });
  add(854, 221, 60, 19, { id: "main.split", label: "Deck A in the left ear, deck B in the right", cap: "Split cue", kind: "button", deck: null, colour: "warm" });
  add(854, 245, 60, 20, { id: "main.curve", label: "Crossfader: cut instead of blend", cap: "Smooth", capOn: "Cut", kind: "button", deck: null, colour: "warm" });
  word("L", 536, 290.5, 12, "soft", { face: "mono" });
  word("R", 904, 290.5, 12, "soft", { face: "mono" });
  add(546, 278, 348, 25, { id: "cross", label: "Crossfader, A to B", cap: "", kind: "cross", deck: null, colour: "ink" });

  // The dock, its two tabs side by side with what they hold.
  add(16, 325, 74, 24, { id: "dock.crates", cap: "Library", label: "Show the songs", kind: "button", deck: null, colour: "ink", soft: true });
  add(94, 325, 74, 24, { id: "dock.fx", cap: "Effects", label: "Show the moves", kind: "button", deck: null, colour: "ink", soft: true });
  const dock = (n: number) => (1408 - 6 * (n - 1)) / n;
  PADS.forEach((m, i) => add(16 + i * (dock(PADS.length) + 6), 357, dock(PADS.length), 40, { id: `fx.${m}`, cap: m, label: m, kind: "button", deck: null, colour: "warm", tab: "fx" }));
  crates.forEach((k, i) => add(16 + i * (dock(crates.length) + 6), 357, dock(crates.length), 40, { id: `crate.${i}`, cap: k.name, label: `Put on ${k.name}`, kind: "button", deck: null, colour: "warm", tab: "crates" }));

  // The screen: the app's top bar, the set, and the waveforms.
  const H = 292;
  const up = (x: number, y: number, w: number, h: number, k: Put) => c.push({ ...k, on: "screen", ...box(x, y, w, h, H) });
  const say = (text: string, x: number, y: number, size: number, colour: Word["colour"], more: Partial<Word> = {}) => words.push({ text, size, colour, x: (x - 720) / PX, z: (y - H) / PX, on: "screen", align: "left", ...more });
  panels.push({ on: "screen", ...box(6, 36, 1428, 122, H) }, { on: "screen", ...box(6, 164, 1428, 122, H) });
  say("SELECTA", 42, 19, 22, "ink", { face: "display" });
  up(1286, 6, 56, 25, { id: "top.stage", cap: "Stage", label: "Fill the whole screen", kind: "button", deck: null, colour: "ink" });
  up(1348, 6, 80, 25, { id: "top.record", cap: "Record", capOn: "Save it", label: "Record what you play, to keep", kind: "button", deck: null, colour: "magenta" });
  let x = 1424;
  up((x -= 74), 44, 66, 34, { id: "mix.auto", cap: "Play set", capOn: "Stop", label: "Let it mix by itself", kind: "button", deck: null, colour: "warm" });
  up((x -= 40), 42, 31, 31, { id: "chaos.knob", cap: "Chaos", label: "Chaos: how often it makes a move", kind: "knob", deck: null, colour: "warm" });
  say("Chaos", x + 15.5, 78, 10, "soft", { align: "center" });
  x -= 6;
  for (const [cap, move, w, label] of [...SET].reverse()) up((x -= w + 4), 44, w, 34, { id: `mix.${move}`, cap, label, kind: "button", deck: null, colour: "warm" });
  up(16, 44, x - 24, 34, { id: "mix.night", cap: "", label: "What the set is asked for: press for another", kind: "button", deck: null, colour: "ink" });
  // Every song of every crate, as the app draws a set: as wide as it plays, as tall as its energy.
  const songs = crates.flatMap((k, i) => k.titles.map((t, d) => ({ t, i, d })));
  const wideAs = songs.map((_, k) => 5 + ((k * 7) % 4));
  const sum = wideAs.reduce((a, b) => a + b, 0);
  let sx = 16;
  songs.forEach((s, k) => {
    const w = (wideAs[k]! / sum) * 1408;
    const h = 46 + 22 * Math.abs(Math.sin(k * 0.62 + 0.4));
    up(sx + 0.5, 152 - h, w - 1, h, { id: `song.${s.i}.${s.d}`, cap: s.t, label: `Play ${s.t}, ${crates[s.i]!.name}`, kind: "button", deck: s.d as 0 | 1, colour: s.d ? "magenta" : "cyan" });
    sx += w;
  });
  return {
    tall: false, w: 1428 / PX, d: DEPTH / PX, z: 0, screen: { w: 1428 / PX, h: H / PX }, controls: c, panels, words, meters,
    waves: box(7, 165, 1426, 120, H),
    heads: [{ deck: 0, ...box(97, 9, 401, 26) }, { deck: 1, ...box(942, 9, 401, 26) }],
    news: box(150, 4, 1130, 28, H),
  };
}

/** A phone: the same parts stacked, big enough for a thumb, without the loop decks and the dock. */
function tall(): Layout {
  const c: Control[] = [];
  const words: Word[] = [];
  const panels: Layout["panels"] = [{ on: "desk", x: 0, z: 4.28, w: 7.1, d: 2.76 }];
  for (const deck of [0, 1] as const) {
    const [n, colour, side] = deck ? (["b", "magenta", 1] as const) : (["a", "cyan", -1] as const);
    const D = deck ? "Deck B" : "Deck A";
    panels.push({ on: "desk", x: side * 1.8, z: -1.25, w: 3.5, d: 8.14 });
    words.push({ text: "Tempo", x: side * 0.37, z: -2.06, size: 17, colour: "soft", on: "desk" });
    const put = { deck, colour, on: "desk" as const };
    const row = (k: number, items: { id: string; cap: string; label: string; capOn?: string; soft?: boolean }[]) => {
      const w = 3.4 / items.length;
      items.forEach((it, i) => c.push({ ...put, ...it, id: `${n}.${it.id}`, label: `${D}, ${it.label}`, kind: "button", x: side * 1.78 - 1.7 + w * (i + 0.5), z: -1.55 + k * 0.8, w: w - 0.08, d: 0.69 }));
    };
    c.push({ ...put, id: `${n}.platter`, label: `${D}, platter: drag to scratch`, cap: "", kind: "platter", x: side * 2.1, z: -3.6, w: 2.76, d: 2.76 });
    c.push({ ...put, id: `${n}.tempo`, label: `${D}, tempo`, cap: "Tempo", kind: "fader", x: side * 0.37, z: -3.6, w: 0.56, d: 2.76 });
    row(0, [{ id: "play", cap: `Play ${deck ? "B" : "A"}`, capOn: `Pause ${deck ? "B" : "A"}`, label: "play" }, { id: "cue", cap: "Cue", label: "back to the cue" }]);
    row(1, LOOPS.slice(0, 4).map(([cap, len]) => ({ id: `loop.${len}`, cap, label: `loop ${cap} ${len > 1 ? "beats" : "beat"}` })));
    for (const k of [0, 1]) row(2 + k, [1, 2, 3, 4].map((i) => ({ id: `pad.${4 * k + i}`, cap: ["Start", "2", "3", "4", "Drop", "6", "7", "8"][4 * k + i - 1]!, label: `jump to bar ${4 * k + i}`, soft: true })));
    row(4, STEMS.map(([cap], i) => ({ id: `stem.${i}`, cap, label: cap.toLowerCase(), soft: true })));
    row(5, TRICKS.map(([cap, move]) => ({ id: `move.${move}`, cap, label: cap.toLowerCase() })));
    for (const i of [0, 1, 2, 3]) {
      const x = side * 1.78 + (i - 1.5) * 0.85;
      c.push({ ...put, id: `${n}.knob.${i}`, label: `${D}, ${KNOBS[i]!.toLowerCase()}`, cap: KNOBS[i]!, kind: "knob", x, z: 3.32, w: 0.72, d: 0.72 });
      words.push({ text: KNOBS[i]!, x, z: 3.78, size: 19, colour: "soft", on: "desk" });
    }
  }
  const mid = { deck: null, on: "desk" as const, kind: "button" as const, z: 4.35, w: 6.9 / 3 - 0.09, d: 0.66 };
  c.push({ ...mid, id: "mix.Double drop", cap: "Drop now", label: "Drop both songs together, now", colour: "warm", x: -2.3 });
  c.push({ ...mid, id: "mix.Switch up", cap: "Next", label: "On to the next style", colour: "warm", x: 0 });
  c.push({ ...mid, id: "mix.auto", cap: "Play set", capOn: "Stop", label: "Let it mix by itself", colour: "warm", x: 2.3 });
  c.push({ ...mid, id: "cross", label: "Crossfader, A to B", cap: "", kind: "cross", colour: "ink", x: 0, z: 5.2, w: 5.6, d: 0.6 });
  return { tall: true, w: 7.3, d: 11.2, z: 0.2, screen: { w: 7.1, h: 1.7 }, controls: c, words, panels, meters: [], waves: { x: 0, z: -0.85, w: 7.1, d: 1.7 }, heads: [], news: { x: 0, z: -0.85, w: 7.1, d: 1.7 } };
}
export const layout = (isTall: boolean, crates: readonly { name: string; titles: readonly string[] }[] = []): Layout => (isTall ? tall() : wide(crates));

const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));
/** Which strip of the mixer an id is on: A, B, C or D. */
const stripOf = (id: string) => Math.max(0, ["a.", "b.", "c.", "d."].findIndex((s) => id.startsWith(s)));

export interface Host {
  move: (i: number) => void;
  stop: () => void;
  auto: () => void;
  /** Turns the sound on if it was off, and says whether it did. */
  play: () => boolean;
  crate: (i: number) => void;
  crateOn: () => number;
  stage: () => void;
  record: () => void;
  recording: () => boolean;
}

/** What the hands have set. Moves drive `Booth`; this is laid over it, so a muted voice stays muted through a drop. */
export class Desk {
  readonly on: [boolean, boolean] = [true, true];
  /** Per strip (A, B, C, D). The loop decks start down: they bring a voice in when raised. */
  readonly fader = [1, 1, 0, 0];
  main = 0.85;
  /** High, mid, low, filter, trim: -1..1, 0 in the middle. */
  readonly knobs = [0, 1, 2, 3].map(() => [0, 0, 0, 0, 0]);
  readonly stems: [number[], number[]] = [[1, 1, 1, 1], [1, 1, 1, 1]];
  readonly side: ("L" | "T" | "R")[] = ["L", "R", "T", "T"];
  /** Listened to alone, as in headphones. */
  readonly pfl = [false, false, false, false];
  /** Tempo faders, -1..1 of `TEMPO`. */
  readonly tempo: [number, number] = [0, 0];
  readonly synced: [boolean, boolean] = [true, true];
  /** How late deck B runs, in beats: nothing, until someone takes Sync off and moves a tempo. */
  slip = 0;
  split = false;
  cut = false;
  chaos = 0.4;
  night = 0;
  tab: "fx" | "crates" = "fx";
  /** The loop held on the decks: which button, or none. */
  loop = "";
  auto = false;
  /** Asked to stay on this song: the set waits this many bars more. */
  stay = 0;
  private cue: [number, number] = [0, 0];
  private hand = { x: 0, a: 1, b: 0 };
  private shown = 0;

  constructor(private b: Booth, private host: Host) {}

  /** Gain of a stem of a deck, or (stem 4) of the voice on its loop deck, crossfader and moves included. */
  gain(deck: 0 | 1, stem: number): number {
    const s = stem === 4 ? deck + 2 : deck;
    const { deck: x, stems } = this.b;
    if (this.pfl.includes(true)) return this.pfl[s] ? (stem === 4 ? 1 : this.stems[deck][stem]!) : 0;
    const side = this.side[s] === "L" ? x[0] : this.side[s] === "R" ? x[1] : 1;
    return side * (stem === 4 ? 1 : stems[deck][stem]!) * this.level(deck, stem);
  }
  /** Gain the hands alone leave it. */
  level(deck: 0 | 1, stem: number): number {
    const s = stem === 4 ? deck + 2 : deck;
    return (this.on[deck] ? 1 : 0) * this.fader[s]! * 10 ** ((this.knobs[s]![4]! * 12) / 20) * (stem === 4 ? 1 : this.stems[deck][stem]!);
  }
  /** How fast a deck runs: 1 with its fader in the middle. */
  speed(d: 0 | 1): number {
    return 1 + TEMPO * this.tempo[d];
  }
  /** Two decks at two tempos drift apart. `beats`: how far deck A just went. */
  drift(beats: number): void {
    const by = beats * (1 - this.speed(1) / this.speed(0));
    // (The songs are eight bars round.)
    if (by) this.slip = ((((this.slip + by + 16) % 32) + 32) % 32) - 16;
  }
  /** `d` takes the other deck's tempo and beat, and from then on they move together. */
  private lock(d: 0 | 1): void {
    this.tempo[d] = this.tempo[d ? 0 : 1];
    this.slip = 0;
    this.synced[0] = this.synced[1] = true;
  }

  press(id: string, at = 0): void {
    const s = stripOf(id);
    const d = (s % 2) as 0 | 1;
    const [, , what = "", arg = ""] = /^([a-z]+)\.([^.]+)(?:\.(.+))?$/.exec(id) ?? [];
    const { t } = this.b;
    if (id === "mix.auto") {
      // It mixes on the beat: the decks go back together first.
      if (this.slip || this.tempo[0] !== this.tempo[1]) this.lock(1);
      return this.host.auto();
    }
    if (id === "mix.stay") {
      this.stay += 8;
      return;
    }
    if (id === "mix.steer" || id === "mix.night") {
      this.night = (this.night + 1) % NIGHTS.length;
      return;
    }
    if (id === "top.stage") return this.host.stage();
    if (id === "top.record") return this.host.record();
    if (id.startsWith("dock.")) {
      this.tab = what as "fx" | "crates";
      return;
    }
    if (id.startsWith("crate.")) return this.host.crate(Number(what));
    if (id.startsWith("song.")) {
      this.host.stop();
      this.host.crate(Number(what));
      return this.set("cross", Number(arg));
    }
    if (id === "main.split") this.split = !this.split;
    else if (id === "main.curve") this.cut = !this.cut;
    else if (id.startsWith("mix.") || id.startsWith("fx.") || what === "move") {
      this.letGo();
      return this.host.move(MOVES.findIndex((m) => m.name === (what === "move" ? arg : what)));
    } else if (what === "play") {
      // Press play on a silent page and it plays; after that it is the deck's own button.
      if (!this.host.play()) this.on[d] = !this.on[d];
    } else if (what === "tab") this.fader[d + 2] = Number(arg) > 1 ? 1 : 0;
    else if (what === "sync") {
      if (this.synced[d]) this.synced[d] = false;
      else this.lock(d);
    }
    else if (what === "pfl") this.pfl[s] = !this.pfl[s];
    else if (what === "side") this.side[s] = arg as "L" | "T" | "R";
    else if (what === "stem") {
      const of = STEMS[Number(arg)]![1];
      const to = this.stems[d][of[0]] ? 0 : 1;
      for (const k of of) this.stems[d][k] = to;
    } else if (what === "pad") this.go(d, Number(arg) - 1, true);
    else if (what === "strip") this.go(d, Math.floor(clamp(at, 0, 0.999) * 8));
    else if (what === "cue") this.go(d, this.cue[d]);
    else if (what === "beat") {
      this.host.stop();
      this.letGo();
      t.jump(t.pos + Number(arg) / 4);
    } else if (what === "loop") {
      this.host.stop();
      const again = this.loop === id;
      this.letGo();
      if (again) return;
      t.setLoop(Math.floor(t.pos * 4) / 4, Number(arg) / 4);
      this.loop = id;
    }
  }
  /** To a bar, in time: the same place in the beat. */
  private go(d: 0 | 1, bar: number, cue = false) {
    this.host.stop();
    this.letGo();
    if (cue) this.cue[d] = bar;
    this.b.t.jump(bar + (this.b.t.pos % 0.25));
    this.b.punch = 0.8;
  }
  /** Out of the loop, if the hands hold one. */
  letGo() {
    if (!this.loop) return;
    this.loop = "";
    this.b.t.endLoop();
  }

  /** 0..1 for faders and the crossfader, -1..1 for knobs. */
  set(id: string, v: number): void {
    if (id === "cross") {
      this.host.stop();
      const x = clamp(v, 0, 1);
      // Both full in the middle, as the app's is; cutting, all the way to the edge.
      const [a, b] = this.cut ? [x > 0.96 ? 0 : 1, x < 0.04 ? 0 : 1] : [Math.min(1, 2 - 2 * x), Math.min(1, 2 * x)];
      this.b.deck = [a, b];
      this.hand = { x, a, b };
      this.b.stems = [[1, 1, 1, 1], [1, 1, 1, 1]];
      this.b.lead = x > 0.5 ? 1 : 0;
    } else if (id === "main.fader") this.main = clamp(v, 0, 1);
    else if (id === "chaos.knob") this.chaos = (clamp(v, -1, 1) + 1) / 2;
    else if (id.endsWith("tempo")) {
      const x = clamp(v, 0, 1) * 2 - 1;
      const to = Math.abs(x) < 0.05 ? 0 : x;
      const d = stripOf(id) as 0 | 1;
      this.tempo[d] = to;
      if (this.synced[0] && this.synced[1]) this.tempo[d ? 0 : 1] = to;
    } else if (id.endsWith("fader")) this.fader[stripOf(id)] = clamp(v, 0, 1);
    else if (id.includes("knob")) {
      // A knob clicks into its middle.
      const x = clamp(v, -1, 1);
      this.knobs[stripOf(id)]![Number(id.split(".")[2])] = Math.abs(x) < 0.06 ? 0 : x;
    }
  }
  get(id: string): number {
    if (id === "cross") {
      const [a, b] = this.b.deck;
      if (a === this.hand.a && b === this.hand.b) return (this.shown = this.hand.x);
      // (Both down, in the breath before a drop: it stays where it was.)
      if (a || b) this.shown = a >= b ? b / 2 / a : 1 - a / 2 / b;
      return this.shown;
    }
    if (id === "main.fader") return this.main;
    if (id === "chaos.knob") return this.chaos * 2 - 1;
    if (id.endsWith("tempo")) return 0.5 + this.tempo[stripOf(id) as 0 | 1] / 2;
    if (id.endsWith("fader")) return this.fader[stripOf(id)]!;
    return this.knobs[stripOf(id)]![Number(id.split(".")[2])] ?? 0;
  }
  /** Is this button lit? */
  lit(id: string, move: number): boolean {
    const s = stripOf(id);
    const d = (s % 2) as 0 | 1;
    const [set, what = "", arg = ""] = id.split(".");
    if (id === "mix.auto") return this.auto;
    if (id === "mix.stay") return this.stay > 0;
    if (id === "top.record") return this.host.recording();
    if (id === "main.split") return this.split;
    if (id === "main.curve") return this.cut;
    if (set === "dock") return this.tab === what;
    if (set === "crate") return this.host.crateOn() === Number(what);
    if (set === "song") return this.host.crateOn() === Number(what) && this.b.lead === Number(arg);
    if (what === "play") return this.on[d];
    if (what === "sync") return this.synced[d];
    if (what === "tab") return this.fader[d + 2]! > 0 === Number(arg) > 1;
    if (what === "pfl") return this.pfl[s]!;
    if (what === "side") return this.side[s] === arg;
    if (what === "loop") return this.loop === id;
    if (what === "stem") return !!this.stems[d][STEMS[Number(arg)]![1][0]];
    if (what === "pad") return this.on[d] && Math.floor(this.b.t.pos) === Number(arg) - 1;
    const name = set === "mix" || set === "fx" ? what : arg;
    return move >= 0 && MOVES[move]!.name === name && (what !== "move" || this.b.lead === d);
  }
  /** What a control reads, in words. */
  say(c: Control): string {
    if (c.id === "mix.night" || c.id === "mix.steer") return `“${NIGHTS[this.night]!.say}”`;
    if (c.id === "chaos.knob") return `${Math.round(this.chaos * 100)}%`;
    if (c.kind === "cross") {
      const v = this.get(c.id);
      return v < 0.02 ? "Deck A" : v > 0.98 ? "Deck B" : Math.abs(v - 0.5) < 0.03 ? "Both decks" : `${Math.round((1 - v) * 100)}% A, ${Math.round(v * 100)}% B`;
    }
    if (c.id.endsWith("tempo")) return percent(this.speed(c.deck!)) || "the song's own";
    if (c.kind === "fader") return `${Math.round(this.get(c.id) * 100)}%`;
    if (c.kind !== "knob") return "";
    const v = this.get(c.id);
    if (!v) return c.cap === "Filter" ? "open" : "flat";
    if (c.cap === "Filter") return `${v < 0 ? "low-pass" : "high-pass"} ${Math.round(Math.abs(v) * 100)}%`;
    return `${v > 0 ? "+" : ""}${(c.cap === "Trim" ? v * 12 : eqDb(v)).toFixed(0)} dB`;
  }
}

/** "+2.4%", or nothing at the song's own tempo. */
export const percent = (speed: number) => (Math.abs(speed - 1) < 5e-4 ? "" : `${speed > 1 ? "+" : "−"}${(Math.abs(speed - 1) * 100).toFixed(1)}%`);
/** An EQ knob in dB: a cut goes deep, a boost doesn't. */
export const eqDb = (v: number) => (v < 0 ? v * 28 : v * 6);
/** The one-knob filter: left closes from the top, right from the bottom. */
export const filterHz = (v: number): [low: number, high: number] => [v < 0 ? 20000 * (180 / 20000) ** -v : 20000, v > 0 ? 20 * (3500 / 20) ** v : 20];

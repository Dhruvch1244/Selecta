import "@fontsource/bebas-neue/latin-400.css";
import "@fontsource/space-mono/latin-400.css";
import "@fontsource/space-mono/latin-700.css";
import "@fontsource-variable/hanken-grotesk/index.css";
import "./style.css";
import { CRATE_LIST as CRATES } from "./crate-list";
import { type Control, Desk, layout, NIGHTS, percent } from "./desk";
import { GUIDES, ON_A_PHONE, pieces } from "./install";
import { type Booth, MOVES, Performer } from "./moves";
import type { Song } from "./music";
import type { Look, Scene } from "./scene";
import SETS from "./sets.json";
import { Transport } from "./transport";

const $ = <T extends HTMLElement>(s: string) => document.querySelector<T>(s)!;
const calm = matchMedia("(prefers-reduced-motion: reduce)");
const clamp = (x: number, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const smooth = (a: number, b: number, x: number) => {
  const t = clamp((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const mix = (a: number, b: number, t: number) => a + (b - a) * t;

const transport = new Transport();
const booth: Booth = { t: transport, deck: [1, 0], stems: [[1, 1, 1, 1], [1, 1, 1, 1]], lead: 0, punch: 0, melt: 0 };
const performer = new Performer();
const layers = [1, 1, 1, 1];

// ---------- the camera's cue sheet, one look per section ----------

const LOOKS: Record<string, Look> = {
  hero: { unroll: 0, explode: 0, relief: 0.42, cam: [0, 5.6, 7.4], at: [0, 0, 0.2], shift: [0.2, -0.02], desk: 0 },
  ask: { unroll: 0, explode: 0, relief: 0.62, cam: [3.4, 1.5, 5.6], at: [0.4, 0.1, 0], shift: [0.24, 0.05], desk: 0 },
  grid: { unroll: 1, explode: 0, relief: 0.5, cam: [0, 5.2, 14.5], at: [0, 0.2, 0], shift: [0.17, 0], desk: 0 },
  stems: { unroll: 0, explode: 1, relief: 0.62, cam: [3.5, 4.4, 10.6], at: [0, 0, 0], shift: [0.22, 0], desk: 0 },
  moves: { unroll: 0, explode: 0, relief: 0.45, cam: [0, 8.6, 3.6], at: [0, 0, 0.1], shift: [0.23, -0.01], desk: 0 },
  play: { unroll: 0, explode: 0, relief: 0.4, cam: [0, 9, 9], at: [0, 0, 0], shift: [0, 0], desk: 1 },
  app: { unroll: 0, explode: 0, relief: 0.5, cam: [-5, 4, 9], at: [0, 0, 0], shift: [0, 0], desk: 0 },
  get: { unroll: 0, explode: 0, relief: 1.5, cam: [0, 0.75, 8.4], at: [0, 0.55, 0], shift: [0, -0.12], desk: 0 },
};
/** How much the picture steps back behind a section's content. */
const DIM: Record<string, number> = { app: 1, ask: innerWidth <= 760 ? 0.8 : 0.35, get: 0.25 };

const sections = [...document.querySelectorAll<HTMLElement>("[data-scene]")];
let here = "hero";

// Where each section is, measured when the layout changes, not every frame:
// reading offsetTop after the last frame's style writes forced a layout per frame.
let boxes: { top: number; height: number; name: string }[] = [];
let viewH = innerHeight;
const measure = () => {
  viewH = innerHeight;
  boxes = sections.map((el) => ({ top: el.offsetTop, height: el.offsetHeight, name: el.dataset.scene! }));
};
measure();
new ResizeObserver(measure).observe(document.body);

function readScroll() {
  let i = boxes.findIndex((s) => scrollY < s.top + s.height - 0.5);
  if (i < 0) i = boxes.length - 1;
  const el = boxes[i]!;
  const next = boxes[i + 1];
  // Travel to the next look over the last screen of this section: from
  // where it rests (its bottom at the screen's) to the next one's top.
  // (Sections are one screen, so at rest the record is exactly its look.)
  const go = next ? smooth(0, 1, (scrollY - (el.top + el.height - viewH)) / viewH) : 0;
  const within = clamp((scrollY - el.top) / Math.max(1, el.height - viewH));
  return { name: el.name, next: next?.name, go, within };
}

let shownDim = "";
let shownSide = "";
function direct(s: ReturnType<typeof readScroll>, look: Look) {
  const a = LOOKS[s.name]!;
  const b = s.next ? LOOKS[s.next]! : a;
  const narrow = innerWidth <= 760;
  const at = <K extends "cam" | "at" | "shift">(k: K, i: number) => mix(a[k][i as 0]!, b[k][i as 0]!, s.go);
  look.unroll = mix(a.unroll, b.unroll, s.go);
  look.explode = mix(a.explode, b.explode, s.go);
  look.relief = mix(a.relief, b.relief, s.go);
  look.desk = mix(a.desk, b.desk, s.go);
  look.cam = [at("cam", 0), at("cam", 1), at("cam", 2)];
  look.at = [at("at", 0), at("at", 1), at("at", 2)];
  look.shift = narrow ? [0, -0.2] : [at("shift", 0), at("shift", 1)];
  // Through the beats section the camera flies down the lanes.
  if (s.name === "grid") {
    const f = smooth(0.1, 1, s.within) * (1 - s.go);
    look.cam[1] -= f * 2.1;
    look.cam[2] -= f * 4.2;
  }
  const side = (1 - look.desk).toFixed(2);
  if (side !== shownSide) $(".scrim").style.setProperty("--side", (shownSide = side));
  const dim = mix(DIM[s.name] ?? 0, DIM[s.next ?? s.name] ?? 0, s.go).toFixed(3);
  if (dim !== shownDim) $(".scrim").style.setProperty("--dim", (shownDim = dim));
}

/** What plays where: deck B's lateness, who's on air, which stems. */
function mixFor(s: ReturnType<typeof readScroll>) {
  const name = s.go > 0.5 && s.next ? s.next : s.name;
  if (name !== here) {
    performer.stop(booth);
    desk.letGo();
    here = name;
    if (name === "stems" || name === "get") booth.lead = 1;
    else if (name !== "moves") booth.lead = 0;
    booth.deck = booth.lead ? [0, 1] : [1, 0];
    booth.stems = [[1, 1, 1, 1], [1, 1, 1, 1]];
  }
  let late = name === "play" ? desk.slip : 0;
  if (name === "grid") {
    const w = s.name === "grid" ? s.within : 0;
    late = mix(0.37, 0, smooth(0.18, 0.72, w));
    if (late < 0.004) late = 0;
    // B fades up late; once locked, the basslines swap.
    const in_ = 0.35 + 0.65 * smooth(0.02, 0.2, w);
    const swap = smooth(0.78, 0.95, w);
    booth.deck = [1 - 0.15 * swap, in_];
    booth.stems = [[1, 1 - swap, 1, 1 - swap], [1, swap, 0.4 + 0.6 * swap, 0]];
  } else if (name === "stems") booth.stems[1] = [...layers];
  else if (name === "get") booth.deck = [0.55, 1];
  if (transport.offset > 0 && late === 0 && name === "grid") booth.punch = 1.2;
  transport.setOffset(late);
}

// ---------- the booth you can play ----------

/** The control under the pointer or with the keyboard's focus, and the one being held. */
let hot = "";
let held = "";
const desk: Desk = new Desk(booth, {
  move: (i) => {
    setAuto(false);
    void hit(i);
  },
  stop: () => {
    setAuto(false);
    performer.stop(booth);
  },
  auto: () => autoButton.click(),
  play: () => {
    if (transport.sound) return false;
    void toggleSound();
    return true;
  },
  crate: (i) => void pickCrate(i),
  crateOn: () => crate,
  stage: () => void (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.()),
  record: () =>
    transport.record((tape) => {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(tape);
      a.download = `Selecta mix.${tape.type.includes("mp4") ? "m4a" : tape.type.includes("ogg") ? "ogg" : "webm"}`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    }),
  recording: () => transport.recording,
});
const touched = (c: Control) => {
  const v = desk.say(c);
  const state = c.kind !== "button" ? v : /stem|play|sync|pfl|split|record/.test(c.id) ? (desk.lit(c.id, performer.active) ? "on" : "off") : "";
  const quiet = transport.sound ? "" : loading ? " Pressing the record…" : " The sound is off: press Play.";
  $("#touched").textContent = `${c.label}${state ? `: ${state}` : ""}.${quiet}`;
};
/**
 * The same controls as plain ones: for the keyboard and screen readers beside
 * the 3D desk, and on show when there is no WebGL.
 */
function plainDesk() {
  const all = layout(false, CRATES).controls;
  const sync: (() => void)[] = [];
  for (const c of all) {
    if (c.kind === "platter" || c.kind === "strip" || c.id.startsWith("dock.")) continue;
    const range = c.kind !== "button";
    const e = document.createElement(range ? "input" : "button");
    e.style.setProperty("--c", `var(--${c.colour})`);
    e.setAttribute("aria-label", c.label);
    if (e instanceof HTMLInputElement) {
      const lo = c.kind === "knob" ? -100 : 0;
      Object.assign(e, { type: "range", min: String(lo), max: "100", step: "5" });
      e.oninput = () => {
        desk.set(c.id, Number(e.value) / 100);
        touched(c);
      };
      sync.push(() => {
        const v = String(Math.round((desk.get(c.id) * 100) / 5) * 5);
        if (e.value !== v) e.value = v;
        const said = desk.say(c);
        if (e.getAttribute("aria-valuetext") !== said) e.setAttribute("aria-valuetext", said);
      });
    } else {
      (e as HTMLButtonElement).type = "button";
      e.textContent = c.cap || c.label;
      e.onclick = () => {
        desk.press(c.id);
        touched(c);
      };
      sync.push(() => {
        const v = String(desk.lit(c.id, performer.active));
        if (e.getAttribute("aria-pressed") !== v) e.setAttribute("aria-pressed", v);
      });
    }
    e.onfocus = () => (hot = c.id);
    e.onblur = () => (hot = "");
    if (range) {
      // Its name is on show when these are the only controls there are.
      const l = document.createElement("label");
      l.append(c.kind === "cross" ? "A to B" : `${c.cap || "Volume"} ${/^[a-d]\./.test(c.id) ? c.id[0]!.toUpperCase() : ""}`, e);
      $("#desk").append(l);
    } else $("#desk").append(e);
  }
  return () => sync.forEach((f) => f());
}
const syncDesk = plainDesk();

// ---------- page furniture ----------

const LABELS: Record<string, string> = { switch_up: "switch up", drum_swap: "drum swap", start: "opens", bassswap: "bass swap", double_drop: "double drop", echo_out: "echo out", chop_in: "chop in", roll_in: "roll in", tape_stop: "tape stop", loop_roll: "loop roll" };
function showSet(i: number) {
  const s = SETS[i]!;
  document.querySelectorAll("#prompts button").forEach((b, k) => b.setAttribute("aria-pressed", String(k === i)));
  const box = $("#set");
  box.replaceChildren();
  const add = (parent: HTMLElement, tag: string, text = "", cls = "") => {
    const e = document.createElement(tag);
    e.textContent = text;
    if (cls) e.className = cls;
    parent.append(e);
    return e;
  };
  add(box, "h3", s.title);
  add(box, "p", `${s.tracks.length} songs, ${Math.round(s.seconds / 60)} minutes`, "sum");
  const lane = add(box, "div", "", "lane");
  lane.setAttribute("aria-hidden", "true");
  s.tracks.forEach((t, k) => {
    const e = add(lane, "i");
    e.style.cssText = `--s:${t.sec};--e:${(0.25 + t.energy * 0.7).toFixed(2)};--i:${k};--c:var(--${k % 2 ? "magenta" : "cyan"})`;
  });
  const list = add(box, "ol");
  // A set shows its first three songs: the section fits one screen.
  const SHOWN = 3;
  for (const t of s.tracks.slice(0, SHOWN)) {
    const li = add(list, "li");
    const name = add(li, "div", `${t.title} `);
    add(name, "span", t.artist);
    add(li, "code", `${t.bpm} BPM`);
    add(li, "em", LABELS[t.move] ?? t.move);
  }
  if (s.tracks.length > SHOWN) add(list, "li", `and ${s.tracks.length - SHOWN} more`);
  booth.punch = 0.8;
}
SETS.forEach((s, i) => {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = s.prompt;
  b.onclick = () => showSet(i);
  $("#prompts").append(b);
});
showSet(0);

(["Drums:cyan", "Bass:warm", "Synths:magenta", "Voice:violet"] as const).forEach((d, i) => {
  const [name, colour] = d.split(":") as [string, string];
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = name;
  b.style.setProperty("--c", `var(--${colour})`);
  b.setAttribute("aria-pressed", "true");
  b.onclick = () => {
    layers[i] = layers[i] ? 0 : 1;
    b.setAttribute("aria-pressed", String(!!layers[i]));
  };
  $("#layers").append(b);
});

/** The songs are being made, or the sound is just coming on. */
let loading = false;
const soundButtons = document.querySelectorAll<HTMLButtonElement>("[data-sound]");
const showSound = (state: "on" | "off" | "loading") => {
  const main = $<HTMLButtonElement>(".booth .play");
  main.setAttribute("aria-pressed", String(state === "on"));
  main.setAttribute("aria-busy", String(state === "loading"));
  main.querySelector("span")!.textContent = { on: "Sound on", off: "Sound off", loading: "Loading" }[state];
  $(".hero [data-sound]").textContent = state === "on" ? "Stop the music" : state === "loading" ? "Pressing the record…" : "Hear it mix";
};
async function toggleSound() {
  const turningOn = !transport.sound;
  loading = turningOn;
  if (turningOn) document.querySelector<HTMLVideoElement>(".tilt video")?.pause();
  if (turningOn && !transport.songs) showSound("loading");
  try {
    await transport.setSound(turningOn);
  } catch {
    transport.sound = false;
  }
  loading = false;
  showSound(transport.sound ? "on" : "off");
}
// The trailer has music of its own: the page's stops while it plays, and is left off.
$("#watch").onclick = (e) => {
  if (transport.sound) void toggleSound();
  setAuto(false);
  const v = document.createElement("video");
  Object.assign(v, { src: "/trailer.mp4", controls: true, playsInline: true, onended: () => v.remove() });
  v.setAttribute("aria-label", "The Selecta trailer");
  (e.currentTarget as HTMLElement).parentElement!.append(v);
  v.focus();
  void v.play().catch(() => {});
  // Off the screen it would play on under another section.
  const seen = new IntersectionObserver(([x]) => x!.isIntersecting || v.pause());
  seen.observe(v);
};
soundButtons.forEach((b) => (b.onclick = () => {
  // The hero's button starts the whole show; the booth's is just the sound.
  if (b.closest(".hero")) setAuto(!transport.sound);
  void toggleSound();
}));

// ---------- crates: the same record in other styles ----------

// Each crate's grooves are worked out at build time (vite.config.ts): the
// picture needs no synthesis. The audio is made only once the sound is on.
const GROOVES: (() => Promise<{ default: [string, string] }>)[] = [
  () => import("virtual:grooves/0"),
  () => import("virtual:grooves/1"),
  () => import("virtual:grooves/2"),
  () => import("virtual:grooves/3"),
  () => import("virtual:grooves/4"),
  () => import("virtual:grooves/5"),
  () => import("virtual:grooves/6"),
  () => import("virtual:grooves/7"),
];
const unpack = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const groovesOf = async (c: number) => (await GROOVES[c]!()).default.map(unpack) as [Uint8Array, Uint8Array];
const speedOf = (c: number) => CRATES[c]!.rpm / (100 / 3);
let crate = 0;
let asked = 0;

/**
 * One crate's songs, synthesised in a worker (a second or two on a desktop).
 * Asking for another crate stops the one still being made: two at once
 * on a phone took twice as long for the one that was wanted.
 */
let making: { worker: Worker; no: (e: Error) => void } | null = null;
function synth(c: number): Promise<[Song, Song]> {
  if (making) {
    making.worker.terminate();
    making.no(new Error("another crate was picked"));
  }
  return new Promise((ok, no) => {
    const worker = new Worker(new URL("./synth.worker.ts", import.meta.url), { type: "module" });
    const done = () => {
      worker.terminate();
      if (making?.worker === worker) making = null;
    };
    making = { worker, no };
    worker.onmessage = (e: MessageEvent<[Song, Song]>) => {
      done();
      ok(e.data);
    };
    worker.onerror = (e) => {
      done();
      no(new Error(e.message));
    };
    worker.postMessage(c);
  });
}
transport.load = () => synth(crate);

const crateButtons = CRATES.map((c, i) => {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = c.name;
  b.title = `${c.titles[0]} / ${c.titles[1]}`;
  b.setAttribute("aria-pressed", String(i === 0));
  b.onclick = () => void pickCrate(i);
  $("#crates").append(b);
  return b;
});
let sceneRef: Scene | null = null;

/** A crate ready to go on: its picture, and its songs if anyone is listening. */
interface Pulled {
  i: number;
  grooves: [Uint8Array, Uint8Array];
  songs: [Song, Song] | null;
}
let pulled: Pulled | null = null;
let pulling = false;
function pull(i: number): Promise<Pulled | null> {
  if (pulled?.i === i && (pulled.songs || !transport.sound)) return Promise.resolve(pulled);
  const ticket = ++asked;
  crateButtons[i]!.setAttribute("aria-busy", "true");
  const job = (async () => {
    try {
      const [grooves, songs] = await Promise.all([groovesOf(i), transport.sound ? synth(i) : null]);
      if (ticket !== asked) return null;
      if (songs) transport.cueSongs(songs);
      return (pulled = { i, grooves, songs });
    } catch {
      return null; // Replaced by a newer pick (or the worker failed: the old crate plays on).
    } finally {
      crateButtons[i]!.removeAttribute("aria-busy");
      if (ticket === asked) pulling = false;
    }
  })();
  pulling = true;
  return job;
}
/** The crate goes on the platter, which turns at the speed it was cut for. */
function putOn(p: Pulled) {
  crate = p.i;
  pulled = null;
  crateButtons.forEach((b, k) => b.setAttribute("aria-pressed", String(k === crate)));
  crateButtons[crate]!.scrollIntoView({ block: "nearest", inline: "nearest" });
  sceneRef?.setGrooves(p.grooves);
  sceneRef?.setRpm(CRATES[crate]!.rpm);
  transport.setSpeed(speedOf(crate));
  // Without sound only the picture changes; the songs are made when the sound comes on.
  if (p.songs) transport.setSongs(p.songs);
  else transport.songs = null;
}
async function pickCrate(i: number) {
  if (i === crate) return;
  const p = await pull(i);
  if (!p) return;
  performer.stop(booth);
  booth.punch = 1;
  putOn(p);
}

// ---------- the moves, by hand or by themselves ----------

const SWITCH = MOVES.findIndex((m) => m.name === "Switch up");
const say = (t: string) => {
  $("#what").textContent = t;
};
/** Where a switch-up goes: round the styles of the night asked for. */
const nextCrate = () => {
  const { tour } = NIGHTS[desk.night]!;
  return tour[(tour.indexOf(crate as never) + 1) % tour.length]!;
};
async function hit(i: number) {
  if (i === SWITCH) {
    const to = nextCrate();
    say(`Pulling ${CRATES[to]!.name} from the crate…`);
    const p = await pull(to);
    if (!p) return;
    booth.next = { ratio: speedOf(to) / speedOf(crate), put: () => putOn(p) };
  }
  performer.play(booth, i);
  say(i === SWITCH ? `${MOVES[i]!.what} Next: ${CRATES[nextCrate()]!.name}.` : MOVES[i]!.what);
}
const pads = MOVES.filter((m) => !m.desk).map((m, i) => {
  const b = document.createElement("button");
  b.type = "button";
  const k = document.createElement("kbd");
  k.textContent = String((i + 1) % 10);
  b.append(k, m.name);
  b.onclick = () => {
    setAuto(false);
    void hit(i);
  };
  $("#pads").append(b);
  return b;
});
addEventListener("keydown", (e) => {
  const i = (Number(e.key) + 9) % 10;
  if (here !== "moves" || !/^\d$/.test(e.key) || e.ctrlKey || e.metaKey || e.altKey || !pads[i]) return;
  setAuto(false);
  void hit(i);
});

/** The page plays its own set: a move every eight bars, a new style every third. */
let auto = false;
let rested = 0;
let turn = 0;
const PROGRAMME = ["Chop in", "Double drop", "Switch up", "Drum swap", "Trade", "Switch up", "Melt", "Rewind", "Switch up"].map((n) => MOVES.findIndex((m) => m.name === n));
const autoButton = $<HTMLButtonElement>("#auto");
function setAuto(on: boolean) {
  auto = on;
  rested = 0;
  desk.auto = on;
  autoButton.setAttribute("aria-pressed", String(on));
}
autoButton.onclick = () => {
  setAuto(!auto);
  if (auto && !transport.sound) void toggleSound();
};
function autopilot(dt: number) {
  // The beats and layers sections run the decks themselves; a hand on the record has them too.
  if (!auto || performer.active >= 0 || here === "grid" || here === "stems" || here === "get" || transport.rate < 0.5) return;
  const before = Math.floor(transport.pos);
  rested += (dt * transport.speed) / 1.8;
  const i = PROGRAMME[turn % PROGRAMME.length]!;
  // The next style is made while this one plays, so the drop never waits for it.
  if (PROGRAMME.slice(turn % PROGRAMME.length).indexOf(SWITCH) < 2 && pulled?.i !== nextCrate() && !pulling && rested > 1) void pull(nextCrate());
  // Moves start in the last beat before a bar, so they land on its one.
  // Six bars between moves, unless the booth's Chaos knob says otherwise.
  const wait = 6 + (0.4 - desk.chaos) * 10 + desk.stay;
  if (rested < Math.max(1.5, wait) || (transport.pos * 4) % 4 < 3 || before % 2 === 0) return;
  if (i === SWITCH && !pulled) return;
  rested = 0;
  desk.stay = 0;
  turn++;
  void hit(i);
}

// Link straight to the newest installers; the release page is the fallback.
const os = /android|iphone|ipad/i.test(navigator.userAgent) ? "" : /win/i.test(navigator.userAgent) ? "exe" : /mac/i.test(navigator.userAgent) ? "dmg" : /linux|x11/i.test(navigator.userAgent) ? "AppImage" : "";
const osName: Record<string, string> = { exe: "Windows", dmg: "macOS", AppImage: "Linux" };
if (os) {
  $("#dl").textContent = `Download for ${osName[os]}`;
}
/** The steps for one download: this computer's at first, then whichever is pressed. */
function guide(ext: string) {
  const g = GUIDES[ext] ?? ON_A_PHONE;
  $("#steps-for").textContent = g.title;
  $("#steps-list").replaceChildren(
    ...g.steps.map((step) => {
      const li = document.createElement("li");
      const p = document.createElement("p");
      li.append(p);
      for (const [t, command] of pieces(step)) {
        if (!command) {
          p.append(t);
          continue;
        }
        const b = document.createElement("button");
        b.type = "button";
        b.className = "command";
        b.title = "Copy";
        const code = document.createElement("code");
        code.textContent = t;
        const say = document.createElement("span");
        say.textContent = "Copy";
        b.append(code, say);
        b.onclick = () =>
          void navigator.clipboard.writeText(t).then(
            () => {
              say.textContent = "Copied";
              setTimeout(() => (say.textContent = "Copy"), 1600);
            },
            () => getSelection()?.selectAllChildren(code),
          );
        p.append(b);
      }
      return li;
    }),
  );
  document.querySelectorAll<HTMLElement>("[data-file]").forEach((a) => a.classList.toggle("mine", a.dataset.file === ext));
}
guide(os);
document.querySelectorAll<HTMLElement>("[data-file]").forEach((a) => a.addEventListener("click", () => guide(a.dataset.file!)));
void fetch("https://api.github.com/repos/Dhruvch1244/Selecta/releases/latest")
  .then((r) => (r.ok ? r.json() : null))
  .then((r: { assets?: { name: string; size: number; browser_download_url: string }[] } | null) => {
    for (const a of r?.assets ?? []) {
      const ext = a.name.split(".").pop()!;
      const link = document.querySelector<HTMLAnchorElement>(`[data-file="${ext}"]`);
      if (!link || !a.browser_download_url.startsWith("https://github.com/")) continue;
      link.href = a.browser_download_url;
      link.querySelector("span")!.textContent += `, ${Math.round(a.size / 1048576)} MB`;
      if (ext === os) $<HTMLAnchorElement>("#dl").href = a.browser_download_url;
    }
  })
  .catch(() => {});

// ---------- scratching ----------

function scratching(canvas: HTMLCanvasElement, scene: Scene) {
  let held: { angle: number; t: number } | null = null;
  let let_go = 0;
  canvas.addEventListener("pointerdown", (e) => {
    const p = scene.touch(e.clientX, e.clientY);
    if (!p || !scene.onVinyl(p.r)) return;
    performer.stop(booth);
    held = { angle: p.angle, t: e.timeStamp };
    canvas.setPointerCapture(e.pointerId);
    transport.setRate(0, 0.01);
    $("[data-hint]").classList.add("done");
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!held) {
      const p = e.pointerType === "mouse" ? scene.touch(e.clientX, e.clientY) : null;
      canvas.style.cursor = p && scene.onVinyl(p.r) ? "grab" : "";
      return;
    }
    canvas.style.cursor = "grabbing";
    const p = scene.touch(e.clientX, e.clientY);
    const dt = (e.timeStamp - held.t) / 1000;
    if (!p || dt < 0.004) return;
    let d = p.angle - held.angle;
    d -= Math.round(d / (2 * Math.PI)) * 2 * Math.PI;
    // One turn is one bar, 1.8 s: the hand's speed as a playback rate.
    transport.setRate(clamp((d / (2 * Math.PI)) * (1.8 / dt), -9, 9) / transport.speed, 0.01);
    held = { angle: p.angle, t: e.timeStamp };
    clearTimeout(let_go);
    let_go = window.setTimeout(() => held && transport.setRate(0, 0.01), 60);
  });
  const release = () => {
    if (!held) return;
    held = null;
    clearTimeout(let_go);
    canvas.style.cursor = "";
    transport.setRate(1, 0.0006);
  };
  canvas.addEventListener("pointerup", release);
  canvas.addEventListener("pointercancel", release);
}

/** Hands on the 3D booth: press, turn, slide, scratch. */
function hands(canvas: HTMLCanvasElement, scene: Scene) {
  let grip: { c: Control; id: number; y: number; from: number; angle: number; t: number } | null = null;
  let still = 0;
  const angle = (c: Control, p: { x: number; z: number }) => Math.atan2(p.z - c.z, p.x - c.x);
  const slide = (c: Control, p: { x: number; z: number }) => desk.set(c.id, c.kind === "cross" ? (p.x - c.x) / (c.w - 0.3) + 0.5 : 0.5 - (p.z - c.z) / (c.d - 0.26));
  // A finger on a knob, a fader or a platter has it. Anywhere else, buttons
  // included, a swipe still scrolls: the desk fills a phone's screen.
  canvas.addEventListener("touchstart", (e) => {
    const f = e.changedTouches[0]!;
    const c = scene.control(f.clientX, f.clientY)?.c;
    if (c && c.kind !== "button") e.preventDefault();
  }, { passive: false });
  canvas.addEventListener("pointerdown", (e) => {
    const p = scene.control(e.clientX, e.clientY);
    if (!p?.c || grip || e.button) return;
    const { c } = p;
    canvas.setPointerCapture(e.pointerId);
    grip = { c, id: e.pointerId, y: e.clientY, from: desk.get(c.id), angle: angle(c, p), t: e.timeStamp };
    held = c.id;
    if (c.kind === "button") {
      // (A finger may be starting a swipe: its button waits for the tap to end.)
      if (e.pointerType === "touch") return;
      desk.press(c.id);
    } else if (c.kind === "strip") desk.press(c.id, (p.x - c.x) / c.w + 0.5);
    else if (c.kind === "platter") {
      performer.stop(booth);
      setAuto(false);
      transport.setRate(0, 0.01);
    } else if (c.kind !== "knob") slide(c, p);
    touched(c);
  });
  canvas.addEventListener("pointermove", (e) => {
    const p = scene.control(e.clientX, e.clientY);
    if (!grip) {
      hot = e.pointerType === "mouse" ? (p?.c?.id ?? "") : "";
      if (p) canvas.style.cursor = !p.c ? "" : p.c.kind === "button" || p.c.kind === "strip" ? "pointer" : "grab";
      return;
    }
    if (!p || e.pointerId !== grip.id) return;
    const { c } = grip;
    if (c.kind === "button" || c.kind === "strip") return;
    canvas.style.cursor = "grabbing";
    if (c.kind === "knob") desk.set(c.id, grip.from + (grip.y - e.clientY) / 90);
    else if (c.kind === "platter") {
      const dt = (e.timeStamp - grip.t) / 1000;
      if (dt < 0.004) return;
      const now = angle(c, p);
      let d = now - grip.angle;
      d -= Math.round(d / (2 * Math.PI)) * 2 * Math.PI;
      transport.setRate(clamp((d / (2 * Math.PI)) * (1.8 / dt), -9, 9) / transport.speed, 0.01);
      Object.assign(grip, { angle: now, t: e.timeStamp });
      clearTimeout(still);
      still = window.setTimeout(() => grip && transport.setRate(0, 0.01), 60);
    } else slide(c, p);
    if (c.kind !== "platter") touched(c);
  });
  const let_go = (e: PointerEvent) => {
    if (!grip || e.pointerId !== grip.id) return;
    if (grip.c.kind === "platter") {
      clearTimeout(still);
      transport.setRate(1, 0.0006);
    } else if (grip.c.kind === "button" && e.pointerType === "touch" && e.type === "pointerup") {
      desk.press(grip.c.id);
      touched(grip.c);
    }
    grip = null;
    held = "";
    canvas.style.cursor = "";
  };
  canvas.addEventListener("pointerup", let_go);
  canvas.addEventListener("pointercancel", let_go);
  canvas.addEventListener("dblclick", (e) => {
    // Double click puts a knob back in the middle, as in the app.
    const c = scene.control(e.clientX, e.clientY)?.c;
    if (c?.kind !== "knob" && !c?.id.endsWith("tempo")) return;
    desk.set(c.id, c.kind === "knob" ? 0 : 0.5);
    touched(c);
  });
}

// ---------- go ----------

const cross = $("#cross");
const FLAT = [0, 0, 0, 0, 0];
const shownValue = (c: Control) => desk.get(c.id);
const shownLit = (c: Control) => desk.lit(c.id, performer.active);
async function start() {
  const [grooves, { Scene }] = await Promise.all([groovesOf(crate), import("./scene"), document.fonts.load("20px 'Bebas Neue'"), document.fonts.load("20px 'Space Mono'")]);
  let scene: Scene | null = null;
  try {
    scene = new Scene($<HTMLCanvasElement>("#stage"), grooves, calm.matches);
    sceneRef = scene;
    scratching($<HTMLCanvasElement>("#stage"), scene);
    hands($<HTMLCanvasElement>("#stage"), scene);
  } catch {
    // No WebGL: the page, the pads and the sound all work without the picture.
    document.documentElement.classList.add("still");
  }
  scene?.setRpm(CRATES[crate]!.rpm);
  // The booth fits itself between its heading and the page's bar.
  const makeRoom = () => {
    const c = $("#play .copy");
    if (scene) scene.room = [c.offsetTop + c.offsetHeight + 6, $("aside.booth").offsetHeight + 10];
  };
  makeRoom();
  let crossW = cross.parentElement!.clientWidth;
  addEventListener("resize", () => {
    scene?.resize();
    makeRoom();
    crossW = cross.parentElement!.clientWidth;
  });
  addEventListener("pointermove", (e) => e.pointerType === "mouse" && scene?.pointer(e.clientX, e.clientY), { passive: true });

  const bar = $("#bar");
  const tempo = $("#tempo");
  const song = $("#song");
  const late = $("#late");
  const lateText = late.querySelector("b")!;
  const tilt = $(".tilt");
  const text = (e: HTMLElement, v: string) => e.textContent !== v && (e.textContent = v);
  let last = performance.now();
  let fade = 0;
  let shownMelt = 0;
  let xf = 0;
  let shownX = "";
  const from = last;
  const frame = (now: number) => {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    const s = readScroll();
    // At the booth the tempo faders count: two decks at two tempos drift.
    transport.setTempo(here === "play" ? desk.speed(0) : 1);
    if (here === "play") desk.drift((transport.rate * dt) / 0.45);
    mixFor(s);
    autopilot(dt);
    performer.advance(dt, transport.speed);
    // The hands' own settings count at the booth, and wait there while the page is elsewhere.
    const playing = here === "play";
    const heard = ([0, 1] as const).map((d) => booth.stems[d].map((g, i) => (playing ? desk.gain(d, i) : g * booth.deck[d])));
    const loops: [number, number] = playing ? [desk.gain(0, 4), desk.gain(1, 4)] : [0, 0];
    for (const d of [0, 1, 2, 3]) transport.setKnobs(d, playing ? desk.knobs[d]! : FLAT);
    transport.setGains([...heard.flat(), ...loops]);
    transport.setMain(playing ? Math.min(1, desk.main / 0.85) : 1, playing && desk.split);
    if (playing) syncDesk();
    // Someone who asked for less motion gets a still record, until they play it.
    if (!calm.matches || transport.sound || performer.active >= 0) transport.advance(dt);
    booth.punch *= Math.exp(-dt * 4.2);
    shownMelt += (booth.melt - shownMelt) * (1 - Math.exp(-dt * 2.2));
    fade = Math.min(1, fade + dt / 0.9);

    pads.forEach((b, i) => b.classList.toggle("on", performer.active === i));
    text(bar, `${Math.floor(transport.pos) + 1}.${Math.floor((transport.pos % 1) * 4) + 1}`);
    const to = booth.deck[1] / Math.max(0.01, booth.deck[0] + booth.deck[1]);
    xf += (to - xf) * (1 - Math.exp(-dt * 12));
    const x = `translateX(${(xf * crossW).toFixed(1)}px)`;
    if (x !== shownX) cross.style.transform = shownX = x;
    const ms = Math.round((transport.offset * 450) / transport.speed);
    text(tempo, ((400 / 3) * Math.abs(transport.rate)).toFixed(2));
    text(song, CRATES[crate]!.titles[booth.lead]);
    text(lateText, ms ? `${ms} ms late` : "Locked");
    late.classList.toggle("locked", !ms);
    if (here === "app") {
      const r = tilt.parentElement!.getBoundingClientRect();
      const up = calm.matches ? 1 : clamp(1 - (r.top - innerHeight * 0.25) / (innerHeight * 0.75));
      tilt.style.setProperty("--rx", `${((1 - up) * 26).toFixed(2)}deg`);
      tilt.style.setProperty("--sc", (0.9 + up * 0.1).toFixed(3));
    }
    if (scene) {
      direct(s, scene.look);
      const active = MOVES[performer.active]?.name ?? "";
      scene.render({ booth: { pos: transport.pos, bpm: ([0, 1] as const).map((d) => (((400 / 3) * transport.speed * desk.speed(d)) / desk.speed(0)).toFixed(1)) as [string, string], tempo: [percent(desk.speed(0)), percent(desk.speed(1))], songs: CRATES[crate]!.titles, cover: [crate * 2, crate * 2 + 1], asked: NIGHTS[desk.night]!.say, doing: active, gains: heard, loops, main: desk.main, on: desk.on, tab: desk.tab, value: shownValue, lit: shownLit, hot, held }, pos: transport.pos, offset: transport.offset, deck: booth.deck, stems: booth.stems, punch: booth.punch, melt: shownMelt, time: (now - from) / 1000, dt, fade });
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}
void start();

if (import.meta.env.DEV) Object.assign(window, { booth, performer, transport, desk, scene: () => sceneRef });

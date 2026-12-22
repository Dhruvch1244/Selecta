import * as React from "react";
import { type AnyDeckId, barOfPos, type Deck, DECK_IDS, type Engine, gridOf, posOfBar, type Waveform } from "@selecta/engine";
import { DECK_COLOR, MOVE_LABEL } from "@/lib/decks";
import { onFrame } from "@/lib/frame";
import { useLayout, ZOOMS } from "@/lib/layout";
import { getConductor } from "@/lib/set-store";
import { getEngine } from "@/lib/store";
import { cn } from "@/lib/utils";
import { fit, newCanvas, resolveColor } from "./waveform";

/** Width of one pre-rendered strip of the scrolling waveform (device px). */
const TILE = 1024;
const MAX_TILES = 12;
/** A tempo ride may stretch a strip this far before it's repainted at the new tempo. */
const STRETCH = 0.03;

interface Colours {
  deck: Record<AnyDeckId, string>;
  ink: string;
  violet: string;
  accent: string;
  background: string;
  mono: string;
  display: string;
  key: string;
}

/** Where a deck's lane is, and which way its waveform grows (-1 up, 1 down). */
interface Lane {
  y: number;
  h: number;
  dir: 1 | -1;
}

interface Strips {
  tiles: Map<number, HTMLCanvasElement>;
  sig: string;
  wave: Waveform | null;
  /** Playback rate the strips were painted for. */
  rate: number;
  loop: { key: string; img: HTMLCanvasElement } | null;
}

/** A half waveform standing on its seam: body, bass, then the hats in ink. */
function paintWave(c: CanvasRenderingContext2D, wv: Waveform, t0: number, pxs: number, w: number, lane: Lane, dpr: number, deck: string, ink: string) {
  const base = lane.dir < 0 ? lane.h : 0;
  const layer = (val: (i: number) => number, scale: number, style: string, alpha: number) => {
    c.globalAlpha = alpha;
    c.fillStyle = style;
    c.beginPath();
    for (let x = 0; x < w; x += dpr) {
      // The loudest of the columns this pixel covers: zoomed out, one in five was picked and kicks flickered.
      const a = Math.floor((t0 + x / pxs) * wv.fps);
      const b = Math.max(a + 1, Math.floor((t0 + (x + dpr) / pxs) * wv.fps));
      let v = 0;
      for (let i = Math.max(0, a); i < b && i < wv.peak.length; i++) v = Math.max(v, val(i));
      const y = v * lane.h * scale;
      if (y > 0.4) c.rect(x, lane.dir < 0 ? base - y : base, dpr, y);
    }
    c.fill();
  };
  layer((i) => wv.peak[i] ?? 0, 0.9, deck, 0.3);
  layer((i) => wv.low[i] ?? 0, 0.86, deck, 1);
  layer((i) => (wv.high[i] ?? 0) / 2, 0.6, ink, 0.6);
  c.globalAlpha = 1;
}

/** One strip: the wave, its beat grid, bar numbers and what each part of the song is. */
function paintTile(c: CanvasRenderingContext2D, wv: Waveform, deck: Deck, t0: number, pxs: number, lane: Lane, dpr: number, col: Colours) {
  const tr = deck.track;
  if (!tr) return;
  const h = lane.h;
  const up = lane.dir < 0;
  const slim = h < 44 * dpr;
  paintWave(c, wv, t0, pxs, TILE, lane, dpr, col.deck[deck.id], col.ink);
  const a = tr.analysis;
  const g = gridOf(a);
  const X = (bar: number) => (posOfBar(g, bar) - t0) * pxs;
  const b0 = Math.max(0, Math.floor(barOfPos(g, t0) * 4) - 1);
  const b1 = Math.ceil(barOfPos(g, t0 + TILE / pxs) * 4) + 1;
  const beatPx = g.beat * pxs;
  c.font = `${10 * dpr}px ${col.mono}`;
  for (let b = b0; b <= b1; b++) {
    const x = Math.round(X(b / 4));
    const isBar = b % 4 === 0;
    const isPhrase = b % 32 === 0;
    if (!isBar && beatPx < 9 * dpr) continue;
    c.fillStyle = isPhrase ? col.violet : col.ink;
    c.globalAlpha = isPhrase ? 0.85 : isBar ? 0.26 : 0.16;
    const len = isBar ? h : h * 0.14;
    c.fillRect(x, up ? h - len : 0, isPhrase ? 2 * dpr : dpr, len);
    // Bar numbers in the outer corner; every fourth when they'd run together.
    if (isBar && !slim && (beatPx * 4 > 44 * dpr || (b / 4) % 4 === 0)) {
      c.globalAlpha = 0.6;
      c.fillText(String(b / 4 + 1), x + 4 * dpr, up ? 11 * dpr : h - 4 * dpr);
    }
  }
  // Drops: a flag where the song hits.
  c.fillStyle = col.accent;
  c.font = `600 ${11 * dpr}px ${col.display}`;
  for (const d of a.drops) {
    const x = Math.round(X(d));
    if (x < -60 * dpr || x > TILE) continue;
    c.globalAlpha = 0.95;
    c.fillRect(x, 0, 2 * dpr, h);
    if (slim) continue;
    const y = up ? 15 * dpr : h - 29 * dpr;
    c.fillRect(x, y, 34 * dpr, 14 * dpr);
    c.fillStyle = col.background;
    c.globalAlpha = 1;
    c.fillText("DROP", x + 6 * dpr, y + 11 * dpr);
    c.fillStyle = col.accent;
  }
  c.globalAlpha = 1;
}

/** Whether a loop deck or a hand-loaded C/D has anything to show. */
export const showsLane = (d: Deck) => !!d.track && (d.playing || d.armed || !d.loop);

/**
 * All four decks on one time axis, one canvas. A stands on the seam and grows
 * up, B hangs from it and grows down: when two songs are locked, their kicks
 * meet. Positions are drawn in *heard* time (track seconds over the deck's
 * rate), so decks at different speeds still line up beat for beat.
 *
 * Drawn the way Mixxx does it: strips are painted once and each frame only
 * blits them at the playhead's offset, on a smoothed clock. One canvas is one
 * damage rectangle and one layer; four separate ones cost WebKitGTK four.
 */
export function TheatreCanvas({ className, onLanes }: { className?: string; onLanes?: (c: boolean, d: boolean) => void }) {
  const ref = React.useRef<HTMLCanvasElement>(null);
  const zoom = useLayout((s) => s.zoom);
  const lanesRef = React.useRef(onLanes);
  React.useEffect(() => {
    lanesRef.current = onLanes;
  });

  React.useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    const eng: Engine = getEngine();
    const strips = Object.fromEntries(DECK_IDS.map((id) => [id, { tiles: new Map(), sig: "", wave: null, rate: 1, loop: null } satisfies Strips])) as unknown as Record<AnyDeckId, Strips>;
    let col: Colours | null = null;
    let colAt = -1e9;
    let drawn = "";
    let extra = "";
    const span = ZOOMS[zoom]!;
    // The song each main deck last played: done with, it gives its room back.
    const played: Partial<Record<AnyDeckId, string>> = {};

    const colours = (now: number): Colours => {
      if (col && now - colAt < 1000) return col;
      colAt = now;
      const s = getComputedStyle(cv);
      const v = (n: string) => s.getPropertyValue(n).trim();
      const deck = Object.fromEntries(DECK_IDS.map((id) => [id, resolveColor(s, DECK_COLOR[id])])) as Record<AnyDeckId, string>;
      const c = { deck, ink: v("--ink"), violet: v("--violet"), accent: v("--accent"), background: v("--background"), mono: v("--font-mono"), display: v("--font-display") };
      col = { ...c, key: JSON.stringify(c) };
      return col;
    };

    return onFrame((now) => {
      const { w, h, dpr } = fit(cv);
      const c = cv.getContext("2d");
      if (!c || !w || !h) return;
      const k = colours(now);
      const showC = showsLane(eng.all.C);
      const showD = showsLane(eng.all.D);
      if (`${showC}${showD}` !== extra) {
        extra = `${showC}${showD}`;
        lanesRef.current?.(showC, showD);
      }
      const live = DECK_IDS.some((id) => eng.all[id].playing);
      const still = live ? "" : `${w}|${h}|${k.key}|${extra}|${DECK_IDS.map((id) => `${eng.all[id].track?.id}@${eng.all[id].position().toFixed(3)}:${eng.all[id].wave?.peak.length}`).join()}`;
      if (still && still === drawn) return;
      drawn = still;
      const side = Math.round(Math.min(40 * dpr, h * 0.16));
      const top = showC ? side : 0;
      const { A, B } = eng.decks;
      for (const d of [A, B]) if (d.playing && d.track) played[d.id] = d.track.id;
      // Both halves are equal while both songs matter; a deck that's empty or
      // played out keeps a sliver, and the other one gets the window.
      const idle = !A.playing && !B.playing;
      const wants = (d: Deck) => d.playing || (!!d.track && (idle || played[d.id] !== d.track.id));
      const share = wants(A) === wants(B) ? 0.5 : wants(A) ? 0.76 : 0.24;
      const mid = Math.round(top + (h - (showD ? side : 0) - top) * share);
      const lanes: Record<AnyDeckId, Lane | null> = {
        A: { y: top, h: mid - top, dir: -1 },
        B: { y: mid, h: h - (showD ? side : 0) - mid, dir: 1 },
        C: showC ? { y: 0, h: side, dir: -1 } : null,
        D: showD ? { y: h - side, h: side, dir: 1 } : null,
      };
      c.clearRect(0, 0, w, h);
      const pxs = w / (2 * span);
      const centre = Math.round(w / 2);
      for (const id of DECK_IDS) {
        const lane = lanes[id];
        const deck = eng.all[id];
        const wv = deck.wave;
        if (!lane || !deck.track || !wv) continue;
        c.save();
        c.beginPath();
        c.rect(0, lane.y, w, lane.h);
        c.clip();
        c.globalAlpha = deck.playing ? 1 : 0.45;
        if (deck.loop && (id === "C" || id === "D")) drawLoop(c, deck, wv, strips[id], lane, w, centre, pxs, dpr, k);
        else drawDeck(c, deck, wv, strips[id], lane, w, centre, pxs, dpr, k);
        c.restore();
      }
      // What's been played steps back; the seam and the playhead sit on top.
      c.globalAlpha = 0.4;
      c.fillStyle = k.background;
      c.fillRect(0, 0, centre, h);
      c.globalAlpha = 0.5;
      c.fillStyle = k.ink;
      c.fillRect(0, mid, w, dpr);
      if (showC) c.fillRect(0, side, w, dpr);
      if (showD) c.fillRect(0, h - side, w, dpr);
      c.globalAlpha = 1;
      c.fillRect(centre - dpr, 0, 2 * dpr, h);
    });
  }, [zoom]);

  return (
    <canvas
      ref={ref}
      aria-hidden
      onWheel={(e) => useLayout.getState().zoomBy(Math.sign(e.deltaY))}
      className={cn("block h-full w-full bg-muted", className)}
    />
  );
}

function drawDeck(c: CanvasRenderingContext2D, deck: Deck, wv: Waveform, st: Strips, lane: Lane, w: number, centre: number, pxsHeard: number, dpr: number, col: Colours) {
  const tr = deck.track!;
  if (Math.abs(st.rate / deck.rate - 1) > STRETCH) st.rate = deck.rate;
  const pxs = pxsHeard / st.rate;
  const sig = `${tr.id}|${wv.peak.length}|${lane.h}|${pxs}|${col.key}`;
  if (sig !== st.sig || st.wave !== wv) {
    st.tiles = new Map();
    st.sig = sig;
    st.wave = wv;
  }
  const pos = deck.position(deck.heardTime());
  // Between repaints a tempo ride only stretches the strips; at a steady rate they land on whole pixels.
  const stretch = st.rate / deck.rate;
  const exact = Math.abs(stretch - 1) < 1e-4;
  const view = pxs * (exact ? 1 : stretch);
  const at = (sec: number) => centre + (sec - pos) * view;
  const x0 = pos - centre / view;
  const k0 = Math.floor((x0 * pxs) / TILE);
  const k1 = Math.floor(((x0 + w / view) * pxs) / TILE);
  const shift = Math.round(pos * pxs) - centre;
  let painted = 0;
  for (let k = k0; k <= k1 + 1; k++) {
    let t = st.tiles.get(k);
    // The strip just ahead is painted a frame early, one per frame at most.
    if (!t && (k <= k1 || painted === 0)) {
      t = newCanvas(TILE, lane.h);
      const tc = t.getContext("2d");
      if (tc) paintTile(tc, wv, deck, (k * TILE) / pxs, pxs, lane, dpr, col);
      st.tiles.set(k, t);
      painted++;
    }
    if (!t || k > k1) continue;
    if (exact) c.drawImage(t, k * TILE - shift, lane.y);
    else c.drawImage(t, at((k * TILE) / pxs), lane.y, TILE * stretch + 0.5, lane.h);
  }
  if (st.tiles.size > MAX_TILES) for (const k of [...st.tiles.keys()]) if (k < k0 - 2 || k > k1 + 3) st.tiles.delete(k);

  const g = gridOf(tr.analysis);
  const X = (bar: number) => at(posOfBar(g, bar));
  const up = lane.dir < 0;
  const colour = col.deck[deck.id];
  const lp = deck.loop;
  if (lp && deck.playing) {
    c.globalAlpha = 0.18;
    c.fillStyle = colour;
    c.fillRect(at(lp.a), lane.y, lp.len * view, lane.h);
    c.globalAlpha = 1;
    c.fillRect(at(lp.a), lane.y, 2 * dpr, lane.h);
    c.fillRect(at(lp.a + lp.len) - 2 * dpr, lane.y, 2 * dpr, lane.h);
  }
  // The set's plans for this deck: effects as brackets, the way out as a lit region.
  const con = getConductor();
  if (!con?.running || !con.plan) return;
  const i = con.leadDeck === deck ? con.plan.tracks.findIndex((t, n) => n >= con.index && t.id === tr.id) : -1;
  if (i < 0) return;
  const edge = up ? lane.y + 32 * dpr : lane.y + lane.h - 34 * dpr;
  c.font = `${9 * dpr}px ${col.mono}`;
  for (const cue of con.plan.tracks[i]!.fx) {
    const x = X(cue.bar);
    const xe = X(cue.bar + cue.beats / 4);
    if (xe < 0 || x > w) continue;
    c.fillStyle = colour;
    c.globalAlpha = 0.9;
    c.fillRect(x, edge, Math.max(3 * dpr, xe - x), 3 * dpr);
    c.fillStyle = col.ink;
    c.fillText(cue.fx.split(":")[0]!.replace(/_/g, " "), x, up ? edge + 13 * dpr : edge - 4 * dpr);
  }
  const next = con.plan.tracks[i + 1];
  if (!next || con.index !== i) return;
  const x = X(next.trans.fromBar);
  if (x > w) return;
  const xe = Math.max(x + 4 * dpr, X(next.trans.fromBar + next.trans.len));
  c.fillStyle = col.accent;
  c.globalAlpha = 0.16;
  c.fillRect(x, lane.y, xe - x, lane.h);
  c.globalAlpha = 1;
  c.fillRect(x, lane.y, 3 * dpr, lane.h);
  c.font = `600 ${15 * dpr}px ${col.display}`;
  c.fillText((MOVE_LABEL[next.trans.kind] ?? next.trans.kind).toUpperCase(), x + 9 * dpr, lane.y + lane.h / 2 + 5 * dpr);
}

/** A loop deck shows its loop coming round and round, not the song it was cut from. */
function drawLoop(c: CanvasRenderingContext2D, deck: Deck, wv: Waveform, st: Strips, lane: Lane, w: number, centre: number, pxsHeard: number, dpr: number, col: Colours) {
  const lp = deck.loop!;
  const pxs = pxsHeard / deck.rate;
  const len = Math.max(8, Math.round(lp.len * pxs));
  const key = `${deck.track!.id}|${lp.a}|${len}|${lane.h}|${wv.peak.length}|${col.key}`;
  if (st.loop?.key !== key) {
    const img = newCanvas(len, lane.h);
    const ic = img.getContext("2d");
    if (ic) {
      paintWave(ic, wv, lp.a, len / lp.len, len, lane, dpr, col.deck[deck.id], col.ink);
      ic.fillStyle = col.ink;
      ic.globalAlpha = 0.8;
      ic.fillRect(0, 0, 2 * dpr, lane.h);
    }
    st.loop = { key, img };
  }
  const f = (((deck.position(deck.heardTime()) - lp.a) / lp.len) % 1 + 1) % 1;
  const start = Math.round(centre - f * len);
  for (let x = start - Math.ceil(start / len) * len; x < w; x += len) c.drawImage(st.loop.img, x, lane.y);
}

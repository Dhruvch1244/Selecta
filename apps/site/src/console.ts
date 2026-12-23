import * as THREE from "three";
import { covers, SHEET } from "./art";
import { BARS, COLS } from "./music";
import { type Box, type Control, type Layout, PX, type Tint, type Word } from "./desk";

/** What the console shows this frame. */
export interface Shown {
  pos: number;
  bpm: [string, string];
  /** How far each is from its song's own ("+2.4%"), or nothing. */
  tempo: [string, string];
  songs: readonly [string, string];
  /** Which cover each deck's song has. */
  cover: readonly [number, number];
  /** What the set is asked for. */
  asked: string;
  /** The move being played, or what to try. */
  doing: string;
  /** What is heard of each deck's voices (its loop deck's too), after every fader. */
  gains: number[][];
  loops: readonly [number, number];
  main: number;
  on: readonly [boolean, boolean];
  tab: "fx" | "crates";
  value: (c: Control) => number;
  lit: (c: Control) => boolean;
  /** The control under the pointer or with keyboard focus. */
  hot: string;
  held: string;
}

/** The app's own colours (its dark theme's tokens). */
const APP = { cyan: "#2fdcec", magenta: "#ff4b8b", warm: "#f7a64d", violet: "#a884ff", ink: "#f3eff8", soft: "#b3aac2", void: "#0b0910", card: "#14111b", glass: "#191521", button: "#221d2d", rule: "#2b2636", groove: "#0c0a12" } as const;
const FONT = { sans: "'Hanken Grotesk Variable', system-ui, sans-serif", display: "'Bebas Neue', sans-serif", mono: "'Space Mono', monospace" } as const;
const lin = (hex: string) => new THREE.Color(hex);
const INKS = Object.fromEntries(Object.entries(APP).map(([k, v]) => [k, lin(v)])) as Record<keyof typeof APP, THREE.Color>;

/** How high things stand on the desk. */
const PANEL = 0.05;
const STRIP = 0.075;
const CAP = 0.15;

/** Each stem's envelope at a bar of a deck: what the waveforms and the platters draw. */
const pick = /* glsl */ `
uniform sampler2D uEnvA, uEnvB;
uniform float uPos;
uniform vec4 uStemsA, uStemsB;
uniform vec3 uCyan, uMagenta;
const float N = ${BARS}.;
/** 1 under the edge, 0 over it, one pixel soft. */
float under(float x, float edge) { float d = edge - x; return clamp(d / max(fwidth(d), 1e-5) + .5, 0., 1.); }
vec4 env(float deck, float bar) {
  vec2 st = vec2(fract(bar), (floor(mod(bar, N)) + .5) / N);
  return deck < .5 ? texture2D(uEnvA, st) : texture2D(uEnvB, st);
}
float top(vec4 v) { return max(max(v.x, v.y), max(v.z, v.w)); }`;

const flatVertex = `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }`;

/** The app's two waveforms, back to back on one line, scrolling past the playhead. */
const wavesFragment = /* glsl */ `
precision highp float;
${pick}
uniform float uSpan;
varying vec2 vUv;
void main() {
  float off = (vUv.x - .5) * uSpan, px = fwidth(off);
  float y = (vUv.y - .5) * 2.;
  float d = step(y, 0.), a = abs(y);
  // Whole columns, as the app draws it.
  float at = uPos + (floor(off / (px * 2.)) + .5) * px * 2. + N;
  vec4 e = env(d, at), h = e * (d < .5 ? uStemsA : uStemsB);
  vec3 c = d < .5 ? uCyan : uMagenta;
  vec3 col = vec3(.0040, .0032, .0062);
  float bar = abs(fract(uPos + off + .5) - .5), beat = abs(fract((uPos + off) * 4. + .5) - .5) / 4.;
  col += .035 * step(beat, px * .5) + .12 * step(bar, px * .6);
  float gone = off < 0. ? .45 : 1.;
  col = mix(col, c * .12 * gone, under(a, pow(top(e), 1.2) * .9));
  col = mix(col, c * .30 * gone, under(a, pow(top(h), 1.2) * .9));
  col = mix(col, c * gone, under(a, pow(max(h.y, h.z), 1.5) * .6));
  col = mix(col, vec3(.88) * gone, under(a, pow(h.w, 1.4) * .34) * step(.02, h.w));
  col = mix(col, vec3(.9), step(abs(off), px * 1.2));
  col = mix(col, vec3(.25), step(a, fwidth(y)));
  gl_FragColor = vec4(col, 1.);
}`;

/** The whole song in a strip, the played part lit, a mark on every cue. */
const stripFragment = /* glsl */ `
precision highp float;
${pick}
uniform float uSide, uHot;
varying vec2 vUv;
void main() {
  float bar = vUv.x * N;
  float e = top(env(uSide, bar)), h = top(env(uSide, bar) * (uSide < .5 ? uStemsA : uStemsB));
  float a = abs(vUv.y - .5) * 2.;
  vec3 c = uSide < .5 ? uCyan : uMagenta;
  vec3 col = vec3(.0040, .0032, .0062) + c * uHot * .03;
  float gone = bar < uPos ? .4 : 1.;
  col = mix(col, c * .14, under(a, .06 + .9 * e));
  col = mix(col, c * .75 * gone, under(a, .06 + .9 * h));
  col = mix(col, vec3(.45), step(abs(fract(bar + .5) - .5), fwidth(bar) * .5));
  col = mix(col, vec3(.95), step(abs(bar - uPos), fwidth(bar)));
  gl_FragColor = vec4(col, 1.);
}`;

/** The app's platter: the song round the rim, the played part lit, a glow while it plays, and the cover for a label. */
const platterFragment = /* glsl */ `
precision highp float;
${pick}
uniform sampler2D uCovers;
uniform float uSide, uOn, uHot, uCover;
varying vec2 vUv;
const float TAU = 6.2831853;
void main() {
  vec2 p = (vUv - .5) * 2.4;
  float r = length(p), a = fract(atan(p.x, p.y) / TAU + 1.);
  vec3 c = uSide < .5 ? uCyan : uMagenta;
  float at = fract(uPos / N);
  vec4 e = env(uSide, a * N);
  float level = min(1., top(uSide < .5 ? uStemsA : uStemsB)) * uOn;
  vec3 col = vec3(.0052, .0042, .0078);
  float lines = abs(fract(r * 26.) - .5) * 2.;
  col += .010 * smoothstep(.72, 1., lines);
  float glint = pow(abs(cos(atan(p.y, p.x) - .8)), 24.) + .6 * pow(abs(cos(atan(p.y, p.x) + .6)), 36.);
  col += glint * .022 * (.6 + .4 * lines);
  float wave = under(r, .93) * under(.93 - .44 * pow(top(e), 1.3), r) * step(.45, r);
  col = mix(col, mix(vec3(.075, .070, .085), c, step(a, at)) * (.55 + .45 * lines), wave * .92);
  float d = abs(a - at); d = min(d, 1. - d) * TAU * r;
  col = mix(col, vec3(.95), under(d, .013) * step(.42, r) * step(r, .97));
  // The label turns with the record: one turn a bar.
  float t = uPos * TAU;
  vec2 q = mat2(cos(t), -sin(t), sin(t), cos(t)) * p / .385;
  vec2 cell = vec2(mod(uCover, ${SHEET}.), floor(uCover / ${SHEET}.));
  vec2 st = (cell + clamp(vec2(q.x, -q.y) * .5 + .5, .01, .99)) / ${SHEET}.;
  vec3 art = texture2D(uCovers, vec2(st.x, 1. - st.y)).rgb * mix(.45, 1., level);
  col = mix(col, c * mix(.35, 1., level), under(r, .42));
  col = mix(col, art, under(r, .385));
  col = mix(col, vec3(.004), under(r, .04));
  col += c * uHot * .30 * smoothstep(.93, .97, r) * under(r, 1.);
  float disc = under(r, 1.);
  float halo = level * .55 * exp(-max(0., r - 1.) * 14.);
  gl_FragColor = vec4(mix(c, col, disc), max(disc, halo * step(r, 1.2) * (1. - smoothstep(1.08, 1.2, r))));
}`;

/**
 * Everything with corners: panels, buttons, slots, fader caps, meters. One
 * box, its corners pushed out in the shader so they stay round at any size,
 * its top flat in the app's own colour with the app's hairline round it.
 */
const slabVertex = /* glsl */ `
attribute vec3 aCorner;      // which corner (x, z: -1 or 1), and top (1) or foot (0)
attribute vec2 aOut;         // where on the corner's arc
attribute vec4 iAt;          // x, z, width, depth
attribute vec3 iHigh;        // foot, height, corner radius
attribute vec3 iFill, iLine;
varying vec3 vFill, vLine;
varying vec2 vP, vHalf;
varying float vR, vTop, vShade;
void main() {
  vec2 half_ = iAt.zw * .5;
  float r = min(iHigh.z, min(half_.x, half_.y));
  vec2 p = aCorner.xy * (half_ - r) + aOut * r;
  vFill = iFill; vLine = iLine; vP = p; vHalf = half_; vR = r;
  vTop = normal.y;
  vShade = .34 + .30 * max(0., dot(normal.xz, normalize(vec2(-.35, 1.))));
  gl_Position = projectionMatrix * modelViewMatrix * vec4(iAt.x + p.x, iHigh.x + iHigh.y * aCorner.z, iAt.y + p.y, 1.);
}`;
const slabFragment = /* glsl */ `
precision highp float;
varying vec3 vFill, vLine;
varying vec2 vP, vHalf;
varying float vR, vTop, vShade;
void main() {
  if (vTop < .5) { gl_FragColor = vec4(mix(vFill, vLine, .5) * vShade * 1.6, 1.); return; }
  vec2 q = abs(vP) - vHalf + vR;
  float d = length(max(q, 0.)) + min(max(q.x, q.y), 0.) - vR;
  float px = max(fwidth(d), 1e-5);
  float line = clamp((d + max(${(1 / PX).toFixed(5)}, px)) / px + .5, 0., 1.);
  gl_FragColor = vec4(mix(vFill, vLine, line), 1.);
}`;

function slabGeometry(n: number): THREE.InstancedBufferGeometry {
  const ARC = 4;
  const [corner, out, normal, idx]: number[][] = [[], [], [], []];
  const round: [number, number, number, number][] = [];
  for (const [k, [x, z]] of ([[1, 1], [-1, 1], [-1, -1], [1, -1]] as const).entries())
    for (let i = 0; i <= ARC; i++) {
      const a = ((k + i / ARC) * Math.PI) / 2;
      round.push([x, z, Math.cos(a), Math.sin(a)]);
    }
  const m = round.length;
  for (const [x, z, ox, oz] of round) {
    corner!.push(x, z, 1); out!.push(ox, oz); normal!.push(0, 1, 0);
  }
  for (const top of [1, 0]) for (const [x, z, ox, oz] of round) {
    corner!.push(x, z, top); out!.push(ox, oz); normal!.push(ox, 0, oz);
  }
  for (let i = 1; i < m - 1; i++) idx!.push(0, i + 1, i);
  for (let i = 0; i < m; i++) {
    const j = (i + 1) % m;
    idx!.push(m + i, m + j, 2 * m + i, m + j, 2 * m + j, 2 * m + i);
  }
  const g = new THREE.InstancedBufferGeometry();
  const at = new THREE.Float32BufferAttribute(corner!, 3);
  g.setAttribute("position", at).setAttribute("aCorner", at);
  g.setAttribute("aOut", new THREE.Float32BufferAttribute(out!, 2));
  g.setAttribute("normal", new THREE.Float32BufferAttribute(normal!, 3));
  for (const [name, size] of [["iAt", 4], ["iHigh", 3], ["iFill", 3], ["iLine", 3]] as const) g.setAttribute(name, new THREE.InstancedBufferAttribute(new Float32Array(n * size), size));
  g.setIndex(idx!);
  g.instanceCount = n;
  return g;
}

/** Every box of one part of the console, in one draw. */
class Slabs {
  readonly mesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  private a: Record<"iAt" | "iHigh" | "iFill" | "iLine", THREE.BufferAttribute>;
  private changed = new Set<THREE.BufferAttribute>();
  constructor(n: number) {
    const g = slabGeometry(n);
    this.mesh = new THREE.Mesh(g, new THREE.ShaderMaterial({ vertexShader: slabVertex, fragmentShader: slabFragment, side: THREE.DoubleSide }));
    this.mesh.frustumCulled = false;
    this.a = { iAt: g.getAttribute("iAt"), iHigh: g.getAttribute("iHigh"), iFill: g.getAttribute("iFill"), iLine: g.getAttribute("iLine") } as typeof this.a;
  }
  private put(k: keyof typeof this.a, i: number, v: readonly number[]) {
    const at = this.a[k];
    const to = at.array;
    let same = true;
    for (let j = 0, o = i * at.itemSize; j < v.length; j++, o++) {
      if (Math.abs(to[o]! - v[j]!) < 1e-4) continue;
      to[o] = v[j]!;
      same = false;
    }
    if (!same) this.changed.add(at);
  }
  box(i: number, b: Box, foot: number, high: number, r: number) {
    this.put("iAt", i, [b.x, b.z, b.w, b.d]);
    this.put("iHigh", i, [foot, high, r]);
  }
  ink(i: number, fill: THREE.Color, line: THREE.Color) {
    this.put("iFill", i, [fill.r, fill.g, fill.b]);
    this.put("iLine", i, [line.r, line.g, line.b]);
  }
  /** Only what moved or changed colour goes to the GPU. */
  send() {
    for (const a of this.changed) a.needsUpdate = true;
    this.changed.clear();
  }
}

/** Words that stay put (their colour may change), from one sheet in one draw. */
class Words {
  readonly mesh: THREE.Mesh;
  private ink: THREE.BufferAttribute;
  private now: string[] = [];
  constructor(list: (Word & { y: number; room?: number })[]) {
    const SCALE = 2.4; // sheet pixels to one of the app's
    const canvas = document.createElement("canvas");
    const c = canvas.getContext("2d")!;
    const font = (w: Word, k = 1) => `${w.face ? 400 : 600} ${w.size * SCALE * k}px ${FONT[w.face ?? "sans"]}`;
    let [x, y, tall] = [0, 0, 0];
    const cells = list.map((w) => {
      c.font = font(w);
      let k = 1;
      let wide = c.measureText(w.text).width;
      if (w.room && wide > w.room * PX * SCALE) wide *= k = (w.room * PX * SCALE) / wide;
      const cell = { k, w: Math.ceil(wide) + 6, h: Math.ceil(w.size * SCALE * 1.4), x: 0, y: 0 };
      if (x + cell.w > 1024) [x, y, tall] = [0, y + tall, 0];
      Object.assign(cell, { x, y });
      x += cell.w;
      tall = Math.max(tall, cell.h);
      return cell;
    });
    canvas.width = 1024;
    canvas.height = Math.max(1, y + tall);
    c.fillStyle = "#fff";
    c.textBaseline = "middle";
    const [pos, uv, idx]: number[][] = [[], [], []];
    list.forEach((w, i) => {
      const s = cells[i]!;
      c.font = font(w, s.k);
      c.fillText(w.text, s.x + 3, s.y + s.h / 2 + 1);
      const [ww, hh] = [s.w / SCALE / PX, s.h / SCALE / PX];
      const left = w.x - (w.align === "left" ? 3 / SCALE / PX : w.align === "right" ? ww : ww / 2);
      for (const [a, b] of [[0, 0], [1, 0], [1, 1], [0, 1]] as const) {
        pos!.push(left + a * ww, w.y, w.z + (b - 0.5) * hh);
        uv!.push((s.x + a * s.w) / canvas.width, 1 - (s.y + b * s.h) / canvas.height);
      }
      idx!.push(i * 4, i * 4 + 3, i * 4 + 1, i * 4 + 1, i * 4 + 3, i * 4 + 2);
    });
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(pos!, 3));
    g.setAttribute("uv", new THREE.Float32BufferAttribute(uv!, 2));
    this.ink = new THREE.Float32BufferAttribute(new Float32Array(list.length * 16), 4);
    g.setAttribute("aInk", this.ink);
    g.setIndex(idx!);
    const map = new THREE.CanvasTexture(canvas);
    map.anisotropy = 8;
    this.mesh = new THREE.Mesh(g, new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, uniforms: { map: { value: map } },
      vertexShader: `attribute vec4 aInk; varying vec4 vInk; varying vec2 vUv; void main(){ vUv = uv; vInk = aInk; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }`,
      fragmentShader: `uniform sampler2D map; varying vec4 vInk; varying vec2 vUv; void main(){ gl_FragColor = vec4(vInk.rgb, vInk.a * texture2D(map, vUv).a); }`,
    }));
    this.mesh.renderOrder = 5;
    this.mesh.frustumCulled = false;
    list.forEach((w, i) => this.paint(i, w.colour));
  }
  paint(i: number, ink: keyof typeof APP | "", alpha = 1) {
    const key = ink + alpha;
    if (this.now[i] === key) return;
    this.now[i] = key;
    const c = INKS[ink || "ink"];
    for (let k = 0; k < 4; k++) this.ink.setXYZW(i * 4 + k, c.r, c.g, c.b, ink ? alpha : 0);
    this.ink.needsUpdate = true;
  }
}

/** The app's knob: a grey ring, the value's arc from the middle, a face and its pointer. */
const dialVertex = /* glsl */ `
attribute vec4 iAt;
attribute vec4 iInk;         // colour, and the value -1..1
attribute float iHot;
varying vec2 vP; varying vec4 vInk; varying float vHot;
void main() { vP = uv * 2. - 1.; vInk = iInk; vHot = iHot; gl_Position = projectionMatrix * modelViewMatrix * vec4(iAt.x + position.x * iAt.z, iAt.w + position.y, iAt.y + position.z * iAt.z, 1.); }`;
const dialFragment = /* glsl */ `
precision highp float;
varying vec2 vP; varying vec4 vInk; varying float vHot;
uniform vec3 uRing, uFace, uInk;
void main() {
  float r = length(vP), a = atan(vP.x, vP.y), px = fwidth(r);   // 0 straight up, clockwise
  const float S = 2.3562;
  float ring = clamp((.12 - abs(r - .84)) / px + .5, 0., 1.);
  float to = vInk.w * S;
  float lit = step(min(0., to) - .02, a) * step(a, max(0., to) + .02) * step(.01, abs(vInk.w));
  vec4 c = vec4(mix(uRing, vInk.rgb, lit), ring * step(abs(a), S));
  float face = clamp((.62 - r) / px + .5, 0., 1.);
  c = mix(c, vec4(mix(uFace, vInk.rgb, vHot * .35), 1.), face);
  vec2 q = mat2(cos(to), sin(to), -sin(to), cos(to)) * vP;
  float mark = clamp((.075 - abs(q.x)) / px + .5, 0., 1.) * step(.24, q.y) * step(q.y, .58);
  c = mix(c, vec4(uInk, 1.), mark);
  gl_FragColor = c;
}`;

/** A canvas lying on the console, for words that change. */
class Sign {
  readonly mesh: THREE.Mesh;
  private c: CanvasRenderingContext2D;
  private map: THREE.CanvasTexture;
  private key = "";
  /** Its size in the app's pixels. */
  readonly w: number;
  readonly h: number;
  constructor(b: Box, y: number, private scale: number, unit = PX) {
    const canvas = document.createElement("canvas");
    [this.w, this.h] = [b.w * unit, b.d * unit];
    canvas.width = Math.round(this.w * scale);
    canvas.height = Math.round(this.h * scale);
    this.c = canvas.getContext("2d")!;
    this.map = new THREE.CanvasTexture(canvas);
    this.map.colorSpace = THREE.SRGBColorSpace;
    this.map.anisotropy = 8;
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(b.w, b.d).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ map: this.map, transparent: true, depthWrite: false, toneMapped: false }));
    this.mesh.position.set(b.x, y, b.z);
    this.mesh.renderOrder = 6;
  }
  /** Redrawn only when what it says changes. */
  write(key: string, draw: (c: CanvasRenderingContext2D, w: number, h: number) => void) {
    if (key === this.key) return;
    this.key = key;
    this.c.setTransform(this.scale, 0, 0, this.scale, 0, 0);
    this.c.clearRect(0, 0, this.w, this.h);
    this.c.textBaseline = "middle";
    draw(this.c, this.w, this.h);
    this.map.needsUpdate = true;
  }
}
/** Text in no more than `room`, cut with dots. */
function fit(c: CanvasRenderingContext2D, text: string, room: number): string {
  let t = text;
  while (t.length > 1 && c.measureText(t).width > room) t = `${t.slice(0, -2).trimEnd()}…`;
  return t;
}

/** One part of the console: the desk, or the screen (laid out flat too, then stood up). */
interface Part {
  group: THREE.Group;
  slabs: Slabs;
  words: Words;
  /** What each word belongs to: a control's cap, or its other cap for when it is lit. */
  owner: { c: Control; on: boolean | null }[];
  buttons: Control[];
  sliding: Control[];
  /** The first box of the buttons, the slides' caps and the meters. */
  first: { button: number; cap: number; meter: number };
}

/** The app, built as a thing you can put your hands on. A few draw calls for each half. */
export class Console {
  readonly group = new THREE.Group();
  private parts: Record<"desk" | "screen", Part>;
  private screenPlane = new THREE.Plane();
  private dials: { mesh: THREE.Mesh<THREE.InstancedBufferGeometry>; list: Control[] }[] = [];
  private shared: Record<string, THREE.IUniform>;
  private platters: { c: Control; m: THREE.ShaderMaterial }[] = [];
  private strips: { c: Control; m: THREE.ShaderMaterial }[] = [];
  private tiles: { list: Control[]; lit: THREE.BufferAttribute } | null = null;
  private heads: Sign[];
  private news: Sign;
  private asked: Sign | null = null;
  private pushed = new Map<string, number>();
  private levels = [0, 0, 0, 0, 0];

  constructor(readonly plan: Layout, private env: THREE.DataTexture[]) {
    const { controls, screen } = plan;
    const sheet = new THREE.CanvasTexture(covers());
    sheet.colorSpace = THREE.SRGBColorSpace;
    sheet.anisotropy = 4;
    this.shared = {
      uEnvA: { value: env[0] }, uEnvB: { value: env[1] }, uPos: { value: 0 }, uCovers: { value: sheet },
      uStemsA: { value: new THREE.Vector4(1, 1, 1, 1) }, uStemsB: { value: new THREE.Vector4(1, 1, 1, 1) },
      uCyan: { value: INKS.cyan }, uMagenta: { value: INKS.magenta },
    };
    this.parts = { desk: this.part("desk"), screen: this.part("screen") };
    const { desk, screen: back } = this.parts;
    // The screen is drawn lying down like the desk, its foot at the hinge, then stood up.
    back.group.position.set(0, 0.02, plan.z - plan.d / 2 - 0.12);
    back.group.rotation.x = Math.PI / 2 - 0.5;

    const plane = (to: THREE.Group, b: Box, y: number, m: THREE.Material, order = 3) => {
      const o = new THREE.Mesh(new THREE.PlaneGeometry(b.w, b.d).rotateX(-Math.PI / 2), m);
      o.position.set(b.x, y, b.z);
      o.renderOrder = order;
      to.add(o);
    };
    const shader = (fragmentShader: string, uniforms: Record<string, THREE.IUniform> = {}, transparent = false) => new THREE.ShaderMaterial({ vertexShader: flatVertex, fragmentShader, uniforms: { ...this.shared, ...uniforms }, transparent, depthWrite: !transparent });
    for (const c of controls) {
      if (c.kind === "platter") {
        const m = shader(platterFragment, { uSide: { value: c.deck }, uOn: { value: 1 }, uHot: { value: 0 }, uCover: { value: 0 } }, true);
        plane(desk.group, { ...c, w: c.w * 1.2, d: c.d * 1.2 }, 0.17, m);
        this.platters.push({ c, m });
      } else if (c.kind === "strip") {
        const m = shader(stripFragment, { uSide: { value: c.deck }, uHot: { value: 0 } });
        plane(desk.group, c, PANEL + 0.012, m);
        this.strips.push({ c, m });
      }
    }
    plane(back.group, plan.waves, PANEL + 0.012, shader(wavesFragment, { uSpan: { value: plan.tall ? 1.6 : 4.6 } }));
    for (const part of [desk, back]) this.addDials(part, controls.filter((c) => c.kind === "knob" && this.parts[c.on] === part));
    this.addTiles(controls.filter((c) => c.id.startsWith("song.")));

    this.heads = plan.heads.map((h) => new Sign(h, PANEL + 0.015, 2.5));
    this.heads.forEach((h) => desk.group.add(h.mesh));
    this.news = new Sign(plan.news, PANEL + 0.03, plan.tall ? 2.4 : 2);
    back.group.add(this.news.mesh);
    const night = controls.find((c) => c.id === "mix.night");
    if (night) back.group.add((this.asked = new Sign(night, CAP + 0.01, 2)).mesh);
    this.group.add(desk.group, back.group);
    void screen;
  }

  private part(on: "desk" | "screen"): Part {
    const { plan } = this;
    const group = new THREE.Group();
    const mine = plan.controls.filter((c) => c.on === on);
    const buttons = mine.filter((c) => c.kind === "button");
    const sliding = mine.filter((c) => c.kind === "fader" || c.kind === "cross");
    const panels = plan.panels.filter((p) => p.on === on);
    const meters = on === "desk" ? plan.meters : [];
    const rims = mine.filter((c) => c.kind === "platter");
    const slabs = new Slabs(1 + panels.length + rims.length + sliding.length * 3 + buttons.length + meters.length * 2);
    let i = 0;
    const fixed = (b: Box, foot: number, high: number, r: number, fill: THREE.Color, line: THREE.Color) => {
      slabs.box(i, b, foot, high, r);
      slabs.ink(i++, fill, line);
    };
    // The body: the app's window.
    if (on === "desk") fixed({ x: 0, z: plan.z, w: plan.w + 0.24, d: plan.d + 0.2 }, -0.5, 0.5, 0.14, INKS.void, INKS.rule);
    else fixed({ x: 0, z: -plan.screen.h / 2, w: plan.screen.w + 0.24, d: plan.screen.h + 0.16 }, -0.16, 0.16, 0.14, INKS.void, INKS.rule);
    for (const p of panels) fixed(p, p.raised ? PANEL : 0, p.raised ? STRIP - PANEL : PANEL, 8 / PX, p.raised ? INKS.glass : INKS.card, p.raised ? INKS.glass : INKS.rule);
    for (const c of rims) fixed({ ...c, w: c.w + 0.04, d: c.d + 0.04 }, PANEL, 0.11, c.w, INKS.void, INKS.rule);
    for (const c of sliding) {
      const cross = c.kind === "cross";
      fixed({ x: c.x, z: c.z, w: cross ? c.w : 5 / PX, d: cross ? 5 / PX : c.d }, STRIP, 0.004, 0.03, INKS.groove, INKS.groove);
    }
    for (const m of meters) fixed(m, STRIP, 0.004, 0.03, INKS.groove, INKS.groove);
    const first = { button: i, cap: i + buttons.length, meter: i + buttons.length + sliding.length * 2 };

    const owner: Part["owner"] = [];
    const list: (Word & { y: number; room?: number })[] = [];
    for (const w of plan.words) if (w.on === on) list.push({ ...w, y: STRIP + 0.006 });
    const free = list.length;
    for (const c of buttons) {
      const song = c.id.startsWith("song.");
      const size = plan.tall ? 24 : song ? 11 : c.w * PX < 24 ? 10.5 : c.d * PX < 22 ? 10 : 12;
      const left = c.soft && c.id.includes(".pad.") && !plan.tall;
      const at = song ? { x: c.x - c.w / 2 + 6 / PX, z: c.z + c.d / 2 - 11 / PX, align: "left" as const } : left ? { x: c.x - c.w / 2 + 8 / PX, z: c.z, align: "left" as const } : { x: c.x, z: c.z };
      for (const [text, state] of c.capOn ? ([[c.cap, false], [c.capOn, true]] as const) : ([[c.cap, null]] as const)) {
        if (!text) continue;
        list.push({ ...at, text, size, colour: "ink", on, y: CAP + 0.012, room: c.w - (song || left ? 12 : 4) / PX });
        owner.push({ c, on: state });
      }
    }
    const words = new Words(list);
    group.add(slabs.mesh, words.mesh);
    const part = { group, slabs, words, owner, buttons, sliding, first };
    (part as Part & { free: number }).free = free;
    return part;
  }

  private addDials(part: Part, list: Control[]) {
    if (!list.length) return;
    const g = new THREE.InstancedBufferGeometry();
    const flat = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    g.setIndex(flat.getIndex()).setAttribute("position", flat.getAttribute("position")).setAttribute("uv", flat.getAttribute("uv"));
    g.setAttribute("iAt", new THREE.InstancedBufferAttribute(new Float32Array(list.flatMap((c) => [c.x, c.z, c.w, STRIP + 0.03])), 4));
    g.setAttribute("iInk", new THREE.InstancedBufferAttribute(new Float32Array(list.flatMap((c) => [...INKS[c.colour].toArray(), 0])), 4));
    g.setAttribute("iHot", new THREE.InstancedBufferAttribute(new Float32Array(list.length), 1));
    g.instanceCount = list.length;
    const mesh = new THREE.Mesh(g, new THREE.ShaderMaterial({ vertexShader: dialVertex, fragmentShader: dialFragment, transparent: true, depthWrite: false, uniforms: { uRing: { value: INKS.button }, uFace: { value: lin("#2a2438") }, uInk: { value: INKS.ink } } }));
    mesh.frustumCulled = false;
    mesh.renderOrder = 4;
    part.group.add(mesh);
    this.dials.push({ mesh, list });
  }

  /** The set's timeline: each song's cover on its block, darker towards its name. */
  private addTiles(list: Control[]) {
    if (!list.length) return;
    const [pos, uv, low, idx]: number[][] = [[], [], [], []];
    list.forEach((c, i) => {
      const [col, row] = [i % SHEET, Math.floor(i / SHEET)];
      // A block's shape, cut from the middle of its square cover.
      const [w, d] = [c.w - 2 / PX, c.d - 3 / PX];
      const [cu, cv] = w > d ? [1, d / w] : [w / d, 1];
      for (const [a, b] of [[0, 0], [1, 0], [1, 1], [0, 1]] as const) {
        pos!.push(c.x + (a - 0.5) * w, CAP + 0.004, c.z + (b - 0.5) * d + 1 / PX);
        uv!.push((col + 0.5 + (a - 0.5) * cu * 0.98) / SHEET, 1 - (row + 0.5 + (b - 0.5) * cv * 0.98) / SHEET);
        low!.push(b);
      }
      idx!.push(i * 4, i * 4 + 3, i * 4 + 1, i * 4 + 1, i * 4 + 3, i * 4 + 2);
    });
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(pos!, 3));
    g.setAttribute("uv", new THREE.Float32BufferAttribute(uv!, 2));
    g.setAttribute("aLow", new THREE.Float32BufferAttribute(low!, 1));
    const lit = new THREE.Float32BufferAttribute(new Float32Array(list.length * 4), 1);
    g.setAttribute("aLit", lit);
    g.setIndex(idx!);
    const mesh = new THREE.Mesh(g, new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, uniforms: { uCovers: this.shared.uCovers! },
      vertexShader: `attribute float aLow, aLit; varying float vLow, vLit; varying vec2 vUv; void main(){ vUv = uv; vLow = aLow; vLit = aLit; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }`,
      fragmentShader: `uniform sampler2D uCovers; varying float vLow, vLit; varying vec2 vUv; void main(){ vec3 c = texture2D(uCovers, vUv).rgb * mix(.42, .9, vLit); gl_FragColor = vec4(mix(c, vec3(.008, .006, .012), smoothstep(.25, .72, vLow) * .86), 1.); }`,
    }));
    mesh.renderOrder = 4;
    mesh.frustumCulled = false;
    this.parts.screen.group.add(mesh);
    this.tiles = { list, lit };
  }

  /** What a ray from the eye points at: the desk's top first, then the screen. */
  aim(ray: THREE.Ray): { c: Control | null; x: number; z: number } | null {
    const p = new THREE.Vector3();
    const top = ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), -CAP - this.group.position.y), p);
    const desk = top && { c: this.at("desk", p.x, p.z), x: p.x, z: p.z };
    if (desk?.c) return desk;
    const back = this.parts.screen.group;
    back.updateWorldMatrix(true, false);
    this.screenPlane.setFromNormalAndCoplanarPoint(new THREE.Vector3(0, 1, 0).applyQuaternion(back.quaternion), back.localToWorld(new THREE.Vector3(0, CAP, 0)));
    if (ray.intersectPlane(this.screenPlane, p)) {
      back.worldToLocal(p);
      const c = this.at("screen", p.x, p.z);
      if (c) return { c, x: p.x, z: p.z };
    }
    return desk || null;
  }
  private tab: Shown["tab"] = "fx";
  /** The control at a point of a part's top, thumbs allowed a little over the edge. */
  private at(on: "desk" | "screen", x: number, z: number): Control | null {
    const over = this.plan.tall ? 0.05 : 0.02;
    for (const c of this.plan.controls) {
      if (c.on !== on || (c.tab && c.tab !== this.tab)) continue;
      const [dx, dz] = [Math.abs(x - c.x), Math.abs(z - c.z)];
      if (c.kind === "platter" ? Math.hypot(dx, dz) < c.w / 2 : dx < c.w / 2 + over && dz < c.d / 2 + over) return c;
    }
    return null;
  }

  private fill = new THREE.Color();
  private line = new THREE.Color();
  update(s: Shown, dt: number) {
    const u = this.shared;
    this.tab = s.tab;
    u.uPos!.value = s.pos;
    (u.uStemsA!.value as THREE.Vector4).fromArray(s.gains[0]!);
    (u.uStemsB!.value as THREE.Vector4).fromArray(s.gains[1]!);
    for (const { c, m } of [...this.platters, ...this.strips]) m.uniforms.uHot!.value = s.hot === c.id || s.held === c.id ? 1 : 0;
    for (const { c, m } of this.platters) {
      m.uniforms.uOn!.value = s.on[c.deck!] ? 1 : 0;
      m.uniforms.uCover!.value = s.cover[c.deck!];
    }
    this.meter(s, dt);
    for (const part of [this.parts.desk, this.parts.screen]) this.paint(part, s, dt);
    for (const { mesh, list } of this.dials) {
      const [ink, hot] = [mesh.geometry.getAttribute("iInk"), mesh.geometry.getAttribute("iHot")] as THREE.BufferAttribute[];
      list.forEach((c, i) => {
        const [v, h] = [s.value(c), s.hot === c.id || s.held === c.id ? 1 : 0];
        if (Math.abs(ink!.getW(i) - v) > 1e-4) ink!.setW(i, v).needsUpdate = true;
        if (hot!.getX(i) !== h) hot!.setX(i, h).needsUpdate = true;
      });
    }
    if (this.tiles) {
      const { list, lit } = this.tiles;
      list.forEach((c, i) => {
        const v = s.lit(c) ? 1 : s.hot === c.id ? 0.7 : 0;
        if (lit.getX(i * 4) === v) return;
        for (let k = 0; k < 4; k++) lit.setX(i * 4 + k, v);
        lit.needsUpdate = true;
      });
    }
    this.write(s);
  }

  /** What each strip plays right now, read off the songs' own envelopes. */
  private meter(s: Shown, dt: number) {
    const col = Math.min(COLS - 1, Math.floor((s.pos % 1) * COLS));
    const at = (Math.floor(s.pos) * COLS + col) * 4;
    const heard = (d: number, k: number, g: number) => ((this.env[d]!.image.data as Uint8Array)[at + k]! / 255) * g;
    const now = [0, 1].map((d) => Math.max(...s.gains[d]!.map((g, k) => heard(d, k, g))));
    now.push(heard(0, 3, s.loops[0]), heard(1, 3, s.loops[1]));
    now.push(Math.max(...now) * s.main);
    const fall = Math.exp(-dt * 7);
    this.levels = this.levels.map((v, i) => Math.max(Math.min(1, now[i]!), v * fall));
  }

  private paint(part: Part, s: Shown, dt: number) {
    const { slabs, words, buttons, sliding, first } = part;
    const { fill, line } = this;
    const quick = 1 - Math.exp(-dt * 30);
    buttons.forEach((c, i) => {
      const there = !c.tab || c.tab === s.tab;
      const was = this.pushed.get(c.id) ?? 0;
      const down = was + ((s.held === c.id ? 1 : 0) - was) * quick;
      this.pushed.set(c.id, down < 0.001 ? 0 : down);
      const [lit, hot] = [s.lit(c), s.hot === c.id];
      const foot = c.on === "desk" && !c.id.includes(".pfl") && !c.id.includes(".side") ? PANEL : STRIP;
      // (Folded away, a box of nothing.)
      slabs.box(first.button + i, there ? c : { x: c.x, z: c.z, w: 0, d: 0 }, foot, there ? (CAP - foot) * (1 - 0.6 * down) : 0, (c.on === "screen" && c.id.startsWith("song") ? 3 : 6) / PX);
      const own = INKS[c.colour];
      if (c.id === "mix.night") { fill.copy(INKS.groove); line.copy(INKS.rule); }
      else if (c.id.startsWith("song.")) { fill.copy(INKS.card).lerp(own, 0.12); line.copy(own); }
      else if (c.id === "mix.Double drop" && !lit) { fill.copy(INKS.warm); line.copy(INKS.warm); }
      else if (lit && c.soft) { fill.copy(INKS.card).lerp(own, 0.14); line.copy(own); }
      else if (lit) { fill.copy(own); line.copy(own); }
      else if (c.soft && c.colour !== "ink") { fill.copy(INKS.card).lerp(own, 0.05); line.copy(INKS.rule).lerp(own, 0.22); }
      else if (c.soft) { fill.copy(INKS.card); line.copy(INKS.card); }
      else { fill.copy(INKS.button); line.copy(INKS.rule); }
      if (hot) { fill.lerp(own, lit ? 0 : 0.18); line.lerp(own, 0.7); }
      slabs.ink(first.button + i, fill, line);
    });
    sliding.forEach((c, k) => {
      const v = s.value(c);
      const cross = c.kind === "cross";
      const size = cross ? { w: 0.23, d: c.d } : { w: this.plan.tall ? 0.42 : c.w, d: 0.21 };
      const at = cross ? { x: c.x + (v - 0.5) * (c.w - size.w), z: c.z } : { x: c.x, z: c.z + (0.5 - v) * (c.d - size.d) };
      const hot = s.hot === c.id || s.held === c.id;
      const cap = first.cap + k * 2;
      slabs.box(cap, { ...at, ...size }, STRIP, 0.17, 3 / PX);
      slabs.ink(cap, fill.copy(INKS.soft).lerp(INKS.ink, hot ? 1 : 0), INKS.soft);
      // The line across it, in the deck's colour.
      slabs.box(cap + 1, cross ? { ...at, w: 0.035, d: size.d } : { ...at, w: size.w, d: 0.035 }, STRIP + 0.17, 0.006, 0);
      const mark = cross || c.id === "main.fader" ? INKS.void : INKS[c.colour];
      slabs.ink(cap + 1, mark, mark);
    });
    if (part === this.parts.desk) {
      this.plan.meters.forEach((m, i) => {
        const v = Math.max(0.004, this.levels[m.strip]! ** 0.8);
        slabs.box(first.meter + i, { x: m.x, z: m.z + (m.d * (1 - v)) / 2, w: m.w, d: m.d * v }, STRIP + 0.004, 0.012, 0.02);
        const own = m.strip === 4 ? INKS.cyan : INKS[(["cyan", "magenta", "violet", "warm"] as const)[m.strip]!];
        slabs.ink(first.meter + i, own, own);
      });
    }
    slabs.send();
    const { free } = part as Part & { free: number };
    part.owner.forEach(({ c, on }, i) => {
      const lit = s.lit(c);
      const there = (!c.tab || c.tab === s.tab) && (on === null || on === lit);
      // Dark words on a lit cap, as in the app.
      const dark = (lit && !c.soft && !c.id.startsWith("song.")) || c.id === "mix.Double drop";
      words.paint(free + i, !there ? "" : dark ? "void" : lit || s.hot === c.id || !c.soft ? "ink" : "soft");
    });
  }

  /** The words that change: songs, tempo, what is happening. */
  private write(s: Shown) {
    this.heads.forEach((h, d) => {
      h.write([s.songs[d], s.bpm[d], s.tempo[d]].join("|"), (c, w, y) => {
        const mid = y / 2 + 1;
        c.fillStyle = APP.ink;
        c.font = `400 19px ${FONT.mono}`;
        c.textAlign = "right";
        c.fillText(s.bpm[d]!, w - 44, mid);
        c.fillStyle = APP.soft;
        c.font = `500 10px ${FONT.sans}`;
        c.fillText(s.tempo[d] || "BPM", w - 3, mid + 2);
        c.textAlign = "left";
        c.fillStyle = APP.ink;
        c.font = `600 13px ${FONT.sans}`;
        const t = fit(c, s.songs[d]!, w - 184);
        c.fillText(t, 0, mid);
        const x = c.measureText(t).width + 7;
        c.fillStyle = APP.soft;
        c.font = `400 12px ${FONT.sans}`;
        c.fillText("Selecta", x, mid);
      });
    });
    this.asked?.write(s.asked, (c, w, y) => {
      c.fillStyle = APP.ink;
      c.font = `400 14px ${FONT.sans}`;
      c.fillText(fit(c, s.asked, w - 24), 12, y / 2 + 1);
    });
    const { tall } = this.plan;
    this.news.write([s.doing, tall ? s.songs.join() + s.bpm[0] : ""].join("|"), (c, w, y) => {
      if (!tall) {
        c.fillStyle = APP.soft;
        c.font = `400 12px ${FONT.sans}`;
        c.textAlign = "right";
        c.fillText(s.doing ? "Now" : "Everything here works", w, y / 2 + 1);
        const x = w - c.measureText("Now").width - 8;
        c.fillStyle = APP.warm;
        c.font = `400 20px ${FONT.display}`;
        if (s.doing) c.fillText(s.doing.toUpperCase(), x, y / 2 + 1);
        c.textAlign = "left";
        return;
      }
      // On a phone the screen is the waveforms alone, with the songs written on them.
      s.songs.forEach((t, d) => {
        const at = d ? y - 20 : 20;
        c.font = `600 21px ${FONT.sans}`;
        const len = c.measureText(t).width;
        c.fillStyle = "rgb(11 9 16 / 0.82)";
        c.fillRect(0, at - 18, len + 52, 36);
        c.fillStyle = APP.ink;
        c.fillText(t, 40, at + 1);
        c.fillStyle = d ? APP.magenta : APP.cyan;
        c.font = `400 30px ${FONT.display}`;
        c.fillText(d ? "B" : "A", 14, at + 2);
      });
      const right = (t: string, at: number, ink: string, font: string) => {
        c.font = font;
        const len = c.measureText(t).width;
        c.fillStyle = "rgb(11 9 16 / 0.82)";
        c.fillRect(w - len - 24, at - 18, len + 24, 36);
        c.fillStyle = ink;
        c.fillText(t, w - len - 12, at + 1);
      };
      right(`${s.bpm[0]} BPM`, 20, APP.ink, `400 20px ${FONT.mono}`);
      if (s.doing) right(s.doing.toUpperCase(), y - 20, APP.warm, `400 28px ${FONT.display}`);
    });
  }

  /** The console's outline, for the camera to fit. */
  corners(): THREE.Vector3[] {
    const { w, d, z, screen } = this.plan;
    const back = this.parts.screen.group;
    back.updateMatrix();
    return [-0.5, 0.5].flatMap((s) => [
      new THREE.Vector3(s * (w + 0.24), 0, z + d / 2 + 0.1),
      ...[0, screen.h + 0.1].map((h) => new THREE.Vector3(s * (screen.w + 0.24), 0, -h).applyMatrix4(back.matrix)),
    ]);
  }

  dispose() {
    this.group.traverse((o) => {
      if (!(o instanceof THREE.Mesh)) return;
      (o.geometry as THREE.BufferGeometry).dispose();
      const m = o.material as THREE.Material & { map?: THREE.Texture | null; uniforms?: Record<string, THREE.IUniform> };
      m.map?.dispose();
      (m.uniforms?.map?.value as THREE.Texture | undefined)?.dispose();
      m.dispose();
    });
    (this.shared.uCovers!.value as THREE.Texture).dispose();
  }
}
export type { Tint };

import * as THREE from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { BARS } from "./music";
import type { Control, Layout } from "./desk";

/** What the console shows this frame. */
export interface Shown {
  pos: number;
  bpm: string;
  songs: readonly [string, string];
  /** The move being played, or what to try. */
  doing: string;
  deck: number[];
  stems: number[][];
  on: readonly [boolean, boolean];
  value: (c: Control) => number;
  lit: (c: Control) => boolean;
  /** The control under the pointer or with keyboard focus. */
  hot: string;
  held: string;
}

const COLOURS = { cyan: "#28e0ec", magenta: "#ff2e7e", warm: "#f5a04b", violet: "#9a6bff" } as const;
const TOP = 0.16;

/** Each stem's envelope at a bar of a deck: what the screen and the platters draw. */
const pick = /* glsl */ `
uniform sampler2D uEnvA, uEnvB;
uniform float uPos;
uniform vec2 uDeck;
uniform vec4 uStemsA, uStemsB;
const float N = ${BARS}.;
/** 1 under the edge, 0 over it, one pixel soft. */
float under(float x, float edge) { float d = edge - x; return clamp(d / max(fwidth(d), 1e-5) + .5, 0., 1.); }
vec4 env(float deck, float bar) {
  vec2 st = vec2(fract(bar), (floor(mod(bar, N)) + .5) / N);
  return deck < .5 ? texture2D(uEnvA, st) : texture2D(uEnvB, st);
}`;

const screenFragment = /* glsl */ `
precision highp float;
${pick}
uniform vec3 uCyan, uMagenta;
uniform float uSpan, uPx;
varying vec2 vUv;
void main() {
  float off = (vUv.x - .5) * uSpan;
  float y = (vUv.y - .46) / .46;
  float d = step(y, 0.);
  vec4 e = env(d, uPos + off + N);
  vec4 on = d < .5 ? uStemsA * uDeck.x : uStemsB * uDeck.y;
  float all = max(max(e.x, e.y), max(e.z, e.w));
  vec4 h = e * on;
  float now = max(max(h.x, h.y), max(h.z, h.w));
  float voice = max(h.z, h.w);
  float a = abs(y);
  float ghost = under(a, pow(all, 1.3) * .92), body = under(a, pow(now, 1.3) * .92), core = under(a, pow(voice, 1.6) * .6);
  vec3 c = d < .5 ? uCyan : uMagenta;
  vec3 col = vec3(.028, .022, .045);
  float beat = abs(fract((uPos + off) * 4. + .5) - .5) / 4., bar = abs(fract(uPos + off + .5) - .5);
  col += .05 * step(beat, uPx) + .16 * step(bar, uPx);
  float gone = off < 0. ? .4 : 1.;
  col = mix(col, c * .14, ghost);
  col = mix(col, c * .62 * gone, body);
  col = mix(col, mix(c, vec3(1.), .45) * gone, core * step(.02, voice));
  col = mix(col, vec3(1.), step(abs(off), uPx * 1.6) + step(a, .012) * .35);
  gl_FragColor = vec4(col, 1.);
}`;

/** The app's platter: the whole song round the rim, played part lit, and a label that turns with the record. */
const platterFragment = /* glsl */ `
precision highp float;
${pick}
uniform vec3 uTint;
uniform float uSide, uOn, uHot;
varying vec2 vUv;
const float TAU = 6.2831853;
void main() {
  vec2 p = (vUv - .5) * 2.;
  float r = length(p), a = fract(atan(p.x, p.y) / TAU + 1.);
  if (r > 1.) discard;
  float at = fract(uPos / N);
  vec4 e = env(uSide, a * N);
  vec4 on = uSide < .5 ? uStemsA * uDeck.x : uStemsB * uDeck.y;
  float all = max(max(e.x, e.y), max(e.z, e.w)), level = max(max(on.x, on.y), max(on.z, on.w)) * uOn;
  float groove = .8 + .2 * sin(r * 260.);
  float turn = uPos * TAU;
  float glint = pow(abs(cos(atan(p.y, p.x) - .7)), 22.) * .10 + pow(abs(cos(atan(p.y, p.x) + .6)), 34.) * .06;
  vec3 col = vec3(.022, .018, .03) * groove + glint * groove;
  float rim = .9 - .42 * pow(all, 1.4);
  float wave = under(rim, r) * under(r, .92) * step(.47, r);
  float played = step(a, at);
  col = mix(col, mix(vec3(.13, .12, .16), uTint * (.35 + .55 * level), played), wave);
  float d = abs(a - at); d = min(d, 1. - d) * TAU * r;
  col = mix(col, vec3(1., .97, .93), under(d, .012) * step(.42, r) * step(r, .95));
  // The label, with the mark a hand follows.
  vec2 q = mat2(cos(turn), -sin(turn), sin(turn), cos(turn)) * p;
  float label = under(r, .4);
  vec3 face = uTint * (.42 + .4 * level);
  face = mix(face, vec3(.03, .025, .045), step(abs(q.x), .028) * step(.12, q.y) * step(q.y, .33));
  face = mix(face, vec3(.03, .025, .045), step(r, .055));
  col = mix(col, face, label);
  col += uTint * uHot * .35 * smoothstep(.93, .97, r);
  gl_FragColor = vec4(col, 1.);
}`;
const flatVertex = `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }`;

/** The desk itself: one instanced mesh per kind of part, so it costs a dozen draw calls. */
export class Console {
  readonly group = new THREE.Group();
  private caps: THREE.InstancedMesh;
  private knobs: THREE.InstancedMesh;
  private marks: THREE.InstancedMesh;
  private lit: THREE.BufferAttribute;
  private buttons: Control[];
  private turning: Control[];
  /** Controls with words. On the wide desk a knob's name sits between the two decks' knobs, once. */
  private named: Control[];
  private sliding: Control[];
  private down: Float32Array;
  private shared: Record<string, THREE.IUniform>;
  private platters: { c: Control; m: THREE.ShaderMaterial }[] = [];
  private text: { canvas: HTMLCanvasElement; map: THREE.CanvasTexture; key: string };
  private junk: { dispose(): void }[] = [];
  private o = new THREE.Object3D();
  private c = new THREE.Color();

  constructor(readonly plan: Layout, env: THREE.Texture[]) {
    const { w, d, z, screen, controls } = plan;
    const keep = <T extends { dispose(): void }>(x: T) => (this.junk.push(x), x);
    const mesh = (g: THREE.BufferGeometry, m: THREE.Material, x: number, y: number, zz: number) => {
      const o = new THREE.Mesh(keep(g), keep(m));
      o.position.set(x, y, zz);
      this.group.add(o);
      return o;
    };
    const plastic = (color: string, roughness = 0.62) => new THREE.MeshStandardMaterial({ color, roughness, metalness: 0.15 });
    mesh(new RoundedBoxGeometry(w + 0.5, 0.7, d + 0.5, 3, 0.16), plastic("#17131f", 0.5), 0, -0.37, z);
    // The app's panels: deck, mixer, deck.
    const plate = plastic("#0f0c16", 0.8);
    const panel = (x: number, zz: number, pw: number, pd: number) => mesh(new RoundedBoxGeometry(pw, 0.06, pd, 2, 0.03), plate, x, 0, zz);
    if (plan.tall) for (const s of [-1, 1]) panel(s * 1.8, -1.35, 3.5, 7.9);
    else for (const [x, pw] of [[-4.72, 6.35], [0, 2.85], [4.72, 6.35]] as const) panel(x, z, pw, d);
    if (plan.tall) panel(0, 4.2, 7.1, 2.9);

    this.buttons = controls.filter((c) => c.kind === "button");
    this.named = controls.filter((c) => c.cap && !(c.kind === "knob" && c.deck && !plan.tall));
    this.turning = controls.filter((c) => c.kind === "knob");
    this.sliding = controls.filter((c) => c.kind === "fader" || c.kind === "cross");
    this.down = new Float32Array(this.buttons.length);
    const many = (g: THREE.BufferGeometry, n: number, m: THREE.Material) => {
      const o = new THREE.InstancedMesh(keep(g), keep(m), n);
      o.frustumCulled = false;
      this.group.add(o);
      return o;
    };
    const slots = many(new THREE.BoxGeometry(1, 0.02, 1), this.sliding.length, new THREE.MeshBasicMaterial({ color: "#4a4159" }));
    this.sliding.forEach((c, i) => {
      this.o.position.set(c.x, 0.035, c.z);
      this.o.scale.set(c.kind === "cross" ? c.w : 0.09, 1, c.kind === "cross" ? 0.09 : c.d);
      this.o.updateMatrix();
      slots.setMatrixAt(i, this.o.matrix);
    });
    // Buttons, then the fader caps.
    this.caps = many(new RoundedBoxGeometry(1, 1, 1, 2, 0.09), this.buttons.length + this.sliding.length, plastic("#ffffff", 0.55));
    this.knobs = many(new THREE.CylinderGeometry(0.44, 0.5, 1, 28), this.turning.length, plastic("#ffffff", 0.45));
    this.marks = many(new THREE.BoxGeometry(0.06, 0.02, 0.26).translate(0, 0, -0.14), this.turning.length, new THREE.MeshBasicMaterial({ color: "#f5f2f8" }));

    for (const c of controls.filter((k) => k.kind === "platter")) {
      mesh(new THREE.CylinderGeometry(c.w / 2 + 0.05, c.w / 2 + 0.09, 0.2, 72), plastic("#241d30", 0.35), c.x, 0.05, c.z);
    }

    this.shared = {
      uEnvA: { value: env[0] }, uEnvB: { value: env[1] }, uPos: { value: 0 }, uDeck: { value: new THREE.Vector2(1, 0) },
      uStemsA: { value: new THREE.Vector4(1, 1, 1, 1) }, uStemsB: { value: new THREE.Vector4(1, 1, 1, 1) },
    };
    for (const c of controls.filter((k) => k.kind === "platter")) {
      const m = new THREE.ShaderMaterial({ vertexShader: flatVertex, fragmentShader: platterFragment, uniforms: { ...this.shared, uTint: { value: new THREE.Color(COLOURS[c.colour]) }, uSide: { value: c.deck }, uOn: { value: 1 }, uHot: { value: 0 } } });
      mesh(new THREE.PlaneGeometry(c.w, c.d).rotateX(-Math.PI / 2), m, c.x, 0.158, c.z);
      this.platters.push({ c, m });
    }

    // The screen at the back: the app's two songs meeting at one line.
    const back = new THREE.Group();
    back.position.set(0, 0.1, z - d / 2 - 0.2);
    back.rotation.x = -0.42;
    const frame = new THREE.Mesh(keep(new RoundedBoxGeometry(screen.w + 0.2, screen.h + 0.2, 0.14, 2, 0.06)), keep(plastic("#1b1624", 0.4)));
    frame.position.set(0, screen.h / 2, -0.08);
    const glass = new THREE.Mesh(
      keep(new THREE.PlaneGeometry(screen.w, screen.h)),
      keep(new THREE.ShaderMaterial({ vertexShader: flatVertex, fragmentShader: screenFragment, uniforms: { ...this.shared, uCyan: { value: new THREE.Color(COLOURS.cyan) }, uMagenta: { value: new THREE.Color(COLOURS.magenta) }, uSpan: { value: plan.tall ? 1.5 : 3 }, uPx: { value: plan.tall ? 0.004 : 0.0045 } } })),
    );
    glass.position.set(0, screen.h / 2, 0);
    const canvas = document.createElement("canvas");
    canvas.width = plan.tall ? 1024 : 2048;
    canvas.height = Math.round((canvas.width * screen.h) / screen.w);
    const map = keep(new THREE.CanvasTexture(canvas));
    map.colorSpace = THREE.SRGBColorSpace;
    map.anisotropy = 4;
    const words = new THREE.Mesh(glass.geometry, keep(new THREE.MeshBasicMaterial({ map, transparent: true, toneMapped: false })));
    words.position.set(0, screen.h / 2, 0.01);
    this.text = { canvas, map, key: "" };
    back.add(frame, glass, words);
    this.group.add(back);

    this.lit = this.print(keep);

    const key = new THREE.DirectionalLight("#fff3e2", 2.1);
    key.position.set(-5, 9, 6);
    const cool = new THREE.PointLight(COLOURS.cyan, 26, 14);
    cool.position.set(-w / 2, 2.4, z - 1);
    const hot = new THREE.PointLight(COLOURS.magenta, 26, 14);
    hot.position.set(w / 2, 2.4, z - 1);
    this.group.add(key, cool, hot, new THREE.HemisphereLight("#b9b1c8", "#171020", 1.1));
  }

  /** Every cap's words, from one texture in one mesh. A lit cap is bright, so its words turn dark. */
  private print(keep: <T extends { dispose(): void }>(x: T) => T): THREE.BufferAttribute {
    const named = this.named;
    const [CW, CH, COL] = [256, 64, 8];
    const rows = Math.ceil(named.length / COL);
    const canvas = document.createElement("canvas");
    canvas.width = CW * COL;
    canvas.height = CH * rows;
    const x = canvas.getContext("2d")!;
    x.fillStyle = "#fff";
    x.textAlign = "center";
    x.textBaseline = "middle";
    const [pos, uv, idx]: number[][] = [[], [], []];
    named.forEach((c, i) => {
      const knob = c.kind === "knob";
      const h = knob ? (this.plan.tall ? 0.3 : 0.22) : this.plan.tall ? 0.42 : 0.32;
      let size = 42;
      const room = (Math.min(1.1, knob ? (this.plan.tall ? 0.95 : 0.52) : c.w - 0.06) / h) * CH;
      const font = () => (x.font = `700 ${size}px 'Hanken Grotesk Variable', system-ui, sans-serif`);
      for (font(); x.measureText(c.cap).width > Math.min(room, CW - 8) && size > 20; font()) size -= 2;
      const [cx, cy] = [(i % COL) * CW, Math.floor(i / COL) * CH];
      x.fillText(c.cap, cx + CW / 2, cy + CH / 2 + 2);
      const w = (h * CW) / CH;
      const between = knob && !this.plan.tall;
      const px = between ? 0 : c.x;
      const z = knob && !between ? c.z + c.d / 2 + 0.1 : c.z;
      const y = knob ? 0.045 : TOP + 0.075;
      for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const) {
        pos!.push(px + (a * w) / 2, y, z + (b * h) / 2);
        uv!.push((cx + (CW * (a + 1)) / 2) / canvas.width, 1 - (cy + (CH * (b + 1)) / 2) / canvas.height);
      }
      const k = i * 4;
      idx!.push(k, k + 3, k + 1, k + 1, k + 3, k + 2);
    });
    const g = keep(new THREE.BufferGeometry());
    g.setAttribute("position", new THREE.Float32BufferAttribute(pos!, 3));
    g.setAttribute("uv", new THREE.Float32BufferAttribute(uv!, 2));
    const lit = new THREE.Float32BufferAttribute(new Float32Array(named.length * 4), 1);
    g.setAttribute("aLit", lit);
    g.setIndex(idx!);
    const map = keep(new THREE.CanvasTexture(canvas));
    map.anisotropy = 8;
    const m = keep(new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, uniforms: { map: { value: map } },
      vertexShader: `attribute float aLit; varying float vLit; varying vec2 vUv; void main(){ vUv = uv; vLit = aLit; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }`,
      fragmentShader: `uniform sampler2D map; varying float vLit; varying vec2 vUv; void main(){ float a = texture2D(map, vUv).a; gl_FragColor = vec4(mix(vec3(.82, .78, .88), vec3(.02, .012, .03), vLit), a); }`,
    }));
    const o = new THREE.Mesh(g, m);
    o.renderOrder = 3;
    o.frustumCulled = false;
    this.group.add(o);
    return lit;
  }

  /** The control at a point of the desk's top, thumbs allowed a little over the edge. */
  at(x: number, z: number): Control | null {
    for (const c of this.plan.controls) {
      const [dx, dz] = [Math.abs(x - c.x), Math.abs(z - c.z)];
      if (c.kind === "platter" ? Math.hypot(dx, dz) < c.w / 2 : dx < c.w / 2 + 0.04 && dz < c.d / 2 + 0.05) return c;
    }
    return null;
  }

  update(s: Shown, dt: number) {
    const u = this.shared;
    u.uPos!.value = s.pos;
    (u.uDeck!.value as THREE.Vector2).set(s.deck[0]!, s.deck[1]!);
    (u.uStemsA!.value as THREE.Vector4).fromArray(s.stems[0]!);
    (u.uStemsB!.value as THREE.Vector4).fromArray(s.stems[1]!);
    for (const { c, m } of this.platters) {
      m.uniforms.uOn!.value = s.on[c.deck!] ? 1 : 0;
      m.uniforms.uHot!.value = s.hot === c.id || s.held === c.id ? 1 : 0;
    }
    const { o, c: col } = this;
    o.rotation.set(0, 0, 0);
    const quick = 1 - Math.exp(-dt * 30);
    this.buttons.forEach((c, i) => {
      const lit = s.lit(c);
      this.down[i]! += ((s.held === c.id ? 1 : 0) - this.down[i]!) * quick;
      o.position.set(c.x, TOP - 0.02 - 0.07 * this.down[i]!, c.z);
      o.scale.set(c.w, 0.18, c.d);
      o.updateMatrix();
      this.caps.setMatrixAt(i, o.matrix);
      col.set(COLOURS[c.colour]);
      // (At full strength a lit magenta cap blooms over its own word.)
      if (lit) col.multiplyScalar(c.colour === "magenta" ? 0.5 : 0.62);
      else col.multiplyScalar(s.hot === c.id ? 0.3 : 0.1).addScalar(0.02);
      this.caps.setColorAt(i, col);
    });
    this.sliding.forEach((c, k) => {
      const v = s.value(c);
      const i = this.buttons.length + k;
      const cross = c.kind === "cross";
      o.position.set(cross ? c.x + (v - 0.5) * (c.w - 0.3) : c.x, 0.17, cross ? c.z : c.z + (0.5 - v) * (c.d - 0.26));
      o.scale.set(cross ? 0.28 : 0.42, 0.26, cross ? 0.5 : 0.24);
      o.updateMatrix();
      this.caps.setMatrixAt(i, o.matrix);
      this.caps.setColorAt(i, s.hot === c.id || s.held === c.id ? col.set(COLOURS[c.colour]) : col.set("#b9b1c8"));
    });
    this.turning.forEach((c, i) => {
      const v = s.value(c);
      o.position.set(c.x, 0.13, c.z - 0.06);
      o.scale.set(c.w * 0.78, 0.22, c.w * 0.78);
      o.rotation.set(0, 0, 0);
      o.updateMatrix();
      this.knobs.setMatrixAt(i, o.matrix);
      this.knobs.setColorAt(i, s.hot === c.id || s.held === c.id ? col.set(COLOURS[c.colour]).multiplyScalar(0.6) : v ? col.set(COLOURS[c.colour]).multiplyScalar(0.22) : col.set("#332c40"));
      o.position.y = 0.25;
      o.rotation.y = -v * 2.4;
      o.updateMatrix();
      this.marks.setMatrixAt(i, o.matrix);
    });
    o.rotation.set(0, 0, 0);
    for (const m of [this.caps, this.knobs, this.marks]) m.instanceMatrix.needsUpdate = true;
    for (const m of [this.caps, this.knobs]) if (m.instanceColor) m.instanceColor.needsUpdate = true;
    let changed = false;
    this.named.forEach((c, i) => {
      // Dark words on lit cyan and orange; pink and violet are dark enough for light ones.
      const v = c.kind === "button" && c.colour !== "magenta" && c.colour !== "violet" && s.lit(c) ? 1 : 0;
      if (this.lit.getX(i * 4) === v) return;
      changed = true;
      for (let k = 0; k < 4; k++) this.lit.setX(i * 4 + k, v);
    });
    if (changed) this.lit.needsUpdate = true;
    this.write(s);
  }

  /** The screen's words, redrawn only when they change. */
  private write(s: Shown) {
    const key = [s.bpm, s.doing, ...s.songs].join("|");
    if (key === this.text.key) return;
    this.text.key = key;
    const { canvas, map } = this.text;
    const x = canvas.getContext("2d")!;
    const [w, h] = [canvas.width, canvas.height];
    const big = h * 0.15;
    x.clearRect(0, 0, w, h);
    x.textBaseline = "middle";
    const tag = (t: string, song: string, y: number, colour: string) => {
      x.font = `600 ${big * 0.72}px 'Hanken Grotesk Variable', system-ui, sans-serif`;
      const len = x.measureText(song).width;
      x.fillStyle = "rgb(9 7 14 / 0.82)";
      x.fillRect(0, y - big * 0.75, big * 1.9 + len, big * 1.5);
      x.fillStyle = "#f5f2f8";
      x.fillText(song, big * 1.4, y + 2);
      x.fillStyle = colour;
      x.font = `${big * 1.3}px 'Bebas Neue'`;
      x.fillText(t, big * 0.5, y + 4);
    };
    tag("A", s.songs[0], big, COLOURS.cyan);
    tag("B", s.songs[1], h - big, COLOURS.magenta);
    x.textAlign = "right";
    x.font = `${big * 0.8}px 'Space Mono'`;
    const bpm = `${s.bpm} BPM`;
    x.fillStyle = "rgb(9 7 14 / 0.82)";
    x.fillRect(w - x.measureText(bpm).width - big, big * 0.25, w, big * 1.5);
    x.fillStyle = "#f5f2f8";
    x.fillText(bpm, w - big * 0.5, big + 2);
    if (s.doing) {
      x.font = `${big * 1.3}px 'Bebas Neue'`;
      x.fillStyle = "rgb(9 7 14 / 0.82)";
      x.fillRect(w - x.measureText(s.doing).width - big, h - big * 1.75, w, big * 1.5);
      x.fillStyle = COLOURS.warm;
      x.fillText(s.doing, w - big * 0.5, h - big + 4);
    }
    x.textAlign = "left";
    map.needsUpdate = true;
  }

  dispose() {
    for (const x of this.junk) x.dispose();
    for (const m of [this.caps, this.knobs, this.marks]) m.dispose();
  }
}

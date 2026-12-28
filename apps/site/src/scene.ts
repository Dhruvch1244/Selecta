import * as THREE from "three";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import { FullScreenQuad, Pass } from "three/addons/postprocessing/Pass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { Console, type Shown } from "./console";
import { CRATE_LIST } from "./crate-list";
import { type Control, layout } from "./desk";
import { BARS, COLS } from "./music";

/**
 * One object, start to end: a record with sixteen grooves, one per bar (deck
 * A's eight outside, deck B's eight inside). The grooves are the songs' real
 * envelopes. It can unroll, so that every bar lies side by side with its
 * beats in line, and come apart into its four stems.
 */
export interface Look {
  /** 0 = record, 1 = unrolled into a landscape. */
  unroll: number;
  /** 0 = one record, 1 = four stems stacked apart. */
  explode: number;
  /** Groove height. */
  relief: number;
  cam: [number, number, number];
  at: [number, number, number];
  /** Where on screen the record sits: a shift by this share of the width / height. */
  shift: [number, number];
  /** 0 = the record, 1 = the booth (which frames itself: the camera above is ignored). */
  desk: number;
}

const RINGS = BARS * 2;
const R = 4;
const STEP = 0.185;
const HUB = R - RINGS * STEP;
/** Unrolled: length of a bar, width of a lane, gap between the decks. */
const LONG = 17;
const LANE = 0.62;
const GAP = 1.1;

const CYAN = new THREE.Color("#28e0ec");
// Pinker than the page's: dimmed, #ff2e7e turns brick red.
const MAGENTA = new THREE.Color("#ff2a9c");
const VIOLET = new THREE.Color("#9a6bff");
const WARM = new THREE.Color("#f5a04b");

const vertex = /* glsl */ `
precision highp float;
attribute vec3 aGroove;   // along the bar 0..1, ring 0..15, side -1..1
attribute float aStem;
uniform sampler2D uEnvA, uEnvB;
uniform float uPos, uUnroll, uExplode, uRelief, uOffset, uMelt, uPunch, uTime;
uniform vec2 uDeck;
uniform vec4 uStemsA, uStemsB;
varying float vH, vSide, vTrail, vLevel, vStem, vDeck;
const float TAU = 6.2831853;

float pick(vec4 v) { return aStem < .5 ? v.x : aStem < 1.5 ? v.y : aStem < 2.5 ? v.z : v.w; }

void main() {
  float u = aGroove.x, ring = aGroove.y, side = aGroove.z;
  float b = step(${(BARS - 0.5).toFixed(1)}, ring);
  float row = ring - b * ${BARS}.;
  vec2 st = vec2(u, (row + .5) / ${BARS}.);
  float h = b < .5 ? pick(texture2D(uEnvA, st)) : pick(texture2D(uEnvB, st));
  h = pow(h, 1.25);
  vLevel = b < .5 ? uDeck.x * pick(uStemsA) : uDeck.y * pick(uStemsB);
  vStem = aStem; vDeck = b; vSide = side; vH = h;

  // How long ago the needle was here, in bars.
  float ago = mod(uPos - b * uOffset * .25 - (row + u), ${BARS}.);
  vTrail = exp(-ago * 5.);

  float crest = 1. - abs(side);
  float lift = h * uRelief * (.55 + .45 * vLevel) * (1. + vTrail * 1.1 * vLevel + uPunch * .55);
  float apart = (aStem - 1.5) * uExplode;

  // The record turns clockwise under a needle that stays at angle 0.
  float ang = TAU * (uPos - b * uOffset * .25 * uUnroll - u);
  float r = ${R.toFixed(1)} - (ring + u) * ${STEP} + side * ${(STEP * 0.42).toFixed(4)};
  float wave = sin(ang * 3. + uTime * 2.1 + r * 2.) * uMelt;
  r += wave * .16 + uPunch * .1 * sin(ring * 1.7);
  vec3 disc = vec3(cos(ang) * r, crest * lift + (wave + uMelt) * .3 + apart * 1.45, sin(ang) * r);

  float x = (ring - ${(RINGS / 2 - 0.5).toFixed(1)}) * ${LANE} + (b * 2. - 1.) * ${(GAP / 2).toFixed(2)} + side * ${(LANE * 0.42).toFixed(3)};
  vec3 land = vec3(x, crest * lift * 2.6 + apart * 1.2, (.5 - u - b * uOffset * .25) * ${LONG.toFixed(1)});

  // It peels off from one end rather than morphing all at once.
  float m = smoothstep(0., 1., clamp(uUnroll * 1.7 - u * .7, 0., 1.));
  vec3 p = mix(disc, land, m);
  p.y += sin(m * 3.14159) * 1.3 * (1. - u);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.);
}`;

const fragment = /* glsl */ `
precision highp float;
uniform vec3 uCyan, uMagenta, uViolet, uWarm;
uniform float uExplode, uPunch, uFade;
varying float vH, vSide, vTrail, vLevel, vStem, vDeck;
void main() {
  vec3 deck = mix(uCyan, uMagenta, vDeck);
  vec3 stem = vStem < .5 ? uCyan : vStem < 1.5 ? uWarm : vStem < 2.5 ? uMagenta : uViolet;
  vec3 c = mix(mix(deck, stem, .22), stem, uExplode * .85);
  float e = 1. - abs(vSide);
  float line = smoothstep(.0, .9, e);
  float glow = .035 + vH * vH * (.16 + .95 * line * line);
  glow *= .22 + .95 * vLevel;
  c = c * glow + mix(c, vec3(1., .93, .82), .55) * vTrail * vLevel * vH * (.5 + 1.1 * line);
  c *= 1. + uPunch * .8;
  gl_FragColor = vec4(c * uFade, 1.);
}`;

function grooves(cols: number): THREE.InstancedBufferGeometry {
  const g = new THREE.InstancedBufferGeometry();
  const v: number[] = [];
  const idx: number[] = [];
  for (let ring = 0; ring < RINGS; ring++)
    for (let c = 0; c <= cols; c++) {
      for (const side of [-1, 0, 1]) v.push(c / cols, ring, side);
      if (c === cols) continue;
      const a = (ring * (cols + 1) + c) * 3;
      for (const k of [0, 1]) idx.push(a + k, a + k + 1, a + k + 3, a + k + 1, a + k + 4, a + k + 3);
    }
  g.setAttribute("aGroove", new THREE.Float32BufferAttribute(v, 3));
  // three wants a position attribute; the shader places everything itself.
  g.setAttribute("position", g.getAttribute("aGroove"));
  g.setAttribute("aStem", new THREE.InstancedBufferAttribute(new Float32Array([0, 1, 2, 3]), 1));
  g.setIndex(idx);
  g.instanceCount = 4;
  return g;
}

/**
 * The scene, smoothed (MSAA) in a buffer of its own, then handed on as a plain
 * picture. With the composer's own buffers multisampled, the bloom was drawn
 * into four samples a pixel and resolved again: a third of a frame's GPU time.
 */
class ScenePass extends Pass {
  private readonly target: THREE.WebGLRenderTarget;
  private readonly copy = new FullScreenQuad(
    new THREE.ShaderMaterial({
      uniforms: { t: { value: null } },
      vertexShader: "varying vec2 v; void main(){ v = uv; gl_Position = vec4(position.xy, 0., 1.); }",
      fragmentShader: "uniform sampler2D t; varying vec2 v; void main(){ gl_FragColor = texture2D(t, v); }",
      depthTest: false, depthWrite: false, blending: THREE.NoBlending,
    }),
  );
  constructor(private scene: THREE.Scene, private camera: THREE.Camera, private samples: number) {
    super();
    this.needsSwap = false;
    this.target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples });
    (this.copy.material as THREE.ShaderMaterial).uniforms.t!.value = this.target.texture;
  }
  /** Smoothing on or off: about as much of a frame as the bloom. */
  set on(on: boolean) {
    const n = on ? this.samples : 0;
    if (this.target.samples === n) return;
    this.target.samples = n;
    this.target.dispose();
  }
  get on(): boolean {
    return this.target.samples > 0;
  }
  override setSize(w: number, h: number) {
    this.target.setSize(w, h);
  }
  override render(renderer: THREE.WebGLRenderer, _write: THREE.WebGLRenderTarget, read: THREE.WebGLRenderTarget) {
    // Unsmoothed, it needs no buffer of its own. (The last pass stays whatever
    // happens: the shaders here leave the colours linear, too dark for a screen.)
    renderer.setRenderTarget(this.on ? this.target : read);
    renderer.clear();
    renderer.render(this.scene, this.camera);
    if (!this.on) return;
    renderer.setRenderTarget(read);
    this.copy.render(renderer);
  }
}

function label(rpm: number): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = c.height = 512;
  const x = c.getContext("2d")!;
  const ring = (r: number, w: number, col: string, a = 0, b = Math.PI * 2) => {
    x.beginPath();
    x.arc(256, 256, r, a, b);
    x.lineWidth = w;
    x.strokeStyle = col;
    x.lineCap = "round";
    x.stroke();
  };
  x.fillStyle = "#15121c";
  x.arc(256, 256, 254, 0, Math.PI * 2);
  x.fill();
  ring(236, 3, "#f5a04b55");
  ring(196, 30, "#f5a04b", -Math.PI / 2, 0); // the logo's quarter turn
  x.fillStyle = "#f5a04b";
  x.beginPath();
  x.arc(256, 256, 40, 0, Math.PI * 2);
  x.fill();
  x.fillStyle = "#f5f2f8";
  x.textAlign = "center";
  x.font = "64px 'Bebas Neue'";
  x.fillText("SELECTA", 256, 184);
  x.font = "20px 'Space Mono'";
  x.fillText(rpm > 40 ? "180 BPM · 45 RPM" : rpm > 35 ? "150 BPM · 37½ RPM" : "133⅓ BPM · 33⅓ RPM", 256, 362);
  x.fillStyle = "#09070e";
  x.beginPath();
  x.arc(256, 256, 10, 0, Math.PI * 2);
  x.fill();
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

const additive = { transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide } as const;

export class Scene {
  readonly look: Look = { unroll: 0, explode: 0, relief: 0.4, cam: [0, 5, 8], at: [0, 0, 0], shift: [0, 0], desk: 0 };
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(42, 1, 0.1, 120);
  private composer: EffectComposer;
  private bloom: UnrealBloomPass;
  private mat: THREE.ShaderMaterial;
  private bodies: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>[] = [];
  private mesh: THREE.Mesh;
  private hub: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  private needle: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  private sweep: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  private beats: THREE.Group[] = [];
  private dust: THREE.Points<THREE.BufferGeometry, THREE.PointsMaterial>;
  /** Seconds of frames that ran long, and of frames on time. */
  private slow = 0;
  private fast = 0;
  private stalls = 0;
  private rough = false;
  /** Phones have 3x screens and a fraction of the GPU: they start lower. */
  private top = Math.min(innerWidth < 760 ? 1.5 : 1.75, devicePixelRatio || 1);
  private dpr = this.top;
  private glow = true;
  private smooth: ScenePass;
  private eye = new THREE.Vector2();
  private ray = new THREE.Raycaster();

  private env: THREE.DataTexture[];
  private console: Console | null = null;
  /** Page above the booth that its heading needs, and below it for the page's own bar (px). */
  room: [number, number] = [150, 70];
  private frame: { key: string; cam: THREE.Vector3; at: THREE.Vector3; shift: [number, number] } | null = null;

  constructor(canvas: HTMLCanvasElement, envelopes: [Uint8Array, Uint8Array], private calm: boolean) {
    const small = innerWidth < 760;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: "high-performance" });
    this.renderer.setClearColor("#09070e");
    this.renderer.toneMapping = THREE.NeutralToneMapping;
    this.scene.fog = new THREE.FogExp2("#09070e", 0.022);

    const env = envelopes.map((g) => {
      const t = new THREE.DataTexture(new Uint8Array(g), COLS, BARS, THREE.RGBAFormat);
      t.wrapS = THREE.RepeatWrapping;
      t.magFilter = t.minFilter = THREE.LinearFilter;
      t.needsUpdate = true;
      return t;
    });
    this.env = env;
    this.mat = new THREE.ShaderMaterial({
      vertexShader: vertex,
      fragmentShader: fragment,
      ...additive,
      // Brightest wins: summed, 4 stems x 16 grooves burn to white at a low angle.
      blending: THREE.CustomBlending, blendEquation: THREE.MaxEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
      uniforms: {
        uEnvA: { value: env[0] }, uEnvB: { value: env[1] },
        uPos: { value: 0 }, uTime: { value: 0 }, uOffset: { value: 0 }, uMelt: { value: 0 }, uPunch: { value: 0 }, uFade: { value: 0 },
        uUnroll: { value: 0 }, uExplode: { value: 0 }, uRelief: { value: 0.4 },
        uDeck: { value: new THREE.Vector2(1, 0) }, uStemsA: { value: new THREE.Vector4(1, 1, 1, 1) }, uStemsB: { value: new THREE.Vector4(1, 1, 1, 1) },
        uCyan: { value: CYAN }, uMagenta: { value: MAGENTA }, uViolet: { value: VIOLET }, uWarm: { value: WARM },
      },
    });
    const mesh = (this.mesh = new THREE.Mesh(grooves(small ? 300 : 600), this.mat));
    mesh.frustumCulled = false;
    mesh.renderOrder = 2;
    this.scene.add(mesh);

    // The vinyl itself: black, with the two bow-tie glints a real one has.
    const body = new THREE.RingGeometry(0.12, R + 0.08, 160, 1).rotateX(-Math.PI / 2);
    for (let i = 0; i < 4; i++) {
      const m = new THREE.Mesh(body, new THREE.ShaderMaterial({
        transparent: true, side: THREE.DoubleSide, uniforms: { uAlpha: { value: 1 } },
        vertexShader: `varying vec3 w; void main(){ w = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }`,
        fragmentShader: `uniform float uAlpha; varying vec3 w; void main(){
          float r = length(w.xz), a = atan(w.z, w.x);
          float glint = pow(abs(cos(a - .9)), 26.) * .5 + pow(abs(cos(a + .5)), 40.) * .28;
          float line = .72 + .28 * sin(r * 170.);
          vec3 c = vec3(.012, .010, .018) + glint * line * vec3(.13, .12, .17) * smoothstep(.9, 1.6, r);
          c += vec3(.2, .17, .26) * smoothstep(${(R + 0.02).toFixed(2)}, ${(R + 0.07).toFixed(2)}, r);
          gl_FragColor = vec4(c, uAlpha); }`,
      }));
      this.bodies.push(m);
      this.scene.add(m);
    }
    this.hub = new THREE.Mesh(new THREE.CircleGeometry(HUB - 0.09, 72).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ map: label(33), transparent: true, toneMapped: false }));
    this.hub.renderOrder = 1;
    this.scene.add(this.hub);

    const beam = (w: number, l: number, color: THREE.Color) => new THREE.Mesh(new THREE.PlaneGeometry(l, w).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color, ...additive }));
    this.needle = beam(0.035, R - HUB + 0.5, WARM.clone().multiplyScalar(2.2));
    this.sweep = beam(0.09, RINGS * LANE + GAP + 1.4, WARM.clone().multiplyScalar(2));
    this.scene.add(this.needle, this.sweep);

    // Unrolled: a gate on every beat, per deck, so lateness can be seen.
    for (const d of [0, 1]) {
      const g = new THREE.Group();
      const w = BARS * LANE;
      for (let k = 0; k <= 4; k++) {
        const bar = k % 4 === 0;
        const m = new THREE.Mesh(new THREE.PlaneGeometry(w, bar ? 0.07 : 0.035).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: (d ? MAGENTA : CYAN).clone(), ...additive }));
        m.position.set(0, 0.01, (0.5 - k / 4) * LONG);
        const post = new THREE.Mesh(new THREE.PlaneGeometry(0.035, 2.4), m.material);
        post.position.set((d ? -1 : 1) * (w / 2 + 0.1), 1.2, m.position.z);
        g.add(m, post);
      }
      g.position.x = (d * 2 - 1) * (w / 2 + GAP / 2);
      this.beats.push(g);
      this.scene.add(g);
    }

    const n = small ? 350 : 900;
    const p = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) p.set([(Math.random() - 0.5) * 34, Math.random() * 13 - 3, (Math.random() - 0.5) * 34], i * 3);
    this.dust = new THREE.Points(new THREE.BufferGeometry().setAttribute("position", new THREE.BufferAttribute(p, 3)), new THREE.PointsMaterial({ color: "#8f7fc0", size: 1.7, sizeAttenuation: false, ...additive, opacity: 0.55 }));
    this.scene.add(this.dust);

    this.composer = new EffectComposer(this.renderer, new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType }));
    this.smooth = new ScenePass(this.scene, this.camera, small ? 2 : 4);
    this.composer.addPass(this.smooth);
    this.bloom = new UnrealBloomPass(new THREE.Vector2(256, 256), 0.4, 0.5, 0.3);
    this.composer.addPass(this.bloom);
    this.composer.addPass(new OutputPass());
    this.resize();
  }

  /** The booth, built the first time it comes near; a phone turned on its side gets the other layout. */
  private booth(): Console {
    const tall = innerWidth / innerHeight < 0.95;
    if (this.console?.plan.tall !== tall) {
      if (this.console) {
        this.scene.remove(this.console.group);
        this.console.dispose();
      }
      this.console = new Console(layout(tall, CRATE_LIST), this.env);
      this.scene.add(this.console.group);
      this.frame = null;
    }
    return this.console!;
  }

  /** The camera that fits the whole booth between the heading and the page's bar, on any screen. */
  private framing(c: Console) {
    const [w, h] = [innerWidth, innerHeight];
    const key = [w, h, ...this.room, c.plan.tall].join();
    if (this.frame?.key === key) return this.frame;
    const { plan } = c;
    const at = new THREE.Vector3(0, 0.2, plan.z - (plan.tall ? 0.4 : 0.6));
    const up = plan.tall ? 1.16 : 1.08; // how steeply it is looked down on
    const cam = new THREE.PerspectiveCamera(this.camera.fov, w / h, 0.1, 120);
    const corners = c.corners();
    const box = (dist: number) => {
      cam.position.set(at.x, at.y + Math.sin(up) * dist, at.z + Math.cos(up) * dist);
      cam.lookAt(at);
      cam.updateMatrixWorld();
      const p = corners.map((v) => v.clone().project(cam));
      const [xs, ys] = [p.map((v) => v.x), p.map((v) => v.y)];
      return { wide: Math.max(...xs) - Math.min(...xs), high: Math.max(...ys) - Math.min(...ys), mid: (Math.max(...ys) + Math.min(...ys)) / 2 };
    };
    const [top, bottom] = this.room;
    const free = { wide: 2 * (1 - (w < 760 ? 0.02 : 0.05)), high: (2 * (h - top - bottom)) / h };
    let [near, far] = [4, 60];
    for (let i = 0; i < 24; i++) {
      const d = (near + far) / 2;
      const b = box(d);
      if (b.wide <= free.wide && b.high <= free.high) far = d;
      else near = d;
    }
    const b = box(far);
    // Middle of the free space, in the page's down-is-positive share of the height.
    const want = (top + (h - top - bottom) / 2) / h - 0.5;
    return (this.frame = { key, cam: cam.position.clone(), at, shift: [0, want + b.mid / 2] });
  }

  /** The booth's control under a pointer, and where on the desk that is. */
  control(x: number, y: number): { c: Control | null; x: number; z: number } | null {
    if (this.look.desk < 0.9 || !this.console) return null;
    this.ray.setFromCamera(new THREE.Vector2((x / innerWidth) * 2 - 1, 1 - (y / innerHeight) * 2), this.camera);
    return this.console.aim(this.ray.ray);
  }

  /** The label says what the platter is turning at. */
  setRpm(rpm: number) {
    this.hub.material.map?.dispose();
    this.hub.material.map = label(rpm);
  }

  /** Another crate's grooves. */
  setGrooves(envelopes: [Uint8Array, Uint8Array]) {
    envelopes.forEach((g, i) => {
      (this.env[i]!.image.data as Uint8Array).set(g);
      this.env[i]!.needsUpdate = true;
    });
  }

  resize() {
    const [w, h] = [innerWidth, innerHeight];
    this.renderer.setPixelRatio(this.dpr);
    this.renderer.setSize(w, h, false);
    this.composer.setPixelRatio(this.dpr);
    this.composer.setSize(w, h);
    this.camera.aspect = w / h;
  }

  /** Where a pointer touches the record's plane: angle and radius, or null off the vinyl. */
  touch(x: number, y: number): { angle: number; r: number } | null {
    if (this.look.unroll > 0.2 || this.look.desk > 0.1) return null;
    this.ray.setFromCamera(new THREE.Vector2((x / innerWidth) * 2 - 1, 1 - (y / innerHeight) * 2), this.camera);
    const hit = this.ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), new THREE.Vector3());
    if (!hit) return null;
    return { angle: Math.atan2(hit.z, hit.x), r: hit.length() };
  }
  onVinyl = (r: number) => r < R + 0.15;

  pointer(x: number, y: number) {
    this.eye.set((x / innerWidth) * 2 - 1, (y / innerHeight) * 2 - 1);
  }
  private drift = new THREE.Vector2();

  render(s: { pos: number; offset: number; deck: number[]; stems: number[][]; punch: number; melt: number; time: number; dt: number; fade: number; booth: Shown }) {
    const { look: k } = this;
    const u = this.mat.uniforms as Record<string, THREE.IUniform>;
    const set = (n: string, v: number) => (u[n]!.value = v);
    set("uPos", s.pos);
    set("uTime", s.time);
    set("uOffset", s.offset);
    set("uMelt", s.melt);
    set("uPunch", this.calm ? 0 : s.punch);
    // The record is gone by the time the booth is half way up.
    const seen = s.fade * Math.max(0, 1 - k.desk * 2.2);
    set("uFade", seen);
    this.mesh.visible = seen > 0;
    set("uUnroll", k.unroll);
    set("uExplode", k.explode);
    set("uRelief", k.relief);
    // Levels glide, so a cut on the decks is a quick cross-fade on screen.
    const glide = 1 - Math.exp(-s.dt * 18);
    const ease = (v: { getComponent(i: number): number; setComponent(i: number, x: number): unknown }, to: number[]) => to.forEach((x, i) => v.setComponent(i, v.getComponent(i) + (x - v.getComponent(i)) * glide));
    ease(u.uDeck!.value, s.deck);
    ease(u.uStemsA!.value, s.stems[0]!);
    ease(u.uStemsB!.value, s.stems[1]!);

    const flat = Math.max(0, 1 - k.unroll * 3);
    this.bodies.forEach((m, i) => {
      m.position.y = (i - 1.5) * k.explode * 1.45 - 0.03;
      m.material.uniforms.uAlpha!.value = flat * (i === 0 ? 1 - k.explode * 0.35 : k.explode * 0.5) * seen;
      m.visible = flat * seen > 0 && (i === 0 || k.explode > 0.02);
    });
    this.hub.position.y = 1.5 * k.explode * 1.45 + 0.01;
    this.hub.rotation.y = -s.pos * Math.PI * 2;
    this.hub.material.opacity = flat * seen;
    this.hub.visible = this.needle.visible = flat * seen > 0;
    this.needle.position.set((R + HUB) / 2 + 0.2, 0.02 + 1.5 * k.explode * 1.45, 0);
    this.needle.material.opacity = flat * seen * (0.75 + s.punch * 0.4);
    const land = Math.max(0, k.unroll * 2 - 1);
    this.sweep.position.set(0, 0.03, (0.5 - (s.pos % 1)) * LONG);
    this.sweep.material.opacity = land;
    this.beats.forEach((g, d) => {
      g.position.z = -d * s.offset * 0.25 * LONG;
      g.visible = land > 0;
      const lit = Math.max(0, 1 - Math.abs(s.offset) * 14);
      for (const m of g.children as THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>[]) {
        m.material.opacity = land * (0.5 + 0.5 * lit);
        m.material.color.copy(d ? MAGENTA : CYAN).lerp(WARM, lit).multiplyScalar(0.8 + lit * 0.25 + s.punch * 0.8);
      }
    });
    this.dust.visible = k.desk < 0.5;
    if (!this.calm) this.dust.rotation.y = s.time * 0.012;

    this.drift.lerp(this.calm ? new THREE.Vector2() : this.eye, 1 - Math.exp(-s.dt * 3));
    const far = Math.max(1, 1.45 / this.camera.aspect) ** 0.75; // narrow screens step back
    const at = new THREE.Vector3(...k.at);
    const cam = new THREE.Vector3(...k.cam).sub(at).multiplyScalar(far).add(at);
    this.camera.position.set(cam.x + this.drift.x * 0.55, cam.y - this.drift.y * 0.35, cam.z);
    if (!this.calm) this.camera.position.y += s.punch * 0.12;
    const shift: [number, number] = [...k.shift];
    if (k.desk > 0.001) {
      const c = this.booth();
      const f = this.framing(c);
      // It rises into place as the camera comes round to it. Settled, it stays
      // put: a control that sways under the pointer is hard to grab.
      this.camera.position.lerp(f.cam, k.desk);
      at.lerp(f.at, k.desk);
      for (const i of [0, 1] as const) shift[i] += (f.shift[i] - shift[i]) * k.desk;
      c.group.visible = true;
      c.group.position.y = -9 * (1 - k.desk) ** 2;
      c.update(s.booth, s.dt);
    } else if (this.console) this.console.group.visible = false;
    this.camera.lookAt(at);
    const [w, h] = [innerWidth, innerHeight];
    this.camera.setViewOffset(w, h, -shift[0] * w, -shift[1] * h, w, h);
    // (The booth has words to read: less glow.)
    this.bloom.strength = 0.42 * (1 - 0.72 * k.desk) + (this.calm ? 0 : s.punch * 0.35);
    // At the booth, colours are the app's own: no glow to pay for, no film curve.
    this.bloom.enabled = this.glow && k.desk < 0.5;
    this.renderer.toneMapping = k.desk < 0.5 ? THREE.NeutralToneMapping : THREE.NoToneMapping;
    this.composer.render(s.dt);
    this.adapt(s.dt);
  }

  /**
   * Weak GPUs get fewer pixels, not fewer frames: resolution and smoothing
   * step down while frames run long, and the bloom goes last. Counted in
   * seconds: in frames, the slowest GPUs waited longest for help. A GPU that turns out fast enough gets them back.
   */
  private adapt(dt: number) {
    // One very long frame is a hidden tab or a stall; one after another, a very slow GPU.
    // (The page hands on 0.1 s at most.)
    this.stalls = dt >= 0.1 ? this.stalls + 1 : 0;
    if (this.stalls === 1) return;
    this.slow = dt > 0.024 ? this.slow + dt : Math.max(0, this.slow - dt);
    this.fast = dt < 0.0185 ? this.fast + dt : 0;
    if (this.slow > 0.7) {
      this.slow = 0;
      this.fast = 0;
      // At the booth there are words to read: smoothing goes before sharpness.
      if (this.smooth.on && (this.look.desk > 0.5 || this.dpr < 0.9 * (devicePixelRatio || 1))) this.smooth.on = false;
      else if (this.dpr > 0.65) {
        // Never back up to a resolution that was too slow: no see-saw.
        this.top = Math.min(this.top, this.dpr * 0.99);
        this.dpr = Math.max(0.65, this.dpr * (dt > 0.05 ? 0.6 : 0.8));
        this.resize();
      } else this.glow = false;
    } else if (this.fast > 4) {
      this.fast = 0;
      if (!this.glow) this.glow = true;
      else if (!this.smooth.on && !this.rough) {
        this.smooth.on = true;
        this.rough = true; // once: if it was too much, it stays off
      } else if (this.dpr < this.top) {
        this.dpr = Math.min(this.top, this.dpr * 1.15);
        this.resize();
      }
    }
  }
}

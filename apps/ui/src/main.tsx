import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { TooltipProvider } from "@/components/dsgn/tooltip";
import "./styles/base.css";
import { App } from "./App";

// Theme before first paint, so there is no flash of the wrong palette.
try {
  const t = localStorage.getItem("selecta.theme");
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
} catch {
  /* storage unavailable: default dark */
}

if (import.meta.env.DEV) {
  // Console/CDP handle for measuring the audio chain: `await selectaSelfTest()`.
  const { selfTest } = await import("@selecta/engine");
  Object.assign(window, { selectaSelfTest: selfTest });
}

if (import.meta.env.DEV && new URLSearchParams(location.search).has("mock")) {
  const { installMockBackend } = await import("./dev/mock-backend");
  await installMockBackend();
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TooltipProvider delayDuration={400}>
      <App />
    </TooltipProvider>
  </StrictMode>,
);

// `SELECTA_SELFTEST=1 selecta`: run the audio self-test inside the real app's
// webview (WebKitGTK/WebView2, not the dev browser), print it and exit.
// It's how the shipped audio path gets measured, not assumed. Deliberately
// *not* a top-level await: in the production bundle the engine chunk imports
// from this entry chunk, so awaiting its import here deadlocks (measured: the
// release app hung while the dev app passed).
if ("__TAURI_INTERNALS__" in window) {
  void runSelfTestIfAsked();
  void runAutoplayIfAsked();
}

async function runSelfTestIfAsked() {
  const { invoke } = await import("@tauri-apps/api/core");
  if (!(await invoke<boolean>("self_test_mode").catch(() => false))) return;
  const log = (line: string) => void invoke("self_test_log", { line }).catch(() => {});
  const fmt = (x: { pass: boolean; name: string; value: number; expect: string }) => `${x.pass ? "PASS" : "FAIL"} ${x.name}: ${x.value} (want ${x.expect})`;
  log("self-test: webview up, starting");
  const { outputCheck, selfTest } = await import("@selecta/engine");
  const results = await selfTest((x) => log(fmt(x))).catch((e) => {
    const r = { name: `selfTest threw: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`, value: 0, pass: false, expect: "" };
    log(fmt(r));
    return [r];
  });
  const out = await outputCheck().catch((e) => ({ name: `output check threw: ${e}`, value: 0, pass: false, expect: "" }));
  log(fmt(out));
  results.push(out);
  // The live engine, as the app builds it: is the limiter really in the path?
  const { Engine } = await import("@selecta/engine");
  const eng = new Engine();
  await eng.limiterReady;
  const lim = { name: "live engine limiter in the signal path", value: eng.limiterActive ? 1 : 0, pass: eng.limiterActive, expect: "1" };
  log(fmt(lim));
  results.push(lim);
  void eng.ctx.close();
  await invoke("self_test_report", { lines: [], ok: results.every((x) => x.pass) });
}

/** `SELECTA_AUTOPLAY="prompt"` (or `"set:<saved set id>"`): rescan, plan by rules, play for N minutes, log events, exit. */
async function runAutoplayIfAsked() {
  const { invoke } = await import("@tauri-apps/api/core");
  const cfg = await invoke<[string, number, boolean, boolean, [string, string]] | null>("autoplay_config").catch(() => null);
  if (!cfg) return;
  const [prompt, minutes, withAi, record, [from, presses]] = cfg;
  const log = (line: string) => void invoke("self_test_log", { line: `[${(performance.now() / 1000).toFixed(1)}s] ${line}` }).catch(() => {});
  const { useApp, getEngine } = await import("@/lib/store");
  const { useSet } = await import("@/lib/set-store");
  const { api } = await import("@/lib/api");
  useApp.subscribe((s, p) => {
    if (s.status !== p.status) log(`status: ${s.status}`);
  });
  await useApp.getState().refreshLibrary();
  await useApp.getState().scan();
  for (let i = 0; i < 600; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const st = useApp.getState();
    if (!st.analysing && st.tracks.every((t) => t.analyzed || t.error)) break;
  }
  log(`library ready: ${useApp.getState().tracks.length} tracks`);
  // "set:<id>" replays a saved set exactly (what the user heard), else plan the prompt.
  if (prompt.startsWith("set:")) await useSet.getState().open(prompt.slice(4));
  else await useSet.getState().build(prompt, withAi ? {} : { noAi: true });
  const whole = useSet.getState().plan;
  // ("sung": at the first song with a voice landing on its drop.)
  const start = !whole || !from ? 0 : from === "sung" ? whole.tracks.findIndex((t) => t.layers?.some((l) => l.sung)) : whole.tracks.findIndex((t) => t.trans.kind === from) - 1;
  if (whole && start > 0) useSet.setState({ plan: { ...whole, tracks: whole.tracks.slice(start) } });
  const plan = useSet.getState().plan;
  if (!plan) return void invoke("self_test_report", { lines: [], ok: false });
  // The conductor says what each vocal layer became (the song's line or chops): log it too.
  const info = console.info.bind(console);
  console.info = (...args: unknown[]) => {
    info(...args);
    if (typeof args[0] === "string" && /vocal: |acapella: |double drop floor/.test(args[0])) log(args[0]);
  };
  useSet.subscribe((s, p) => {
    for (const [d, l] of Object.entries(s.layers)) if (l && p.layers[d as "C"] !== l) log(`layer on ${d}: ${l.layer.part} of ${l.layer.title}`);
  });
  log(`title: ${plan.title} | vibe: ${plan.intent.vibe ?? ""}`);
  plan.tracks.forEach((t, i) => log(`plan ${i}: ${t.trans.kind}${t.trans.loopFrom != null ? " (hook loop)" : ""} ${t.artist} - ${t.title} rate ${t.rate.toFixed(3)}${t.ramp ? ` ride ->${t.ramp.rate.toFixed(3)} bars ${t.ramp.fromBar}-${t.ramp.toBar}` : ""}${t.trans.air ? ` air ${t.trans.air}` : ""} keyShift ${t.keyShift} in ${t.inBar}`));
  plan.tracks.forEach((t, i) =>
    t.layers?.forEach((l) => log(`plan ${i} layer: ${l.kind} ${l.part}${l.sung ? " as sung" : ""} ${l.artist} - ${l.title} src ${l.srcBar}+${l.srcBars} over bars ${l.fromBar}-${l.toBar} x${l.beatRatio} keyShift ${l.keyShift}`)),
  );
  plan.notes.forEach((n) => log(`note: ${n}`));
  for (const [, name, value, at] of presses.matchAll(/(\w+)(?::([\w.]+))?@([\d.]+)/g)) {
    setTimeout(() => {
      // "swap:3" (for the first suggestion) and "takeOut:3" change the set as its tiles' menu does, counted from 0.
      const { plan: now, edit } = useSet.getState();
      const edits: Record<string, (at: number) => Promise<void>> = {
        swap: async (at) => edit({ kind: "swap", at, id: (await api.planSwaps(now!, at))[0]!.id }),
        takeOut: (at) => edit({ kind: "remove", at }),
      };
      const act = (edits[name!] ?? useSet.getState()[name as "dropNow" | "steer"]) as ((v?: number | string) => unknown) | undefined;
      log(`press: ${name} ${value ?? ""}`);
      void Promise.resolve(act?.(value ? (Number.isNaN(Number(value)) ? value : Number(value)) : undefined)).then(() => log(`next: ${useSet.getState().plan?.tracks.map((t) => `${t.trans.kind} ${t.title.slice(0, 14)}${t.layers.length ? ` (+${t.layers.length} loops)` : ""}`).join(" | ")}`));
    }, Number(at) * 1000);
  }
  const t0 = performance.now();
  const { useRecording } = await import("@/lib/recording");
  if (record) await useRecording.getState().start(plan.title);
  await useSet.getState().play();
  log(`playing; latency ${getEngine().latencyMs} ms`);
  const { watchFrames } = await import("@/lib/frame-stats");
  const frames = watchFrames();
  while (performance.now() - t0 < minutes * 60000 && useSet.getState().playing) {
    await new Promise((r) => setTimeout(r, 1000));
    const f = frames.take();
    const mixing = Object.values(getEngine().decks).every((d) => d.playing);
    log(`frames${mixing ? " mixing" : ""}: ${f.fps.toFixed(0)} fps, p95 ${f.p95.toFixed(0)} ms, worst ${f.worst.toFixed(0)} ms, late ${f.late}${f.stalls.length ? `, stalls ${f.stalls.map((s) => s.ms).join(" ")} ms` : ""}`);
    // Loop decks: proof a layer is really sounding, and what the host does meanwhile.
    const e = getEngine();
    const live = e.layers.filter((d) => d.playing);
    if (live.length) {
      const host = Object.values(e.decks).find((d) => d.playing);
      log(`layers: ${live.map((d) => `${d.id} ${d.meter.rmsDb.toFixed(1)} dB`).join(", ")} | host ${host?.id ?? "-"} ${host?.meter.rmsDb.toFixed(1) ?? ""} dB bar ${host ? Math.floor(host.bar()) : ""}`);
    }
  }
  frames.stop();
  if (record) {
    const done = await useRecording.getState().stop();
    log(done ? `recorded ${done.seconds.toFixed(1)} s: ${done.wav}` : `recording failed: ${useRecording.getState().error}`);
    for (const e of useRecording.getState().entries) log(`tracklist ${e.at.toFixed(2)} ${e.how ?? ""} ${e.artist} - ${e.title}`);
  }
  useSet.getState().stop();
  if (record) await useRecording.getState().mp3;
  log("autoplay done");
  await invoke("self_test_report", { lines: [], ok: true });
}

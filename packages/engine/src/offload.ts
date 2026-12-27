// Runs `heavy.ts` in a worker, and copies audio in and out of AudioBuffers in
// small pieces. A 5-minute stem track is ~230 MB of samples: splitting,
// measuring or even copying it in one go blocked the UI for 200-300 ms, and
// it happened while the previous track was mixing.

import { type BuildIn, type BuildOut, voiceBuild } from "./acapella";
import type { Job } from "./audio-worker";
import { type ChopsIn, type ChopsOut, chopHook, loopWord, type PrepareOut, prepareAudio, type WordIn } from "./heavy";

/** Samples copied per step: about a millisecond. */
const STEP = 1 << 18;
const BUDGET_MS = 4;

/** Gives the event loop a turn whenever this piece of work has run ~4 ms. */
function breather(): () => Promise<void> | null {
  let t0 = performance.now();
  return () =>
    performance.now() - t0 < BUDGET_MS
      ? null
      : new Promise<void>((ok) =>
          setTimeout(() => {
            t0 = performance.now();
            ok();
          }, 0),
        );
}

/** Samples [from, to) of the first `max` channels, copied out in steps. */
export async function readChannels(buf: AudioBuffer, from = 0, to = buf.length, max = buf.numberOfChannels): Promise<Float32Array<ArrayBuffer>[]> {
  const rest = breather();
  const out: Float32Array<ArrayBuffer>[] = [];
  for (let c = 0; c < Math.min(max, buf.numberOfChannels); c++) {
    const src = buf.getChannelData(c);
    const dst = new Float32Array(Math.max(0, to - from));
    for (let i = 0; i < dst.length; i += STEP) {
      dst.set(src.subarray(from + i, Math.min(to, from + i + STEP)), i);
      await rest();
    }
    out.push(dst);
  }
  return out;
}

/** Write channels into a buffer at sample `at`, in steps. */
export async function writeChannels(buf: AudioBuffer, channels: Float32Array[], at = 0): Promise<void> {
  const rest = breather();
  for (const [c, src] of channels.entries()) {
    for (let i = 0; i < src.length; i += STEP) {
      buf.copyToChannel(src.subarray(i, i + STEP) as Float32Array<ArrayBuffer>, c, at + i);
      await rest();
    }
  }
}

/** Copy a whole buffer, in steps. */
export async function cloneBuffer(src: AudioBuffer): Promise<AudioBuffer> {
  const out = new AudioBuffer({ numberOfChannels: src.numberOfChannels, length: src.length, sampleRate: src.sampleRate });
  await writeChannels(
    out,
    Array.from({ length: src.numberOfChannels }, (_, c) => src.getChannelData(c)),
  );
  return out;
}

type Reply = { id: number; out?: unknown; error?: string };
type Body = Job extends infer J ? (J extends Job ? Omit<J, "id"> : never) : never;
let worker: Worker | null | undefined;
let seq = 0;
const waiting = new Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void }>();

function getWorker(): Worker | null {
  if (worker !== undefined) return worker;
  try {
    worker = new Worker(new URL("./audio-worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = ({ data }: MessageEvent<Reply>) => {
      const w = waiting.get(data.id);
      waiting.delete(data.id);
      if (data.error !== undefined) w?.fail(new Error(data.error));
      else w?.ok(data.out);
    };
    worker.onerror = (e) => {
      console.warn("audio worker failed:", e.message);
      worker = null;
      for (const w of waiting.values()) w.fail(new Error("audio worker failed"));
      waiting.clear();
    };
  } catch (e) {
    console.warn("no audio worker, preparing tracks on the main thread:", e);
    worker = null;
  }
  return worker;
}
/** The worker is up (false: heavy work falls back to the main thread). For the self-test. */
export const workerActive = (): boolean => !!worker;

function post<T>(job: Body, transfer: Float32Array[]): Promise<T> | null {
  const w = getWorker();
  if (!w) return null;
  const id = ++seq;
  return new Promise<T>((ok, fail) => {
    waiting.set(id, { ok: ok as (v: unknown) => void, fail });
    w.postMessage({ ...job, id }, transfer.map((c) => c.buffer as ArrayBuffer));
  });
}

/** Measure a decoded track and combine it with its vocal stem, off the main thread. */
export async function prepareTrack(full: AudioBuffer, vocals: AudioBuffer | null, drums: AudioBuffer | null = null): Promise<PrepareOut> {
  const read = async () => ({
    sampleRate: full.sampleRate,
    full: await readChannels(full, 0, full.length, 2),
    vocals: vocals ? await readChannels(vocals, 0, vocals.length, 2) : null,
    drums: vocals && drums ? await readChannels(drums, 0, drums.length, 2) : null,
  });
  const input = await read();
  try {
    const p = post<PrepareOut>({ op: "prepare", in: input }, [...input.full, ...(input.vocals ?? []), ...(input.drums ?? [])]);
    if (p) return await p;
  } catch (e) {
    console.warn("preparing on the main thread:", e);
  }
  // (The arrays were transferred away if the worker died with them.)
  return prepareAudio(input.full[0]!.length ? input : await read());
}

/** `chopHook` off the main thread (the input is small: a hook, not a track). */
export async function chopsOf(input: ChopsIn): Promise<ChopsOut | null> {
  try {
    const p = post<ChopsOut | null>({ op: "chops", in: input }, []);
    if (p) return await p;
  } catch (e) {
    console.warn("chopping on the main thread:", e);
  }
  return chopHook(input);
}

/** `loopWord` off the main thread. */
export async function wordOf(input: WordIn): Promise<number | null> {
  try {
    const p = post<number | null>({ op: "word", in: input }, []);
    if (p) return await p;
  } catch (e) {
    console.warn("finding a word on the main thread:", e);
  }
  return loopWord(input);
}

/** `voiceBuild` off the main thread. */
export async function buildOf(input: BuildIn): Promise<BuildOut | null> {
  try {
    const p = post<BuildOut | null>({ op: "build", in: input }, []);
    if (p) return await p;
  } catch (e) {
    console.warn("preparing an acapella on the main thread:", e);
  }
  return voiceBuild(input);
}

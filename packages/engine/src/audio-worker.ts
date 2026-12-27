// Worker side of `offload.ts`.

import { type BuildIn, voiceBuild } from "./acapella";
import { freeChannels } from "./free";
import { type ChopsIn, chopHook, loopWord, type PrepareIn, prepareAudio, type WordIn } from "./heavy";

export type Job = { id: number } & ({ op: "prepare"; in: PrepareIn } | { op: "chops"; in: ChopsIn } | { op: "word"; in: WordIn } | { op: "build"; in: BuildIn });

const port = self as unknown as { onmessage: ((e: MessageEvent<Job>) => void) | null; postMessage(m: unknown, transfer?: Transferable[]): void };

port.onmessage = ({ data }) => {
  try {
    if (data.op === "word") return port.postMessage({ id: data.id, out: loopWord(data.in) });
    if (data.op === "build") {
      const got = voiceBuild(data.in);
      return port.postMessage({ id: data.id, out: got }, (got?.channels ?? []).map((c) => c.buffer as ArrayBuffer));
    }
    const out = data.op === "prepare" ? prepareAudio(data.in) : chopHook(data.in);
    const chs = !out ? [] : "wave" in out ? [...(out.stems ?? []), out.wave.peak, out.wave.low, out.wave.high] : out.channels;
    port.postMessage({ id: data.id, out }, chs.map((c) => c.buffer as ArrayBuffer));
    // What came in was handed over, and is done with. (Handed on, an array is empty already.)
    if (data.op === "prepare") for (const x of [data.in.full, data.in.vocals, data.in.drums]) freeChannels(x);
  } catch (e) {
    port.postMessage({ id: data.id, error: e instanceof Error ? e.message : String(e) });
  }
};

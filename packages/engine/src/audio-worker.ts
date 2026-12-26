// Worker side of `offload.ts`.

import { freeChannels } from "./free";
import { type ChopsIn, chopHook, loopWord, type PrepareIn, prepareAudio, type WordIn } from "./heavy";

export type Job = { id: number } & ({ op: "prepare"; in: PrepareIn } | { op: "chops"; in: ChopsIn } | { op: "word"; in: WordIn });

const port = self as unknown as { onmessage: ((e: MessageEvent<Job>) => void) | null; postMessage(m: unknown, transfer?: Transferable[]): void };

port.onmessage = ({ data }) => {
  try {
    if (data.op === "word") return port.postMessage({ id: data.id, out: loopWord(data.in) });
    const out = data.op === "prepare" ? prepareAudio(data.in) : chopHook(data.in);
    const chs = !out ? [] : "wave" in out ? [...(out.stems ?? []), out.wave.peak, out.wave.low, out.wave.high] : out.channels;
    port.postMessage({ id: data.id, out }, chs.map((c) => c.buffer as ArrayBuffer));
    // What came in was handed over, and is done with. (Handed on, an array is empty already.)
    if (data.op === "prepare") for (const x of [data.in.full, data.in.vocals, data.in.drums]) freeChannels(x);
  } catch (e) {
    port.postMessage({ id: data.id, error: e instanceof Error ? e.message : String(e) });
  }
};

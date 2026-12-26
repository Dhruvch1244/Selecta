// Giving samples back at once. A song with stems is 230 MB, and getting it ready
// makes three or four copies of that: left to the garbage collector they
// piled up to over 4 GB in a playing set.

/** Free these arrays' memory now. They are empty afterwards: only for ones nobody reads or plays again. */
export function freeChannels(channels: readonly Float32Array[] | null | undefined): void {
  for (const c of channels ?? []) {
    try {
      const b = c.buffer as ArrayBuffer & { transfer?: (length: number) => ArrayBuffer };
      if (b.byteLength) b.transfer?.(0);
    } catch {
      // In use, or already handed over: the collector gets it later.
    }
  }
}

/** The same for a decoded or rendered buffer that was only copied from (one that played keeps its samples). */
export function freeBuffer(b: AudioBuffer | null | undefined): void {
  if (b) freeChannels(Array.from({ length: b.numberOfChannels }, (_, c) => b.getChannelData(c)));
}

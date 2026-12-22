import { compose } from "./crates";

// One crate's two songs, synthesised off the main thread when the sound is turned on.
self.onmessage = (e: MessageEvent<number>) => {
  const songs = compose(e.data);
  const buffers = songs.flatMap((s) => [s.env.buffer, ...s.stems.flatMap((t) => [t.l.buffer, t.r.buffer])]);
  (self as unknown as Worker).postMessage(songs, buffers);
};

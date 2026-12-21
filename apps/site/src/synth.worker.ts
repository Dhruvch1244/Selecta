import { compose } from "./music";

const songs = compose();
const buffers = songs.flatMap((s) => [s.env.buffer, ...s.stems.flatMap((t) => [t.l.buffer, t.r.buffer])]);
(self as unknown as Worker).postMessage(songs, buffers);

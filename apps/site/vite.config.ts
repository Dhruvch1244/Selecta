import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";
import { CRATES, grooves } from "./src/crates.ts";

const base64 = (b: Uint8Array) => btoa(Array.from(b, (x) => String.fromCharCode(x)).join(""));

/**
 * The record's grooves are the envelopes of the songs, and the songs are
 * deterministic: work them out here, once, so the page can draw the record
 * at once and synthesise the audio only when someone turns the sound on
 * (it took ~1 s on a desktop and several on a phone before anything showed).
 */
function groovesAtBuild(): Plugin {
  const cache = new Map<number, string>();
  return {
    name: "selecta-grooves",
    resolveId: (id) => (id.startsWith("virtual:grooves/") ? `\0${id}` : null),
    load(id) {
      if (!id.startsWith("\0virtual:grooves/")) return null;
      const c = Number(id.slice("\0virtual:grooves/".length));
      if (!(c >= 0 && c < CRATES.length)) throw new Error(`no crate ${c}`);
      if (!cache.has(c)) cache.set(c, `export default ${JSON.stringify(grooves(c).map(base64))};`);
      return cache.get(c)!;
    },
  };
}

export default defineConfig({
  plugins: [groovesAtBuild()],
  // The worklet has to be a real file: addModule() on an inlined data: URL is refused by some browsers.
  build: { target: "es2022", assetsInlineLimit: 0, chunkSizeWarningLimit: 800 },
  worker: { format: "es" },
  // Synthesising a song takes a while on a busy machine (5 s ran out while cargo compiled).
  test: { testTimeout: 30_000 },
});

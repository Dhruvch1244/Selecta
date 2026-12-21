import { defineConfig } from "vite";

export default defineConfig({
  // The worklet has to be a real file: addModule() on an inlined data: URL is refused by some browsers.
  build: { target: "es2022", assetsInlineLimit: 0, chunkSizeWarningLimit: 800 },
  worker: { format: "es" },
});

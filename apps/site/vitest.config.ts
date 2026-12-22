import { mergeConfig } from "vitest/config";
import site from "./vite.config.ts";

// Apart from vite.config.ts: Vercel installs only the site's own packages, and
// vitest is the repo root's, so importing it there broke the deploy.
// Synthesising a song takes a while on a busy machine (5 s ran out while cargo compiled).
export default mergeConfig(site, { test: { testTimeout: 30_000 } });

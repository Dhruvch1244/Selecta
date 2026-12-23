# Selecta

A local, AI-driven DJ. Describe the set you want ("crazy DnB", "friends are
coming, Bollywood", "Seedhe Maut hip hop") and Selecta builds and performs it
from your own music library: beatmatched, phrase-aware transitions,
stem-aware effects with a reason behind every one, keylock, and lyrics synced
to what is actually playing.

Native desktop app: **Tauri 2 shell + Rust core + React UI**. Everything runs
on your machine.

**[selecta.dhruvchoudhary.com](https://selecta.dhruvchoudhary.com)**: scratch the record, try the transitions, download it.

> **Status:** working, pre-1.0. Describe a set and Selecta picks,
> orders and performs it: beatmatched blends, bass and drum swaps, double and
> triple drops, trades, tempo switch-ups, pull-ups, echo-outs and loop rolls on
> phrase boundaries, with an FX director (builds into drops, hits on the one, throws
> into breakdowns), a live FX pad, and optional AI curation by your Claude CLI
> or a local model. Vocal and drum stems, keylock, vocal chops, a stage view with
> synced lyrics, set recording and Spotify playlists are in. What's new:
> [v0.3.0](docs/releases/v0.3.0.md). What's next: [docs/ROADMAP.md](docs/ROADMAP.md).

While a set plays you can steer it: *drop now*, *pull up*, *stay*, *next*, turn
the chaos up or down, or type a new direction and the rest is planned again.

![Selecta mid-transition: both songs' waveforms meet at one line, deck A's vocal and deck B's music handing over, with platters, pads, mixer and effects below](docs/img/set-transition.png)

## Run it

Prerequisites: Rust (stable), Node 24+, and on Linux the Tauri system libraries
(`webkit2gtk-4.1`, `gtk3`, `librsvg`).

```sh
npm install
npm run dev        # the desktop app, with hot reload
npm run build      # installers for this OS (AppImage/deb/rpm, NSIS, dmg)
./scripts/install-local.sh   # Linux: build this checkout and install/update it in your app menu
```

UI work without the Rust build: `npm run dev:ui`, then open
`http://localhost:1420/?mock` (see `apps/ui/src/dev/mock-backend.ts`).

## Spotify (optional)

Selecta plays only files you own; Spotify picks which. It can build a set from
the songs of a playlist that are in your library, link shops for the others,
and save a set as a private playlist. Spotify limits hobby apps to a few
invited accounts, so you use your own (free to make, needs Premium): create an
app at [developer.spotify.com](https://developer.spotify.com/dashboard) with
the Web API and the redirect URI `http://127.0.0.1:8888/callback`, then paste
its client ID in Settings → Spotify. There is no secret to enter. Spotify ends
each sign-in after six months.

## Repository

```
crates/selecta-core     Rust: decode, analysis, library (SQLite), job scheduler. No Tauri, ever.
apps/desktop/src-tauri  Rust: Tauri shell, thin async commands over the core
apps/ui                 React + TypeScript + Vite + Tailwind v4, dsgn components, "Night booth" voice
packages/engine         TypeScript: Web Audio decks, mixer, beat-grid maths. No React, ever.
packages/protocol       TypeScript types generated from the Rust structs (ts-rs)
```

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): how the pieces fit, and why
- [docs/DESIGN.md](docs/DESIGN.md): the "Night booth" design principles and tokens
- [docs/ROADMAP.md](docs/ROADMAP.md): what's next, PR by PR

## Checks

```sh
npm run check                    # eslint + typecheck + vitest
cargo test --workspace           # core analysis, scheduler, library
cargo clippy --workspace --all-targets -- -D warnings
npm run protocol                 # regenerate TS types after changing a Rust type
```

Contributions go through pull requests: `main` is protected.

## License

MIT

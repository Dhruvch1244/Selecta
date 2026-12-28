# Selecta

**An AI DJ for the music you own.** Type the set you want ("crazy DnB", "house
into hardstyle, getting faster", "friends are coming, Bollywood") and Selecta
picks the songs from your own library, puts them in order and mixes them live:
on the beat, on the phrase, with double drops, acapella builds and a reason for
every effect. Free and open source, for Linux, Windows and macOS.

**[Try it in your browser](https://selecta.dhruvchoudhary.com)** · **[Download](https://github.com/Dhruvch1244/Selecta/releases/latest)** · [What's new in 0.4](docs/releases/v0.4.0.md) · [What's next](docs/ROADMAP.md)

[![Watch the 47-second trailer: Selecta's record splitting into voice, music, bass and drums](docs/img/trailer.webp)](https://selecta.dhruvchoudhary.com/#app)

![Selecta mid-transition: both songs' waveforms meet at one line, deck A's vocal and deck B's music handing over, with platters, pads, mixer and effects below](docs/img/set-transition.png)

## Install

Get the file for your computer from the [latest release](https://github.com/Dhruvch1244/Selecta/releases/latest).

| System | File | Then |
|---|---|---|
| Linux, any | `Selecta_*.AppImage` | `chmod +x Selecta_*.AppImage`, then `./Selecta_*.AppImage`. No FUSE on your system? Add `--appimage-extract-and-run` |
| Debian, Ubuntu | `Selecta_*.deb` | `sudo apt install ./Selecta_*.deb` |
| Fedora | `Selecta-*.rpm` | `sudo dnf install ./Selecta-*.rpm` |
| Windows | `Selecta_*-setup.exe` | Run it. It isn't signed yet: press *More info*, then *Run anyway* |
| macOS | `Selecta_*.dmg` | Drag it to Applications and open it once. macOS refuses: go to *System Settings → Privacy & Security* and press *Open Anyway*. If it says "damaged", run `xattr -cr /Applications/Selecta.app` |

Then choose your music folder and type a set. The first start reads every song,
which takes a while for a big library; you can play meanwhile.

> Pre-1.0. Selecta is made and tested on Linux. The Windows and macOS versions
> are new and untested: please [report what breaks](https://github.com/Dhruvch1244/Selecta/issues).

## What it does

### Plans a set from one line
- Reads genres, moods, artists, folders, length, tempo and shape ("starts calm and builds up") from your words.
- "House into drum and bass" gets a part of the set for each, with a tempo switch between them.
- Orders the whole set at once: tempo, the notes songs share, how alike they sound, and energy.
- Works by built-in rules, or lets the Claude CLI or a model on your own machine (Ollama, LM Studio, llama.cpp) choose the songs.
- Remembers your last sets, so the same prompt gives a new one. Favourites and *never play* are kept.
- Six DJ styles (Main stage, Warehouse, Sound clash, Open format, Sunrise, Rollers), and Full night, which goes through several.

### Mixes it: 24 ways into the next song

| | |
|---|---|
| **Blends** | Blend, Bass swap, Drum swap, Filter fade, Melt |
| **Drops** | Double drop (and triple drops), Drop trade, Chop in, Roll in, Fake drop, Slam |
| **Voices** | Acapella build, Bootleg, Mashup, Vocal out, Word loop |
| **Tempo and tricks** | Switch up, Three over four, Loop roll, Rewind, Backspin, Tape stop, Echo out, Reverb wash |

Each one is placed only where both songs have the moment for it, and scored on what you will hear.

### Plays it like a DJ
- Splits songs into voice, drums and music (Demucs, on your GPU or CPU), and plays the stem buttons inside songs.
- Loops sung lines cut between words, and lands real voices on instrumental drops.
- Over 60 effects: echoes, reverbs, rolls, risers, sweeps, gates, scratches, tape stops, rewinds and more.
- Keylock, tempo rides, key shifts that make two songs fit, and every song at the same loudness.
- Skips dead air and cuts breakdowns that go on too long.

### Lets you take over
- While it plays: *Drop now*, *Pull up*, *Stay*, *Next*, a chaos knob, or type a new direction.
- Change any song: swap it, take it out, add one, drag it elsewhere, or choose how it comes in. With undo.
- Four decks with hot cues, loops, beat jumps, stems, tempo faders, a mixer with EQ and filters, and headphone cue.
- *Keep going* plans more before the set ends.

### Keeps the night
- Records a set as WAV and MP3 with a cover, chapters and a tracklist.
- A full-screen stage view with synced lyrics.
- Album covers from your files, or looked up online if you turn that on.

**Private:** your music is played and analysed on your computer. Lyrics, covers,
update checks, Spotify and AI helpers are optional.

## Spotify (optional)

Selecta plays only files you own; Spotify picks which. It can build a set from
the songs of a playlist that are in your library, link shops for the others,
and save a set as a private playlist. Spotify limits hobby apps to a few
invited accounts, so you use your own (free to make, needs Premium): create an
app at [developer.spotify.com](https://developer.spotify.com/dashboard) with
the Web API and the redirect URI `http://127.0.0.1:8888/callback`, then paste
its client ID in Settings → Spotify. There is no secret to enter. Spotify ends
each sign-in after six months.

## Build it yourself

You need Rust (stable), Node 24 or later, and on Linux the Tauri system
libraries (`webkit2gtk-4.1`, `gtk3`, `librsvg`).

```sh
npm install
npm run dev        # the desktop app, with hot reload
npm run build      # installers for this OS (AppImage/deb/rpm, NSIS, dmg)
./scripts/install-local.sh   # Linux: build this checkout and install/update it in your app menu
```

UI work without the Rust build: `npm run dev:ui`, then open
`http://localhost:1420/?mock` (see `apps/ui/src/dev/mock-backend.ts`).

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

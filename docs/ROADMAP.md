# Roadmap

Each item is one feature branch and one pull request. The order puts what
makes everything after it better first.

| # | PR | What lands | Status |
|---|---|---|---|
| 1 | **Foundation** | Stack, design system, CI/CD, Rust analysis, scheduler, two decks with sync/EQ/filter/meters | merged |
| 2 | **Set planner** | Prompt → intent → selection → beam-search ordering (key, tempo, energy arc) → phrase-aligned cues; conductor performs blend / bass swap / double drop / filter / echo out / slam; Set panel timeline | merged |
| 3 | **AI curation (Claude CLI)** | Intent refinement, track vetting by real song knowledge (bangers vs ballads), running order, DJ moments, library genre/mood tagging. Optional: rules work without it | merged (#10) |
| 4 | **FX director** | Effects with intent, not dice: tension/release over sections and lyrics (builds into drops, throws on line ends, rolls, rewinds), plus an FX pad. Adds backspin / tape stop / rewind / loop-roll transitions | merged (#11, #12) |
| 5 | **Lyrics + Lyric Overlay link** | MPRIS now-playing (the overlay shows synced lyrics) and media keys: merged (#15). In-app stage view (P) with opt-in lrclib.net synced lyrics | merged (#15, #46) |
| 6 | **Spotify** | Sign in with your own Spotify app (PKCE), build a set from the songs of a playlist that are in the library, shop links for the rest, save a set as a private playlist | merged |
| 7 | **Neural beat tracking** | Beat + downbeat model via ONNX Runtime, replacing the DSP grid stage; best on live-drummer tracks | compared, not adopted: on 125 real tracks Beat This! was not better than kick-pinned grids (3.0 vs 1.0 ms from the kicks). Its disagreements exposed off-beat grids, fixed without it (#47, #48); mid-song tempo switches: merged (#50) |
| 8 | **Stem separation + mashups** | Demucs (htdemucs, PyTorch in a private uv env; ONNX ports lag in quality) picking GPU or CPU by measured speed; vocal stem per track; VOX/INS kills; acapella builds, bootlegs, mashups, vocal clash guard; rapid-fire pacing; instant draft sets | merged (#13, #14) |
| 9 | **Keylock** | Signalsmith Stretch (WASM) rendered offline per track: tempo changes keep the key; harmonic key shifts of ±1–2 semitones in sets; manual Sync keylocks in seconds | merged (#16) |
| 10 | **Recording & release polish** | Record the master, with an MP3 with a chapter per song: merged (#41). Opt-in update checks: merged (#64). Installers for Linux, Windows and macOS: released. Still to do: auto-updater, signed Windows and macOS builds | partly merged |
| 11 | **Situational moves** | Every song gets a map of its parts (intro, groove, build, drop, break, outro) with per-bar bass and drums. Four transitions that need the right moment: trade (two drops swapped bar by bar), chop in, melt (out of a breakdown), roll in | merged (#54) |

Order changed after PR 1 at the user's request: the features you see and
use (planner, AI, FX, lyrics) come before the deeper audio upgrades.

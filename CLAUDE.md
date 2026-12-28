# CLAUDE.md

Guidance for Claude Code (and humans) working in this repo.

## Workflow (non-negotiable)

- `main` is protected: PRs only, no force-push, linear history, squash-merge.
- Every change goes on a branch named `feat/…`, `fix/…` or `chore/…` and
  becomes a pull request against `main`, filled in from the PR template.
  Never push to `main`.
- Before opening a PR: `npm run check`, `cargo test --workspace`,
  `cargo clippy --workspace --all-targets -- -D warnings`, `cargo fmt --all`,
  and if the UI changed, render it (dark and light) and look at it.

## Commands

```sh
npm run dev            # desktop app (Tauri + Vite)
npm run dev:ui         # UI only; open http://localhost:1420/?mock
./scripts/install-local.sh   # build this checkout, install/update ~/.local/bin/selecta + menu entry
npm run dev -w @selecta/site   # landing page (apps/site), http://localhost:1430
npm run check          # eslint + typecheck + vitest
npm run protocol       # regenerate TS types from Rust (commit the result)
cargo test --workspace
cargo run --release -p selecta-core --example analyze -- FILE...   # analyse real files, prints JSON
cargo run --release -p selecta-core --example grid_check -- FILE... # beat-grid error vs real kicks (ms), per third
cargo run --release -p selecta-core --example loudness_check -- FILE... # analyser LUFS/peak/gain per file
cargo run --release -p selecta-core --example plan_db -- COPY.db --keylock [--reanalyse] "PROMPT"...  # real plans
cargo run --release -p selecta-core --example edit_check -- COPY.db 25 "PROMPT"...  # random edits to real sets, faults counted
SELECTA_SELFTEST=1 ./target/release/selecta-desktop                  # audio self-test inside the real webview
```

### Testing against the real library (not synthetic fixtures)

1. `sqlite3 ~/.local/share/com.dhruvch1244.selecta/library.db ".backup /tmp/lib-copy.db"`
   (never point tools at the live DB: opening it runs migrations).
2. In `apps/ui/dev-fixtures/` (gitignored): symlink `lib -> ~/Music` and
   `libstems -> ~/.local/share/com.dhruvch1244.selecta/stems`, then write
   `real-library.json` (tracks + analysis + vocals paths) and `real-plans.json`
   (from `plan_db`, paths rewritten to `/__fixtures__/lib/...`).
3. `SELECTA_NO_HMR=1 npm run dev:ui`, open `/?mock=real`, and drive a whole set
   over CDP, sampling `getEngine().master.peakDb` for silence gaps and the
   conductor's status lines for holds. Without `SELECTA_NO_HMR`, a `cargo test`
   (it rewrites `fx-catalog.json`) reloads the page mid-set.

### Listening test of the real app (what the user actually hears)

Route the real app to a null sink, record it, analyse the recording; nothing
reaches the speakers and no other app is captured:

```sh
MOD=$(pactl load-module module-null-sink sink_name=selecta_test)
parecord -d selecta_test.monitor --file-format=wav rec.wav &
PULSE_SINK=selecta_test SELECTA_AUTOPLAY="prompt" SELECTA_AUTOPLAY_MIN=6 ./target/release/selecta-desktop
pactl unload-module $MOD   # always
```

`SELECTA_AUTOPLAY` rescans, plans by rules (no AI quota), plays, logs every
conductor event and exits. `SELECTA_AUTOPLAY_FROM=switch_up` starts at the song
before the set's first such move (`sung`: at the first voice on a drop), and `SELECTA_AUTOPLAY_DO="dropNow@20
steer:0.2@40 swap:3@50 takeOut:4@60"` presses the live controls (or changes the set) so many seconds in. Check the recording for dropouts, clicks and
silences, and check that the logged transitions are what the prompt asked for.

### The landing page (`apps/site`, selecta.dhruvchoudhary.com)

Plain Vite + three.js, deployed by Vercel (root directory `apps/site`). The
record's grooves are the envelopes of the two songs `music.ts` synthesises, and
both decks play from one worklet position, so picture and sound can't drift.
Everything must work with sound off, without WebGL and with reduced motion.
A crate is cut at 33⅓ or 45 rpm (`rpm` in `crate-list.ts`): 45 plays 1.35x
faster, so its songs are made slower and lower by as much; use `t` and `inc` in
`music.ts`, never `RATE`, for a pitch or a decay. `master()` balances every song.
Grooves blend with `MaxEquation`: added up they burn to white at low angles.
Each section is one screen and the page snaps to its top (the beats section is
three screens, snapping at each): snapping to the middle of the words left the
last section's tail on screen. Content must fit one screen down to 1280x720 and
390x844; check that every resting point is a section top after a layout change.
`vercel.json` sets the CSP: check a production build under it, not only dev.
The playable booth (`#play`) is one list of controls (`layout` in `desk.ts`): the
3D desk (`console.ts`), the pointer and the plain buttons (keyboard, no WebGL) are
all made from it, so add a control there, not in the picture. `Desk` lies over what
the moves do (`Booth`) and only counts while that section is on screen. A finger's
button fires when the tap ends: the desk fills a phone, and a swipe has to scroll.
Its two decks share one position; a tempo fader with Sync off makes deck B's offset
drift (`Desk.drift`), so everything else on the page can still count on one clock.
Only the scene is anti-aliased (`ScenePass`): in the composer's own buffers the bloom
paid for four samples a pixel. Weak GPUs lose resolution, smoothing, then bloom, never
the last pass: the shaders write linear colours, which look too dark without it.
In dev, `desk`, `transport`, `booth` and `scene()` are on `window` for CDP tests.

## Architecture rules

Read docs/ARCHITECTURE.md. In short: `selecta-core` never imports Tauri;
`packages/engine` and `packages/protocol` never import React, Tauri or app
code; all background work goes through `jobs::Scheduler`; all
I/O/DSP commands are `#[tauri::command(async)]`; UI frame work goes through
`lib/frame.ts`; style values come from tokens only (docs/DESIGN.md).

## Footguns already hit (don't rediscover them)

- **TypeScript 7 vs typescript-eslint:** typescript-eslint 8.x accepts TS
  `<6.1`, so TS is pinned to `~6.0`. `npm install` fails with ERESOLVE otherwise.
- **dsgn import paths:** `dsgn add` writes `@/` + `utilsDir`, which gives
  `@/src/lib/utils` here. tsconfig `paths` and the Vite alias resolve both
  `@/src/*` and `@/*` to `src/`. Don't hand-edit registry files to "fix"
  it: that breaks `dsgn diff`/`update`.
- **Canvas and CSS variables:** `ctx.fillStyle = "var(--cyan)"` is silently
  ignored (it keeps the previous colour). Resolve with `getComputedStyle`
  first (`resolveColor` in `components/studio/waveform.tsx`).
- **Base font size:** set the 12 px UI size on `body`, never `html`.
  Changing the root size shrinks the rem unit and scales every Tailwind/dsgn
  dimension by 0.75 (it truncated every LCD).
- **symphonia 0.6** changed its decode API: `codec_params.audio()`,
  `get_codecs().make_audio_decoder(...)`, `next_packet()` returns
  `Result<Option<Packet>>`, and buffers expose `spec().rate()` and
  `copy_to_slice_interleaved`. See `crates/selecta-core/src/decode.rs`.
- **Web Audio `lowpass`/`highpass` Q is in dB**, not linear: Butterworth is
  `Q = -3.0103`, not `0.7071` (which measured as +2..4 dB crossover bumps).
  Measure audio changes with `await selectaSelfTest()` in a dev build.
- **symphonia can't decode Opus**: `decode_mono` falls back to ffmpeg; most
  of a real library was `.opus`. Keep the fallback until symphonia has Opus.
- **Tauri 3 is alpha** (as of Nov 2026); this repo is on Tauri 2 stable.
- **`pkill -f <name>` / `pgrep -f <pattern>` match the shell running them**
  when its own command line contains the pattern, killing it. Find dev
  servers by port instead: `ss -ltnp | grep :1420`, then kill that PID.
- **No sound in the AppImage:** WebKitGTK plays Web Audio through GStreamer.
  An AppImage carries its own GStreamer libraries, so it also has to bundle
  the plugins (`bundle.linux.appimage.bundleMediaFramework: true`). Without
  that you get "GStreamer element appsink/appsrc/autoaudiosink not found"
  and silence. Building the AppImage **on Arch** additionally needs
  `patchelf` and `GSTREAMER_PLUGINS_DIR=/usr/lib/gstreamer-1.0
  GSTREAMER_HELPERS_DIR=/usr/lib/gstreamer-1.0` (the plugin guesses Debian
  paths). On Arch, the native binary (`target/release/selecta-desktop`) uses
  the system GStreamer and needs none of this.
- **An interrupted `tauri build` poisons the next ones:** its asset cache
  (`target/release/build/selecta-desktop-*/out/tauri-codegen-assets`) is keyed
  by hash, so a script left at 0 bytes is embedded again and the app opens to a
  blank, silent window. Delete the empty file, touch `src-tauri/src/lib.rs`, rebuild.
- **CSP vs worklets/WASM:** the window CSP must allow `script-src 'self' blob:
  'wasm-unsafe-eval'`: signalsmith-stretch (keylock) loads its AudioWorklet
  from a blob URL and compiles WASM. Without it keylock silently falls back
  to the original pitch in the app while working fine in the dev browser.
- **Measure the real webview, not just Chrome:** `SELECTA_SELFTEST=1
  ./target/release/selecta-desktop` runs the audio self-test inside the app's
  own webview (WebKitGTK on Linux), prints PASS/FAIL lines and exits 0/1.
- **Offline worklet race:** messages to an AudioWorklet (e.g. stretch
  `schedule()`) can arrive after an OfflineAudioContext has already
  finished rendering. Await a reply on the same port before `startRendering()`
  (see `keylock.ts`).
- **Dev fixtures are synthetic:** `apps/ui/dev-fixtures/*.mp3` are generated
  beats with real song names, so their vocal stems are near-silent. Use real
  files (copied into `dev-fixtures/real/`, gitignored) for stem/vocal tests.
- **Vite HMR in CDP tests:** after editing UI files, restart `npm run dev:ui`
  before evaluating `import("/src/lib/store.ts")` from a test: hot-reload
  timestamps give the page a second store instance and the test sees an empty one.
- **zsh doesn't word-split `$VAR`:** a file list in a variable is one argument.
  Use `git diff --name-only --diff-filter=U | xargs -r git checkout --ours --`.
- **Beat grids must be pinned to the kicks:** the coarse tempo/phase fit
  (23 ms frames) was off by -60..+51 ms per track on a real library, so
  "beatmatched" decks flammed by up to 110 ms. `kick_phase_offset` refines
  the phase on a 2.9 ms envelope, scoring low-thump x high-click so a
  tech-house bassline a 16th after the kick can't capture it. Check with
  `--example grid_check` (every third of each track should read ~0 ms).
- **A grid can be exact and still on the hi-hats:** 36 of 101 steady tracks
  sat half a beat off, pinned to the off-beat hats, and `grid_check` read ~0 ms
  on them because it only looks +-60 ms around the grid. `kick_part` compares
  the low jump and mid knock on the beat with those a half and quarter later;
  `undot_tempo` catches beats 1.5x too long (175 BPM read as 117). Check
  grid changes against an independent beat tracker, not only the kicks.
- **Ask eight beats, not one, for the tempo:** `undot_tempo` weighs a single beat, and ten of
  863 songs still sat at 2/3 or 3/4 of theirs (DnB at 116). `beats_count` compares how the rhythm
  repeats 1-8 beats on (nine confirmed by a second check, "TRAP PRAA" likely); the next song is far off. Hardcore at
  180-200 read as 90-100 is only half time, which mixes the same.
- **A song counted at half its tempo has bars twice as long:** 75 of 298 DnB songs read as 87, and a double drop planned
  in the outgoing's bars came sixteen of the incoming's early (18 of 144 long hand-overs in fast plans). The database keeps
  what was measured; `Analysis::in_full_time` doubles it on the way out (`candidates`, `analysis`, `tracks`), and
  `SetPlan::in_full_time` moves old saved sets along. Read an analysis through those, never straight from the table.
  Bars of two lengths never overlap (`place_move`): hip hop at 87 cuts into DnB.
- **A new `ANALYSIS_VERSION` re-reads the whole library** (many minutes): results from
  `ANALYSIS_USABLE` on stay in use meanwhile. Raise that too only if an old field would mislead.
- **A track can switch tempo for good** (138 -> 174 BPM halfway; 3 of 125
  real tracks): `Analysis.change` holds the second grid. Never write
  `downbeat0 + bar * 4 * beat`: use `bar_time`/`bpm_at`/`bpm_over` in Rust and
  `gridOf` + `posOfBar`/`beatAtBar`/`deck.beatSec(bar)` in the engine. No move,
  ride, loop or effect may span the switch. It is located by each part's own
  rhythm, not by onsets on the beat (that put it 15 s early).
- **A song can keep its tempo and lose its beat:** "Scrap Attack" comes back
  from its breakdown 0.6 of a beat late (1 of 125 real tracks). It gets a second
  grid too (`find_beat_jump`), so `change.beat` can equal `beat`: ask
  `switchesTempo` before showing a new BPM. Both the low and the high end must
  jump; off-beat hats alone look like half a beat. The second part's own grid
  sat on the bass after the kick, so the weaker part is turned to the other's rhythm.
- **Headless test browsers must be muted:** start Chrome with `--mute-audio`
  (or route it to a null sink). An unmuted CDP test once played whole test sets
  through the user's Bluetooth speaker.
- **Bluetooth output delay is invisible to the app:** WebKit reported 3 ms and
  PipeWire 0 µs on an SBC speaker that is ~200 ms late, so the decks drew
  ahead of the sound (~1/6 bar). Visuals use `Engine.heardTime()`, which
  includes the calibrated `outputDelay` (Settings → Output; defaults from the
  detected codec).
- **Duplicate songs:** a real library held 33 duplicate files out of 157 (an
  .opus rip and a tagged .m4a). The planner dedupes by `song_key`; without it
  sets played the same song twice.
- **Loudness is measured on the playback buffer:** the old peak-capped RMS
  gain left drops 11 dB apart (lossy files overshoot 0 dBFS, so the cap cut
  them hard), and the analyser's mono ffmpeg downmix reads Opus ~3 dB hot.
  `engine/loudness.ts` measures BS.1770 short-term loudness (90th
  percentile) on the decoded stereo buffer at load and sets `gainDb` to reach
  -10 LUFS; it matches pyloudnorm within 0.15 dB on the real library.
- **Drops are where the sub-bass returns, not where it gets loud:** DnB
  builds are as loud as their drops, so the full-band energy curve put 52%
  of a real library's drops a bar or more off (double drops landed "4 bars
  early, while the other is still building"). `refine_drops` snaps each
  drop to the beat where the sub jumps back to full level after a bass-light
  stretch, and shifts the bar line when the drops consistently slam on
  another beat. Measure the sub on 20-100 Hz (up to 150 Hz caught risers
  and kick punch the beat before), only from frames whose whole STFT window
  is inside the beat (a centred frame hears ~40 ms of the next beat, which
  in power read as a 10 dB jump a beat early), and locate the hit on the
  beat's *first half*: DnB basses often push in an eighth early, and the
  full-beat level moved the bar line a beat short (test
  `a_bass_pushed_an_eighth_early_still_drops_on_the_one`). On the real
  library: 63% of drops exactly on the slam, 6% a bar or more off.
- **Never postpone a double drop by a phrase:** when the next track isn't
  decoded in time the conductor holds the current one, and pushing a
  drop-on-drop move 8 bars landed the incoming's drop in the middle of the
  outgoing's. It now waits for the outgoing's next drop, and tracks are
  prepared two ahead (one ahead held 7 times in a 9-minute rapid set).
- **Moves are scored, not rolled:** `script` places every move a pair allows
  (`place_move`) and scores it on both tracks' analysis (`quality`: the
  incoming's drop on the hand-off, the outgoing's drop or energy fall, no
  stacked full drops, no two singers, play length, phrase lines). The genre
  table is only the prior; a weighted dice roll cut into intros and paired
  drops that didn't line up.
- **Situational moves are placed or skipped, never forced:** `trade`, `chop_in`,
  `melt` and `roll_in` read the song's section map (`bar_drums`, `bar_bass`,
  `Section.kind`) and `place_move` returns None when the moment isn't there.
  A trade or chop cuts the crossfader between two locked decks, so only one is
  ever heard; without the decay per use, trades were 24% of all moves.
- **Check the bar line last:** the drop votes move it after the kicks chose it,
  so `on_backbeat` runs after them. Don't loosen `undot_tempo` for a misread song: on one
  beat "Told You" (wrong) looks just like "Maina" (right); `beats_count` tells them apart.
- **Layers are events, not wallpaper:** a density of ~0.8 loops per track
  turned a house set into riff-on-riff mud, and 21 loops over 26 DnB songs
  was heard as "random, not a proper set". `layers.rs` caps it at a third of
  the tracks, never on neighbours, one at a time unless the prompt is about
  mashups, only between confident keys that fit within a semitone, and only
  places loops in a track's solo bars. The exception is a double drop where
  nobody really sings (vocal presence < 0.6: stems pick up synth bleed in
  loud drops): a third track's sung hook loops over both drops
  (`over_mix`), and both decks' vocals duck for it. Riffs (a second
  song's bass and synths) are placed only when the prompt or the AI asks.
- **Vocal loops are chopped, not looped:** a whole sung phrase on repeat was
  heard as a stuck record. `engine/chops.ts` finds the hook *word* on the
  stem (clear start, held, repeated through the hook) and retriggers it in 1,
  1/2, 1/4 and 1/8 beat rhythms with gaps; no clear word, no layer. Builds
  tighten into the drop and leave its last half beat empty. Chops alone
  sounded generic: when a 1-4 beat *line* clearly repeats (`findPhrase`:
  "go back", "push the tempo") most layers play it in the singer's own voice
  instead (`linePattern`: called back, answered, stuttered into, its last
  word echoing), still never a whole phrase on repeat. A line is measured
  in *seconds* (0.9-3.6 s): in beats, 175 BPM made it a 0.34 s syllable and
  the loops were blips nobody could make out; word chops and builds run
  half-time when a beat is under 0.4 s.
- **A sung line keeps its place in the bar:** starting it on the one moved 7 of
  10 lines in a real set by a quarter to half a beat, so every word fought the
  drums ("vocal chops are bad"). `linePattern` takes the `phase` it was sung
  at, repeats of its opening keep the offset, and `findPhrase` cuts at breaths,
  not at whole beats. Word chops are one rhythm that comes back; octave-up
  hits and three rhythms in 8 bars sounded random.
- **A vocal is finger-drummed (`drumPattern`), and tells its line first:** hammering the
  line's start every three sixteenths, as a DJ on the hot cues does, cut words in half
  ("main flow of vocals not up to the mark"). Eight bars: the passage as sung (`on`), a
  play on whole words, the line and an answer, a push into the next round.

- **Cut a line between its words:** short repeats of a line ("push the-") were
  cut at a beat count, and 46% of them on 23 real hooks stopped inside a word.
  `Phrase.words` holds the voice's real gaps (6 dB dips, 11 dB under its loud
  parts); `opening` and `turn` cut only there, and a line sung in one breath
  is called whole.
- **`barBass` hears the kick:** a bar with a kick and no bassline reads 1.0. To
  ask who has the bassline, weigh the music stem (`engine/answers.ts`): judged
  by `barBass`, a double drop's "answer" was a bare kick 30 dB down.
- **A double drop has one kit:** with drum stems the incoming builds without its
  drums and its kit takes over on the drop; then `floorPlan` decides every two
  bars: the outgoing's bassline answers where it hits as hard, and plays on where
  the incoming's drop has no bass or kit of its own (12 of 28 real pairs). A **trade**'s first cut lands on
  the incoming's drop (a quarter of the way in, `in_bar = drop - len / 4`), and
  once the cuts are under a bar one kit plays through and only the music swaps.
- **Order a set as a whole:** picking song after song left the misfits for the
  end (10 tempo jumps in a 33-song hip hop set). `Flow` scores the whole running
  order and improves it. Its noise is what makes two seeds two sets: a last
  pass without noise ended in the same order every time, so plain faults are
  weighed heavier (`strict`) instead. Check variety as well as jumps after a change.
- **Songs at one tempo move together:** moved one by one, a few songs on the wrong
  side of a tempo step cost a jump each on the way, so the order got stuck
  (`Flow::improve` moves runs of up to 6). What jumps are left are a switch-up's
  place: it lost to slams on the same bar because its ride, 8 bars back from a drop,
  began off a phrase line. In `plan_db` the seed is the prompt's *position* in the
  call: pass 30 prompts in one call, not 6 calls of 5 (that is 5 seeds, 6 times).
- **8A and 2A don't clash:** keylock shifts a song by a semitone, which is seven
  steps on the wheel. Keys that need two semitones (8A and 11A) do: only stem moves
  shift that far, so double drops there become trades and drum swaps.
  `best_key_shift`'s score counts two semitones as a fit: ask what the move may
  shift before trusting it (melts didn't, and 23 of 79 melted into a clash).
- **The same prompt gets built again and again:** two DnB sets in a row shared 7 of 16
  hand-overs and opened alike. `Options.recent` holds the last six running orders:
  `Flow` marks their hand-overs, openers and closers down, and the AI is shown three.
- **A prompt is read against the library** (`request.rs`): a folder it names is a playlist, and an
  artist or folder asked for by itself is the whole set (`alone`), as long as its songs last. "Weird
  bass music with voices" is a folder here, and was read as dubstep: 7 songs. A folder with just a
  genre's name ("DnB") means the genre.
- **The AI sees 220 songs, so not always the same 220:** 581 of 745 suit "dnb set", nearly all with
  the same fit, and sorting by fit showed the first 220 every time: the rest was never
  offered. `shortlist` draws by the seed and holds back what the last sets played. Fits that only
  differ in how sure they are count the same (`fit`), or the folder named "DnB" wins every place.
- **"X into Y" is a set in legs** (`Intent.parts`, `plan_legs`): each leg is planned as a set of its
  own, then scripted as one with a `switch_up` between. As one pool, "big room into hardstyle" was all
  hardstyle. The AI places the songs itself, and `leg_of` keeps its order leg by leg.
- **"X and Y" is a set in legs too** (`side_by_side`), slowest first: as one pool "house and dnb" was 25 DnB
  songs and "tech house and hip hop" had no hip hop. Not where one goes over the other (vocals, mashups) or an
  artist is named. A kind with under five songs gets no leg, and a note says so (`scarce`).
- **A mood word can be an artist:** the library has a "Calm", so every calm set became an artist's.
- **Ask the AI for as many songs as the time takes:** at 110 s a song it picked 14 for
  a half-hour party, over in 18 minutes. `song_secs` goes by genre, from saved sets.
- **Calm is a mood, not a low onset rate:** a big-room anthem and a metalcore song
  measured among a library's calmest. Where a track has an AI mood tag, energy and
  a chill prompt's picks go by it too.
- **One home tempo:** a one-genre set drops songs more than 7% off its tempo
  (`home_tempo`), or plays them as one block when an asked length needs them.
  The AI scattered 135-160 BPM songs through a DnB set (7 jumps in 26 songs).
- **Echo adds up:** throws, a tail on every loop and echo outs together were
  "too much". Riff loops end dry, a vocal echoes out its last beat only, `finish` keeps a ringing effect to one song in
  four, and the deck echo's feedback is 0.42.
- **Voices land on drops, loops go round in whole bars** (what the user asked for): a voice over a
  drop nobody sings on is `sung`: eight bars as recorded, once. Other loops are mostly
  `barPattern`: 1, 2 or 4 bars that stop between two words, six bars of it, then two played by
  hand; `longestHole` sends a loop with over three empty beats back to `drumPattern`. Builds
  loop whole bars and tighten in the last two only. Favouring drops in the *score* as well as
  in the window pushed out the triple drops: most of the bonus comes off again.
- **A separated voice brings its room along:** on 31 real loops a word took 0.34 s to fall
  25 dB (over 0.8 s in a fifth), and every cut repeated it: "too much echo" with none of ours
  in it. `dry.ts` makes a loop's voice fall faster (0.12 s, words within 0.4 dB); songs and
  acapellas keep theirs. The host's singer is muted under a loop, not ducked: at a fifth it was
  a ghost between the words. Demucs at a higher overlap or two shifts separated no better
  (9.0 dB SDR each on known mixes).
- **Dry chops fall off the beat:** cut dry, with whole bars empty, vocal loops were
  heard as stopping and starting. `ringOn` fills each gap with the last beat of the
  word, every half beat (a whole one under 0.4 s), quieter and darker, and stops at
  the next word; the deck's echo carries the last one past the loop's end. A build
  stays dry: the drop hits out of silence. Echoes alone weren't enough: up to half
  of a line's loop was silence (gaps of 14 beats, most for a line sung in one
  breath, whose opening and turn had been dropped). `answered` puts a piece of the
  line, in its own place in the bar, wherever the echoes would run out.
- **The AI's notes are checked, not trusted:** `true_of` drops a note that names
  a song not heard there or a tempo nobody plays at. A loop over a double drop
  is stored on the outgoing track: say so in the prompt's rows.
- **Isolated data dirs can't read the real stems:** the asset scope is the app's
  own `stems/`. With `XDG_DATA_HOME` set, copy the stems in and rewrite
  `tracks.vocals`, or every stem move and loop silently falls away.
- **A set's length is measured after the script:** the track count is a guess
  from each song's expected play time, and moves cut songs shorter, so "20
  min" ran 16-18. `plan` recounts from the scripted seconds (up to 3 times,
  keeping the closest); the pool is sized at 75 s a song, and related tracks
  only fill in once the strong matches run out.
- **Out of songs? Play them longer:** a library has ~30 songs for "bollywood",
  each cut at ~73 s, so an hour ran 36 min. `plan` stretches the play times when
  every song that suits is in, and says so when even that isn't enough. Songs off
  the home tempo come in only after that, and share one tempo (`one_tempo`).
- **A song needs room after its cue:** a cut wanted 8 bars before the drop it lands
  on, so a song dropping on bar 7 was always entered at its last drop and gone
  after 23 s. `room` and the play length count against such a move.
- **Listen for holes inside a blend too:** `energy_hole` looks after the hand-off
  only. A bass swap that began on the outgoing's own two-bar stop, the incoming
  still faded down, was 4 s of near silence (9% of fader blends on a real library).
- **Drum stems, not four stems:** a stem track is ~230 MB of samples in the
  app; four stereo stems would double it. Demucs already splits drums, so
  the worker keeps vocals and drums, and the engine derives music =
  original - vocals - drums (6 channels: music, vocals, drums). With the kick
  in its own pair, the music's low end is the bassline alone (measured on
  "MERTHER": the music's sub dips where the kick was). `inst` still means
  music + drums, so every older move works; `music`/`drums` are its parts.
  Tracks separated before drums were kept are re-separated in the background;
  a `drum_swap` on a deck without drums plays as a `bassswap`.
- **`inst` carries the drums:** the Music button muted it, so drums alone was silence. Hands
  switch `setPart`, which keeps the other part as it is heard; only a set's moves use `inst`.
- **The stem worker must die with the app, and measure its GPU:** an app
  killed by `timeout` never closed the worker's stdin, and orphaned workers
  held the GPU at 100% for minutes (it now watches `getppid()`). A laptop GTX
  1650 Ti capped at 300 MHz (power/thermal) took >15 min for a song the CPU
  did in 72 s, yet runs at 9x realtime when cool. The worker times a short clip
  on the GPU before each song and uses the CPU only while the GPU crawls;
  never persist the speeds (a saved CPU-only file kept a healthy GPU idle). A set's
  stems are separated in set order, and the model loads before a track is
  taken, or the library's first track jumps the set's queue.
- **A triple drop is one bassline and two leads:** a third track's lead joins a
  double drop a phrase in (layer part `drop`, deck C) and takes the outgoing's
  place: the outgoing's music and voice step out, its own bass, kit and singer
  are cut, and it is never pitch-shifted. Three leads at once was noise. One
  in a wild set, more only when asked for. Layers over a transition start past
  the tile's end in the set panel: draw them at its edge, or they're clamped away.
- **A pull-up moves the deck's line before it happens:** `rewind` re-anchors
  the deck's base line when it's scheduled (the conductor fires cues 1.2 s
  ahead), so until the rewind starts the deck reads its old line from
  `before` (position, `timeOfBar`, `setRate`). The whirr takes 60% of the bar
  and its slow tail is faded: unfaded, the "breath" before the drop came back
  was a rumble 10 dB under the drop. A replayed drop counts in `est_sec`, and
  layers keep out of the pulled bars.
- **A switch-up rides one song into another tempo:** `switch_up` bends the
  outgoing's own build (0.73-1.37x) onto the incoming's drop, played at its
  own tempo. Speeding up plays more bars than the clock has, so the ride
  starts a bar back (`switchCurve`) and ends exactly on the old downbeat; the
  self-test times every beat of it. Left alone the order keeps one tempo, so
  a prompt that asks for switch-ups gets every fourth song at another one.
- **A build may thin a song out, never empty it:** a roll of ever shorter pieces
  under a rising high-pass faded 15-25 dB into the drop, so each step is lifted to
  the level before it (`level.ts`). A bass cut leaves a song that is all sub 9 dB
  down, and isn't placed where the bass is already out (64% of them were).
- **A sweep gives back what its filter takes:** `hp_sweep` to 5 kHz left the room
  14-26 dB down for the last second before a drop. It stops at 2.5 kHz and is lifted
  beat by beat (`makeup`). To tell a hole the mix made from a song's own stop, lay the
  recording beside the original file at the same bar: half of them are the song's.
- **A ride's sweep needs that too:** in a switch-up `hp_sweep` skipped the lift, because the song isn't
  where the grid says: 12 dB down before the drop. `Deck.position(t)` knows where it is during a ride.
- **Look at what follows a drop before landing on it:** 13 of 405 hand-overs went to a song that was in
  its breakdown four to eight bars later (3 of 13 switch-ups: they took the first drop). `fades_away`
  sorts those last in `landings` and marks them down in `quality`. To tell a quiet spot's cause, read
  the song's `bar_energy` at that bar: matching the recording to the file misleads under a loop or a ride.
- **A shape in the prompt is the arc:** "starts liquid and builds up" and "hard first
  then calm down" both got their genre's rave curve. `intent::shape` reads them as `rise`
  and `fall`; "crazy build ups" (before a drop) isn't one.
- **Long breakdowns are cut, not avoided:** a dozen songs have 24-32 bars without bass
  between their drops, and no exit point gets round that. `break_cuts` jumps 8-24 bars on
  (`cut:N`, on a line of 8 bars), before the next song joins; not in a calm set, nor when
  songs must last longer. Count only bars where the song is alone.
- **Near silence is cut sooner than a break** (`break_cuts`, `still`): "Knock Ya Block Off" is 22 s of a voice
  and gaps before its drop, under the 26 s limit, so the room sat in silence. Bars under half energy without
  bass are cut from 13 s on, right up to the hand-over, keeping four bars of build; a tempo ride in the way
  moves ahead of them (`ahead`). It holds when songs are stretched too (`Cuts::Quiet`), as that is when they
  play on longest. `opening_bar` does the same for the set's first song.
- **The last song isn't filler:** it ran to its outro, over twice as long as the
  others in a third of sets. `closing_bar` ends it after a drop, where a part ends.
- **A vocal loop may cover a bar where the host is only its singer:** with that
  voice ducked the room fell 25 dB before a drop (8% of loops). `solo.ts` finds
  such bars on the stems: the host keeps its voice and the loop steps out.
- **An acapella needs a bed that plays:** the outgoing's own voice is muted under
  it, so a two-bar stop there left chopped words over nothing (22-34 dB down; 31 of
  80 such moves). `bare` counts those bars; the move shifts to full ones or loses.
- **An acapella build is sung, not chopped** (`acapella.ts`): it played stutters made of a hook, under a riser, a sweep and a full
  beat ("sucks"). 707 of 854 songs sing their own way into a drop: `lead_voice` takes that line first, and the hook sung through
  only without one. The voice starts on its first word (often ahead of the bar) at full level; the song under it loses its bass,
  then its music, and the last bar is the voice alone. No riser or sweep on top.
- **Thin a song out only as far as its drums carry it** (`bedOf`): hardstyle's kick is all bass and a break has no kit, so with
  the bass cut and the music faded, one breath of the singer was a hole at -42 dB. Judge two beats at a time.
- **Rolls stop at two bars:** a roll replays the bar it started on, and a
  4-bar roll (a bar, then half of it twice...) sounded like the deck had
  paused. `roll_build:4` in saved plans plays on and rolls its last two bars.
- **One build, one lead:** riser + filter sweep + loop roll stacked into
  every drop fought each other ("roll-ups sound weird"). A build is a roll
  *or* a sweep (a riser under the roll only at chaos >= 0.75), a roll only
  where the bars it loops have drums, and a track that builds into its own
  drop (`builds_itself`) gets at most a one-beat bass cut.
- **The same build before every drop is a pattern:** over one library's saved sets, `riser:8`, `hp_sweep:4` and `roll_build:1`
  were most of all effects. Builds now draw from more (`mobius`, `tri_roll`), and `stem_buttons` solos the singer or the kit
  for a bar, once a song. Count effects over real plans after a change, not one set.
- **A filter hand-over needs somebody in the room:** the incoming lands on its drop as the move ends, so all through
  it it is a quiet build. With the outgoing faded from halfway and high-passed to 1.6 kHz, the last five seconds were 20 dB
  down. The outgoing keeps its body (`FILTER_HP`) and leaves on the last beat.
- **Bars of nothing are skipped whole** (`break_cuts`, `dead`): four silent bars are 5.5 s at 174 BPM and 11 s in a song counted
  at 87, under every other limit. A bar is that long for a rewind too: its breath is at most 0.55 s.
- **A new move needs:** `TransitionKind` (`ALL`, `from_id`, `id`), `place_move`, `quality`, its weight and its decay per use, `styles.rs`,
  the AI's list in `llm.rs`, `schedule.ts`, the conductor's `beatmatched` list and `MOVE_LABEL`.
- **Five apps recording side by side don't fit in 16 GB:** at 0.6 GB free the picture froze for 0.75 s (the sound held). Two or three do.
- **A DJ style leans, it doesn't force** (`styles.rs`): it multiplies the genre's move weights and sets
  play length, loops, blend length and pull-ups; `place_move` and `quality` still decide. After a change
  compare the styles on real plans (warehouse: over half blends, bass and drum swaps; sunrise: melts first).
- **A song in its own key comes first:** real DJs shift 2.5% of songs (1,557 mixes, Kim et al. 2020), we
  shifted 28%, and 56% in the sunrise style. `SHIFT_COST` weighs it in the order; moves that never play two
  songs' notes together (trade, chop, drum swap) don't shift. A blend hands the mids over slowly too, and
  bass music blends for 16 bars at most.
- **Fit goes by the notes, not the key labels** (`harmony.rs`): told from the same pair a wrong number of
  semitones apart, labels score 0.68 (0.57 for a voice over its own music; 0.5 is guessing), the notes 0.91 and
  0.84. By label only 40% of overlapping moves had bars that fit, by notes 70%. The song order uses the whole
  song's notes, a placed move the bars it overlaps, a loop its own bars. A test that sets `camelot` by hand must
  clear `notes` (`relabel`). Sensory roughness is no judge: it picked the right shift for 27% of songs.
- **Neighbours should sound alike** (`TONE_COST`): what real DJ sets are ordered by, before key (ISMIR 2013).
- **A set that keeps going is planned by rules** (`carry_on`), two songs before its end: it has to be there
  in time and may run all night. `adopt` puts the new songs in; asked during the last song it can be too late.
- **The outro is a section boundary:** `outro_bar` wasn't one, so a last drop
  ran to the end of the file and 37 of 157 real tracks showed no outro.
  `outro_start` finds where the track thins out for good. Drops 8-16 bars
  after another (drop, 4 bars of break, drop again) come from the bass
  returning (`with_bass_returns`): the energy finder keeps 16 bars apart.
- **Noise adds up:** risers, crashes, sirens, bitcrush, phaser and gates each
  sounded fine alone and like hiss together. `fx.rs` never places horns,
  sirens, crush, phaser, flanger or gate by itself; risers and crashes stay
  under 0.2 peak. When comparing recordings, compare the same songs: one
  bright track moved a 5-minute average by 4 dB.

- **A new GainNode is at gain 1 until its first event:** effects scheduled
  ~1 s ahead played over the dry track for the whole lookahead (+6 dB before
  every build), and step gains clicked when a source started a sample
  early. Create every scheduled gain at `gain.value = 0`; the self-test
  checks the level before each effect and gate/roll clicks.
- **signalsmith `schedule()` means "from now on":** each call drops the
  segments before its time, so a pitch curve queued up front collapses into
  its last value. `shiftPitch` with a curve pauses the offline render
  (`ctx.suspend`) at each step, sends the pitch, and waits for a
  `dropBuffers(0)` reply before resuming.
- **signalsmith `addBuffers()` works once per node:** with several pieces it
  miscounts at the first join, its worklet dies and the render is silent (a
  whole song was muted). Send the audio in one call, transferring the arrays,
  and run the self-test after touching `keylock.ts`: Vitest can't see this.
- **Every panel is its own compositing layer** (`will-change-transform` +
  `[contain:layout_paint]` on its section). WebKitGTK merges a frame's damage into one rectangle, so a meter
  and a waveform at opposite ends repainted the whole window: 30 fps idle,
  25 in transitions, with only 5 ms of JS per frame. In `onFrame`, never
  read `clientWidth` (use `fit`), never write unchanged text (`setText`), and
  skip a canvas whose picture hasn't changed. All decks' waveforms share one
  canvas (`theatre-canvas.tsx`), and knobs and faders take a `live` getter that
  the frame loop paints, not React state: that took mixing from 36-59 fps to 60.
- **Live controls edit the conductor's plan, not the store's:** `dropNow`,
  `stay` and `pullUp` move the bars of `conductor.plan`; the timeline shows the
  store's copy. "Drop now" may land in the next song, which can be planned to
  leave before its drop: its own exit is pushed back with it. Steering keeps
  everything up to the next (already loading) track and re-scripts the rest.
- **Nothing track-sized on the main thread:** a stem track is ~230 MB of
  samples; splitting, measuring or copying it froze the UI 200-300 ms right
  in the middle of transitions. Heavy work goes in `engine/heavy.ts` (worker),
  copies through `readChannels`/`writeChannels`. `SELECTA_AUTOPLAY` logs fps
  and stalls every second: check them in the real webview, Chrome hides this.
- **Tempo rides must end before the move:** transitions and effects are
  scheduled from `timeOfBar` on a steady grid, and loops on C/D are locked
  to the host's rate. A ramp ends 2 bars before the next move, and layers
  are kept out of its bars (`solo_range`).

- **A hand-over chosen by hand is tried, not promised** (`edit::ways`): every move is scripted on the two songs and only
  those that come out are offered; a later change keeps it as long as it still fits.
- **A set changed while it plays is scripted again from a locked song** (`rescript_as`: steering, a new style,
  `edit.rs`): it placed no loops, so every steer lost the rest of the set's. The locked song may itself come in
  over another: taken for an opener, it was sent out while still coming in (30 of 352 random edits). Pairs that
  stay neighbours keep their move. `Conductor.adopt` renders the locked song's loops and keylock again if they changed.
- **The webview cleans up on a timer:** WebKitGTK looks at its size every 30 s and over 1.5 GB frees every cache and
  all compiled JS, ~100 ms each time, and a set with stems was always over it. `webview_memory.rs` ties the limit to the
  computer's memory; so what a song leaves behind is freed by hand (`free.ts`, `ArrayBuffer.transfer(0)`: ~700 MB a song).
  Never free a buffer that a source node played.
- **Freezes hide in what a move measures:** a sweep's levels (260 ms), a double drop's basslines (280 ms), a loop's
  waveform (120 ms) were all worked out as the move began. Do it when the track is prepared (`weighDrops`), or a step a
  turn (`spread` in `fx.ts`). Autoplay's `stalls` line up with the event that caused them: compare the seconds.
- **Reading the library is most of planning a set:** 863 analyses of 20 kB took 0.6 s, one query each, and
  `tracks()` parsed them all for three fields. `candidates` reads them side by side; ask `tracks()` for fields, not whole analyses.

- **A tempo fader is for hands:** `setTempo` turns the deck at once and re-renders
  keylock 350 ms after the hand rests (a whole song is seconds of work). While a set
  plays it only shows the set's tempo: every scheduled move is timed on it. A loop has
  its own buffer and its own position line, so `setRate` and `swapBuffer` handle it
  apart (a swap in a loop was scheduled at `busyUntil`, which is Infinity there).
- **A rip's cover is a video thumbnail:** the picture in the file is 16:9 (or 4:3 with
  bars), so `art.rs` cuts its middle square, and names get cut in half. The release's
  own cover comes from Apple's iTunes search (opt-in, sends artist and title), only for
  a shared artist and the same title. It answers ~20 questions a minute, then 429:
  keep `PACE`, one question at a time. Deezer's API answers empty lists in India.
- **A mix's cover is a print:** the covers' own colours side by side were a mess (the
  user's word was "nope"), so `mix-cover.ts` prints them all in two inks (`--sleeve-*`).

- **Spotify's API changed in 2026:** `/playlists/{id}/items` with `items.item`
  (not `/tracks`), search capped at 10 hits, and an app stops working when its owner has
  no Premium. Hobby apps serve a few invited accounts, so the client ID is the
  user's own and is never bundled. `spotify.rs` tests run against a fake
  server; never test against a real account. In titles, "feat. B Live" is a
  guest, not a live version.

## Dependencies

- Dependabot opens weekly grouped PRs. Patch/minor groups **auto-merge** once
  all required checks pass (`.github/workflows/dependabot-automerge.yml`);
  nothing merges red because branch protection still applies.
- **Majors are never auto-merged.** Read the changelog, check CI, test locally.
- Two branches of a Dependabot PR touching adjacent lines conflict after the
  first merges: comment `@dependabot rebase` instead of editing its branch.
- Held back on purpose (in `dependabot.yml` `ignore`): TypeScript `>=6.1`
  (typescript-eslint), `@types/node` majors (CI runs Node 24), Tauri majors
  (3.x is alpha). Remove an ignore when its reason no longer holds.

## Releases

Bump `version` in `apps/desktop/src-tauri/tauri.conf.json` and
`Cargo.toml` (workspace) and write `docs/releases/v0.x.y.md` (the release's
text, for people who use the app) via a PR, merge, then tag `main`:
`git tag v0.x.y && git push origin v0.x.y`. The Release workflow builds
Linux (AppImage/deb/rpm), Windows (NSIS) and macOS (universal dmg)
installers and attaches them to a **draft** release; publish it after testing.
The macOS app is signed ad hoc (`signingIdentity: "-"`): without any signature Apple Silicon calls a
downloaded app broken. People still have to allow it once in Privacy & Security.
Local build: `npm run build`; for just the AppImage:
`cd apps/desktop && npx tauri build --bundles appimage`.

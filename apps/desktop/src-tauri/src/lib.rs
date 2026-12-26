//! Desktop shell. Owns the window, settings file, and the bridge from UI
//! commands to `selecta-core`. No domain logic lives here.
//!
//! Every command doing I/O or DSP is `async` and runs its work on a blocking
//! thread (pillar 9): a plain `#[tauri::command] fn` runs on the main thread
//! and freezes the whole window for its duration. This bit the Lyric Overlay
//! for 40-85 s per local file before being fixed there.

#[cfg(target_os = "linux")]
mod mpris;
#[cfg(target_os = "linux")]
mod webview_memory;

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use selecta_core::analysis::{analyze_pcm, Analysis};
use selecta_core::compose;
use selecta_core::decode::{decode_mono, to_analysis_rate};
use selecta_core::edit;
use selecta_core::intent;
use selecta_core::jobs::{GroupProgress, Priority, Scheduler};
use selecta_core::library::{HotCue, Library, ScanReport, SetSummary, TrackSummary};
use selecta_core::llm::{self, AiConfig, AiStatus};
use selecta_core::lyrics;
use selecta_core::planner::{self, SetPlan};
use selecta_core::record;
use selecta_core::request;
use selecta_core::spotify::{self, PlaylistExport, PlaylistImport, Spotify, SpotifyPlaylist, SpotifyStatus};
use selecta_core::stems::{self, Separator, StemPaths, StemQueue, StemsStatus};
use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager, State};

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
struct Settings {
    music_dirs: Vec<String>,
    #[serde(default)]
    ai: AiConfig,
    /// Separate vocal stems in the background once the stem engine is installed.
    #[serde(default = "yes")]
    stems: bool,
    /// Tempo changes keep the key, and sets may shift keys to mix harmonically.
    #[serde(default = "yes")]
    keylock: bool,
    /// How late the speakers are behind the audio clock (ms), calibrated by
    /// the user. None: use the detected output's typical delay.
    #[serde(default)]
    output_delay_ms: Option<f64>,
    /// Look up synced lyrics on lrclib.net for the stage view (sends the
    /// track's artist, title, album and length). Off until the user opts in.
    #[serde(default)]
    lyrics_online: bool,
    /// Look up songs' own covers in Apple's iTunes search (sends artist and
    /// title). Off until the user opts in: until then, the pictures in the files.
    #[serde(default)]
    covers_online: bool,
    /// The user's own Spotify app (developer.spotify.com). Empty: no Spotify.
    #[serde(default)]
    spotify_client_id: String,
    /// The first-run setup has been finished or skipped.
    #[serde(default)]
    setup_done: bool,
    /// Ask GitHub once a day whether a newer Selecta is out. Off until the user opts in.
    #[serde(default)]
    check_updates: bool,
}

/// The audio output the desktop is using, and how late it typically is.
#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
struct AudioOutput {
    name: String,
    description: String,
    bluetooth: bool,
    codec: Option<String>,
    /// Typical delay of this output on top of the engine's own (ms).
    suggested_delay_ms: f64,
}

/// Bluetooth audio is 100-300 ms late (codec buffering), and neither WebKit
/// nor PipeWire's pulse layer report it: WebKit says 3 ms, `pactl` says 0.
/// Measured as a ~1/6 bar gap between what the decks showed and what a user
/// heard on an SBC speaker. The codec's typical delay is the starting point;
/// the sync test in Settings calibrates the rest.
fn detect_output() -> AudioOutput {
    let run = |args: &[&str]| {
        std::process::Command::new("pactl")
            .args(args)
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
    };
    let Some(name) = run(&["get-default-sink"]).map(|s| s.trim().to_string()) else { return AudioOutput::default() };
    let sinks = run(&["list", "sinks"]).unwrap_or_default();
    let block = sinks.split("Sink #").find(|b| b.contains(&format!("Name: {name}"))).unwrap_or("");
    let prop = |key: &str| {
        block.lines().find_map(|l| {
            let l = l.trim();
            l.strip_prefix(key).and_then(|r| r.trim_start().strip_prefix('=')).map(|v| v.trim().trim_matches('"').to_string())
        })
    };
    let bluetooth = name.starts_with("bluez") || prop("device.api").as_deref() == Some("bluez5");
    let codec = prop("api.bluez5.codec");
    let suggested_delay_ms = if !bluetooth {
        0.0
    } else {
        match codec.as_deref() {
            Some("aptx_ll" | "aptx_ll_duplex" | "faststream") => 70.0,
            Some("lc3" | "opus_05" | "opus_g") => 130.0,
            Some("aptx" | "aptx_hd") => 180.0,
            Some("aac") => 250.0,
            Some("ldac") => 280.0,
            _ => 220.0, // SBC and unknown
        }
    };
    AudioOutput { description: prop("device.description").unwrap_or_else(|| name.clone()), name, bluetooth, codec, suggested_delay_ms }
}

/// Synced lyrics for a track, for the stage view: from the library's cache,
/// or (if the user turned it on) looked up on lrclib.net and cached. None
/// when there are none, or lookups are off.
#[tauri::command(async)]
async fn track_lyrics(app: State<'_, App>, id: String) -> Res<Option<Vec<lyrics::LyricLine>>> {
    let lib = app.lib.clone();
    let online = app.settings.lock().unwrap().lyrics_online;
    blocking(move || {
        if let Some(lrc) = lib.lyrics(&id).map_err(err)? {
            return Ok((!lrc.is_empty()).then(|| lyrics::parse_lrc(&lrc)));
        }
        if !online {
            return Ok(None);
        }
        let Some((artist, title, album, duration)) = lib.track_tags(&id).map_err(err)? else { return Ok(None) };
        // A network failure isn't cached: the next play asks again.
        let lrc = lyrics::fetch(&lyrics::Query { artist: &artist, title: &title, album: &album, duration })?.unwrap_or_default();
        lib.set_lyrics(&id, &lrc).map_err(err)?;
        Ok((!lrc.is_empty()).then(|| lyrics::parse_lrc(&lrc)))
    })
    .await
}

/// Hot cues you set on a track.
#[tauri::command(async)]
async fn cues_get(app: State<'_, App>, id: String) -> Res<Vec<HotCue>> {
    let lib = app.lib.clone();
    blocking(move || lib.hot_cues(&id).map_err(err)).await
}

#[tauri::command(async)]
async fn cues_set(app: State<'_, App>, id: String, cues: Vec<HotCue>) -> Res<()> {
    let lib = app.lib.clone();
    blocking(move || lib.set_hot_cues(&id, &cues).map_err(err)).await
}

/// The recording in progress (the master mix streaming to a WAV), and its set title.
#[derive(Default)]
struct Recorder(Arc<Mutex<Option<(record::WavWriter, String)>>>, Arc<Mutex<Option<Recorded>>>);

/// The last finished recording, for its MP3.
struct Recorded {
    wav: std::path::PathBuf,
    title: String,
    entries: Vec<record::TracklistEntry>,
    seconds: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RecordingDone {
    wav: String,
    tracklist: String,
    seconds: f64,
}

/// Start recording into `<Music>/Selecta Recordings/`: returns the WAV path.
#[tauri::command(async)]
async fn record_start(handle: tauri::AppHandle, rec: State<'_, Recorder>, title: String, when: String, rate: u32) -> Res<String> {
    let dir =
        handle.path().audio_dir().or_else(|_| handle.path().home_dir().map(|h| h.join("Music"))).map_err(err)?.join(record::RECORDINGS_DIR);
    let path = dir.join(format!("{}.wav", record::file_stem(&title, &when)));
    let slot = rec.0.clone();
    blocking(move || {
        record::clear_leftovers(&dir);
        let w = record::WavWriter::create(&path, rate, 2).map_err(err)?;
        *slot.lock().unwrap() = Some((w, title));
        Ok(path.to_string_lossy().into_owned())
    })
    .await
}

/// Append interleaved 16-bit stereo PCM, sent as a raw IPC body (no JSON/base64).
#[tauri::command(async)]
async fn record_chunk(rec: State<'_, Recorder>, request: tauri::ipc::Request<'_>) -> Res<()> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("expected raw PCM".into()) };
    let bytes = bytes.clone();
    let slot = rec.0.clone();
    blocking(move || {
        if let Some((w, _)) = slot.lock().unwrap().as_mut() {
            w.append_bytes(&bytes).map_err(err)?;
        }
        Ok(())
    })
    .await
}

/// Finish the WAV and write the tracklist next to it (.cue and .txt).
#[tauri::command(async)]
async fn record_stop(rec: State<'_, Recorder>, entries: Vec<record::TracklistEntry>) -> Res<RecordingDone> {
    let (slot, last) = (rec.0.clone(), rec.1.clone());
    blocking(move || {
        let (w, title) = slot.lock().unwrap().take().ok_or("not recording")?;
        let seconds = w.seconds();
        let wav = w.finish().map_err(err)?;
        let txt = wav.with_extension("txt");
        std::fs::write(&txt, record::tracklist_text(&title, &entries)).map_err(err)?;
        std::fs::write(wav.with_extension("cue"), record::cue_sheet(&wav, &title, &entries)).map_err(err)?;
        let done = RecordingDone { wav: wav.to_string_lossy().into_owned(), tracklist: txt.to_string_lossy().into_owned(), seconds };
        *last.lock().unwrap() = Some(Recorded { wav, title, entries, seconds });
        Ok(done)
    })
    .await
}

/// The cover drawn for the recording just finished (a JPEG, sent as raw bytes),
/// kept next to the WAV. Asked for before the MP3, which carries it.
#[tauri::command(async)]
async fn record_cover(rec: State<'_, Recorder>, request: tauri::ipc::Request<'_>) -> Res<()> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("expected a JPEG".into()) };
    let (bytes, last) = (bytes.clone(), rec.1.clone());
    blocking(move || {
        let wav = last.lock().unwrap().as_ref().map(|r| r.wav.clone()).ok_or("nothing recorded")?;
        std::fs::write(wav.with_extension("jpg"), bytes).map_err(err)
    })
    .await
}

/// The recording just finished as an MP3 with a chapter per song (about a
/// minute for an hour's set, so it is its own step): returns its path.
#[tauri::command(async)]
async fn record_mp3(rec: State<'_, Recorder>) -> Res<String> {
    let last = rec.1.clone();
    blocking(move || {
        let r = last.lock().unwrap().take().ok_or("nothing recorded")?;
        record::mp3(&r.wav, &r.title, &r.entries, r.seconds).map(|p| p.to_string_lossy().into_owned())
    })
    .await
}

#[tauri::command(async)]
async fn audio_output() -> Res<AudioOutput> {
    Ok(tauri::async_runtime::spawn_blocking(detect_output).await.unwrap_or_default())
}

fn yes() -> bool {
    true
}

/// (done, total) for library tagging, shown alongside scheduler groups.
#[derive(Default)]
struct TagProgress {
    done: AtomicU64,
    total: AtomicU64,
}

struct App {
    tagging: Arc<TagProgress>,
    lib: Arc<Library>,
    jobs: Arc<Scheduler>,
    settings: Mutex<Settings>,
    settings_path: PathBuf,
    stems: Arc<StemQueue>,
    stem_paths: StemPaths,
    covers: Arc<CoverQueue>,
}

/// Songs whose own cover is still to be looked up, the last shown first.
#[derive(Default)]
struct CoverQueue {
    wanted: Mutex<Vec<String>>,
}

type Res<T> = Result<T, String>;
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Res<T> + Send + 'static) -> Res<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(err)?
}

fn analyse_file(path: &std::path::Path, bpm_hint: Option<(f64, f64)>) -> Res<Analysis> {
    let pcm = to_analysis_rate(decode_mono(path).map_err(err)?);
    Ok(analyze_pcm(&pcm, bpm_hint))
}

#[tauri::command(async)]
async fn settings_get(app: State<'_, App>) -> Res<Settings> {
    Ok(app.settings.lock().unwrap().clone())
}

#[tauri::command(async)]
async fn settings_set(handle: tauri::AppHandle, app: State<'_, App>, settings: Settings) -> Res<()> {
    std::fs::write(&app.settings_path, serde_json::to_vec_pretty(&settings).map_err(err)?).map_err(err)?;
    allow_dirs(&handle, &settings.music_dirs);
    *app.settings.lock().unwrap() = settings;
    Ok(())
}

#[tauri::command(async)]
async fn library_tracks(app: State<'_, App>) -> Res<Vec<TrackSummary>> {
    let lib = app.lib.clone();
    blocking(move || lib.tracks().map_err(err)).await
}

/// Scan the music folders, then queue analysis of anything new or stale as
/// background (`Idle`) work. Returns as soon as the scan itself is done.
#[tauri::command(async)]
async fn library_scan(app: State<'_, App>) -> Res<ScanReport> {
    let dirs: Vec<PathBuf> = app.settings.lock().unwrap().music_dirs.iter().map(PathBuf::from).collect();
    let (lib, jobs) = (app.lib.clone(), app.jobs.clone());
    let ai = app.settings.lock().unwrap().ai.clone();
    let tagging = app.tagging.clone();
    let want_stems = app.settings.lock().unwrap().stems && app.stem_paths.installed();
    let (stem_queue, stem_paths) = (app.stems.clone(), app.stem_paths.clone());
    blocking(move || {
        let rep = lib.scan(&dirs).map_err(err)?;
        if ai.tag_library && llm::status(&ai).available {
            queue_tagging(&lib, &jobs, &ai, &tagging);
        }
        if want_stems {
            if let Ok(todo) = stem_work(&lib, &stem_paths) {
                stem_queue.push(todo, false);
                drain_stems(&lib, &jobs, &stem_queue, &stem_paths);
            }
        }
        for (id, path, hint) in lib.needs_analysis().map_err(err)? {
            let lib = lib.clone();
            jobs.submit(&format!("analyse:{id}"), "analysis", Priority::Idle, move |cancel| {
                if cancel.is_cancelled() {
                    return;
                }
                match analyse_file(&path, hint) {
                    Ok(a) => {
                        let _ = lib.save_analysis(&id, &a);
                    }
                    Err(e) => {
                        let _ = lib.save_analysis_error(&id, &e);
                    }
                }
            });
        }
        Ok(rep)
    })
    .await
}

/// Analysis for one track, computing it right now if missing: the user just
/// put this track on a deck and is waiting for its grid.
#[tauri::command(async)]
async fn track_analysis(app: State<'_, App>, id: String) -> Res<Analysis> {
    let lib = app.lib.clone();
    blocking(move || {
        if let Some(a) = lib.analysis(&id).map_err(err)? {
            return Ok(a);
        }
        let path = lib.path_of(&id).map_err(err)?.ok_or("unknown track")?;
        let a = analyse_file(&path, None)?;
        lib.save_analysis(&id, &a).map_err(err)?;
        Ok(a)
    })
    .await
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PlanOptions {
    duration_min: Option<f64>,
    chaos: Option<f64>,
    seed: Option<u64>,
    /// Style switches from the set builder; they override what the prompt implies.
    rapid: Option<bool>,
    mashups: Option<bool>,
    /// Plan by rules only, even with AI on (autoplay tests, offline use).
    #[serde(default)]
    no_ai: bool,
    /// The instant rules draft played while Claude plans: rules only, and not
    /// saved to the recent sets (the curated plan is).
    #[serde(default)]
    draft: bool,
    smooth: Option<bool>,
    turntablism: Option<bool>,
    /// The kind of DJ mixing it (`styles.rs`).
    style: Option<String>,
    /// Build the set from these tracks only, all of them (an imported playlist).
    only: Option<Vec<String>>,
}

impl PlanOptions {
    fn apply_style(&self, it: &mut intent::Intent) {
        // First: the switches and the knob are set by hand for more than a style knows.
        if let Some(s) = &self.style {
            selecta_core::styles::apply(it, s);
        }
        if let Some(r) = self.rapid {
            it.rapid = r;
        }
        if let Some(m) = self.mashups {
            it.mashups = if m { 0.95 } else { it.mashups.min(0.2) };
        }
        if let Some(s) = self.smooth {
            it.smooth = s;
            if s && self.chaos.is_none() {
                it.chaos = it.chaos.min(0.35);
            }
        }
        if let Some(t) = self.turntablism {
            it.turntablism = t;
        }
        if let Some(c) = self.chaos {
            it.chaos = c.clamp(0.0, 1.0);
        }
    }
}

/// Prompt -> saved set plan. Runs through the scheduler at `Now` priority
/// (pillar 2), and only over tracks already analysed; anything still in the
/// analysis queue is mentioned in the plan's notes rather than waited on.
/// Prompt -> saved set plan. Runs through the scheduler at `Now` priority
/// (pillar 2), only over analysed tracks. With AI on, Claude refines the
/// intent and curates a shortlist first; any AI failure is a note on the plan,
/// never a failed set. Progress lines go to the UI as `plan-progress` events.
#[tauri::command(async)]
async fn plan_set(handle: tauri::AppHandle, app: State<'_, App>, prompt: String, options: Option<PlanOptions>) -> Res<SetPlan> {
    let (lib, jobs) = (app.lib.clone(), app.jobs.clone());
    let ai = app.settings.lock().unwrap().ai.clone();
    let keylock = app.settings.lock().unwrap().keylock;
    let o = options.unwrap_or_default();
    let rx = jobs
        .run_now(&format!("plan:{prompt}:{:?}:{}", o.seed, o.draft || o.no_ai), move |_| -> Res<SetPlan> {
            let quiet = o.draft; // the draft's steps would interleave with Claude's
            let say = |m: &str| {
                if !quiet {
                    let _ = handle.emit("plan-progress", m.to_string());
                }
            };
            say("Reading the prompt");
            let mut cands = lib.candidates().map_err(err)?;
            let mut it = request::read(&prompt, &cands);
            if let Some(d) = o.duration_min.filter(|d| *d > 0.0) {
                it.duration_min = d;
                it.duration_explicit = true;
            }
            o.apply_style(&mut it);
            let mut ai_notes = vec![];
            let ai_on = llm::status(&ai).available && !o.no_ai && !o.draft;
            let seed = o.seed.unwrap_or_else(|| {
                std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos() as u64).unwrap_or(1)
            });
            // (Songs being read again by a newer analyser can be played meanwhile.)
            let ready: std::collections::HashSet<&str> = cands.iter().map(|c| c.track.id.as_str()).collect();
            let mut pending = lib.needs_analysis().map_err(err)?.iter().filter(|x| !ready.contains(x.0.as_str())).count();
            if let Some(only) = &o.only {
                cands.retain(|c| only.contains(&c.track.id));
                pending = only.len() - cands.len();
                if !it.duration_explicit {
                    let each = if it.rapid { 60.0 } else { 110.0 };
                    it.duration_min = (cands.len() as f64 * each / 60.0).clamp(5.0, 120.0).round();
                }
            }
            let mut plan = compose::build_set(
                &mut it,
                &cands,
                &ai,
                ai_on,
                seed,
                keylock,
                o.only.is_some(),
                lib.recent_orders(6).map_err(err)?,
                &|it| o.apply_style(it),
                &say,
                &mut ai_notes,
            )?;
            plan.notes.extend(ai_notes);
            if pending > 0 {
                plan.notes.push(format!("{pending} tracks are still being analysed and weren't considered yet."));
            }
            if !o.draft {
                lib.save_set(&plan).map_err(err)?;
            }
            Ok(plan)
        })
        .ok_or("Already planning that set.")?;
    blocking(move || rx.recv().map_err(|_| "planning was cancelled".to_string())?).await
}

/// Re-script the rest of a set after a locked-in track (see `planner::rescript`).
#[tauri::command(async)]
async fn plan_splice(
    app: State<'_, App>,
    intent: intent::Intent,
    from: planner::SetTrack,
    rest: Vec<String>,
) -> Res<Vec<planner::SetTrack>> {
    let lib = app.lib.clone();
    let keylock = app.settings.lock().unwrap().keylock;
    blocking(move || {
        let cands = lib.candidates().map_err(err)?;
        planner::rescript(&intent, &cands, &from, &rest, 0x5e1ec7a, keylock)
    })
    .await
}

/// A set changed by hand (see `edit::apply`). `locked`: how many songs from the start can't
/// change any more. `save`: keep it as the saved set (not while it plays: the cues in it move).
#[tauri::command(async)]
async fn plan_edit(app: State<'_, App>, plan: SetPlan, edit: edit::SetEdit, locked: u32, save: bool) -> Res<SetPlan> {
    let lib = app.lib.clone();
    let keylock = app.settings.lock().unwrap().keylock;
    blocking(move || {
        let out = edit::apply(&plan, &lib.candidates().map_err(err)?, &edit, locked as usize, keylock)?;
        if save {
            lib.save_set(&out).map_err(err)?;
        }
        Ok(out)
    })
    .await
}

/// The hand-overs that work into the song at `at`.
#[tauri::command(async)]
async fn plan_ways(app: State<'_, App>, plan: SetPlan, at: u32) -> Res<Vec<String>> {
    let lib = app.lib.clone();
    let keylock = app.settings.lock().unwrap().keylock;
    blocking(move || Ok(edit::ways(&plan, &lib.candidates().map_err(err)?, at as usize, keylock))).await
}

/// Songs that could play instead of the one at `at`.
#[tauri::command(async)]
async fn plan_swaps(app: State<'_, App>, plan: SetPlan, at: u32, only: Option<Vec<String>>) -> Res<Vec<edit::Swap>> {
    let lib = app.lib.clone();
    let keylock = app.settings.lock().unwrap().keylock;
    blocking(move || {
        let mut cands = lib.candidates().map_err(err)?;
        if let Some(only) = only {
            cands.retain(|c| only.contains(&c.track.id) || plan.tracks.iter().any(|t| t.id == c.track.id));
        }
        Ok(edit::swaps(&plan, &cands, at as usize, 5, keylock))
    })
    .await
}

/// Keep a set as it is now (an edit taken back).
#[tauri::command(async)]
async fn set_save(app: State<'_, App>, plan: SetPlan) -> Res<()> {
    let lib = app.lib.clone();
    blocking(move || lib.save_set(&plan).map_err(err)).await
}

/// A favourite (1), never in a set (-1), or neither (0).
#[tauri::command(async)]
async fn track_taste(app: State<'_, App>, id: String, taste: i32) -> Res<()> {
    let lib = app.lib.clone();
    blocking(move || lib.set_taste(&id, taste).map_err(err)).await
}

/// More songs for a set that is about to run out (see `planner::carry_on`). By rules: it
/// has to be there in time, and a set left on all night shouldn't use up anyone's AI.
#[tauri::command(async)]
async fn plan_more(
    app: State<'_, App>,
    intent: intent::Intent,
    from: planner::SetTrack,
    played: Vec<String>,
    only: Option<Vec<String>>,
) -> Res<Vec<planner::SetTrack>> {
    let lib = app.lib.clone();
    let keylock = app.settings.lock().unwrap().keylock;
    blocking(move || {
        let mut cands = lib.candidates().map_err(err)?;
        if let Some(only) = only {
            cands.retain(|c| only.contains(&c.track.id));
        }
        let seed = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(1, |d| d.as_nanos() as u64);
        planner::carry_on(&intent, &cands, &from, &played, seed, keylock)
    })
    .await
}

/// The Spotify account, if any (see `selecta_core::spotify`).
struct Account(Arc<Spotify>);

#[tauri::command(async)]
async fn spotify_status(app: State<'_, App>, sp: State<'_, Account>) -> Res<SpotifyStatus> {
    let (id, sp) = (app.settings.lock().unwrap().spotify_client_id.clone(), sp.0.clone());
    blocking(move || Ok(sp.status(&id))).await
}

/// Sign in through the user's browser; returns when they're done there (or
/// cancel). The page's address also goes to the UI, for when no browser opens.
#[tauri::command(async)]
async fn spotify_connect(handle: tauri::AppHandle, app: State<'_, App>, sp: State<'_, Account>) -> Res<()> {
    let (id, sp) = (app.settings.lock().unwrap().spotify_client_id.clone(), sp.0.clone());
    blocking(move || {
        sp.sign_in(&id, &|url| {
            let _ = handle.emit("spotify-sign-in", url.to_string());
            let _ = open::that_detached(url);
        })
    })
    .await
}

#[tauri::command(async)]
async fn spotify_cancel(sp: State<'_, Account>) -> Res<()> {
    sp.0.cancel_login();
    Ok(())
}

#[tauri::command(async)]
async fn spotify_disconnect(sp: State<'_, Account>) -> Res<()> {
    let sp = sp.0.clone();
    blocking(move || sp.disconnect()).await
}

#[tauri::command(async)]
async fn spotify_playlists(sp: State<'_, Account>) -> Res<Vec<SpotifyPlaylist>> {
    let sp = sp.0.clone();
    blocking(move || sp.playlists()).await
}

/// A playlist's songs: which are in the library, and where to get the others.
#[tauri::command(async)]
async fn spotify_import(app: State<'_, App>, sp: State<'_, Account>, id: String) -> Res<PlaylistImport> {
    let (lib, sp) = (app.lib.clone(), sp.0.clone());
    blocking(move || sp.import(&id, &lib.tracks().map_err(err)?)).await
}

/// Save tracks (a set, in order) as a new private playlist.
#[tauri::command(async)]
async fn spotify_export(app: State<'_, App>, sp: State<'_, Account>, name: String, ids: Vec<String>) -> Res<PlaylistExport> {
    let (lib, sp) = (app.lib.clone(), sp.0.clone());
    blocking(move || {
        let tracks: std::collections::HashMap<_, _> = lib.tracks().map_err(err)?.into_iter().map(|t| (t.id.clone(), t)).collect();
        let set: Vec<_> = ids.iter().filter_map(|id| tracks.get(id)).map(|t| (t.artist.clone(), t.title.clone(), t.duration)).collect();
        sp.export(&name, &set)
    })
    .await
}

/// Model servers running on this machine (Ollama, LM Studio, llama.cpp...), with their models.
#[tauri::command(async)]
async fn local_ai_detect() -> Res<Vec<llm::LocalServer>> {
    blocking(|| Ok(llm::detect_local())).await
}

/// The models a local (or user-given) server offers.
#[tauri::command(async)]
async fn local_ai_models(base_url: String) -> Res<Vec<String>> {
    blocking(move || llm::local_models(&base_url, Duration::from_secs(3))).await
}

/// Whether a newer Selecta has been published (asked only when the user wants it).
#[tauri::command(async)]
async fn update_check(handle: tauri::AppHandle) -> Res<selecta_core::update::UpdateInfo> {
    let current = handle.package_info().version.to_string();
    blocking(move || selecta_core::update::check(&current)).await
}

/// Copy songs bought for a playlist from Downloads into the first music folder.
#[tauri::command(async)]
async fn downloads_pick_up(
    handle: tauri::AppHandle,
    app: State<'_, App>,
    wanted: Vec<selecta_core::downloads::WantedSong>,
) -> Res<Vec<selecta_core::downloads::PickedUp>> {
    let downloads = handle.path().download_dir().map_err(err)?;
    let music = app.settings.lock().unwrap().music_dirs.first().cloned().ok_or("Add a music folder first.")?;
    blocking(move || selecta_core::downloads::pick_up(&downloads, std::path::Path::new(&music), &wanted)).await
}

/// Open one of our own links (a shop, Spotify) in the browser.
#[tauri::command(async)]
async fn open_link(url: String) -> Res<()> {
    if !spotify::may_open(&url) {
        return Err("Selecta doesn't open that address.".into());
    }
    open::that_detached(&url).map_err(err)
}

/// Tag every untagged track with the AI, 60 per call, one call at a time.
/// One sequential job rather than one job per batch: the scheduler runs a
/// worker per core, and eleven Claude processes at once helps nobody.
fn queue_tagging(lib: &Arc<Library>, jobs: &Arc<Scheduler>, ai: &AiConfig, progress: &Arc<TagProgress>) {
    let Ok(todo) = lib.untagged() else { return };
    if todo.is_empty() {
        return;
    }
    let (lib, ai, progress) = (lib.clone(), ai.clone(), progress.clone());
    progress.done.store(0, Ordering::Relaxed);
    progress.total.store(todo.len() as u64, Ordering::Relaxed);
    jobs.submit("ai-tag-library", "tagging", Priority::Idle, move |cancel| {
        for batch in todo.chunks(60) {
            if cancel.is_cancelled() {
                break;
            }
            match llm::tag_tracks(&ai, batch) {
                Ok(tags) => {
                    for (id, t) in tags {
                        let _ = lib.save_tags(&id, &t);
                    }
                }
                Err(_) => break, // signed out / offline: stop, retry on the next scan
            }
            progress.done.fetch_add(batch.len() as u64, Ordering::Relaxed);
        }
        progress.total.store(0, Ordering::Relaxed);
    });
}

#[tauri::command(async)]
async fn library_tag(app: State<'_, App>) -> Res<u64> {
    let ai = app.settings.lock().unwrap().ai.clone();
    let st = llm::status(&ai);
    if !st.available {
        return Err(st.detail);
    }
    queue_tagging(&app.lib, &app.jobs, &ai, &app.tagging);
    Ok(app.tagging.total.load(Ordering::Relaxed))
}

#[tauri::command(async)]
async fn ai_status(app: State<'_, App>) -> Res<AiStatus> {
    Ok(llm::status(&app.settings.lock().unwrap().ai))
}

/// One tiny round trip to prove the CLI works: signed in, model reachable.
#[tauri::command(async)]
async fn ai_test(app: State<'_, App>) -> Res<String> {
    let ai = app.settings.lock().unwrap().ai.clone();
    blocking(move || {
        let t = std::time::Instant::now();
        let reply =
            llm::ask(&ai, "Reply with ONLY this JSON: {\"ok\": true, \"hype\": \"<a 3-word DJ hype line>\"}", Duration::from_secs(90))?;
        let v = llm::parse_json(&reply).ok_or("the reply wasn't JSON")?;
        Ok(format!("{} answered in {:.1}s: \"{}\"", ai.model, t.elapsed().as_secs_f64(), v["hype"].as_str().unwrap_or("ok")))
    })
    .await
}

/// Tracks to separate: those with no stems, then those separated before
/// drum stems were kept (their vocals keep working meanwhile).
fn stem_work(lib: &Library, paths: &StemPaths) -> selecta_core::Result<Vec<(String, PathBuf)>> {
    let mut todo = lib.needs_stems()?;
    todo.extend(lib.separated()?.into_iter().filter(|(id, _)| !paths.drums_file(id).exists()));
    Ok(todo)
}

/// Run the stem worker until the queue is empty. One worker for the whole
/// app (it owns the GPU); a second call while it runs is a no-op, and the
/// running loop picks up whatever was queued meanwhile.
fn drain_stems(lib: &Arc<Library>, jobs: &Arc<Scheduler>, q: &Arc<StemQueue>, paths: &StemPaths) {
    if !paths.installed() || q.running.swap(true, Ordering::SeqCst) {
        return;
    }
    let (lib, q, paths) = (lib.clone(), q.clone(), paths.clone());
    jobs.submit("stems-worker", "stems", Priority::Idle, move |cancel| {
        let mut sep: Option<Separator> = None;
        loop {
            while !q.is_empty() {
                if cancel.is_cancelled() {
                    break;
                }
                // Load the model before taking a track: a set asking for its
                // stems while it loads (~15 s) then goes first, instead of the
                // library track that happened to be at the front at start-up.
                if sep.is_none() {
                    match Separator::spawn(&paths) {
                        Ok(s) => {
                            *q.device.lock().unwrap() = Some(s.device.clone());
                            sep = Some(s);
                        }
                        Err(e) => {
                            *q.detail.lock().unwrap() = e;
                            q.clear();
                            break;
                        }
                    }
                }
                let Some((id, path)) = q.pop() else { break };
                let out = paths.vocals_file(&id);
                let res = sep.as_mut().unwrap().vocals(&id, &path, &out, &paths.drums_file(&id));
                if let Some(s) = &sep {
                    *q.device.lock().unwrap() = Some(s.device.clone());
                }
                match res {
                    Ok(env) => {
                        let _ = lib.save_stems(&id, &out, &env);
                    }
                    Err(e) => {
                        let _ = lib.save_stems_error(&id, &e);
                        if e.contains("exited") {
                            sep = None; // respawn for the next track
                        }
                    }
                }
                q.done.fetch_add(1, Ordering::Relaxed);
            }
            q.running.store(false, Ordering::SeqCst);
            // Something queued between the last pop and the flag? Take it, unless another drain did.
            if cancel.is_cancelled() || q.is_empty() || q.running.swap(true, Ordering::SeqCst) {
                break;
            }
        }
        if q.is_empty() {
            q.done.store(0, Ordering::Relaxed);
            q.total.store(0, Ordering::Relaxed);
        }
    });
}

#[tauri::command(async)]
async fn stems_status(app: State<'_, App>) -> Res<StemsStatus> {
    Ok(app.stems.status(&app.stem_paths))
}

/// Install the stem engine in the background; progress shows in `stems_status`.
#[tauri::command(async)]
async fn stems_install(app: State<'_, App>) -> Res<()> {
    if app.stems.installing.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    let (q, paths, lib, jobs) = (app.stems.clone(), app.stem_paths.clone(), app.lib.clone(), app.jobs.clone());
    let enabled = app.settings.lock().unwrap().stems;
    std::thread::spawn(move || {
        let mut log = |m: &str| *q.detail.lock().unwrap() = m.to_string();
        let res = stems::install(&paths, &mut log);
        if let Err(e) = &res {
            *q.detail.lock().unwrap() = format!("Install failed: {e}");
        }
        q.installing.store(false, Ordering::SeqCst);
        if res.is_ok() && enabled {
            if let Ok(todo) = stem_work(&lib, &paths) {
                q.push(todo, false);
                drain_stems(&lib, &jobs, &q, &paths);
            }
        }
    });
    Ok(())
}

/// Separate these tracks next (the set that's about to play).
#[tauri::command(async)]
async fn stems_prioritise(app: State<'_, App>, ids: Vec<String>) -> Res<()> {
    if !app.stem_paths.installed() || !app.settings.lock().unwrap().stems {
        return Ok(());
    }
    let (lib, jobs, q, paths) = (app.lib.clone(), app.jobs.clone(), app.stems.clone(), app.stem_paths.clone());
    blocking(move || {
        // In the set's order: its first tracks are needed first (library
        // order queued a set's third track before its opener).
        let mut todo: Vec<_> = stem_work(&lib, &paths).map_err(err)?.into_iter().filter(|(id, _)| ids.contains(id)).collect();
        todo.sort_by_key(|(id, _)| ids.iter().position(|x| x == id));
        q.push(todo, true);
        drain_stems(&lib, &jobs, &q, &paths);
        Ok(())
    })
    .await
}

/// Path of a track's drum stem, if separated (tracks separated before drum
/// stems were kept have none until the background pass reaches them).
#[tauri::command(async)]
async fn track_drums(app: State<'_, App>, id: String) -> Res<Option<String>> {
    let (lib, paths) = (app.lib.clone(), app.stem_paths.clone());
    blocking(move || {
        // Only next to a current vocal stem: a stale drum file from an older edit of the song doesn't count.
        let current = lib.vocals_path(&id).map_err(err)?.is_some();
        let p = paths.drums_file(&id);
        Ok((current && p.exists()).then(|| p.to_string_lossy().to_string()))
    })
    .await
}

/// Look up the wanted covers, one question at a time. Each found one is
/// announced ("cover", the track's id), so what shows it can swap it in.
fn drain_covers(handle: &tauri::AppHandle, app: &App, dir: std::path::PathBuf) {
    let (lib, q, handle) = (app.lib.clone(), app.covers.clone(), handle.clone());
    app.jobs.submit("covers-online", "covers", Priority::Idle, move |cancel| {
        while !cancel.is_cancelled() {
            let Some(id) = q.wanted.lock().unwrap().pop() else { return };
            let Ok(Some((artist, title, _, seconds))) = lib.track_tags(&id) else { continue };
            let to = selecta_core::art::web_path(&dir, &artist, &title);
            if !to.exists() {
                match selecta_core::art::look_up(&artist, &title, seconds) {
                    // (An empty file: asked, and no store has it.)
                    Ok(jpeg) => drop(std::fs::write(&to, jpeg.unwrap_or_default())),
                    Err(e) => {
                        // Offline, or asked too fast: leave the rest for the next time they show.
                        eprintln!("covers: {e}");
                        q.wanted.lock().unwrap().clear();
                        return;
                    }
                }
            }
            if std::fs::metadata(&to).is_ok_and(|m| m.len() > 0) {
                let _ = handle.emit("cover", id);
            }
        }
    });
}

/// A track's cover as JPEG bytes; empty when it has none.
#[tauri::command(async)]
async fn track_cover(handle: tauri::AppHandle, app: State<'_, App>, id: String) -> Res<tauri::ipc::Response> {
    let lib = app.lib.clone();
    let dir = handle.path().app_cache_dir().map_err(err)?.join("covers");
    if let Some((artist, title, ..)) = lib.track_tags(&id).map_err(err)? {
        let own = selecta_core::art::web_path(&dir, &artist, &title);
        match std::fs::read(&own) {
            Ok(jpeg) if !jpeg.is_empty() => return Ok(tauri::ipc::Response::new(jpeg)),
            Ok(_) => {}
            Err(_) if app.settings.lock().unwrap().covers_online => {
                std::fs::create_dir_all(&dir).map_err(err)?;
                {
                    let mut wanted = app.covers.wanted.lock().unwrap();
                    wanted.retain(|w| *w != id);
                    wanted.push(id.clone());
                }
                drain_covers(&handle, &app, dir.clone());
            }
            Err(_) => {}
        }
    }
    blocking(move || {
        let Some(path) = lib.path_of(&id).map_err(err)? else { return Ok(vec![]) };
        let cover = selecta_core::art::cover(&path, &id, &dir).map_err(err)?;
        cover.map_or(Ok(vec![]), |c| std::fs::read(c).map_err(err))
    })
    .await
    .map(tauri::ipc::Response::new)
}

/// Path of a track's vocal stem, if separated.
#[tauri::command(async)]
async fn track_vocals(app: State<'_, App>, id: String) -> Res<Option<String>> {
    let lib = app.lib.clone();
    blocking(move || Ok(lib.vocals_path(&id).map_err(err)?.filter(|p| p.exists()).map(|p| p.to_string_lossy().to_string()))).await
}

/// What the listener hears now, for the Lyric Overlay and desktop media
/// controls (MPRIS on Linux; a no-op elsewhere for now).
#[derive(Default)]
struct NowPlayingBus {
    #[cfg(target_os = "linux")]
    mpris: tokio::sync::OnceCell<Option<mpris::Mpris>>,
}

#[cfg(target_os = "linux")]
#[tauri::command(async)]
async fn now_playing(handle: tauri::AppHandle, bus: State<'_, NowPlayingBus>, np: Option<mpris::NowPlaying>) -> Res<()> {
    let m = bus
        .mpris
        .get_or_init(|| async {
            let on_key: mpris::OnKey = std::sync::Arc::new(move |k: &str| {
                let _ = handle.emit("media-key", k);
            });
            match mpris::Mpris::start(on_key).await {
                Ok(m) => Some(m),
                Err(e) => {
                    eprintln!("MPRIS unavailable ({e}); the Lyric Overlay won't see Selecta");
                    None
                }
            }
        })
        .await;
    if let Some(m) = m {
        m.update(np).await.map_err(err)?;
    }
    Ok(())
}

#[cfg(not(target_os = "linux"))]
#[tauri::command(async)]
async fn now_playing(_np: Option<serde_json::Value>) -> Res<()> {
    Ok(())
}

/// `SELECTA_AUTOPLAY="prompt"` (+ `SELECTA_AUTOPLAY_MIN`, default 5): rescan,
/// plan that set by rules and play it, logging every event, then exit. With
/// the output routed to a null sink and recorded, it's an end-to-end listening
/// test of the real app (webview, GStreamer, everything).
#[tauri::command(async)]
async fn autoplay_config() -> Res<Option<(String, f64, bool, bool, [String; 2])>> {
    Ok(std::env::var("SELECTA_AUTOPLAY").ok().map(|p| {
        let min = std::env::var("SELECTA_AUTOPLAY_MIN").ok().and_then(|m| m.parse().ok()).unwrap_or(5.0);
        // SELECTA_AUTOPLAY_AI=1: the AI builds the set (uses the user's Claude quota).
        // SELECTA_AUTOPLAY_RECORD=1: record it (WAV + tracklist in Music/Selecta Recordings).
        // SELECTA_AUTOPLAY_FROM=switch_up: start at the song before the set's first such move
        // (sung: at the first song a voice lands on, as it was sung).
        // SELECTA_AUTOPLAY_DO="dropNow@20 steer:0.2@40 swap:3@50 takeOut:4@60": press a live control,
        // or change a song of the set, so many seconds in.
        let extra = ["SELECTA_AUTOPLAY_FROM", "SELECTA_AUTOPLAY_DO"].map(|k| std::env::var(k).unwrap_or_default());
        (p, min, std::env::var_os("SELECTA_AUTOPLAY_AI").is_some(), std::env::var_os("SELECTA_AUTOPLAY_RECORD").is_some(), extra)
    }))
}

/// `SELECTA_SELFTEST=1`: the UI runs the audio self-test in this webview and reports back.
#[tauri::command(async)]
async fn self_test_mode() -> Res<bool> {
    Ok(std::env::var_os("SELECTA_SELFTEST").is_some())
}

#[tauri::command(async)]
async fn self_test_log(line: String) -> Res<()> {
    println!("{line}");
    Ok(())
}

#[tauri::command(async)]
async fn self_test_report(handle: tauri::AppHandle, lines: Vec<String>, ok: bool) -> Res<()> {
    for l in &lines {
        println!("{l}");
    }
    println!("{}", if ok { "SELF-TEST PASSED" } else { "SELF-TEST FAILED" });
    handle.exit(if ok { 0 } else { 1 });
    Ok(())
}

#[tauri::command(async)]
async fn sets_list(app: State<'_, App>) -> Res<Vec<SetSummary>> {
    let lib = app.lib.clone();
    blocking(move || lib.sets().map_err(err)).await
}

#[tauri::command(async)]
async fn set_get(app: State<'_, App>, id: String) -> Res<SetPlan> {
    let lib = app.lib.clone();
    blocking(move || lib.set(&id).map_err(err)?.ok_or_else(|| "set not found".to_string())).await
}

#[tauri::command(async)]
async fn set_delete(app: State<'_, App>, id: String) -> Res<()> {
    let lib = app.lib.clone();
    blocking(move || lib.delete_set(&id).map_err(err)).await
}

#[tauri::command(async)]
async fn jobs_progress(app: State<'_, App>) -> Res<Vec<GroupProgress>> {
    let mut groups: Vec<GroupProgress> = app.jobs.progress().into_iter().filter(|g| g.group != "tagging").collect();
    let total = app.tagging.total.load(Ordering::Relaxed);
    if total > 0 {
        groups.push(GroupProgress { group: "tagging".into(), done: app.tagging.done.load(Ordering::Relaxed), total });
    }
    groups.retain(|g| g.group != "stems");
    let st = app.stems.total.load(Ordering::Relaxed);
    if st > 0 {
        groups.push(GroupProgress { group: "stems".into(), done: app.stems.done.load(Ordering::Relaxed), total: st });
    }
    Ok(groups)
}

/// The webview may only read audio from folders the user chose.
fn allow_dirs(handle: &tauri::AppHandle, dirs: &[String]) {
    let scope = handle.asset_protocol_scope();
    for d in dirs {
        let _ = scope.allow_directory(d, true);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "linux")]
    webview_memory::follow_the_computers();
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let data = app.path().app_data_dir()?;
            let conf = app.path().app_config_dir()?;
            std::fs::create_dir_all(&conf)?;
            let settings_path = conf.join("settings.json");
            let settings: Settings =
                std::fs::read(&settings_path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_else(|| Settings {
                    music_dirs: app.path().audio_dir().ok().map(|d| vec![d.to_string_lossy().to_string()]).unwrap_or_default(),
                    ai: AiConfig::default(),
                    stems: true,
                    keylock: true,
                    output_delay_ms: None,
                    lyrics_online: false,
                    spotify_client_id: String::new(),
                    setup_done: false,
                    check_updates: false,
                    covers_online: false,
                });
            allow_dirs(app.handle(), &settings.music_dirs);
            let lib = Arc::new(Library::open(&data.join("library.db")).map_err(|e| e.to_string())?);
            let stem_paths = StemPaths::new(&data);
            let _ = std::fs::create_dir_all(&stem_paths.out);
            let _ = app.asset_protocol_scope().allow_directory(&stem_paths.out, false);
            let workers = std::thread::available_parallelism().map(|n| (n.get() / 2).max(1)).unwrap_or(2);
            app.manage(NowPlayingBus::default());
            app.manage(Recorder::default());
            app.manage(Account(Arc::new(Spotify::new(conf.join("spotify.json")))));
            app.manage(App {
                tagging: Arc::new(TagProgress::default()),
                lib,
                jobs: Scheduler::new(workers),
                settings: Mutex::new(settings),
                settings_path,
                stems: StemQueue::new(),
                stem_paths,
                covers: Arc::default(),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            settings_get,
            settings_set,
            library_tracks,
            library_scan,
            track_analysis,
            track_lyrics,
            jobs_progress,
            plan_set,
            sets_list,
            set_get,
            set_delete,
            set_save,
            plan_edit,
            plan_swaps,
            plan_ways,
            track_taste,
            library_tag,
            ai_status,
            ai_test,
            plan_splice,
            plan_more,
            self_test_mode,
            self_test_report,
            self_test_log,
            autoplay_config,
            audio_output,
            now_playing,
            stems_status,
            stems_install,
            stems_prioritise,
            track_cover,
            track_vocals,
            track_drums,
            record_start,
            record_chunk,
            record_stop,
            record_cover,
            record_mp3,
            cues_get,
            cues_set,
            spotify_status,
            spotify_connect,
            spotify_cancel,
            spotify_disconnect,
            spotify_playlists,
            spotify_import,
            spotify_export,
            open_link,
            local_ai_detect,
            local_ai_models,
            update_check,
            downloads_pick_up
        ])
        .run(tauri::generate_context!())
        .expect("error while running Selecta");
}

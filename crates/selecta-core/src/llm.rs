//! The AI layer: the user's own signed-in Claude Code CLI, run non-interactively,
//! or a model server on the user's own machine (Ollama, LM Studio, llama.cpp,
//! Jan, vLLM, KoboldCpp: anything with an OpenAI-style API).
//!
//! `claude -p` reads the prompt on stdin and prints the reply. It runs in an
//! empty temp directory (so no project CLAUDE.md or files leak into the
//! prompt) with every tool disallowed (we only want text back) and a timeout.
//!
//! The AI is *optional everywhere*: every caller gets `Err` on any failure
//! (not installed, signed out, timeout, unparseable reply) and the rules carry
//! on. Results are data the planner weighs, never commands it obeys: an
//! explicit "DnB" in the prompt stays DnB whatever a model replies.

use std::collections::BTreeMap;
use std::io::Write;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::genres;
use crate::intent::{Energy, Intent};
use crate::planner::Candidate;

#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AiConfig {
    /// "claude", "local" or "off".
    pub provider: String,
    /// Model alias passed to `claude --model` (sonnet | haiku | opus), or the
    /// local server's model name (`qwen3:14b`).
    pub model: String,
    /// A local server's OpenAI-style API root (`http://127.0.0.1:11434/v1`).
    #[serde(default)]
    pub base_url: String,
    /// Executable to run; "claude" resolves on PATH. Tests point this at a fake.
    pub binary: String,
    pub curate: bool,
    pub tag_library: bool,
}

impl Default for AiConfig {
    fn default() -> Self {
        AiConfig {
            provider: "claude".into(),
            model: "opus".into(),
            base_url: String::new(),
            binary: "claude".into(),
            curate: true,
            tag_library: true,
        }
    }
}

#[derive(Serialize, TS, Clone, Debug)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AiStatus {
    pub available: bool,
    pub provider: String,
    pub model: String,
    pub detail: String,
}

const DISALLOWED: &str = "Bash,Edit,Write,Read,WebFetch,WebSearch,Glob,Grep,Task,NotebookEdit";

fn on_path(bin: &str) -> bool {
    if bin.contains('/') {
        return std::path::Path::new(bin).is_file();
    }
    std::env::var_os("PATH").is_some_and(|p| std::env::split_paths(&p).any(|d| d.join(bin).is_file()))
}

pub fn status(cfg: &AiConfig) -> AiStatus {
    if cfg.provider == "local" {
        let (available, detail) = match local_models(&cfg.base_url, Duration::from_millis(800)) {
            Ok(models) if models.contains(&cfg.model) => (true, format!("Using {} on this computer.", cfg.model)),
            Ok(models) if cfg.model.is_empty() => (false, format!("Pick a model ({} installed).", models.len())),
            Ok(_) => (false, format!("{} isn't installed on the local server.", cfg.model)),
            Err(e) => (false, format!("The local server didn't answer ({e}). Is it running?")),
        };
        return AiStatus { available, provider: cfg.provider.clone(), model: cfg.model.clone(), detail };
    }
    let available = cfg.provider == "claude" && on_path(&cfg.binary);
    let detail = if cfg.provider != "claude" {
        "AI is off; sets are planned by rules only.".into()
    } else if available {
        format!("Using your Claude CLI ({}).", cfg.model)
    } else {
        format!("`{}` was not found on PATH. Install Claude Code, or turn AI off.", cfg.binary)
    };
    AiStatus { available, provider: cfg.provider.clone(), model: cfg.model.clone(), detail }
}

/// One prompt in, the model's text out.
pub fn ask(cfg: &AiConfig, prompt: &str, timeout: Duration) -> Result<String, String> {
    if cfg.provider == "local" {
        return ask_local(cfg, prompt, timeout);
    }
    if cfg.provider != "claude" {
        return Err("AI is off".into());
    }
    // A unique directory per call. It used to be named from
    // `Instant::now().elapsed()` (always ~0), so two calls at once (set
    // planning while the library is being tagged) shared one directory, and
    // the first to finish deleted it under the other: a "random" failure.
    static CALLS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = CALLS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("selecta-ai-{}-{n}", std::process::id()));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mut child = Command::new(&cfg.binary)
        .args(["-p", "--model", &cfg.model, "--output-format", "text", "--disallowedTools", DISALLOWED])
        .current_dir(&dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("couldn't start {}: {e}", cfg.binary))?;
    child.stdin.take().expect("piped stdin").write_all(prompt.as_bytes()).map_err(|e| e.to_string())?;
    let started = Instant::now();
    let out = loop {
        match child.try_wait().map_err(|e| e.to_string())? {
            Some(_) => break child.wait_with_output().map_err(|e| e.to_string())?,
            None if started.elapsed() > timeout => {
                let _ = child.kill();
                let _ = std::fs::remove_dir_all(&dir);
                return Err(format!("no answer within {}s", timeout.as_secs()));
            }
            None => std::thread::sleep(Duration::from_millis(50)),
        }
    };
    let _ = std::fs::remove_dir_all(&dir);
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(err.lines().last().unwrap_or("claude exited with an error").chars().take(300).collect());
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

// ---------- local models ----------

/// Model servers that run on the user's own machine, where they listen by default.
pub const LOCAL_SERVERS: &[(&str, &str)] = &[
    ("Ollama", "http://127.0.0.1:11434/v1"),
    ("LM Studio", "http://127.0.0.1:1234/v1"),
    ("llama.cpp", "http://127.0.0.1:8080/v1"),
    ("Jan", "http://127.0.0.1:1337/v1"),
    ("vLLM", "http://127.0.0.1:8000/v1"),
    ("KoboldCpp", "http://127.0.0.1:5001/v1"),
];

/// A local server that answered, with the models it has.
#[derive(Serialize, TS, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct LocalServer {
    pub name: String,
    pub base_url: String,
    pub models: Vec<String>,
}

fn agent(timeout: Duration) -> ureq::Agent {
    ureq::Agent::config_builder().timeout_global(Some(timeout)).http_status_as_error(false).user_agent("Selecta (DJ app)").build().into()
}

fn root(base_url: &str) -> &str {
    base_url.trim().trim_end_matches('/')
}

/// The models a server offers (`GET /models`).
pub fn local_models(base_url: &str, timeout: Duration) -> Result<Vec<String>, String> {
    if root(base_url).is_empty() {
        return Err("no address".into());
    }
    let mut res = agent(timeout).get(format!("{}/models", root(base_url))).call().map_err(|e| e.to_string())?;
    if res.status().as_u16() != 200 {
        return Err(format!("it answered {}", res.status().as_u16()));
    }
    let v: serde_json::Value =
        serde_json::from_str(&res.body_mut().read_to_string().map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    let mut models: Vec<String> = v["data"].as_array().into_iter().flatten().filter_map(|m| m["id"].as_str().map(String::from)).collect();
    models.sort();
    Ok(models)
}

/// Which local servers are running, probed at once (each has a short timeout).
/// Only this machine is asked: nothing leaves it.
pub fn detect_local() -> Vec<LocalServer> {
    let probes: Vec<_> = LOCAL_SERVERS
        .iter()
        .map(|(name, url)| {
            let (name, url) = (name.to_string(), url.to_string());
            std::thread::spawn(move || {
                local_models(&url, Duration::from_millis(700)).ok().map(|models| LocalServer { name, base_url: url, models })
            })
        })
        .collect();
    probes.into_iter().filter_map(|h| h.join().ok().flatten()).collect()
}

/// One prompt to a local model. Ollama is asked through its own API: its
/// OpenAI one keeps the default context window, and a set's library list
/// doesn't fit in it (the model then answers about the end of it only).
fn ask_local(cfg: &AiConfig, prompt: &str, timeout: Duration) -> Result<String, String> {
    if cfg.model.is_empty() {
        return Err("no local model picked".into());
    }
    let base = root(&cfg.base_url);
    let ollama = base.contains(":11434");
    let msgs = serde_json::json!([{ "role": "user", "content": prompt }]);
    let (url, body) = if ollama {
        let api = base.trim_end_matches("/v1");
        (
            format!("{api}/api/chat"),
            serde_json::json!({ "model": cfg.model, "messages": msgs, "stream": false, "options": { "num_ctx": 16384, "temperature": 0.4 } }),
        )
    } else {
        (
            format!("{base}/chat/completions"),
            serde_json::json!({ "model": cfg.model, "messages": msgs, "stream": false, "temperature": 0.4 }),
        )
    };
    let mut res = agent(timeout).post(&url).header("content-type", "application/json").send(body.to_string()).map_err(|e| e.to_string())?;
    let status = res.status().as_u16();
    let text = res.body_mut().read_to_string().map_err(|e| e.to_string())?;
    if status != 200 {
        return Err(format!("the local model answered {status}: {}", text.chars().take(200).collect::<String>()));
    }
    let v: serde_json::Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let reply = if ollama { v["message"]["content"].as_str() } else { v["choices"][0]["message"]["content"].as_str() };
    let reply = reply.ok_or("the local model's answer had no text")?;
    // Reasoning models think out loud first: keep only what comes after.
    Ok(reply.rsplit("</think>").next().unwrap_or(reply).to_string())
}

/// The first JSON object or array in a reply, tolerating code fences and chatter.
pub fn parse_json(text: &str) -> Option<serde_json::Value> {
    for (open, close) in [('{', '}'), ('[', ']')] {
        if let (Some(a), Some(b)) = (text.find(open), text.rfind(close)) {
            if b > a {
                if let Ok(v) = serde_json::from_str(&text[a..=b]) {
                    return Some(v);
                }
            }
        }
    }
    None
}

/// The next model to try when `model` fails: a different one, so a model
/// that's overloaded or rate-limited isn't asked again straight away.
pub fn fallback_model(model: &str) -> &'static str {
    match model {
        "opus" => "sonnet",
        "sonnet" => "opus",
        _ => "sonnet",
    }
}

/// Failures worth another try (as opposed to "not installed" or "AI is off").
fn retryable(e: &str) -> bool {
    !(e.starts_with("couldn't start") || e == "AI is off")
}

/// Ask for JSON and get JSON, or an error after up to three tries:
/// 1. the prompt on the user's model;
/// 2. if the reply wasn't JSON, the same model again with the bad reply and
///    a "JSON only" repair note (models sometimes answer in prose or cut the
///    object short);
/// 3. if the call itself failed (overloaded, rate-limited, timed out), once
///    more on the fallback model, with half the time.
///
/// Every caller still has the rules to fall back on; this only makes "Claude
/// sometimes fails" rare.
fn ask_json(cfg: &AiConfig, prompt: &str, timeout: Duration) -> Result<serde_json::Value, String> {
    match ask(cfg, prompt, timeout) {
        Ok(reply) => {
            if let Some(v) = parse_json(&reply) {
                return Ok(v);
            }
            let cut: String = reply.chars().take(4000).collect();
            let repair = format!(
                "{prompt}\n\n---\nYour previous reply could not be parsed as JSON:\n{cut}\n---\nReply again with ONLY the JSON, complete and valid, no prose and no code fences."
            );
            let again = ask(cfg, &repair, timeout)?;
            parse_json(&again).ok_or_else(|| "the reply wasn't JSON (twice)".to_string())
        }
        Err(e) if retryable(&e) => {
            let alt = AiConfig { model: fallback_model(&cfg.model).into(), ..cfg.clone() };
            std::thread::sleep(Duration::from_millis(1500));
            let reply = ask(&alt, prompt, timeout / 2).map_err(|e2| format!("{e}; {} also failed: {e2}", alt.model))?;
            parse_json(&reply).ok_or_else(|| format!("{e}; {}'s reply wasn't JSON", alt.model))
        }
        Err(e) => Err(e),
    }
}

// ---------- intent ----------

/// Whether the request says anything about how fast to mix.
fn asks_for_pace(prompt: &str) -> bool {
    let p = crate::planner::clean(prompt);
    ["quick", "rapid", "fast", "short", "non stop", "nonstop", "mix", "every", "many", "seconds", "minute"].iter().any(|w| p.contains(w))
}

/// Fill in what the rules couldn't infer (vibe, title, genres for a vague
/// prompt), never overriding what the prompt said explicitly.
pub fn refine_intent(cfg: &AiConfig, it: &mut Intent) -> Result<(), String> {
    let ids: Vec<&str> = genres::PROFILES.iter().map(|p| p.id).collect();
    let prompt = format!(
        "You are a DJ's assistant. Turn this request into JSON for planning a DJ set.\n\
         Allowed genre ids: {}.\n\
         Return ONLY JSON: {{\"genres\": {{\"<id>\": 0..1}}, \"energy\": \"chill|normal|party|crazy\", \"title\": \"short catchy set name\", \"vibe\": \"one sentence\", \"rapid\": true ONLY if the request itself asks for quick mixing (many tunes, each cut short); \"crazy\" or \"double drops\" is not that, \"mashups\": 0..1 how much the request itself asks for vocals over other beats (mashups, bootlegs, acapellas); 0 if it doesn't mention them, \"chaos\": 0..1 how wild the transitions and effects should be}}\n\
         Request: {}",
        ids.join(", "),
        it.prompt
    );
    let v = ask_json(cfg, &prompt, Duration::from_secs(90))?;
    if it.genres.is_empty() {
        if let Some(g) = v["genres"].as_object() {
            for (k, w) in g {
                if let (Some(p), Some(w)) = (genres::profile(k), w.as_f64()) {
                    if w > 0.0 {
                        it.genres.insert(p.id.into(), w.min(1.0));
                    }
                }
            }
        }
    }
    if it.energy == Energy::Normal {
        let (e, chaos) = match v["energy"].as_str() {
            Some("crazy") => (Energy::Crazy, 0.9),
            Some("party") => (Energy::Party, 0.65),
            Some("chill") => (Energy::Chill, 0.18),
            _ => (Energy::Normal, it.chaos),
        };
        it.energy = e;
        it.chaos = chaos;
    }
    if let Some(t) = v["title"].as_str().map(str::trim).filter(|t| (3..48).contains(&t.len())) {
        it.title = t.trim_matches('"').to_string();
    }
    if let Some(vibe) = v["vibe"].as_str() {
        it.vibe = Some(vibe.chars().take(200).collect());
    }
    // Style knobs only *raise* what the rules read: an explicit "hedex style"
    // or "mashups" in the prompt already set them, and the AI never tones
    // down what was asked for.
    // And they only nudge: "crazy DnB set, double drops" was read as rapid
    // mixing with a 0.95 mashup appetite, which buried the songs.
    if v["rapid"].as_bool() == Some(true) && it.energy != Energy::Chill && asks_for_pace(&it.prompt) {
        it.rapid = true;
    }
    if let Some(m) = v["mashups"].as_f64() {
        it.mashups = it.mashups.max(m.clamp(0.0, it.mashups + 0.2).min(1.0));
    }
    if let Some(c) = v["chaos"].as_f64() {
        it.chaos = it.chaos.max(c.clamp(0.0, it.chaos + 0.2).min(1.0));
    }
    Ok(())
}

// ---------- curation ----------

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Curation {
    /// Track id -> 0..10 fit for this request and crowd.
    pub scores: BTreeMap<String, f64>,
    /// Track id -> opener | builder | peak | closer.
    pub roles: BTreeMap<String, String>,
    /// Track ids that clearly don't fit (wrong mood or genre).
    pub avoid: Vec<String>,
    /// Suggested running order (track ids with score >= 5, first = opener).
    pub order: Vec<String>,
    pub title: Option<String>,
    pub vibe: Option<String>,
    /// Human-readable DJ ideas ("Badtameez Dil: let the crowd sing the hook").
    pub moments: Vec<String>,
    /// Incoming track id -> the transition the curator wants into it
    /// (a TransitionKind id). Used when the pair can support it.
    pub moves: BTreeMap<String, String>,
    /// Loops the curator wants layered over other picks (see layers.rs).
    pub layers: Vec<crate::layers::AiLayer>,
}

/// Facts the curator gets per track: enough to *place* songs, not just pick
/// them (tempo, key, energy, where the drops are, how much singing, whether
/// there is a sung hook to loop).
fn track_row(i: usize, c: &Candidate) -> String {
    let a = &c.analysis;
    let g = c.genres.iter().max_by(|x, y| x.1.partial_cmp(y.1).unwrap()).map(|(g, _)| g.as_str()).unwrap_or("?");
    let tags = c.tags.as_ref();
    let mmss = |s: f64| format!("{}:{:02}", (s / 60.0) as u32, (s % 60.0) as u32);
    let drops: Vec<String> = a.drops.iter().take(3).map(|d| mmss(a.bar_time(*d))).collect();
    let hot = a.bar_energy.iter().filter(|e| **e > 0.75).count() as f64 / a.bar_energy.len().max(1) as f64;
    let vocal = c
        .vocals
        .as_ref()
        .map(|v| format!("{:.0}%", 100.0 * v.iter().filter(|x| **x > 0.4).count() as f64 / v.len().max(1) as f64))
        .unwrap_or_else(|| "?".into());
    let hook = if crate::planner::has_vocal_hook(c) { "hook" } else { "-" };
    format!(
        "{} | {} | {} | {} | {} | {:.2} | {} | {} | {} | {} | {} | {} | {}",
        i + 1,
        c.track.artist,
        if c.track.taste > 0 { format!("{} \u{2665}", c.track.title) } else { c.track.title.clone() },
        a.change.map_or(format!("{:.0}", a.bpm), |c| format!("{:.0}->{:.0}", a.bpm, 60.0 / c.beat)),
        a.camelot,
        hot,
        vocal,
        hook,
        if drops.is_empty() { "-".into() } else { drops.join(" ") },
        mmss(a.duration),
        g,
        tags.map(|t| t.mood.as_str()).unwrap_or(""),
        tags.map(|t| t.lang.as_str()).unwrap_or(""),
    )
}

/// The last sets as this library's row numbers, for the curator to steer clear
/// of. Only those that share a good part of their songs with this library.
fn heard(wide: &[&Candidate], recent: &[Vec<String>]) -> String {
    let rows: Vec<String> = recent
        .iter()
        .filter_map(|set| {
            let ns: Vec<String> =
                set.iter().filter_map(|id| wide.iter().position(|c| &c.track.id == id)).map(|n| (n + 1).to_string()).collect();
            (ns.len() >= 4 && 2 * ns.len() >= set.len()).then(|| ns.join(" > "))
        })
        .take(3)
        .collect();
    if rows.is_empty() {
        return String::new();
    }
    format!(
        "Sets this listener just had, newest first (by n): {}.\n\
         They want a NEW set, not the same one again: open and close with other songs, and don't put the same two songs next to\n\
         each other again unless nothing else mixes. Good songs may come back, in other places, but bring in songs these sets\n\
         didn't play wherever they suit the request just as well.\n\n",
        rows.join("; ")
    )
}

pub fn curation_prompt(it: &Intent, wide: &[&Candidate], need: usize, recent: &[Vec<String>]) -> String {
    let rows: Vec<String> = wide.iter().enumerate().map(|(i, c)| track_row(i, c)).collect();
    format!(
        "{folder}{legs}{style}You are a world-class DJ (think the energy and precision of top club and festival DJs) who knows Bollywood, Punjabi,\n\
         desi hip hop, hip hop, drum & bass, house and pop deeply. Build the set for this request: \"{prompt}\"\n\
         Parsed so far: genres={genres}; energy={energy:?}; rapid mixing={rapid}; mashup appetite={mash:.1}; about {mins:.0} minutes,\n\
         so about {need} tracks (fewer if tracks are long, more for rapid mixing).\n\n\
         YOU decide the exact running order: it will be played exactly as you list it. Use what you know about the actual\n\
         songs (bangers vs ballads, sing-alongs, which drops hit hardest) and the measured facts below. Build a real arc.\n\
         Hold ONE home tempo: if the request names one club genre, pick songs within 7% of that genre's tempo (or exactly half\n\
         or double) and nothing else, unless the request asks for tempo or genre changes. Neighbours should be in the same or a\n\
         neighbouring Camelot key wherever the library allows. A shorter set that holds together beats a longer one that doesn't.\n\n\
         For every pick after the first, choose the transition INTO it from the previous pick:\n\
         - beatmatched (need BPMs within 10% of each other, or half/double): blend (long), bassswap, double_drop (both have drops),\n\
           filter, mashup (both drops at once, one vocal: both need vocals% > 20), bootleg (its vocal rides the previous beat for\n\
           16-32 bars: it needs a 'hook'), acapella_build (its vocal over the previous track's last phrase: it needs vocals%),\n\
           trade (both have drops: they swap 4 or 2 bars, then 1, then beats; keys may clash), chop_in (its groove stabbed in closer and\n\
           closer: grooves without big drops), melt (it rises out of the previous track's breakdown; keys must fit),\n\
           roll_in (the previous track rolls up over its build), vocal_out (the previous track's singer finishes the line over\n\
           this one's beat for 4-8 bars: the previous one needs vocals% at its end; keys must fit), drum_swap (its drums take\n\
           over under the previous track's bass and vocal, then its bass lands on its drop: both need vocals% (stems)),\n\
           word_loop (the previous singer's last word goes round, tighter and tighter, over its build: both need vocals% (stems)),\n\
           poly_loop (a beat and a half of the previous track looped against its build: grooves with a drop to come).\n\
         - only between different tempos: switch_up (the previous track's build speeds up or slows down to this one's tempo,\n\
           then this one's drop lands: 128 to 174, 140 to 174, 100 to 87/174; the best way to change genre).\n\
         - any tempo: echo_out, slam, fake_drop (the previous track drops for two bars, stops, and this one's drop is the real one:\n\
           both have drops), wash_out (the previous track drains into a big reverb), backspin, tape_stop, rewind, loop_roll\n\
           (use the turntable ones and fake_drop sparingly).\n\
         Prefer beatmatched moves wherever tempos allow; vary the moves; harmonic keys (Camelot neighbours) mix best.\n\n\
         You also have two extra loop decks. A layer loops a 4-bar piece of one song over another pick's drop or instrumental:\n\
         part \"vocal\" (its sung hook, needs a 'hook'; over an instrumental drop it is played as it was sung) or \"riff\" (its drop's bassline/lead, the host's bass is swapped out;\n\
         needs close BPM and key) or \"drop\" (a triple drop: over a double_drop pick, a third track's lead joins a\n\
         phrase in; needs the same BPM and the same key; at most one a set unless the request asks for triple drops). The source can be an earlier pick (a callback), the next pick (a tease) or ANY library track,\n\
         even one not in the set (a tool: e.g. one iconic bassline riding several drum & bass tracks). A layer is an\n\
         event: most songs should play as themselves. Suggest 0-3 layers, only where the voice and the host fit in key and mood.\n\n\
         {heard}Return ONLY JSON:\n\
         {{\"title\": \"catchy set name\", \"vibe\": \"one line\",\n\
          \"picks\": [{{\"n\": 12, \"score\": 9, \"role\": \"opener|builder|peak|closer\", \"move\": \"bootleg\"}}],\n\
          \"layers\": [{{\"src\": 40, \"over\": [12, 25], \"part\": \"riff\"}}],\n\
          \"avoid\": [3, 7]}}\n\n\
         My library (n | artist | title | bpm | camelot key | energy 0-1 | vocals% | sung hook | drops at | length | genre | mood | language):\n{liked}{rows}",
        folder = if it.folders.is_empty() || !it.alone {
            String::new()
        } else {
            format!("(The request names the listener's own playlist \"{}\"; every song below is from it.)\n", it.folders.join("\", \""))
        },
        legs = if it.parts.is_empty() {
            String::new()
        } else {
            let whole: f64 = it.parts.iter().map(|p| p.duration_min).sum();
            let leg = |p: &Intent| format!("{} (about {:.0}% of the time)", p.short_name(), 100.0 * p.duration_min / whole.max(1.0));
            format!(
                "(The set has {} parts, in this order: {}. Finish each before the next begins, let each hold its own home tempo,\n\
                 and make every hand-over between parts a moment: switch_up where the tempos differ.)\n",
                it.parts.len(),
                it.parts.iter().map(leg).collect::<Vec<_>>().join(", ")
            )
        },
        style = it.style.as_deref().and_then(crate::styles::by_id).map_or(String::new(), |s| {
            let leans: Vec<&str> = s.favourites().map(|k| k.id()).collect();
            let leans = if leans.is_empty() { String::new() } else { format!(" Lean on these moves: {}.", leans.join(", ")) };
            format!("(Mix it in the \"{}\" style: {}.{leans})\n", s.label, s.about)
        }),
        heard = heard(wide, recent),
        prompt = it.prompt,
        genres = if it.genres.is_empty() { "open".to_string() } else { it.genres.keys().cloned().collect::<Vec<_>>().join(",") },
        energy = it.energy,
        rapid = it.rapid,
        mash = it.mashups,
        mins = it.duration_min,
        liked = if wide.iter().any(|c| c.track.taste > 0) {
            "(\u{2665} marks the listener's favourites: pick them first where they suit the request.)\n"
        } else {
            ""
        },
        rows = rows.join("\n"),
    )
}

pub fn parse_curation(v: &serde_json::Value, wide: &[&Candidate]) -> Curation {
    let id_of = |n: &serde_json::Value| n.as_u64().and_then(|n| wide.get((n as usize).checked_sub(1)?)).map(|c| c.track.id.clone());
    let mut cur = Curation {
        title: v["title"].as_str().map(|s| s.trim().to_string()).filter(|s| (3..48).contains(&s.len())),
        vibe: v["vibe"].as_str().map(|s| s.chars().take(200).collect()),
        ..Default::default()
    };
    for p in v["picks"].as_array().into_iter().flatten() {
        let Some(id) = id_of(&p["n"]) else { continue };
        let score = p["score"].as_f64().unwrap_or(5.0).clamp(0.0, 10.0);
        if let Some(r) = p["role"].as_str().filter(|r| matches!(*r, "opener" | "builder" | "peak" | "closer")) {
            cur.roles.insert(id.clone(), r.into());
        }
        if score >= 5.0 && !cur.order.contains(&id) {
            cur.order.push(id.clone());
            if let Some(m) = p["move"].as_str().filter(|m| crate::planner::TransitionKind::from_id(m).is_some()) {
                cur.moves.insert(id.clone(), m.to_string());
            }
        }
        cur.scores.insert(id, score);
    }
    for l in v["layers"].as_array().into_iter().flatten().take(8) {
        let Some(src) = id_of(&l["src"]) else { continue };
        let over: Vec<String> = l["over"].as_array().into_iter().flatten().filter_map(id_of).filter(|h| *h != src).collect();
        if !over.is_empty() {
            cur.layers.push(crate::layers::AiLayer { src, over, part: l["part"].as_str().and_then(crate::layers::LayerPart::from_id) });
        }
    }
    cur.avoid = v["avoid"].as_array().into_iter().flatten().filter_map(id_of).collect();
    for m in v["moments"].as_array().into_iter().flatten().take(5) {
        if let (Some(id), Some(idea)) = (id_of(&m["n"]), m["idea"].as_str()) {
            let title = wide.iter().find(|c| c.track.id == id).map(|c| c.track.title.as_str()).unwrap_or("");
            cur.moments.push(format!("{title}: {}", idea.chars().take(140).collect::<String>()));
        }
    }
    cur
}

/// Liner notes written *from the final plan*: the title, the vibe and the
/// moments, so what the AI says always matches what plays (the curator's own
/// notes described its wish list, which the planner could then reorder).
pub struct LinerNotes {
    pub title: Option<String>,
    pub vibe: Option<String>,
    /// (position in the set, 0-based; note)
    pub moments: Vec<(usize, String)>,
}

/// At most `max` chars, ending on a full sentence when one fits (a note cut
/// mid-word reads as broken).
fn sentence_cap(s: &str, max: usize) -> String {
    let s = s.trim();
    if s.chars().count() <= max {
        return s.to_string();
    }
    let head: String = s.chars().take(max).collect();
    match head.rfind(". ") {
        Some(i) if i > max / 3 => head[..=i].to_string(),
        _ => format!("{}…", head.trim_end()),
    }
}

/// Whether a note can be true: about track `at`, it may name only the songs
/// heard there (it, its neighbours, the loops over them), and nothing in it
/// may quote a tempo no track plays at. The model mixed up which song a loop
/// played over; a wrong note is worse than none.
fn true_of(note: &str, plan: &crate::planner::SetPlan, at: Option<usize>) -> bool {
    let words = |s: &str| format!(" {} ", s.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" "));
    // "(feat. ...)" and " - ... Remix" aren't how anyone says a title.
    let short = |t: &str| words(t.split(" (").next().unwrap_or(t).split(" - ").next().unwrap_or(t));
    let text = words(note);
    let nums: Vec<&str> = text.split_whitespace().collect();
    let tempo_ok = nums
        .windows(2)
        .filter(|w| w[1].eq_ignore_ascii_case("bpm"))
        .filter_map(|w| w[0].parse::<f64>().ok())
        .all(|b| plan.tracks.iter().any(|t| (t.bpm * t.rate - b).abs() <= 1.5));
    let Some(i) = at else { return tempo_ok };
    let near = &plan.tracks[i.saturating_sub(1)..(i + 2).min(plan.tracks.len())];
    let heard: Vec<String> =
        near.iter().flat_map(|t| std::iter::once(short(&t.title)).chain(t.layers.iter().map(|l| short(&l.title)))).collect();
    let all = plan.tracks.iter().flat_map(|t| std::iter::once(short(&t.title)).chain(t.layers.iter().map(|l| short(&l.title))));
    tempo_ok && all.filter(|t| t.len() > 5 && text.contains(t.as_str())).all(|t| heard.contains(&t))
}

pub fn liner_notes(cfg: &AiConfig, plan: &crate::planner::SetPlan) -> Result<LinerNotes, String> {
    let mmss = |s: f64| format!("{}:{:02}", (s / 60.0) as u32, (s % 60.0) as u32);
    let mut at = 0.0;
    let rows: Vec<String> = plan
        .tracks
        .iter()
        .enumerate()
        .map(|(i, t)| {
            let row = format!(
                "{} | {} | {} - {} | {:.0} BPM{} | {} | {}{}",
                i + 1,
                mmss(at),
                t.artist,
                t.title,
                t.bpm * t.rate,
                if t.key_shift != 0 { format!(" (key {:+} st)", t.key_shift) } else { String::new() },
                t.camelot,
                match i.checked_sub(1).map(|p| &plan.tracks[p].title) {
                    Some(prev) => format!("{} out of {prev}", t.trans.kind_label()),
                    None => "opens the set".into(),
                },
                if t.trans.loop_from.is_some() { " (looped vocal hook)" } else { "" },
            );
            let row = t.layers.iter().fold(row, |r, l| {
                let what = match l.part {
                    crate::layers::LayerPart::Vocal => "vocal line",
                    crate::layers::LayerPart::Riff => "bassline",
                    crate::layers::LayerPart::Drop => "lead (a triple drop)",
                };
                // A loop over a double drop is stored on the outgoing track, but what the room hears is both.
                let over = match plan.tracks.get(i + 1).filter(|_| l.over_mix) {
                    Some(n) => format!("while {} and {} play together", t.title, n.title),
                    None => format!("over {}", t.title),
                };
                format!("{r} | also heard: {}'s {what}, {over}", l.title)
            });
            at += t.est_sec;
            row
        })
        .collect();
    let prompt = format!(
        "You are the DJ who will play this exact set for the request \"{}\". Write its liner notes.\n\
         Describe ONLY what is listed: these tracks, in this order, with these transitions. Do not invent tracks or moves.\n\
         Write for a listener, not a DJ: one short, plain sentence per note, about what they will hear. No key names, no BPM\n\
         numbers, no semitones, no counting (\"the first\", \"the only\"), no claims about songs that aren't in that row.\n\
         Return ONLY JSON: {{\"title\": \"catchy set name\", \"vibe\": \"one plain sentence on the journey\",\n\
          \"moments\": [{{\"n\": <track number>, \"note\": \"one sentence\"}}]}} (3 to 5 moments).\n\n\
         The set (n | starts at | track | tempo | key | how it comes in | what else is heard):\n{}",
        plan.prompt,
        rows.join("\n")
    );
    let v = ask_json(cfg, &prompt, Duration::from_secs(180))?;
    let n = plan.tracks.len();
    Ok(LinerNotes {
        title: v["title"].as_str().map(|s| s.trim().trim_matches('"').to_string()).filter(|s| (3..48).contains(&s.len())),
        vibe: v["vibe"].as_str().filter(|s| true_of(s, plan, None)).map(|s| sentence_cap(s, 240)),
        moments: v["moments"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|m| {
                let i = (m["n"].as_u64()? as usize).checked_sub(1).filter(|i| *i < n)?;
                let note = m["note"].as_str().filter(|s| true_of(s, plan, Some(i)))?;
                Some((i, sentence_cap(note, 240)))
            })
            .take(6)
            .collect(),
    })
}

pub fn curate(cfg: &AiConfig, it: &Intent, wide: &[&Candidate], need: usize, recent: &[Vec<String>]) -> Result<Curation, String> {
    let v = ask_json(cfg, &curation_prompt(it, wide, need, recent), Duration::from_secs(300))?;
    Ok(parse_curation(&v, wide))
}

// ---------- library tagging ----------

#[derive(Serialize, Deserialize, TS, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TrackTags {
    /// Genre id -> 0..1 (only known profile ids are kept).
    pub genres: BTreeMap<String, f64>,
    /// party | hype | chill | romantic | sad | dark | uplifting
    pub mood: String,
    /// ISO-ish language code ("hi", "pa", "en") or "inst".
    pub lang: String,
}

/// A track to tag: (id, artist, title, album, genre tag, bpm).
pub type TagRow = (String, String, String, String, String, Option<f64>);

pub const MOODS: [&str; 7] = ["party", "hype", "chill", "romantic", "sad", "dark", "uplifting"];

/// Tag up to ~60 tracks in one call: (id, artist, title, album, genre tag, bpm).
pub fn tag_tracks(cfg: &AiConfig, rows: &[TagRow]) -> Result<BTreeMap<String, TrackTags>, String> {
    let ids: Vec<&str> = genres::PROFILES.iter().map(|p| p.id).collect();
    let list: Vec<String> = rows
        .iter()
        .enumerate()
        .map(|(i, r)| {
            format!("{} | {} | {} | {} | {} | {}", i + 1, r.1, r.2, r.3, r.4, r.5.map(|b| format!("{b:.0}")).unwrap_or("?".into()))
        })
        .collect();
    let prompt = format!(
        "You are a music librarian with deep knowledge of Indian (Bollywood, Punjabi, desi hip hop) and global music.\n\
         For each track, give genre weights using ONLY these ids: {}.\n\
         Also give mood (one of: {}) and main lyric language (ISO code like hi, pa, en, ur; \"inst\" for instrumental).\n\
         Use your knowledge of the real song/artist; if unknown, infer from artist, title, album and BPM.\n\
         Return ONLY a JSON object keyed by the track number: {{\"1\": {{\"genres\": {{\"<id>\": 0..1}}, \"mood\": \"...\", \"lang\": \"...\"}}}}\n\n\
         Tracks (number | artist | title | album | file tag | bpm):\n{}",
        ids.join(", "),
        MOODS.join(", "),
        list.join("\n")
    );
    let v = ask_json(cfg, &prompt, Duration::from_secs(240))?;
    let mut out = BTreeMap::new();
    for (i, r) in rows.iter().enumerate() {
        let t = &v[(i + 1).to_string()];
        if !t.is_object() {
            continue;
        }
        let genres = t["genres"]
            .as_object()
            .map(|g| g.iter().filter_map(|(k, w)| Some((genres::profile(k)?.id.to_string(), w.as_f64()?.clamp(0.0, 1.0)))).collect())
            .unwrap_or_default();
        let mood = t["mood"].as_str().filter(|m| MOODS.contains(m)).unwrap_or("").to_string();
        let lang = t["lang"].as_str().unwrap_or("").chars().take(8).collect();
        out.insert(r.0.clone(), TrackTags { genres, mood, lang });
    }
    Ok(out)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// A fake `claude` that ignores its prompt and prints `reply`.
    pub fn fake_claude(reply: &str) -> AiConfig {
        // One each: two tests with replies of one length wrote over a script that was running.
        static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("selecta-fake-claude-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let bin = dir.join("claude");
        std::fs::write(&bin, format!("#!/bin/sh\ncat > /dev/null\ncat <<'EOF'\n{reply}\nEOF\n")).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        AiConfig { binary: bin.to_string_lossy().into(), ..Default::default() }
    }

    #[test]
    fn the_curator_hears_what_was_played_last() {
        let lib: Vec<Candidate> = crate::planner::tests::library();
        let wide: Vec<&Candidate> = lib.iter().collect();
        let it = crate::intent::parse("dnb", &[]);
        let id = |i: usize| lib[i].track.id.clone();
        let p = curation_prompt(&it, &wide, 10, &[vec![id(3), id(0), id(2), id(1)], vec![id(0)]]);
        assert!(p.contains("newest first (by n): 4 > 1 > 3 > 2."), "{p}");
        assert!(!curation_prompt(&it, &wide, 10, &[]).contains("just had"));
        // Another library's sets say nothing about this one.
        let other: Vec<String> = (0..9).map(|i| format!("x{i}")).collect();
        assert!(!curation_prompt(&it, &wide, 10, &[other]).contains("just had"));
    }

    #[test]
    fn parses_json_inside_chatter_and_fences() {
        assert_eq!(parse_json("Sure!\n```json\n{\"a\": 1}\n```").unwrap()["a"], 1);
        assert_eq!(parse_json("[1,2]").unwrap()[1], 2);
        assert!(parse_json("no json here").is_none());
    }

    #[test]
    #[cfg(unix)]
    fn runs_the_cli_and_survives_failures() {
        let cfg = fake_claude(r#"{"ok": true}"#);
        assert_eq!(parse_json(&ask(&cfg, "hi", Duration::from_secs(5)).unwrap()).unwrap()["ok"], true);
        let missing = AiConfig { binary: "/nonexistent/claude".into(), ..Default::default() };
        assert!(!status(&missing).available);
        assert!(ask(&missing, "hi", Duration::from_secs(5)).is_err());
        let off = AiConfig { provider: "off".into(), ..Default::default() };
        assert!(ask(&off, "hi", Duration::from_secs(5)).is_err());
    }

    /// A fake `claude` that replies `first` on its first call and `then` after (a counter file).
    fn fake_claude_seq(name: &str, first: &str, then: &str) -> AiConfig {
        let dir = std::env::temp_dir().join(format!("selecta-fake-seq-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let bin = dir.join("claude");
        let count = dir.join("n");
        std::fs::write(
            &bin,
            format!(
                "#!/bin/sh\ncat > /dev/null\nif [ -f '{c}' ]; then cat <<'EOF'\n{then}\nEOF\nelse touch '{c}'; cat <<'EOF'\n{first}\nEOF\nfi\n",
                c = count.display()
            ),
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        AiConfig { binary: bin.to_string_lossy().into(), ..Default::default() }
    }

    #[test]
    #[cfg(unix)]
    fn a_prose_reply_is_repaired_by_asking_again() {
        let cfg = fake_claude_seq("repair", "Sure! Here's the set you asked for, it's great.", r#"{"ok": 1}"#);
        assert_eq!(ask_json(&cfg, "hi", Duration::from_secs(5)).unwrap()["ok"], 1);
        // Not installed: no retries, just the error.
        let missing = AiConfig { binary: "/nonexistent/claude".into(), ..Default::default() };
        assert!(ask_json(&missing, "hi", Duration::from_secs(5)).is_err());
        assert_eq!(fallback_model("opus"), "sonnet");
    }

    #[test]
    #[cfg(unix)]
    fn concurrent_calls_dont_share_a_directory() {
        let cfg = fake_claude(r#"{"ok": true}"#);
        let hs: Vec<_> = (0..6)
            .map(|_| {
                let c = cfg.clone();
                std::thread::spawn(move || ask(&c, "hi", Duration::from_secs(10)).is_ok())
            })
            .collect();
        assert!(hs.into_iter().all(|h| h.join().unwrap()));
    }

    #[test]
    #[cfg(unix)]
    fn refine_fills_gaps_but_never_overrides_explicit_asks() {
        let cfg = fake_claude(r#"{"genres": {"house": 1, "nonsense": 1}, "energy": "chill", "title": "Rainy Drive", "vibe": "soft"}"#);
        let mut vague = crate::intent::parse("something for a rainy drive", &[]);
        refine_intent(&cfg, &mut vague).unwrap();
        assert!(vague.genres.contains_key("house") && !vague.genres.contains_key("nonsense"));
        assert_eq!(vague.title, "Rainy Drive");
        let mut explicit = crate::intent::parse("crazy dnb set", &[]);
        refine_intent(&cfg, &mut explicit).unwrap();
        assert_eq!(explicit.genres.keys().collect::<Vec<_>>(), vec!["dnb"], "explicit genre kept");
        assert_eq!(explicit.energy, Energy::Crazy, "explicit energy kept");
    }

    #[test]
    #[cfg(unix)]
    fn a_wild_request_isnt_read_as_rapid_mashups() {
        let cfg = fake_claude(r#"{"genres": {}, "energy": "crazy", "rapid": true, "mashups": 0.95, "chaos": 0.9}"#);
        let mut it = crate::intent::parse("crazy dnb set, double drops", &[]);
        let before = it.mashups;
        refine_intent(&cfg, &mut it).unwrap();
        assert!(!it.rapid, "nobody asked for short cuts");
        assert!(it.mashups <= before + 0.2 + 1e-9);
        let mut quick = crate::intent::parse("dnb, change tune every 30 seconds", &[]);
        refine_intent(&cfg, &mut quick).unwrap();
        assert!(quick.rapid);
    }

    #[test]
    #[cfg(unix)]
    fn tags_keep_only_known_genres_and_moods() {
        let cfg = fake_claude(
            r#"{"1": {"genres": {"bollywood": 1, "made_up": 1}, "mood": "sad", "lang": "hi"}, "2": {"genres": {}, "mood": "angry", "lang": "en"}}"#,
        );
        let rows = vec![
            ("a".into(), "Arijit Singh".into(), "Channa Mereya".into(), String::new(), String::new(), Some(90.0)),
            ("b".into(), "X".into(), "Y".into(), String::new(), String::new(), None),
        ];
        let t = tag_tracks(&cfg, &rows).unwrap();
        assert_eq!(t["a"].mood, "sad");
        assert_eq!(t["a"].genres.keys().collect::<Vec<_>>(), vec!["bollywood"]);
        assert_eq!(t["b"].mood, "", "unknown moods are dropped, not guessed");
    }
}

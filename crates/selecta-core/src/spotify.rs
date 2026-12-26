//! Spotify: read your playlists, find their songs in the local library, and
//! save a set as a playlist. Metadata only: no audio ever comes from Spotify.
//!
//! Sign-in is Authorization Code with PKCE and a loopback redirect, so there
//! is no client secret to ship. Selecta has no Spotify app of its own: a
//! "Personal" app serves only a handful of invited accounts, so each user
//! makes one (free, needs Premium) and pastes its client ID in Settings.
//!
//! Endpoints and field names are the ones of 2026 (`/playlists/{id}/items`,
//! `items.item`, search capped at 10 hits, refresh tokens dead after 180 days).

use crate::library::TrackSummary;
use crate::planner::{clean, strip_junk};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use ts_rs::TS;

/// What the user registers on their Spotify app. The port is free in a PKCE
/// request (each sign-in listens on a random one); the path must match.
pub const REDIRECT_URI: &str = "http://127.0.0.1:8888/callback";
const SCOPES: &str = "playlist-read-private playlist-read-collaborative playlist-modify-private user-library-read";
/// The id Selecta uses for "Liked Songs", which isn't a playlist in the API.
pub const LIKED: &str = "liked";
/// Longest playlist read (40 requests); the rest is reported, not dropped silently.
const MAX_TRACKS: usize = 2000;
const PAGE: usize = 50;
const LOGIN_TIMEOUT: Duration = Duration::from_secs(300);
const SIGN_IN_AGAIN: &str = "Your Spotify sign-in has expired. Connect again in Settings.";

// ---------- what the UI gets ----------

#[derive(Serialize, TS, Clone, Debug)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SpotifyStatus {
    pub connected: bool,
    /// The signed-in account's display name.
    pub user: Option<String>,
    /// The redirect URI to register on the user's Spotify app.
    pub redirect_uri: String,
}

#[derive(Serialize, TS, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SpotifyPlaylist {
    pub id: String,
    pub name: String,
    pub owner: String,
    pub tracks: u32,
}

#[derive(Serialize, TS, Clone, Debug)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct StoreLink {
    pub store: String,
    pub url: String,
}

/// One song of an imported playlist: in the library (`id`) or missing (`links`).
#[derive(Serialize, TS, Clone, Debug)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ImportedTrack {
    pub artist: String,
    pub title: String,
    /// The local track it matched.
    pub id: Option<String>,
    /// Where to get it, when it's missing.
    pub links: Vec<StoreLink>,
}

#[derive(Serialize, TS, Clone, Debug)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PlaylistImport {
    pub tracks: Vec<ImportedTrack>,
    /// Songs past the longest playlist Selecta reads.
    pub unread: u32,
}

#[derive(Serialize, TS, Clone, Debug)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PlaylistExport {
    pub url: String,
    pub added: u32,
    /// "Artist – Title" of the songs Spotify doesn't have.
    pub missing: Vec<String>,
}

// ---------- the same song, here and there ----------

/// A song as Spotify describes it.
#[derive(Clone, Debug, PartialEq)]
pub struct Song {
    pub uri: String,
    pub artists: Vec<String>,
    pub title: String,
    pub duration: f64,
    pub url: Option<String>,
}

/// A segment with one of these is another recording, not another file of the
/// same one. ("Radio Edit", "Remastered" and "Extended Mix" are the same song.)
const VERSIONS: [&str; 16] = [
    "remix",
    "vip",
    "live",
    "acoustic",
    "instrumental",
    "slowed",
    "sped",
    "cover",
    "bootleg",
    "flip",
    "rework",
    "refix",
    "unplugged",
    "karaoke",
    "mashup",
    "acapella",
];
const FILLER: [&str; 14] =
    ["the", "official", "music", "video", "audio", "lyric", "lyrics", "extended", "original", "mix", "edit", "version", "up", "hd"];

/// "New Gold (feat. X) - Dom Dolla Remix" → main ["New Gold", "Dom Dolla Remix"], brackets ["feat. X"].
fn segments(title: &str) -> (Vec<String>, Vec<String>) {
    let (mut outside, mut brackets, mut depth) = (String::new(), vec![], 0u32);
    for c in title.chars() {
        match c {
            '(' | '[' | '{' => {
                depth += 1;
                if depth == 1 {
                    brackets.push(String::new());
                }
            }
            ')' | ']' | '}' => depth = depth.saturating_sub(1),
            _ if depth > 0 => brackets.last_mut().expect("opened above").push(c),
            _ => outside.push(c),
        }
    }
    let main =
        outside.replace(" – ", " - ").split(" - ").flat_map(|s| s.split(['|', '｜']).map(str::to_string).collect::<Vec<_>>()).collect();
    (main, brackets)
}

/// A title segment as compared: lowercase words, without "ft. X" and "Official Video".
fn core(segment: &str) -> String {
    let words = strip_junk(&clean(segment));
    let mut kept = vec![];
    for (i, w) in words.split(' ').enumerate() {
        if i > 0 && matches!(w, "feat" | "ft" | "featuring") {
            break;
        }
        kept.push(w);
    }
    kept.join(" ")
}

/// Which recording a title names: its version words, and whose version it is.
fn version<'a>(segments: impl Iterator<Item = &'a String>) -> (Vec<String>, Vec<String>) {
    let (mut kinds, mut names) = (vec![], vec![]);
    for s in segments {
        let words = clean(s);
        // "feat. B Live" names a guest, not a live recording.
        if matches!(words.split(' ').next(), Some("feat" | "ft" | "featuring" | "with")) {
            continue;
        }
        if !words.split(' ').any(|w| VERSIONS.contains(&w)) {
            continue;
        }
        for w in words.split(' ') {
            if VERSIONS.contains(&w) {
                kinds.push(w.to_string());
            } else if !FILLER.contains(&w) {
                names.push(w.to_string());
            }
        }
    }
    (kinds, names)
}

/// A local file, taken apart once. Tags are often a YouTube title ("Seedhe
/// Maut - RED CUP | Official Video" by some uploader), so any segment may be
/// the song and the artist may stand anywhere.
struct Local {
    main: Vec<String>,
    brackets: Vec<String>,
    cores: Vec<String>,
    /// Every word of artist and title, padded with spaces for whole-word search.
    names: String,
    duration: f64,
}

impl Local {
    fn new(artist: &str, title: &str, duration: f64) -> Self {
        let (main, brackets) = segments(title);
        let cores = main.iter().map(|s| core(s)).collect();
        Local { main, brackets, cores, names: format!(" {}  {} ", clean(artist), clean(title)), duration }
    }

    fn is(&self, s: &Song) -> bool {
        let (main, brackets) = segments(&s.title);
        let want = main.first().map(|m| core(m)).unwrap_or_default();
        if want.is_empty() {
            return false;
        }
        let Some(at) = self.cores.iter().position(|c| *c == want) else { return false };
        let by = |a: &String| {
            let a = clean(a);
            let a = a.strip_prefix("the ").unwrap_or(&a);
            // An artist who shares the song's name proves nothing by standing in the title.
            !a.is_empty() && self.names.contains(&format!(" {a} ")) && (a != want || self.names.matches(&format!(" {a} ")).count() > 1)
        };
        if !s.artists.iter().any(by) {
            return false;
        }
        let (kinds, names) = version(main.iter().skip(1).chain(&brackets));
        let (my_kinds, my_names) = version(self.main.iter().enumerate().filter(|(i, _)| *i != at).map(|(_, s)| s).chain(&self.brackets));
        let same_version = if kinds.is_empty() || my_kinds.is_empty() {
            kinds.is_empty() && my_kinds.is_empty()
        } else {
            kinds.iter().any(|k| my_kinds.contains(k))
                && (names.is_empty() || my_names.is_empty() || names.iter().any(|n| my_names.contains(n)))
        };
        let far = s.duration > 0.0 && self.duration > 0.0 && !(0.5..=2.0).contains(&(s.duration / self.duration));
        same_version && !far
    }
}

/// Whether a file tagged `artist` / `title` is the song `want_artist` /
/// `want_title` (same rules as matching a playlist to the library).
pub fn same_song(artist: &str, title: &str, want_artist: &str, want_title: &str) -> bool {
    let artists = want_artist.split([',', '&']).map(|a| a.trim().to_string()).filter(|a| !a.is_empty()).collect();
    Local::new(artist, title, 0.0).is(&Song { uri: String::new(), artists, title: want_title.into(), duration: 0.0, url: None })
}

/// The library's file for each song. Of several files the one that's ready
/// wins (analysed, with stems), then the closest length.
pub fn match_songs(songs: &[Song], library: &[TrackSummary]) -> Vec<Option<String>> {
    let locals: Vec<Local> = library.iter().map(|t| Local::new(&t.artist, &t.title, t.duration)).collect();
    let mut by_core: HashMap<&str, Vec<usize>> = HashMap::new();
    for (i, l) in locals.iter().enumerate() {
        for c in &l.cores {
            by_core.entry(c).or_default().push(i);
        }
    }
    songs
        .iter()
        .map(|s| {
            let want = segments(&s.title).0.first().map(|m| core(m))?;
            let rank = |i: usize| (library[i].analyzed, library[i].stems, -(library[i].duration - s.duration).abs());
            by_core
                .get(want.as_str())?
                .iter()
                .copied()
                .filter(|&i| locals[i].is(s))
                .max_by(|&a, &b| rank(a).partial_cmp(&rank(b)).unwrap_or(std::cmp::Ordering::Equal))
                .map(|i| library[i].id.clone())
        })
        .collect()
}

fn pct(s: &str) -> String {
    s.bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"-._~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect()
}

fn unpct(s: &str) -> String {
    let b = s.as_bytes();
    let (mut out, mut i) = (vec![], 0);
    while i < b.len() {
        let hex = (b[i] == b'%').then(|| s.get(i + 1..i + 3).and_then(|h| u8::from_str_radix(h, 16).ok())).flatten();
        out.push(hex.unwrap_or(b[i]));
        i += if hex.is_some() { 3 } else { 1 };
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Shops that sell the file, then the song on Spotify itself.
fn store_links(s: &Song) -> Vec<StoreLink> {
    let main = segments(&s.title).0.join(" ");
    let q =
        pct(&format!("{} {}", s.artists.first().map(String::as_str).unwrap_or(""), main.split_whitespace().collect::<Vec<_>>().join(" ")));
    let mut out = vec![
        StoreLink { store: "Bandcamp".into(), url: format!("https://bandcamp.com/search?item_type=t&q={q}") },
        StoreLink { store: "Beatport".into(), url: format!("https://www.beatport.com/search?q={q}") },
        StoreLink { store: "Amazon".into(), url: format!("https://www.amazon.com/s?i=digital-music&k={q}") },
    ];
    if let Some(url) = &s.url {
        out.push(StoreLink { store: "Spotify".into(), url: url.clone() });
    }
    out
}

/// Links the UI may open in the browser: the ones made here, nothing else.
pub fn may_open(url: &str) -> bool {
    [
        "https://bandcamp.com/",
        "https://www.beatport.com/",
        "https://www.amazon.com/",
        "https://open.spotify.com/",
        "https://developer.spotify.com/",
        // Selecta's own releases, and where to get a local model server.
        "https://github.com/Dhruvch1244/Selecta/releases",
        "https://ollama.com/",
        "https://lmstudio.ai/",
    ]
    .iter()
    .any(|p| url.starts_with(p))
}

// ---------- the account ----------

/// Kept in the app's config folder, readable by the user only.
#[derive(Serialize, Deserialize, Clone)]
struct Saved {
    client_id: String,
    refresh_token: String,
    user: String,
}

#[derive(Default)]
struct Session {
    saved: Option<Saved>,
    /// Access token and when to replace it (they last an hour).
    access: Option<(String, Instant)>,
}

pub struct Spotify {
    file: PathBuf,
    accounts: String,
    api: String,
    agent: ureq::Agent,
    session: Mutex<Session>,
    /// Bumped by each sign-in, cancel and disconnect: a waiting sign-in stops
    /// when it's no longer the latest.
    login: AtomicU64,
}

impl Spotify {
    pub fn new(file: PathBuf) -> Self {
        Self::at(file, "https://accounts.spotify.com", "https://api.spotify.com/v1")
    }

    fn at(file: PathBuf, accounts: &str, api: &str) -> Self {
        let saved = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok());
        let agent = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(15)))
            .http_status_as_error(false)
            .user_agent("Selecta (DJ app)")
            .build()
            .into();
        Spotify {
            file,
            accounts: accounts.into(),
            api: api.into(),
            agent,
            session: Mutex::new(Session { saved, access: None }),
            login: AtomicU64::new(0),
        }
    }

    /// A sign-in belongs to the client ID it was made with.
    pub fn status(&self, client_id: &str) -> SpotifyStatus {
        let s = self.session.lock().unwrap();
        let user = s.saved.as_ref().filter(|t| t.client_id == client_id.trim()).map(|t| t.user.clone());
        SpotifyStatus { connected: user.is_some(), user, redirect_uri: REDIRECT_URI.into() }
    }

    pub fn cancel_login(&self) {
        self.login.fetch_add(1, Ordering::SeqCst);
    }

    pub fn disconnect(&self) -> Result<(), String> {
        self.cancel_login();
        let mut s = self.session.lock().unwrap();
        self.forget(&mut s)
    }

    fn forget(&self, s: &mut Session) -> Result<(), String> {
        *s = Session::default();
        match std::fs::remove_file(&self.file) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
            _ => Ok(()),
        }
    }

    /// Sign in: `open` gets the page to show in the browser, and this waits
    /// (5 minutes at most) for Spotify to send the browser back.
    pub fn sign_in(&self, client_id: &str, open: &dyn Fn(&str)) -> Result<(), String> {
        let client_id = client_id.trim();
        if client_id.len() != 32 || !client_id.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return Err(
                "That isn't a Spotify client ID: it has 32 letters and digits (your app's page on developer.spotify.com shows it).".into(),
            );
        }
        let turn = self.login.fetch_add(1, Ordering::SeqCst) + 1;
        let (verifier, state) = (random()?, random()?);
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
        listener.set_nonblocking(true).map_err(|e| e.to_string())?;
        let redirect = format!("http://127.0.0.1:{}/callback", listener.local_addr().map_err(|e| e.to_string())?.port());
        open(&format!(
            "{}/authorize?response_type=code&client_id={client_id}&scope={}&redirect_uri={}&state={state}&code_challenge_method=S256&code_challenge={challenge}",
            self.accounts,
            pct(SCOPES),
            pct(&redirect),
        ));
        let until = Instant::now() + LOGIN_TIMEOUT;
        let code = loop {
            if self.login.load(Ordering::SeqCst) != turn {
                return Err("Sign-in cancelled.".into());
            }
            if Instant::now() > until {
                return Err("Spotify sign-in timed out.".into());
            }
            match listener.accept() {
                Ok((stream, _)) => {
                    if let Some(answer) = callback(stream, &state) {
                        break answer?;
                    }
                }
                Err(_) => std::thread::sleep(Duration::from_millis(80)),
            }
        };
        let form = [
            ("grant_type", "authorization_code"),
            ("code", &code),
            ("redirect_uri", &redirect),
            ("client_id", client_id),
            ("code_verifier", &verifier),
        ];
        let (status, reply) = self.token_request(&form)?;
        let refresh = reply["refresh_token"].as_str().filter(|_| status == 200).ok_or_else(|| token_error(status, &reply))?;
        let mut s = self.session.lock().unwrap();
        s.saved = Some(Saved { client_id: client_id.into(), refresh_token: refresh.into(), user: String::new() });
        s.access = access(&reply);
        drop(s);
        // The name also proves that the account may use this app.
        let me = match self.call("GET", "/me", None) {
            Ok(me) => me,
            Err(e) => {
                let _ = self.disconnect();
                return Err(e);
            }
        };
        let mut s = self.session.lock().unwrap();
        if let Some(t) = s.saved.as_mut() {
            t.user = me["display_name"].as_str().or(me["id"].as_str()).unwrap_or("Spotify").into();
            save(&self.file, t)?;
        }
        Ok(())
    }

    fn token_request(&self, form: &[(&str, &str)]) -> Result<(u16, Value), String> {
        let mut res =
            self.agent.post(format!("{}/api/token", self.accounts)).send_form(form.iter().copied()).map_err(|e| format!("Spotify: {e}"))?;
        let body = res.body_mut().read_to_string().map_err(|e| e.to_string())?;
        Ok((res.status().as_u16(), serde_json::from_str(&body).unwrap_or(Value::Null)))
    }

    /// A valid access token. `stale` is one that was just refused.
    fn token(&self, stale: Option<&str>) -> Result<String, String> {
        let mut s = self.session.lock().unwrap(); // held through a refresh: a second one would burn the new token
        if let Some((t, until)) = &s.access {
            if Instant::now() < *until && Some(t.as_str()) != stale {
                return Ok(t.clone());
            }
        }
        let saved = s.saved.clone().ok_or("Connect Spotify in Settings first.")?;
        let form =
            [("grant_type", "refresh_token"), ("refresh_token", saved.refresh_token.as_str()), ("client_id", saved.client_id.as_str())];
        let (status, reply) = self.token_request(&form)?;
        if reply["error"] == "invalid_grant" {
            self.forget(&mut s)?;
            return Err(SIGN_IN_AGAIN.into());
        }
        // Anything else (offline, 429, 5xx) may pass: the sign-in is kept.
        let new = access(&reply).filter(|_| status == 200).ok_or_else(|| token_error(status, &reply))?;
        if let Some(r) = reply["refresh_token"].as_str() {
            let saved = Saved { refresh_token: r.into(), ..saved };
            save(&self.file, &saved)?;
            s.saved = Some(saved);
        }
        s.access = Some(new.clone());
        Ok(new.0)
    }

    /// One API call: refreshes a refused token once, and waits out short rate limits.
    fn call(&self, method: &str, path: &str, body: Option<&Value>) -> Result<Value, String> {
        let url = format!("{}{path}", self.api);
        let (mut stale, mut waits) = (None, 0);
        loop {
            let token = self.token(stale.as_deref())?;
            let auth = format!("Bearer {token}");
            let sent = match (method, body) {
                ("POST", b) => self
                    .agent
                    .post(&url)
                    .header("Authorization", auth)
                    .content_type("application/json")
                    .send(b.map(Value::to_string).unwrap_or_default()),
                _ => self.agent.get(&url).header("Authorization", auth).call(),
            };
            let mut res = sent.map_err(|e| format!("Spotify: {e}"))?;
            let wait = res.headers().get("retry-after").and_then(|v| v.to_str().ok()).and_then(|v| v.parse::<u64>().ok());
            let status = res.status().as_u16();
            let text = res.body_mut().read_to_string().map_err(|e| e.to_string())?;
            let json: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
            let said = json["error"]["message"].as_str().unwrap_or(text.trim()).chars().take(200).collect::<String>();
            match status {
                200..=299 => return Ok(json),
                401 if stale.is_none() => stale = Some(token),
                401 => return Err(SIGN_IN_AGAIN.into()),
                429 if json["error"]["reason"] != "QUOTA_EXCEEDED" && waits < 3 && wait.unwrap_or(1) <= 10 => {
                    waits += 1;
                    std::thread::sleep(Duration::from_secs(wait.unwrap_or(1)));
                }
                429 => {
                    let mins = wait.unwrap_or(60).div_ceil(60);
                    return Err(format!("Spotify's request limit is used up. Try again in about {mins} min."));
                }
                403 => {
                    return Err(format!(
                        "Spotify refused ({said}). The app's owner needs Premium, and your account has to be on the app's user list."
                    ))
                }
                s => return Err(format!("Spotify answered {s}: {said}")),
            }
        }
    }

    /// Liked Songs, then every playlist you made or follow.
    pub fn playlists(&self) -> Result<Vec<SpotifyPlaylist>, String> {
        let liked = self.call("GET", "/me/tracks?limit=1", None)?;
        let count = |v: &Value| v["total"].as_u64().unwrap_or(0) as u32;
        let mut out = vec![SpotifyPlaylist { id: LIKED.into(), name: "Liked Songs".into(), owner: "you".into(), tracks: count(&liked) }];
        for page in 0..20 {
            let v = self.call("GET", &format!("/me/playlists?limit={PAGE}&offset={}", page * PAGE), None)?;
            for p in v["items"].as_array().into_iter().flatten() {
                let Some(id) = p["id"].as_str() else { continue };
                out.push(SpotifyPlaylist {
                    id: id.into(),
                    name: p["name"].as_str().unwrap_or("Untitled").into(),
                    owner: p["owner"]["display_name"].as_str().unwrap_or("").into(),
                    // `items` since 2026; older apps still get `tracks`.
                    tracks: count(if p["items"].is_object() { &p["items"] } else { &p["tracks"] }),
                });
            }
            if v["next"].is_null() {
                break;
            }
        }
        Ok(out)
    }

    /// A playlist's songs (podcast episodes left out), and how many weren't read.
    fn songs(&self, id: &str) -> Result<(Vec<Song>, u32), String> {
        if !id.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return Err("not a playlist id".into());
        }
        let path = if id == LIKED { "/me/tracks".to_string() } else { format!("/playlists/{id}/items") };
        let (mut out, mut read, mut total) = (vec![], 0, 0);
        while read < MAX_TRACKS {
            let v = self.call("GET", &format!("{path}?limit={PAGE}&offset={read}"), None)?;
            total = v["total"].as_u64().unwrap_or(0) as usize;
            for it in v["items"].as_array().into_iter().flatten() {
                out.extend(song(if it["item"].is_object() { &it["item"] } else { &it["track"] }));
            }
            read += PAGE;
            if v["next"].is_null() {
                break;
            }
        }
        Ok((out, total.saturating_sub(read) as u32))
    }

    pub fn import(&self, id: &str, library: &[TrackSummary]) -> Result<PlaylistImport, String> {
        let (songs, unread) = self.songs(id)?;
        let ids = match_songs(&songs, library);
        let tracks = songs
            .iter()
            .zip(ids)
            .map(|(s, id)| ImportedTrack {
                artist: s.artists.join(", "),
                title: s.title.clone(),
                links: if id.is_some() { vec![] } else { store_links(s) },
                id,
            })
            .collect();
        Ok(PlaylistImport { tracks, unread })
    }

    /// Save tracks as a new private playlist, in order. Songs Spotify doesn't
    /// have are reported; nothing is created when none are found.
    pub fn export(&self, name: &str, tracks: &[(String, String, f64)]) -> Result<PlaylistExport, String> {
        let (mut uris, mut missing): (Vec<String>, Vec<String>) = (vec![], vec![]);
        for (artist, title, duration) in tracks {
            match self.find(artist, title, *duration)? {
                Some(u) if uris.contains(&u) => {}
                Some(u) => uris.push(u),
                None => missing.push(format!("{artist} – {title}")),
            }
        }
        if uris.is_empty() {
            return Err("None of these songs are on Spotify, so no playlist was made.".into());
        }
        let made = self.call(
            "POST",
            "/me/playlists",
            Some(&serde_json::json!({ "name": name, "public": false, "description": "A Selecta set." })),
        )?;
        let id = made["id"].as_str().ok_or("Spotify didn't return the new playlist")?;
        for part in uris.chunks(100) {
            self.call("POST", &format!("/playlists/{id}/items"), Some(&serde_json::json!({ "uris": part })))
                .map_err(|e| format!("The playlist \"{name}\" was made, but adding its songs failed: {e}"))?;
        }
        let url =
            made["external_urls"]["spotify"].as_str().map(str::to_string).unwrap_or(format!("https://open.spotify.com/playlist/{id}"));
        Ok(PlaylistExport { url, added: uris.len() as u32, missing })
    }

    fn find(&self, artist: &str, title: &str, duration: f64) -> Result<Option<String>, String> {
        let local = Local::new(artist, title, duration);
        let first = artist.split([',', '&', '/']).next().unwrap_or(artist).trim();
        // By field, then the whole tag as free text (a YouTube title, or a remix).
        for q in [
            format!("track:{} artist:{first}", local.cores.first().map(String::as_str).unwrap_or(title)),
            clean(&format!("{first} {title}")),
        ] {
            let v = self.call("GET", &format!("/search?type=track&limit=10&q={}", pct(&q)), None)?;
            let hit = v["tracks"]["items"].as_array().into_iter().flatten().filter_map(song).find(|s| local.is(s));
            if let Some(s) = hit {
                return Ok(Some(s.uri));
            }
        }
        Ok(None)
    }
}

fn song(t: &Value) -> Option<Song> {
    if t["type"].as_str().is_some_and(|k| k != "track") {
        return None;
    }
    Some(Song {
        uri: t["uri"].as_str()?.into(),
        artists: t["artists"].as_array()?.iter().filter_map(|a| a["name"].as_str()).map(str::to_string).collect(),
        title: t["name"].as_str().filter(|n| !n.is_empty())?.into(),
        duration: t["duration_ms"].as_f64().unwrap_or(0.0) / 1000.0,
        url: t["external_urls"]["spotify"].as_str().map(str::to_string),
    })
}

fn access(reply: &Value) -> Option<(String, Instant)> {
    let life = reply["expires_in"].as_u64().unwrap_or(3600).saturating_sub(60);
    Some((reply["access_token"].as_str()?.to_string(), Instant::now() + Duration::from_secs(life)))
}

fn token_error(status: u16, reply: &Value) -> String {
    match reply["error"].as_str() {
        Some("invalid_client") => "Spotify doesn't know that client ID. Check it in Settings.".into(),
        e => format!(
            "Spotify sign-in failed ({status}{})",
            reply["error_description"].as_str().or(e).map(|d| format!(": {d}")).unwrap_or_default()
        ),
    }
}

fn random() -> Result<String, String> {
    let mut b = [0u8; 48];
    getrandom::fill(&mut b).map_err(|e| e.to_string())?;
    Ok(URL_SAFE_NO_PAD.encode(b))
}

/// Write-then-rename, so a crash can't leave half a file, and private from the start.
fn save(file: &Path, t: &Saved) -> Result<(), String> {
    let tmp = file.with_extension("tmp");
    let _ = std::fs::remove_file(&tmp);
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    let write = || -> std::io::Result<()> {
        o.open(&tmp)?.write_all(&serde_json::to_vec(t)?)?;
        std::fs::rename(&tmp, file)
    };
    write().map_err(|e| format!("Couldn't save the Spotify sign-in: {e}"))
}

/// Read one browser request. None: not the answer (a favicon, a speculative
/// connection, someone else's state), so keep waiting.
fn callback(mut stream: TcpStream, state: &str) -> Option<Result<String, String>> {
    // Accepted sockets inherit non-blocking on macOS and Windows.
    stream.set_nonblocking(false).ok()?;
    stream.set_read_timeout(Some(Duration::from_secs(2))).ok()?;
    let (mut buf, mut chunk) = (vec![], [0u8; 1024]);
    while !buf.windows(4).any(|w| w == b"\r\n\r\n") && buf.len() < 16_384 {
        match stream.read(&mut chunk) {
            Ok(n) if n > 0 => buf.extend_from_slice(&chunk[..n]),
            _ => break,
        }
    }
    let head = String::from_utf8_lossy(&buf);
    let query = head.strip_prefix("GET /callback?").and_then(|r| r.split(' ').next()).unwrap_or("");
    let get = |k: &str| query.split('&').find_map(|p| p.strip_prefix(k)?.strip_prefix('=')).map(unpct);
    let ours = get("state").as_deref() == Some(state);
    let answer = match (get("code"), get("error")) {
        _ if !ours => None,
        (Some(code), _) => Some(Ok(code)),
        (_, Some(e)) if e == "access_denied" => Some(Err("You didn't allow access on Spotify's page.".to_string())),
        (_, Some(e)) => Some(Err(format!("Spotify sign-in failed: {e}"))),
        _ => None,
    };
    let (line, text) = match &answer {
        Some(Ok(_)) => ("200 OK", "Done. You can close this tab and go back to Selecta."),
        Some(Err(_)) => ("200 OK", "Selecta wasn't connected. You can close this tab."),
        None => ("404 Not Found", "Nothing here."),
    };
    let page = format!("<!doctype html><meta charset=utf-8><title>Selecta</title><p style=\"font:16px system-ui;margin:20vh auto;text-align:center\">{text}</p>");
    let _ = write!(
        stream,
        "HTTP/1.1 {line}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{page}",
        page.len()
    );
    answer
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    fn local(id: &str, artist: &str, title: &str, duration: f64) -> TrackSummary {
        TrackSummary {
            id: id.into(),
            path: String::new(),
            artist: artist.into(),
            title: title.into(),
            album: String::new(),
            genre_tag: String::new(),
            duration,
            analyzed: true,
            bpm: None,
            key: None,
            camelot: None,
            mood: None,
            error: None,
            stems: false,
            taste: 0,
        }
    }

    fn sp(artists: &[&str], title: &str, duration: f64) -> Song {
        Song {
            uri: "spotify:track:x".into(),
            artists: artists.iter().map(|a| a.to_string()).collect(),
            title: title.into(),
            duration,
            url: None,
        }
    }

    fn same(s: Song, artist: &str, title: &str) -> bool {
        match_songs(&[s], &[local("a", artist, title, 200.0)])[0].is_some()
    }

    #[test]
    fn finds_songs_under_the_names_real_files_have() {
        assert!(same(sp(&["Dom Dolla"], "San Frandisco", 201.0), "Dom Dolla", "San Frandisco"));
        assert!(same(sp(&["Bou", "B Live"], "Closer - Radio Edit", 190.0), "Bou", "Closer (feat. B Live)"));
        // A YouTube rip: uploader as artist, the real names in the title.
        assert!(same(sp(&["Seedhe Maut"], "RED CUP", 200.0), "PENTHOUSE", "Seedhe Maut - 'RED CUP' ｜ Official Video"));
        assert!(same(sp(&["The Prodigy"], "Breathe", 200.0), "Prodigy", "Breathe ft. Someone"));
        assert!(same(sp(&["Calm"], "नमस्ते", 200.0), "Seedhe Maut, Calm", "नमस्ते [Lyric Video]"));
    }

    #[test]
    fn other_songs_and_other_versions_are_not_matches() {
        assert!(!same(sp(&["Kendrick Lamar"], "Intro", 200.0), "The xx", "Intro"));
        assert!(!same(sp(&["Gorillaz"], "New Gold", 200.0), "Gorillaz, Dom Dolla", "New Gold (feat. Tame Impala) - Dom Dolla Remix"));
        assert!(!same(sp(&["Gorillaz"], "New Gold - Monkey Remix", 200.0), "Gorillaz", "New Gold (Dom Dolla Remix)"));
        assert!(same(sp(&["Gorillaz"], "New Gold (feat. Tame Impala) - Dom Dolla Remix", 200.0), "Gorillaz", "New Gold [Dom Dolla Remix]"));
        assert!(!same(sp(&["Adele"], "Hello", 200.0), "Adele", "Hello (Live at Wembley)"));
        assert!(!same(sp(&["Kashish"], "Kashish", 200.0), "Ashish Bhatia", "Kashish"));
        assert!(same(sp(&["Kashish"], "Kashish", 200.0), "Kashish", "Kashish"));
        assert!(!same(sp(&["Dom Dolla"], "San Frandisco", 3600.0), "Dom Dolla", "San Frandisco"), "an hour-long mix isn't the song");
    }

    #[test]
    fn the_ready_copy_wins() {
        let mut lib = [local("a", "Bou", "Closer", 200.0), local("b", "Bou", "Closer", 230.0)];
        assert_eq!(match_songs(&[sp(&["Bou"], "Closer", 201.0)], &lib)[0].as_deref(), Some("a"));
        lib[0].analyzed = false;
        assert_eq!(match_songs(&[sp(&["Bou"], "Closer", 201.0)], &lib)[0].as_deref(), Some("b"));
    }

    #[test]
    fn links_are_escaped_and_only_ours_open() {
        let links = store_links(&sp(&["AC/DC"], "T.N.T. & more (Live)", 0.0));
        assert!(links[0].url.ends_with("q=AC%2FDC%20T.N.T.%20%26%20more"), "{}", links[0].url);
        assert!(links.iter().all(|l| may_open(&l.url)));
        assert!(!may_open("file:///etc/passwd") && !may_open("https://bandcamp.com.evil.example/"));
    }

    // ---------- against a fake Spotify ----------

    type Seen = Arc<Mutex<Vec<(String, String)>>>;
    /// (request line, headers + body) -> (status line extras, body)
    type Answer = Box<dyn Fn(&str, &str) -> (String, String) + Send>;

    fn fake(answer: Answer) -> (String, Seen) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let seen: Seen = Default::default();
        let log = seen.clone();
        std::thread::spawn(move || {
            for s in l.incoming() {
                let mut s = s.unwrap();
                s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let (mut buf, mut chunk) = (vec![], [0u8; 4096]);
                let text = loop {
                    let n = s.read(&mut chunk).unwrap_or(0);
                    buf.extend_from_slice(&chunk[..n]);
                    let t = String::from_utf8_lossy(&buf).into_owned();
                    let done = t.split_once("\r\n\r\n").is_some_and(|(h, b)| {
                        let len = h.lines().find_map(|l| l.to_lowercase().strip_prefix("content-length: ").and_then(|v| v.parse().ok()));
                        b.len() >= len.unwrap_or(0)
                            && (len.is_some() || !h.to_lowercase().contains("transfer-encoding: chunked") || b.ends_with("0\r\n\r\n"))
                    });
                    if done || n == 0 {
                        break t;
                    }
                };
                let (line, rest) = text.split_once("\r\n").unwrap_or((&text, ""));
                let line = line.trim_end_matches(" HTTP/1.1").to_string();
                let (status, body) = answer(&line, rest);
                log.lock().unwrap().push((line, rest.to_string()));
                let _ = write!(s, "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            }
        });
        (base, seen)
    }

    fn ok(body: &str) -> (String, String) {
        ("200 OK".into(), body.into())
    }

    struct Tmp(PathBuf);
    impl Tmp {
        fn new(name: &str) -> Self {
            let p = std::env::temp_dir().join(format!("selecta-spotify-{}-{name}.json", std::process::id()));
            let _ = std::fs::remove_file(&p);
            Tmp(p)
        }
        fn signed_in(name: &str) -> Self {
            let t = Self::new(name);
            save(&t.0, &Saved { client_id: ID.into(), refresh_token: "r1".into(), user: "me".into() }).unwrap();
            t
        }
    }
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }
    const ID: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn signs_in_with_pkce_and_keeps_the_sign_in_private() {
        let (base, seen) = fake(Box::new(|line, _| match line {
            "POST /api/token" => ok(r#"{"access_token":"a1","refresh_token":"r1","expires_in":3600}"#),
            "GET /me" => ok(r#"{"display_name":"DJ Test"}"#),
            l => panic!("unexpected {l}"),
        }));
        let tmp = Tmp::new("login");
        let sp = Spotify::at(tmp.0.clone(), &base, &base);
        let challenge = Mutex::new(String::new());
        sp.sign_in(ID, &|url| {
            let q = |k: &str| unpct(url.split(['?', '&']).find_map(|p| p.strip_prefix(&format!("{k}="))).unwrap());
            *challenge.lock().unwrap() = q("code_challenge");
            let (redirect, state) = (q("redirect_uri"), q("state"));
            let host = redirect.strip_prefix("http://").unwrap().strip_suffix("/callback").unwrap().to_string();
            std::thread::spawn(move || {
                let get = |path: String| {
                    let mut s = TcpStream::connect(&host).unwrap();
                    write!(s, "GET {path} HTTP/1.1\r\nHost: x\r\n\r\n").unwrap();
                    let mut out = String::new();
                    s.read_to_string(&mut out).unwrap();
                    out
                };
                assert!(get("/favicon.ico".into()).starts_with("HTTP/1.1 404"));
                assert!(get("/callback?code=stolen&state=wrong".into()).starts_with("HTTP/1.1 404"));
                assert!(get(format!("/callback?code=c%2F1&state={state}")).contains("go back to Selecta"));
            });
        })
        .unwrap();
        let st = sp.status(ID);
        assert_eq!((st.connected, st.user.as_deref()), (true, Some("DJ Test")));
        assert!(!sp.status("another client").connected);
        let log = seen.lock().unwrap();
        let body = log[0].1.split_once("\r\n\r\n").unwrap().1;
        let field = |k: &str| unpct(body.split('&').find_map(|p| p.strip_prefix(&format!("{k}="))).unwrap());
        assert_eq!(field("code"), "c/1");
        assert_eq!(URL_SAFE_NO_PAD.encode(Sha256::digest(field("code_verifier"))), *challenge.lock().unwrap());
        assert!(!body.contains("secret"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&tmp.0).unwrap().permissions().mode() & 0o777, 0o600);
        }
        drop(log);
        // It survives a restart, and disconnecting removes it.
        let again = Spotify::at(tmp.0.clone(), &base, &base);
        assert!(again.status(ID).connected);
        again.disconnect().unwrap();
        assert!(!again.status(ID).connected && !tmp.0.exists());
    }

    #[test]
    fn a_cancelled_sign_in_stops_waiting() {
        let tmp = Tmp::new("cancel");
        let sp = Spotify::at(tmp.0.clone(), "http://127.0.0.1:9", "http://127.0.0.1:9");
        assert!(sp.sign_in("nope", &|_| panic!("must not open")).is_err());
        assert!(sp.sign_in(ID, &|_| sp.cancel_login()).unwrap_err().contains("cancelled"));
    }

    #[test]
    fn imports_every_page_and_links_what_is_missing() {
        let (base, seen) = fake(Box::new(|line, rest| {
            if line == "POST /api/token" {
                return ok(r#"{"access_token":"a2","refresh_token":"r2","expires_in":3600}"#);
            }
            assert!(rest.to_lowercase().contains("authorization: bearer a2"));
            let t = |a: &str, n: &str| {
                format!(
                    r#"{{"item":{{"type":"track","uri":"spotify:track:{n}","name":"{n}","duration_ms":200000,"artists":[{{"name":"{a}"}}]}}}}"#
                )
            };
            match line {
                "GET /me/tracks?limit=1" => ok(r#"{"total":7,"items":[]}"#),
                "GET /me/playlists?limit=50&offset=0" => {
                    ok(r#"{"next":null,"items":[null,{"id":"p1","name":"Bangers","owner":{"display_name":"me"},"items":{"total":52}}]}"#)
                }
                "GET /playlists/p1/items?limit=50&offset=0" => {
                    ok(&format!(r#"{{"total":52,"next":"more","items":[{}]}}"#, t("Bou", "Closer")))
                }
                "GET /playlists/p1/items?limit=50&offset=50" => ok(&format!(
                    r#"{{"total":52,"next":null,"items":[{},{{"item":{{"type":"episode","uri":"e","name":"Talk"}}}},{{"item":null}}]}}"#,
                    t("Hedex", "Nowhere")
                )),
                l => panic!("unexpected {l}"),
            }
        }));
        let tmp = Tmp::signed_in("import");
        let sp = Spotify::at(tmp.0.clone(), &base, &base);
        let lists = sp.playlists().unwrap();
        assert_eq!(lists.iter().map(|p| (p.name.as_str(), p.tracks)).collect::<Vec<_>>(), [("Liked Songs", 7), ("Bangers", 52)]);
        let got = sp.import("p1", &[local("x", "Bou", "Closer", 201.0)]).unwrap();
        assert_eq!(got.tracks.iter().map(|t| t.id.as_deref()).collect::<Vec<_>>(), [Some("x"), None]);
        assert!(got.tracks[0].links.is_empty() && got.tracks[1].links.len() == 3 && got.unread == 0);
        assert!(sp.import("../me", &[]).is_err());
        // One refresh for all of it, and its rotated token was stored.
        assert_eq!(seen.lock().unwrap().iter().filter(|(l, _)| l.starts_with("POST")).count(), 1);
        assert!(std::fs::read_to_string(&tmp.0).unwrap().contains("r2"));
    }

    #[test]
    fn exports_what_spotify_has_in_order() {
        let (base, seen) = fake(Box::new(|line, _| {
            let hit = |a: &str, n: &str, u: &str| {
                format!(
                    r#"{{"tracks":{{"items":[{{"type":"track","uri":"{u}","name":"{n}","duration_ms":200000,"artists":[{{"name":"{a}"}}]}}]}}}}"#
                )
            };
            match line {
                "POST /api/token" => ok(r#"{"access_token":"a","expires_in":3600}"#),
                "POST /me/playlists" => ok(r#"{"id":"new","external_urls":{"spotify":"https://open.spotify.com/playlist/new"}}"#),
                "POST /playlists/new/items" => ok(r#"{"snapshot_id":"s"}"#),
                l if l.contains("closer") => ok(&hit("Bou", "Closer", "spotify:track:1")),
                // Only free text finds the second one; the third gets someone else's song.
                l if l.contains("track%3Asan") => ok(r#"{"tracks":{"items":[]}}"#),
                l if l.contains("san%20frandisco") => ok(&hit("Dom Dolla", "San Frandisco", "spotify:track:2")),
                l if l.contains("dubplate") => ok(&hit("Somebody Else", "Dubplate", "spotify:track:3")),
                l => panic!("unexpected {l}"),
            }
        }));
        let tmp = Tmp::signed_in("export");
        let sp = Spotify::at(tmp.0.clone(), &base, &base);
        let t = |a: &str, n: &str| (a.to_string(), n.to_string(), 200.0);
        let got =
            sp.export("Friday", &[t("Bou", "Closer"), t("Dom Dolla", "San Frandisco"), t("Me", "Dubplate"), t("Bou", "Closer")]).unwrap();
        assert_eq!((got.added, got.missing), (2, vec!["Me – Dubplate".to_string()]));
        let log = seen.lock().unwrap();
        let body = |l: &str| log.iter().find(|(x, _)| x == l).unwrap().1.clone();
        assert!(body("POST /me/playlists").contains(r#""public":false"#));
        assert!(body("POST /playlists/new/items").contains(r#"["spotify:track:1","spotify:track:2"]"#));
        drop(log);
        assert!(sp.export("Nothing", &[t("Me", "Dubplate")]).is_err());
        assert_eq!(seen.lock().unwrap().iter().filter(|(l, _)| l == "POST /me/playlists").count(), 1, "no empty playlist");
    }

    #[test]
    fn limits_and_dead_sign_ins_are_told_apart() {
        let n = AtomicU64::new(0);
        let (base, _) = fake(Box::new(move |line, _| match (line, n.fetch_add(1, Ordering::SeqCst)) {
            ("POST /api/token", i) => ok(&format!(r#"{{"access_token":"a{i}","expires_in":3600}}"#)),
            (_, 1) => ("401 Unauthorized".into(), "{}".into()),
            (_, 3) => ("429 Too Many Requests\r\nRetry-After: 0".into(), r#"{"error":{"status":429}}"#.into()),
            (_, 4) => ok(r#"{"total":1}"#),
            _ => ("429 Too Many Requests\r\nRetry-After: 600".into(), r#"{"error":{"reason":"QUOTA_EXCEEDED"}}"#.into()),
        }));
        let tmp = Tmp::signed_in("limits");
        let sp = Spotify::at(tmp.0.clone(), &base, &base);
        assert_eq!(sp.call("GET", "/x", None).unwrap()["total"], 1, "refreshed once, waited once");
        assert!(sp.call("GET", "/x", None).unwrap_err().contains("10 min"));
        assert!(sp.status(ID).connected);

        let (base, _) = fake(Box::new(|_, _| ("503 Service Unavailable".into(), "".into())));
        let sp = Spotify::at(tmp.0.clone(), &base, &base);
        assert!(sp.playlists().is_err() && sp.status(ID).connected, "an outage keeps the sign-in");
        let (base, _) = fake(Box::new(|_, _| ("400 Bad Request".into(), r#"{"error":"invalid_grant"}"#.into())));
        let sp = Spotify::at(tmp.0.clone(), &base, &base);
        assert_eq!(sp.playlists().unwrap_err(), SIGN_IN_AGAIN);
        assert!(!sp.status(ID).connected && !tmp.0.exists());
    }
}

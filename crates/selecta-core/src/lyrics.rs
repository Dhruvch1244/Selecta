//! Synced lyrics for the stage view, from LRCLIB (lrclib.net: a free,
//! open, keyless lyrics database).
//!
//! Only ever fetched when the user turns it on in Settings: it sends a
//! track's artist, title, album and length to lrclib.net. Answers (including
//! "nothing found") are cached in the library, so each song is asked about
//! once.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// One timed line of an LRC file.
#[derive(Serialize, TS, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct LyricLine {
    /// Track seconds where the line starts.
    pub t: f64,
    pub text: String,
}

/// Parse LRC (`[mm:ss.xx] text`, several stamps per line allowed) into
/// lines sorted by time. Metadata tags (`[ar:...]`) and untimed lines are skipped.
pub fn parse_lrc(lrc: &str) -> Vec<LyricLine> {
    let mut out = vec![];
    for raw in lrc.lines() {
        let mut rest = raw.trim();
        let mut stamps = vec![];
        while let Some(body) = rest.strip_prefix('[') {
            let Some(end) = body.find(']') else { break };
            let Some(t) = stamp(&body[..end]) else { break };
            stamps.push(t);
            rest = body[end + 1..].trim_start();
        }
        let text = rest.trim().to_string();
        out.extend(stamps.into_iter().map(|t| LyricLine { t, text: text.clone() }));
    }
    out.sort_by(|a, b| a.t.total_cmp(&b.t));
    out
}

/// `mm:ss`, `mm:ss.xx` or `mm:ss:xx` to seconds.
fn stamp(s: &str) -> Option<f64> {
    let (m, sec) = s.split_once(':')?;
    let m: u32 = m.trim().parse().ok()?;
    let sec = sec.replacen(':', ".", 1);
    let sec: f64 = sec.trim().parse().ok()?;
    (sec.is_finite() && sec < 60.0).then_some(m as f64 * 60.0 + sec)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    #[serde(default)]
    synced_lyrics: Option<String>,
    #[serde(default)]
    duration: Option<f64>,
    #[serde(default)]
    instrumental: bool,
}

/// What lrclib.net is asked: the tags as the library has them.
pub struct Query<'a> {
    pub artist: &'a str,
    pub title: &'a str,
    pub album: &'a str,
    pub duration: f64,
}

/// Rip junk and features that LRCLIB's titles don't carry:
/// "Pressure (feat. Tove Lo)" → "Pressure", "Song [Lyric Video]" → "Song".
pub(crate) fn clean_title(t: &str) -> String {
    let lower = t.to_lowercase();
    let mut cut = t.len();
    for pat in [" (feat", " [feat", " (ft.", " ft.", " feat.", " (official", " [official", " (lyric", " [lyric", " (audio", " | ", " ｜ "]
    {
        if let Some(i) = lower.find(pat) {
            cut = cut.min(i);
        }
    }
    t[..cut].trim().to_string()
}

/// Synced lyrics for a track: `Ok(Some(lrc))`, `Ok(None)` when lrclib has no
/// synced lyrics for it (or it's instrumental), `Err` on a network failure
/// (not cached, so it's retried later).
pub fn fetch(q: &Query) -> Result<Option<String>, String> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(8)))
        .http_status_as_error(false)
        .user_agent("Selecta (DJ app)")
        .build()
        .into();
    let title = clean_title(q.title);
    let first_artist = q.artist.split([',', '&']).next().unwrap_or(q.artist).trim();
    let good = |r: &Record| {
        r.synced_lyrics.as_deref().is_some_and(|s| !s.trim().is_empty()) && r.duration.is_none_or(|d| (d - q.duration).abs() <= 3.0)
    };

    // Exact lookup first (fast, cached server-side), with the full and then the first artist.
    for artist in [q.artist.trim(), first_artist] {
        let mut req = agent
            .get("https://lrclib.net/api/get")
            .query("artist_name", artist)
            .query("track_name", &title)
            .query("duration", format!("{}", q.duration.round() as i64));
        if !q.album.trim().is_empty() {
            req = req.query("album_name", q.album.trim());
        }
        let mut res = req.call().map_err(|e| e.to_string())?;
        match res.status().as_u16() {
            200 => {
                let r: Record =
                    serde_json::from_str(&res.body_mut().read_to_string().map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
                if r.instrumental {
                    return Ok(None);
                }
                if good(&r) {
                    return Ok(r.synced_lyrics);
                }
            }
            404 => {}
            s => return Err(format!("lrclib answered {s}")),
        }
    }
    // Then a search, for tags that don't match LRCLIB's exactly (album names, durations).
    let mut res = agent
        .get("https://lrclib.net/api/search")
        .query("track_name", &title)
        .query("artist_name", first_artist)
        .call()
        .map_err(|e| e.to_string())?;
    if res.status().as_u16() != 200 {
        return Err(format!("lrclib search answered {}", res.status()));
    }
    let hits: Vec<Record> =
        serde_json::from_str(&res.body_mut().read_to_string().map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    Ok(hits.into_iter().find(|r| good(r)).and_then(|r| r.synced_lyrics))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lrc_lines_are_timed_sorted_and_metadata_free() {
        let l = parse_lrc("[ar:Someone]\n[00:12.50] second\n[00:01.00][01:02.25]chorus\nno stamp\n[00:05:10] colon\n[xx:yy] bad");
        let got: Vec<(f64, &str)> = l.iter().map(|l| (l.t, l.text.as_str())).collect();
        assert_eq!(got, vec![(1.0, "chorus"), (5.1, "colon"), (12.5, "second"), (62.25, "chorus")]);
    }

    #[test]
    fn titles_lose_features_and_video_junk() {
        assert_eq!(clean_title("Pressure (feat. Tove Lo)"), "Pressure");
        assert_eq!(clean_title("Lose Control"), "Lose Control");
        assert_eq!(clean_title("Maina [Official Video]"), "Maina");
        assert_eq!(clean_title("'RED CUP' ｜ PENTHOUSE TAPES"), "'RED CUP'");
    }

    /// Talks to lrclib.net: `cargo test -p selecta-core lrclib -- --ignored`.
    #[test]
    #[ignore]
    fn lrclib_finds_a_well_known_song() {
        let lrc = fetch(&Query { artist: "Pendulum", title: "Watercolour", album: "", duration: 304.0 }).unwrap().expect("synced lyrics");
        let lines = parse_lrc(&lrc);
        assert!(lines.len() > 10 && lines.windows(2).all(|w| w[0].t <= w[1].t), "{} lines", lines.len());
        println!("{} lines; first: {:?}", lines.len(), lines.iter().find(|l| !l.text.is_empty()));
    }
}

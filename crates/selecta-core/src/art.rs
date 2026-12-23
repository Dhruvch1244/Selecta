//! Album covers. First the picture inside a song's file, cut square and kept
//! small, read with ffmpeg so every format that plays also shows one. In a
//! library of rips that is a video's thumbnail with its middle cut out, so,
//! when the user turns it on, the release's own cover is looked up in Apple's
//! public iTunes search (keyless) and takes its place.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use serde::Deserialize;

/// Side of a kept cover: sharp on a record's label, and in a mix's own cover.
const SIDE: u32 = 512;

/// The largest square of the middle. A 4:3 video thumbnail is a 16:9 picture
/// between two black bars: those go first.
const SQUARE: &str = "crop=iw:'if(between(iw/ih,1.3,1.4),iw*9/16,ih)',crop='min(iw,ih)':'min(iw,ih)'";

/// The cover of the song at `path` as a JPEG in `dir`, made on the first ask.
/// None when it has none. A changed file is read again.
pub fn cover(path: &Path, id: &str, dir: &Path) -> crate::Result<Option<PathBuf>> {
    let changed = std::fs::metadata(path)?.modified()?.duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
    let out = dir.join(format!("{id}-{changed}.jpg"));
    // (An empty file remembers a song without one.)
    if let Ok(m) = std::fs::metadata(&out) {
        return Ok((m.len() > 0).then_some(out));
    }
    std::fs::create_dir_all(dir)?;
    // Under a name of its own first: two asks at once never share a half-written file.
    let part = dir.join(format!("{id}-{changed}-{:?}.part.jpg", std::thread::current().id()));
    let ran = Command::new("ffmpeg")
        .args(["-v", "error", "-nostdin", "-y", "-i"])
        .arg(path)
        .args(["-map", "0:v:0", "-frames:v", "1", "-vf", &format!("{SQUARE},scale={SIDE}:{SIDE}"), "-q:v", "3"])
        .arg(&part)
        .output();
    match ran {
        // No ffmpeg: nothing learnt about the song, so nothing remembered.
        Err(_) => return Ok(None),
        Ok(o) if !o.status.success() => std::fs::write(&part, b"")?,
        Ok(_) => {}
    }
    std::fs::rename(&part, &out)?;
    Ok((std::fs::metadata(&out)?.len() > 0).then_some(out))
}

/// Apple answers about 20 questions a minute before it says 429.
pub const PACE: Duration = Duration::from_millis(3200);
/// Its stores to ask: the default (American) one, then India's, which has the
/// desi hip hop and Bollywood releases the first one misses. (Deezer's
/// search is as good, but answers nobody in India.)
const STORES: [&str; 2] = ["US", "IN"];
/// A cover any smaller is for a phone's list.
const WEB_SIDE: &str = "600x600bb";

/// Where the looked-up cover of a song is kept: by the song, not the file, so
/// two rips of it share one.
pub fn web_path(dir: &Path, artist: &str, title: &str) -> PathBuf {
    use sha2::{Digest, Sha256};
    let key = [words(&crate::lyrics::clean_title(title)).join(" "), words(artist).join(" ")].join("|");
    let hash: String = Sha256::digest(key.as_bytes()).iter().take(8).map(|b| format!("{b:02x}")).collect();
    dir.join(format!("web-{hash}.jpg"))
}

/// The words of a name, for comparing: no case, accents or punctuation.
fn words(s: &str) -> Vec<String> {
    let plain: String = s
        .to_lowercase()
        .chars()
        .map(|c| match c {
            'à'..='å' => 'a',
            'è'..='ë' => 'e',
            'ì'..='ï' => 'i',
            'ò'..='ö' | 'ø' => 'o',
            'ù'..='ü' => 'u',
            'ç' => 'c',
            'ñ' => 'n',
            '$' => 's',
            c => c,
        })
        // (An apostrophe is inside a word: "can't" and "cant" are one.)
        .filter(|c| !matches!(c, '\'' | '’'))
        .collect();
    plain.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).map(str::to_string).collect()
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
struct Hit {
    track_name: String,
    artist_name: String,
    track_time_millis: f64,
    artwork_url100: String,
}
#[derive(Deserialize)]
struct Answer {
    results: Vec<Hit>,
}

/// The hit that is this song. Another band's cover is worse than none: an
/// artist must be shared, and the title be the same, or nearly so and as long.
fn best<'a>(hits: &'a [Hit], artist: &str, title: &str, seconds: f64) -> Option<&'a Hit> {
    let want = words(&crate::lyrics::clean_title(title));
    let names: Vec<Vec<String>> = artist.split([',', '&']).map(words).filter(|n| !n.is_empty()).collect();
    let score = |h: &Hit| -> Option<f64> {
        let have = words(&crate::lyrics::clean_title(&h.track_name));
        let by = words(&h.artist_name);
        let shared = names.iter().any(|n| n.iter().all(|w| by.contains(w)));
        let same = want.iter().filter(|w| have.contains(w)).count() as f64;
        let all = (want.len() + have.iter().filter(|w| !want.contains(w)).count()) as f64;
        let alike = same / all.max(1.0);
        let off = (h.track_time_millis / 1000.0 - seconds).abs();
        (shared && !h.artwork_url100.is_empty() && (alike > 0.99 || alike >= 0.5 && off <= 4.0)).then_some(alike - off.min(60.0) / 200.0)
    };
    hits.iter().filter_map(|h| Some((score(h)?, h))).max_by(|a, b| a.0.total_cmp(&b.0)).map(|x| x.1)
}

/// Look up a song's own cover: `Ok(None)` when no store has it, `Err` when
/// they couldn't be asked (nothing learnt: ask again later). Waits `PACE`
/// after every question.
pub fn look_up(artist: &str, title: &str, seconds: f64) -> Result<Option<Vec<u8>>, String> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(12)))
        .http_status_as_error(false)
        .user_agent("Selecta (DJ app)")
        .build()
        .into();
    let get = |req: ureq::RequestBuilder<ureq::typestate::WithoutBody>| -> Result<Vec<u8>, String> {
        let mut res = req.call().map_err(|e| e.to_string())?;
        if res.status().as_u16() != 200 {
            return Err(format!("iTunes answered {}", res.status()));
        }
        res.body_mut().read_to_vec().map_err(|e| e.to_string())
    };
    let first = artist.split([',', '&']).next().unwrap_or(artist).trim();
    let term = format!("{} {first}", crate::lyrics::clean_title(title));
    for store in STORES {
        let answer = get(agent
            .get("https://itunes.apple.com/search")
            .query("term", &term)
            .query("entity", "song")
            .query("limit", "15")
            .query("country", store));
        std::thread::sleep(PACE);
        let hits: Answer = serde_json::from_slice(&answer?).map_err(|e| e.to_string())?;
        let Some(hit) = best(&hits.results, artist, title, seconds) else { continue };
        let url = hit.artwork_url100.replace("100x100bb", WEB_SIDE);
        // (Pictures come from Apple's own image host and nowhere else.)
        if !url.starts_with("https://") || !url.split('/').nth(2).is_some_and(|h| h.ends_with(".mzstatic.com")) {
            continue;
        }
        let jpeg = get(agent.get(&url))?;
        if jpeg.starts_with(&[0xff, 0xd8]) {
            return Ok(Some(jpeg));
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hit(title: &str, artist: &str, sec: f64) -> Hit {
        Hit { track_name: title.into(), artist_name: artist.into(), track_time_millis: sec * 1000.0, artwork_url100: "x".into() }
    }

    #[test]
    fn a_looked_up_cover_is_this_songs_or_none() {
        let hits = [
            hit("Pressure", "Muse", 145.0),
            hit("Pressure (feat. Tove Lo)", "Martin Garrix", 145.0),
            hit("Pressure (feat. Tove Lo) [Extended]", "Martin Garrix", 240.0),
        ];
        assert_eq!(best(&hits, "Martin Garrix, Tove Lo", "Pressure (feat. Tove Lo)", 145.2).unwrap().artist_name, "Martin Garrix");
        assert!(best(&hits[..1], "Martin Garrix, Tove Lo", "Pressure", 145.0).is_none(), "another band's song of that name");
        // The same song in another length has the same cover; a different title needs the length to agree.
        assert!(best(&[hit("Ready", "Bassjackers & L3N", 187.0)], "Bassjackers, L3N", "Ready", 197.0).is_some());
        let remix = [hit("Move Your Body (Hedex Remix)", "Öwnboss, Sevek & Hedex", 200.0), hit("Move Your Body", "Öwnboss & Sevek", 158.0)];
        assert_eq!(best(&remix, "Öwnboss, Sevek, Hedex", "Move Your Body - Hedex Remix", 200.0).unwrap().track_name, remix[0].track_name);
        assert!(best(&remix[1..], "Öwnboss, Sevek, Hedex", "Move Your Body - Hedex Remix", 200.0).is_none());
        assert!(best(&[hit("Bajenge", "Badshah & Seedhe Maut", 220.0)], "Seedhe Maut", "SRK", 177.0).is_none());
    }

    #[test]
    fn two_files_of_a_song_share_its_cover() {
        let at = |a: &str, t: &str| web_path(Path::new("/c"), a, t);
        assert_eq!(at("Sub Focus, bbyclose", "On & On (feat. bbyclose)"), at("Sub Focus, bbyclose", "On & On [feat. bbyclose]"));
        assert_ne!(at("Sub Focus", "Elevate"), at("Sub Focus", "Airplane"));
    }

    #[test]
    fn covers_are_square_kept_and_missed_once() {
        let dir = std::env::temp_dir().join(format!("selecta-art-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let ff = |args: &[&str], out: &Path| Command::new("ffmpeg").args(["-v", "error", "-y"]).args(args).arg(out).output();
        let sound = ["-f", "lavfi", "-t", "0.2", "-i", "sine"];
        let (with, without) = (dir.join("with.mp3"), dir.join("without.mp3"));
        if !ff(&sound, &without).is_ok_and(|o| o.status.success()) {
            return eprintln!("skipping: no ffmpeg");
        }
        let picture =
            ["-f", "lavfi", "-i", "color=red:s=640x360", "-frames:v", "1", "-map", "0:a", "-map", "1:v", "-disposition:v", "attached_pic"];
        ff(&[&sound[..], &picture[..]].concat(), &with).unwrap();
        let kept = dir.join("covers");
        let c = cover(&with, "a", &kept).unwrap().expect("it has a cover");
        let head = std::fs::read(&c).unwrap();
        assert_eq!(&head[..2], [0xff, 0xd8], "a JPEG");
        assert_eq!(cover(&with, "a", &kept).unwrap(), Some(c), "the same one again");
        assert_eq!(cover(&without, "b", &kept).unwrap(), None);
        assert_eq!(std::fs::read_dir(&kept).unwrap().count(), 2, "nothing half-written is left");
        std::fs::remove_dir_all(dir).ok();
    }
}

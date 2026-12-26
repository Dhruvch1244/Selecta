//! Set recording: the master mix streamed to a 16-bit WAV as it plays, plus
//! a tracklist (CUE sheet and plain text) written when the recording stops.
//!
//! The header is written with placeholder sizes and patched on `finish`, so a
//! crash mid-set still leaves the audio on disk (most players read a WAV whose
//! sizes are 0 by streaming to the end of the file).

use std::fs::File;
use std::io::{BufWriter, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::Result;

/// Folder name recordings go in, under the user's music folder. The library
/// scan skips it, so recorded sets never show up as tracks.
pub const RECORDINGS_DIR: &str = "Selecta Recordings";

pub struct WavWriter {
    out: BufWriter<File>,
    path: PathBuf,
    channels: u16,
    rate: u32,
    frames: u64,
}

impl WavWriter {
    pub fn create(path: &Path, rate: u32, channels: u16) -> Result<Self> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let mut out = BufWriter::new(File::create(path)?);
        write_header(&mut out, rate, channels, 0)?;
        Ok(Self { out, path: path.to_path_buf(), channels, rate, frames: 0 })
    }

    /// Append interleaved little-endian 16-bit samples (raw bytes, as sent
    /// over IPC). A trailing partial frame is dropped.
    pub fn append_bytes(&mut self, bytes: &[u8]) -> Result<()> {
        let frame = 2 * self.channels as usize;
        let n = bytes.len() / frame * frame;
        self.out.write_all(&bytes[..n])?;
        self.frames += (n / frame) as u64;
        Ok(())
    }

    pub fn seconds(&self) -> f64 {
        self.frames as f64 / self.rate as f64
    }

    /// Patch the header sizes and close the file.
    pub fn finish(mut self) -> Result<PathBuf> {
        self.out.flush()?;
        let data = self.frames * 2 * self.channels as u64;
        let mut f = self.out.into_inner().map_err(|e| e.into_error())?;
        f.seek(SeekFrom::Start(0))?;
        let mut w = BufWriter::new(&mut f);
        write_header(&mut w, self.rate, self.channels, data.min(u32::MAX as u64 - 36) as u32)?;
        w.flush()?;
        Ok(self.path)
    }
}

fn write_header(w: &mut impl Write, rate: u32, channels: u16, data: u32) -> Result<()> {
    let block = channels * 2;
    w.write_all(b"RIFF")?;
    w.write_all(&(36 + data).to_le_bytes())?;
    w.write_all(b"WAVEfmt ")?;
    w.write_all(&16u32.to_le_bytes())?;
    w.write_all(&1u16.to_le_bytes())?; // PCM
    w.write_all(&channels.to_le_bytes())?;
    w.write_all(&rate.to_le_bytes())?;
    w.write_all(&(rate * block as u32).to_le_bytes())?;
    w.write_all(&block.to_le_bytes())?;
    w.write_all(&16u16.to_le_bytes())?;
    w.write_all(b"data")?;
    w.write_all(&data.to_le_bytes())?;
    Ok(())
}

/// One entry of a recorded set's tracklist.
#[derive(Serialize, Deserialize, TS, Clone, Debug)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TracklistEntry {
    /// Seconds from the start of the recording.
    pub at: f64,
    pub artist: String,
    pub title: String,
    /// How it came in (transition kind), if known.
    pub how: Option<String>,
}

/// A song as a record shop writes it: "It's That Time (FISHER Remix)", not
/// "It's That Time - FISHER Remix", and no guest named twice.
pub fn song_name(artist: &str, title: &str) -> String {
    let mut artists: Vec<&str> = vec![];
    for a in artist.split(", ").map(str::trim).filter(|a| !a.is_empty()) {
        if !artists.iter().any(|x| x.eq_ignore_ascii_case(a)) {
            artists.push(a);
        }
    }
    let mut title = title.trim().to_string();
    if let Some((song, version)) = title.rsplit_once(" - ") {
        let last = version.trim_end_matches(')').rsplit(' ').next().unwrap_or("").to_lowercase();
        if ["remix", "edit", "mix", "version", "vip", "bootleg", "rework", "remaster", "remastered"].contains(&last.as_str())
            && !song.trim().is_empty()
        {
            title = format!("{} ({})", song.trim(), version.trim());
        }
    }
    // "(feat. X)" and "(with X)" go when X stands among the artists already.
    for open in ["(feat. ", "(ft. ", "(with ", "[feat. "] {
        let Some(from) = title.find(open) else { continue };
        let Some(len) = title[from..].find([')', ']']) else { continue };
        let guest = &title[from + open.len()..from + len];
        if guest.split(['&', ',']).all(|g| artists.iter().any(|a| a.eq_ignore_ascii_case(g.trim()))) {
            title = format!("{} {}", title[..from].trim_end(), title[from + len + 1..].trim_start()).trim().to_string();
        }
    }
    if artists.is_empty() {
        return title;
    }
    format!("{} - {title}", artists.join(", "))
}

fn stamp(at: f64) -> String {
    let s = at.max(0.0);
    format!("{:02}:{:02}", (s / 60.0) as u64, (s % 60.0) as u64)
}

/// CUE sheet for the WAV: lets players and Mixcloud-style uploads show track changes.
pub fn cue_sheet(wav: &Path, title: &str, entries: &[TracklistEntry]) -> String {
    let file = wav.file_name().map(|f| f.to_string_lossy().into_owned()).unwrap_or_default();
    let q = |s: &str| s.replace('"', "'");
    let mut s = format!("PERFORMER \"Selecta\"\nTITLE \"{}\"\nFILE \"{}\" WAVE\n", q(title), q(&file));
    for (i, e) in entries.iter().enumerate() {
        let at = e.at.max(0.0);
        let (m, sec) = ((at / 60.0) as u64, at % 60.0);
        let frames = ((sec.fract()) * 75.0) as u64; // CUE frames: 1/75 s
        s += &format!(
            "  TRACK {:02} AUDIO\n    TITLE \"{}\"\n    PERFORMER \"{}\"\n    INDEX 01 {:02}:{:02}:{:02}\n",
            i + 1,
            q(&e.title),
            q(&e.artist),
            m,
            sec as u64,
            frames
        );
    }
    s
}

/// Plain tracklist ("00:00 Artist - Title"), ready to paste under a mix.
pub fn tracklist_text(title: &str, entries: &[TracklistEntry]) -> String {
    let mut s = format!("{title}\n\n");
    for e in entries {
        s += &format!("{} {}", stamp(e.at), song_name(&e.artist, &e.title));
        if let Some(h) = e.how.as_deref().filter(|h| !h.is_empty() && *h != "start") {
            s += &format!("  ({})", h.replace('_', " "));
        }
        s.push('\n');
    }
    s
}

/// ffmpeg's metadata file: the set's title and a chapter per song.
pub fn chapters(title: &str, entries: &[TracklistEntry], seconds: f64) -> String {
    let q = |s: &str| {
        s.chars().fold(String::new(), |mut o, c| {
            match c {
                '=' | ';' | '#' | '\\' => o.extend(['\\', c]),
                '\n' | '\r' => o.push(' '),
                _ => o.push(c),
            }
            o
        })
    };
    let ms = |at: f64| (at.clamp(0.0, seconds) * 1000.0).round() as u64;
    // (An ffmetadata value may hold a line break when it is escaped: the tracklist reads as one.)
    let list = tracklist_text(title, entries)
        .split_once("\n\n")
        .map_or(String::new(), |(_, l)| l.trim_end().lines().map(q).collect::<Vec<_>>().join("\\\n"));
    let mut s = format!(";FFMETADATA1\ntitle={0}\nalbum={0}\nartist=Selecta\nalbum_artist=Selecta\ncomment={list}\n", q(title));
    for (i, e) in entries.iter().enumerate() {
        let (from, to) = (ms(e.at), entries.get(i + 1).map_or(ms(seconds), |n| ms(n.at)));
        if to > from {
            s += &format!("[CHAPTER]\nTIMEBASE=1/1000\nSTART={from}\nEND={to}\ntitle={}\n", q(&song_name(&e.artist, &e.title)));
        }
    }
    s
}

/// Half-made MP3s in `dir`: the app was closed while ffmpeg was at work. Only
/// our own names, and only an hour old: another window may be making one now.
pub fn clear_leftovers(dir: &Path) {
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let old = e.metadata().and_then(|m| m.modified()).is_ok_and(|t| t.elapsed().is_ok_and(|d| d.as_secs() > 3600));
        if name.starts_with("Selecta ") && (name.ends_with(".part.mp3") || name.ends_with(".chapters")) && old {
            std::fs::remove_file(e.path()).ok();
        }
    }
}

/// A 320 kbps MP3 next to the WAV, with a chapter per song, and the mix's cover
/// inside when its picture lies next to the WAV (`.jpg`). Needs ffmpeg.
/// Written under another name first, so a failed one is never left behind.
pub fn mp3(wav: &Path, title: &str, entries: &[TracklistEntry], seconds: f64) -> std::result::Result<PathBuf, String> {
    let (out, part, meta) = (wav.with_extension("mp3"), wav.with_extension("part.mp3"), wav.with_extension("chapters"));
    std::fs::write(&meta, chapters(title, entries, seconds)).map_err(|e| e.to_string())?;
    let cover = wav.with_extension("jpg");
    let mut ffmpeg = std::process::Command::new("ffmpeg");
    ffmpeg.args(["-v", "error", "-nostdin", "-y", "-i"]).arg(wav).args(["-f", "ffmetadata", "-i"]).arg(&meta);
    if cover.exists() {
        ffmpeg.arg("-i").arg(&cover).args(["-map", "2:v", "-c:v", "copy", "-disposition:v", "attached_pic"]);
        ffmpeg.args(["-metadata:s:v", "title=Album cover", "-metadata:s:v", "comment=Cover (front)"]);
    }
    let ran = ffmpeg
        .args(["-map", "0:a", "-map_metadata", "1", "-map_chapters", "1", "-c:a", "libmp3lame", "-b:a", "320k", "-id3v2_version", "3"])
        .arg(&part)
        .output();
    std::fs::remove_file(&meta).ok();
    let done = match ran {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Err("ffmpeg isn't installed".to_string()),
        Err(e) => Err(e.to_string()),
        Ok(o) if !o.status.success() => {
            Err(String::from_utf8_lossy(&o.stderr).lines().last().unwrap_or("ffmpeg failed").chars().take(200).collect())
        }
        Ok(_) => std::fs::rename(&part, &out).map_err(|e| e.to_string()),
    };
    if done.is_err() {
        std::fs::remove_file(&part).ok();
    }
    done.map(|()| out)
}

/// A file name safe on every OS from a set title and a timestamp.
pub fn file_stem(title: &str, when: &str) -> String {
    let clean: String = title.chars().map(|c| if c.is_alphanumeric() || c == ' ' || c == '-' { c } else { ' ' }).collect();
    let clean = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    if clean.is_empty() {
        format!("Selecta {when}")
    } else {
        format!("Selecta {when} {}", clean.chars().take(60).collect::<String>())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wav_header_is_patched_with_the_real_sizes() {
        let dir = std::env::temp_dir().join(format!("selecta-rec-{}", std::process::id()));
        let path = dir.join("t.wav");
        let mut w = WavWriter::create(&path, 48000, 2).unwrap();
        let frame: Vec<u8> = [1000i16, -1000].iter().flat_map(|s| s.to_le_bytes()).collect();
        let mut bytes = Vec::new();
        for _ in 0..480 {
            bytes.extend_from_slice(&frame);
        }
        bytes.push(7); // partial frame: dropped
        w.append_bytes(&bytes).unwrap();
        assert!((w.seconds() - 0.01).abs() < 1e-9);
        w.finish().unwrap();
        let f = std::fs::read(&path).unwrap();
        assert_eq!(f.len(), 44 + 480 * 4);
        assert_eq!(&f[0..4], b"RIFF");
        assert_eq!(u32::from_le_bytes(f[4..8].try_into().unwrap()), 36 + 480 * 4);
        assert_eq!(u32::from_le_bytes(f[24..28].try_into().unwrap()), 48000);
        assert_eq!(u32::from_le_bytes(f[40..44].try_into().unwrap()), 480 * 4);
        assert_eq!(i16::from_le_bytes([f[44], f[45]]), 1000);
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn only_old_half_made_mp3s_are_cleared() {
        let dir = std::env::temp_dir().join(format!("selecta-leftovers-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let old = std::time::SystemTime::now() - std::time::Duration::from_secs(7200);
        let names = ["Selecta a.part.mp3", "Selecta a.chapters", "Selecta a.mp3", "Selecta a.wav", "mine.part.mp3"];
        for n in names {
            std::fs::File::create(dir.join(n)).unwrap().set_modified(old).unwrap();
        }
        std::fs::write(dir.join("Selecta b.part.mp3"), b"").unwrap();
        clear_leftovers(&dir);
        let mut left: Vec<String> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        left.sort();
        std::fs::remove_dir_all(&dir).ok();
        assert_eq!(left, ["Selecta a.mp3", "Selecta a.wav", "Selecta b.part.mp3", "mine.part.mp3"]);
    }

    #[test]
    fn an_mp3_carries_a_chapter_per_song() {
        let entry = |at: f64, title: &str| TracklistEntry { at, artist: "A=B".into(), title: title.into(), how: None };
        let e = [entry(0.0, "One"), entry(1.0, "Two; #2")];
        let text = chapters("Set", &e, 2.0);
        assert!(text.contains("START=0\nEND=1000\ntitle=A\\=B - One\n"), "{text}");
        assert!(text.contains("START=1000\nEND=2000\ntitle=A\\=B - Two\\; \\#2\n"), "{text}");
        let dir = std::env::temp_dir().join(format!("selecta-mp3-{}", std::process::id()));
        let mut w = WavWriter::create(&dir.join("t.wav"), 48000, 2).unwrap();
        w.append_bytes(&vec![0; 2 * 48000 * 4]).unwrap();
        let wav = w.finish().unwrap();
        std::process::Command::new("ffmpeg")
            .args(["-v", "error", "-f", "lavfi", "-i", "color=red:s=64x64", "-frames:v", "1"])
            .arg(wav.with_extension("jpg"))
            .output()
            .ok();
        let out = match mp3(&wav, "Set", &e, 2.0) {
            Ok(p) => p,
            Err(why) => return eprintln!("skipping: {why}"),
        };
        let probe = std::process::Command::new("ffprobe").args(["-v", "error", "-show_chapters", "-show_streams"]).arg(&out).output();
        if let Ok(p) = probe {
            let p = String::from_utf8_lossy(&p.stdout).into_owned();
            assert_eq!(p.matches("[CHAPTER]").count(), 2, "{p}");
            assert!(p.contains("TAG:title=A=B - Two; #2"), "{p}");
            assert!(p.contains("DISPOSITION:attached_pic=1"), "the cover is inside: {p}");
        }
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 3, "only the WAV, its cover and the MP3");
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn songs_are_named_as_on_a_record() {
        assert_eq!(
            song_name("Marlon Hoffstadt, FISHER", "It's That Time - FISHER Remix"),
            "Marlon Hoffstadt, FISHER - It's That Time (FISHER Remix)"
        );
        assert_eq!(
            song_name("Sunday Scaries, Kaleena Zanders", "Dance No More (with Kaleena Zanders)"),
            "Sunday Scaries, Kaleena Zanders - Dance No More"
        );
        assert_eq!(song_name("A, a, B", "One (feat. C)"), "A, B - One (feat. C)");
        assert_eq!(song_name("ShockOne, Hayley", "Gone (feat. Hayley) [ShockOne Remix]"), "ShockOne, Hayley - Gone [ShockOne Remix]");
        assert_eq!(song_name("Phibes", "Left - Right"), "Phibes - Left - Right");
        assert_eq!(song_name("", "Alone"), "Alone");
    }

    #[test]
    fn tracklists_carry_timestamps() {
        let e = vec![
            TracklistEntry { at: 0.0, artist: "A".into(), title: "One".into(), how: Some("start".into()) },
            TracklistEntry { at: 125.5, artist: "B \"x\"".into(), title: "Two".into(), how: Some("double_drop".into()) },
        ];
        let t = tracklist_text("Set", &e);
        assert!(t.contains("00:00 A - One\n"));
        assert!(t.contains("02:05 B \"x\" - Two  (double drop)"));
        let c = cue_sheet(Path::new("/x/rec.wav"), "Set", &e);
        assert!(c.contains("FILE \"rec.wav\" WAVE"));
        assert!(c.contains("INDEX 01 02:05:37"));
        assert!(c.contains("PERFORMER \"B 'x'\""));
        assert_eq!(file_stem("DnB / Rapid: fire!", "2026-12-20 1200"), "Selecta 2026-12-20 1200 DnB Rapid fire");
    }
}

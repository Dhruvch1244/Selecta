//! Songs bought for a playlist, picked up from the Downloads folder.
//!
//! Selecta never gets audio from Spotify (its streams are DRM-protected and
//! its terms forbid saving them). A playlist import lists the songs the
//! library is missing with links to shops that sell the file. Bought files
//! land in Downloads: this finds the ones that are those songs (by their
//! tags, or "Artist - Title" names) and copies them into the music folder.
//! Nothing is moved or deleted, and nothing goes over the network.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::library::{read_tags, AUDIO_EXTS};
use crate::spotify::same_song;

/// A song the library is missing.
#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct WantedSong {
    pub artist: String,
    pub title: String,
}

/// A file copied into the music folder for one of the wanted songs.
#[derive(Serialize, TS, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PickedUp {
    pub artist: String,
    pub title: String,
    pub from: String,
    pub to: String,
}

fn audio_files(dir: &Path, depth: u32, out: &mut Vec<PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() {
            // Shops unzip albums into a folder of their own: one level down is enough.
            if depth > 0 && !p.file_name().is_some_and(|n| n.to_string_lossy().starts_with('.')) {
                audio_files(&p, depth - 1, out);
            }
        } else if p.extension().and_then(|x| x.to_str()).is_some_and(|x| AUDIO_EXTS.contains(&x.to_ascii_lowercase().as_str())) {
            out.push(p);
        }
    }
}

/// The files in `downloads` (and its folders, one level down) that are the wanted songs.
pub fn find(downloads: &Path, wanted: &[WantedSong]) -> Vec<(usize, PathBuf)> {
    let mut files = vec![];
    audio_files(downloads, 1, &mut files);
    files.sort();
    let mut found: Vec<(usize, PathBuf)> = vec![];
    for f in files {
        let (artist, title, ..) = read_tags(&f);
        if let Some(i) = wanted.iter().position(|w| same_song(&artist, &title, &w.artist, &w.title)) {
            if !found.iter().any(|(j, _)| *j == i) {
                found.push((i, f));
            }
        }
    }
    found
}

/// Copy what `find` found into `music_dir/Selecta imports`, keeping the file
/// names (a number is added when one is taken). Returns what was copied.
pub fn pick_up(downloads: &Path, music_dir: &Path, wanted: &[WantedSong]) -> Result<Vec<PickedUp>, String> {
    let into = music_dir.join("Selecta imports");
    let found = find(downloads, wanted);
    if found.is_empty() {
        return Ok(vec![]);
    }
    std::fs::create_dir_all(&into).map_err(|e| format!("couldn't make {}: {e}", into.display()))?;
    let mut out = vec![];
    for (i, from) in found {
        let name = from.file_name().map(|n| n.to_owned()).unwrap_or_default();
        let mut to = into.join(&name);
        let mut n = 2;
        while to.exists() {
            let stem = from.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
            let ext = from.extension().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
            to = into.join(format!("{stem} ({n}).{ext}"));
            n += 1;
        }
        std::fs::copy(&from, &to).map_err(|e| format!("couldn't copy {}: {e}", from.display()))?;
        out.push(PickedUp {
            artist: wanted[i].artist.clone(),
            title: wanted[i].title.clone(),
            from: from.display().to_string(),
            to: to.display().to_string(),
        });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_up_bought_songs_by_name_and_leaves_the_rest() {
        let root = std::env::temp_dir().join(format!("selecta-dl-{}", std::process::id()));
        let (dl, music) = (root.join("Downloads"), root.join("Music"));
        std::fs::create_dir_all(dl.join("Sub Focus - Solar (Bandcamp)")).unwrap();
        std::fs::create_dir_all(&music).unwrap();
        // Untagged files: the name says who and what (as a shop names them).
        std::fs::write(dl.join("Sub Focus - Solar (Bandcamp)").join("Sub Focus - Solar.flac"), b"not audio").unwrap();
        std::fs::write(dl.join("Hedex - Now U See Me (Extended Mix).mp3"), b"not audio").unwrap();
        std::fs::write(dl.join("Someone - Something Else.mp3"), b"not audio").unwrap();
        std::fs::write(dl.join("invoice.pdf"), b"%PDF").unwrap();
        let wanted = vec![
            WantedSong { artist: "Sub Focus".into(), title: "Solar".into() },
            WantedSong { artist: "Hedex".into(), title: "Now U See Me".into() },
            WantedSong { artist: "Pendulum".into(), title: "Watercolour".into() },
        ];
        let got = pick_up(&dl, &music, &wanted).unwrap();
        let mut titles: Vec<&str> = got.iter().map(|p| p.title.as_str()).collect();
        titles.sort();
        assert_eq!(titles, ["Now U See Me", "Solar"], "{got:?}");
        assert!(got.iter().all(|p| Path::new(&p.to).starts_with(music.join("Selecta imports")) && Path::new(&p.to).is_file()));
        // Copied, not moved: the download is still there.
        assert!(dl.join("Hedex - Now U See Me (Extended Mix).mp3").is_file());
        // A second pick-up doesn't overwrite the first copy.
        let again = pick_up(&dl, &music, &wanted[..1]).unwrap();
        assert!(again[0].to.ends_with("Sub Focus - Solar (2).flac"), "{again:?}");
        std::fs::remove_dir_all(&root).unwrap();
    }
}

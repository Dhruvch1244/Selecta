//! A prompt read against the library it is asked of: the folders it names (a
//! folder is how most people keep a playlist), whether the artist or folder it
//! asks for can fill a set by itself, and so how long that set can be.
//! `intent::parse` knows words only; this knows what there is to play.

use std::collections::BTreeMap;

use crate::genres::{self, has_phrase, norm, pad};
use crate::intent::{self, Intent};
use crate::planner::{self, Candidate};

/// Folder names that say nothing about what's in them.
const PLAIN: [&str; 6] = ["music", "downloads", "songs", "audio", "tracks", "media"];
/// Fewer songs than this is an album folder or a stray, not a playlist, and too few for a set.
const ENOUGH: usize = 5;

/// The folders a file sits in, as normalised names, nearest first.
fn folders_of(path: &str) -> impl Iterator<Item = String> + '_ {
    path.rsplit(['/', '\\']).skip(1).map(norm).filter(|f| !f.is_empty())
}

pub(crate) fn in_folder(path: &str, folders: &[String]) -> bool {
    !folders.is_empty() && folders_of(path).any(|f| folders.contains(&f))
}

/// By one of these (normalised) artists, alone or with others.
pub(crate) fn is_by(artist: &str, asked: &[String]) -> bool {
    !asked.is_empty() && {
        let names = genres::split_artists(artist);
        asked.iter().any(|a| names.iter().any(|n| n == a || n.contains(a.as_str())))
    }
}

/// Whether the prompt names this folder: in full, by all its words when there are three or more
/// ("weird bass music with voices"), or by its first two where they don't just name a genre.
fn names_folder(text: &str, folder: &str) -> bool {
    let words: Vec<&str> = folder.split(' ').collect();
    // ("dnb" asks for every DnB song there is, not only for those in the folder of that name.)
    if words.len() == 1 && (PLAIN.contains(&folder) || intent::names_genre(folder)) {
        return false;
    }
    let start = words[..words.len().min(2)].join(" ");
    has_phrase(text, folder)
        // "Hard Style", and a prompt that says hardstyle.
        || words.len() == 2 && has_phrase(text, &words.concat())
        || words.len() >= 3 && (words.iter().all(|w| has_phrase(text, w)) || !intent::names_genre(&start) && has_phrase(text, &start))
}

/// `intent::parse`, plus what only the library can tell.
pub fn read(prompt: &str, library: &[Candidate]) -> Intent {
    let artists: Vec<String> = library.iter().map(|c| c.track.artist.clone()).collect();
    let mut it = intent::parse(prompt, &artists);
    let text = pad(prompt);

    let mut held: BTreeMap<String, usize> = BTreeMap::new();
    for c in library {
        // (The folder it is in, not those above: "Music" holds everything.)
        if let Some(f) = folders_of(&c.track.path).next() {
            *held.entry(f).or_default() += 1;
        }
    }
    it.folders = held.into_iter().filter(|(f, n)| *n >= ENOUGH && names_folder(&text, f)).map(|(f, _)| f).collect();

    let songs = planner::one_each(library, &it.folders);
    let asked: Vec<&&Candidate> =
        songs.iter().filter(|c| in_folder(&c.track.path, &it.folders) || is_by(&c.track.artist, &it.artists)).collect();
    if it.folders.is_empty() {
        // "hip hop set, Seedhe Maut and desi hip hop" and "in the style of" want others beside them.
        let company = ["style", "like", "vibe", "vibes", "type", "similar"].iter().any(|w| has_phrase(&text, w));
        it.alone = !it.artists.is_empty() && !it.rapid && !company && !intent::names_genre(prompt);
    } else {
        // The folder's own words named genres ("weird bass music" isn't dubstep): go by its songs,
        // and by what the rest of the prompt asks for beside them.
        let mut rest = text;
        for w in it.folders.iter().flat_map(|f| f.split(' ')).chain(["music"]) {
            rest = rest.replace(&format!(" {w} "), " ");
        }
        for f in &it.folders {
            rest = rest.replace(&format!(" {} ", f.replace(' ', "")), " ");
        }
        let mut genres = intent::parse(&rest, &artists).genres;
        let share = |g: &str| {
            let of: Vec<_> = asked.iter().filter(|c| in_folder(&c.track.path, &it.folders)).collect();
            of.iter().filter(|c| main_genre(c) == Some(g)).count() as f64 / of.len().max(1) as f64
        };
        it.alone = genres.keys().all(|g| share(g) > 0.1);
        for p in genres::PROFILES {
            if genres.is_empty() && share(p.id) >= 0.5 {
                genres.insert(p.id.into(), 1.0);
                break;
            }
        }
        it.genres = genres;
        it.retitle();
    }
    if asked.len() < ENOUGH {
        it.alone = false;
    }
    if it.alone {
        let fills = asked.len() as f64 * crate::compose::song_secs(&it) / 60.0;
        if !it.duration_explicit {
            it.duration_min = it.duration_min.min(fills.round()).max(5.0);
        } else if fills < 0.7 * it.duration_min {
            // Asked for longer than that lasts: others come in.
            it.alone = false;
        }
    }
    it
}

pub(crate) fn main_genre(c: &Candidate) -> Option<&str> {
    c.genres.iter().max_by(|a, b| a.1.total_cmp(b.1)).map(|(g, _)| g.as_str())
}

/// A style of music the prompt names that no genre profile covers.
pub(crate) fn unknown_style(prompt: &str) -> Option<&'static str> {
    const STYLES: [&str; 13] =
        ["rock", "metal", "jazz", "classical", "country", "k pop", "kpop", "blues", "folk", "punk", "indie", "reggae", "gospel"];
    let text = pad(prompt);
    // "Rock the party" asks for no rock.
    let verb = ["the", "this", "my", "our", "it"].iter().any(|w| has_phrase(&text, &format!("rock {w}")));
    STYLES.into_iter().find(|s| has_phrase(&text, s) && !(*s == "rock" && verb))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The test library's songs, copied into folders: (folder, artist, genre, how many).
    fn library(of: &[(&str, &str, &str, usize)]) -> Vec<Candidate> {
        let base = &crate::planner::tests::library()[0];
        let mut out = vec![];
        for (folder, artist, genre, n) in of {
            for i in 0..*n {
                let mut c = base.clone();
                c.track.id = format!("{folder}{artist}{i}");
                c.track.title =
                    format!("{} {}", ["Aurora", "Bricks", "Cinder", "Delta", "Ember", "Falcon", "Glass"][i % 7], artist.len() * 100 + i);
                c.track.path = format!("/home/me/Music/{folder}/{i} {artist}.mp3");
                c.track.artist = artist.to_string();
                c.genres = [(genre.to_string(), 1.0)].into();
                out.push(c);
            }
        }
        out
    }

    fn mine() -> Vec<Candidate> {
        library(&[
            ("DnB", "Someone", "dnb", 20),
            ("Weird Bass Voices", "Else", "dnb", 20),
            ("Tech House", "Third", "house", 20),
            ("Liked Songs", "Seedhe Maut", "desi_hiphop", 10),
            ("Liked Songs", "Fourth", "pop", 14),
            ("Hard Style", "Fifth", "edm", 14),
        ])
    }

    #[test]
    fn a_folder_is_a_playlist() {
        let lib = mine();
        // "Bass music" read as dubstep: a library's own playlist name got a 7-song dubstep set.
        for p in ["weird bass voices set", "weird bass music with voices", "party with my Weird Bass"] {
            let it = read(p, &lib);
            assert_eq!(it.folders, ["weird bass voices"], "{p}");
            assert_eq!(it.genres.keys().collect::<Vec<_>>(), ["dnb"], "{p}");
            assert!(it.alone, "{p}");
        }
        assert_eq!(read("tech house set", &lib).folders, ["tech house"]);
        for p in ["hardstyle set", "hard style"] {
            let it = read(p, &lib);
            assert!(it.folders == ["hard style"] && it.alone && it.genres.contains_key("edm"), "{p}: {it:?}");
        }
        assert_eq!(read("my liked songs, 20 min", &lib).folders, ["liked songs"]);
        // A genre is every song of it, and a folder's words in passing name nothing.
        for p in ["dnb set", "bass music", "music for the car", "songs we all liked"] {
            assert!(read(p, &lib).folders.is_empty(), "{p}");
        }
        // Something else asked for beside it: not the folder alone.
        assert!(!read("tech house into hip hop", &lib).alone);
    }

    #[test]
    fn an_artists_set_is_the_artist_for_as_long_as_they_last() {
        let lib = mine();
        let it = read("seedhe maut set", &lib);
        assert!(it.alone && !it.duration_explicit);
        assert!((10.0..20.0).contains(&it.duration_min), "{}", it.duration_min);
        // Company asked for, or more time than there are songs: others come in.
        for p in ["seedhe maut and other hip hop", "something like seedhe maut", "seedhe maut set 1 hour"] {
            assert!(!read(p, &lib).alone, "{p}");
        }
        assert_eq!(read("seedhe maut set 1 hour", &lib).duration_min, 60.0);
        assert!(!read("something by nobody we have", &lib).alone);
    }

    #[test]
    fn a_style_with_no_profile_is_known_as_such() {
        assert_eq!(unknown_style("a set of rock songs"), Some("rock"));
        assert_eq!(unknown_style("rock the party"), None);
        assert_eq!(unknown_style("dnb set"), None);
    }
}

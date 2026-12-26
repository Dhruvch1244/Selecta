//! Prompt -> set intent, by rules. Instant and fully local; the AI layer (a
//! later PR) refines vague prompts *on top of* this and never overrides an
//! explicit ask: a prompt saying "DnB" stays DnB whatever a model guesses.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::genres::{self, has_phrase, pad};

#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Energy {
    Chill,
    Normal,
    Party,
    Crazy,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Intent {
    pub prompt: String,
    /// Genre id -> weight 0..1.
    pub genres: BTreeMap<String, f64>,
    /// Normalised artist names the prompt asked for.
    pub artists: Vec<String>,
    /// Library folders the prompt names, normalised (see `request.rs`).
    #[serde(default)]
    pub folders: Vec<String>,
    /// Those artists or folders are the whole set: there is enough of them, and nothing else was asked for.
    #[serde(default)]
    pub alone: bool,
    /// "Tech house into hardstyle, then dnb": each leg as a request of its own, in order.
    /// Empty when the set is one thing. `duration_min` of a leg is its share of the whole.
    #[serde(default)]
    pub parts: Vec<Intent>,
    pub energy: Energy,
    /// 0..1: how adventurous transitions are (and, later, how much FX).
    pub chaos: f64,
    /// Energy-arc shape: rave | party | journey | hype | chill.
    pub arc: String,
    pub duration_min: f64,
    pub duration_explicit: bool,
    pub title: String,
    /// One-line description, filled in by the AI layer when available.
    pub vibe: Option<String>,
    /// Quick-mix pacing: ~30-45 s per track, drop to drop, lots of double
    /// drops ("hedex style", "quick mix", "rapid fire").
    #[serde(default)]
    pub rapid: bool,
    /// 0..1 appetite for stem moves (acapella builds, bootlegs, mashups).
    #[serde(default)]
    pub mashups: f64,
    /// Long, seamless blends; cuts and turntable tricks kept to a minimum.
    #[serde(default)]
    pub smooth: bool,
    /// Turntable tricks wanted: rewinds, backspins, brakes, loop rolls.
    #[serde(default)]
    pub turntablism: bool,
    /// The kind of DJ mixing it (see `styles.rs`); None goes by the genre alone.
    #[serde(default)]
    pub style: Option<String>,
}

const SYNONYMS: &[(&str, &[&str])] = &[
    ("dnb", &["dnb", "d&b", "drum and bass", "drum & bass", "drum n bass", "jungle", "neuro", "neurofunk", "liquid", "jump up"]),
    (
        "bollywood",
        &[
            "bollywood",
            "bolly",
            "hindi",
            "filmi",
            "shaadi",
            "wedding",
            "sangeet",
            "baraat",
            "mehendi",
            "dandiya",
            "garba",
            "desi party",
            "indian",
        ],
    ),
    ("punjabi", &["punjabi", "bhangra", "pind", "jatt"]),
    ("desi_hiphop", &["desi hip hop", "desi hiphop", "dhh", "indian hip hop", "hindi rap", "desi rap", "gully"]),
    ("hiphop", &["hip hop", "hiphop", "rap", "boom bap", "drill", "grime"]),
    ("trap", &["trap", "phonk", "rage"]),
    ("house", &["house", "tech house", "deep house", "garage", "disco"]),
    ("techno", &["techno", "warehouse", "berghain", "acid"]),
    ("trance", &["trance", "psytrance", "psy"]),
    ("edm", &["edm", "festival", "big room", "mainstage", "hardstyle"]),
    ("dubstep", &["dubstep", "riddim", "bass music", "brostep"]),
    ("pop", &["pop", "top 40", "hits", "radio"]),
    ("rnb", &["r&b", "rnb", "soul", "slow jams"]),
    ("lofi", &["lofi", "lo fi", "study", "chillhop", "ambient"]),
    ("afro", &["afrobeats", "amapiano", "afro", "reggaeton", "latin", "dancehall"]),
];
const CRAZY: &[&str] = &[
    "crazy",
    "insane",
    "mental",
    "hard",
    "heavy",
    "banger",
    "bangers",
    "rave",
    "wild",
    "savage",
    "filthy",
    "madness",
    "lit",
    "chaos",
    "psycho",
    "nuts",
    "aggressive",
    "hype",
    "turn up",
    "go off",
    "mosh",
    "peak",
];
const CHILL: &[&str] = &[
    "chill",
    "chilled",
    "chilling",
    "relax",
    "relaxed",
    "relaxing",
    "laid back",
    "laidback",
    "unwind",
    "lounge",
    "easy listening",
    "focus",
    "mellow",
    "soft",
    "calm",
    "study",
    "sunday",
    "late night",
    "sunset",
    "rainy",
    "sleep",
    "cozy",
    "smooth",
    "dinner",
    "background",
];
const WARM_UP: &[&str] = &["warm up", "warmup", "warm-up", "opening set", "early set", "early doors", "opener"];
const PARTY: &[&str] = &[
    "friends",
    "party",
    "pregame",
    "pre game",
    "guests",
    "house party",
    "celebration",
    "birthday",
    "get together",
    "gathering",
    "drinks",
    "club",
    "night out",
];

/// Quick-mix pacing. Hedex is the reference: a tune rarely plays a minute
/// before the next one is dropped on top of it.
const RAPID: &[&str] = &[
    "hedex",
    "rapid",
    "rapid fire",
    "quick mix",
    "quick mixing",
    "quickfire",
    "quick fire",
    "fast mix",
    "fast mixing",
    "fast cuts",
    "quick cuts",
    "chop",
    "chopping",
    // (Not "double drops": that names a move, and a set of 25-second songs isn't what it asks for.)
    "drop to drop",
    "no waiting",
];
const MASHUP: &[&str] = &[
    "mashup",
    "mashups",
    "mash up",
    "bootleg",
    "bootlegs",
    "acapella",
    "acapellas",
    "a cappella",
    "vocals over",
    "vocal over",
    "remix",
    "edits",
    "blend vocals",
    "stems",
    "vocals of",
    "over other song",
    "over other songs",
    "over another song",
    "layer",
    "layers",
    "layered",
    "loops",
    "looping",
    "callback",
    "callbacks",
    "tease",
    "teases",
    "bassline",
    "basslines",
    "multiple decks",
    "three decks",
    "four decks",
    "over each other",
    "over the beat",
    "over other beats",
    "acapella over",
];

/// The length asked for, in minutes: "45min", "1.5 hours", "1h30", "an hour and a half",
/// "hour long". A pace isn't a length: "a new song every 2 minutes" was a 2-minute set.
fn asked_minutes(prompt: &str) -> Option<f64> {
    let low = prompt.to_lowercase();
    let cs: Vec<char> = low.chars().collect();
    let mut spaced = String::new();
    for (i, c) in cs.iter().enumerate() {
        let prev = i.checked_sub(1).map(|j| cs[j]);
        let digit = |c: Option<&char>| c.is_some_and(char::is_ascii_digit);
        let point = *c == '.' && digit(prev.as_ref()) && digit(cs.get(i + 1));
        if prev.is_some_and(|p| p.is_ascii_digit() && c.is_alphabetic() || p.is_alphabetic() && c.is_ascii_digit()) {
            spaced.push(' ');
        }
        spaced.push(if c.is_alphanumeric() || point { *c } else { ' ' });
    }
    let toks: Vec<&str> = spaced.split_whitespace().collect();
    let word = |i: Option<usize>| i.and_then(|i| toks.get(i)).copied().unwrap_or("");
    let number = |w: &str| -> Option<f64> {
        const WORDS: [(&str, f64); 17] = [
            ("a", 1.0),
            ("an", 1.0),
            ("one", 1.0),
            ("two", 2.0),
            ("couple", 2.0),
            ("three", 3.0),
            ("four", 4.0),
            ("five", 5.0),
            ("ten", 10.0),
            ("fifteen", 15.0),
            ("twenty", 20.0),
            ("thirty", 30.0),
            ("forty", 40.0),
            ("fifty", 50.0),
            ("sixty", 60.0),
            ("ninety", 90.0),
            ("half", 0.5),
        ];
        w.parse().ok().or_else(|| WORDS.iter().find(|(x, _)| *x == w).map(|x| x.1))
    };
    let pace = |i: Option<usize>| ["every", "each", "per", "after"].contains(&word(i));
    let mut total = 0.0;
    for (i, w) in toks.iter().enumerate() {
        let unit = match *w {
            "h" | "hr" | "hrs" | "hour" | "hours" => 60.0,
            "m" | "min" | "mins" | "minute" | "minutes" => 1.0,
            _ => continue,
        };
        // "half an hour", "a couple of hours": the number is one word further back.
        let near = i.checked_sub(1);
        let far =
            i.checked_sub(2).filter(|_| matches!(word(near), "a" | "an" | "of") && matches!(word(i.checked_sub(2)), "half" | "couple"));
        let at = far.or(near);
        if pace(near) || pace(at.and_then(|a| a.checked_sub(1))) || pace(Some(i + 1)) {
            continue;
        }
        match number(word(at)) {
            Some(n) => total += n * unit,
            None if *w == "hour" && matches!(word(Some(i + 1)), "long" | "set" | "mix") && word(near) != "happy" => total += 60.0,
            None => continue,
        }
        if unit == 60.0 {
            if (word(Some(i + 1)), word(Some(i + 2)), word(Some(i + 3))) == ("and", "a", "half") {
                total += 30.0;
            }
            // "1h30"
            let after = toks.get(i + 1).and_then(|w| w.parse::<f64>().ok());
            if after.is_some_and(|n| (1.0..60.0).contains(&n)) && !matches!(word(Some(i + 2)), "m" | "min" | "mins" | "minute" | "minutes")
            {
                total += after.unwrap_or(0.0);
            }
        }
    }
    (total > 0.0).then(|| total.clamp(3.0, 240.0))
}

fn duration(prompt: &str, text: &str) -> Option<f64> {
    if let Some(n) = asked_minutes(prompt) {
        return Some(n);
    }
    let any = |ws: &[&str]| ws.iter().any(|p| has_phrase(text, p));
    if any(&["full set", "long set", "all night", "marathon"]) {
        Some(60.0)
    } else if any(&["quick", "short", "mini"]) && !any(RAPID) {
        Some(15.0)
    } else {
        None
    }
}

pub fn parse(prompt: &str, library_artists: &[String]) -> Intent {
    let text = pad(prompt);
    let mut genres: BTreeMap<String, f64> = BTreeMap::new();
    for (id, words) in SYNONYMS {
        if words.iter().any(|w| has_phrase(&text, w)) {
            genres.insert((*id).into(), 1.0);
        }
    }
    // "desi hip hop" shouldn't also mean US hip hop at full weight.
    if genres.contains_key("desi_hiphop") {
        if let Some(w) = genres.get_mut("hiphop") {
            *w = 0.35;
        }
    }

    // Artists: the library's own names plus the knowledge base, longest first so
    // "seedhe maut" wins over a hypothetical "maut".
    let mut names: Vec<String> = library_artists.iter().flat_map(|a| genres::split_artists(a)).collect();
    names.extend(genres::PROFILES.iter().flat_map(|p| p.artists.iter().map(|a| genres::norm(a))));
    names.sort_by_key(|n| std::cmp::Reverse(n.len()));
    names.dedup();
    // An artist called "Calm" doesn't make every calm set theirs.
    let word = |n: &str| [CRAZY, CHILL, WARM_UP, PARTY, RAPID, MASHUP].iter().any(|l| l.contains(&n) && n != "hedex") || names_genre(n);
    names.retain(|n| !word(n));
    let mut artists = vec![];
    for n in names {
        if n.len() >= 3 && has_phrase(&text, &n) && !artists.iter().any(|a: &String| a.contains(&n)) {
            for g in genres::genres_of_artist(&n) {
                let w = genres.entry(g.into()).or_insert(0.0);
                *w = w.max(0.9);
            }
            artists.push(n);
        }
    }

    let any = |ws: &[&str]| ws.iter().any(|p| has_phrase(&text, p));
    let energy = if any(CRAZY) {
        Energy::Crazy
    } else if any(CHILL) {
        Energy::Chill
    } else if any(PARTY) {
        Energy::Party
    } else {
        Energy::Normal
    };
    // Lofi and ambient are calm unless the prompt says otherwise.
    let calm_genre = energy == Energy::Normal && genres.keys().any(|g| g == "lofi");
    let energy = if calm_genre { Energy::Chill } else { energy };
    let rapid = any(RAPID);
    let mut chaos: f64 = match energy {
        Energy::Crazy => 0.9,
        Energy::Party => 0.65,
        Energy::Normal => 0.5,
        Energy::Chill => 0.18,
    };
    // A warm-up grooves but holds back: blends, no risers or cut tricks yet.
    if energy == Energy::Normal && any(WARM_UP) {
        chaos = 0.28;
    }
    if rapid {
        chaos = chaos.max(0.75);
    }
    // "switching styles", "mix it up": variety in the transitions themselves.
    if any(&["switching styles", "switch styles", "different styles", "mix it up", "variety", "all kinds of transitions"]) {
        chaos = chaos.max(0.7);
    }
    let mashups = if any(MASHUP) {
        0.9
    } else {
        match energy {
            Energy::Crazy => 0.55,
            Energy::Party => 0.5,
            Energy::Normal => 0.35,
            Energy::Chill => 0.15,
        }
    };
    let top = genres.iter().max_by(|a, b| a.1.partial_cmp(b.1).unwrap()).map(|(g, _)| g.clone());
    let arc = match energy {
        Energy::Crazy => "rave".to_string(),
        Energy::Chill => "chill".to_string(),
        _ => {
            let base = top.as_deref().and_then(genres::profile).map(|p| p.arc).unwrap_or("journey");
            if energy == Energy::Party && base != "rave" {
                "party".into()
            } else {
                base.into()
            }
        }
    };
    let arc = shape(&text, energy).map_or(arc, String::from);
    let dur = duration(prompt, &text);
    let mut it = Intent {
        prompt: prompt.trim().to_string(),
        genres,
        artists,
        folders: vec![],
        alone: false,
        parts: vec![],
        energy,
        chaos,
        arc,
        duration_min: dur.unwrap_or(if energy == Energy::Crazy { 45.0 } else { 30.0 }),
        duration_explicit: dur.is_some(),
        title: String::new(),
        vibe: None,
        rapid,
        mashups,
        smooth: any(&["smooth", "seamless", "long blends", "no cuts"]),
        turntablism: any(&["scratch", "scratchy", "turntablism", "rewinds", "pull ups", "pull up", "backspins"]),
        style: None,
    };
    // A style reference ("hedex style") with none of that artist's tracks
    // in the library is about how to mix, not whose tunes to play.
    let lib: Vec<String> = library_artists.iter().flat_map(|a| genres::split_artists(a)).collect();
    if rapid {
        it.artists.retain(|a| lib.iter().any(|l| l == a || l.contains(a.as_str())));
    }
    // "Rollers" is a way to mix; "Kings Of The Rollers" is who to play.
    let who = pad(&it.artists.join(" "));
    if let Some(s) = crate::styles::named(|w| has_phrase(&text, w) && !has_phrase(&who, w)) {
        crate::styles::apply(&mut it, s.id);
    }
    it.retitle();
    it
}

/// Whether the text names a genre by any of its words.
pub(crate) fn names_genre(text: &str) -> bool {
    let text = pad(text);
    SYNONYMS.iter().any(|(_, words)| words.iter().any(|w| has_phrase(&text, w)))
}

impl Intent {
    /// What a leg of a set is called: its folder, its artist or its genre.
    pub fn short_name(&self) -> String {
        let top = self.genres.iter().max_by(|a, b| a.1.total_cmp(b.1)).and_then(|(g, _)| genres::profile(g)).map(|p| p.label);
        self.folders.first().or(self.artists.first()).map(|n| caps(n)).unwrap_or_else(|| top.unwrap_or("Selecta").to_string())
    }
    pub(crate) fn retitle(&mut self) {
        let top = self.genres.iter().max_by(|a, b| a.1.total_cmp(b.1)).map(|(g, _)| g.clone());
        self.title = title_for(self, top.as_deref());
    }
}

/// The set's shape, when the prompt says it. ("Starts liquid and builds up to jump
/// up" and "hard first, then calm down" both got their genre's usual rave.)
fn shape(text: &str, energy: Energy) -> Option<&'static str> {
    // (Not "build up" alone: "crazy build ups" are the ones before a drop.)
    const RISE: &[&str] = &[
        "builds up",
        "build it up",
        "build up to",
        "builds to",
        "builds from",
        "build from",
        "slowly build",
        "slowly builds",
        "slowly building",
        "gradually build",
        "gradually builds",
        "rising energy",
        "end with bangers",
        "ends with bangers",
        "end on a high",
        "ends on a high",
    ];
    const FALL: &[&str] = &[
        "calm down",
        "calms down",
        "calm it down",
        "cool down",
        "cools down",
        "wind down",
        "winds down",
        "bring it down",
        "comedown",
        "come down",
    ];
    const SOFT: &[&str] = &["chill", "slow", "calm", "soft", "liquid", "mellow", "smooth", "deep", "easy", "low", "melodic"];
    const HARD: &[&str] = &["hard", "heavy", "crazy", "big", "loud", "banging", "strong", "high"];
    let any = |ws: &[&str]| ws.iter().any(|p| has_phrase(text, p));
    let at = |verbs: &[&str], how: &[&str]| verbs.iter().any(|v| how.iter().any(|h| has_phrase(text, &format!("{v} {h}"))));
    let (start, end) = (["start", "starts", "starting", "begin", "begins"], ["end", "ends", "ending", "finish", "finishes"]);
    let rise = any(RISE) || at(&start, SOFT) || at(&end, HARD);
    // A set that is chill anyway only winds down as it always does.
    let fall = (any(FALL) && energy != Energy::Chill) || at(&start, HARD) || at(&end, SOFT) || any(&["hard first", "bangers first"]);
    match (rise, fall) {
        (true, false) => Some("rise"),
        (false, true) => Some("fall"),
        (true, true) => Some("journey"),
        _ => None,
    }
}

fn caps(s: &str) -> String {
    let word = |w: &str| w.chars().take(1).flat_map(char::to_uppercase).chain(w.chars().skip(1)).collect::<String>();
    s.split(' ').map(word).collect::<Vec<_>>().join(" ")
}

fn title_for(it: &Intent, top: Option<&str>) -> String {
    let label = top.and_then(genres::profile).map(|p| p.label).unwrap_or("Selecta");
    if let Some(a) = it.artists.first() {
        return format!("{} Takeover", caps(a));
    }
    if let Some(f) = it.folders.first() {
        return caps(f);
    }
    if it.rapid {
        return format!("{label} Rapid Fire");
    }
    if it.mashups >= 0.9 {
        return format!("{label} Mashup Mix");
    }
    let word = match it.energy {
        Energy::Crazy => "Pressure",
        Energy::Party => "House Party",
        Energy::Chill => "After Hours",
        Energy::Normal => "Session",
    };
    format!("{label} {word}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calm_words_and_warm_ups_hold_the_tricks_back() {
        // Read as "normal" (chaos 0.5) before: 21 risers and 17 roll builds in a lofi evening.
        for p in ["relaxed lofi evening 30 min", "laid back sunday", "lofi beats", "chilled garage"] {
            assert!(parse(p, &[]).chaos < 0.3, "{p}");
        }
        for p in ["warm up house set 30 min", "a warm-up for the night", "opening set, deep house"] {
            let it = parse(p, &[]);
            assert!(it.chaos < 0.3 && it.energy == Energy::Normal, "{p}: {it:?}");
        }
        // Words that mean something else still win.
        assert!(parse("crazy lofi remixes", &[]).chaos > 0.8);
        assert_eq!(parse("friday evening house party", &[]).energy, Energy::Party);
    }

    #[test]
    fn crazy_dnb() {
        let it = parse("crazy DnB set", &[]);
        assert_eq!(it.genres.get("dnb"), Some(&1.0));
        assert_eq!(it.energy, Energy::Crazy);
        assert_eq!(it.arc, "rave");
        assert!(!it.duration_explicit);
    }

    #[test]
    fn a_shape_in_words_is_the_sets_shape() {
        let arc = |p: &str| parse(p, &[]).arc;
        assert_eq!(arc("dnb set that starts liquid and builds up to jump up"), "rise");
        assert_eq!(arc("start chill and end with bangers, edm 30 min"), "rise");
        assert_eq!(arc("hard dnb first then calm down at the end"), "fall");
        assert_eq!(arc("start hard, end chill"), "fall");
        assert_eq!(arc("starts slow, goes crazy, then cools down"), "journey");
        // Build-ups before drops, and sets that are simply calm, aren't a shape.
        assert_eq!(arc("dnb with crazy build ups"), "rave");
        assert_eq!(arc("chill set to wind down"), "chill");
    }

    #[test]
    fn lengths_are_read_however_they_are_said() {
        let of = |p: &str| duration(p, &pad(p));
        for (p, min) in [
            ("hour long hip hop set", 60.0), // was half an hour
            ("1.5 hours of dnb", 90.0),      // was five hours
            ("an hour and a half of house", 90.0),
            ("1h30 techno", 90.0),
            ("1 hour 15 min", 75.0),
            ("half an hour of garage", 30.0),
            ("a couple of hours", 120.0),
            ("two hour set", 120.0),
            ("45min dnb", 45.0),
            ("20-minute warm up", 20.0),
        ] {
            assert_eq!(of(p), Some(min), "{p}");
        }
        for p in ["dnb, a new song every 2 minutes", "1 minute each, house", "happy hour set", "4 deck dnb"] {
            assert_eq!(of(p), None, "{p}");
        }
        assert_eq!(of("30 min, new song every 1 minute"), Some(30.0));
    }

    #[test]
    fn friends_bollywood_with_length() {
        let it = parse("My friends are coming make a bollywood set, 1 hour", &[]);
        assert!(it.genres.contains_key("bollywood"));
        assert_eq!(it.energy, Energy::Party);
        assert_eq!(it.duration_min, 60.0);
        assert!(it.duration_explicit);
    }

    #[test]
    fn artist_pulls_in_genre() {
        let it = parse("I wanna hip hop Seedhe Maut set 45min", &[]);
        assert_eq!(it.artists, vec!["seedhe maut".to_string()]);
        assert!(it.genres.get("desi_hiphop").copied().unwrap_or(0.0) >= 0.9);
        assert_eq!(it.duration_min, 45.0);
        assert_eq!(it.title, "Seedhe Maut Takeover");
    }

    #[test]
    fn hedex_style_is_rapid_dnb_not_an_artist_filter() {
        let it = parse("hedex style double drops", &[]);
        assert!(it.rapid);
        assert!(it.genres.get("dnb").copied().unwrap_or(0.0) >= 0.9);
        assert!(it.artists.is_empty(), "{:?}", it.artists);
        assert_eq!(it.title, "Drum & Bass Rapid Fire");
        assert!(!it.duration_explicit);
        // ...but with Hedex tunes in the library, they're requested too.
        let it = parse("hedex set", &["Hedex".into()]);
        assert_eq!(it.artists, vec!["hedex".to_string()]);
    }

    #[test]
    fn quick_mix_is_pacing_not_a_short_set() {
        let it = parse("quick mix bollywood mashups for friends", &[]);
        assert!(it.rapid);
        assert_eq!(it.mashups, 0.9);
        assert!(!it.duration_explicit, "'quick mix' must not mean a 15 min set");
    }

    #[test]
    fn a_mood_is_not_an_artist() {
        let lib = ["Calm, Seedhe Maut".to_string(), "Rage".into(), "Hedex".into()];
        for p in ["calm dnb set", "rage set"] {
            assert!(parse(p, &lib).artists.is_empty(), "{p}");
        }
        assert_eq!(parse("calm and seedhe maut", &lib).artists, ["seedhe maut"]);
        assert_eq!(parse("hedex set", &lib).artists, ["hedex"]);
    }

    #[test]
    fn library_artists_are_recognised() {
        let it = parse("something by Obscure Local Band please", &["Obscure Local Band".into()]);
        assert_eq!(it.artists, vec!["obscure local band".to_string()]);
    }
}

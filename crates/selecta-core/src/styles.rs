//! DJ styles: the same songs, mixed by another kind of DJ. A style leans on some
//! moves and leaves others out, keeps songs on for longer or shorter, and loops
//! more or less over them. It never forces a move: `place_move` still has to find
//! its moment, and `quality` still has to like it.

use serde::Serialize;

use crate::intent::{Energy, Intent};
use crate::planner::TransitionKind as K;

#[derive(Debug, Clone, Copy, Serialize)]
pub struct Style {
    pub id: &'static str,
    pub label: &'static str,
    /// What it sounds like, for the menu (and the AI).
    pub about: &'static str,
    /// Words in a prompt that ask for it.
    #[serde(skip)]
    words: &'static [&'static str],
    /// Moves it leans on (over 1) or avoids (under 1).
    #[serde(skip)]
    moves: &'static [(K, f64)],
    /// How long songs stay on, against the genre's usual.
    #[serde(skip)]
    pub play: f64,
    /// Loops from other songs, against the usual.
    #[serde(skip)]
    pub loops: f64,
    /// Chaos is kept within this.
    #[serde(skip)]
    chaos: (f64, f64),
    /// Bars of a plain blend, where it has a view on that.
    #[serde(skip)]
    pub blend: Option<u32>,
    /// Drops wheeled back: one in so many songs.
    #[serde(skip)]
    pub pull_up_every: Option<usize>,
}

/// Changes style as the night goes on (see `at`): it has no moves of its own.
pub const FULL_NIGHT: &str = "full_night";

pub const STYLES: [Style; 7] = [
    Style {
        id: "main_stage",
        label: "Main stage",
        about: "Big builds, sung hooks over them, and drops that slam",
        words: &["main stage", "mainstage", "festival"],
        moves: &[
            (K::AcapellaBuild, 2.5),
            (K::Slam, 2.0),
            (K::DoubleDrop, 1.6),
            (K::SwitchUp, 1.5),
            (K::Bootleg, 1.4),
            (K::Blend, 0.2),
            (K::Filter, 0.3),
            (K::Melt, 0.6),
        ],
        play: 0.9,
        loops: 1.2,
        chaos: (0.6, 1.0),
        blend: None,
        pull_up_every: None,
    },
    Style {
        id: "warehouse",
        label: "Warehouse",
        about: "Long, patient blends: drums over drums, few voices, no tricks",
        words: &["warehouse", "hypnotic"],
        moves: &[
            (K::Blend, 5.0),
            (K::BassSwap, 2.0),
            (K::DrumSwap, 2.5),
            (K::Filter, 1.5),
            (K::DoubleDrop, 0.3),
            (K::Trade, 0.15),
            (K::ChopIn, 0.15),
            (K::RollIn, 0.3),
            (K::Slam, 0.15),
            (K::Rewind, 0.05),
            (K::Backspin, 0.05),
            (K::TapeStop, 0.1),
            (K::LoopRoll, 0.3),
            (K::AcapellaBuild, 0.2),
            (K::Bootleg, 0.2),
            (K::Mashup, 0.2),
            (K::VocalOut, 0.4),
            (K::WordLoop, 0.2),
            (K::FakeDrop, 0.05),
            (K::WashOut, 0.6),
        ],
        play: 1.35,
        loops: 0.3,
        chaos: (0.0, 0.45),
        blend: Some(32),
        pull_up_every: Some(0),
    },
    Style {
        id: "sound_clash",
        label: "Sound clash",
        about: "Drops traded back and forth, double drops, and pull-ups",
        words: &["sound clash", "soundclash", "clash"],
        moves: &[
            (K::Trade, 3.0),
            (K::ChopIn, 2.2),
            (K::DoubleDrop, 1.6),
            (K::Rewind, 2.5),
            (K::Blend, 0.2),
            (K::Filter, 0.3),
            (K::Melt, 0.4),
            (K::FakeDrop, 1.8),
        ],
        play: 0.85,
        loops: 1.0,
        chaos: (0.7, 1.0),
        blend: None,
        pull_up_every: Some(5),
    },
    Style {
        id: "open_format",
        label: "Open format",
        about: "Party DJ: quick changes, any tempo, everybody's favourite part",
        words: &["open format", "wedding"],
        moves: &[
            (K::EchoOut, 2.5),
            (K::Slam, 2.2),
            (K::SwitchUp, 1.6),
            (K::VocalOut, 1.8),
            (K::Mashup, 1.4),
            (K::Blend, 0.3),
            (K::Melt, 0.5),
            (K::WordLoop, 1.6),
            (K::WashOut, 1.3),
        ],
        play: 0.75,
        loops: 0.8,
        chaos: (0.45, 0.8),
        blend: None,
        pull_up_every: Some(0),
    },
    Style {
        id: "sunrise",
        label: "Sunrise",
        about: "One breakdown melts into the next and singers finish their lines",
        words: &["sunrise"],
        moves: &[
            (K::Melt, 4.0),
            (K::VocalOut, 2.0),
            (K::Blend, 2.5),
            (K::Filter, 2.0),
            (K::DoubleDrop, 0.2),
            (K::Mashup, 0.4),
            (K::Trade, 0.1),
            (K::ChopIn, 0.1),
            (K::RollIn, 0.2),
            (K::Slam, 0.1),
            (K::Rewind, 0.05),
            (K::Backspin, 0.05),
            (K::TapeStop, 0.2),
            (K::LoopRoll, 0.2),
            (K::WordLoop, 0.2),
            (K::PolyLoop, 0.1),
            (K::FakeDrop, 0.05),
            (K::WashOut, 1.5),
        ],
        play: 1.25,
        loops: 0.6,
        chaos: (0.0, 0.35),
        blend: Some(32),
        pull_up_every: Some(0),
    },
    Style {
        id: "rollers",
        label: "Rollers",
        about: "The groove never stops: drums and basslines swap under your feet",
        words: &["rollers"],
        moves: &[
            (K::DrumSwap, 3.0),
            (K::RollIn, 2.5),
            (K::BassSwap, 2.2),
            (K::Melt, 0.3),
            (K::EchoOut, 0.4),
            (K::Slam, 0.4),
            (K::Rewind, 0.3),
            (K::AcapellaBuild, 0.5),
            (K::PolyLoop, 1.8),
            (K::FakeDrop, 0.4),
        ],
        play: 1.0,
        loops: 0.8,
        chaos: (0.3, 0.75),
        blend: Some(16),
        pull_up_every: Some(0),
    },
    Style {
        id: FULL_NIGHT,
        label: "Full night",
        about: "Changes by itself: sunrise calm, then rollers, then the main stage, and back down",
        words: &["full night", "all night long"],
        moves: &[],
        play: 1.0,
        loops: 1.0,
        chaos: (0.4, 0.8),
        blend: None,
        pull_up_every: None,
    },
];

pub fn by_id(id: &str) -> Option<&'static Style> {
    STYLES.iter().find(|s| s.id == id)
}

/// The style a prompt asks for by name. `has` looks a phrase up in the prompt.
pub(crate) fn named(has: impl Fn(&str) -> bool) -> Option<&'static Style> {
    STYLES.iter().find(|s| s.words.iter().any(|w| has(w)))
}

/// Mix `it` in this style. (An unknown one changes nothing: a plan saved by a newer version.)
pub fn apply(it: &mut Intent, id: &str) {
    let Some(s) = by_id(id) else { return };
    it.style = Some(s.id.into());
    it.chaos = it.chaos.clamp(s.chaos.0, s.chaos.1);
    if id == FULL_NIGHT && it.energy != Energy::Chill {
        it.arc = "journey".into();
    }
}

/// The style in force a share `x` (0..1) into the set.
pub fn at(it: &Intent, x: f64) -> Option<&'static Style> {
    let s = by_id(it.style.as_deref()?)?;
    if s.id != FULL_NIGHT {
        return Some(s);
    }
    by_id(match x {
        x if x < 0.25 => "sunrise",
        x if x < 0.55 => "rollers",
        x if x < 0.9 => "main_stage",
        _ => "sunrise",
    })
}

impl Style {
    /// How much it likes a move (1: no opinion).
    pub fn likes(&self, k: K) -> f64 {
        self.moves.iter().find(|m| m.0 == k).map_or(1.0, |m| m.1)
    }

    /// Moves it leans on: they belong in the set even where the genre has none.
    pub fn favourites(&self) -> impl Iterator<Item = K> + '_ {
        self.moves.iter().filter(|m| m.1 > 1.2).map(|m| m.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn styles_are_told_apart_and_heard_in_prompts() {
        let named = |p: &str| crate::intent::parse(p, &["Kings Of The Rollers".into()]).style;
        assert_eq!(named("festival set, big room").as_deref(), Some("main_stage"));
        assert_eq!(named("warehouse techno 1 hour").as_deref(), Some("warehouse"));
        assert_eq!(named("dnb soundclash").as_deref(), Some("sound_clash"));
        assert_eq!(named("dnb rollers").as_deref(), Some("rollers"));
        assert_eq!(named("kings of the rollers set"), None, "that's who, not how");
        assert_eq!(named("crazy dnb set"), None);
        let ids: std::collections::BTreeSet<_> = STYLES.iter().map(|s| s.id).collect();
        assert_eq!(ids.len(), STYLES.len());
    }

    #[test]
    fn a_full_night_goes_through_the_styles() {
        let mut it = crate::intent::parse("house and dnb 2 hours", &[]);
        assert!(at(&it, 0.5).is_none());
        apply(&mut it, FULL_NIGHT);
        let ids: Vec<_> = [0.0, 0.4, 0.7, 1.0].iter().map(|x| at(&it, *x).unwrap().id).collect();
        assert_eq!(ids, ["sunrise", "rollers", "main_stage", "sunrise"]);
        apply(&mut it, "no such style");
        assert_eq!(it.style.as_deref(), Some(FULL_NIGHT));
    }

    #[test]
    fn export_styles_for_the_app() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/protocol/src/generated");
        std::fs::write(dir.join("dj-styles.json"), serde_json::to_string_pretty(&STYLES).unwrap() + "\n").unwrap();
    }
}

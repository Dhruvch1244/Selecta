//! Effects: the catalog (what exists) and the director (what plays, when, and why).
//!
//! The prototype fired effects by dice roll at phrase boundaries, and it
//! sounded random. Here every cue comes from a rule tied to the music, and
//! carries that rule as its `reason`:
//! - **Build**: the 4-8 bars before a drop get tension (riser, roll build,
//!   HP sweep), more and longer at higher chaos.
//! - **Hit**: the drop's downbeat gets an impact, sub drop or genre-
//!   appropriate horn/siren, not every drop, and never two in a row.
//! - **Throw**: an echo or reverb throw on the last beat before a phrase
//!   change into a *quieter* section, which is where real DJs throw.
//! - **Budget**: at most one cue per 8-bar phrase outside builds and drops,
//!   scaled by chaos, so effects punctuate rather than smother.
//!
//! An id is `family:param`; the engine implements each family once
//! (packages/engine/src/fx.ts) and a test there checks it covers this catalog.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::analysis::Analysis;
use crate::planner::Rng;

#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum FxTarget {
    /// Processes one deck's audio.
    Deck,
    /// A synthesised one-shot over the whole mix.
    Master,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct FxDef {
    pub id: String,
    pub family: String,
    pub label: String,
    /// build | stems | hit | echo | space | roll | filter | gate | mod | dist | tape | horn
    pub category: String,
    /// Default length in beats.
    pub beats: f64,
    pub target: FxTarget,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct FxCue {
    /// Track bar (fractional = beats within the bar) where the effect starts.
    pub bar: f64,
    pub fx: String,
    pub beats: f64,
    /// Why the director placed it, shown in the hint bar.
    pub reason: String,
}

/// (family, params, category, beats per param or fixed, target, label)
struct Family {
    family: &'static str,
    params: &'static [&'static str],
    category: &'static str,
    beats: fn(&str) -> f64,
    target: FxTarget,
    label: &'static str,
}

fn frac(p: &str) -> f64 {
    match p.split_once('/') {
        Some((a, b)) => a.parse::<f64>().unwrap_or(1.0) / b.parse::<f64>().unwrap_or(1.0),
        None => p.parse().unwrap_or(1.0),
    }
}

const FAMILIES: &[Family] = &[
    Family {
        family: "echo",
        params: &["1/8", "3/16", "1/4", "1/2"],
        category: "echo",
        beats: |_| 4.0,
        target: FxTarget::Deck,
        label: "Echo",
    },
    Family {
        family: "throw",
        params: &["1/8", "3/16", "1/4"],
        category: "echo",
        beats: |_| 1.0,
        target: FxTarget::Deck,
        label: "Echo Throw",
    },
    // Side to side; and an echo whose repeats climb as they come closer.
    Family { family: "pingpong", params: &["3/16", "1/4"], category: "echo", beats: |_| 1.0, target: FxTarget::Deck, label: "Ping Pong" },
    Family { family: "spiral", params: &["1/4"], category: "echo", beats: |_| 2.0, target: FxTarget::Deck, label: "Spiral" },
    Family {
        family: "reverb",
        params: &["hall", "plate", "wash"],
        category: "space",
        beats: |_| 4.0,
        target: FxTarget::Deck,
        label: "Reverb",
    },
    Family {
        family: "rev_throw",
        params: &["hall", "plate"],
        category: "space",
        beats: |_| 1.0,
        target: FxTarget::Deck,
        label: "Reverb Throw",
    },
    Family {
        family: "roll",
        params: &["1", "1/2", "1/4", "1/8"],
        category: "roll",
        beats: |p| if frac(p) >= 1.0 { 4.0 } else { 2.0 },
        target: FxTarget::Deck,
        label: "Loop Roll",
    },
    Family {
        family: "roll_build",
        params: &["1", "2", "4"],
        category: "build",
        beats: |p| frac(p) * 4.0,
        target: FxTarget::Deck,
        label: "Roll Build",
    },
    Family {
        family: "tri_roll",
        params: &["2"],
        category: "build",
        beats: |p| frac(p) * 4.0,
        target: FxTarget::Deck,
        label: "Triplet Roll",
    },
    Family { family: "stutter", params: &["1/8", "1/16"], category: "roll", beats: |_| 1.0, target: FxTarget::Deck, label: "Stutter" },
    Family {
        family: "hp_sweep",
        params: &["2", "4", "8"],
        category: "build",
        beats: |p| frac(p) * 4.0,
        target: FxTarget::Deck,
        label: "HP Sweep",
    },
    Family {
        family: "lp_sweep",
        params: &["2", "4"],
        category: "filter",
        beats: |p| frac(p) * 4.0,
        target: FxTarget::Deck,
        label: "LP Sweep",
    },
    Family {
        family: "gate",
        params: &["trance", "half", "offbeat", "chop"],
        category: "gate",
        beats: |_| 8.0,
        target: FxTarget::Deck,
        label: "Gate",
    },
    // The DJ's bass cut: low EQ killed for the last beat(s) before a drop,
    // slammed back on the one (moves the deck's own Low knob).
    Family { family: "bass_cut", params: &["1", "2"], category: "filter", beats: |p| frac(p), target: FxTarget::Deck, label: "Bass Cut" },
    Family { family: "flanger", params: &["slow", "jet"], category: "mod", beats: |_| 8.0, target: FxTarget::Deck, label: "Flanger" },
    Family { family: "phaser", params: &["slow", "fast"], category: "mod", beats: |_| 8.0, target: FxTarget::Deck, label: "Phaser" },
    Family { family: "crush", params: &["8", "4"], category: "dist", beats: |_| 4.0, target: FxTarget::Deck, label: "Bitcrush" },
    Family { family: "tape_stop", params: &["1", "2"], category: "tape", beats: |p| frac(p), target: FxTarget::Deck, label: "Tape Stop" },
    Family { family: "backspin", params: &["1", "2"], category: "tape", beats: |p| frac(p), target: FxTarget::Deck, label: "Backspin" },
    // The record moved by hand: slip mode, so the song is back on its grid after it.
    Family {
        family: "scratch",
        params: &["baby", "chirp", "transform"],
        category: "tape",
        beats: |_| 2.0,
        target: FxTarget::Deck,
        label: "Scratch",
    },
    Family { family: "rewind", params: &["8"], category: "tape", beats: |_| 4.0, target: FxTarget::Deck, label: "Rewind" },
    // A long breakdown cut short: so many bars on, on the downbeat.
    Family { family: "cut", params: &["4", "8", "16", "24"], category: "tape", beats: |_| 4.0, target: FxTarget::Deck, label: "Break Cut" },
    Family { family: "riser", params: &["4", "8"], category: "build", beats: |p| frac(p) * 4.0, target: FxTarget::Master, label: "Riser" },
    // A tone that never stops rising (or falling): the riser that isn't hiss.
    Family { family: "mobius", params: &["up", "down"], category: "build", beats: |_| 16.0, target: FxTarget::Master, label: "Mobius" },
    // The stem buttons, for a bar: the singer alone, or only the kit.
    Family { family: "solo", params: &["voice", "drums"], category: "stems", beats: |_| 4.0, target: FxTarget::Deck, label: "Solo" },
    Family { family: "impact", params: &["boom", "crash"], category: "hit", beats: |_| 2.0, target: FxTarget::Master, label: "Impact" },
    Family { family: "sub_drop", params: &["2"], category: "hit", beats: |p| frac(p), target: FxTarget::Master, label: "Sub Drop" },
    Family { family: "horn", params: &["triple", "single"], category: "horn", beats: |_| 4.0, target: FxTarget::Master, label: "Air Horn" },
    Family { family: "siren", params: &["dub"], category: "horn", beats: |_| 8.0, target: FxTarget::Master, label: "Dub Siren" },
];

pub fn catalog() -> Vec<FxDef> {
    FAMILIES
        .iter()
        .flat_map(|f| {
            f.params.iter().map(move |p| FxDef {
                id: format!("{}:{p}", f.family),
                family: f.family.into(),
                label: format!("{} {p}", f.label),
                category: f.category.into(),
                beats: (f.beats)(p),
                target: f.target,
            })
        })
        .collect()
}

pub fn def(id: &str) -> Option<FxDef> {
    catalog().into_iter().find(|d| d.id == id)
}

/// Genre style for hits: which drop hits suit it (weights). Horns and sirens
/// are for the user's own finger: placed automatically they were just noise.
fn hits_for(genre: Option<&str>) -> &'static [(&'static str, f64)] {
    match genre {
        Some("dnb" | "dubstep" | "desi_hiphop" | "hiphop" | "trap") => &[("sub_drop:2", 3.0), ("impact:boom", 2.0)],
        Some("house" | "techno" | "trance") => &[("impact:crash", 2.0), ("sub_drop:2", 1.0)],
        _ => &[("impact:boom", 2.0), ("sub_drop:2", 1.0)],
    }
}

fn throws_for(genre: Option<&str>) -> &'static [(&'static str, f64)] {
    match genre {
        Some("house" | "techno" | "trance" | "lofi" | "rnb") => {
            &[("rev_throw:plate", 2.0), ("throw:3/16", 2.0), ("rev_throw:hall", 1.0), ("pingpong:3/16", 1.5)]
        }
        _ => &[("throw:1/4", 1.5), ("throw:3/16", 1.5), ("rev_throw:plate", 1.0), ("pingpong:1/4", 1.0), ("spiral:1/4", 1.0)],
    }
}

/// Phrase flavour: rhythmic edits of the track itself. (Bitcrush, phasers,
/// flangers and trance gates over a full mix read as noise, not as a move.)
fn flavour_for(genre: Option<&str>) -> &'static [(&'static str, f64)] {
    match genre {
        Some("dnb" | "dubstep") => &[("roll:1/4", 2.0), ("stutter:1/16", 1.0), ("roll:1/2", 1.0)],
        Some("house" | "techno" | "trance" | "edm") => &[("roll:1/2", 2.0), ("lp_sweep:2", 2.0), ("echo:3/16", 1.0)],
        Some("desi_hiphop" | "hiphop" | "trap") => &[
            ("stutter:1/8", 1.5),
            ("scratch:baby", 1.0),
            ("scratch:chirp", 1.0),
            ("scratch:transform", 0.5),
            ("roll:1/2", 1.0),
            ("tape_stop:1", 0.5),
        ],
        Some("bollywood" | "punjabi") => &[("roll:1/2", 2.0), ("echo:3/16", 1.0)],
        _ => &[("echo:3/16", 1.0), ("lp_sweep:2", 1.0)],
    }
}

/// Place cues over the played region [in_bar, out_bar) of one track.
/// `busy_until`: bar where the outgoing transition starts (kept clean).
/// The build into a cut: a riser and the outgoing high-passed away, both
/// ending exactly at `cut_at` (the bar the outgoing's exit move starts), so
/// the next track's drop lands on a build instead of out of nowhere.
pub fn cut_build(cut_at: u32, chaos: f64, rapid: bool, rng: &mut Rng) -> Vec<FxCue> {
    let long = chaos > 0.55 && !rapid;
    let (riser, sweep) = if long { ("riser:8", "hp_sweep:4") } else { ("riser:4", "hp_sweep:2") };
    let reason = "Build into the switch".to_string();
    // A calm set builds with the filter alone: a riser is a festival sound.
    // Nor the same one before every cut (a riser over a sweep, 1,200 times in the sets of one library).
    let ids: &[&str] = match rng.next_f64() {
        _ if chaos < CALM => &[sweep],
        x if x < 0.45 => &[riser, sweep],
        x if x < 0.8 => &["mobius:up", sweep],
        _ => &[sweep],
    };
    ids.iter()
        .filter_map(|id| {
            def(id).map(|d| FxCue { bar: cut_at as f64 - d.beats / 4.0, fx: (*id).into(), beats: d.beats, reason: reason.clone() })
        })
        .collect()
}

/// Whether the track builds into the drop at `bar` by itself: a build
/// section of at least two bars runs right up to it.
fn builds_itself(a: &Analysis, bar: u32) -> bool {
    a.sections.iter().any(|s| s.kind == crate::analysis::SectionKind::Build && s.end + 1 >= bar && s.end <= bar && s.end >= s.start + 2)
}

/// Whether an effect leaves an echo or reverb tail.
pub fn rings(fx: &str) -> bool {
    ["throw:", "rev_throw:", "echo:", "reverb:", "pingpong:", "spiral:"].iter().any(|p| fx.starts_with(p))
}

/// Below this chaos a set is calm: builds are filter sweeps, no risers.
const CALM: f64 = 0.3;

/// The stem buttons, as a DJ uses them inside a song: the singer alone for the bar
/// before a drop, or the kit alone for the last bar of a phrase, and all of
/// it back on the one. At most one a song, between bars `lo` and `hi`; `sings`
/// says how much of a bar is sung.
pub fn stem_buttons(a: &Analysis, cues: &mut Vec<FxCue>, lo: u32, hi: u32, chaos: f64, sings: impl Fn(u32) -> f64, rng: &mut Rng) {
    if chaos < CALM || rng.next_f64() > 0.35 + 0.4 * chaos {
        return;
    }
    let at = |v: &[f32], b: u32| v.get(b as usize).copied().unwrap_or(0.0);
    let span = |b: u32| a.bpm_over(b.saturating_sub(1), b + 2).is_some();
    let clear = |b: u32, cues: &[FxCue]| cues.iter().all(|c| c.bar >= (b + 1) as f64 || c.bar + c.beats / 4.0 <= b as f64);
    let ok = |b: u32, cues: &[FxCue]| b >= lo && b + 1 < hi && span(b) && clear(b, cues);
    // Sung through, so the bar isn't a hole; and the song has to be more than its singer there already.
    let voice = a.drops.iter().filter_map(|d| d.checked_sub(1)).find(|b| ok(*b, cues) && sings(*b) >= 0.8 && at(&a.bar_energy, *b) >= 0.4);
    let drums = || {
        let line = |b: u32| a.drops.iter().any(|d| *d <= b && (b + 1 - d).is_multiple_of(16));
        (lo..hi).find(|b| line(*b) && ok(*b, cues) && at(&a.bar_drums, *b) >= 0.9 && at(&a.bar_drums, b + 1) >= 0.9 && sings(*b) < 0.3)
    };
    let (bar, fx, reason) = match voice {
        Some(b) => (b, "solo:voice", format!("Only the singer for the bar before the drop at bar {}", b + 1)),
        None => match drums() {
            Some(b) => (b, "solo:drums", format!("Only the drums for a bar, all of it back on bar {}", b + 1)),
            None => return,
        },
    };
    cues.push(FxCue { bar: bar as f64, fx: fx.into(), beats: 4.0, reason });
    cues.sort_by(|x, y| x.bar.total_cmp(&y.bar));
}

pub fn direct(a: &Analysis, genre: Option<&str>, in_bar: u32, transition_from: u32, chaos: f64, rng: &mut Rng) -> Vec<FxCue> {
    let mut cues: Vec<FxCue> = vec![];
    let lo = in_bar as f64 + 4.0; // let the track land first
    let hi = transition_from as f64 - 1.0; // keep the outgoing transition clean
    if hi - lo < 4.0 {
        return cues;
    }
    let mut taken: Vec<(f64, f64)> = vec![];
    // An effect is counted in one tempo's beats: none across a switch.
    if let Some(c) = a.change {
        taken.push((c.bar as f64 - 0.05, c.bar as f64 + 0.05));
    }
    let free = |taken: &Vec<(f64, f64)>, a: f64, b: f64| taken.iter().all(|(x, y)| b <= *x || a >= *y);
    let put = |cues: &mut Vec<FxCue>, taken: &mut Vec<(f64, f64)>, bar: f64, id: &str, reason: String| -> bool {
        let Some(d) = def(id) else { return false };
        let end = bar + d.beats / 4.0;
        if bar < lo || end > hi || !free(taken, bar, end) {
            return false;
        }
        taken.push((bar, end));
        cues.push(FxCue { bar, fx: id.into(), beats: d.beats, reason });
        true
    };

    // Cutting a bass that is already out changes nothing (569 of
    // 888 cuts on a real library sat in a bar the producer had emptied).
    let bassy = |bar: f64| a.bar_bass.get(bar as usize).is_none_or(|b| *b >= 0.35);

    // Builds and hits around drops.
    let mut last_hit = false;
    for &d in &a.drops {
        let d = d as f64;
        if !(lo + 4.0..hi).contains(&d) {
            continue;
        }
        // A calm set builds less often, with the filter alone, and keeps its
        // hits for the odd drop (a chill set had 12 risers and 4 impacts in
        // 11 tracks).
        // A track that builds into its own drop (a snare roll, a riser, the
        // bass pulled out) gets nothing stacked on it: a riser, a loop roll
        // and a sweep on top of the producer's build fought it ("roll-ups
        // sound weird"). A DJ lets that build play, and at most kills the
        // bass for the last beat. The DJ's build is for drops that come
        // out of a breakdown or a groove with no build of their own.
        if builds_itself(a, d as u32) {
            if chaos >= CALM && bassy(d - 1.0) && rng.next_f64() < 0.5 {
                let at = d - 0.25;
                if at >= lo && free(&taken, at, d) {
                    cues.push(FxCue {
                        bar: at,
                        fx: "bass_cut:1".into(),
                        beats: 1.0,
                        reason: format!("Bass out for the last beat of the track's own build into bar {d}"),
                    });
                    taken.push((at, d));
                }
            } else {
                taken.push((d - 4.0, d));
            }
        } else if rng.next_f64() < 0.15 + 0.8 * chaos {
            // One build, one lead, as a DJ plays it: a loop roll tightening
            // into the drop, or the track high-passed away, with a riser
            // under the sweep once the set is lively and under the roll only
            // at the wild end. All three at once (riser + sweep + roll, from
            // the "weak buildups" round) fought each other: the roll then
            // stuttered a track already filtered thin ("roll-ups sound weird").
            // A roll needs drums in the bars it loops: rolling a pad or half
            // a word of a breakdown is a glitch, not a build.
            let long = chaos > 0.55;
            let (riser, sweep) = if long { ("riser:8", "hp_sweep:4") } else { ("riser:4", "hp_sweep:2") };
            // Hiss half the time, else the tone that keeps climbing.
            let riser = if long && rng.next_f64() < 0.45 { "mobius:up" } else { riser };
            let roll = if chaos < CALM {
                None
            } else if chaos < 0.45 {
                (rng.next_f64() < 0.45).then_some("roll_build:1")
            } else if rng.next_f64() < 0.55 {
                // Two bars at most: a 4-bar roll replays one bar so long that
                // the track sounded stopped. ("4" stays for saved plans; the
                // engine plays it on and rolls its last two bars.)
                Some(match rng.next_f64() {
                    x if x < 0.25 => "tri_roll:2",
                    x if x < 0.45 + 0.3 * chaos => "roll_build:2",
                    _ => "roll_build:1",
                })
            } else {
                None
            };
            let drummed = |bars: f64| {
                let (from, to) = (((d - bars).max(0.0)) as usize, (d as usize).min(a.bar_drums.len()));
                to > from && a.bar_drums[from..to].iter().sum::<f32>() / (to - from) as f32 >= 0.5
            };
            let roll = roll.filter(|id| def(id).is_some_and(|x| drummed(x.beats / 4.0)));
            let layers: Vec<&str> = match roll {
                Some(r) if chaos >= 0.75 => vec![riser, r],
                Some(r) => vec![r],
                // Not the same build into every drop: a riser over the sweep half
                // the time, else either alone, the riser over a bass cut.
                None if chaos >= CALM => match rng.next_f64() {
                    x if x < 0.5 => vec![riser, sweep],
                    x if x < 0.75 => vec![sweep],
                    _ if bassy(d - 1.0) => vec![riser, "bass_cut:2"],
                    _ => vec![riser],
                },
                None => vec![sweep],
            };
            let span = layers.iter().filter_map(|id| def(id)).map(|x| x.beats / 4.0).fold(0.0, f64::max);
            let start = d - span;
            if span > 0.0 && start >= lo && free(&taken, start, d) {
                let reason = format!("Build into the drop at bar {d}");
                for id in layers {
                    if let Some(x) = def(id) {
                        cues.push(FxCue { bar: d - x.beats / 4.0, fx: id.into(), beats: x.beats, reason: reason.clone() });
                    }
                }
                taken.push((start, d));
            }
        } else if bassy(d - 1.0) && rng.next_f64() < 0.45 + 0.35 * chaos {
            // No build stack here (its high-pass already takes the bass
            // away): kill the low on the last beat (two at higher chaos) and
            // slam it back on the drop, as a DJ does with the Low knob.
            let id = if chaos > 0.6 { "bass_cut:2" } else { "bass_cut:1" };
            if let Some(x) = def(id) {
                let at = d - x.beats / 4.0;
                if at >= lo && free(&taken, at, d) {
                    cues.push(FxCue { bar: at, fx: id.into(), beats: x.beats, reason: format!("Bass cut into the drop at bar {d}") });
                    taken.push((at, d));
                }
            }
        }
        // Hit the one, but not every drop and never twice in a row.
        if !last_hit && rng.next_f64() < 0.05 + 0.45 * chaos {
            let id = *rng.pick(hits_for(genre));
            // Hits are master one-shots; they may overlap the build's last beat.
            if let Some(dd) = def(id) {
                cues.push(FxCue { bar: d, fx: id.into(), beats: dd.beats, reason: format!("Hit on the drop at bar {d}") });
                taken.push((d, d + 0.5));
                last_hit = true;
                continue;
            }
        }
        last_hit = false;
    }

    // Throws into quieter sections (phrase end -> lower energy): one a track
    // at most, and `planner::finish` keeps them songs apart.
    for w in a.sections.windows(2) {
        let (cur, next) = (&w[0], &w[1]);
        let b = next.start as f64;
        if next.energy < cur.energy - 0.12 && rng.next_f64() < 0.35 + 0.2 * chaos {
            let id = *rng.pick(throws_for(genre));
            if put(&mut cues, &mut taken, b - 0.25, id, format!("Throw into the breakdown at bar {b}")) {
                break;
            }
        }
    }

    // Phrase flavour, on budget: at most one per 8-bar phrase, only in loud sections.
    let start = (lo / 8.0).ceil() as u32 * 8;
    let mut b = start;
    while (b as f64) < hi - 4.0 {
        let e = a.bar_energy.get(b as usize).copied().unwrap_or(0.0) as f64;
        // The 8 bars after a drop are the payoff: leave them alone.
        let after_drop = a.drops.iter().any(|&d| (d..d + 8).contains(&b) || (d..d + 8).contains(&(b + 7)));
        if !after_drop && e > 0.6 && rng.next_f64() < 0.06 + 0.2 * chaos {
            let id = *rng.pick(flavour_for(genre));
            if let Some(dd) = def(id) {
                // Short moves end on the phrase line; long ones start on it.
                let (at, reason) = if dd.beats <= 2.0 {
                    (b as f64 + 8.0 - dd.beats / 4.0, format!("Fill into the phrase at bar {}", b + 8))
                } else {
                    (b as f64, format!("Colour over the phrase at bar {b}"))
                };
                put(&mut cues, &mut taken, at, id, reason);
            }
        }
        b += 8;
    }
    cues.sort_by(|x, y| x.bar.partial_cmp(&y.bar).unwrap());
    cues
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::analysis::{
        analyze_pcm,
        tests::{synth, LAYOUT},
        SectionKind,
    };

    /// The test track with its builds read as drummed grooves: drops that need the DJ to build into them.
    fn grooving(mut a: Analysis) -> Analysis {
        for s in a.sections.iter_mut().filter(|s| s.kind == SectionKind::Build) {
            s.kind = SectionKind::Groove;
            for b in s.start..s.end.min(a.bar_drums.len() as u32) {
                a.bar_drums[b as usize] = 1.0;
            }
        }
        a
    }

    #[test]
    fn stem_buttons_are_pressed_once_and_only_where_something_is_left_playing() {
        let a = grooving(analyze_pcm(&synth(174.0, 0.3, &LAYOUT, 22_050, 1), Some((160.0, 180.0))));
        let d = a.drops[0];
        let press = |sings: &dyn Fn(u32) -> f64, chaos: f64| {
            (1..40)
                .filter_map(|s| {
                    let mut cues = vec![];
                    stem_buttons(&a, &mut cues, 4, a.bars, chaos, sings, &mut Rng::new(s));
                    assert!(cues.len() <= 1);
                    cues.pop()
                })
                .collect::<Vec<_>>()
        };
        let sung = press(&|_| 1.0, 0.9);
        assert!(sung.iter().all(|c| c.fx == "solo:voice" && a.drops.contains(&(c.bar as u32 + 1))), "{sung:?}");
        assert!(sung.iter().any(|c| c.bar as u32 + 1 == d) || !sung.is_empty());
        let drums = press(&|_| 0.0, 0.9);
        assert!(!drums.is_empty() && drums.iter().all(|c| c.fx == "solo:drums" && a.bar_drums[c.bar as usize] >= 0.9), "{drums:?}");
        assert!(press(&|_| 1.0, 0.2).is_empty(), "not in a calm set");
    }

    #[test]
    fn a_track_that_builds_itself_gets_nothing_stacked_on_its_build() {
        // Every drop of this track has its own 8-24 bar build in front of it.
        let a = analyze_pcm(&synth(174.0, 0.3, &LAYOUT, 22_050, 1), Some((160.0, 180.0)));
        assert!(a.drops.iter().all(|&d| builds_itself(&a, d)));
        let mut cuts = 0;
        for seed in 1..40 {
            for c in direct(&a, Some("dnb"), 0, 110, 0.9, &mut Rng::new(seed)) {
                let into_drop = a.drops.iter().any(|&d| c.bar < d as f64 && c.bar + c.beats / 4.0 > d as f64 - 4.0);
                assert!(!c.reason.starts_with("Build"), "stacked on the track's own build: {c:?}");
                assert!(!(into_drop && (c.fx.starts_with("riser") || c.fx.starts_with("roll_build"))), "{c:?}");
                cuts += c.fx.starts_with("bass_cut:1") as usize;
            }
        }
        assert!(cuts > 10, "a wild set still kills the bass for the last beat now and then: {cuts}");
    }

    #[test]
    fn catalog_ids_are_unique_and_parse() {
        let c = catalog();
        let mut ids: Vec<&str> = c.iter().map(|d| d.id.as_str()).collect();
        ids.sort();
        let n = ids.len();
        ids.dedup();
        assert_eq!(n, ids.len());
        assert!(c.iter().all(|d| d.beats > 0.0 && d.id.starts_with(&format!("{}:", d.family))));
        assert!(n >= 40, "{n} effects");
    }

    #[test]
    fn director_builds_into_drops_and_keeps_transitions_clean() {
        let a = grooving(analyze_pcm(&synth(174.0, 0.3, &LAYOUT, 22_050, 1), Some((160.0, 180.0))));
        // High chaos builds into drops on most seeds; builds and bass cuts always end on one.
        let runs: Vec<Vec<FxCue>> = (1..9).map(|seed| direct(&a, Some("dnb"), 0, 110, 0.9, &mut Rng::new(seed))).collect();
        assert!(runs.iter().filter(|c| c.iter().any(|c| c.reason.starts_with("Build"))).count() >= 4, "high chaos should build into drops");
        for c in runs.iter().flatten().filter(|c| c.reason.starts_with("Build") || c.reason.starts_with("Bass cut")) {
            assert!(a.drops.iter().any(|&d| (c.bar + c.beats / 4.0 - d as f64).abs() < 1e-9), "must end exactly on a drop: {c:?}");
        }
        let cues = runs.into_iter().next().unwrap();
        assert!(!cues.is_empty());
        for c in cues.iter().filter(|c| c.reason.starts_with("Fill") || c.reason.starts_with("Colour")) {
            assert!(
                !a.drops.iter().any(|&d| c.bar < d as f64 + 8.0 && c.bar + c.beats / 4.0 > d as f64),
                "flavour on a drop's first 8 bars: {c:?}"
            );
        }
        for c in &cues {
            assert!(c.bar >= 4.0 && c.bar + c.beats / 4.0 <= 109.0 + 1e-9, "cue outside the clean window: {c:?}");
            assert!(def(&c.fx).is_some(), "unknown fx {}", c.fx);
            assert!(!c.reason.is_empty());
        }
        // Chaos 0 is calm: never more cues than chaos 1 on the same track.
        let calm = direct(&a, Some("dnb"), 0, 110, 0.0, &mut Rng::new(9));
        assert!(calm.len() <= cues.len());
    }

    #[test]
    fn a_bass_that_is_out_is_not_cut() {
        let mut a = grooving(analyze_pcm(&synth(174.0, 0.3, &LAYOUT, 22_050, 1), Some((160.0, 180.0))));
        let cuts = |a: &Analysis| {
            let runs = (1..40).flat_map(|seed| direct(a, Some("dnb"), 0, 110, 0.7, &mut Rng::new(seed)));
            runs.filter(|c| c.fx.starts_with("bass_cut")).count()
        };
        for d in a.drops.clone() {
            a.bar_bass[d as usize - 1] = 0.9;
        }
        assert!(cuts(&a) > 0);
        for d in a.drops.clone() {
            a.bar_bass[d as usize - 1] = 0.1;
        }
        assert_eq!(cuts(&a), 0);
    }

    #[test]
    fn builds_roll_longer_the_wilder_the_set_but_never_past_two_bars() {
        let a = grooving(analyze_pcm(&synth(174.0, 0.3, &LAYOUT, 22_050, 1), Some((160.0, 180.0))));
        let rolls = |chaos: f64| -> Vec<String> {
            (1..60)
                .flat_map(|seed| direct(&a, Some("dnb"), 0, 110, chaos, &mut Rng::new(seed)))
                .filter(|c| c.fx.starts_with("roll_build"))
                .map(|c| c.fx)
                .collect()
        };
        let wild = rolls(0.9);
        for id in ["roll_build:1", "roll_build:2"] {
            assert!(wild.iter().any(|x| x == id), "{id} never placed at chaos 0.9: {wild:?}");
        }
        assert!(!wild.iter().any(|x| x == "roll_build:4"), "a 4-bar roll sounds like the track stopped");
        assert!(rolls(0.35).iter().all(|x| x == "roll_build:1"));
        assert!(rolls(0.1).is_empty());
        // A drumless breakdown into the drop is never rolled: it would stutter a pad.
        let mut bare = a.clone();
        for d in bare.drops.clone() {
            for b in d.saturating_sub(8)..d {
                bare.bar_drums[b as usize] = 0.1;
            }
        }
        assert!((1..60)
            .flat_map(|seed| direct(&bare, Some("dnb"), 0, 110, 0.9, &mut Rng::new(seed)))
            .all(|c| !c.fx.starts_with("roll_build") && !c.fx.starts_with("tri_roll")));
        // One lead per build: a roll or a sweep, never both; a riser under a roll only at the wild end.
        for seed in 1..60 {
            for chaos in [0.5, 0.9] {
                let cues = direct(&a, Some("dnb"), 0, 110, chaos, &mut Rng::new(seed));
                for r in cues.iter().filter(|c| c.fx.starts_with("roll_build") || c.fx.starts_with("tri_roll")) {
                    let with = |p: &str| cues.iter().any(|c| c.fx.starts_with(p) && c.reason == r.reason);
                    assert!(!with("hp_sweep"), "sweep under a roll: {cues:?}");
                    assert_eq!(with("riser") || with("mobius"), chaos >= 0.75, "riser under a roll at chaos {chaos}");
                }
            }
        }
        // A long roll brings its own high-pass: no second sweep on the same build.
        for seed in 1..60 {
            let cues = direct(&a, Some("dnb"), 0, 110, 0.9, &mut Rng::new(seed));
            for r in cues.iter().filter(|c| c.fx == "roll_build:2" || c.fx == "roll_build:4") {
                assert!(!cues.iter().any(|c| c.fx.starts_with("hp_sweep") && c.reason == r.reason), "sweep under a long roll: {cues:?}");
            }
        }
    }

    #[test]
    fn a_calm_set_builds_with_the_filter_not_risers() {
        let a = grooving(analyze_pcm(&synth(124.0, 0.3, &LAYOUT, 22_050, 1), Some((110.0, 130.0))));
        let calm: Vec<FxCue> = (1..60).flat_map(|seed| direct(&a, Some("house"), 0, 110, 0.15, &mut Rng::new(seed))).collect();
        assert!(
            !calm.iter().any(|c| c.fx.starts_with("riser") || c.fx.starts_with("roll_build")),
            "calm set got a riser or roll: {calm:?}"
        );
        assert!(calm.iter().any(|c| c.fx.starts_with("hp_sweep")), "a calm set still builds, with the filter");
        let wild: Vec<FxCue> = (1..60).flat_map(|seed| direct(&a, Some("house"), 0, 110, 0.9, &mut Rng::new(seed))).collect();
        let count = |v: &[FxCue], f: &str| v.iter().filter(|c| c.fx.starts_with(f)).count();
        assert!(count(&calm, "hp_sweep") < count(&wild, "riser"), "calm sets build less often than wild ones");
        assert!(count(&calm, "impact") + count(&calm, "sub_drop") < count(&wild, "impact") + count(&wild, "sub_drop"));
        let builds = |chaos| (1..40).map(|s| cut_build(64, chaos, false, &mut Rng::new(s))).collect::<Vec<_>>();
        assert!(builds(0.15).iter().flatten().all(|c| c.fx.starts_with("hp_sweep")));
        for id in ["riser", "mobius"] {
            let n = builds(0.9).iter().filter(|b| b.iter().any(|c| c.fx.starts_with(id))).count();
            assert!((6..30).contains(&n), "{id}: {n} of 39: not the same build every time");
        }
    }

    #[test]
    fn export_catalog_for_the_engine() {
        // The engine's test checks it implements every family in this file.
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/protocol/src/generated");
        std::fs::write(dir.join("fx-catalog.json"), serde_json::to_string_pretty(&catalog()).unwrap() + "\n").unwrap();
    }
}

//! Intent + analysed library -> a set plan the engine performs.
//!
//! 1. Select: score tracks against the intent (genre, artists), widening to
//!    related genres when the library is thin.
//! 2. Order: beam search over sequences, scoring harmonic (Camelot) moves,
//!    tempo compatibility, fit to an energy arc, and artist variety.
//! 3. Script: for each adjacent pair, phrase-aligned cue points and a
//!    transition the pair can actually support. Beatmatched blends need both
//!    grids trustworthy and tempos within +-8% (no keylock yet).
//!
//! Everything is in *track bars* (each track's own grid), so the engine
//! schedules against what the deck is really doing rather than a wall
//! clock. Plans are deterministic for a given seed.

use std::collections::{BTreeMap, HashMap};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::analysis::Analysis;
use crate::genres::{self, Profile};
use crate::harmony;
use crate::intent::{Energy, Intent};
use crate::library::TrackSummary;

#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum TransitionKind {
    Start,
    /// Long overlap, gradual low-EQ swap.
    Blend,
    /// Overlap with a hard low-EQ swap on a downbeat.
    #[serde(rename = "bassswap")]
    BassSwap,
    /// Incoming drop lands on the outgoing drop; bass swaps on the one.
    DoubleDrop,
    /// Outgoing high-passes away while the incoming low-pass opens.
    Filter,
    /// Outgoing echoes out; incoming starts on the next downbeat. Works across tempos.
    EchoOut,
    /// Hard cut on a downbeat. Works across tempos.
    Slam,
    /// Outgoing spins backwards to a stop; incoming drops on the next downbeat.
    Backspin,
    /// Outgoing slows to a halt like a powered-down turntable.
    TapeStop,
    /// "Pull up": the outgoing is wheeled back, then the incoming slams in.
    Rewind,
    /// Outgoing loop-rolls 1 -> 1/16 beat into the incoming's downbeat.
    LoopRoll,
    /// Stems: the incoming's vocal rides the outgoing's last phrase (its own
    /// vocal muted), then the incoming's beat drops in under it.
    AcapellaBuild,
    /// Stems: a live bootleg. The incoming's vocal over the outgoing's drop
    /// for a phrase or two, then the incoming's own drop takes over.
    Bootleg,
    /// Stems: double drop with one singer. Both drops land together, the
    /// outgoing keeps the bass, the incoming brings its vocal and top end.
    Mashup,
    /// Two drops traded on the crossfader, the incoming's landing on the first
    /// cut: two or four bars each, then one, then beats, until the incoming
    /// keeps it. They are never heard together, so the keys don't have to fit.
    Trade,
    /// The incoming's groove is cut in over the outgoing in short stabs that
    /// come closer and closer, then stays. For two grooves without a drop.
    ChopIn,
    /// The outgoing's breakdown is the bed: the incoming rises under it from
    /// behind a closed filter and drops where the outgoing's beat would return.
    Melt,
    /// The outgoing's last two bars roll up (1 to 1/16 beat) over the
    /// incoming's build, and the incoming drops. Nothing stops playing.
    RollIn,
    /// Stems: the outgoing's singer finishes the line over the incoming.
    /// The incoming's beat takes over on a downbeat while the outgoing's
    /// vocal carries on alone for 4 or 8 bars and echoes out; the
    /// incoming's own vocal waits until then. The reverse of a bootleg.
    VocalOut,
    /// Stems with drums: the incoming's drums take over under the outgoing's
    /// bassline and vocal halfway through, then its bass and music land on
    /// its drop. One kit, one bassline at a time.
    DrumSwap,
    /// Between two tempos (140 to 174, or 100 down to 87 under a 174): the
    /// outgoing's build rides the pitch fader to the incoming's tempo, and
    /// the incoming drops where the outgoing's drop would have landed.
    SwitchUp,
    /// Stems: the outgoing's beat falls away and its singer's last word goes
    /// round, tighter and tighter, over the incoming's build into its drop.
    WordLoop,
    /// Three over four: a loop of a beat and a half of the outgoing runs
    /// against the incoming's build, halving into its drop.
    PolyLoop,
    /// The outgoing's drop goes off, stops after two bars, and the real one
    /// is the incoming's. Works across tempos.
    FakeDrop,
    /// The outgoing drains into a big reverb that is cut dead where the
    /// incoming lands, dry. Works across tempos.
    WashOut,
}

impl TransitionKind {
    /// Every way into a song, in the order a menu lists them: long ones, drops, voices, cuts.
    pub const ALL: [Self; 24] = [
        Self::Blend,
        Self::BassSwap,
        Self::Filter,
        Self::Melt,
        Self::DrumSwap,
        Self::DoubleDrop,
        Self::Trade,
        Self::RollIn,
        Self::ChopIn,
        Self::SwitchUp,
        Self::Mashup,
        Self::Bootleg,
        Self::AcapellaBuild,
        Self::VocalOut,
        Self::WordLoop,
        Self::PolyLoop,
        Self::Slam,
        Self::FakeDrop,
        Self::LoopRoll,
        Self::Rewind,
        Self::EchoOut,
        Self::WashOut,
        Self::Backspin,
        Self::TapeStop,
    ];
    pub fn from_id(id: &str) -> Option<Self> {
        Some(match id {
            "blend" => Self::Blend,
            "bassswap" => Self::BassSwap,
            "double_drop" => Self::DoubleDrop,
            "filter" => Self::Filter,
            "echo_out" => Self::EchoOut,
            "slam" => Self::Slam,
            "backspin" => Self::Backspin,
            "tape_stop" => Self::TapeStop,
            "rewind" => Self::Rewind,
            "loop_roll" => Self::LoopRoll,
            "acapella_build" => Self::AcapellaBuild,
            "bootleg" => Self::Bootleg,
            "mashup" => Self::Mashup,
            "trade" => Self::Trade,
            "chop_in" => Self::ChopIn,
            "melt" => Self::Melt,
            "roll_in" => Self::RollIn,
            "vocal_out" => Self::VocalOut,
            "drum_swap" => Self::DrumSwap,
            "switch_up" => Self::SwitchUp,
            "word_loop" => Self::WordLoop,
            "poly_loop" => Self::PolyLoop,
            "fake_drop" => Self::FakeDrop,
            "wash_out" => Self::WashOut,
            _ => return None,
        })
    }
    /// The id used in plans, prompts and the UI ("double_drop").
    pub fn id(self) -> &'static str {
        match self {
            Self::Start => "start",
            Self::Blend => "blend",
            Self::BassSwap => "bassswap",
            Self::DoubleDrop => "double_drop",
            Self::Filter => "filter",
            Self::EchoOut => "echo_out",
            Self::Slam => "slam",
            Self::Backspin => "backspin",
            Self::TapeStop => "tape_stop",
            Self::Rewind => "rewind",
            Self::LoopRoll => "loop_roll",
            Self::AcapellaBuild => "acapella_build",
            Self::Bootleg => "bootleg",
            Self::Mashup => "mashup",
            Self::Trade => "trade",
            Self::ChopIn => "chop_in",
            Self::Melt => "melt",
            Self::RollIn => "roll_in",
            Self::VocalOut => "vocal_out",
            Self::DrumSwap => "drum_swap",
            Self::SwitchUp => "switch_up",
            Self::WordLoop => "word_loop",
            Self::PolyLoop => "poly_loop",
            Self::FakeDrop => "fake_drop",
            Self::WashOut => "wash_out",
        }
    }
    pub fn beatmatched(self) -> bool {
        matches!(self, Self::Blend | Self::BassSwap | Self::DoubleDrop | Self::Filter) || self.situational() || self.stems()
    }
    /// Beatmatched moves that only fit certain moments of two songs.
    pub fn situational(self) -> bool {
        matches!(self, Self::Trade | Self::ChopIn | Self::Melt | Self::RollIn | Self::PolyLoop)
    }
    /// Needs vocal stems on both tracks.
    pub fn stems(self) -> bool {
        matches!(self, Self::AcapellaBuild | Self::Bootleg | Self::Mashup | Self::VocalOut | Self::DrumSwap | Self::WordLoop)
    }
}

#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Transition {
    pub kind: TransitionKind,
    /// Outgoing-track bar where the transition starts.
    pub from_bar: u32,
    /// Length in outgoing bars (0 for a slam).
    pub len: u32,
    /// Outgoing-track bar where the incoming track starts playing its `in_bar`.
    pub enter_at: u32,
    /// Outgoing-track bar of the low-EQ swap (blends) or the shared drop.
    pub swap_at: Option<u32>,
    /// Echo division as a fraction of a bar, for `echo_out`.
    pub echo_div: Option<f64>,
    /// Outgoing-track bar where the outgoing's vocal stem is muted, so two
    /// vocals never clash (stem tracks only).
    #[serde(default)]
    pub vox_out: Option<u32>,
    /// Stem moves: incoming-track bar of a sung hook that loops (phrase-locked
    /// to the outgoing) from `enter_at` until the swap, instead of playing the
    /// incoming's pre-drop bars straight through.
    #[serde(default)]
    pub loop_from: Option<u32>,
    /// Length of that hook loop in incoming bars (4 or 8).
    #[serde(default)]
    pub loop_bars: Option<u32>,
    /// Outgoing-track bar until which the incoming's vocal stem stays muted:
    /// on a double drop where the outgoing is the one really singing, its
    /// vocal leads and hands over to the incoming's here.
    #[serde(default)]
    pub vox_in_from: Option<u32>,
    /// Drop switch: beats of air before the hand-off on a cut. The outgoing
    /// drops out on its last beat while the riser carries on alone, then
    /// the incoming's drop hits.
    #[serde(default)]
    pub air: Option<f64>,
}

impl Transition {
    pub fn kind_label(&self) -> &'static str {
        self.kind.id()
    }
}

#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SetTrack {
    pub id: String,
    pub path: String,
    pub artist: String,
    pub title: String,
    pub bpm: f64,
    pub key: String,
    pub camelot: String,
    pub genre: Option<String>,
    pub genre_label: String,
    /// 0..1, relative to the set's candidate pool.
    pub energy: f64,
    /// playbackRate to apply (1 = original tempo).
    pub rate: f64,
    pub in_bar: u32,
    pub out_bar: u32,
    /// How this track comes in over the previous one.
    pub trans: Transition,
    pub est_sec: f64,
    /// Effects the director placed on this track, in track bars.
    pub fx: Vec<crate::fx::FxCue>,
    /// Semitones to shift this track's key (keylock on): -2..=2, 0 = as recorded.
    #[serde(default)]
    pub key_shift: i32,
    /// Loops of other songs riding this one on the extra decks (see layers.rs).
    #[serde(default)]
    pub layers: Vec<crate::layers::Layer>,
    /// A tempo ride before the exit: from `rate` to the ramp's rate (see `TempoRamp`).
    #[serde(default)]
    pub ramp: Option<TempoRamp>,
    /// Where the track switches tempo by itself (`bpm` is the tempo before it).
    #[serde(default)]
    pub change: Option<crate::analysis::TempoChange>,
}

/// The pitch fader ridden slowly during a track's solo bars, as a DJ walks
/// the tempo toward the next record: playbackRate goes linearly (in bars)
/// from the track's `rate` at `from_bar` to `rate` here at `to_bar`, and
/// stays there. Keylock renders the matching pitch, so the key holds.
#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TempoRamp {
    pub from_bar: u32,
    pub to_bar: u32,
    pub rate: f64,
}

impl SetTrack {
    /// playbackRate the track leaves with (after its ramp, if any).
    pub fn exit_rate(&self) -> f64 {
        self.ramp.map_or(self.rate, |r| r.rate)
    }
}

/// Steepest comfortable tempo ride: 0.25% a bar (4% takes 16 bars), and
/// never steeper than 0.4% a bar when the solo part is short.
const RAMP_SLOPE: f64 = 0.0025;
const RAMP_SLOPE_MAX: f64 = 0.004;

/// The ramp that walks the outgoing from `entry` tempo toward the geometric
/// mean of its own tempo and the incoming's (folded to the same octave), so
/// neither track is stretched further from its own tempo than it must be,
/// within its free bars `[lo, hi]`. None when it isn't worth it (< 0.4%) or
/// there's no room (< 8 bars).
fn plan_ramp(out_bpm: f64, entry: f64, inc_native: f64, lo: u32, hi: u32) -> Option<TempoRamp> {
    let target = (out_bpm * inc_native).sqrt();
    let g = (target / entry).ln();
    if g.abs() < 0.004 || hi < lo + 8 {
        return None;
    }
    let want = ((g.abs() / RAMP_SLOPE / 4.0).ceil() as u32 * 4).max(8);
    let avail = (hi - lo) / 4 * 4;
    let n = want.min(avail);
    if n < 8 {
        return None;
    }
    let g = g.signum() * g.abs().min(n as f64 * RAMP_SLOPE_MAX);
    let rate = ((entry * g.exp() / out_bpm) * 1e5).round() / 1e5;
    Some(TempoRamp { from_bar: hi - n, to_bar: hi, rate })
}

#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SetPlan {
    pub id: String,
    pub created: f64,
    pub title: String,
    pub prompt: String,
    pub intent: Intent,
    pub tracks: Vec<SetTrack>,
    pub est_total_sec: f64,
    /// Target energy per position, for drawing the arc.
    pub arc: Vec<f64>,
    pub notes: Vec<String>,
    /// True when the AI curated this set.
    pub curated: bool,
}

impl SetPlan {
    /// A set saved while some of its songs were counted at half their tempo, brought in line with
    /// the tempos they have `now` (by id): a bar of such a song has become two.
    pub fn in_full_time(&mut self, now: &std::collections::HashMap<String, f64>) {
        let doubled = |id: &str, then: f64| now.get(id).is_some_and(|b| (b / then - 2.0).abs() < 0.2);
        for i in 0..self.tracks.len() {
            let t = &mut self.tracks[i];
            let host = doubled(&t.id, t.bpm);
            // A loop plays near its own speed, so its song's tempo then follows from its host's.
            let heard = t.bpm * t.rate;
            for l in &mut t.layers {
                if doubled(&l.id, heard / l.beat_ratio) {
                    l.src_bar *= 2;
                    l.src_bars *= 2;
                    l.beat_ratio /= 2.0;
                }
                if host {
                    l.from_bar *= 2;
                    l.to_bar *= 2;
                    l.beat_ratio *= 2.0;
                }
            }
            if !host {
                continue;
            }
            t.bpm *= 2.0;
            t.in_bar *= 2;
            t.out_bar *= 2;
            for c in &mut t.fx {
                c.bar *= 2.0;
                c.beats *= 2.0;
            }
            if let Some(r) = &mut t.ramp {
                r.from_bar *= 2;
                r.to_bar *= 2;
            }
            if let Some(c) = &mut t.change {
                c.bar *= 2;
                c.beat /= 2.0;
            }
            for b in [&mut t.trans.loop_from, &mut t.trans.loop_bars].into_iter().flatten() {
                *b *= 2;
            }
            // How the next song comes in is counted in this one's bars.
            if let Some(n) = self.tracks.get_mut(i + 1) {
                let x = &mut n.trans;
                x.from_bar *= 2;
                x.len *= 2;
                x.enter_at *= 2;
                for b in [&mut x.swap_at, &mut x.vox_out, &mut x.vox_in_from].into_iter().flatten() {
                    *b *= 2;
                }
                x.echo_div = x.echo_div.map(|d| d / 2.0);
                x.air = x.air.map(|d| d * 2.0);
            }
        }
    }
}

#[derive(Clone)]
pub struct Candidate {
    pub track: TrackSummary,
    pub analysis: Analysis,
    pub genres: BTreeMap<String, f64>,
    /// AI genre/mood/language tags, when the library has been tagged.
    pub tags: Option<crate::llm::TrackTags>,
    /// Vocal presence per bar (0..1) from the vocal stem, when separated.
    pub vocals: Option<Vec<f32>>,
}

// ---------- small, well-understood helpers (pillar 7) ----------

/// xorshift64*: deterministic, seedable, good enough for musical choices.
pub struct Rng(u64);
impl Rng {
    pub fn new(seed: u64) -> Self {
        Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
    }
    pub fn next_f64(&mut self) -> f64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        (self.0.wrapping_mul(0x2545_F491_4F6C_DD1D) >> 11) as f64 / (1u64 << 53) as f64
    }
    pub fn gauss(&mut self, sd: f64) -> f64 {
        let (u, v) = (self.next_f64().max(1e-12), self.next_f64());
        sd * (-2.0 * u.ln()).sqrt() * (2.0 * std::f64::consts::PI * v).cos()
    }
    pub fn pick<'a, T>(&mut self, items: &'a [(T, f64)]) -> &'a T {
        let total: f64 = items.iter().map(|i| i.1).sum();
        let mut r = self.next_f64() * total;
        for (t, w) in items {
            r -= w;
            if r <= 0.0 {
                return t;
            }
        }
        &items.last().expect("non-empty").0
    }
}

const ARCS: &[(&str, &[(f64, f64)])] = &[
    ("rave", &[(0.0, 0.55), (0.15, 0.8), (0.35, 0.95), (0.55, 0.85), (0.7, 1.0), (0.9, 1.0), (1.0, 0.9)]),
    ("party", &[(0.0, 0.5), (0.25, 0.7), (0.5, 0.85), (0.75, 0.97), (0.9, 0.9), (1.0, 0.8)]),
    ("journey", &[(0.0, 0.35), (0.3, 0.6), (0.6, 0.85), (0.8, 0.95), (1.0, 0.6)]),
    ("hype", &[(0.0, 0.7), (0.2, 0.9), (0.5, 0.95), (0.7, 0.85), (0.9, 1.0), (1.0, 0.85)]),
    ("chill", &[(0.0, 0.3), (0.4, 0.5), (0.7, 0.45), (1.0, 0.3)]),
    // Asked for in words (`intent::shape`).
    ("rise", &[(0.0, 0.1), (0.5, 0.5), (0.85, 0.95), (1.0, 1.0)]),
    ("fall", &[(0.0, 0.95), (0.25, 1.0), (0.6, 0.6), (1.0, 0.15)]),
];

pub fn arc_at(name: &str, x: f64) -> f64 {
    let pts = ARCS.iter().find(|a| a.0 == name).map(|a| a.1).unwrap_or(ARCS[2].1);
    for w in pts.windows(2) {
        let ((x0, y0), (x1, y1)) = (w[0], w[1]);
        if (x0..=x1).contains(&x) {
            return y0 + (y1 - y0) * (x - x0) / (x1 - x0 + 1e-9);
        }
    }
    pts.last().unwrap().1
}

/// Camelot code of a key shifted by `semi` semitones: +7 semitones is one
/// step clockwise on the wheel, so +1 semitone is 7 steps.
pub fn shift_camelot(c: &str, semi: i32) -> String {
    let (Some(n), Some(l)) = (c.get(..c.len().saturating_sub(1)).and_then(|s| s.parse::<i32>().ok()), c.chars().last()) else {
        return c.to_string();
    };
    format!("{}{l}", (n - 1 + 7 * semi).rem_euclid(12) + 1)
}

/// The smallest key shift (|s| <= 2, keylock only) that makes `b` mix
/// harmonically after `a`, with its score. 0 when none is needed or possible.
pub fn best_key_shift(a: &str, b: &str, keylock: bool) -> (i32, f64) {
    let base = camelot_score(a, b);
    if !keylock || base >= 0.85 {
        return (0, base);
    }
    for s in [1, -1, 2, -2] {
        let sc = camelot_score(a, &shift_camelot(b, s));
        if sc >= 0.85 {
            return (s, sc);
        }
    }
    (0, base)
}

/// The key shift (|s| <= 2) that puts `b` a semitone or a whole tone above
/// `a`: a key lift. The fewest semitones of processing win (a whole-tone
/// lift as recorded beats a semitone lift that needs a shift). The relative
/// major/minor of the lifted key counts (same notes). None if out of reach.
pub fn lift_shift(a: &str, b: &str) -> Option<i32> {
    let num = |c: &str| c.get(..c.len().saturating_sub(1)).and_then(|s| s.parse::<i32>().ok());
    for s in [0, 1, -1, 2, -2] {
        for up in [1, 2] {
            if num(&shift_camelot(b, s))? == num(&shift_camelot(a, up))? {
                return Some(s);
            }
        }
    }
    None
}

pub fn camelot_score(a: &str, b: &str) -> f64 {
    let parse = |s: &str| -> Option<(i32, char)> { Some((s[..s.len() - 1].parse().ok()?, s.chars().last()?)) };
    let (Some((na, la)), Some((nb, lb))) = (parse(a), parse(b)) else { return 0.5 };
    let d = (na - nb).rem_euclid(12).min((nb - na).rem_euclid(12));
    match (d, la == lb) {
        (0, true) => 1.0,
        (0, false) => 0.85, // relative major/minor
        (1, true) => 0.9,   // adjacent on the wheel
        (2, true) => 0.55,  // energy boost
        (7, true) => 0.5,   // +7: semitone lift
        _ => 0.15,
    }
}

/// playbackRate for `dst` to match `src`'s tempo, folding octaves (87 vs 174).
pub fn fold_ratio(src_bpm: f64, dst_bpm: f64) -> f64 {
    let mut r = src_bpm / dst_bpm;
    while r > std::f64::consts::SQRT_2 {
        r /= 2.0;
    }
    while r < std::f64::consts::FRAC_1_SQRT_2 {
        r *= 2.0;
    }
    r
}

/// How far a switch-up may bend the outgoing's tempo: 128 to 174 is the most
/// (5 semitones up). Beyond that a song sounds broken, not sped up.
const SWITCH_UP: std::ops::RangeInclusive<f64> = 0.73..=1.37;

/// The tempo a set lives at, when the prompt names one club genre and doesn't
/// ask for tempo changes: the middle of the pool's songs in that genre's
/// range. None when too few of them are there to make a set.
fn home_tempo(it: &Intent, pool: &[(&Candidate, f64)]) -> Option<f64> {
    let mut named = it.genres.iter().filter(|(_, w)| **w >= 0.5);
    let g = genres::profile(named.next()?.0).filter(|g| g.beatmatch)?;
    if named.next().is_some() || asks_switch_ups(&it.prompt) {
        return None;
    }
    // (A folder's or an artist's own songs say where they live: hardstyle is filed under EDM, at 150.)
    let mut v: Vec<f64> = pool.iter().map(|(c, _)| c.analysis.bpm).filter(|b| it.alone || (g.bpm.0..=g.bpm.1).contains(b)).collect();
    v.sort_by(f64::total_cmp);
    let mid = *v.get(v.len() / 2)?;
    let there = pool.iter().filter(|(c, _)| at_home(&c.analysis, mid)).count();
    (there >= 6 && (!it.alone || 2 * there > pool.len())).then_some(mid)
}

/// Comes in and goes out within a natural stretch of `home` (half and double count).
fn at_home(a: &Analysis, home: f64) -> bool {
    [a.bpm, a.exit_bpm()].iter().all(|b| (fold_ratio(home, *b) - 1.0).abs() <= 0.07)
}

fn asks_switch_ups(prompt: &str) -> bool {
    let p = clean(prompt);
    ["switch up", "switchup", "tempo change", "tempo switch", "change tempo"].iter().any(|x| p.contains(x))
}

fn tempo_score(a: f64, b: f64) -> f64 {
    (1.0 - (fold_ratio(a, b) - 1.0).abs() / 0.1).max(0.0)
}

/// Largest tempo change a beatmatched move may use. With keylock the
/// stretcher keeps the key, so a wider window still sounds natural.
fn match_window(keylock: bool) -> f64 {
    if keylock {
        0.10
    } else {
        0.06
    }
}

/// Lowercase words, everything that isn't a letter or digit turned to spaces.
pub(crate) fn clean(s: &str) -> String {
    s.chars()
        .flat_map(char::to_lowercase)
        .map(|c| if c.is_alphanumeric() { c } else { ' ' })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// A cleaned title without what uploaders add at its end.
pub(crate) fn strip_junk(title: &str) -> String {
    let mut core = title.to_string();
    for junk in ["official music video", "official video", "lyric video", "official audio", "lyrics", "audio", "video", "hd", "4k"] {
        if core.ends_with(junk) {
            core = core[..core.len() - junk.len()].trim().to_string();
        }
    }
    core
}

/// Identity of a *song*, not a file: the same song often exists twice (an
/// .opus rip and an .m4a, "(Official Video)" vs "[Lyric Video]", a YouTube
/// title "'RED CUP' | PENTHOUSE TAPES | SEEDHE MAUT" vs the tagged "RED CUP").
/// Returns (title core, artist names). Unicode-aware, so Devanagari titles
/// don't collapse to nothing.
pub fn song_key(artist: &str, title: &str) -> Option<(String, Vec<String>)> {
    let mut t = String::new();
    let mut depth = 0;
    for c in title.chars() {
        match c {
            '(' | '[' | '{' => depth += 1,
            ')' | ']' | '}' => depth = (depth - 1).max(0),
            _ if depth == 0 => t.push(c),
            _ => {}
        }
    }
    // The song is the first segment: after " - ", "|" or "｜" come the uploader's extras.
    let first = t.split(" - ").next().unwrap_or(&t).split(['|', '｜']).next().unwrap_or(&t);
    let core = strip_junk(&clean(first));
    let artists: Vec<String> = artist.split([',', '&', '/']).map(clean).filter(|a| !a.is_empty()).collect();
    (core.chars().count() >= 2).then_some((core, artists))
}

/// One candidate per song: same title core and at least one shared artist
/// (two different songs called "Intro" stay apart). Keeps the copy with a
/// vocal stem, else the first; one in an asked-for folder before either.
pub(crate) fn one_each<'a>(library: &'a [Candidate], folders: &[String]) -> Vec<&'a Candidate> {
    let mut seen: HashMap<String, Vec<(Vec<String>, usize)>> = HashMap::new();
    let mut out: Vec<&Candidate> = vec![];
    for c in library {
        let Some((core, artists)) = song_key(&c.track.artist, &c.track.title) else {
            out.push(c);
            continue;
        };
        let group = seen.entry(core).or_default();
        match group.iter().find(|(a, _)| a.iter().any(|x| artists.contains(x))) {
            Some(&(_, i)) => {
                let rank = |c: &Candidate| (crate::request::in_folder(&c.track.path, folders), c.vocals.is_some());
                if rank(c) > rank(out[i]) {
                    out[i] = c;
                }
            }
            None => {
                group.push((artists, out.len()));
                out.push(c);
            }
        }
    }
    // A song never to be played: no copy of it either.
    let never: Vec<&Candidate> = library.iter().filter(|c| c.track.taste < 0).collect();
    out.retain(|c| !never.iter().any(|n| same_song(n, c)));
    out
}

// ---------- planner ----------

pub struct Options {
    pub seed: u64,
    pub exclude: Vec<String>,
    /// AI curation of `shortlist(...)`: weighed as data, never obeyed blindly.
    pub curation: Option<crate::llm::Curation>,
    /// The engine will keylock (tempo changes keep pitch), so tracks may also
    /// be key-shifted up to 2 semitones to mix harmonically.
    pub keylock: bool,
    /// The library is a hand-picked list (a playlist): play all of it, however
    /// little it fits the prompt, up to two hours unless a length was asked for.
    pub whole: bool,
    /// The running orders of the sets built before this one (track ids, newest
    /// first): this one opens, closes and changes over differently where it can.
    pub recent: Vec<Vec<String>>,
}

/// The tracks worth showing a curator: anything with some genre fit, plus
/// anything the rules couldn't classify at all (the AI may know it), best first.
/// One row per song: a quarter of the rows were second copies, and a pick spent
/// on one was a song short in the set.
///
/// Which ones, where more suit than there is room for, changes with the seed, and
/// songs the last sets (`recent`) played wait a little: by fit alone a DnB prompt
/// showed the same 220 of 581 every time, and the rest of the library never played.
pub fn shortlist<'a>(intent: &Intent, library: &'a [Candidate], max: usize, seed: u64, recent: &[Vec<String>]) -> Vec<&'a Candidate> {
    if !intent.parts.is_empty() {
        // Each leg gets its share of the room: by fit alone one of them could take it all.
        let mut out: Vec<&Candidate> = vec![];
        for (i, p) in intent.parts.iter().enumerate() {
            let own = shortlist(p, library, max / intent.parts.len(), seed.wrapping_add(i as u64), recent);
            out.extend(own.into_iter().filter(|c| !out.iter().any(|o| same_song(o, c))).collect::<Vec<_>>());
        }
        return out;
    }
    let mut rng = Rng::new(seed ^ 0x5407);
    let mut v: Vec<(&Candidate, f64)> = one_each(library, &intent.folders)
        .into_iter()
        .map(|c| (c, fit(c, intent)))
        .filter(|(c, f)| *f >= 0.1 || c.genres.is_empty())
        .collect();
    only_asked(intent, &mut v);
    for (c, f) in v.iter_mut() {
        let heard = recent.iter().any(|set| set.contains(&c.track.id));
        *f -= 0.25 * rng.next_f64() + if heard { 0.12 } else { 0.0 };
        *f += if c.track.taste > 0 { 0.3 } else { 0.0 };
    }
    v.sort_by(|a, b| b.1.total_cmp(&a.1));
    v.into_iter().take(max).map(|(c, _)| c).collect()
}

pub(crate) fn same_song(a: &Candidate, b: &Candidate) -> bool {
    let key = |c: &Candidate| song_key(&c.track.artist, &c.track.title);
    a.track.id == b.track.id || key(a).zip(key(b)).is_some_and(|((x, ax), (y, ay))| x == y && ax.iter().any(|a| ay.contains(a)))
}

/// Which leg of the set a song belongs to: the one it suits best, the earlier if it is a tie.
pub(crate) fn leg_of(c: &Candidate, parts: &[Intent]) -> usize {
    let mut best = (f64::MIN, 0);
    for (i, p) in parts.iter().enumerate() {
        let f = fit(c, p);
        if f > best.0 + 1e-9 {
            best = (f, i);
        }
    }
    best.1
}

/// A set in legs ("tech house into hardstyle, then dnb"): each is chosen and ordered as a
/// set of its own, then all of them are scripted as one, with a ride from one tempo to the next.
/// (Planned as one pool, "big room into hardstyle" was hardstyle from start to end.)
fn plan_legs(intent: &Intent, library: &[Candidate], opts: &Options) -> Result<SetPlan, String> {
    let shares: f64 = intent.parts.iter().map(|p| p.duration_min).sum();
    let mut cur = crate::llm::Curation::default();
    let mut exclude = opts.exclude.clone();
    let mut starts: Vec<String> = vec![];
    for (i, part) in intent.parts.iter().enumerate() {
        let mut p = part.clone();
        // (The length may have been set by hand since the prompt was read.)
        p.duration_min *= if intent.duration_explicit { intent.duration_min / shares.max(1.0) } else { 1.0 };
        p.duration_explicit = !p.alone;
        (p.rapid, p.smooth, p.mashups) = (intent.rapid, intent.smooth, intent.mashups);
        p.style = intent.style.clone();
        if i == 0 && p.energy != Energy::Crazy {
            p.arc = "rise".into();
        }
        let o = Options {
            seed: opts.seed.wrapping_add(i as u64),
            exclude: exclude.clone(),
            curation: None,
            recent: opts.recent.clone(),
            ..*opts
        };
        // (A leg the library has nothing for is left out, not the whole set.)
        let Ok(leg) = plan_one(&p, library, &o, false) else { continue };
        starts.extend(leg.tracks.first().map(|t| t.id.clone()));
        for t in &leg.tracks {
            let Some(c) = library.iter().find(|c| c.track.id == t.id) else { continue };
            exclude.extend(library.iter().filter(|x| same_song(x, c)).map(|x| x.track.id.clone()));
            cur.scores.insert(t.id.clone(), 10.0);
            cur.order.push(t.id.clone());
        }
    }
    if cur.order.is_empty() {
        return Err("Nothing in your library suits any part of this prompt.".into());
    }
    cur.moves = starts.into_iter().skip(1).map(|id| (id, TransitionKind::SwitchUp.id().to_string())).collect();
    let mut set = plan_one(
        intent,
        library,
        &Options { curation: Some(cur), recent: opts.recent.clone(), exclude: opts.exclude.clone(), ..*opts },
        true,
    )?;
    set.curated = false;
    Ok(set)
}

/// A set asked to be one artist's, or one folder's, holds nothing else.
fn only_asked(it: &Intent, songs: &mut Vec<(&Candidate, f64)>) {
    if it.alone && songs.iter().filter(|(_, f)| *f > 1.0).count() >= 2 {
        songs.retain(|(_, f)| *f > 1.0);
    }
}

/// Energy a curator's role implies; blended with the measured energy.
fn role_energy(role: &str) -> Option<f64> {
    Some(match role {
        "opener" => 0.4,
        "builder" => 0.65,
        "peak" => 0.95,
        "closer" => 0.6,
        _ => return None,
    })
}

#[derive(Clone)]
struct Work<'a> {
    c: &'a Candidate,
    fit: f64,
    energy: f64,
    genre: Option<&'static Profile>,
    est_play: f64,
    /// Position in the curator's running order, 0..1.
    rank: Option<f64>,
}

impl Work<'_> {
    fn a(&self) -> &Analysis {
        &self.c.analysis
    }
    /// Seconds bars [from, to) last at a playback rate.
    fn secs(&self, from: u32, to: u32, rate: f64) -> f64 {
        self.a().secs(from, to) / rate
    }
}

pub(crate) fn fit(c: &Candidate, it: &Intent) -> f64 {
    let mut f = if it.genres.is_empty() {
        0.6
    } else {
        let max_w = it.genres.values().cloned().fold(0.0, f64::max);
        let direct: f64 = it.genres.iter().map(|(g, w)| w * c.genres.get(g).copied().unwrap_or(0.0)).sum();
        let related = it
            .genres
            .iter()
            .flat_map(|(g, w)| {
                genres::profile(g)
                    .into_iter()
                    .flat_map(move |p| p.related.iter().map(move |r| 0.35 * w * c.genres.get(*r).copied().unwrap_or(0.0)))
            })
            .fold(0.0, f64::max);
        // A drum & bass song with a rapper on it isn't hip hop: one that is mainly something
        // else, and nothing near what was asked, stays out ("hour long hip hop set" had five).
        let near = |g: &str| it.genres.keys().any(|a| a == g || genres::profile(a).is_some_and(|p| p.related.contains(&g)));
        let main = crate::request::main_genre(c);
        let of = |g: &str| c.genres.get(g).copied().unwrap_or(0.0);
        let stray = main.is_some_and(|m| !near(m) && it.genres.keys().all(|g| of(g) < 0.6 * of(m)));
        // Surely this genre is enough: the last tenth only says whether the file's folder has the
        // genre's name too, and a DnB set took all 18 songs from "DnB" and none from the others.
        let sure = direct / max_w + related;
        // (Big room in a house set is welcome, after the house there is.)
        let its_own = main.is_none_or(|m| it.genres.contains_key(m));
        let sure = if !its_own {
            sure.min(0.7)
        } else if sure >= 0.8 {
            1.0
        } else {
            sure
        };
        sure * if stray { 0.15 } else { 1.0 }
    };
    // A mood prompt that names no genre is about the mood: every song fitted
    // "chill evening" equally, and it opened with a festival anthem. With a
    // genre, the mood only breaks ties inside it.
    let by_mood = if it.genres.is_empty() { 1.0 } else { 0.35 };
    let soft = match c.track.mood.as_deref() {
        Some("chill" | "sad" | "romantic") => 0.25,
        Some("party" | "hype") => -0.2,
        _ => 0.0,
    };
    f += by_mood
        * match it.energy {
            Energy::Chill => soft,
            Energy::Crazy => -soft,
            _ => 0.0,
        };
    f = f.clamp(0.0, 1.0);
    // Asked for by name: over 1 whatever else it is.
    if crate::request::is_by(&c.track.artist, &it.artists) || crate::request::in_folder(&c.track.path, &it.folders) {
        f = f.max(0.05) + 1.0;
    }
    f
}

fn primary_genre(c: &Candidate, it: &Intent) -> Option<&'static Profile> {
    if !it.genres.is_empty() {
        let best = it.genres.iter().max_by(|a, b| {
            let s = |g: &String, w: f64| w * (c.genres.get(g).copied().unwrap_or(0.0) + 0.01);
            s(a.0, *a.1).partial_cmp(&s(b.0, *b.1)).unwrap()
        });
        if let Some((g, _)) = best {
            if c.genres.get(g).copied().unwrap_or(0.0) > 0.1 {
                return genres::profile(g);
            }
        }
    }
    c.genres.iter().max_by(|a, b| a.1.partial_cmp(b.1).unwrap()).and_then(|(g, _)| genres::profile(g))
}

/// Pool-relative 0..1 energy from onset rate, brightness, loud-part share and tempo.
/// Relative on purpose: a chill set's arc should span the chill material
/// available, not be squashed into the bottom of a library that also holds neurofunk.
fn energy_index(pool: &[&Candidate]) -> HashMap<String, f64> {
    let z = |v: Vec<f64>| -> Vec<f64> {
        let m = v.iter().sum::<f64>() / v.len().max(1) as f64;
        let sd = (v.iter().map(|x| (x - m).powi(2)).sum::<f64>() / v.len().max(1) as f64).sqrt().max(1e-9);
        v.iter().map(|x| (x - m) / sd).collect()
    };
    let a: Vec<&Analysis> = pool.iter().map(|c| &c.analysis).collect();
    let hot = z(a.iter().map(|a| a.bar_energy.iter().filter(|e| **e > 0.75).count() as f64 / a.bar_energy.len().max(1) as f64).collect());
    let on = z(a.iter().map(|a| a.onset_rate).collect());
    let cen = z(a.iter().map(|a| a.centroid).collect());
    let bpm = z(a.iter().map(|a| a.bpm.min(180.0)).collect());
    let raw: Vec<f64> = (0..pool.len()).map(|i| 0.4 * on[i] + 0.25 * cen[i] + 0.2 * hot[i] + 0.15 * bpm[i]).collect();
    let mut order: Vec<usize> = (0..pool.len()).collect();
    order.sort_by(|x, y| raw[*x].partial_cmp(&raw[*y]).unwrap());
    let mut out = HashMap::new();
    for (rank, i) in order.iter().enumerate() {
        out.insert(pool[*i].track.id.clone(), 0.15 + 0.85 * rank as f64 / (pool.len().max(2) - 1) as f64);
    }
    out
}

/// How hard a song goes by its AI mood tag, where it has one that says so.
/// The audio measure counts onsets and brightness, and put a metalcore song
/// and a big-room anthem among a library's calmest.
fn mood_energy(c: &Candidate) -> Option<f64> {
    Some(match c.track.mood.as_deref()? {
        "chill" => 0.15,
        "sad" | "romantic" => 0.25,
        "uplifting" => 0.6,
        "party" => 0.7,
        "hype" => 0.9,
        _ => return None,
    })
}

/// `n` songs for a block away from the home tempo: those around the tempo most
/// of the best of them share, then the nearest to it. (Taken by fit alone the
/// block itself went 104, 115, 124, 130, 140, 152.)
fn one_tempo(mut off: Vec<(&Candidate, f64)>, n: usize) -> Vec<(&Candidate, f64)> {
    let away = |c: &Candidate, bpm: f64| (fold_ratio(bpm, c.analysis.bpm) - 1.0).abs();
    let around = |bpm: f64| off.iter().filter(|(c, _)| away(c, bpm) <= 0.05).map(|x| x.1).sum::<f64>();
    let centre = off.iter().map(|(c, _)| c.analysis.bpm).max_by(|a, b| around(*a).total_cmp(&around(*b)));
    if let Some(bpm) = centre {
        // (In steps of 5%: inside one, the better fit goes first.)
        let step = |c: &Candidate| (away(c, bpm) / 0.05).ceil() as i32;
        off.sort_by(|a, b| step(a.0).cmp(&step(b.0)).then(b.1.total_cmp(&a.1)));
    }
    off.truncate(n);
    off
}

/// Per-track planning facts for a pool: energy (pool-relative, nudged by
/// the curator's role), primary genre, intended play time, curator rank.
fn make_works<'a>(intent: &Intent, pool: &[(&'a Candidate, f64)], cur: Option<&crate::llm::Curation>) -> Vec<Work<'a>> {
    let cands: Vec<&Candidate> = pool.iter().map(|p| p.0).collect();
    let energy = energy_index(&cands);
    let pace = match intent.energy {
        Energy::Crazy => 0.85,
        Energy::Party => 0.9,
        Energy::Chill => 1.25,
        Energy::Normal => 1.0,
    } * intent.style.as_deref().and_then(crate::styles::by_id).map_or(1.0, |s| s.play);
    pool.iter()
        .map(|(c, f)| {
            let genre = primary_genre(c, intent);
            let (lo, hi) = genre.map(|g| g.play).unwrap_or((80.0, 150.0));
            let id = &c.track.id;
            let mut e = energy[id];
            if let Some(m) = mood_energy(c) {
                e = 0.65 * e + 0.35 * m;
            }
            if let Some(r) = cur.and_then(|k| k.roles.get(id)).and_then(|r| role_energy(r)) {
                e = 0.55 * e + 0.45 * r;
            }
            let rank = cur.and_then(|k| {
                let i = k.order.iter().position(|x| x == id)?;
                Some(i as f64 / (k.order.len().max(2) - 1) as f64)
            });
            // Rapid: ~40 bars a tune (45-55 s at DnB tempo), drop to drop.
            let play = if intent.rapid { 40.0 * 4.0 * c.analysis.beat } else { (lo + hi) / 2.0 * pace };
            let share = if intent.rapid { 0.6 } else { 0.85 };
            Work { c, fit: *f, energy: e, genre, est_play: (c.analysis.duration * share).min(play), rank }
        })
        .collect()
}

/// What a key shift of 0, 1 or 2 semitones takes off a pair that then fits.
const SHIFT_COST: [f64; 3] = [0.0, 0.35, 0.6];

/// What following a song by one that sounds as different as these songs get takes off.
/// In recorded DJ sets neighbours sound alike, more than their keys fit (Kell and
/// Tzanetakis, ISMIR 2013).
const TONE_COST: f64 = 0.5;

/// How differently each two songs sound, 0..1 against the widest usual difference among
/// them (`from * n + to`). Nothing known counts as nothing.
fn tone_steps(work: &[Work]) -> Vec<f64> {
    let apart = |a: &[f32], b: &[f32]| {
        if a.len() != b.len() || a.is_empty() {
            return 0.0;
        }
        (a.iter().zip(b).map(|(x, y)| ((x - y) as f64).powi(2)).sum::<f64>() / a.len() as f64).sqrt()
    };
    let all: Vec<f64> = work.iter().flat_map(|p| work.iter().map(move |w| apart(&p.a().tone, &w.a().tone))).collect();
    let mut sorted = all.clone();
    sorted.sort_by(f64::total_cmp);
    let wide = sorted.get(all.len() * 9 / 10).copied().unwrap_or(0.0).max(1.0);
    all.iter().map(|d| (d / wide).min(1.0)).collect()
}

/// Too far apart in tempo to be mixed.
pub(crate) fn jumps(a: &Analysis, b: &Analysis, keylock: bool) -> bool {
    (fold_ratio(a.exit_bpm(), b.bpm) - 1.0).abs() > match_window(keylock)
}

/// How well one song mixes into another, by key and tempo.
pub(crate) fn mix_score(a: &Analysis, b: &Analysis, keylock: bool) -> f64 {
    let (ks, key, _) = harmony::pair(a, 0, b, keylock);
    // (Only stem moves may shift by two semitones; anything else would play the clash.)
    // A song in its own key comes first: in 1,557 recorded DJ sets 2.5% were shifted
    // (Kim et al., ISMIR 2020), and at 0.08 a semitone it was 28% of ours.
    0.7 * (key - SHIFT_COST[ks.unsigned_abs().min(2) as usize]) + tempo_score(a.exit_bpm(), b.bpm)
}

/// Target energy per position, for drawing the arc.
pub(crate) fn arc_of(intent: &Intent, n: usize) -> Vec<f64> {
    (0..n).map(|i| (arc_at(&intent.arc, i as f64 / (n.max(2) - 1) as f64) * 1000.0).round() / 1000.0).collect()
}

/// What a whole running order is worth: every song near the energy arc, every
/// neighbour a mix that works. Picking song after song (the beam search
/// alone) leaves the misfits for the end: a 45-minute hip hop set changed
/// tempo by more than a mix can take 10 times in 33 songs, and its energy
/// zigzagged instead of climbing.
struct Flow {
    n: usize,
    fit: Vec<f64>,
    energy: Vec<f64>,
    /// `edge[from * n + to]`: key, tempo and genre.
    edge: Vec<f64>,
    /// `jump[from * n + to]`: too far apart to mix. It can only be cut or bent
    /// into: a change of scene, to be spent on purpose.
    jump: Vec<bool>,
    artist: Vec<String>,
    /// What opening / closing with each song costs: other sets just did.
    opened: Vec<f64>,
    closed: Vec<f64>,
    arc: String,
    /// How much a plain fault (a tempo jump, an artist twice running) costs.
    strict: f64,
}

impl Flow {
    fn new(work: &[Work], arc: &str, keylock: bool, recent: &[Vec<String>]) -> Self {
        let n = work.len();
        let mut edge = vec![0.0; n * n];
        let mut jump = vec![false; n * n];
        let far = tone_steps(work);
        for (i, p) in work.iter().enumerate() {
            for (j, w) in work.iter().enumerate().filter(|x| x.0 != i) {
                jump[i * n + j] = jumps(p.a(), w.a(), keylock);
                edge[i * n + j] = mix_score(p.a(), w.a(), keylock)
                    - if p.genre.map(|g| g.id) != w.genre.map(|g| g.id) { 0.2 } else { 0.0 }
                    - TONE_COST * far[i * n + j];
            }
        }
        // A hand-over heard in the last sets is a repeat, however well it fits:
        // the same prompt built twice shared 7 of 16 and opened alike. It costs
        // less than a tempo jump, and less the longer ago it was.
        let (mut opened, mut closed) = (vec![0.0; n], vec![0.0; n]);
        let at = |id: &String| work.iter().position(|w| &w.c.track.id == id);
        for (k, set) in recent.iter().enumerate() {
            let ago = 0.7f64.powi(k as i32);
            for p in set.windows(2) {
                if let (Some(i), Some(j)) = (at(&p[0]), at(&p[1])) {
                    edge[i * n + j] -= 0.6 * ago;
                }
            }
            for (end, cost) in [(set.first(), &mut opened), (set.last(), &mut closed)] {
                if let Some(i) = end.and_then(at) {
                    cost[i] += 0.8 * ago;
                }
            }
        }
        let lead = |w: &Work| genres::split_artists(&w.c.track.artist).into_iter().next().unwrap_or_default();
        Self {
            n,
            // A song by an artist the prompt names is why the set exists; a merely
            // related one is there to fill the time.
            fit: work
                .iter()
                .map(|w| {
                    w.fit.min(1.2)
                        // What the listener marked as a favourite.
                        + if w.c.track.taste > 0 { 0.4 } else { 0.0 }
                        + if w.fit > 1.0 {
                            2.0
                        } else if w.fit < 0.45 {
                            -0.8
                        } else {
                            0.0
                        }
                })
                .collect(),
            energy: work.iter().map(|w| w.energy).collect(),
            edge,
            jump,
            strict: 1.0,
            artist: work.iter().map(lead).collect(),
            opened,
            closed,
            arc: arc.into(),
        }
    }

    /// The same, with a little noise on every pair and every song's energy, so
    /// another seed is another set. (With noise on the pairs alone the arc
    /// decided a small library's order: 5 orders in 39 seeds.)
    fn shaken(&self, temp: f64, rng: &mut Rng) -> Self {
        let edge = self.edge.iter().map(|e| e + rng.gauss(temp)).collect();
        let energy = self.energy.iter().map(|e| (e + rng.gauss(0.4 * temp)).clamp(0.0, 1.0)).collect();
        Self {
            edge,
            energy,
            jump: self.jump.clone(),
            strict: self.strict,
            fit: self.fit.clone(),
            artist: self.artist.clone(),
            opened: self.opened.clone(),
            closed: self.closed.clone(),
            arc: self.arc.clone(),
            n: self.n,
        }
    }

    /// Per slot: the arc, and the energy this set's own songs can offer there.
    /// A set that needs most of a library can't be all peak, but its hardest
    /// songs still belong where the arc peaks and its softest where it dips.
    /// Reordering changes neither.
    fn shape(&self, seq: &[usize]) -> Vec<(f64, f64)> {
        let last = (seq.len().max(2) - 1) as f64;
        let arc: Vec<f64> = (0..seq.len()).map(|i| arc_at(&self.arc, i as f64 / last)).collect();
        let mut slots: Vec<usize> = (0..seq.len()).collect();
        slots.sort_by(|a, b| arc[*a].total_cmp(&arc[*b]));
        let mut have: Vec<f64> = seq.iter().map(|t| self.energy[*t]).collect();
        have.sort_by(f64::total_cmp);
        let mut shape: Vec<(f64, f64)> = arc.iter().map(|a| (*a, 0.0)).collect();
        for (k, i) in slots.iter().enumerate() {
            shape[*i].1 = have[k];
        }
        shape
    }

    fn score(&self, seq: &[usize]) -> f64 {
        self.score_on(seq, &self.shape(seq))
    }

    fn score_on(&self, seq: &[usize], shape: &[(f64, f64)]) -> f64 {
        let near = |a: f64, b: f64| 1.0 - (2.0 * (a - b).abs()).min(1.0);
        let mut s = 0.0;
        if let (Some(a), Some(z)) = (seq.first(), seq.last()) {
            s -= self.opened[*a] + self.closed[*z];
        }
        // A shape that was asked for is what the set is about.
        let keep = if matches!(self.arc.as_str(), "rise" | "fall") { 2.4 } else { 1.2 };
        for (i, &t) in seq.iter().enumerate() {
            s += 1.3 * self.fit[t] + 0.5 * near(self.energy[t], shape[i].0) + keep * near(self.energy[t], shape[i].1);
            if i > 0 {
                let k = seq[i - 1] * self.n + t;
                s += self.edge[k] - if self.jump[k] { 1.2 * self.strict } else { 0.0 };
            }
            for (back, cost) in [(1, 0.9), (2, 0.3), (3, 0.3)] {
                if i >= back && !self.artist[t].is_empty() && self.artist[seq[i - back]] == self.artist[t] {
                    s -= cost * self.strict;
                }
            }
        }
        s
    }

    /// Move a song, turn a stretch around, or swap one for a song left out,
    /// for as long as any of it helps. Each gain is taken as it is found:
    /// weighing every step against every other took 25 s for a 3-hour set.
    fn improve(&self, seq: &mut Vec<usize>, swap_in: bool) {
        /// Song placements scored at most: about a quarter of a second.
        const BUDGET: usize = 20_000_000;
        /// Songs moved together at most.
        const BLOCK: usize = 6;
        let mut left = BUDGET / seq.len().max(1);
        let mut shape = self.shape(seq);
        let mut now = self.score_on(seq, &shape);
        loop {
            let before = now;
            for i in 0..seq.len() {
                for j in 0..seq.len() {
                    // Move i to j, then turn i..=j around; undone when it doesn't help.
                    if i != j {
                        let t = seq.remove(i);
                        seq.insert(j, t);
                        let s = self.score_on(seq, &shape);
                        if s > now + 1e-6 {
                            now = s;
                        } else {
                            let t = seq.remove(j);
                            seq.insert(i, t);
                        }
                    }
                    if j > i + 1 {
                        seq[i..=j].reverse();
                        let s = self.score_on(seq, &shape);
                        if s > now + 1e-6 {
                            now = s;
                        } else {
                            seq[i..=j].reverse();
                        }
                    }
                }
                // Or a few songs together: three at 90 BPM on the wrong side of a
                // tempo step cost a jump each on the way, moved one by one.
                for len in 2..=BLOCK.min(seq.len().saturating_sub(i + 1)) {
                    for j in 0..=seq.len() - len {
                        if j == i {
                            continue;
                        }
                        let (lo, mid, hi) = if j < i { (j, i, i + len) } else { (i, i + len, j + len) };
                        seq[lo..hi].rotate_left(mid - lo);
                        let s = self.score_on(seq, &shape);
                        if s > now + 1e-6 {
                            now = s;
                        } else {
                            seq[lo..hi].rotate_right(mid - lo);
                        }
                    }
                }
                left = left.saturating_sub((1 + BLOCK) * seq.len());
                if swap_in {
                    for t in 0..self.n {
                        if seq.contains(&t) {
                            continue;
                        }
                        let was = std::mem::replace(&mut seq[i], t);
                        let other = self.shape(seq);
                        let s = self.score_on(seq, &other);
                        if s > now + 1e-6 {
                            (now, shape) = (s, other);
                        } else {
                            seq[i] = was;
                        }
                    }
                    // (Sorting the shape costs about as much as scoring it three times.)
                    left = left.saturating_sub(4 * (self.n - seq.len()));
                }
                if left == 0 {
                    return;
                }
            }
            if now <= before + 1e-6 {
                return;
            }
        }
    }

    /// Put `extra` more songs in (none of `skip`), each where it does most for the whole.
    fn fill(&self, seq: &mut Vec<usize>, extra: usize, skip: &[usize]) {
        for _ in 0..extra {
            let mut best: Option<(f64, usize, usize)> = None;
            for t in (0..self.n).filter(|t| !seq.contains(t) && !skip.contains(t)) {
                for at in 1..=seq.len() {
                    let mut q = seq.clone();
                    q.insert(at, t);
                    let s = self.score(&q);
                    if best.is_none_or(|b| s > b.0) {
                        best = Some((s, t, at));
                    }
                }
            }
            let Some((_, t, at)) = best else { break };
            seq.insert(at, t);
        }
    }

    /// Repair a running order without rewriting it: only a move that mends
    /// something plain (a tempo jump, the same artist twice running) counts.
    fn mend(&self, seq: &mut Vec<usize>) {
        for _ in 0..4 {
            let now = self.score(seq);
            let mut best = (now + 1.0, None);
            for i in 1..seq.len() {
                for j in (1..seq.len()).filter(|j| *j != i) {
                    let mut q = seq.clone();
                    let t = q.remove(i);
                    q.insert(j, t);
                    let s = self.score(&q);
                    if s > best.0 {
                        best = (s, Some(q));
                    }
                }
            }
            let (_, Some(q)) = best else { break };
            *seq = q;
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Cuts {
    Long,
    Quiet,
    No,
}

/// Director cues, energies and play times for scripted tracks. Returns the total seconds.
/// `cuts`: breakdowns may be cut short: the long ones, only the near silent ones (where songs
/// have to last longer), or none (where they are wanted whole).
fn finish(tracks: &mut [SetTrack], seq: &[&Work], intent: &Intent, cuts: Cuts, rng: &mut Rng) -> f64 {
    // FX direction last: it needs every track's final cue points.
    for i in 0..tracks.len() {
        let until = tracks.get(i + 1).map(|n| n.trans.from_bar).unwrap_or(tracks[i].out_bar);
        let genre = tracks[i].genre.clone();
        tracks[i].fx = crate::fx::direct(seq[i].a(), genre.as_deref(), tracks[i].in_bar, until, intent.chaos, rng);
        // Cuts get a build on the outgoing: nothing else may sit in it.
        if let Some(n) = tracks.get(i + 1).filter(|n| !n.trans.kind.beatmatched() && n.trans.kind != TransitionKind::Start) {
            let build = crate::fx::cut_build(n.trans.from_bar, intent.chaos, intent.rapid, rng);
            let start = build.iter().map(|c| c.bar).fold(f64::MAX, f64::min);
            if n.trans.kind == TransitionKind::SwitchUp {
                // The tempo ride is the build.
                let from = n.trans.from_bar as f64;
                tracks[i].fx.retain(|c| c.bar + c.beats / 4.0 <= from);
            } else if start >= tracks[i].in_bar as f64 + 2.0 {
                tracks[i].fx.retain(|c| c.bar + c.beats / 4.0 <= start);
                tracks[i].fx.extend(build);
            }
        }
        if seq[i].c.vocals.is_some() {
            let (lo, hi) = crate::layers::solo_range(tracks, i);
            let mut fx = std::mem::take(&mut tracks[i].fx);
            crate::fx::stem_buttons(seq[i].a(), &mut fx, lo, hi, intent.chaos, |b| vox(seq[i].c, b, b + 1), rng);
            tracks[i].fx = fx;
        }
        tracks[i].energy = (seq[i].energy * 1000.0).round() / 1000.0;
    }
    // Echoes punctuate: a tail on one song in four, never on neighbours and
    // not on a song that leaves on an echo anyway (11 throws, an echo on every
    // loop and echo outs added up to "echo is too much").
    let mut last: Option<usize> = None;
    for i in 0..tracks.len() {
        let leaves = tracks.get(i + 1).is_some_and(|n| n.trans.echo_div.is_some() || n.trans.kind == TransitionKind::Melt);
        let keep = !leaves && last.is_none_or(|l| i >= l + 4);
        let mut kept = 0;
        tracks[i].fx.retain(|c| {
            let rings = crate::fx::rings(&c.fx);
            kept += usize::from(rings && keep);
            !rings || keep
        });
        if leaves || kept > 0 {
            last = Some(i);
        }
    }
    pull_ups(tracks, seq, intent, rng);
    if cuts != Cuts::No {
        break_cuts(tracks, seq, intent, cuts == Cuts::Long);
    }
    let mut total = 0.0;
    for i in 0..tracks.len() {
        let end_bar = tracks.get(i + 1).map(|n| n.trans.enter_at).unwrap_or(tracks[i].out_bar);
        // A pull-up plays its drop twice, plus a bar of rewind.
        let again: f64 = tracks[i]
            .fx
            .iter()
            .filter_map(pull_up_of)
            .map(|(at, back)| seq[i].secs(back, at, tracks[i].rate) + seq[i].secs(at, at + 1, tracks[i].rate))
            .sum();
        let cut: f64 = tracks[i].fx.iter().filter_map(break_cut_of).map(|(at, to)| seq[i].secs(at, to, tracks[i].rate)).sum();
        tracks[i].est_sec = ((seq[i].secs(tracks[i].in_bar, end_bar, tracks[i].rate) + again - cut) * 10.0).round() / 10.0;
        total += tracks[i].est_sec;
    }
    total
}

/// (bar it leaves, bar it goes on from) of a break cut.
pub fn break_cut_of(c: &crate::fx::FxCue) -> Option<(u32, u32)> {
    let n: u32 = c.fx.strip_prefix("cut:")?.parse().ok()?;
    Some((c.bar as u32, c.bar as u32 + n))
}

/// Long breakdowns cut short. A dozen songs of a real library have 24-32 bars
/// without a bassline between their drops, and any set that plays both drops
/// sits through them (over 32 s in one song of ten). The DJ's edit: the start
/// of it, then straight to the bars that build into the drop.
fn break_cuts(tracks: &mut [SetTrack], seq: &[&Work], intent: &Intent, long: bool) {
    // A calm set is there for its breakdowns.
    if intent.energy == crate::intent::Energy::Chill || intent.smooth {
        return;
    }
    for i in 0..tracks.len() {
        let (lo, hi) = crate::layers::solo_range(tracks, i);
        let (w, t) = (seq[i], &tracks[i]);
        let a = w.a();
        let sec = |x: u32, y: u32| w.secs(x, y, t.rate);
        // (Leaves a song its minute: a short one has no time to lose.)
        let end = tracks.get(i + 1).map_or(t.out_bar, |n| n.trans.enter_at);
        // Up to where the next song takes over.
        let edge = tracks.get(i + 1).map_or(hi, |n| n.trans.from_bar.max(n.trans.enter_at)).min(a.bars);
        let pulled = t.fx.iter().find_map(pull_up_of).map(|(at, _)| at);
        // The ride to the next song's tempo often sits in the quiet bars themselves: it goes before them.
        let ahead = |r: TempoRamp, b: u32| {
            let from = (b + r.from_bar).checked_sub(r.to_bar).filter(|f| *f >= lo && pulled.is_none_or(|p| *f > p + 1))?;
            a.bpm_over(from, b).map(|_| TempoRamp { from_bar: from, to_bar: b, ..r })
        };
        let clear = |r: TempoRamp, b: u32, n: u32| b + n < r.from_bar || b > r.to_bar;
        let mut best = None::<(f64, u32, u32)>;
        // Bars without bass, then bars with next to nothing in them: 22 s of a voice and silence
        // is under the first limit, and emptied the room. Those go right up to the hand-over too.
        // And bars of nothing at all, four of them being 11 s in a song that counts at half speed: straight past them.
        for (still, most, breath, minute, dead) in
            [(false, 26.0, 14.0, 60.0, false), (true, 13.0, 5.4, 40.0, false), (true, 4.5, 0.0, 40.0, true)]
        {
            if !still && !long {
                continue;
            }
            let spare = sec(t.in_bar, end) - minute;
            // (Quiet bars are looked for past the ride as well.)
            let hi = if still { tracks.get(i + 1).map_or(hi, |n| n.trans.from_bar.saturating_sub(1)) } else { hi };
            let out = |b: u32| {
                let at = |v: &[f32]| v.get(b as usize).copied().unwrap_or(1.0);
                at(&a.bar_bass) < 0.35 && (!still || at(&a.bar_energy) < if dead { 0.2 } else { 0.5 })
            };
            let mut at_bar = lo;
            while at_bar < hi {
                let from = at_bar;
                let len = (from..if still { edge } else { hi }).take_while(|b| out(*b)).count() as u32;
                let to = from + len;
                let long = len > 0 && sec(from, to) > most;
                // It has to come back with its bass: a song winding down isn't waiting for a drop.
                // (A song that was pulled up has had its edit, unless it goes quiet well after.)
                if !long || (!still && to >= hi) || pulled.is_some_and(|at| !still || from < at + 4) {
                    at_bar = to.max(from + 1);
                    continue;
                }
                // A break's first or last bar often still rings: count from the song's own lines.
                let line = |b: u32| {
                    let near = |x: &&u32| still && x.abs_diff(b) == 1;
                    a.drops.iter().chain(&a.breaks).chain([&edge]).find(near).copied().unwrap_or(b)
                };
                let next = to.max(from + 1);
                let (from, to) = (line(from).max(lo), line(to));
                let len = to.saturating_sub(from);
                let keep = if dead {
                    0
                } else if still {
                    4
                } else {
                    8
                };
                for n in [24u32, 16, 8, 4].into_iter().filter(|n| dead || *n > 4) {
                    // What is left still breathes, and the build into the drop stays whole.
                    if n + keep > len || sec(from, to) - sec(from, from + n) < breath || sec(from, from + n) > spare {
                        continue;
                    }
                    // On a phrase line counted back from the drop, where the fewest words are cut.
                    let words = |b: u32| vox(w.c, b.saturating_sub(1), b + 1) + vox(w.c, b + n - 1, b + n + 1);
                    let cost = |b: u32| if (to - b).is_multiple_of(8) { words(b).min(1.1) } else { words(b) };
                    let at = (from..=to - n - keep)
                        .filter(|b| (to - b).is_multiple_of(4) && b + n + 2 <= hi && a.bpm_over(b.saturating_sub(1), b + n + 1).is_some())
                        .filter(|b| t.ramp.is_none_or(|r| clear(r, *b, n) || still && ahead(r, *b).is_some()))
                        .min_by(|x, y| cost(*x).total_cmp(&cost(*y)));
                    // (Sung throughout, as most are: only between two eights, where its lines end.)
                    if let Some(b) = at.filter(|b| still || (to - b).is_multiple_of(8) || words(*b) < 1.2) {
                        let saved = sec(b, b + n);
                        if best.is_none_or(|(s, ..)| saved > s) {
                            best = Some((saved, b, n));
                        }
                        break;
                    }
                }
                at_bar = next;
            }
        }
        let Some((_, at, n)) = best else { continue };
        let ride = t.ramp.filter(|r| !clear(*r, at, n)).and_then(|r| ahead(r, at));
        let t = &mut tracks[i];
        if let Some(r) = ride {
            // (Effects are timed on a steady beat.)
            t.fx.retain(|c| c.bar + c.beats / 4.0 <= r.from_bar as f64 || c.bar >= at as f64);
            t.ramp = Some(r);
        }
        t.fx.retain(|c| c.bar + c.beats / 4.0 <= at as f64 || c.bar >= (at + n + 1) as f64);
        t.fx.push(crate::fx::FxCue {
            bar: at as f64,
            fx: format!("cut:{n}"),
            beats: 4.0,
            reason: format!("Breakdown cut {n} bars short: on to the drop"),
        });
        t.fx.sort_by(|x, y| x.bar.total_cmp(&y.bar));
    }
}

pub const PULL_UP: &str = "Pull up!";
const PULL_UP_BARS: u32 = 8;

/// (bar it rewinds at, bar it plays again from) of a pull-up cue.
pub fn pull_up_of(c: &crate::fx::FxCue) -> Option<(u32, u32)> {
    (c.fx == "rewind:8" && c.reason.starts_with(PULL_UP)).then(|| (c.bar as u32, (c.bar as u32).saturating_sub(PULL_UP_BARS)))
}

/// Pull-ups: the drop goes off, the DJ wheels it back and drops it again.
/// What the crowd asks for in jungle, DnB, dubstep, grime and dancehall; a
/// treat, so at most one a set unless the prompt asks for them, and only on
/// the set's biggest drops: 8 bars of the drop, a bar of rewind, the drop
/// again from the top. Never in a calm set.
fn pull_ups(tracks: &mut [SetTrack], seq: &[&Work], intent: &Intent, rng: &mut Rng) {
    let n = tracks.len();
    let p = intent.prompt.to_lowercase();
    let asked = ["pull up", "pull-up", "pullup", "reload", "wheel up", "rewind"].iter().any(|w| p.contains(w));
    let culture = |g: Option<&str>| matches!(g, Some("dnb" | "dubstep" | "desi_hiphop" | "hiphop" | "trap"));
    let style = intent.style.as_deref().and_then(crate::styles::by_id).and_then(|s| s.pull_up_every);
    let max = if asked {
        (n / 3).max(2)
    } else if let Some(every) = style {
        n.checked_div(every).map_or(0, |k| k.max(1))
    } else if intent.smooth {
        0
    } else if intent.turntablism {
        (n / 5).max(1)
    } else if intent.chaos < 0.55 || intent.rapid {
        // (A quick mix keeps moving: replaying a drop doubles a tune's time.)
        0
    } else {
        usize::from(intent.chaos >= 0.7)
    };
    if max == 0 {
        return;
    }
    // (track, drop, score) for every track whose drop is big and clear of moves and loops.
    let mut opts: Vec<(usize, u32, f64)> = vec![];
    for i in 0..n {
        // (The opener's crowd isn't warm yet.)
        if i == 0 || !asked && !intent.turntablism && !culture(tracks[i].genre.as_deref()) {
            continue;
        }
        let a = seq[i].a();
        let (lo, hi) = crate::layers::solo_range(tracks, i);
        let mean = |v: &[f32], x: u32, y: u32| {
            let r = &v[(x as usize).min(v.len())..(y as usize).min(v.len())];
            r.iter().sum::<f32>() as f64 / r.len().max(1) as f64
        };
        let best = a
            .drops
            .iter()
            .copied()
            // The pulled bars, the rewind bar, and a bar either side, all clear.
            .filter(|&d| d > lo && d + PULL_UP_BARS + 2 <= hi && a.bpm_over(d.saturating_sub(1), d + PULL_UP_BARS + 1).is_some())
            .map(|d| {
                let e = mean(&a.bar_energy, d, d + PULL_UP_BARS);
                let full = mean(&a.bar_bass, d, d + PULL_UP_BARS).min(mean(&a.bar_drums, d, d + PULL_UP_BARS));
                (d, e + full)
            })
            .filter(|(_, s)| *s >= 1.3)
            .max_by(|x, y| x.1.total_cmp(&y.1));
        if let Some((d, s)) = best {
            // Later in the set is better: the crowd is warm.
            let warm = 0.3 * (i as f64 / n as f64);
            opts.push((i, d, s + warm + rng.gauss(0.1)));
        }
    }
    opts.sort_by(|x, y| y.2.total_cmp(&x.2));
    let mut chosen: Vec<usize> = vec![];
    for (i, d, _) in opts {
        // Not on neighbours: a pull-up is an event.
        if chosen.len() >= max || chosen.iter().any(|c| c.abs_diff(i) < 3) {
            continue;
        }
        chosen.push(i);
        let at = d + PULL_UP_BARS;
        let t = &mut tracks[i];
        // Nothing else rides the pulled bars' end or the rewind bar.
        t.fx.retain(|c| c.bar + c.beats / 4.0 <= at as f64 - 0.5 || c.bar >= (at + 1) as f64);
        t.fx.push(crate::fx::FxCue {
            bar: at as f64,
            fx: "rewind:8".into(),
            beats: 4.0,
            reason: format!("{PULL_UP} The drop goes off: wheel it back and drop it again"),
        });
        t.fx.sort_by(|x, y| x.bar.total_cmp(&y.bar));
    }
}

/// Re-script a set from a track that is already locked in (playing or
/// loaded) through `rest`, in that order. Used when the AI's curated plan
/// arrives while the instant draft is already playing: what the audience
/// has heard stays, the rest follows the curator. The first returned track
/// is `from` itself, with its new exit point and cues.
pub fn rescript(
    intent: &Intent,
    library: &[Candidate],
    from: &SetTrack,
    rest: &[String],
    seed: u64,
    keylock: bool,
) -> Result<Vec<SetTrack>, String> {
    rescript_as(intent, library, Some(from), rest, None, &[], seed, keylock)
}

/// The same, without a track that is fixed (`from: None`), with the moves some songs should
/// come in by, and the loops wanted over them.
#[allow(clippy::too_many_arguments)]
pub(crate) fn rescript_as(
    intent: &Intent,
    library: &[Candidate],
    from: Option<&SetTrack>,
    rest: &[String],
    moves: Option<&BTreeMap<String, String>>,
    loops: &[crate::layers::AiLayer],
    seed: u64,
    keylock: bool,
) -> Result<Vec<SetTrack>, String> {
    let mut rng = Rng::new(seed);
    let find = |id: &str| library.iter().find(|c| c.track.id == id);
    let mut pool: Vec<(&Candidate, f64)> = vec![];
    if let Some(f) = from {
        pool.push((find(&f.id).ok_or("the playing track is no longer in the library")?, 1.0));
    }
    let rest = rest.iter().filter(|id| from.is_none_or(|f| **id != f.id));
    pool.extend(rest.filter_map(|id| find(id)).map(|c| (c, fit(c, intent))));
    if pool.is_empty() {
        return Err("nothing left to play".into());
    }
    let work = make_works(intent, &pool, None);
    let seq: Vec<&Work> = work.iter().collect();
    let mut tracks = script(&seq, intent, from, keylock, moves, &mut rng);
    finish(&mut tracks, &seq, intent, Cuts::Long, &mut rng);
    // The loops. (They were left out here: whenever the AI's set took over from the draft, or
    // the chaos was turned while playing, every vocal over the rest of the night was gone.)
    let hosts: Vec<&Candidate> = seq.iter().map(|w| w.c).collect();
    let tools = loop_tools(intent, library, &hosts, loops);
    let kept = std::mem::take(&mut tracks[0].layers);
    crate::layers::place(&mut tracks, &hosts, &tools, intent, loops, &mut rng);
    if from.is_some() {
        // The fixed song may be playing: its own loops stay where they still fit, and
        // only one over the hand-over, which is new, comes in.
        let (_, hi) = crate::layers::solo_range(&tracks, 0);
        let new = std::mem::take(&mut tracks[0].layers);
        tracks[0].layers =
            kept.into_iter().filter(|l| !l.over_mix && l.to_bar <= hi).chain(new.into_iter().filter(|l| l.over_mix)).collect();
    }
    Ok(tracks)
}

/// Songs outside the set that loops may be taken from: up to 40 that suit the prompt best.
fn loop_tools<'a>(
    intent: &Intent,
    library: &'a [Candidate],
    hosts: &[&Candidate],
    wanted: &[crate::layers::AiLayer],
) -> Vec<(&'a Candidate, f64)> {
    let in_set = |c: &Candidate| hosts.iter().any(|h| same_song(h, c));
    let asked = |c: &Candidate| wanted.iter().any(|l| l.src == c.track.id);
    let mut v: Vec<(&Candidate, f64)> = one_each(library, &intent.folders)
        .into_iter()
        .map(|c| (c, if asked(c) { 1.0 } else { fit(c, intent) }))
        .filter(|(c, f)| *f >= 0.3 && !in_set(c))
        .collect();
    v.sort_by(|a, b| asked(b.0).cmp(&asked(a.0)).then(b.1.total_cmp(&a.1)));
    v.truncate(40);
    v
}

/// Songs one more stretch of a set is made of (minutes).
const MORE_MIN: f64 = 20.0;

/// A set that keeps going: more songs for the same request, by rules, after the ones
/// already played, then scripted on from `last`. `last` comes first in the answer, its
/// exit planned again. Songs come round again only when nothing else suits.
pub fn carry_on(
    intent: &Intent,
    library: &[Candidate],
    last: &SetTrack,
    played: &[String],
    seed: u64,
    keylock: bool,
) -> Result<Vec<SetTrack>, String> {
    // "House into dnb" has got to the dnb: it stays there.
    let mut it = match intent.parts.last() {
        Some(p) => Intent { style: intent.style.clone(), chaos: intent.chaos, ..p.clone() },
        None => intent.clone(),
    };
    (it.duration_min, it.duration_explicit, it.alone) = (MORE_MIN, true, intent.alone);
    if matches!(it.arc.as_str(), "rise" | "fall") {
        it.arc = "party".into(); // the shape was the night's: it has been played
    }
    let mut why = String::from("nothing more to play");
    // The whole night kept out, then only its last hour or so, then the last few songs.
    for back in [played.len(), 24, 6] {
        let old: Vec<&Candidate> =
            played.iter().rev().take(back).chain([&last.id]).filter_map(|id| library.iter().find(|c| c.track.id == *id)).collect();
        let exclude = library.iter().filter(|c| old.iter().any(|o| same_song(o, c))).map(|c| c.track.id.clone()).collect();
        let opts = Options { seed, exclude, curation: None, keylock, whole: false, recent: vec![] };
        match plan(&it, library, &opts) {
            Ok(p) if p.tracks.len() >= 3 => {
                let rest: Vec<String> = p.tracks.into_iter().map(|t| t.id).collect();
                return rescript(&it, library, last, &rest, seed, keylock);
            }
            Ok(_) => {}
            Err(e) => why = e,
        }
    }
    Err(why)
}

pub fn plan(intent: &Intent, library: &[Candidate], opts: &Options) -> Result<SetPlan, String> {
    if intent.parts.len() >= 2 && opts.curation.is_none() && !opts.whole {
        return plan_legs(intent, library, opts);
    }
    plan_one(intent, library, opts, false)
}

/// `fixed`: the curation is a finished running order (`plan_legs`), to be played as it is.
fn plan_one(intent: &Intent, library: &[Candidate], opts: &Options, fixed: bool) -> Result<SetPlan, String> {
    let legs: &[Intent] = if opts.whole { &[] } else { &intent.parts };
    let mut rng = Rng::new(opts.seed);
    let mut notes = vec![];

    // 1. Select.
    let mut unique = one_each(library, &intent.folders);
    // The copy of a song that was picked is the one that plays.
    if let Some(cur) = opts.curation.as_ref().filter(|_| !legs.is_empty()) {
        for c in unique.iter_mut() {
            if !cur.scores.contains_key(&c.track.id) {
                *c = library.iter().find(|x| cur.scores.contains_key(&x.track.id) && same_song(x, c)).unwrap_or(c);
            }
        }
    }
    let never = library.iter().filter(|c| c.track.taste < 0).count();
    if unique.len() + never < library.len() {
        notes.push(format!("{} duplicate files of the same songs were set aside.", library.len() - unique.len() - never));
    }
    let mut scored: Vec<(&Candidate, f64)> =
        unique.into_iter().filter(|c| !opts.exclude.contains(&c.track.id)).map(|c| (c, fit(c, intent))).collect();
    if scored.is_empty() {
        return Err("No analysed tracks yet: add a music folder and let analysis finish.".into());
    }
    if !opts.whole {
        only_asked(intent, &mut scored);
    }
    let cur = opts.curation.as_ref();
    if cur.is_none() && intent.genres.is_empty() && intent.folders.is_empty() && !opts.whole {
        if let Some(s) = crate::request::unknown_style(&intent.prompt) {
            notes.push(format!("Selecta can't tell which of your songs are {s}, so it went by mood and tempo alone."));
        }
    }
    // Asked for bollywood where there is one song of it: say so, rather than quietly play what else fits.
    if !opts.whole {
        for (label, n) in crate::request::scarce(intent, library) {
            notes.push(match n {
                0 => format!("None of your songs look like {label}."),
                1 => format!("Only 1 of your songs looks like {label}."),
                n => format!("Only {n} of your songs look like {label}."),
            });
        }
    }
    if let Some(cur) = cur {
        // A hand-picked list has no vetoes: every song in it was asked for.
        scored.retain(|(c, _)| opts.whole || !cur.avoid.contains(&c.track.id));
        for (c, f) in scored.iter_mut() {
            if let Some(sc) = cur.scores.get(&c.track.id) {
                // Keep the explicit-artist boost (fit > 1) on top of the blend.
                *f = 0.35 * f.min(1.0) + 0.65 * sc / 10.0 + if *f > 1.0 { 1.0 } else { 0.0 };
            }
        }
        if scored.is_empty() {
            return Err("The AI curator vetoed every track for this prompt; try a different vibe.".into());
        }
    }
    scored.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap());
    // Songs needed to fill the time, at 75 s each: moves play many songs
    // shorter than 100 s (hip hop ~83 s), and a pool sized at 100 s ran out,
    // leaving a 30-minute hip hop set at 25.
    let need = intent.duration_min * 60.0 / 75.0;
    let mut pool: Vec<(&Candidate, f64)> = match cur {
        _ if opts.whole => scored.clone(),
        Some(cur) => {
            let picked: Vec<_> = scored.iter().filter(|(c, _)| cur.scores.get(&c.track.id).is_some_and(|s| *s >= 5.0)).cloned().collect();
            let mut p = picked;
            if (p.len() as f64) < need {
                // Top up with the rules' strong matches the curator didn't veto.
                let extra: Vec<_> =
                    scored.iter().filter(|s| s.1 >= 0.45 && !p.iter().any(|q| q.0.track.id == s.0.track.id)).cloned().collect();
                p.extend(extra.into_iter().take(need.ceil() as usize + 2 - p.len().min(need.ceil() as usize + 2)));
            }
            p
        }
        None => scored.iter().filter(|s| s.1 >= 0.45).cloned().collect(),
    };
    if (pool.len() as f64) < need && !opts.whole {
        pool.extend(scored.iter().filter(|s| (0.15..0.45).contains(&s.1)).cloned());
    }
    if (pool.len() as f64) < need.min(4.0) && !opts.whole {
        notes.push("Your library is thin for this prompt, so the set is padded with the closest tracks you have.".into());
        pool = scored.iter().take((need as usize + 2).max(pool.len())).cloned().collect();
    }

    // One home tempo. A "crazy DnB set" went 136, 175, 140, 138, 175, 135,
    // 175, 155, 160, 88, 175: every song fine, no set. Songs away from the
    // genre's tempo stay out, or (when a length was asked for and there
    // aren't enough others) play as one block, with one way in and one out.
    let home = if opts.whole || !legs.is_empty() { None } else { home_tempo(intent, &pool) };
    let mut detour: Vec<String> = vec![];
    let mut thinned = false;
    if let Some(h) = home {
        let (mut on, off): (Vec<_>, Vec<_>) = pool.iter().cloned().partition(|(c, _)| at_home(&c.analysis, h));
        // (Not before the others have played half as long again: a 30-minute
        // DnB set ended on four house songs to make up five minutes.)
        let short = (need / 1.5 - on.len() as f64).ceil().max(0.0) as usize;
        if intent.duration_explicit && short > 0 {
            let take = one_tempo(off, short);
            detour = take.iter().map(|(c, _)| c.track.id.clone()).collect();
            on.extend(take);
        }
        thinned = on.len() < pool.len();
        pool = on;
    }

    // 2. Order.
    let work = make_works(intent, &pool, cur);
    let strong = work.iter().filter(|w| w.fit >= 0.45).count();
    let mean_play = work.iter().map(|w| w.est_play).sum::<f64>() / work.len() as f64;
    let minutes = if opts.whole && !intent.duration_explicit { 120.0 } else { intent.duration_min };
    let count = |play: f64| ((minutes * 60.0 / play.max(30.0)).round() as usize).max(2).min(work.len());
    let n = count(mean_play);
    let temp = if intent.energy == Energy::Chill { 0.15 } else { 0.25 };

    let switch_ups = asks_switch_ups(&intent.prompt);
    let flow = Flow::new(&work, &intent.arc, opts.keylock, &opts.recent);
    // What the curator wants as a loop over other songs isn't a song to fill the time with.
    let looped: Vec<usize> =
        (0..work.len()).filter(|i| cur.is_some_and(|c| c.layers.iter().any(|l| l.src == work[*i].c.track.id))).collect();
    let order = |n: usize, rng: &mut Rng| -> Vec<usize> {
        let step = |seq: &[usize], t: usize, rng: &mut Rng| -> f64 {
            let w = &work[t];
            let x = seq.len() as f64 / (n.max(2) - 1) as f64;
            let liked = if w.c.track.taste > 0 { 0.4 } else { 0.0 };
            let mut s = 1.3 * w.fit.min(1.2) + liked + 1.1 * (1.0 - (2.0 * (w.energy - arc_at(&intent.arc, x)).abs()).min(1.0));
            // Related tracks widen the pool only to fill the time: a strong match
            // that's left goes first (without this a techno set took 3 house tracks
            // while 9 techno ones sat unused).
            if w.fit < 0.45 && strong > n {
                s -= 1.0;
            }
            if let Some(r) = w.rank {
                // The curator's running order is a guide, not a cage: key, tempo and arc still vote.
                s += 0.9 * (1.0 - (2.5 * (r - x).abs()).min(1.0));
            }
            if let Some(&p) = seq.last() {
                let pw = &work[p];
                let bm = pw.genre.is_some_and(|g| g.beatmatch) && w.genre.is_some_and(|g| g.beatmatch);
                // With keylock a clash can be fixed by a small key shift (a little worse than a natural match).
                let (ks, key, _) = harmony::pair(pw.a(), 0, w.a(), opts.keylock);
                let key = key - SHIFT_COST[ks.unsigned_abs().min(2) as usize];
                s += 0.7 * key * if pw.genre.is_some_and(|g| g.beatmatch) { 1.0 } else { 0.6 };
                // Tempo flow matters in every genre: neighbours within the match
                // window can be mixed instead of cut. (Was 0.3 for cut genres,
                // which ordered a hip-hop set 122 -> 90 -> 133 -> 155 BPM.)
                let flow = if bm { 1.1 } else { 0.9 };
                let (from, to) = (pw.a().exit_bpm(), w.a().bpm);
                // Asked for switch-ups, every fourth song is at another tempo
                // (left alone, the order keeps to one and there are none).
                s += if switch_ups && seq.len() % 4 == 3 {
                    let r = fold_ratio(to, from);
                    flow * if SWITCH_UP.contains(&r) && (r - 1.0).abs() > match_window(opts.keylock) { 2.5 } else { 0.0 }
                } else {
                    flow * tempo_score(from, to)
                };
                let recent: Vec<String> = seq.iter().rev().take(3).map(|i| work[*i].c.track.artist.to_lowercase()).collect();
                let me = w.c.track.artist.to_lowercase();
                if recent.first() == Some(&me) {
                    s -= 0.7;
                } else if recent.contains(&me) {
                    s -= 0.3;
                }
                if pw.genre.map(|g| g.id) != w.genre.map(|g| g.id) {
                    s -= 0.1;
                }
            }
            s + rng.gauss(temp)
        };

        let mut beams: Vec<(Vec<usize>, f64)> = vec![(vec![], 0.0)];
        for _ in 0..n {
            let mut next = vec![];
            for (seq, sc) in &beams {
                let mut opts: Vec<(f64, usize)> = (0..work.len()).filter(|i| !seq.contains(i)).map(|i| (step(seq, i, rng), i)).collect();
                opts.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap());
                for (s, i) in opts.into_iter().take(24) {
                    let mut q = seq.clone();
                    q.push(i);
                    next.push((q, sc + s));
                }
            }
            if next.is_empty() {
                break;
            }
            next.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap());
            next.truncate(14);
            beams = next;
        }
        let mut seq = beams.swap_remove(0).0;
        // (A set asked to switch tempo has its switches placed above.)
        if !switch_ups {
            let mut flow = flow.shaken(temp, rng);
            flow.improve(&mut seq, true);
            // One step at a time gets stuck with a few plain faults in it: weigh
            // those heavier and it works its way out. (Not without the noise:
            // that ends in the same order whatever the seed.)
            flow.strict = 3.0;
            flow.improve(&mut seq, false);
        }
        seq
    };
    let mut seq: Vec<&Work> = order(n, &mut rng).iter().map(|i| &work[*i]).collect();
    // The curator's running order is the set when it gave one: the AI places
    // the songs. (As a mere "guide" the beam search reordered it, and the AI's
    // notes then described a different set from the one that played.)
    if let Some(cur) = cur.filter(|c| c.order.len() >= 2) {
        let ordered: Vec<&Work> = cur.order.iter().filter_map(|id| work.iter().find(|w| &w.c.track.id == id)).collect();
        if ordered.len() >= 2 {
            seq = ordered;
            let mut ix: Vec<usize> = seq.iter().filter_map(|w| work.iter().position(|x| std::ptr::eq(x, *w))).collect();
            if opts.whole || thinned {
                // Songs the curator left out (or that take the place of its
                // off-tempo ones) go where they fit best.
                let missing = n.saturating_sub(ix.len());
                flow.fill(&mut ix, missing, &looped);
            }
            if !switch_ups && legs.is_empty() {
                flow.mend(&mut ix);
            }
            seq = ix.iter().map(|i| &work[*i]).collect();
        }
    }

    let one_block = |seq: &mut Vec<&Work>| {
        if !legs.is_empty() && !fixed {
            // The AI's order, leg by leg.
            seq.sort_by_key(|w| leg_of(w.c, legs));
        }
        if let Some(at) = seq.iter().position(|w| detour.contains(&w.c.track.id)) {
            let (away, mut home): (Vec<&Work>, Vec<&Work>) = seq.iter().partition(|w| detour.contains(&w.c.track.id));
            home.splice(at..at, away);
            *seq = home;
        }
    };
    one_block(&mut seq);

    // 3. Script.
    let mut out = script(&seq, intent, None, opts.keylock, cur.map(|c| &c.moves), &mut rng);
    let cuts = if opts.whole { Cuts::No } else { Cuts::Long };
    let mut total = finish(&mut out, &seq, intent, cuts, &mut rng);
    // The track count came from a guess at each song's play time, and moves
    // cut songs shorter than that: "20 min" sets ran 16-18 min, "15 min" 12.
    // Count again from what the script really plays and order once more,
    // unless the curator's running order chose the songs.
    let ordered_by_ai = cur.is_some_and(|c| c.order.len() >= 2) && seq.len() >= 2 && !opts.whole;
    let target = minutes * 60.0;
    let mut tried = vec![seq.len()];
    for _ in 0..3 {
        if ordered_by_ai || (total - target).abs() <= 45.0 {
            break;
        }
        // Real seconds per song so far, then a count that would fill the time.
        let mut again = count(total / out.len().max(1) as f64);
        if tried.contains(&again) {
            again = if total < target { seq.len() + 1 } else { seq.len().saturating_sub(1) }.max(2).min(work.len());
        }
        if tried.contains(&again) {
            break;
        }
        tried.push(again);
        let mut s2: Vec<&Work> = order(again, &mut rng).iter().map(|i| &work[*i]).collect();
        one_block(&mut s2);
        let mut o2 = script(&s2, intent, None, opts.keylock, cur.map(|c| &c.moves), &mut rng);
        let t2 = finish(&mut o2, &s2, intent, cuts, &mut rng);
        if (t2 - target).abs() < (total - target).abs() {
            (seq, out, total) = (s2, o2, t2);
        }
    }
    // Still short of an asked length. The AI above all picks by feel and stops
    // early: "45 min" came back as 30. The songs so far and their order stay;
    // the best of the others go in between until it fits. With no length asked
    // the target is only our guess: then a set may run a fifth under it (a
    // party set of 18 minutes was too little), and only songs that suit go in.
    let goal = if intent.duration_explicit { target } else { 0.8 * target };
    let kept_out: Vec<usize> = (0..work.len()).filter(|i| looped.contains(i) || !intent.duration_explicit && work[*i].fit < 0.45).collect();
    for _ in 0..3 {
        let short = goal - total;
        if opts.whole || fixed || !(intent.duration_explicit || ordered_by_ai) || short <= 60.0 || seq.len() >= work.len() {
            break;
        }
        let mut ix: Vec<usize> = seq.iter().filter_map(|w| work.iter().position(|x| std::ptr::eq(x, *w))).collect();
        flow.fill(&mut ix, ((short / (total / out.len().max(1) as f64)).round() as usize).max(1), &kept_out);
        let mut s2: Vec<&Work> = ix.iter().map(|i| &work[*i]).collect();
        one_block(&mut s2);
        let mut o2 = script(&s2, intent, None, opts.keylock, cur.map(|c| &c.moves), &mut rng);
        let t2 = finish(&mut o2, &s2, intent, cuts, &mut rng);
        if (t2 - goal).abs() >= (total - goal).abs() {
            break;
        }
        (seq, out, total) = (s2, o2, t2);
    }
    // Too many: an asked 30 minutes of calm songs came back as 38. The ones the curator
    // cared for least go, never the opener or the closer.
    for _ in 0..3 {
        let over = total - target;
        if !ordered_by_ai || fixed || !intent.duration_explicit || over <= 0.08 * target || seq.len() <= 4 {
            break;
        }
        let drop = ((over / (total / out.len() as f64)).round() as usize).clamp(1, seq.len() - 3);
        let mut inner: Vec<usize> = (1..seq.len() - 1).collect();
        // (Of equals, the later one: the way in was thought through first.)
        inner.sort_by(|a, b| seq[*a].fit.total_cmp(&seq[*b].fit).then(b.cmp(a)));
        inner.truncate(drop);
        // A leg of the set keeps at least two songs.
        inner.retain(|i| legs.is_empty() || seq.iter().filter(|w| leg_of(w.c, legs) == leg_of(seq[*i].c, legs)).count() > drop + 1);
        let s2: Vec<&Work> = seq.iter().enumerate().filter(|(i, _)| !inner.contains(i)).map(|(_, w)| *w).collect();
        let mut o2 = script(&s2, intent, None, opts.keylock, cur.map(|c| &c.moves), &mut rng);
        let t2 = finish(&mut o2, &s2, intent, cuts, &mut rng);
        if (t2 - target).abs() >= over {
            break;
        }
        (seq, out, total) = (s2, o2, t2);
    }
    // Out of songs that suit: the ones there are play for longer. (Each was
    // still cut at its usual 70 s or so, and an hour of bollywood ran 36 min.)
    if !opts.whole && (intent.duration_explicit || ordered_by_ai) && goal - total > 60.0 {
        let usual: Vec<Work> = seq.iter().map(|w| (*w).clone()).collect();
        // (Nobody asked for the length: a little longer, not twice.)
        let most = if intent.rapid || !intent.duration_explicit { 1.4 } else { 2.5 };
        // (The longest that came out short, and the shortest that came out long: the
        // answer is between them. It only went up, from 5 minutes under to 7 over.)
        let (mut under, mut over) = ((1.0, total), None::<f64>);
        for _ in 0..5 {
            if (goal - total).abs() <= 45.0 || under.0 >= most {
                break;
            }
            let stretch = over.map_or((under.0 * (goal / under.1).max(1.05)).min(most), |o| (under.0 + o) / 2.0);
            let mut longer = usual.clone();
            for w in longer.iter_mut() {
                w.est_play = (w.est_play * stretch).min(0.85 * w.c.analysis.duration).max(w.est_play);
            }
            let refs: Vec<&Work> = longer.iter().collect();
            let mut o2 = script(&refs, intent, None, opts.keylock, cur.map(|c| &c.moves), &mut rng);
            let t2 = finish(&mut o2, &refs, intent, if opts.whole { Cuts::No } else { Cuts::Quiet }, &mut rng);
            if t2 < goal {
                under = (stretch, t2);
            } else {
                over = Some(stretch);
            }
            if (t2 - goal).abs() < (total - goal).abs() {
                total = t2;
                out = o2;
            }
        }
        if intent.duration_explicit && goal - total > 0.1 * goal {
            notes.push(format!("Your library has about {:.0} minutes that suit this prompt.", total / 60.0));
        }
    }
    let near = seq.iter().filter(|w| w.fit < 0.45).count();
    if near > 0 && !opts.whole {
        notes.push(format!(
            "{near} of these {} songs are close relatives: your library has {strong} that suit this prompt well.",
            seq.len()
        ));
    }
    if !legs.is_empty() {
        // (Where a leg that has songs here begins. Legs planned apart keep their order; a tie would misname one.)
        let mut at = 0.0;
        let mut heard: Vec<(usize, f64)> = vec![];
        for (w, t) in seq.iter().zip(&out) {
            let l = leg_of(w.c, legs);
            if heard.last().is_none_or(|h| l > h.0) {
                heard.push((l, at));
            }
            at += t.est_sec;
        }
        let said: Vec<String> =
            heard.iter().map(|(l, s)| format!("{} from {}:{:02}", legs[*l].short_name(), (s / 60.0) as u32, (s % 60.0) as u32)).collect();
        notes.push(format!("In {} parts: {}.", said.len(), said.join(", ")));
    }
    if intent.alone && !intent.duration_explicit && total < 1500.0 {
        notes.push(format!(
            "Only what you asked for: about {:.0} minutes of it. Ask for a length to add songs that go with it.",
            total / 60.0
        ));
    } else if !intent.duration_explicit && !opts.whole && total < 0.6 * target {
        notes.push(format!("Your library has about {:.0} minutes that suit this prompt.", total / 60.0));
    }
    // 4. Layers: loops of other songs over these, on the extra decks. Tools
    // are tracks outside the set that still fit the prompt.
    let in_set: Vec<&str> = seq.iter().map(|w| w.c.track.id.as_str()).collect();
    let set_songs: Vec<_> = seq.iter().filter_map(|w| song_key(&w.c.track.artist, &w.c.track.title)).collect();
    let mut tools: Vec<(&Candidate, f64)> = scored
        .iter()
        .filter(|(c, f)| *f >= 0.3 && !in_set.contains(&c.track.id.as_str()))
        .filter(|(c, _)| song_key(&c.track.artist, &c.track.title).is_none_or(|k| !set_songs.contains(&k)))
        .take(40)
        .cloned()
        .collect();
    // Whatever the curator asked to loop is a source, however it scored.
    for l in cur.map(|c| c.layers.as_slice()).unwrap_or(&[]) {
        if !in_set.contains(&l.src.as_str()) && !tools.iter().any(|(c, _)| c.track.id == l.src) {
            if let Some(c) = library.iter().find(|c| c.track.id == l.src) {
                tools.push((c, 1.0));
            }
        }
    }
    let hosts: Vec<&Candidate> = seq.iter().map(|w| w.c).collect();
    notes.extend(crate::layers::place(&mut out, &hosts, &tools, intent, cur.map(|c| c.layers.as_slice()).unwrap_or(&[]), &mut rng));
    let len = out.len();
    let created = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0);
    Ok(SetPlan {
        id: format!("{:016x}", opts.seed ^ created.to_bits()),
        created,
        title: cur.and_then(|c| c.title.clone()).unwrap_or_else(|| intent.title.clone()),
        prompt: intent.prompt.clone(),
        intent: Intent { vibe: cur.and_then(|c| c.vibe.clone()).or_else(|| intent.vibe.clone()), ..intent.clone() },
        tracks: out,
        est_total_sec: (total * 10.0).round() / 10.0,
        arc: arc_of(intent, len),
        notes: notes.into_iter().chain(cur.into_iter().flat_map(|c| c.moments.iter().map(|m| format!("DJ idea · {m}")))).collect(),
        curated: cur.is_some(),
    })
}

/// Bar offset (mod 8) of a track's phrases: where most of its drops land,
/// else where its music starts. A track with a one-bar pickup drops on bar
/// 17, 49...: phrases counted from bar 0 put every blend a bar off.
pub(crate) fn phrase_anchor(a: &Analysis) -> u32 {
    let mut n = [0usize; 8];
    for d in &a.drops {
        n[(*d % 8) as usize] += 1;
    }
    let (k, c) = n.iter().enumerate().max_by_key(|x| *x.1).unwrap_or((0, &0));
    if *c >= 2 && 2 * c > a.drops.len() {
        k as u32
    } else {
        a.start_bar % 8
    }
}

pub(crate) fn phrases(a: &Analysis, lo: u32, hi: u32) -> Vec<u32> {
    let s0 = a.start_bar + (phrase_anchor(a) + 8 - a.start_bar % 8) % 8;
    let mut v: Vec<u32> = std::iter::once(a.start_bar).chain((s0..a.bars).step_by(8)).filter(|b| (lo..=hi).contains(b)).collect();
    v.extend(a.sections.iter().map(|s| s.start).filter(|b| (lo..=hi).contains(b)));
    v.sort_unstable();
    v.dedup();
    v
}

/// Where a set's first song starts: not at the top of a minute of near silence, but eight bars
/// before it gets going (22 s of a far-off pad opened a "rapid fire" set).
fn opening_bar(a: &Analysis, intent: &Intent) -> u32 {
    if intent.energy == Energy::Chill || intent.smooth {
        return a.start_bar;
    }
    let at = |v: &[f32], b: u32| v.get(b as usize).copied().unwrap_or(1.0);
    let quiet = (a.start_bar..a.bars).take_while(|b| at(&a.bar_energy, *b) < 0.5 && at(&a.bar_bass, *b) < 0.35).count() as u32;
    // (Whole eights, so it still starts on a phrase; and a song that never gets going is left as it is.)
    if a.start_bar + quiet + 32 > a.bars {
        return a.start_bar;
    }
    a.start_bar + (quiet.saturating_sub(8) / 8) * 8
}

fn choose_in(w: &Work, cut: bool, intent: &Intent, rng: &mut Rng) -> u32 {
    let a = w.a();
    let drops: Vec<u32> = a.drops.iter().cloned().filter(|d| *d > a.start_bar).collect();
    if cut {
        let p = if matches!(intent.energy, Energy::Crazy | Energy::Party) { 0.55 } else { 0.3 };
        if let Some(&d) = drops.first() {
            if rng.next_f64() < p {
                // Hook-to-hook: come in 4-8 bars before the first drop/chorus.
                return d.saturating_sub(if rng.next_f64() < 0.5 { 4 } else { 8 }).max(a.start_bar);
            }
        }
        // Skip an over-long quiet intro on cut-style genres.
        if let Some(s) = a.sections.iter().find(|s| s.energy > 0.55 && s.start.saturating_sub(a.start_bar) > 16) {
            return s.start - 8;
        }
    }
    a.start_bar
}

fn choose_out(w: &Work, in_bar: u32, rate: f64, overlap: u32) -> u32 {
    let a = w.a();
    let min_bar = in_bar + 16.max(overlap + 8);
    let max_bar = a.bars.saturating_sub(1);
    if min_bar >= max_bar {
        return max_bar;
    }
    let mut cands = phrases(a, min_bar, max_bar);
    if a.outro_bar >= min_bar {
        cands.push(a.outro_bar);
    }
    if cands.is_empty() {
        return max_bar;
    }
    let e = &a.bar_energy;
    let mean = |s: usize, t: usize| e[s.min(e.len())..t.min(e.len())].iter().sum::<f32>() as f64 / (t - s).max(1) as f64;
    *cands
        .iter()
        .min_by(|x, y| {
            let cost = |b: u32| {
                let b = b as usize;
                // How far from the intended play time, in 8-bar phrases.
                let mut c = (w.secs(in_bar, b as u32, rate) - w.est_play).abs() * rate * a.bpm_at(b as u32) / (60.0 * 32.0);
                if mean(b, b + 8) < mean(b.saturating_sub(8), b) - 0.12 {
                    c -= 0.8; // leave as the energy falls: never a dull moment
                }
                if a.breaks.contains(&(b as u32)) || b as u32 == a.outro_bar {
                    c -= 0.5;
                }
                c
            };
            cost(**x).partial_cmp(&cost(**y)).unwrap()
        })
        .unwrap()
}

/// Mean vocal presence of a track over bars [lo, hi) (0 without a stem).
pub(crate) fn vox(c: &Candidate, lo: u32, hi: u32) -> f64 {
    let Some(v) = &c.vocals else { return 0.0 };
    let (lo, hi) = (lo as usize, (hi as usize).min(v.len()));
    if hi <= lo {
        return 0.0;
    }
    v[lo..hi].iter().map(|x| *x as f64).sum::<f64>() / (hi - lo) as f64
}

/// The track's strongest sung hook: a phrase-aligned 8-bar window (else 4)
/// past the intro, where the vocal is present almost throughout, preferring
/// the line that leads into a drop or is sung in the loudest part (the
/// chorus): the most continuously sung bars are often just a verse.
pub(crate) fn vocal_hook(c: &Candidate) -> Option<(u32, u32)> {
    let a = &c.analysis;
    c.vocals.as_ref()?;
    for len in [8u32, 4] {
        let best = (a.start_bar + 8..a.bars.saturating_sub(len + 4))
            .step_by(4)
            .map(|s| {
                // Every bar of the loop should be sung: the weakest bar counts most.
                let min = (s..s + len).map(|b| vox(c, b, b + 1)).fold(1.0, f64::min);
                let sung = 0.6 * min + 0.4 * vox(c, s, s + len);
                let near_drop = a.drops.iter().any(|d| s + len == *d || (*d..*d + 16).contains(&s));
                let e = &a.bar_energy;
                let (x, y) = ((s as usize).min(e.len()), ((s + len) as usize).min(e.len()));
                let energy = if y > x { e[x..y].iter().sum::<f32>() as f64 / (y - x) as f64 } else { 0.0 };
                (s, sung, sung + if near_drop { 0.2 } else { 0.0 } + 0.2 * energy)
            })
            .filter(|b| b.1 >= 0.5)
            .max_by(|x, y| x.2.total_cmp(&y.2));
        if let Some((s, _, _)) = best {
            return Some((s, len));
        }
    }
    None
}

/// Whether the singer leads into bar `land` for `lead` bars: there throughout, and to the end.
fn sung_into(c: &Candidate, land: u32, lead: u32) -> bool {
    let lo = land - lead;
    vox(c, lo, land) >= 0.5 && (lo..land).step_by(2).all(|b| vox(c, b, b + 2) >= 0.35) && vox(c, land - 1, land) >= 0.4
}

/// A hook's first bar and length, where one is looped.
type Hook = Option<(u32, u32)>;

/// An acapella build's voice: (landing, bars, hook to play instead). The song's own
/// way into its drop comes first: four in five sing one, and it was written for this.
/// Only without it does the hook from elsewhere in the song lead in.
fn lead_voice(c: &Candidate, leads: &[u32]) -> Option<(u32, u32, Hook)> {
    let a = &c.analysis;
    let to = |lead: u32| {
        let mut v = landings(a, lead);
        // (A drop, before a part that is only louder.)
        v.sort_by_key(|b| (fades_away(a, *b), !a.drops.contains(b)));
        v
    };
    let own = leads.iter().find_map(|n| to(*n).into_iter().find(|l| sung_into(c, *l, *n)).map(|l| (l, *n, None)));
    own.or_else(|| {
        let hook = vocal_hook(c)?;
        let lead = *leads.iter().find(|n| **n >= hook.1)?;
        Some((*to(lead).first()?, lead, Some(hook)))
    })
}

/// Bars of [lo, hi) where the song has no bass and little else: with its voice
/// muted for another singer, next to nothing is left of it. (Checked on stems:
/// finds 4 in 5 bars that fall 12 dB without the voice.)
fn bare(a: &Analysis, lo: u32, hi: u32) -> usize {
    (lo..hi.min(a.bars)).filter(|b| a.bar_bass.get(*b as usize).is_some_and(|x| *x < 0.2) && e_at(a, *b) < 0.7).count()
}

/// Bars where a track is a good instrumental bed for someone else's vocal:
/// drops and energetic sections, else any phrase whose next 16 bars are hot.
fn beds(a: &Analysis) -> Vec<u32> {
    let mut v = landings(a, 0);
    if v.is_empty() {
        let e = &a.bar_energy;
        v = (a.start_bar..a.bars.saturating_sub(16))
            .step_by(8)
            .filter(|b| {
                let s = &e[(*b as usize).min(e.len())..((*b + 16) as usize).min(e.len())];
                !s.is_empty() && s.iter().sum::<f32>() / s.len() as f32 >= 0.6
            })
            .collect();
    }
    v
}

/// Whether a track has a clear sung hook to loop (for the AI's track facts).
pub fn has_vocal_hook(c: &Candidate) -> bool {
    vocal_hook(c).is_some()
}

/// Where a track can "land": its drops and rising sections, at least `lead` bars in.
fn landings(a: &Analysis, lead: u32) -> Vec<u32> {
    let mut v: Vec<u32> = a
        .drops
        .iter()
        .cloned()
        .chain(a.sections.iter().filter(|s| s.energy > 0.55).map(|s| s.start))
        .filter(|b| *b >= a.start_bar + lead && *b + 8 < a.bars)
        .collect();
    v.sort_unstable();
    v.dedup();
    // (The ones that hold first: a song that lands and is in its breakdown four
    // bars later has nothing to say yet.)
    v.sort_by_key(|b| fades_away(a, *b));
    v
}

/// Whether a song that takes over on `b` goes into a breakdown within eight bars,
/// with no drop right behind it: "BEATS FOR THE UNDERGROUND" took over on the last
/// four bars before 30 without a beat.
fn fades_away(a: &Analysis, b: u32) -> bool {
    let now = e_mean(a, b, b + 2);
    (b + 1..b + 9).take_while(|j| j + 4 <= a.bars).any(|j| {
        let low = e_mean(a, j, j + 4);
        low < 0.55 && low < now - 0.25 && !a.drops.iter().any(|d| (j..j + 8).contains(d))
    })
}

/// Place a stem move: (incoming in_bar, outgoing out_bar, transition), or
/// None when these two tracks don't have the material for it.
fn place_stem_move(
    kind: TransitionKind,
    p: &Work,
    w: &Work,
    prev_in: u32,
    prev_rate: f64,
    rng: &mut Rng,
) -> Option<(u32, u32, Transition)> {
    let (pa, a) = (p.a(), w.a());
    // The outgoing drop nearest to where the outgoing was meant to end anyway.
    let near = |d: &u32| (p.secs(prev_in, *d, prev_rate) - p.est_play).abs();
    let t = |from_bar, len, enter_at, swap_at, vox_out| Transition {
        kind,
        from_bar,
        len,
        enter_at,
        swap_at: Some(swap_at),
        echo_div: Some(0.125),
        vox_out,
        loop_from: None,
        loop_bars: None,
        vox_in_from: None,
        air: None,
    };
    let sung = |mut tr: Transition, hook: Hook| {
        (tr.loop_from, tr.loop_bars) = hook.unzip();
        tr
    };
    // About a quarter of a minute of voice: 8 bars, or 16 where they fly by.
    let leads: &[u32] = if 4.0 * a.beat < 1.5 { &[16, 8] } else { &[8] };
    match kind {
        TransitionKind::AcapellaBuild => {
            for n in leads {
                let Some((land, lead, hook)) = lead_voice(w.c, &[*n]) else { continue };
                let mut ob = choose_out(p, prev_in, prev_rate, lead);
                if ob < prev_in + 8 + lead {
                    continue;
                }
                // The bed keeps playing: a two-bar stop in it left chopped
                // vocals over nothing (a third of these moves on a real library).
                if bare(pa, ob - lead, ob) > 0 {
                    let first = (prev_in + 8 + lead).max(ob.saturating_sub(24));
                    let line = phrases(pa, first, (ob + 24).min(pa.bars.saturating_sub(1)));
                    let full = line.into_iter().filter(|b| *b >= first && bare(pa, b - lead, *b) == 0);
                    ob = full.min_by(|x, y| near(x).total_cmp(&near(y))).unwrap_or(ob);
                }
                let from = ob - lead;
                let mute = (vox(p.c, from, ob) > 0.12).then_some(from);
                return Some((land - lead, ob, sung(t(from, lead, from, ob, mute), hook)));
            }
            None
        }
        TransitionKind::Bootleg => {
            let (land, lead, hook) = lead_voice(w.c, &[16, 8])?;
            // The bed: a drop, or (hip hop rarely has EDM drops) any energetic
            // section or phrase of the outgoing.
            let od = beds(pa).into_iter().filter(|d| *d >= prev_in + 8 && d + lead + 1 < pa.bars).min_by(|x, y| {
                let key = |d: &u32| (bare(pa, *d, d + lead).min(2), near(d));
                let (x, y) = (key(x), key(y));
                x.0.cmp(&y.0).then(x.1.total_cmp(&y.1))
            })?;
            Some((land - lead, od + lead, sung(t(od, lead, od, od + lead, Some(od)), hook)))
        }
        TransitionKind::VocalOut => {
            // The outgoing still sings on a phrase line, for the whole tail;
            // the incoming comes in under it 8 bars before and takes over on
            // one of its landings, its own vocal held until the line ends.
            let tail = if rng.next_f64() < 0.5 { 8 } else { 4 };
            let lead = 8u32;
            let land = landings(a, lead).into_iter().next()?;
            let first = prev_in + 8 + lead;
            let s = (first..pa.bars.saturating_sub(tail + 1))
                .filter(|b| b.saturating_sub(pa.start_bar) % 8 == 0 && vox(p.c, *b, b + tail) >= 0.45 && vox(p.c, b - 1, *b) >= 0.3)
                .min_by(|x, y| near(x).total_cmp(&near(y)))?;
            let mut tr = t(s - lead, lead + tail, s - lead, s, None);
            tr.echo_div = Some(0.1875);
            tr.vox_in_from = Some(s + tail);
            Some((land - lead, s + tail, tr))
        }
        TransitionKind::Mashup => {
            // Double drop where the incoming sings over the outgoing's beat.
            let idrop = a.drops.iter().cloned().find(|d| d.saturating_sub(a.start_bar) >= 8 && vox(w.c, *d, d + 16) >= 0.3)?;
            let od =
                pa.drops.iter().cloned().filter(|d| *d > prev_in + 16 && d + 17 < pa.bars).min_by(|x, y| near(x).total_cmp(&near(y)))?;
            let mut lead = 16.min(idrop - a.start_bar).min(od.saturating_sub(prev_in + 4));
            lead -= lead % 4;
            if lead < 8 {
                return None;
            }
            Some((idrop - lead, od + 16, Transition { echo_div: None, ..t(od - lead, lead + 16, od - lead, od, Some(od)) }))
        }
        _ => None,
    }
}

/// What the set has done so far, for variety.
struct History {
    used: HashMap<TransitionKind, u32>,
    prev: Option<TransitionKind>,
}

/// The genre's and the prompt's taste for each move on this pair (a prior:
/// `script` then places each one and scores how it would actually sound).
fn transition_weights(p: &Work, t: &Work, compat: bool, stem_ok: bool, hist: &History, it: &Intent) -> Vec<(TransitionKind, f64)> {
    let (used, prev) = (&hist.used, hist.prev);
    let chaos = it.chaos;
    let prof = p.genre.or(t.genre);
    let mut weights: Vec<(TransitionKind, f64)> = prof
        .map(|g| g.transitions.iter().filter_map(|(id, w)| TransitionKind::from_id(id).map(|k| (k, *w))).collect())
        .unwrap_or_else(|| {
            vec![(TransitionKind::EchoOut, 2.0), (TransitionKind::Filter, 2.0), (TransitionKind::Slam, 1.0), (TransitionKind::Blend, 1.0)]
        });
    if compat {
        // Cut genres' tables have no blends; when the tempos line up, a real
        // DJ blends anyway: give them the beatmatched moves.
        for (k, w) in [
            (TransitionKind::BassSwap, 3.0),
            (TransitionKind::Blend, 1.5),
            (TransitionKind::DoubleDrop, 1.5),
            (TransitionKind::Filter, 1.0),
        ] {
            if !weights.iter().any(|x| x.0 == k) {
                weights.push((k, w));
            }
        }
    }
    if compat && stem_ok && it.mashups > 0.0 {
        // Stem moves aren't in the genre tables: any genre can ride a vocal.
        let w = 2.5 * it.mashups;
        weights.push((TransitionKind::AcapellaBuild, w));
        weights.push((TransitionKind::Bootleg, 0.8 * w));
        weights.push((TransitionKind::Mashup, w));
    }
    if compat && stem_ok {
        // Letting the singer finish over the next record is a stem move any
        // set can use, calm or wild: it doesn't wait on a mashup prompt.
        weights.push((TransitionKind::VocalOut, 1.2 + it.mashups));
        // Drums first, then the bass on the drop: a bass swap with one more
        // step, and more of one the wilder the set.
        weights.push((TransitionKind::DrumSwap, 1.5 + 1.5 * chaos));
        weights.push((TransitionKind::WordLoop, 1.5 * situational(chaos)));
    }
    if compat {
        // Situational moves aren't in the tables either: `place_move` finds
        // the moment for them, or the pair doesn't get one. Trades, chop-ins
        // and roll-ins are cuts and loop rolls: a calm set all but never gets
        // one (at `0.5 + chaos` a chill sunset set still drew a trade, a
        // chop-in and a roll-in in 11 tracks).
        let wild = situational(chaos);
        weights.push((TransitionKind::Trade, 1.8 * wild));
        weights.push((TransitionKind::ChopIn, 2.0 * wild));
        weights.push((TransitionKind::RollIn, 2.2 * wild));
        weights.push((TransitionKind::PolyLoop, 2.2 * wild));
        weights.push((TransitionKind::Melt, 3.0));
    }
    // Tricks any two songs can do: the drop that wasn't the drop, and the big reverb.
    weights.push((TransitionKind::FakeDrop, 2.2 * situational(chaos)));
    weights.push((TransitionKind::WashOut, 2.2));
    if !compat {
        weights.retain(|(k, _)| !k.beatmatched());
        if weights.is_empty() {
            weights = vec![(TransitionKind::EchoOut, 2.0), (TransitionKind::Slam, 1.0)];
        }
        // The one move that carries the room across tempos instead of cutting.
        // The order leaves a jump or two a set: those are its place (slams took
        // 28 of 72 on a real library, switch-ups 17). A calm set echoes out.
        let asked = asks_switch_ups(&it.prompt);
        let again = 0.8f64.powi(used.get(&TransitionKind::SwitchUp).copied().unwrap_or(0) as i32);
        weights.push((TransitionKind::SwitchUp, if asked { 9.0 } else { (0.5 + 7.0 * chaos) * again }));
    }
    let beat_genre = prof.is_some_and(|g| g.beatmatch);
    // A calm set leaves a song gently: hard cuts and turntable stops are rare
    // treats, an echo out is the way across tempos. (A "chill bollywood
    // evening" drew three slams, a rewind and a tape stop in 11 tracks: the
    // desi hip hop table weighs them like echo outs, and tape stops weren't
    // tamed by chaos at all.)
    let calm = it.energy == Energy::Chill || chaos < 0.3;
    for (k, w) in weights.iter_mut() {
        if matches!(
            k,
            TransitionKind::Slam
                | TransitionKind::DoubleDrop
                | TransitionKind::Backspin
                | TransitionKind::Rewind
                | TransitionKind::TapeStop
                | TransitionKind::LoopRoll
        ) {
            *w *= 0.4 + 1.4 * chaos;
        }
        if calm && !it.turntablism {
            *w *= match k {
                TransitionKind::Slam
                | TransitionKind::Backspin
                | TransitionKind::Rewind
                | TransitionKind::TapeStop
                | TransitionKind::LoopRoll => 0.3,
                // Two drops at once is the loudest thing a set can do.
                TransitionKind::DoubleDrop => 0.3,
                TransitionKind::EchoOut => 1.5,
                _ => 1.0,
            };
        }
        if compat && !k.beatmatched() {
            // Mixable pair: blends are the bread, cuts the spice (a little
            // more spice in cut-first genres like hip hop).
            *w *= if beat_genre { 0.45 } else { 0.4 };
        }
        if it.smooth {
            *w *= match *k {
                TransitionKind::Trade
                | TransitionKind::ChopIn
                | TransitionKind::RollIn
                | TransitionKind::PolyLoop
                | TransitionKind::WordLoop
                | TransitionKind::FakeDrop => 0.15,
                k if k.beatmatched() => 1.6,
                _ => 0.25,
            };
        }
        if it.turntablism
            && matches!(k, TransitionKind::Rewind | TransitionKind::Backspin | TransitionKind::TapeStop | TransitionKind::LoopRoll)
        {
            *w *= 3.0;
        }
        // A triple drop rides a double drop: asking for either asks for more of them.
        let asked = it.prompt.to_lowercase();
        if *k == TransitionKind::DoubleDrop && !it.rapid && ["triple", "double drop"].iter().any(|x| asked.contains(x)) {
            *w *= 2.5;
        }
        if it.rapid {
            *w *= match k {
                TransitionKind::DoubleDrop | TransitionKind::Mashup => 2.5,
                TransitionKind::Trade => 1.6,
                TransitionKind::Slam | TransitionKind::Rewind | TransitionKind::EchoOut | TransitionKind::Backspin => 1.3,
                TransitionKind::Blend | TransitionKind::Filter => 0.35,
                _ => 1.0,
            };
        }
        if Some(*k) == prev {
            *w *= 0.35;
        }
        // Gimmick exits are seasoning: each use halves the next one's odds
        // (a set with four rewinds stops being exciting by the second).
        if matches!(k, TransitionKind::Rewind | TransitionKind::Backspin | TransitionKind::TapeStop | TransitionKind::LoopRoll) {
            *w *= (if it.turntablism { 0.75f64 } else { 0.45 }).powi(used.get(k).copied().unwrap_or(0) as i32);
        }
    }
    for (k, w) in weights.iter_mut().filter(|x| {
        use TransitionKind as K;
        matches!(x.0, K::Trade | K::ChopIn | K::PolyLoop | K::WordLoop | K::FakeDrop | K::WashOut)
    }) {
        // A trick too: every one makes the next less likely.
        *w *= 0.6f64.powi(used.get(k).copied().unwrap_or(0) as i32);
    }
    if p.a().drops.is_empty() || t.a().drops.is_empty() {
        weights.retain(|(k, _)| !matches!(k, TransitionKind::DoubleDrop | TransitionKind::Mashup | TransitionKind::Trade));
    }
    weights
}

/// The taste for trades, chop-ins and roll-ins at a set's chaos: next to
/// nothing in a calm set, a little under the old 1.4 at chaos 0.9.
fn situational(chaos: f64) -> f64 {
    (1.6 * chaos - 0.2).clamp(0.05, 1.5)
}

/// A move placed on two tracks: the incoming's entry, the outgoing's exit.
struct Placed {
    in_bar: u32,
    out_bar: u32,
    trans: Transition,
}

fn e_at(a: &Analysis, b: u32) -> f64 {
    a.bar_energy.get(b as usize).copied().unwrap_or(0.0) as f64
}

/// Mean of a per-bar curve over bars [lo, hi).
fn curve(v: &[f32], lo: u32, hi: u32) -> f64 {
    let r = &v[(lo as usize).min(v.len())..(hi as usize).min(v.len())];
    r.iter().sum::<f32>() as f64 / r.len().max(1) as f64
}

/// Beat and bass both running over bars [lo, hi).
fn grooves(a: &Analysis, lo: u32, hi: u32) -> bool {
    curve(&a.bar_drums, lo, hi) >= 0.6 && curve(&a.bar_bass, lo, hi) >= 0.6
}

fn e_mean(a: &Analysis, lo: u32, hi: u32) -> f64 {
    if hi <= lo {
        return 0.0;
    }
    (lo..hi).map(|b| e_at(a, b)).sum::<f64>() / (hi - lo) as f64
}

/// Place one move on this pair's structure, or None when the material isn't there.
/// `free` is the outgoing's first bar after its own entry move has finished:
/// nothing may start before it.
#[allow(clippy::too_many_arguments)]
fn place_move(
    kind: TransitionKind,
    p: &Work,
    w: &Work,
    prev_in: u32,
    free: u32,
    prev_rate: f64,
    intent: &Intent,
    rng: &mut Rng,
) -> Option<Placed> {
    let (pa, a) = (p.a(), w.a());
    let blank = |from_bar: u32, len: u32, enter_at: u32, swap_at: Option<u32>| Transition {
        kind,
        from_bar,
        len,
        enter_at,
        swap_at,
        echo_div: None,
        vox_out: None,
        loop_from: None,
        loop_bars: None,
        vox_in_from: None,
        air: None,
    };
    // Seconds from where the outgoing came in to bar `d`, against how long it was meant to play.
    let target = |d: u32| (p.secs(prev_in, d, prev_rate) - p.est_play).abs();
    // Two songs lie on each other bar for bar: one whose bars are twice as long (hip hop at 87 under
    // drum and bass at 174) would have the other's drop come at half way. They cut instead.
    if kind.beatmatched() && !(0.71..=1.41).contains(&(pa.exit_bpm() * prev_rate / a.bpm)) {
        return None;
    }
    // (A drum swap and a word loop need stems but are placed like whole songs, below.)
    if kind.stems() && !matches!(kind, TransitionKind::DrumSwap | TransitionKind::WordLoop) {
        return place_stem_move(kind, p, w, prev_in, prev_rate, rng).map(|(in_bar, out_bar, trans)| Placed { in_bar, out_bar, trans });
    }
    match kind {
        TransitionKind::Start => None,
        TransitionKind::DoubleDrop => {
            // Line the drops up: the incoming enters N bars before its drop exactly
            // N bars before the outgoing's next drop, so both hit together.
            let idrop = a.drops.iter().cloned().find(|d| d.saturating_sub(a.start_bar) >= 8)?;
            let od = pa
                .drops
                .iter()
                .cloned()
                .filter(|d| *d > prev_in + 16 && *d >= free + 8 && *d + 16 < pa.bars)
                .min_by(|x, y| target(*x).total_cmp(&target(*y)))?;
            let mut lead = 16.min(idrop - a.start_bar).min(od.saturating_sub(prev_in + 4)).min(od - free);
            lead -= lead % 4;
            if lead < 8 {
                return None;
            }
            Some(Placed { in_bar: idrop - lead, out_bar: od + 16, trans: blank(od - lead, lead + 16, od - lead, Some(od)) })
        }
        TransitionKind::Trade => {
            // Two drops that each keep going for the whole exchange: 16 bars at
            // drum and bass tempos (8 are over in 11 s), 8 where a bar is longer.
            // The incoming's drop is the first cut to it, a quarter of the way in
            // (`TRADES` in schedule.ts): starting both at once, the outgoing was
            // heard first and the incoming's slam went by on a closed fader.
            let lens: &[u32] = if pa.beat * 64.0 <= 25.0 { &[16, 8] } else { &[8] };
            lens.iter().find_map(|&len| {
                let first = len / 4;
                let idrop = a
                    .drops
                    .iter()
                    .cloned()
                    .find(|d| *d >= a.start_bar + first && d + len + 16 < a.bars && grooves(a, *d, d + len - first))?;
                let od = pa
                    .drops
                    .iter()
                    .cloned()
                    .filter(|d| *d >= prev_in + 16 && *d >= free && d + len + 1 < pa.bars && grooves(pa, *d, d + len))
                    .min_by(|x, y| target(*x).total_cmp(&target(*y)))?;
                Some(Placed { in_bar: idrop - first, out_bar: od + len, trans: blank(od, len, od, Some(od + len)) })
            })
        }
        TransitionKind::ChopIn => {
            // The incoming is already grooving in the 8 bars that get chopped.
            let land = landings(a, 8).into_iter().find(|l| grooves(a, l - 8, *l) && grooves(a, *l, l + 8))?;
            let ob = choose_out(p, prev_in, prev_rate, 8);
            if ob < (prev_in + 16).max(free + 8) || !grooves(pa, ob - 8, ob) {
                return None;
            }
            Some(Placed { in_bar: land - 8, out_bar: ob, trans: blank(ob - 8, 8, ob - 8, Some(ob)) })
        }
        TransitionKind::Melt => {
            // (Soft drums over a full bass are a mellow groove, not a breakdown.)
            let thin = |b: u32| {
                let (drums, bass) = (curve(&pa.bar_drums, b, b + 1), curve(&pa.bar_bass, b, b + 1));
                bass < 0.4 || (drums < 0.5 && bass < 0.8)
            };
            // A stretch of the outgoing without its beat, and an incoming that
            // brings one: its drop lands where the outgoing's beat would return.
            [16u32, 8].into_iter().find_map(|len| {
                let land = a.drops.iter().cloned().find(|d| *d >= a.start_bar + len && d + 8 < a.bars)?;
                let from = (free.max(prev_in + 8)..pa.bars.saturating_sub(len))
                    .filter(|b| phrases(pa, *b, *b).contains(b) || pa.breaks.contains(b))
                    .filter(|b| (*b..b + len).filter(|x| thin(*x)).count() as u32 * 4 >= len * 3)
                    .min_by(|x, y| target(x + len).total_cmp(&target(y + len)))?;
                Some(Placed { in_bar: land - len, out_bar: from + len, trans: blank(from, len, from, Some(from + len)) })
            })
        }
        TransitionKind::RollIn | TransitionKind::PolyLoop => {
            // The incoming's build (bass held back) under the outgoing's groove.
            let land = a.drops.iter().cloned().find(|d| *d >= a.start_bar + 8 && d + 8 < a.bars && curve(&a.bar_bass, d - 8, *d) < 0.75)?;
            let ob = choose_out(p, prev_in, prev_rate, 8);
            // (A loop of a beat and a half needs a groove to play against, on both sides.)
            let poly = kind == TransitionKind::PolyLoop;
            if ob < (prev_in + 16).max(free + 8)
                || curve(&pa.bar_drums, ob - 4, ob) < 0.6
                || poly && (curve(&pa.bar_drums, ob - 5, ob - 3) < 0.7 || e_mean(a, land - 4, land) < 0.4)
            {
                return None;
            }
            Some(Placed { in_bar: land - 8, out_bar: ob, trans: blank(ob - 8, 8, ob - 8, Some(ob)) })
        }
        TransitionKind::WordLoop => {
            // Four bars of the incoming's build with only a word over it: it has to be there to hear,
            // and the outgoing has to be singing up to where its beat goes.
            let land =
                a.drops.iter().cloned().find(|d| {
                    *d >= a.start_bar + 8 && d + 8 < a.bars && curve(&a.bar_bass, d - 8, *d) < 0.75 && e_mean(a, d - 4, *d) >= 0.4
                })?;
            let lo = (prev_in + 16).max(free + 8);
            let ob = (lo..pa.bars.saturating_sub(1))
                .filter(|b| phrases(pa, *b, *b).contains(b) || pa.drops.contains(b))
                .filter(|b| vox(p.c, b - 8, b - 4) >= 0.5 && vox(p.c, b - 5, b - 4) >= 0.4)
                .min_by(|x, y| target(*x).total_cmp(&target(*y)))?;
            Some(Placed { in_bar: land - 8, out_bar: ob, trans: blank(ob - 8, 8, ob - 8, Some(ob)) })
        }
        TransitionKind::FakeDrop => {
            // Two bars of the outgoing's drop, at full weight, then the incoming's.
            // (Its first, unless that leaves too little of the song, as for any cut.)
            let real = |lead: u32, left: f64| landings(a, lead).into_iter().find(|d| a.drops.contains(d) && room(w, *d) >= left);
            let idrop = real(8, 0.5).or_else(|| real(0, 0.0))?;
            let od = pa
                .drops
                .iter()
                .cloned()
                .filter(|d| *d >= (prev_in + 16).max(free + 2) && d + 3 < pa.bars && grooves(pa, *d, d + 2))
                .min_by(|x, y| target(*x).total_cmp(&target(*y)))?;
            let mut t = blank(od, 2, od + 2, None);
            t.air = Some(1.0);
            Some(Placed { in_bar: idrop, out_bar: od + 2, trans: t })
        }
        TransitionKind::SwitchUp => {
            // (A shaky grid can't tell where the ride has to end.)
            if a.grid_conf <= 2.0 || pa.grid_conf <= 2.0 {
                return None;
            }
            let drops = || a.drops.iter().cloned().filter(|d| d + 8 < a.bars);
            let idrop = drops().find(|d| !fades_away(a, *d)).or_else(|| drops().next()).or_else(|| landings(a, 0).first().copied())?;
            [8u32, 4].into_iter().skip(intent.rapid as usize).find_map(|len| {
                // The bars that change speed need a beat, or nobody hears them
                // do it, and one tempo of their own (from a bar earlier: the
                // engine starts a bar back so the ride ends on the downbeat).
                let ok = |ob: &u32| {
                    *ob >= (prev_in + 16).max(free + len + 1)
                        && *ob < pa.bars
                        && curve(&pa.bar_drums, ob - len, *ob) >= 0.5
                        && pa
                            .bpm_over(ob - len - 1, *ob)
                            .is_some_and(|from| SWITCH_UP.contains(&fold_ratio(a.bpm_at(idrop), from * prev_rate)))
                };
                let nearest = |v: &[u32]| v.iter().cloned().filter(ok).min_by(|x, y| target(*x).total_cmp(&target(*y)));
                let ob = nearest(&pa.drops).or_else(|| nearest(&[choose_out(p, prev_in, prev_rate, len)]))?;
                let mut t = blank(ob - len, len, ob, None);
                t.air = Some(0.5);
                Some(Placed { in_bar: idrop, out_bar: ob, trans: t })
            })
        }
        TransitionKind::Blend | TransitionKind::BassSwap | TransitionKind::Filter | TransitionKind::DrumSwap => {
            let mut ov = match kind {
                TransitionKind::Blend if matches!(w.genre.map(|g| g.id), Some("techno" | "house" | "trance")) => 32,
                TransitionKind::Filter => 8,
                _ => 16,
            };
            if ov == 16 && rng.next_f64() < 0.3 {
                ov = if kind == TransitionKind::Blend { 32 } else { 8 };
            }
            if let Some(bars) =
                intent.style.as_deref().and_then(crate::styles::by_id).and_then(|s| s.blend).filter(|_| kind == TransitionKind::Blend)
            {
                ov = bars;
            }
            // Bass music changes hands in 8 or 16 bars; its phrases are too busy to lie on each other longer.
            if matches!(w.genre.map(|g| g.id), Some("dnb" | "dubstep")) {
                ov = ov.min(16);
            }
            if intent.rapid {
                ov = ov.min(16);
            } else if intent.smooth && kind == TransitionKind::Blend {
                ov = 32; // long, seamless
            }
            let ob = choose_out(p, prev_in, prev_rate, ov);
            let from = (prev_in + 8).max(free).max(ob.saturating_sub(ov));
            if from + 4 > ob {
                return None;
            }
            let len = ob - from;
            // Mix the incoming's intro over the outgoing's last phrase so its
            // first drop lands right where the outgoing leaves: the hand-off
            // is a drop, not the middle of someone's intro. A drop first, else
            // any lift; a non-rapid set won't skip more than 32 bars of intro.
            let fits = |l: &u32| *l >= a.start_bar + len && (intent.rapid || *l - len <= a.start_bar + 32) && *l + 8 < a.bars;
            let land = a.drops.iter().cloned().find(fits).or_else(|| landings(a, len).into_iter().find(fits));
            let in_bar = match land {
                Some(l) => l - len,
                // Rapid mixing skips intros: come in on the build into the first drop.
                None if intent.rapid => a.drops.iter().cloned().find(|d| *d >= a.start_bar + 16).map(|d| d - 16).unwrap_or(a.start_bar),
                None => a.start_bar,
            };
            // A bass swap on the landing is the drop itself; blends cross over midway.
            let swap =
                if matches!(kind, TransitionKind::BassSwap | TransitionKind::DrumSwap) && land.is_some() { ob } else { from + len / 2 };
            if kind == TransitionKind::DrumSwap {
                // After the kits swap, the outgoing's bassline rides the
                // incoming's drums: both have to be there. (One placed over
                // the outgoing's build, bass gone, into the incoming's intro,
                // light kit, left a 6 dB hole with no kick for 20 s.)
                let kit = from + (len / 2).max(2);
                let to = swap.max(kit + 1);
                let rolling = curve(&pa.bar_bass, kit, to) >= 0.5 && curve(&pa.bar_drums, from, kit) >= 0.6;
                let kit_in = curve(&a.bar_drums, in_bar + (kit - from), in_bar + (to - from)) >= 0.6;
                if !rolling || !kit_in {
                    return None;
                }
            }
            Some(Placed { in_bar, out_bar: ob, trans: blank(from, len, from, Some(swap)) })
        }
        _ => {
            // Bars the outgoing's exit move takes before the incoming lands.
            let pre = match kind {
                TransitionKind::EchoOut | TransitionKind::Backspin | TransitionKind::TapeStop | TransitionKind::Rewind => 1,
                TransitionKind::LoopRoll | TransitionKind::WashOut => 2,
                _ => 0,
            };
            // A cut is a drop swap: the outgoing plays its build (with a
            // filter sweep and riser on top, see `finish`) and, right where
            // its drop would hit, the incoming's drop hits instead. Cutting
            // into an intro at a random phrase sounded like a skipped track.
            // (With 8 bars to build before it, unless that leaves too little of
            // the song: one that drops on bar 7 was always cut into at its
            // last drop, and gone 23 s later.)
            let in_drop = landings(a, 8).first().copied();
            let in_drop = in_drop.filter(|d| room(w, *d) >= 0.5).or_else(|| landings(a, 0).first().copied()).or(in_drop);
            let out_drop = pa
                .drops
                .iter()
                .cloned()
                .filter(|d| *d >= prev_in + 16 + pre && *d >= free + pre && *d + 1 < pa.bars)
                .min_by(|x, y| target(*x).total_cmp(&target(*y)));
            let (ib, ob) = match (in_drop, out_drop) {
                (Some(id), Some(od)) => (id, od),
                // No drop to swap on the outgoing: still land on the incoming's drop/hook.
                (Some(id), None) => (id, choose_out(p, prev_in, prev_rate, 0).max(free + pre).min(pa.bars.saturating_sub(1))),
                _ => (choose_in(w, true, intent, rng), choose_out(p, prev_in, prev_rate, 0).max(free + pre).min(pa.bars.saturating_sub(1))),
            };
            let mut t = blank(ob - pre, pre, ob, None);
            t.echo_div = (kind == TransitionKind::EchoOut).then(|| [0.25, 0.5, 0.1875][(rng.next_f64() * 3.0) as usize % 3]);
            Some(Placed { in_bar: ib, out_bar: ob, trans: t })
        }
    }
}

/// How much of its play time a song has left from `bar` to its outro.
fn room(w: &Work, bar: u32) -> f64 {
    w.secs(bar, w.a().outro_bar.max(bar), 1.0) / w.est_play.max(1.0)
}

/// How a placed move would sound, from both tracks' analysis: what a DJ
/// listens for. Roughly -2..2.
fn quality(mv: &Placed, p: &Work, w: &Work, prev_in: u32, prev_rate: f64) -> f64 {
    let (pa, a, t) = (p.a(), w.a(), &mv.trans);
    // The incoming's bar while the outgoing plays bar `x`.
    let inc = |x: u32| (mv.in_bar + x).saturating_sub(t.enter_at);
    use TransitionKind as K;
    // The hand-off: where the bass changes hands / the cut lands.
    let moment = match t.kind {
        K::Blend | K::Filter => t.from_bar + t.len,
        k if k.beatmatched() => t.swap_at.unwrap_or(t.enter_at),
        _ => t.enter_at,
    };
    let ib = inc(moment);
    let mut q = 0.0;
    // (A traded drop is the first cut to the incoming.)
    let ib = if t.kind == K::Trade { inc(t.from_bar + t.len / 4) } else { ib };
    // The incoming arrives on its drop (or at least a lift), not mid-phrase.
    q += if a.drops.contains(&ib) {
        1.0
    } else if landings(a, 0).contains(&ib) {
        0.6
    } else if phrases(a, ib, ib).contains(&ib) {
        0.2
    } else {
        0.0
    };
    // The outgoing hands over on its own drop (drop swap, double drop) or as its energy falls.
    let out_drop = pa.drops.contains(&moment);
    let falls = e_mean(pa, moment, moment + 8) < e_mean(pa, moment.saturating_sub(8), moment) - 0.1;
    q += match t.kind {
        K::DoubleDrop | K::Mashup => {
            if out_drop {
                0.6
            } else {
                0.0
            }
        }
        // Two drops traded: the exchange starts right on the outgoing's.
        K::Trade => {
            if pa.drops.contains(&t.from_bar) {
                0.6
            } else {
                0.0
            }
        }
        // Placed only where the moment is there: the outgoing's beat gone, or both grooving.
        K::Melt => 0.5,
        K::ChopIn | K::RollIn | K::PolyLoop => 0.4,
        // Placed only where the outgoing sings, and on a drop that is there.
        K::WordLoop | K::FakeDrop => 0.5,
        // The outgoing's voice over the incoming's beat: placed only where it sings.
        K::VocalOut => 0.45,
        // The incoming's voice over the outgoing's breakdown, its beat on the outgoing's way out.
        K::AcapellaBuild | K::Bootleg => {
            if falls || pa.breaks.contains(&moment) || moment >= pa.outro_bar || out_drop {
                0.5
            } else {
                0.0
            }
        }
        k if !k.beatmatched() => {
            if out_drop {
                0.5
            } else if falls || pa.breaks.contains(&moment) {
                0.2
            } else {
                0.0
            }
        }
        _ => {
            if falls || pa.breaks.contains(&moment) || moment >= pa.outro_bar {
                0.3
            } else {
                0.0
            }
        }
    };
    let over: Vec<u32> = (t.enter_at..t.from_bar + t.len).collect();
    if !over.is_empty() {
        let n = over.len() as f64;
        // Two full-energy sections stacked in a plain blend is mud.
        if matches!(t.kind, K::Blend | K::Filter | K::BassSwap) {
            let clash = over.iter().map(|x| ((e_at(pa, *x).min(e_at(a, inc(*x))) - 0.7) / 0.3).max(0.0)).sum::<f64>() / n;
            q -= 0.5 * clash;
        }
        // Nor a hole in the middle of it: the outgoing stops for two bars while
        // the incoming is still faded down, and the room hears 4 s of nothing.
        if matches!(t.kind, K::Blend | K::Filter | K::BassSwap | K::DrumSwap) {
            let up = |x: u32| (2.0 * ((x - t.enter_at) as f64 + 0.5) / n).min(1.0);
            let heard: Vec<f64> = over.iter().map(|x| e_at(pa, *x).max(e_at(a, inc(*x)) * up(*x))).collect();
            let low = heard.windows(2).map(|w| (w[0] + w[1]) / 2.0).fold(1.0, f64::min);
            let before = e_mean(pa, t.enter_at.saturating_sub(8), t.enter_at.max(1));
            q -= 1.2 * ((before - low - 0.15) / 0.3).clamp(0.0, 1.0);
        }
        // Two singers at once (the vocal guard mutes one, but it's still a cut-off line).
        if !t.kind.stems() && !matches!(t.kind, K::Trade | K::ChopIn) {
            let vc = over.iter().map(|x| vox(p.c, *x, x + 1).min(vox(w.c, inc(*x), inc(*x) + 1))).sum::<f64>() / n;
            q -= 0.4 * vc;
        }
    }
    // Nobody sings over an empty bed (nor is it a break: its voice is muted).
    if matches!(t.kind, K::AcapellaBuild | K::Bootleg) {
        q -= 0.5 * bare(pa, t.enter_at, moment).min(2) as f64;
    }
    // No dead air waiting for a drop: once the outgoing has gone, the incoming
    // must carry the room. A filter fade that hands over 6 bars before the
    // incoming's drop left a 10 LU hole in a real set.
    if !matches!(t.kind, K::DoubleDrop | K::Mashup) {
        let before = e_mean(pa, t.enter_at.saturating_sub(8), t.enter_at.max(1));
        let after: Vec<f64> = (0..16).map(|k| e_at(a, ib + k)).collect();
        q -= 0.9 * energy_hole(before, &after);
    }
    // Nor a song that takes over only to stop for its breakdown.
    // (A trade is over when its last cut is, not at the first.)
    if fades_away(a, if t.kind == K::Trade { inc(t.from_bar + t.len) } else { ib }) {
        q -= 0.9;
    }
    // Nor a stop of the outgoing's own while the incoming is still coming up.
    if t.kind.beatmatched() && !matches!(t.kind, K::DoubleDrop | K::Trade | K::ChopIn) {
        q -= 0.4 * stops(pa, t.enter_at, moment).min(2) as f64;
    }
    // Played about as long as intended.
    let played = p.secs(prev_in, moment, prev_rate);
    q -= 0.8 * ((played - p.est_play).abs() / p.est_play.max(1.0)).min(1.0);
    // A song that has hardly begun when it's gone is a skipped track, whether
    // the outgoing leaves too soon or the incoming comes in at its end.
    q -= 2.0 * (0.5 - played / p.est_play.max(1.0)).max(0.0);
    q -= 2.0 * (0.5 - room(w, ib)).max(0.0);
    // Entries on phrase lines, on both tracks.
    // (A switch-up is heard where it lands: its ride counts back from a drop,
    // and 8 bars before one is often no phrase line.)
    let from = if t.kind == K::SwitchUp { t.enter_at } else { t.from_bar };
    if !phrases(pa, from, from).contains(&from) && !pa.drops.contains(&from) {
        q -= 0.3;
    }
    if !phrases(a, mv.in_bar, mv.in_bar).contains(&mv.in_bar)
        && !landings(a, 0).contains(&mv.in_bar)
        && !a.drops.iter().any(|d| d.saturating_sub(mv.in_bar) % 4 == 0 && *d >= mv.in_bar)
    {
        q -= 0.3;
    }
    q
}

/// Bars of [lo, hi) where the song stops: far under the bars around them.
fn stops(a: &Analysis, lo: u32, hi: u32) -> usize {
    (lo..hi.min(a.bars)).filter(|b| e_at(a, *b) < 0.45 * e_mean(a, b.saturating_sub(6), b + 6)).count()
}

/// How badly the first bars after a hand-off sag (0 none, 1 bad): `before` is
/// the outgoing's level coming into the transition, `after` the incoming's
/// bar energies from the hand-off on (16 bars). It's a hole when the
/// incoming sits well under both the set's level and the level it reaches
/// itself a few bars later: the room waiting for a drop with nobody
/// playing. A move into a real breakdown (the incoming stays low) isn't one.
fn energy_hole(before: f64, after: &[f64]) -> f64 {
    let (head, rest) = after.split_at(after.len().min(8));
    if head.is_empty() || rest.is_empty() {
        return 0.0;
    }
    let peak = rest.iter().cloned().fold(0.0, f64::max);
    let carry = before.min(peak);
    let sag = head.iter().map(|e| (carry - e - 0.15).max(0.0)).sum::<f64>() / head.len() as f64;
    (sag / 0.3).min(1.0)
}

/// Where the last song ends. It used to play to its outro whatever its length:
/// over twice as long as the others in 53 of 140 real sets (4 minutes of the
/// last song in a 15 minute one). Now a long one closes where a part of it ends,
/// after a drop if it has one left to give; `end` is its own outro.
fn closing_bar(w: &Work, in_bar: u32, end: u32, rate: f64) -> u32 {
    let a = w.a();
    let most = 1.6 * w.est_play;
    if w.secs(in_bar, end, rate) <= most {
        return end;
    }
    let dropped = a.drops.iter().find(|d| **d >= in_bar && **d + 16 <= end).map_or(in_bar + 16, |d| d + 16);
    let want = 1.25 * w.est_play;
    a.sections
        .iter()
        .map(|s| s.start)
        .chain(a.breaks.iter().copied())
        .filter(|b| *b >= dropped && *b < end && !a.drops.contains(b) && e_mean(a, *b, *b + 4) < e_mean(a, b.saturating_sub(4), *b) + 0.05)
        .filter(|b| w.secs(in_bar, *b, rate) <= most)
        .min_by(|x, y| (w.secs(in_bar, *x, rate) - want).abs().total_cmp(&(w.secs(in_bar, *y, rate) - want).abs()))
        .unwrap_or(end)
}

fn script(
    seq: &[&Work],
    intent: &Intent,
    first: Option<&SetTrack>,
    keylock: bool,
    suggested: Option<&BTreeMap<String, String>>,
    rng: &mut Rng,
) -> Vec<SetTrack> {
    let mut out: Vec<SetTrack> = vec![];
    let prompt_lc = intent.prompt.to_lowercase().replace('-', " ");
    // Where the arc peaks: the one place a set lifts its key (see below).
    let n = seq.len();
    let arc_x = |i: usize| arc_at(&intent.arc, i as f64 / (n.max(2) - 1) as f64);
    let arc_max = (0..n).map(arc_x).fold(0.0, f64::max);
    let mut lifted = false;
    for (i, w) in seq.iter().enumerate() {
        let a = w.a();
        let mut st = SetTrack {
            id: w.c.track.id.clone(),
            path: w.c.track.path.clone(),
            artist: w.c.track.artist.clone(),
            title: w.c.track.title.clone(),
            bpm: a.bpm,
            key: a.key.clone(),
            camelot: a.camelot.clone(),
            genre: w.genre.map(|g| g.id.to_string()),
            genre_label: w.genre.map(|g| g.label.to_string()).unwrap_or_default(),
            energy: w.energy,
            rate: 1.0,
            in_bar: if i == 0 { opening_bar(a, intent) } else { a.start_bar },
            out_bar: a.bars.saturating_sub(1),
            trans: Transition {
                kind: TransitionKind::Start,
                from_bar: 0,
                len: 0,
                enter_at: 0,
                swap_at: None,
                echo_div: None,
                vox_out: None,
                loop_from: None,
                loop_bars: None,
                vox_in_from: None,
                air: None,
            },
            est_sec: 0.0,
            fx: vec![],
            key_shift: 0,
            layers: vec![],
            ramp: None,
            change: a.change,
        };
        if i == 0 {
            // A locked-in first track keeps its cue, rate and entry; only its exit is re-planned.
            if let Some(f) = first {
                st = SetTrack { out_bar: a.bars.saturating_sub(1), ..f.clone() };
            }
            out.push(st);
            continue;
        }
        let p = seq[i - 1];
        let prev_rate = out[i - 1].rate;
        let prev_in = out[i - 1].in_bar;
        // Where the outgoing's own entry move is over, in its bars (+1 to breathe).
        let pt = &out[i - 1].trans;
        // (A locked-in first track may come in over another: taken for the set's opener, it
        // was sent out while it was still coming in.)
        let free =
            if pt.kind != TransitionKind::Start { prev_in + (pt.from_bar + pt.len).saturating_sub(pt.enter_at) + 1 } else { prev_in };
        // Beatmatching is judged where a move happens: either track may
        // switch tempo elsewhere. The rate that locks the incoming to the
        // outgoing during a placed move, if both hold one tempo through it.
        let match_at = |mv: &Placed| -> Option<f64> {
            let t = &mv.trans;
            let end = t.from_bar + t.len;
            let from = p.a().bpm_over(t.from_bar.min(t.enter_at), end)?;
            let to = a.bpm_over(mv.in_bar, mv.in_bar + end.saturating_sub(t.enter_at))?;
            // A looped hook must be at the tempo it is locked to.
            if let (Some(l), Some(n)) = (t.loop_from, t.loop_bars) {
                a.bpm_over(l, l + n).filter(|b| (b / to - 1.0).abs() < 1e-3)?;
            }
            Some(fold_ratio(from * prev_rate, to)).filter(|r| (r - 1.0).abs() <= match_window(keylock))
        };
        // Any of the outgoing's tempos from here on, against any of the incoming's.
        let tempos = |x: &Analysis, from: u32| [x.bpm_at(from), x.exit_bpm()];
        let close = tempos(p.a(), free)
            .iter()
            .any(|o| tempos(a, a.start_bar).iter().any(|n| (fold_ratio(o * prev_rate, *n) - 1.0).abs() <= match_window(keylock)));
        // Any genre beatmatches when the tempos allow it (a hip-hop or
        // Bollywood DJ blends close tempos too); the genre only decides how
        // much it prefers blends over cuts.
        let compat = close && a.grid_conf > 2.0 && p.a().grid_conf > 2.0;
        // Vocals over another track's harmony only work in compatible keys.
        let pa_key = p.a().camelot.clone();
        // The outgoing's *heard* key: its own, plus any shift it was given.
        let prev_key = shift_camelot(&pa_key, out[i - 1].key_shift);
        // Only shift keys we trust: a shift computed from a shaky key estimate is a guess.
        let (ks, ksc, confident) = harmony::pair(p.a(), out[i - 1].key_shift, a, keylock);
        // The bars a move plays together: the shift that fits them, and how well it does.
        let heard = |mv: &Placed| -> Option<(i32, f64)> {
            let t = &mv.trans;
            if !t.kind.beatmatched() || matches!(t.kind, TransitionKind::Trade | TransitionKind::ChopIn | TransitionKind::DrumSwap) {
                return None;
            }
            let from = t.enter_at.min(t.from_bar);
            let len = (t.from_bar + t.len).saturating_sub(t.enter_at).max(4);
            let (x, y) = (harmony::over(p.a(), from, t.from_bar + t.len)?, harmony::over(a, mv.in_bar, mv.in_bar + len)?);
            let reach = i32::from(keylock) * if t.kind.stems() { 2 } else { 1 };
            Some(harmony::shift_for(&x, out[i - 1].key_shift, &y, reach))
        };
        let stem_ok = p.c.vocals.is_some() && w.c.vocals.is_some() && ksc >= 0.85;
        let mut hist = History { used: HashMap::new(), prev: Some(out[i - 1].trans.kind) };
        for t in &out {
            *hist.used.entry(t.trans.kind).or_default() += 1;
        }
        let mut weights = transition_weights(p, w, compat, stem_ok, &hist, intent);
        // The kind of DJ, on top of the genre's own taste.
        let style = crate::styles::at(intent, i as f64 / (n.max(2) - 1) as f64);
        if let Some(s) = style {
            for k in s.favourites() {
                if !weights.iter().any(|x| x.0 == k)
                    && k.beatmatched() == compat
                    && (stem_ok || !k.stems())
                    && k != TransitionKind::SwitchUp
                {
                    weights.push((k, 1.0));
                }
            }
            weights.iter_mut().for_each(|x| x.1 *= s.likes(x.0));
        }
        // The curator's move for this pair, when the pair can support it.
        let wanted = suggested.and_then(|m| m.get(&w.c.track.id)).and_then(|s| TransitionKind::from_id(s)).filter(|k| {
            if k.stems() {
                compat && stem_ok
            } else {
                !k.beatmatched() || compat
            }
        });
        // What a move that plays two whole songs gets to hear: it may shift by one
        // semitone. (`ksc` allows two, which only stem moves make: melts went by
        // it, and 23 of 79 melted into a clash.)
        let full = if ks.abs() <= 1 { ksc } else { harmony::pair(p.a(), out[i - 1].key_shift, a, false).1 };
        // A breakdown is all harmony: only melt into a key that fits it.
        if full < 0.7 {
            weights.retain(|x| x.0 != TransitionKind::Melt);
        }
        // Two drops together are two leads together: in keys that clash (beyond
        // the one semitone a full song may be shifted) they're better traded,
        // where only one is ever heard. Half a DnB set's double drops clashed.
        // Blends are the same two leads for 8 to 32 bars.
        // An unsure key is still the best guess there is: if that clashes, half the caution.
        if ks.abs() > 1 || ksc < 0.5 {
            for (k, x) in weights.iter_mut() {
                let m: f64 = match k {
                    TransitionKind::DoubleDrop | TransitionKind::Blend | TransitionKind::BassSwap | TransitionKind::Filter => 0.3,
                    // (A roll-in has both leads up for four bars.)
                    TransitionKind::RollIn | TransitionKind::PolyLoop => 0.6,
                    TransitionKind::Trade | TransitionKind::DrumSwap => 1.5,
                    _ => 1.0,
                };
                *x *= if confident { m } else { m.sqrt() };
            }
        }
        // Drops in keys that fit are better heard together than traded.
        if ksc >= 0.85 && ks.abs() <= 1 {
            weights.iter_mut().filter(|x| x.0 == TransitionKind::Trade).for_each(|x| x.1 *= 0.4);
        }
        if let Some(k) = wanted.filter(|k| !weights.iter().any(|x| x.0 == *k)) {
            weights.push((k, 1.0));
        }
        // Every move the pair allows is placed on both tracks' real structure
        // and scored on how it would sound (drop on the hand-off, phrase
        // lines, no mud, no two singers); the genre's taste is the prior. A
        // weighted dice roll picked double drops for tracks whose drops
        // didn't line up and cut into intros.
        let mut best: Option<(f64, Placed)> = None;
        for (k, wt) in &weights {
            if *wt <= 0.0 {
                continue;
            }
            let Some(mv) = place_move(*k, p, w, prev_in, free, prev_rate, intent, rng) else { continue };
            // One move at a time: a move starting before the previous one had
            // finished (a 32-bar double drop followed 16 bars later by the
            // next) made the conductor start it late and hold it, and the
            // held double drop lost its sync.
            if mv.trans.from_bar < free || (k.beatmatched() && match_at(&mv).is_none()) {
                continue;
            }
            // (The song as a whole may fit where these bars don't.)
            let clash = heard(&mv).map_or(0.0, |(_, fit)| (0.7 - fit).max(0.0));
            let q = quality(&mv, p, w, prev_in, prev_rate) - 0.5 * clash;
            // A little Gumbel noise keeps near-equal options varied across seeds.
            let noise = -(-(rng.next_f64().max(1e-9)).ln()).ln();
            // Variety: the same move three times running stops being a move,
            // less so when the prompt asked for it by name.
            let recent = out.iter().rev().take(3).filter(|t| t.trans.kind == *k).count() as f64;
            let asked = prompt_lc.contains(&k.id().replace('_', " "));
            let score = wt.ln() + 2.5 * q + 0.3 * noise - 0.45 * recent * if asked { 0.4 } else { 1.0 }
                + if Some(*k) == wanted { 10.0 } else { 0.0 }; // the AI's call, when the pair can do it
            if best.as_ref().is_none_or(|b| score > b.0) {
                best = Some((score, mv));
            }
        }
        let fallback = if compat { TransitionKind::BassSwap } else { TransitionKind::Slam };
        let mv = match best {
            Some((_, mv)) => mv,
            None => place_move(fallback, p, w, prev_in, free, prev_rate, intent, rng)
                .filter(|mv| !fallback.beatmatched() || match_at(mv).is_some())
                .or_else(|| place_move(TransitionKind::Slam, p, w, prev_in, free, prev_rate, intent, rng))
                .expect("a slam always places"),
        };
        let kind = mv.trans.kind;
        let ks = heard(&mv).map_or(ks, |h| h.0);
        let mut r = match_at(&mv).unwrap_or(1.0);
        st.in_bar = mv.in_bar;
        out[i - 1].out_bar = mv.out_bar;
        st.trans = mv.trans;
        // Vocal clash guard: one singer at a time. The outgoing's vocal goes
        // on the 4-bar phrase where the incoming first sings, if the outgoing
        // is still singing then (it used to wait for the swap, and only when
        // both sang heavily, so two vocals could overlap for 8+ bars).
        // A double drop keeps a voice on top: whoever really sings their drop
        // leads. When it's the outgoing, it carries the first 8 bars and the
        // incoming's vocal takes over as the outgoing fades (the old guard
        // always muted the outgoing, often for the incoming's faint chops).
        let dd_lead = (kind == TransitionKind::DoubleDrop).then(|| {
            let od = st.trans.swap_at.unwrap_or(st.trans.enter_at);
            let id = st.in_bar + od - st.trans.enter_at;
            (od, vox(p.c, od, od + 16), vox(w.c, id, id + 16))
        });
        if let Some((od, _, _)) = dd_lead.filter(|(_, sp, sw)| *sp >= 0.5 && *sp > sw + 0.15) {
            st.trans.vox_out = Some(od + 8);
            st.trans.vox_in_from = Some(od + 8);
        } else if matches!(
            kind,
            TransitionKind::Blend
                | TransitionKind::BassSwap
                | TransitionKind::DoubleDrop
                | TransitionKind::Filter
                | TransitionKind::Melt
                | TransitionKind::RollIn
                | TransitionKind::PolyLoop
        ) {
            let t = &st.trans;
            let first_sung = (0..t.len).find(|k| vox(w.c, st.in_bar + k, st.in_bar + k + 1) >= 0.3);
            if let Some(k) = first_sung {
                let at = t.enter_at + k - k % 4;
                if vox(p.c, at, t.from_bar + t.len) > 0.12 {
                    st.trans.vox_out = Some(at);
                }
            }
        }
        // Drop switch with air: a cut from the outgoing's drop into the
        // incoming's drop, at full energy, sometimes leaves the last beat
        // empty (a half beat in a rapid set) so the riser hangs alone and
        // the new drop hits harder. Never twice running: a trick, not a habit.
        if kind == TransitionKind::Slam {
            let t = &st.trans;
            let swap = p.a().drops.contains(&t.enter_at) && w.a().drops.contains(&st.in_bar);
            let loud = e_mean(p.a(), t.enter_at.saturating_sub(8), t.enter_at) >= 0.55;
            let again = out[i - 1].trans.air.is_some();
            if swap && loud && !again && rng.next_f64() < 0.45 + 0.35 * intent.chaos {
                st.trans.air = Some(if intent.rapid { 0.5 } else { 1.0 });
            }
        }
        // Tempo journey: before a beatmatched move, the outgoing rides its
        // pitch toward the incoming in its free bars (ending 2 bars before
        // the move, so the move itself is scheduled on a steady grid), and
        // the incoming comes in nearer its own tempo. A whole set used to
        // stay locked to the first track's tempo, every later track
        // stretched to it.
        out[i - 1].ramp = None;
        if kind.beatmatched() {
            let hi = st.trans.from_bar.saturating_sub(2);
            // (A ride is counted from one tempo: after the outgoing's own switch, if it makes one before the move.)
            let switch = p.a().change.map(|c| c.bar).filter(|b| *b <= st.trans.from_bar).unwrap_or(0);
            let lo = (free.max(prev_in + 8) + 1).max(switch);
            let (from, to) = (p.a().bpm_at(st.trans.from_bar), a.bpm_at(st.in_bar));
            let tempo = from * prev_rate;
            if let Some(rp) = plan_ramp(from, tempo, tempo / r, lo, hi) {
                r = fold_ratio(from * rp.rate, to);
                out[i - 1].ramp = Some(rp);
            }
        }
        st.rate = if kind.beatmatched() { (r * 1e5).round() / 1e5 } else { 1.0 };
        // Keylock: shift the key when that's what makes this pair harmonic.
        // Cuts don't need it (no overlap), so only overlapping moves shift.
        // +-1 for blends; +-2 only where a vocal must sit in key over another track.
        st.key_shift =
            // (Trades, chops and drum swaps never play the two songs' notes together.)
            if kind.beatmatched() && !matches!(kind, TransitionKind::Trade | TransitionKind::ChopIn | TransitionKind::DrumSwap) && (ks.abs() <= 1 || kind.stems()) {
                ks
            } else {
                0
            };
        // The key lift: once, at the set's peak, a cut lands the incoming a
        // semitone (else a whole tone) above the key the room just heard:
        // the "truck driver's gear change" that makes a peak feel higher.
        // Keylock shifts the incoming by the fewest semitones that gets it
        // there (2 at most). Only on a cut, where the two never overlap, and
        // only with keys we trust.
        if keylock && confident && !lifted && !kind.beatmatched() && i >= 2 && arc_x(i) >= arc_max - 0.03 {
            if let Some(s) = lift_shift(&prev_key, &a.camelot) {
                st.key_shift = s;
                lifted = true;
            }
        }
        out.push(st);
    }
    if let (Some(last), Some(w)) = (out.last_mut(), seq.last()) {
        let end = (last.in_bar + 16).max(w.a().bars.min(w.a().outro_bar + 8));
        last.out_bar = closing_bar(w, last.in_bar, end, last.rate);
    }
    out
}

#[cfg(test)]
pub(crate) mod tests {

    #[test]
    fn a_saved_set_keeps_its_moments_when_a_song_is_counted_twice_as_fast() {
        let lib = library();
        let mut plan = super::plan(&crate::intent::parse("dnb double drops, 20 min", &[]), &lib, &opts(3)).unwrap();
        let was = plan.clone();
        let (id, bpm) = (plan.tracks[1].id.clone(), plan.tracks[1].bpm);
        plan.in_full_time(&std::collections::HashMap::from([(id.clone(), bpm)]));
        assert_eq!(plan, was, "nothing to do");
        plan.in_full_time(&std::collections::HashMap::from([(id, bpm * 2.0)]));
        // Its own bars and the next song's way in, which is counted in them; the rest stays.
        let ((a, b), (x, y)) = ((&was.tracks[1], &was.tracks[2]), (&plan.tracks[1], &plan.tracks[2]));
        assert_eq!((x.bpm, x.in_bar, x.out_bar), (a.bpm * 2.0, a.in_bar * 2, a.out_bar * 2));
        assert_eq!((x.trans.from_bar, x.trans.len), (a.trans.from_bar, a.trans.len));
        assert_eq!((y.trans.from_bar, y.trans.len, y.trans.enter_at), (b.trans.from_bar * 2, b.trans.len * 2, b.trans.enter_at * 2));
        assert_eq!((y.in_bar, y.bpm), (b.in_bar, b.bpm));
        assert_eq!(plan.tracks[0], was.tracks[0]);
    }

    #[test]
    fn situational_cuts_all_but_vanish_in_a_calm_set() {
        assert!(super::situational(0.15) <= 0.05 + 1e-9);
        assert!(super::situational(0.3) < 0.3);
        assert!(super::situational(0.9) > 1.0);
        assert!((0..=20).map(|i| super::situational(i as f64 / 20.0)).collect::<Vec<_>>().windows(2).all(|w| w[0] <= w[1]));
    }

    use super::*;
    use crate::analysis::analyze_pcm;
    use crate::analysis::tests::{synth, LAYOUT};
    use crate::intent;

    /// Another key by its label: the notes the fixture was read with go, or they'd win.
    fn relabel(c: &mut Candidate, camelot: impl Into<String>) {
        c.analysis.camelot = camelot.into();
        c.analysis.notes.clear();
    }

    /// A song from its section map, for checking where moves land.
    fn mapped(id: &str, bpm: f64, camelot: &str, layout: &[(&str, usize)]) -> Candidate {
        mapped_on(&library().remove(0), id, bpm, camelot, layout)
    }

    /// `mapped` from a given track (its genre and artist): no audio to analyse.
    fn mapped_on(base: &Candidate, id: &str, bpm: f64, camelot: &str, layout: &[(&str, usize)]) -> Candidate {
        let mut c = base.clone();
        c.track.id = id.into();
        c.track.title = id.into();
        let a = &mut c.analysis;
        (a.bpm, a.beat, a.camelot, a.key_conf, a.grid_conf) = (bpm, 60.0 / bpm, camelot.into(), 1.0, 6.0);
        a.notes.clear();
        (a.start_bar, a.drops, a.breaks, a.sections) = (0, vec![], vec![], vec![]);
        (a.bar_energy, a.bar_bass, a.bar_drums) = (vec![], vec![], vec![]);
        for (part, bars) in layout {
            let at = a.bar_energy.len() as u32;
            let (e, bass, drums) = match *part {
                "drop" => (0.95, 1.0, 1.0),
                "groove" => (0.8, 0.9, 0.9),
                "build" => (0.7, 0.3, 0.7),
                "break" => (0.4, 0.2, 0.1),
                _ => (0.35, 0.3, 0.6),
            };
            match *part {
                "drop" => a.drops.push(at),
                "break" => a.breaks.push(at),
                _ => {}
            }
            a.sections.push(crate::analysis::Section { start: at, end: at + *bars as u32, energy: e, kind: Default::default() });
            for (v, x) in [(&mut a.bar_energy, e), (&mut a.bar_bass, bass), (&mut a.bar_drums, drums)] {
                v.extend(std::iter::repeat_n(x, *bars));
            }
        }
        a.bars = a.bar_energy.len() as u32;
        a.outro_bar = a.bars - 8;
        a.duration = a.bars as f64 * 4.0 * a.beat;
        c
    }

    #[test]
    fn situational_moves_wait_for_their_moment() {
        let it = intent::parse("crazy house set", &[]);
        let edm: &[(&str, usize)] = &[("intro", 16), ("build", 8), ("drop", 32), ("break", 16), ("build", 8), ("drop", 32), ("outro", 16)];
        let flat: &[(&str, usize)] = &[("groove", 48), ("groove", 64)];
        let (a, b, f, g) =
            (mapped("a", 126.0, "8A", edm), mapped("b", 126.0, "3A", edm), mapped("f", 126.0, "8A", flat), mapped("g", 126.0, "8A", flat));
        let place = |kind, x: &Candidate, y: &Candidate| {
            let pool: Vec<(&Candidate, f64)> = vec![(x, 1.0), (y, 1.0)];
            let w = make_works(&it, &pool, None);
            place_move(kind, &w[0], &w[1], 0, 0, 1.0, &it, &mut Rng::new(1))
        };
        // Trade: from both drops at once.
        let t = place(TransitionKind::Trade, &a, &b).expect("two drops can be traded");
        assert!(a.analysis.drops.contains(&t.trans.from_bar) && b.analysis.drops.contains(&(t.in_bar + t.trans.len / 4)));
        assert!(place(TransitionKind::Trade, &f, &g).is_none(), "no drops, nothing to trade");
        // Melt: over the outgoing's breakdown, into the incoming's drop.
        let m = place(TransitionKind::Melt, &a, &b).expect("a has a breakdown");
        assert!(m.trans.from_bar >= 56 && m.trans.from_bar + m.trans.len <= 80, "{:?}", m.trans);
        assert!(b.analysis.drops.contains(&(m.in_bar + m.trans.len)));
        assert!(place(TransitionKind::Melt, &f, &b).is_none(), "f never drops its beat");
        // Roll in: over the incoming's build. Chop in: groove into groove.
        let r = place(TransitionKind::RollIn, &f, &b).expect("b has a build");
        assert!(b.analysis.drops.contains(&(r.in_bar + 8)));
        assert!(place(TransitionKind::PolyLoop, &f, &b).is_some_and(|m| b.analysis.drops.contains(&(m.in_bar + 8))));
        assert!(place(TransitionKind::ChopIn, &f, &g).is_some());
        // Fake drop: two bars of a's drop, then b's. Nothing to fake without one.
        let k = place(TransitionKind::FakeDrop, &a, &b).expect("both drop");
        assert!(a.analysis.drops.contains(&k.trans.from_bar) && k.trans.enter_at == k.trans.from_bar + 2);
        assert!(b.analysis.drops.contains(&k.in_bar));
        assert!(place(TransitionKind::FakeDrop, &f, &b).is_none() && place(TransitionKind::FakeDrop, &a, &f).is_none());
        // Word loop: only where the outgoing sings right up to where its beat goes.
        assert!(place(TransitionKind::WordLoop, &f, &b).is_none(), "nobody sings");
        let mut sung = f.clone();
        sung.vocals = Some((0..sung.analysis.bars).map(|x| if (30..=43).contains(&x) { 0.9 } else { 0.0 }).collect());
        let l = place(TransitionKind::WordLoop, &sung, &b).expect("it sings into bar 44");
        assert!((38..=48).contains(&l.trans.from_bar.saturating_add(4)), "{:?}", l.trans);
        assert!(b.analysis.drops.contains(&(l.in_bar + 8)));
        assert!(place(TransitionKind::ChopIn, &f, &mapped("q", 126.0, "8A", &[("intro", 16), ("break", 64), ("outro", 16)])).is_none());
    }

    #[test]
    fn the_last_song_closes_after_a_drop_not_at_its_outro() {
        let it = intent::parse("house set", &[]);
        let long: &[(&str, usize)] = &[
            ("intro", 16),
            ("drop", 32),
            ("break", 16),
            ("drop", 32),
            ("break", 16),
            ("drop", 32),
            ("break", 16),
            ("drop", 32),
            ("outro", 16),
        ];
        let c = mapped("a", 126.0, "8A", long);
        let pool: Vec<(&Candidate, f64)> = vec![(&c, 1.0)];
        let mut w = make_works(&it, &pool, None).remove(0);
        let end = c.analysis.bars;
        w.est_play = 80.0;
        // 48 bars are 91 s: the first drop has played, the break begins.
        assert_eq!(closing_bar(&w, 0, end, 1.0), 48);
        // Asked to play for long, it keeps its outro.
        w.est_play = 300.0;
        assert_eq!(closing_bar(&w, 0, end, 1.0), end);
    }

    #[test]
    fn a_song_that_stops_for_a_bar_is_seen() {
        let mut a = mapped("a", 126.0, "8A", &[("groove", 64)]).analysis;
        assert_eq!(stops(&a, 16, 48), 0);
        a.bar_energy[30] = 0.1;
        assert_eq!((stops(&a, 16, 48), stops(&a, 32, 48)), (1, 0));
    }

    #[test]
    fn a_long_breakdown_is_cut_short_before_its_drop() {
        let layout: &[(&str, usize)] = &[("groove", 24), ("drop", 32), ("break", 32), ("drop", 48), ("outro", 16)];
        let c = mapped("a", 126.0, "8A", layout);
        let run = |prompt: &str| {
            let it = intent::parse(prompt, &[]);
            let pool: Vec<(&Candidate, f64)> = vec![(&c, 1.0), (&c, 1.0)];
            let w = make_works(&it, &pool, None);
            let seq: Vec<&Work> = w.iter().collect();
            let mut t = script(&seq[..1], &it, None, true, None, &mut Rng::new(1));
            t[0].out_bar = 136;
            let whole = seq[0].secs(t[0].in_bar, 136, 1.0);
            finish(&mut t, &seq[..1], &it, Cuts::Long, &mut Rng::new(1));
            (t[0].clone(), whole)
        };
        let (t, whole) = run("house party");
        let (at, to) = t.fx.iter().find_map(break_cut_of).expect("a 61 s breakdown is cut");
        assert!(at >= 56 && to + 8 <= 88 && (88 - to) % 4 == 0, "{at}-{to}");
        assert!((whole - t.est_sec - c.analysis.secs(at, to)).abs() < 0.2, "its time is taken off");
        assert!(t.fx.iter().all(|c| break_cut_of(c).is_some() || c.bar + c.beats / 4.0 <= at as f64 || c.bar >= to as f64), "{:?}", t.fx);
        assert!(run("chill house").0.fx.iter().all(|c| break_cut_of(c).is_none()), "a calm set keeps its breakdowns");
    }

    #[test]
    fn a_set_doesnt_open_on_a_minute_of_silence() {
        let mut a = mapped("a", 174.0, "8A", &[("break", 40), ("drop", 48), ("outro", 16)]).analysis;
        a.start_bar = 0;
        let party = intent::parse("dnb party", &[]);
        a.bar_energy[..34].fill(0.2);
        assert_eq!(opening_bar(&a, &party), 32);
        assert_eq!(opening_bar(&a, &intent::parse("chill dnb", &[])), 0);
        a.bar_energy[..34].fill(0.7);
        assert_eq!(opening_bar(&a, &party), 0);
    }

    #[test]
    fn a_set_planned_again_while_it_plays_keeps_its_loops() {
        let lib = sung_dnb();
        let it = intent::parse("crazy dnb with vocals 30 min", &[]);
        let o = Options { seed: 4, exclude: vec![], curation: None, keylock: true, whole: false, recent: vec![] };
        let p = plan(&it, &lib, &o).unwrap();
        let loops = |t: &[SetTrack]| t.iter().map(|t| t.layers.len()).sum::<usize>();
        assert!(loops(&p.tracks) > 0, "a set with vocals has loops");
        let rest: Vec<String> = p.tracks[2..].iter().map(|t| t.id.clone()).collect();
        let again = |seed| rescript(&it, &lib, &p.tracks[1], &rest, seed, true).unwrap();
        let kept = (1..=8).filter(|s| loops(&again(*s)[1..]) > 0).count();
        assert!(kept >= 2, "{kept} of 8 (none, before loops were placed here)");
        let r = again(9);
        // The song that may be playing gets no new loop of its own.
        let (_, hi) = crate::layers::solo_range(&r, 0);
        assert!(r[0].layers.iter().all(|l| l.over_mix || p.tracks[1].layers.contains(l) && l.to_bar <= hi));
    }

    #[test]
    fn a_song_that_goes_silent_moves_on_sooner_than_one_that_just_loses_its_bass() {
        let layout: &[(&str, usize)] = &[("groove", 24), ("drop", 32), ("break", 16), ("drop", 32), ("outro", 16)];
        let run = |level: f32, pulled: Option<f64>| {
            let mut c = mapped("a", 174.0, "8A", layout);
            c.analysis.bar_energy[56..72].fill(level);
            let it = intent::parse("dnb party", &[]);
            let pool: Vec<(&Candidate, f64)> = vec![(&c, 1.0)];
            let w = make_works(&it, &pool, None);
            let seq: Vec<&Work> = w.iter().collect();
            let mut t = script(&seq, &it, None, true, None, &mut Rng::new(1));
            t[0].out_bar = 104;
            t[0].fx =
                pulled.map(|bar| crate::fx::FxCue { bar, fx: "rewind:8".into(), beats: 4.0, reason: PULL_UP.into() }).into_iter().collect();
            break_cuts(&mut t, &seq, &it, true);
            t[0].fx.iter().find_map(break_cut_of)
        };
        // 22 s: a break with music in it plays, one with next to nothing is halved.
        assert_eq!(run(0.7, None), None);
        assert_eq!(run(0.2, None), Some((56, 64)));
        // Four bars of nothing at half speed are 11 s: gone, all of them. Two are the breath before a drop.
        let dead = |bars: usize| {
            let mut c = mapped("a", 87.0, "8A", layout);
            c.analysis.bar_energy[40..40 + bars].fill(0.05);
            c.analysis.bar_bass[40..40 + bars].fill(0.0);
            let pool: Vec<(&Candidate, f64)> = vec![(&c, 1.0)];
            let it = intent::parse("dnb party", &[]);
            let w = make_works(&it, &pool, None);
            let seq: Vec<&Work> = w.iter().collect();
            let mut t = script(&seq, &it, None, true, None, &mut Rng::new(1));
            (t[0].out_bar, t[0].fx) = (54, vec![]);
            break_cuts(&mut t, &seq, &it, true);
            t[0].fx.iter().find_map(break_cut_of)
        };
        assert_eq!((dead(4), dead(1)), (Some((40, 44)), None));
        // Pulled up at its drop, and silent later all the same; not right after the rewind.
        assert_eq!(run(0.2, Some(48.0)), Some((56, 64)));
        assert_eq!(run(0.2, Some(54.0)), None);
    }

    /// Analysed once for all tests: that is most of what they would spend their time on.
    pub(crate) fn library() -> Vec<Candidate> {
        static LIB: std::sync::OnceLock<Vec<Candidate>> = std::sync::OnceLock::new();
        LIB.get_or_init(make_library).clone()
    }

    fn make_library() -> Vec<Candidate> {
        // name, artist, bpm, tag
        let specs = [
            ("Neuro Storm", "Noisia", 174.0, "Drum & Bass"),
            ("Liquid Sky", "Hybrid Minds", 172.0, "Drum & Bass"),
            ("Solar", "Sub Focus", 174.0, "Drum & Bass"),
            ("Watercolour", "Pendulum", 175.0, "Drum & Bass"),
            ("Come Alive", "Netsky", 173.0, "Drum & Bass"),
            ("Groove", "Fisher", 124.0, "House"),
            ("Nanchaku", "Seedhe Maut", 93.0, ""),
            ("Genda Phool", "Badshah", 120.0, ""),
        ];
        specs
            .iter()
            .enumerate()
            .map(|(i, (title, artist, bpm, tag))| {
                let a = analyze_pcm(&synth(*bpm, 0.3 + i as f64 * 0.1, &LAYOUT, 22_050, i as u64), genres::bpm_hint(tag, artist, ""));
                Candidate {
                    track: TrackSummary {
                        id: format!("t{i}"),
                        path: format!("/m/{title}.mp3"),
                        artist: artist.to_string(),
                        title: title.to_string(),
                        album: String::new(),
                        genre_tag: tag.to_string(),
                        duration: a.duration,
                        analyzed: true,
                        bpm: Some(a.bpm),
                        key: Some(a.key.clone()),
                        camelot: Some(a.camelot.clone()),
                        mood: None,
                        error: None,
                        stems: false,
                        taste: 0,
                    },
                    genres: genres::classify(tag, artist, "", Some(a.bpm)),
                    analysis: a,
                    tags: None,
                    vocals: None,
                }
            })
            .collect()
    }

    #[test]
    fn a_set_lifts_its_key_at_most_once_on_a_cut_at_the_peak() {
        let lib = library();
        for prompt in ["crazy dnb set 20 min", "house party 20 min", "rapid fire dnb 20 min"] {
            let it = intent::parse(prompt, &[]);
            for seed in 1..6 {
                let p = plan(&it, &lib, &Options { seed, exclude: vec![], curation: None, keylock: true, whole: false, recent: vec![] })
                    .unwrap();
                let lifts: Vec<&SetTrack> = p.tracks.iter().skip(1).filter(|t| t.key_shift != 0 && !t.trans.kind.beatmatched()).collect();
                assert!(lifts.len() <= 1, "{prompt} seed {seed}: {} lifts", lifts.len());
                for t in lifts {
                    let at = p.tracks.iter().position(|x| x.id == t.id).unwrap();
                    assert!(at >= 2, "not on the opener");
                }
            }
        }
    }

    #[test]
    fn a_lift_lands_a_semitone_up_with_the_smallest_shift() {
        // Same key: up one semitone is +7 on the wheel.
        assert_eq!(lift_shift("8A", "8A"), Some(1));
        // Already a semitone up: no shift needed.
        assert_eq!(lift_shift("8A", "3A"), Some(0));
        // 2A -> 4A is already a whole tone up: no processing.
        assert_eq!(lift_shift("2A", "4A"), Some(0));
        // Out of reach within 2 semitones: no lift.
        assert_eq!(lift_shift("2A", "5A"), None);
        assert_eq!(lift_shift("8A", "6A"), None);
        // The relative minor/major of the lifted key counts.
        assert_eq!(lift_shift("8A", "3B"), Some(0));
        // 8A -> 10A is a whole tone up as recorded.
        assert_eq!(lift_shift("8A", "10A"), Some(0));
    }

    #[test]
    fn tempo_rides_meet_in_the_middle_gently_and_only_with_room() {
        // A 124 track locked to 128 meets a 128 track: ride back halfway, to ~126.
        let r = plan_ramp(124.0, 128.0, 128.0, 40, 80).unwrap();
        assert!((124.0 * r.rate - (124.0f64 * 128.0).sqrt()).abs() < 0.01, "{r:?}");
        assert_eq!(r.to_bar, 80);
        assert_eq!(r.to_bar - r.from_bar, 8, "1.6% at 0.25%/bar fits in 8 bars");
        // The ride never exceeds 0.25%/bar when there's room...
        let gentle = |r: TempoRamp, from: f64| ((124.0 * r.rate / from).ln().abs() / (r.to_bar - r.from_bar) as f64) <= RAMP_SLOPE + 1e-9;
        assert!(gentle(r, 128.0));
        // ...goes only as far as 0.4%/bar allows when there isn't...
        let short = plan_ramp(124.0, 128.0, 140.0, 70, 80).unwrap();
        assert_eq!(short.to_bar - short.from_bar, 8);
        assert!((124.0 * short.rate / 128.0).ln() <= 8.0 * RAMP_SLOPE_MAX + 1e-6);
        // ...and isn't worth it for a hair, or without 8 free bars.
        assert!(plan_ramp(128.0, 128.0, 128.4, 0, 64).is_none());
        assert!(plan_ramp(124.0, 128.0, 128.0, 70, 77).is_none());
    }

    #[test]
    fn a_picked_list_is_played_whole() {
        let lib = library();
        // Nothing here is what the prompt asks for, and it is all played anyway.
        let it = intent::parse("chill bollywood", &[]);
        let songs = one_each(&lib, &[]).len();
        let p =
            plan(&it, &lib, &Options { seed: 7, exclude: vec![], curation: None, keylock: false, whole: true, recent: vec![] }).unwrap();
        assert_eq!(p.tracks.len(), songs);
        // Claude orders it, but can't veto or forget a song.
        let id = |i: usize| lib[i].track.id.clone();
        let cur = crate::llm::Curation { order: vec![id(5), id(1), id(3)], avoid: vec![id(0)], ..Default::default() };
        let p = plan(&it, &lib, &Options { seed: 7, exclude: vec![], curation: Some(cur), keylock: false, whole: true, recent: vec![] })
            .unwrap();
        let at = |i: usize| p.tracks.iter().position(|t| t.id == id(i)).unwrap();
        assert_eq!(p.tracks.len(), songs);
        assert!(at(5) == 0 && at(1) < at(3));
    }

    #[test]
    fn dnb_set_is_on_genre_beatmatched_and_phrase_aligned() {
        let lib = library();
        let it = intent::parse("crazy dnb set 10 min", &[]);
        let p =
            plan(&it, &lib, &Options { seed: 7, exclude: vec![], curation: None, keylock: false, whole: false, recent: vec![] }).unwrap();
        assert!(p.tracks.len() >= 3, "{} tracks", p.tracks.len());
        for t in &p.tracks {
            assert_eq!(t.genre.as_deref(), Some("dnb"), "{} is {:?}", t.title, t.genre);
            assert!((t.rate - 1.0).abs() <= 0.08 + 1e-9, "{} rate {}", t.title, t.rate);
        }
        for w in p.tracks.windows(2) {
            let (prev, next) = (&w[0], &w[1]);
            assert!(next.trans.enter_at <= prev.out_bar, "incoming must start before outgoing ends");
            assert!(next.trans.from_bar >= prev.in_bar, "transition can't start before the outgoing track does");
            if next.trans.kind.beatmatched() {
                // Effective tempos match within a hair (after the outgoing's tempo ride).
                assert!((prev.bpm * prev.exit_rate() - next.bpm * next.rate).abs() < 0.05);
            }
            if let Some(r) = prev.ramp {
                assert!(r.to_bar + 2 <= next.trans.from_bar, "a tempo ride ends before the next move");
                assert!(r.from_bar >= prev.in_bar + 8, "and starts after the track's own entry");
                assert!((r.rate - 1.0).abs() <= 0.08 + 1e-9);
            }
        }
        assert!(p.tracks.iter().skip(1).any(|t| t.trans.kind.beatmatched()), "a DnB set should blend at least once");
    }

    #[test]
    fn same_seed_same_plan_different_seed_can_differ() {
        let lib = library();
        let it = intent::parse("dnb", &[]);
        let a =
            plan(&it, &lib, &Options { seed: 1, exclude: vec![], curation: None, keylock: false, whole: false, recent: vec![] }).unwrap();
        let b =
            plan(&it, &lib, &Options { seed: 1, exclude: vec![], curation: None, keylock: false, whole: false, recent: vec![] }).unwrap();
        assert_eq!(a.tracks, b.tracks);
    }

    #[test]
    fn artist_request_leads_and_cuts_across_tempos() {
        let lib = library();
        let it = intent::parse("Seedhe Maut hip hop set 6 min", &[]);
        let p =
            plan(&it, &lib, &Options { seed: 3, exclude: vec![], curation: None, keylock: false, whole: false, recent: vec![] }).unwrap();
        assert!(p.tracks.iter().any(|t| t.artist == "Seedhe Maut"));
        for t in p.tracks.iter().skip(1) {
            if (t.bpm - 93.0).abs() > 10.0 && !t.trans.kind.beatmatched() {
                assert_eq!(t.rate, 1.0, "cuts don't pitch tracks");
            }
        }
    }

    /// The DnB part of the test library, every track "sung" after its intro and in one key.
    fn sung_dnb() -> Vec<Candidate> {
        library()
            .into_iter()
            .filter(|c| c.genres.get("dnb").copied().unwrap_or(0.0) > 0.5)
            .map(|mut c| {
                relabel(&mut c, "8A");
                c.vocals = Some((0..c.analysis.bars).map(|b| if b < 8 { 0.0 } else { 0.8 }).collect());
                c
            })
            .collect()
    }

    #[test]
    fn stem_moves_are_placed_on_phrases_with_one_singer() {
        // Keys that all fit bring out the mashups; keys that clash bring out the
        // moves that never play two leads at once, drum swaps among them.
        let mut clash = sung_dnb();
        for (i, c) in clash.iter_mut().enumerate() {
            relabel(c, ["8A", "11A"][i % 2]);
            c.analysis.key_conf = 0.9;
        }
        let runs = [
            (sung_dnb(), intent::parse("dnb mashups and bootlegs 20 min", &[])),
            (clash, intent::parse("dnb set 20 min", &[])),
            // (Asked for by the AI: left alone it is one of many.)
            (sung_dnb(), intent::parse("dnb set 20 min", &[])),
        ];
        let ask = crate::llm::Curation {
            moves: runs[2].0.iter().map(|c| (c.track.id.clone(), "vocal_out".to_string())).collect(),
            ..Default::default()
        };
        let mut seen = std::collections::BTreeSet::new();
        for seed in 1..60 {
            let (lib, it) = &runs[seed as usize % 3];
            let p = plan(
                it,
                lib,
                &Options {
                    seed,
                    exclude: vec![],
                    curation: (seed % 3 == 2).then(|| ask.clone()),
                    keylock: false,
                    whole: false,
                    recent: vec![],
                },
            )
            .unwrap();
            for w in p.tracks.windows(2) {
                let (prev, t) = (&w[0], &w[1].trans);
                if !t.kind.stems() {
                    continue;
                }
                seen.insert(format!("{:?}", t.kind));
                let swap = t.swap_at.expect("stem moves have a swap");
                if t.kind == TransitionKind::VocalOut {
                    // The outgoing sings the tail; the incoming's vocal waits for it to end.
                    assert_eq!(t.vox_in_from, Some(t.from_bar + t.len), "{t:?}");
                    assert_eq!(prev.out_bar, t.from_bar + t.len, "the outgoing stops when its line does");
                    let c = lib.iter().find(|c| c.track.id == prev.id).unwrap();
                    assert!(vox(c, swap, t.from_bar + t.len) >= 0.45, "the outgoing must be singing over the tail: {t:?}");
                } else if t.kind == TransitionKind::DrumSwap {
                    // Placed like a bass swap: the bass changes hands on the incoming's drop
                    // (its vocal waits for that in the engine's schedule).
                    let a = &lib.iter().find(|c| c.track.id == w[1].id).unwrap().analysis;
                    let landed = w[1].in_bar + (swap - t.enter_at);
                    assert!(a.drops.contains(&landed) || swap == t.from_bar + t.len / 2, "{t:?}: swap at the incoming's bar {landed}");
                } else if t.kind == TransitionKind::WordLoop {
                    // (The engine mutes the incoming's singer until its drop.)
                    let of = |id: &str| lib.iter().find(|c| c.track.id == id).unwrap();
                    assert!(vox(of(&prev.id), t.from_bar, t.from_bar + 4) >= 0.5, "a word to go round on: {t:?}");
                    assert!(of(&w[1].id).analysis.drops.contains(&(w[1].in_bar + 8)), "{t:?}");
                } else {
                    assert!(t.vox_out.is_some() || t.kind == TransitionKind::AcapellaBuild, "{:?}: only one vocal at a time", t.kind);
                }
                assert!(t.enter_at <= swap && swap <= t.from_bar + t.len, "{t:?}");
                assert!(
                    prev.out_bar >= t.from_bar + t.len.min(swap - t.from_bar),
                    "outgoing must still be playing: {t:?} out {}",
                    prev.out_bar
                );
                assert_eq!(t.enter_at % 4, prev.in_bar % 4, "phrase-aligned with the outgoing grid");
                assert!((prev.bpm * prev.exit_rate() - w[1].bpm * w[1].rate).abs() < 0.05, "stem moves are beatmatched");
            }
        }
        assert!(seen.len() >= 2, "expected several kinds of stem move over 40 seeds, saw {seen:?}");
        assert!(seen.contains("VocalOut"), "the singer finishing over the next record should come up: {seen:?}");
        assert!(seen.contains("DrumSwap"), "drum swaps should come up: {seen:?}");
    }

    fn opts(seed: u64) -> Options {
        Options { seed, exclude: vec![], curation: None, keylock: true, whole: false, recent: vec![] }
    }

    /// Hip hop at three tempos, soft songs and hard ones mixed up among them.
    fn mixed_tempos() -> Vec<Candidate> {
        let base = library().remove(6);
        (0..24)
            .map(|i| {
                let mut c = base.clone();
                let bpm = [90.0, 128.0, 150.0][i % 3];
                let a = &mut c.analysis;
                // Same bars, another tempo.
                let k = a.beat / (60.0 / bpm);
                (a.bpm, a.beat, a.downbeat0, a.duration) = (bpm, 60.0 / bpm, a.downbeat0 / k, a.duration / k);
                (a.camelot, a.key_conf) = (["8A", "9A", "3B"][(i / 2) % 3].into(), 0.9);
                a.notes.clear();
                a.onset_rate = 2.0 + ((i * 7) % 24) as f64 / 6.0;
                c.track.id = format!("m{i}");
                c.track.title = format!("Song {i}");
                c.track.artist = format!("Artist {}", i % 7);
                c.track.bpm = Some(bpm);
                c.genres = [("hiphop".to_string(), 1.0)].into_iter().collect();
                c
            })
            .collect()
    }

    #[test]
    fn a_mixed_set_moves_through_its_tempos_in_blocks() {
        let lib = mixed_tempos();
        let it = intent::parse("hip hop party 25 min", &[]);
        for seed in 0..4 {
            let p = plan(&it, &lib, &opts(seed)).unwrap();
            let bpms: Vec<f64> = p.tracks.iter().map(|t| t.bpm).collect();
            let jumps = bpms.windows(2).filter(|w| (fold_ratio(w[0], w[1]) - 1.0).abs() > 0.1).count();
            assert!(p.tracks.len() >= 8 && jumps <= 3, "#{seed}: {jumps} tempo jumps in {bpms:?}");
            let twice = p.tracks.windows(2).filter(|w| w[0].artist == w[1].artist).count();
            assert_eq!(twice, 0, "#{seed}: an artist twice running");
        }
    }

    #[test]
    fn an_ai_set_fills_the_time_and_keeps_its_songs() {
        let lib = mixed_tempos();
        let order: Vec<String> = (0..8).map(|i| format!("m{}", i * 3)).collect();
        let cur = crate::llm::Curation {
            scores: lib.iter().map(|c| (c.track.id.clone(), if order.contains(&c.track.id) { 9.0 } else { 6.0 })).collect(),
            order: order.clone(),
            ..Default::default()
        };
        let set = |prompt: &str| plan(&intent::parse(prompt, &[]), &lib, &Options { curation: Some(cur.clone()), ..opts(1) }).unwrap();
        let p = set("hip hop party 25 min");
        assert!(p.est_total_sec >= 21.0 * 60.0, "asked for 25 min, got {:.1}", p.est_total_sec / 60.0);
        assert!(order.iter().all(|id| p.tracks.iter().any(|t| &t.id == id)), "the AI's own songs stay");
        // No length asked for: near our half-hour guess, but only with songs that suit.
        let free = set("hip hop party");
        assert!(free.est_total_sec >= 22.0 * 60.0, "{:.1} min", free.est_total_sec / 60.0);
        let mut picky = cur.clone();
        picky.scores.iter_mut().filter(|x| !order.contains(x.0)).for_each(|x| *x.1 = 0.0);
        let own = plan(&intent::parse("hip hop party", &[]), &lib, &Options { curation: Some(picky), ..opts(1) }).unwrap();
        assert_eq!(own.tracks.len(), 8, "songs the AI turned down don't fill a guess");
    }

    #[test]
    fn a_new_set_is_not_the_last_one_again() {
        let lib = mixed_tempos();
        let it = intent::parse("hip hop party 25 min", &[]);
        let ids = |p: &SetPlan| p.tracks.iter().map(|t| t.id.clone()).collect::<Vec<_>>();
        // Saved and read back as the app does.
        let db = crate::library::Library::in_memory().unwrap();
        let (mut repeats, mut same_opener) = (0, 0);
        for seed in 0..31 {
            let recent = db.recent_orders(6).unwrap();
            let mut p = plan(&it, &lib, &Options { recent: recent.clone(), ..opts(seed) }).unwrap();
            let now = ids(&p);
            if let Some(last) = recent.first() {
                same_opener += (now[0] == last[0]) as u32;
                repeats += now.windows(2).filter(|a| last.windows(2).any(|b| *a == b)).count();
            }
            (p.id, p.created) = (format!("s{seed}"), seed as f64);
            db.save_set(&p).unwrap();
            assert_eq!(db.recent_orders(6).unwrap()[0], now, "newest first");
        }
        // (Marked down, not forbidden: one set in fifty opens like the last all the same.)
        assert!(same_opener <= 3, "{same_opener} of 30 sets open like the one before");
        assert!(repeats <= 18, "{repeats} hand-overs of the set before in 30 sets");
    }

    #[test]
    fn songs_that_overlap_fit_by_their_notes_whatever_their_labels_say() {
        // Every song is labelled 8A; half of them sound three semitones away.
        const AM: [u8; 12] = [200, 0, 120, 0, 190, 90, 0, 120, 0, 255, 0, 80];
        let mut lib = sung_dnb();
        for (i, c) in lib.iter_mut().enumerate() {
            relabel(c, "8A");
            let up = 3 * (i % 2);
            c.analysis.notes = vec![std::array::from_fn(|n| AM[(n + 12 - up) % 12]); c.analysis.bars.div_ceil(4) as usize];
        }
        let it = intent::parse("dnb set 20 min", &[]);
        let (mut clash, mut fits) = (0, 0);
        for seed in 0..24 {
            for w in plan(&it, &lib, &opts(seed)).unwrap().tracks.windows(2) {
                if matches!(w[1].trans.kind, TransitionKind::DoubleDrop | TransitionKind::Melt | TransitionKind::Blend) {
                    let of = |t: &SetTrack| harmony::whole(&lib.iter().find(|c| c.track.id == t.id).unwrap().analysis).unwrap();
                    let fit = harmony::fit(&of(&w[0]), &of(&w[1]), w[1].key_shift - w[0].key_shift);
                    *if fit >= 0.7 { &mut fits } else { &mut clash } += 1;
                }
            }
        }
        assert!(fits > 8 * clash.max(1), "{fits} fit, {clash} clash");
    }

    #[test]
    fn nothing_melts_into_a_clash() {
        let song: &[(&str, usize)] = &[("intro", 16), ("drop", 32), ("break", 16), ("drop", 32), ("outro", 8)];
        let mut lib: Vec<Candidate> =
            sung_dnb().iter().enumerate().map(|(i, c)| mapped_on(c, &format!("s{i}"), 174.0, "8A", song)).collect();
        for (i, c) in lib.iter_mut().enumerate() {
            relabel(c, ["8A", "11A"][i % 2]);
            c.analysis.key_conf = 0.9;
        }
        let it = intent::parse("dnb set 20 min", &[]);
        let mut melts = 0;
        for seed in 0..40 {
            for w in plan(&it, &lib, &opts(seed)).unwrap().tracks.windows(2).filter(|w| w[1].trans.kind == TransitionKind::Melt) {
                melts += 1;
                let (from, to) = (shift_camelot(&w[0].camelot, w[0].key_shift), shift_camelot(&w[1].camelot, w[1].key_shift));
                assert!(camelot_score(&from, &to) >= 0.7, "#{seed}: melts from {from} into {to}");
            }
        }
        assert!(melts > 0, "some pairs fit, and those may melt");
    }

    #[test]
    fn a_blend_over_a_silence_scores_worse() {
        let it = intent::parse("dnb set 20 min", &[]);
        let mut lib = sung_dnb();
        let score = |lib: &[Candidate], mv: Option<Placed>| {
            let pool: Vec<_> = lib.iter().map(|c| (c, 0.9)).collect();
            let w = make_works(&it, &pool, None);
            let mv = mv.unwrap_or_else(|| place_move(TransitionKind::BassSwap, &w[0], &w[1], 0, 0, 1.0, &it, &mut Rng::new(1)).unwrap());
            (quality(&mv, &w[0], &w[1], 0, 1.0), mv)
        };
        // (Steady, so that the silence is all that differs.)
        lib[0].analysis.bar_energy.fill(0.8);
        let (q, mv) = score(&lib, None);
        // Two bars of nothing just as the incoming starts to fade up.
        let at = mv.trans.enter_at as usize;
        lib[0].analysis.bar_energy[at..at + 2].fill(0.0);
        let (worse, _) = score(&lib, Some(mv));
        assert!(worse < q - 0.5, "{worse:.2} against {q:.2}");
    }

    #[test]
    fn a_block_away_from_home_shares_a_tempo() {
        let mut lib = mixed_tempos();
        // The best fits are scattered; the 128s are more, and nearly as good.
        for (c, bpm) in lib.iter_mut().zip([104.0, 115.0, 140.0, 152.0, 128.0, 126.0, 129.0, 128.0]) {
            c.analysis.bpm = bpm;
        }
        let off: Vec<_> = lib[..8].iter().enumerate().map(|(i, c)| (c, 0.8 - 0.02 * i as f64)).collect();
        let bpms = |n| one_tempo(off.clone(), n).iter().map(|(c, _)| c.analysis.bpm).collect::<Vec<_>>();
        assert!(bpms(4).iter().all(|b| (125.0..130.0).contains(b)), "{:?}", bpms(4));
        assert_eq!(bpms(20).len(), 8);
    }

    #[test]
    fn songs_play_longer_when_there_are_too_few() {
        let lib = mixed_tempos();
        let set = |prompt: &str| plan(&intent::parse(prompt, &[]), &lib, &opts(1)).unwrap();
        let most = lib.iter().map(|c| c.analysis.duration).sum::<f64>() / 60.0;
        let usual = set("hip hop party 25 min");
        let per = |p: &SetPlan| p.est_total_sec / p.tracks.len() as f64;
        // More than all 24 songs fill at their usual length, less than they last.
        let ask = (24.0 * per(&usual) / 60.0 * 1.25).round();
        assert!(ask < 0.8 * most, "{ask} of {most:.0} min");
        let p = set(&format!("hip hop party {ask} min"));
        assert!((p.est_total_sec / 60.0 - ask).abs() < 0.1 * ask, "asked for {ask} min, got {:.1}", p.est_total_sec / 60.0);
        assert!(per(&p) > 1.1 * per(&usual));
        // And when there just isn't that much, it says so.
        let p = set("hip hop party 180 min");
        assert!(p.notes.iter().any(|n| n.starts_with("Your library has about")), "{:?}", p.notes);
    }

    #[test]
    fn no_song_is_cut_into_at_its_end() {
        // Two drops, an early one and a late one: 8 bars of build fit only before the late one.
        let mut lib = mixed_tempos();
        for c in &mut lib {
            let a = &mut c.analysis;
            a.drops = vec![a.start_bar + 6, a.outro_bar - 10];
            a.sections.iter_mut().for_each(|s| s.energy = 0.5);
        }
        let it = intent::parse("hip hop party 25 min", &[]);
        for seed in 0..4 {
            let p = plan(&it, &lib, &opts(seed)).unwrap();
            for w in p.tracks.windows(2).skip(1) {
                assert!(w[0].est_sec >= 30.0, "#{seed}: {} plays {} s from bar {}", w[0].title, w[0].est_sec, w[0].in_bar);
            }
        }
    }

    #[test]
    fn a_calm_prompt_goes_by_mood() {
        let mut lib = mixed_tempos();
        for (i, c) in lib.iter_mut().enumerate() {
            c.track.mood = Some(if i % 2 == 0 { "chill" } else { "hype" }.into());
        }
        let p = plan(&intent::parse("chill evening 12 min", &[]), &lib, &opts(1)).unwrap();
        let hype = p.tracks.iter().filter(|t| lib.iter().any(|c| c.track.id == t.id && c.track.mood.as_deref() == Some("hype"))).count();
        assert_eq!(hype, 0, "hype songs in a chill evening");
    }

    #[test]
    fn another_seed_is_another_set() {
        let lib = mixed_tempos();
        let it = intent::parse("hip hop party 25 min", &[]);
        let sets: Vec<Vec<String>> =
            (0..8).map(|seed| plan(&it, &lib, &opts(seed)).unwrap().tracks.into_iter().map(|t| t.id).collect()).collect();
        // How many of one set's hand-overs another set has too.
        let mut same = vec![];
        for (i, a) in sets.iter().enumerate() {
            for b in &sets[i + 1..] {
                same.push(a.windows(2).filter(|p| b.windows(2).any(|q| *p == q)).count() as f64 / (a.len() - 1) as f64);
            }
        }
        let mean = same.iter().sum::<f64>() / same.len() as f64;
        assert!(mean < 0.35, "sets share {mean:.2} of their hand-overs");
    }

    #[test]
    fn clashing_drops_are_traded_not_stacked() {
        let mut lib = sung_dnb();
        for (i, c) in lib.iter_mut().enumerate() {
            relabel(c, ["8A", "11A"][i % 2]);
            c.analysis.key_conf = 0.9;
        }
        let it = intent::parse("crazy dnb 20 min", &[]);
        // [fitting, clashing] pairs: (double drops, all moves)
        let mut n = [(0, 0); 2];
        for seed in 0..40 {
            for w in plan(&it, &lib, &opts(seed)).unwrap().tracks.windows(2) {
                let k = &mut n[usize::from(w[0].camelot != w[1].camelot)];
                k.0 += usize::from(w[1].trans.kind == TransitionKind::DoubleDrop);
                k.1 += 1;
            }
        }
        let rate = n.map(|(d, all)| d as f64 / all as f64);
        assert!(n[0].1 >= 20 && n[1].1 >= 20, "both kinds of pair: {n:?}");
        assert!(rate[1] < 0.67 * rate[0], "double drops per pair, fitting and clashing: {n:?}");
    }

    #[test]
    fn no_stems_no_stem_moves() {
        let lib: Vec<Candidate> = sung_dnb().into_iter().map(|c| Candidate { vocals: None, ..c }).collect();
        let it = intent::parse("dnb mashups and bootlegs 20 min", &[]);
        for seed in 1..20 {
            let p =
                plan(&it, &lib, &Options { seed, exclude: vec![], curation: None, keylock: false, whole: false, recent: vec![] }).unwrap();
            assert!(p.tracks.iter().all(|t| !t.trans.kind.stems() && t.trans.vox_out.is_none()));
        }
    }

    #[test]
    fn rapid_plays_each_tune_for_less_time() {
        let lib = library();
        let per = |prompt: &str| {
            let p = plan(
                &intent::parse(prompt, &[]),
                &lib,
                &Options { seed: 5, exclude: vec![], curation: None, keylock: false, whole: false, recent: vec![] },
            )
            .unwrap();
            p.est_total_sec / p.tracks.len() as f64
        };
        let (normal, rapid) = (per("dnb set 10 min"), per("hedex style dnb 10 min"));
        assert!(rapid < 0.75 * normal, "rapid {rapid:.0}s vs normal {normal:.0}s per tune");
    }

    #[test]
    fn rescript_keeps_the_locked_track_and_follows_the_new_order() {
        let lib = library();
        let it = intent::parse("dnb set 15 min", &[]);
        let draft =
            plan(&it, &lib, &Options { seed: 11, exclude: vec![], curation: None, keylock: false, whole: false, recent: vec![] }).unwrap();
        assert!(draft.tracks.len() >= 3);
        let locked = &draft.tracks[1];
        // The "curator" wants the remaining DnB tracks in reverse library order.
        let rest: Vec<String> = lib
            .iter()
            .rev()
            .filter(|c| c.genres.get("dnb").copied().unwrap_or(0.0) > 0.5 && c.track.id != locked.id && c.track.id != draft.tracks[0].id)
            .map(|c| c.track.id.clone())
            .collect();
        let tail = rescript(&it, &lib, locked, &rest, 3, false).unwrap();
        assert_eq!(tail[0].id, locked.id);
        assert_eq!(
            (tail[0].in_bar, tail[0].rate, &tail[0].trans),
            (locked.in_bar, locked.rate, &locked.trans),
            "what's loaded stays as loaded"
        );
        let ids: Vec<&String> = tail[1..].iter().map(|t| &t.id).collect();
        assert_eq!(ids, rest.iter().collect::<Vec<_>>());
        for w in tail.windows(2) {
            assert!(w[1].trans.enter_at <= w[0].out_bar);
            assert!(w[1].trans.from_bar >= w[0].in_bar);
        }
    }

    #[test]
    fn key_shifts_move_around_the_camelot_wheel() {
        assert_eq!(shift_camelot("8A", 0), "8A");
        assert_eq!(shift_camelot("8A", 7), "9A", "a fifth up is one step clockwise");
        assert_eq!(shift_camelot("8A", 1), "3A", "a semitone up is 7 steps");
        assert_eq!(shift_camelot("12B", 1), "7B");
        assert_eq!(shift_camelot("1A", -1), "6A");
        assert_eq!(shift_camelot("?", 1), "?");
        // 8A -> 3A clashes; shifting 3A down a semitone gives 8A.
        assert_eq!(best_key_shift("8A", "3A", true), (-1, 1.0));
        assert_eq!(best_key_shift("8A", "3A", false).0, 0, "no keylock, no shifting");
        assert_eq!(best_key_shift("8A", "9A", true).0, 0, "already harmonic");
    }

    #[test]
    fn keylock_sets_mix_harmonically_through_key_shifts() {
        // Every DnB track in a different, mostly clashing key.
        let keys = ["8A", "3A", "11B", "5A", "1B"];
        let lib: Vec<Candidate> = library()
            .into_iter()
            .filter(|c| c.genres.get("dnb").copied().unwrap_or(0.0) > 0.5)
            .enumerate()
            .map(|(i, mut c)| {
                relabel(&mut c, keys[i % keys.len()]);
                c
            })
            .collect();
        let it = intent::parse("dnb set 15 min", &[]);
        let mut shifted = 0;
        for seed in 1..12 {
            let p =
                plan(&it, &lib, &Options { seed, exclude: vec![], curation: None, keylock: true, whole: false, recent: vec![] }).unwrap();
            for w in p.tracks.windows(2) {
                let (a, b) = (&w[0], &w[1]);
                assert!(b.key_shift.abs() <= 2);
                if b.trans.kind.beatmatched() {
                    let heard = (shift_camelot(&a.camelot, a.key_shift), shift_camelot(&b.camelot, b.key_shift));
                    if b.key_shift != 0 {
                        shifted += 1;
                        assert!(camelot_score(&heard.0, &heard.1) >= 0.85, "{heard:?}");
                    }
                } else {
                    assert_eq!(b.key_shift, 0, "cuts don't shift keys");
                }
            }
            let off =
                plan(&it, &lib, &Options { seed, exclude: vec![], curation: None, keylock: false, whole: false, recent: vec![] }).unwrap();
            assert!(off.tracks.iter().all(|t| t.key_shift == 0));
        }
        assert!(shifted > 0, "clashing keys should have been shifted at least once");
    }

    #[test]
    fn one_song_two_files_is_one_song() {
        let k = |a: &str, t: &str| song_key(a, t).map(|(core, _)| core);
        // Real duplicates from a library: a YouTube rip and the tagged file.
        assert_eq!(
            k("DL91 Era", "'RED CUP' ｜ PENTHOUSE TAPES VOL. 1 ｜ SEEDHE MAUT (Prod. CALM) - LYRIC VIDEO"),
            k("Calm, DL91 Era, Seedhe Maut", "RED CUP")
        );
        assert_eq!(k("Karan Aujla", "Mexico (Official Video)"), k("Karan Aujla", "Mexico"));
        assert_eq!(k("Seedhe Maut", "नalla Freestyle").unwrap(), "नalla freestyle", "Devanagari survives");
        assert_eq!(k("X", "(Intro)"), None, "nothing left: no identity, never merged");
        // Same title, no shared artist: two different songs.
        let mut lib = library();
        lib.truncate(3);
        lib[1].track.title = lib[0].track.title.clone();
        assert_eq!(one_each(&lib, &[]).len(), 3);
        lib[1].track.artist = format!("{}, Someone", lib[0].track.artist);
        assert_eq!(one_each(&lib, &[]).len(), 2, "shared artist + same title = duplicate");
        // The AI is shown each song once.
        assert_eq!(shortlist(&intent::parse("a good set", &[]), &lib, 220, 1, &[]).len(), 2);
    }

    #[test]
    fn empty_library_is_a_clear_error() {
        let it = intent::parse("dnb", &[]);
        assert!(plan(&it, &[], &Options { seed: 1, exclude: vec![], curation: None, keylock: false, whole: false, recent: vec![] })
            .unwrap_err()
            .contains("No analysed tracks"));
    }

    #[test]
    fn curation_vetoes_scores_and_orders() {
        let lib = library();
        let it = intent::parse("dnb set 8 min", &[]);
        let id = |t: &str| lib.iter().find(|c| c.track.title == t).unwrap().track.id.clone();
        let cur = crate::llm::Curation {
            scores: [(id("Solar"), 10.0), (id("Watercolour"), 9.0), (id("Come Alive"), 8.0), (id("Liquid Sky"), 7.0)].into_iter().collect(),
            roles: [(id("Liquid Sky"), "opener".to_string())].into_iter().collect(),
            avoid: vec![id("Neuro Storm")],
            order: vec![id("Liquid Sky"), id("Watercolour"), id("Come Alive"), id("Solar")],
            title: Some("Curated Pressure".into()),
            vibe: Some("rolling".into()),
            moments: vec!["Solar: rewind the drop".into()],
            // A move any pair supports, and one these synthetic tracks can't (no stems).
            moves: [(id("Come Alive"), "echo_out".to_string()), (id("Solar"), "bootleg".to_string())].into_iter().collect(),
            layers: vec![],
        };
        let p = plan(&it, &lib, &Options { seed: 5, exclude: vec![], curation: Some(cur), keylock: false, whole: false, recent: vec![] })
            .unwrap();
        assert!(p.curated);
        assert_eq!(p.title, "Curated Pressure");
        assert_eq!(p.intent.vibe.as_deref(), Some("rolling"));
        assert!(p.tracks.iter().all(|t| t.title != "Neuro Storm"), "vetoed track must not appear");
        assert!(p.notes.iter().any(|n| n.contains("rewind the drop")));
        assert_eq!(p.tracks[0].title, "Liquid Sky", "the curator's opener should open");
        // The AI places the songs: its running order is the set, exactly.
        let titles: Vec<&str> = p.tracks.iter().map(|t| t.title.as_str()).collect();
        assert_eq!(titles, ["Liquid Sky", "Watercolour", "Come Alive", "Solar"]);
        assert_eq!(p.tracks[2].trans.kind, TransitionKind::EchoOut, "a feasible suggested move is used");
        assert_ne!(p.tracks[3].trans.kind, TransitionKind::Bootleg, "an infeasible one (no stems) is not");
    }

    #[test]
    fn the_ai_is_shown_all_of_a_big_library_in_turn() {
        // 581 songs suited "dnb set" and the AI was only ever offered the same 220.
        let base = &library()[0];
        let lib: Vec<Candidate> = (0..60)
            .map(|i| {
                let mut c = base.clone();
                c.track.id = format!("s{i}");
                c.track.title = format!("Song number {i}");
                c
            })
            .collect();
        let it = intent::parse("dnb set", &[]);
        let ids = |seed: u64, recent: &[Vec<String>]| -> Vec<String> {
            shortlist(&it, &lib, 20, seed, recent).iter().map(|c| c.track.id.clone()).collect()
        };
        assert_eq!(ids(1, &[]), ids(1, &[]), "one seed, one list");
        let seen: std::collections::HashSet<String> = (0..12).flat_map(|s| ids(s, &[])).collect();
        assert!(seen.len() >= 55, "{} of 60 ever shown", seen.len());
        // Songs just played wait a little, without being shut out.
        let played: Vec<String> = (0..20).map(|i| format!("s{i}")).collect();
        let again = |recent: &[Vec<String>]| (0..12).flat_map(|s| ids(s, recent)).filter(|id| played.contains(id)).count();
        let (fresh, heard) = (again(&[]), again(std::slice::from_ref(&played)));
        assert!(heard > 0 && heard * 2 < fresh, "{heard} against {fresh}");
    }

    #[test]
    fn a_song_that_is_mainly_something_else_stays_out() {
        let mut c = library()[0].clone();
        let mut fits = |g: &[(&str, f64)], prompt: &str| {
            c.genres = g.iter().map(|(g, w)| (g.to_string(), *w)).collect();
            fit(&c, &intent::parse(prompt, &[]))
        };
        assert!(fits(&[("dnb", 1.0), ("hiphop", 0.4)], "hip hop set") < 0.1, "a rapper on a drum & bass song");
        assert!(fits(&[("trap", 1.0), ("hiphop", 0.4)], "hip hop set") > 0.45, "trap is next door");
        assert!(fits(&[("pop", 0.8), ("hiphop", 0.7)], "hip hop set") > 0.45, "as much one as the other");
        assert!(fits(&[("dnb", 1.0), ("hiphop", 0.4)], "hip hop and dnb") > 0.45);
    }

    #[test]
    fn an_ai_set_with_too_many_songs_is_trimmed_to_the_time() {
        let lib = mixed_tempos();
        let ids: Vec<String> = lib.iter().map(|c| c.track.id.clone()).collect();
        let score = |i: usize| if i % 3 == 1 { 6.0 } else { 9.0 };
        let cur = crate::llm::Curation {
            scores: ids.iter().enumerate().map(|(i, id)| (id.clone(), score(i))).collect(),
            order: ids.clone(),
            ..Default::default()
        };
        let it = intent::parse("hip hop party 12 min", &[]);
        let p = plan(&it, &lib, &Options { curation: Some(cur), ..opts(1) }).unwrap();
        let mins = p.est_total_sec / 60.0;
        assert!((10.0..14.5).contains(&mins), "{mins:.1} min from {} songs", p.tracks.len());
        assert!(p.tracks.len() < lib.len());
        assert_eq!((&p.tracks[0].id, &p.tracks.last().unwrap().id), (&ids[0], ids.last().unwrap()));
    }

    #[test]
    fn a_set_in_legs_plays_one_and_then_the_other() {
        let mut lib: Vec<Candidate> = vec![];
        for (from, bpm_as) in [(5, "house"), (0, "dnb")] {
            for i in 0..8 {
                let mut c = library()[from].clone();
                c.track.id = format!("{bpm_as}{i}");
                c.track.artist = format!("{bpm_as} act {i}");
                c.track.title = format!("{} {bpm_as}", ["Aurora", "Bricks", "Cinder", "Delta", "Ember", "Falcon", "Glass", "Harbour"][i]);
                c.genres = [(bpm_as.to_string(), 1.0)].into();
                lib.push(c);
            }
        }
        for (prompt, first) in [("house into dnb 14 min", "house"), ("dnb into house 14 min", "dnb")] {
            let it = crate::request::read(prompt, &lib);
            let p = plan(&it, &lib, &opts(2)).unwrap();
            let kinds: Vec<bool> = p.tracks.iter().map(|t| t.id.starts_with(first)).collect();
            assert!(kinds[0] && !kinds[kinds.len() - 1], "{prompt}: {kinds:?}");
            assert_eq!(kinds.windows(2).filter(|w| w[0] != w[1]).count(), 1, "{prompt}: {kinds:?}");
            assert!((p.est_total_sec / 60.0 - 14.0).abs() < 3.5, "{prompt}: {:.1} min", p.est_total_sec / 60.0);
            assert!(p.notes.iter().any(|n| n.starts_with("In 2 parts")) && !p.curated, "{:?}", p.notes);
            // The AI may shuffle them: its songs still play leg by leg.
            let mixed: Vec<String> = (0..6).flat_map(|i| [format!("dnb{i}"), format!("house{i}")]).collect();
            let cur = crate::llm::Curation { scores: mixed.iter().map(|i| (i.clone(), 8.0)).collect(), order: mixed, ..Default::default() };
            let p = plan(&it, &lib, &Options { curation: Some(cur), ..opts(2) }).unwrap();
            let kinds: Vec<bool> = p.tracks.iter().map(|t| t.id.starts_with(first)).collect();
            assert_eq!(kinds.windows(2).filter(|w| w[0] != w[1]).count(), 1, "{prompt}, by the AI: {kinds:?}");
        }
    }

    #[test]
    fn a_song_does_not_take_over_just_before_its_breakdown() {
        let mut c = library()[0].clone();
        let a = &mut c.analysis;
        a.start_bar = 0;
        a.bars = 96;
        a.bar_energy = (0..96).map(|b| if (20..40).contains(&b) { 0.3 } else { 0.9 }).collect();
        a.drops = vec![16, 40, 64];
        assert!(fades_away(a, 16), "four bars, then 20 without a beat");
        assert!(!fades_away(a, 40) && !fades_away(a, 64), "these hold");
        let order = landings(a, 8);
        let at = |b: u32| order.iter().position(|x| *x == b).unwrap();
        assert!(at(40) < at(16) && at(64) < at(16), "the drops that hold come first: {order:?}");
        // A stop with the next drop right behind it is a drop of its own kind.
        a.bar_energy = (0..96).map(|b| if (20..24).contains(&b) { 0.3 } else { 0.9 }).collect();
        a.drops = vec![16, 24, 64];
        assert!(!fades_away(a, 16));
    }

    #[test]
    fn a_set_keeps_going_with_songs_it_has_not_played() {
        let lib = mixed_tempos();
        let it = intent::parse("hip hop party 12 min", &[]);
        let p = plan(&it, &lib, &opts(3)).unwrap();
        let mut played: Vec<String> = p.tracks.iter().map(|t| t.id.clone()).collect();
        let mut last = p.tracks.last().unwrap().clone();
        for round in 0..6 {
            let more = carry_on(&it, &lib, &last, &played, 50 + round, true).unwrap();
            assert_eq!((&more[0].id, more[0].in_bar), (&last.id, last.in_bar), "goes on from the song that plays");
            assert!(more.len() >= 4, "round {round}: {} songs", more.len());
            for t in &more[1..] {
                assert!(!played.iter().rev().take(6).any(|x| *x == t.id), "round {round}: {} again so soon", t.id);
            }
            if round == 0 && lib.len() > 2 * played.len() + 6 {
                assert!(more[1..].iter().all(|t| !played.contains(&t.id)), "new songs first");
            }
            played.extend(more[1..].iter().map(|t| t.id.clone()));
            last = more.last().unwrap().clone();
        }
    }

    #[test]
    fn styles_change_how_the_same_songs_are_mixed() {
        let lib = sung_dnb();
        let share = |style: &str, kinds: &[TransitionKind]| {
            let mut it = intent::parse("dnb set 20 min", &[]);
            crate::styles::apply(&mut it, style);
            let all: Vec<TransitionKind> =
                (0..12).flat_map(|s| plan(&it, &lib, &opts(s)).unwrap().tracks.into_iter().skip(1).map(|t| t.trans.kind)).collect();
            all.iter().filter(|k| kinds.contains(k)).count() as f64 / all.len() as f64
        };
        use TransitionKind as K;
        let (long, hard) = ([K::Blend, K::BassSwap, K::DrumSwap, K::Filter], [K::Trade, K::ChopIn, K::DoubleDrop, K::Slam]);
        let (ware, clash) = (("warehouse", "sound_clash"), 0.15);
        assert!(share(ware.0, &long) > share(ware.1, &long) + clash, "a warehouse blends");
        assert!(share(ware.1, &hard) > share(ware.0, &hard) + clash, "a clash cuts");
    }

    #[test]
    fn an_artists_set_plays_nobody_else() {
        let mut lib = library();
        for i in 0..6 {
            let mut c = lib[6].clone();
            c.track.id = format!("sm{i}");
            c.track.title = format!("{} {i}", ["Aurora", "Bricks", "Cinder", "Delta", "Ember", "Falcon"][i]);
            lib.push(c);
        }
        let p = plan(&crate::request::read("seedhe maut set", &lib), &lib, &opts(3)).unwrap();
        assert!(p.tracks.iter().all(|t| t.artist == "Seedhe Maut"), "{:?}", p.tracks.iter().map(|t| &t.artist).collect::<Vec<_>>());
        assert!(p.notes.iter().any(|n| n.contains("Only what you asked for")), "{:?}", p.notes);
    }

    /// The DnB part of the test library with confident, shared keys, so riffs can layer.
    #[test]
    fn sets_fill_the_time_they_were_asked_for() {
        // The track count was guessed from a play time per song that moves
        // then cut short: "20 min" sets ran 16-18 min on a real library.
        let base = library().remove(0);
        let edm: &[(&str, usize)] = &[("intro", 16), ("build", 8), ("drop", 32), ("break", 16), ("build", 8), ("drop", 32), ("outro", 16)];
        let lib: Vec<Candidate> = (0..40)
            .map(|i| {
                let mut c = mapped_on(&base, &format!("d{i}"), 172.0 + (i % 4) as f64, &format!("{}A", 1 + i % 12), edm);
                c.track.artist = format!("Artist {i}");
                c
            })
            .collect();
        for (prompt, min) in [("drum and bass 15 min", 15.0), ("drum and bass 30 min", 30.0)] {
            let it = intent::parse(prompt, &[]);
            for seed in 1..6 {
                let p = plan(&it, &lib, &Options { seed, exclude: vec![], curation: None, keylock: true, whole: false, recent: vec![] })
                    .unwrap();
                let got = p.est_total_sec / 60.0;
                assert!((got - min).abs() <= 0.12 * min, "{prompt} seed {seed}: {got:.1} min from {} tracks", p.tracks.len());
            }
        }
    }

    #[test]
    fn nobody_sings_over_an_empty_bed() {
        let base = library().remove(0);
        let song: &[(&str, usize)] =
            &[("intro", 16), ("build", 16), ("drop", 32), ("break", 16), ("build", 16), ("drop", 32), ("outro", 16)];
        let (mut x, mut y) = (mapped_on(&base, "x", 128.0, "8A", song), mapped_on(&base, "y", 128.0, "8A", song));
        for c in [&mut x, &mut y] {
            c.vocals = Some(vec![0.9; c.analysis.bars as usize]);
            c.analysis.bar_bass.fill(0.9);
            c.analysis.bar_energy.fill(0.8);
        }
        let it = intent::parse("house party", &[]);
        let place = |x: &Candidate| {
            let w = make_works(&it, &[(x, 1.0), (&y, 1.0)], None);
            let mv = place_move(TransitionKind::AcapellaBuild, &w[0], &w[1], 0, 0, 1.0, &it, &mut Rng::new(1)).unwrap();
            let q = quality(&mv, &w[0], &w[1], 0, 1.0);
            (mv, q)
        };
        let (mv, full) = place(&x);
        // The bed stops for two bars in the middle: the move goes elsewhere.
        let stop = mv.trans.enter_at + 6;
        for b in stop..stop + 2 {
            x.analysis.bar_bass[b as usize] = 0.0;
            x.analysis.bar_energy[b as usize] = 0.3;
        }
        let (moved, _) = place(&x);
        assert_eq!(bare(&x.analysis, moved.trans.enter_at, moved.out_bar), 0, "{:?}", moved.trans);
        // Nowhere to go: any other move is better.
        x.analysis.bar_bass.fill(0.0);
        x.analysis.bar_energy.fill(0.3);
        assert!(place(&x).1 < full - 0.8);
    }

    #[test]
    fn songs_at_one_tempo_move_together() {
        // Songs 0-6 mix, each best into the next; so do 7-9, at another tempo.
        let n = 10;
        let slow = |t: usize| t >= 7;
        let pairs = || (0..n * n).map(|k| (k / n, k % n));
        let flow = Flow {
            n,
            fit: vec![1.0; n],
            energy: vec![0.5; n],
            edge: pairs().map(|(a, b)| if b == a + 1 { 0.5 } else { 0.0 }).collect(),
            jump: pairs().map(|(a, b)| slow(a) != slow(b)).collect(),
            opened: vec![0.0; n],
            closed: vec![0.0; n],
            artist: vec![String::new(); n],
            arc: "steady".into(),
            strict: 1.0,
        };
        // One by one, each of the three costs a jump on its way out of the middle.
        let mut seq = vec![0, 1, 2, 7, 8, 9, 3, 4, 5, 6];
        flow.improve(&mut seq, false);
        assert_eq!(seq.windows(2).filter(|w| slow(w[0]) != slow(w[1])).count(), 1, "{seq:?}");
    }

    #[test]
    fn a_switch_up_rides_a_build_across_tempos_onto_both_drops() {
        let base = library().remove(0);
        let song: &[(&str, usize)] = &[("intro", 16), ("build", 8), ("drop", 32), ("break", 8), ("build", 8), ("drop", 32), ("outro", 8)];
        let place = |from: f64, to: f64, prompt: &str| {
            let (x, y) = (mapped_on(&base, "x", from, "8A", song), mapped_on(&base, "y", to, "8A", song));
            let it = intent::parse(prompt, &[]);
            let pool: Vec<(&Candidate, f64)> = vec![(&x, 1.0), (&y, 1.0)];
            let w = make_works(&it, &pool, None);
            place_move(TransitionKind::SwitchUp, &w[0], &w[1], 0, 0, 1.0, &it, &mut Rng::new(1))
        };
        // Up, down, and down to half of the next one's tempo.
        for (from, to) in [(140.0, 174.0), (174.0, 140.0), (100.0, 174.0), (128.0, 174.0)] {
            let mv = place(from, to, "wild drum and bass").unwrap_or_else(|| panic!("{from} to {to}"));
            assert!([24, 72].contains(&mv.out_bar), "leaves where its own drop would land: {}", mv.out_bar);
            assert_eq!(mv.in_bar, 24);
            assert_eq!((mv.trans.enter_at, mv.trans.from_bar + mv.trans.len), (mv.out_bar, mv.out_bar));
        }
        // Its ride starts wherever 8 bars before the drop is: that's no fault.
        let odd: &[(&str, usize)] = &[("intro", 16), ("build", 14), ("drop", 32), ("break", 8), ("outro", 8)];
        let (x, y) = (mapped_on(&base, "x", 140.0, "8A", odd), mapped_on(&base, "y", 174.0, "8A", song));
        let it = intent::parse("wild drum and bass", &[]);
        let w = make_works(&it, &[(&x, 1.0), (&y, 1.0)], None);
        let at = |k| place_move(k, &w[0], &w[1], 0, 0, 1.0, &it, &mut Rng::new(1)).unwrap();
        let (ride, cut) = (at(TransitionKind::SwitchUp), at(TransitionKind::Slam));
        assert_eq!((ride.out_bar, cut.out_bar), (30, 30));
        assert!(quality(&ride, &w[0], &w[1], 0, 1.0) >= quality(&cut, &w[0], &w[1], 0, 1.0) - 1e-9);
        // 122 to 174 is 7 semitones either way: a cut, not a ride.
        assert!(place(122.0, 174.0, "wild drum and bass").is_none());
        assert!(!TransitionKind::SwitchUp.beatmatched(), "the incoming plays at its own tempo");
    }

    #[test]
    fn a_calm_set_leaves_songs_gently() {
        // Two hip hop songs too far apart to beatmatch: a party cuts, slams
        // and spins back; a chill evening echoes out.
        let base = library().into_iter().find(|c| c.track.artist == "Seedhe Maut").unwrap();
        let song: &[(&str, usize)] = &[("intro", 8), ("groove", 32), ("break", 8), ("groove", 32), ("outro", 8)];
        let (x, y) = (mapped_on(&base, "x", 90.0, "8A", song), mapped_on(&base, "y", 140.0, "8A", song));
        let hist = History { used: HashMap::new(), prev: None };
        let hard = |w: &[(TransitionKind, f64)]| {
            w.iter()
                .filter(|(k, _)| {
                    matches!(
                        k,
                        TransitionKind::Slam
                            | TransitionKind::Backspin
                            | TransitionKind::Rewind
                            | TransitionKind::TapeStop
                            | TransitionKind::LoopRoll
                    )
                })
                .map(|x| x.1)
                .sum::<f64>()
        };
        let echo = |w: &[(TransitionKind, f64)]| w.iter().filter(|x| x.0 == TransitionKind::EchoOut).map(|x| x.1).sum::<f64>();
        for (prompt, calm) in [("chill hip hop sunday evening", true), ("hip hop party", false)] {
            let it = intent::parse(prompt, &[]);
            let pool: Vec<(&Candidate, f64)> = vec![(&x, 1.0), (&y, 1.0)];
            let w = make_works(&it, &pool, None);
            let ws = transition_weights(&w[0], &w[1], false, false, &hist, &it);
            if calm {
                assert!(hard(&ws) < 0.5 * echo(&ws), "{prompt}: {ws:?}");
            } else {
                assert!(hard(&ws) > echo(&ws), "{prompt}: {ws:?}");
            }
        }
    }

    fn dnb_keyed() -> Vec<Candidate> {
        let mut lib: Vec<Candidate> = library().into_iter().filter(|c| c.track.genre_tag == "Drum & Bass").collect();
        for c in lib.iter_mut() {
            relabel(c, "8A");
            c.analysis.key_conf = 0.9;
        }
        lib
    }

    #[test]
    fn blends_land_the_incoming_drop_on_the_hand_off() {
        let lib = library();
        let it = intent::parse("smooth rolling drum and bass 40 min", &[]);
        let mut seen = 0;
        for seed in 0..6 {
            let p =
                plan(&it, &lib, &Options { seed, exclude: vec![], curation: None, keylock: true, whole: false, recent: vec![] }).unwrap();
            for t in &p.tracks[1..] {
                let tr = &t.trans;
                if !matches!(tr.kind, TransitionKind::Blend | TransitionKind::BassSwap | TransitionKind::Filter) {
                    continue;
                }
                let a = &lib.iter().find(|c| c.track.id == t.id).unwrap().analysis;
                let Some(d) = a.drops.iter().find(|d| **d >= a.start_bar + tr.len && **d - tr.len <= a.start_bar + 32) else { continue };
                seen += 1;
                assert_eq!(t.in_bar + tr.len, *d, "{}: its drop should hit as the outgoing leaves: {tr:?}", t.title);
                if tr.kind == TransitionKind::BassSwap {
                    assert_eq!(tr.swap_at, Some(tr.from_bar + tr.len), "the bass swaps on that drop");
                }
            }
        }
        assert!(seen > 0, "no blends to check");
    }

    #[test]
    fn one_move_at_a_time() {
        // A move may not start before the one into the outgoing has finished.
        let lib = library();
        for prompt in ["hedex style rapid fire dnb, double drops 20 min", "crazy dnb mashups 30 min", "smooth house and dnb 40 min"] {
            let it = intent::parse(prompt, &[]);
            for seed in 0..6 {
                let p = plan(&it, &lib, &Options { seed, exclude: vec![], curation: None, keylock: true, whole: false, recent: vec![] })
                    .unwrap();
                for i in 2..p.tracks.len() {
                    let (prev, t) = (&p.tracks[i - 1], &p.tracks[i].trans);
                    let busy_until = prev.in_bar + (prev.trans.from_bar + prev.trans.len).saturating_sub(prev.trans.enter_at);
                    assert!(
                        t.from_bar >= busy_until,
                        "{prompt} #{seed}: {} starts at {} while the move into {} runs to {busy_until}",
                        p.tracks[i].title,
                        t.from_bar,
                        prev.title
                    );
                }
            }
        }
    }

    #[test]
    fn double_drops_carry_a_voice() {
        // Instrumental drops, a sung break: every double drop needs a voice on
        // top, so a sung hook from elsewhere loops over some of them (every
        // one had it once, and no double drop was just the two songs).
        let lib: Vec<Candidate> = dnb_keyed()
            .into_iter()
            .map(|mut c| {
                c.vocals = Some((0..c.analysis.bars).map(|b| if (56..72).contains(&b) { 0.9 } else { 0.0 }).collect());
                c
            })
            .collect();
        let it = intent::parse("hedex style rapid fire dnb, double drops 20 min", &[]);
        let (mut dd, mut voiced) = (0, 0);
        for seed in 0..8 {
            let p =
                plan(&it, &lib, &Options { seed, exclude: vec![], curation: None, keylock: true, whole: false, recent: vec![] }).unwrap();
            for i in 1..p.tracks.len() {
                let t = &p.tracks[i];
                if t.trans.kind != TransitionKind::DoubleDrop {
                    continue;
                }
                dd += 1;
                let drop = t.trans.swap_at.unwrap();
                let host = &p.tracks[i - 1];
                let Some(l) = host.layers.iter().find(|l| l.over_mix && l.part == crate::layers::LayerPart::Vocal) else { continue };
                voiced += 1;
                assert_eq!(l.from_bar, drop, "the hook comes in with both drops");
                assert!(l.id != host.id && l.id != t.id, "from a third track");
            }
        }
        assert!(voiced > 0 && voiced < dd, "{voiced} of {dd} double drops have a voice");
    }

    #[test]
    fn a_one_genre_set_keeps_one_tempo() {
        // The curator scatters slower songs through a DnB set: they stay out,
        // or make one block when the length asked for needs them.
        let mut lib = dnb_keyed();
        for k in 0..lib.len() {
            let mut c = lib[k].clone();
            c.track.id = format!("more{k}");
            c.track.title = format!("More {k}");
            lib.push(c);
        }
        for k in [0usize, 2, 4] {
            let mut c = lib[k].clone();
            c.track.id = format!("slow{k}");
            c.track.title = format!("Slow {k}");
            let r = c.analysis.bpm / 138.0;
            c.analysis.bpm = 138.0;
            c.analysis.beat *= r;
            c.analysis.duration *= r;
            lib.push(c);
        }
        let ids: Vec<String> = lib.iter().map(|c| c.track.id.clone()).collect();
        let (slow, fast): (Vec<_>, Vec<_>) = ids.into_iter().partition(|i| i.starts_with("slow"));
        let mut order = fast.clone();
        for (k, id) in slow.iter().enumerate() {
            order.insert(2 * k + 1, id.clone());
        }
        let cur = crate::llm::Curation { scores: order.iter().map(|i| (i.clone(), 9.0)).collect(), order, ..Default::default() };
        let away = |prompt: &str| -> Vec<bool> {
            let opts = Options { seed: 1, exclude: vec![], curation: Some(cur.clone()), keylock: true, whole: false, recent: vec![] };
            let p = plan(&intent::parse(prompt, &[]), &lib, &opts).unwrap();
            p.tracks.iter().map(|t| t.bpm < 150.0).collect()
        };
        let open = away("crazy dnb set");
        assert!(open.len() >= 6 && open.iter().all(|x| !x), "{open:?}");
        let long = away("crazy dnb set 60 min");
        assert_eq!(long.iter().filter(|x| **x).count(), 3, "{long:?}");
        assert!(long.windows(2).filter(|w| w[0] != w[1]).count() <= 2, "one detour: {long:?}");
        assert!(away("dnb set with tempo changes").iter().any(|x| *x), "asked for tempo changes");
    }

    #[test]
    #[cfg(unix)]
    fn liner_notes_only_say_what_plays() {
        let lib = dnb_keyed();
        let opts = Options { seed: 1, exclude: vec![], curation: None, keylock: true, whole: false, recent: vec![] };
        let p = plan(&intent::parse("dnb set 15 min", &[]), &lib, &opts).unwrap();
        let (a, far) = (&p.tracks[0].title, &p.tracks[p.tracks.len() - 1].title);
        assert!(!p.tracks[0].layers.iter().chain(&p.tracks[1].layers).any(|l| &l.title == far));
        let cfg = crate::llm::tests::fake_claude(&format!(
            r#"{{"title": "Good Night", "vibe": "Starts at 97 BPM", "moments": [{{"n": 1, "note": "{a} opens the night"}}, {{"n": 1, "note": "{far} loops over it"}}, {{"n": 2, "note": "Up to 300 BPM"}}]}}"#
        ));
        let n = crate::llm::liner_notes(&cfg, &p).unwrap();
        assert_eq!(n.moments, vec![(0, format!("{a} opens the night"))], "the false ones are left out");
        assert_eq!(n.vibe, None);
    }

    #[test]
    fn pull_ups_replay_a_big_drop_in_its_own_bars() {
        let lib = dnb_keyed();
        let it = intent::parse("dnb pull ups 20 min", &[]);
        let mut seen = 0;
        for seed in 0..6 {
            let p =
                plan(&it, &lib, &Options { seed, exclude: vec![], curation: None, keylock: true, whole: false, recent: vec![] }).unwrap();
            let mut pulled: Vec<usize> = vec![];
            for (i, t) in p.tracks.iter().enumerate() {
                for (at, back) in t.fx.iter().filter_map(pull_up_of) {
                    let c = lib.iter().find(|c| c.track.id == t.id).unwrap();
                    assert!(c.analysis.drops.contains(&back), "it plays again from a drop");
                    assert_eq!(at, back + 8, "after 8 bars of it");
                    let (lo, hi) = crate::layers::solo_range(&p.tracks, i);
                    assert!(back > lo && at + 2 <= hi, "inside the track's own bars: {back}-{at} of {lo}-{hi}");
                    assert!(t.layers.iter().all(|l| l.to_bar <= back || l.from_bar > at), "no loop over the pulled bars");
                    assert!(t
                        .fx
                        .iter()
                        .all(|c| pull_up_of(c).is_some() || c.bar + c.beats / 4.0 <= at as f64 - 0.5 || c.bar >= (at + 1) as f64));
                    // Its seconds count: the drop again plus a bar of rewind.
                    let end = p.tracks.get(i + 1).map(|n| n.trans.enter_at).unwrap_or(t.out_bar);
                    let plain = c.analysis.secs(t.in_bar, end) / t.rate;
                    assert!(t.est_sec > plain + c.analysis.secs(back, at + 1) / t.rate - 0.2, "pull-up time not counted");
                    pulled.push(i);
                    seen += 1;
                }
            }
            assert!(pulled.windows(2).all(|w| w[1] - w[0] >= 3), "pull-ups on neighbours: {pulled:?}");
            assert!(!pulled.contains(&0), "the opener isn't pulled up");
        }
        assert!(seen > 0, "asked for pull-ups, got none");
        for prompt in ["chill liquid dnb 20 min", "smooth dnb 20 min"] {
            let calm = intent::parse(prompt, &[]);
            let p = plan(&calm, &lib, &Options { seed: 1, exclude: vec![], curation: None, keylock: true, whole: false, recent: vec![] })
                .unwrap();
            assert!(p.tracks.iter().flat_map(|t| &t.fx).all(|c| pull_up_of(c).is_none()), "{prompt} got a pull-up");
        }
    }

    #[test]
    fn triple_drops_join_a_double_drop_a_phrase_in() {
        // A third track's lead joins the double drop after its first phrase,
        // for one phrase, unshifted; a calm set never gets one.
        let lib = dnb_keyed();
        let it = intent::parse("dnb triple drops 20 min", &[]);
        let (mut dd, mut triples) = (0, 0);
        for seed in 0..8 {
            let p =
                plan(&it, &lib, &Options { seed, exclude: vec![], curation: None, keylock: true, whole: false, recent: vec![] }).unwrap();
            for i in 1..p.tracks.len() {
                let t = &p.tracks[i];
                let host = &p.tracks[i - 1];
                for l in host.layers.iter().filter(|l| l.part == crate::layers::LayerPart::Drop) {
                    assert_eq!(t.trans.kind, TransitionKind::DoubleDrop, "a triple drop rides a double drop");
                    assert_eq!(Some(l.from_bar), t.trans.swap_at.map(|d| d + 8), "the double drop is heard first");
                    assert_eq!(l.key_shift, 0, "a third lead isn't bent into key");
                    assert!(l.to_bar - l.from_bar <= 8 && l.over_mix, "one phrase, then it leaves");
                    assert!(l.id != host.id && l.id != t.id, "from a third track");
                    assert_eq!(l.beat_ratio, 1.0, "a drop doesn't go half-time");
                    triples += 1;
                }
                dd += (t.trans.kind == TransitionKind::DoubleDrop) as usize;
            }
        }
        assert!(triples > 0 && dd > 0, "no triple drops in {dd} double drops");
        let mut calm = it.clone();
        (calm.chaos, calm.prompt) = (0.3, "dnb 20 min".into());
        for seed in 0..4 {
            let p =
                plan(&calm, &lib, &Options { seed, exclude: vec![], curation: None, keylock: true, whole: false, recent: vec![] }).unwrap();
            assert!(
                p.tracks.iter().flat_map(|t| &t.layers).all(|l| l.part != crate::layers::LayerPart::Drop),
                "a calm set got a triple drop"
            );
        }
    }

    #[test]
    fn layer_tempo_and_key_fits() {
        use crate::layers::{fit_tempo, LayerPart};
        assert!(fit_tempo(172.0, 174.0, LayerPart::Riff).is_some());
        assert!(fit_tempo(128.0, 174.0, LayerPart::Riff).is_none(), "a house riff can't ride DnB");
        let (m, r) = fit_tempo(87.0, 174.0, LayerPart::Vocal).unwrap();
        assert_eq!(m, 2.0, "a hip-hop vocal sits half-time over DnB");
        assert!((r - 1.0).abs() < 1e-9);
        assert!(fit_tempo(87.0, 174.0, LayerPart::Riff).is_none(), "riffs don't go half-time");
    }

    #[test]
    fn layers_ride_solo_bars_and_recur_without_neighbours() {
        let lib = dnb_keyed();
        let opts = Options { seed: 3, exclude: vec![], curation: None, keylock: true, whole: false, recent: vec![] };
        let mut it = intent::parse("crazy dnb mashup 20 min", &[]);
        it.chaos = 0.9;
        it.mashups = 0.9;
        // A wild set flips one bassline by itself at most (the engine cuts it
        // up like a bootleg), a calm one only when asked.
        let riffs = |p: &SetPlan| p.tracks.iter().flat_map(|t| &t.layers).filter(|l| l.part == crate::layers::LayerPart::Riff).count();
        let mut flipped = 0;
        for seed in 1..8 {
            let unasked =
                plan(&it, &lib, &Options { seed, exclude: vec![], curation: None, keylock: true, whole: false, recent: vec![] }).unwrap();
            assert!(riffs(&unasked) <= 1, "unasked-for basslines: one a set, got {}", riffs(&unasked));
            let mut boot = it.clone();
            boot.prompt = "crazy dnb basslines 20 min".into();
            let asked =
                plan(&boot, &lib, &Options { seed, exclude: vec![], curation: None, keylock: true, whole: false, recent: vec![] }).unwrap();
            flipped += riffs(&asked);
        }
        assert!(flipped > 0, "asked for basslines, a set should have one now and then");
        let mut calm = it.clone();
        (calm.chaos, calm.prompt) = (0.3, "dnb mashup 20 min".into());
        assert_eq!(riffs(&plan(&calm, &lib, &opts).unwrap()), 0, "a calm set's basslines only when asked for");
        it.prompt = "crazy dnb bassline mashup 20 min".into();
        let p =
            plan(&it, &lib, &Options { seed: 3, exclude: vec![], curation: None, keylock: true, whole: false, recent: vec![] }).unwrap();
        let total: usize = p.tracks.iter().map(|t| t.layers.len()).sum();
        assert!(total >= 1, "a chaotic mashup set should layer something: {:?}", p.notes);
        let mut uses: std::collections::HashMap<&str, Vec<usize>> = Default::default();
        for (i, t) in p.tracks.iter().enumerate() {
            let (lo, hi) = crate::layers::solo_range(&p.tracks, i);
            for l in t.layers.iter().filter(|l| !l.over_mix) {
                assert_ne!(l.id, t.id, "a track never layers over itself");
                assert!(l.from_bar >= lo && l.to_bar <= hi, "layer {}-{} outside solo bars {lo}-{hi} of {}", l.from_bar, l.to_bar, t.title);
                assert!(l.to_bar > l.from_bar && l.src_bars == if l.part == crate::layers::LayerPart::Vocal { 4 } else { 8 });
                uses.entry(l.id.as_str()).or_default().push(i);
            }
        }
        for (src, hosts) in uses {
            assert!(hosts.len() <= 2, "{src} layered {} times", hosts.len());
            for w in hosts.windows(2) {
                assert!(w[1] >= w[0] + 2, "{src} on neighbouring tracks {w:?}");
            }
        }
    }

    #[test]
    fn voices_land_on_drops_as_they_were_sung() {
        // Sung in the breakdown, instrumental drops: a voice has room on them.
        let base = library().remove(0);
        let plan_of: &[(&str, usize)] =
            &[("intro", 16), ("build", 8), ("drop", 32), ("break", 16), ("build", 8), ("drop", 32), ("outro", 16)];
        let lib: Vec<Candidate> = (0..16)
            .map(|i| {
                let mut c = mapped_on(&base, &format!("song {i}"), 174.0, "8A", plan_of);
                c.vocals = Some((0..c.analysis.bars).map(|b| if (56..80).contains(&b) { 0.9 } else { 0.0 }).collect());
                c
            })
            .collect();
        let of = |id: &str| lib.iter().find(|c| c.track.id == id).unwrap();
        let it = intent::parse("dnb vocals 20 min", &[]);
        let (mut landed, mut voices) = (0, 0);
        for seed in 1..12 {
            let p =
                plan(&it, &lib, &Options { seed, exclude: vec![], curation: None, keylock: true, whole: false, recent: vec![] }).unwrap();
            for t in &p.tracks {
                for l in t.layers.iter().filter(|l| !l.over_mix && l.part == crate::layers::LayerPart::Vocal) {
                    voices += 1;
                    if !l.sung {
                        continue;
                    }
                    landed += 1;
                    let h = of(&t.id);
                    assert!(h.analysis.drops.contains(&l.from_bar), "{} is no drop of {}", l.from_bar, t.title);
                    assert!(vox(h, l.from_bar, l.to_bar) < 0.3, "two singers over {}'s drop", t.title);
                }
            }
        }
        assert!(landed > 0, "none of {voices} voices landed on a drop");
    }

    #[test]
    fn ai_layer_requests_are_used_even_from_outside_the_set() {
        let lib = dnb_keyed();
        let it = intent::parse("dnb set 8 min", &[]);
        let id = |t: &str| lib.iter().find(|c| c.track.title == t).unwrap().track.id.clone();
        let order = vec![id("Liquid Sky"), id("Watercolour"), id("Come Alive")];
        let cur = crate::llm::Curation {
            scores: order.iter().map(|i| (i.clone(), 9.0)).collect(),
            order: order.clone(),
            // Solar is not in the set: a tool loop over two picks.
            layers: vec![crate::layers::AiLayer {
                src: id("Solar"),
                over: vec![order[0].clone(), order[2].clone()],
                part: Some(crate::layers::LayerPart::Riff),
            }],
            ..Default::default()
        };
        let p = plan(&it, &lib, &Options { seed: 1, exclude: vec![], curation: Some(cur), keylock: true, whole: false, recent: vec![] })
            .unwrap();
        assert!(p.tracks.iter().all(|t| t.title != "Solar"));
        let tool: Vec<_> =
            p.tracks.iter().flat_map(|t| t.layers.iter().map(move |l| (t.title.as_str(), l))).filter(|(_, l)| l.title == "Solar").collect();
        assert!(!tool.is_empty(), "the requested tool loop should be layered: {:?}", p.notes);
        assert!(tool.iter().all(|(_, l)| l.part == crate::layers::LayerPart::Riff));
    }

    #[test]
    fn cuts_are_drop_swaps_with_a_build() {
        // Grids too shaky to beatmatch: every move is a cut, the case under test
        // (on mixable pairs the scored moves rightly prefer drop-on-drop blends).
        let lib: Vec<Candidate> = library()
            .into_iter()
            .map(|mut c| {
                c.analysis.grid_conf = 1.5;
                c
            })
            .collect();
        let mut it = intent::parse("hedex style rapid fire dnb 20 min", &[]);
        it.rapid = true;
        let mut cuts = 0;
        for seed in 0..6 {
            let p =
                plan(&it, &lib, &Options { seed, exclude: vec![], curation: None, keylock: true, whole: false, recent: vec![] }).unwrap();
            for i in 1..p.tracks.len() {
                let (prev, t) = (&p.tracks[i - 1], &p.tracks[i]);
                if t.trans.kind.beatmatched() {
                    continue;
                }
                cuts += 1;
                let a = &lib.iter().find(|c| c.track.id == t.id).unwrap().analysis;
                if t.trans.kind == TransitionKind::FakeDrop {
                    // (Only a real drop can follow a fake one: a lift won't do.)
                    assert!(a.drops.contains(&t.in_bar), "{} should come in on a drop", t.title);
                } else if let Some(d) = landings(a, 8).first() {
                    assert_eq!(t.in_bar, *d, "{} should come in on its drop", t.title);
                }
                let build: Vec<_> = prev.fx.iter().filter(|c| c.reason == "Build into the switch").collect();
                assert!(!build.is_empty(), "no build before the cut into {}", t.title);
                for c in build {
                    assert!((c.bar + c.beats / 4.0 - t.trans.from_bar as f64).abs() < 1e-9, "build must end on the cut");
                }
            }
        }
        assert!(cuts > 0, "rapid sets should contain cuts");
    }

    #[test]
    fn a_hand_off_into_a_quiet_build_before_the_drop_is_a_hole() {
        // The set was loud; the incoming idles at 0.3 for 6 bars, then drops.
        let waiting: Vec<f64> = [0.3; 6].into_iter().chain([0.95; 10]).collect();
        assert!(energy_hole(0.9, &waiting) > 0.6, "{}", energy_hole(0.9, &waiting));
        // Landing on the drop: no hole.
        assert_eq!(energy_hole(0.9, &[0.95; 16]), 0.0);
        // Into a real breakdown that stays down: a choice, not a hole.
        assert_eq!(energy_hole(0.9, &[0.3; 16]), 0.0);
        // From a quiet outgoing into a quiet build: nothing to fall from.
        assert_eq!(energy_hole(0.35, &waiting), 0.0);
    }

    #[test]
    fn camelot_rules() {
        assert_eq!(camelot_score("8A", "8A"), 1.0);
        assert_eq!(camelot_score("8A", "8B"), 0.85);
        assert_eq!(camelot_score("8A", "9A"), 0.9);
        assert_eq!(camelot_score("12A", "1A"), 0.9);
        assert_eq!(camelot_score("8A", "3B"), 0.15);
        assert!((fold_ratio(174.0, 87.0) - 1.0).abs() < 1e-12);
    }

    #[test]
    fn a_track_that_switches_tempo_is_matched_at_both_ends() {
        let mut lib = library();
        // Groove (124) becomes a 174 BPM tune from bar 40; its partners sit at one tempo each.
        let g = lib.iter().position(|c| c.track.title == "Groove").unwrap();
        let a = &mut lib[g].analysis;
        let time = a.bar_time(40);
        a.change = Some(crate::analysis::TempoChange { bar: 40, time, beat: 60.0 / 174.0 });
        assert_eq!(a.bpm_over(30, 40), Some(a.bpm));
        assert_eq!(a.bpm_over(39, 41), None);
        assert!((a.secs(38, 42) - (2.0 * 240.0 / a.bpm + 2.0 * 240.0 / 174.0)).abs() < 1e-3);
        let it = intent::parse("crazy drum and bass set", &[]);
        let of = |t: &str| Work {
            c: lib.iter().find(|c| c.track.title == t).unwrap(),
            fit: 1.0,
            energy: 0.8,
            genre: genres::profile("dnb"),
            est_play: 100.0,
            rank: None,
        };
        let (out, inc) = (of("Groove"), of("Solar"));
        let mut matched = 0;
        for seed in 0..12 {
            let t = script(&[&out, &inc], &it, None, true, None, &mut Rng::new(seed));
            let tr = &t[1].trans;
            assert_eq!(t[0].change, out.a().change);
            if tr.kind.beatmatched() {
                matched += 1;
                // Only its 174 part can meet a 174 track, and near its own tempo.
                assert!(tr.from_bar >= 40, "{:?} at bar {}", tr.kind, tr.from_bar);
                assert!((t[1].rate - 1.0).abs() < 0.02, "rate {}", t[1].rate);
                assert!(t[0].ramp.is_none_or(|r| r.from_bar >= 40));
            }
        }
        assert!(matched > 0, "the 174 part should be mixable");
    }
}

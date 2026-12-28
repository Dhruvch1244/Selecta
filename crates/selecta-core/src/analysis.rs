//! Whole-track analysis: tempo, a constant beat grid, downbeats, phrases,
//! drops, key, loudness and a 3-band waveform overview.
//!
//! The target is *DJ-usable*, not MIR-paper accuracy:
//! - One constant grid (bpm + phase), because beatmatching and loop lengths
//!   need a single period; a track that switches tempo for good gets a second
//!   one from there (`TempoChange`). `grid_conf` says how well it fits, so the planner
//!   can refuse to beatmatch a live-drummer track and cut instead.
//! - Bars and phrases counted from the first bar with music in it.
//! - Per-bar energy, which is what finds drops, breakdowns and outros.
//!
//! Ported from the Python prototype, where each heuristic was measured on
//! synthetic tracks with known tempo/offset/structure (numbers in comments).
//! A neural beat tracker replaces the tempo/grid stage in a later PR; the rest
//! keeps working on its output unchanged.

use std::sync::Arc;

use rayon::prelude::*;
use rustfft::{num_complex::Complex32, FftPlanner};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::decode::Pcm;

pub const NFFT: usize = 2048;
pub const HOP: usize = 512;
const BINS: usize = NFFT / 2 + 1;
/// Spectral flux fires when an attack *enters* the 93 ms window, i.e. before
/// the frame centre. Measured on synthetic tracks with known offsets: a
/// consistent -36..-42 ms, corrected so cue points land on the transient.
const ONSET_LAG: f64 = 0.039;
/// Bump when analysis output changes; stored tracks with an older version are re-analysed.
/// 2: peak-aware gain (`peak_db`), soft genre tempo prior.
/// 7: tempo corrected by the kicks (`refine_tempo_by_kicks`).
/// 11: section kinds, per-bar bass and drums, bar line checked against the snare.
/// 15: the notes heard in every four bars, and what the song sounds like.
pub const ANALYSIS_VERSION: u32 = 15;
/// The oldest results that still mean the same, if a little less exact: used until the
/// song has been read again. Raise it with the version only when an old field would mislead.
pub const ANALYSIS_USABLE: u32 = 13;

/// Loudness every track's loud parts are brought to (LUFS, short-term 3 s,
/// 90th percentile). Measured on the real library: lossy files overshoot
/// 0 dBFS, so the old peak-capped RMS gain left drops 11 dB apart.
pub const TARGET_LUFS: f64 = -10.0;
/// How far a boost may push a track's sample peak past 0 dBFS; the master's
/// lookahead limiter takes the rest cleanly.
const BOOST_PEAK_CEIL_DB: f64 = 3.0;

#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Section {
    pub start: u32,
    pub end: u32,
    /// Mean energy 0..1, relative to the track's own loud parts.
    pub energy: f32,
    /// What this part of the song is.
    #[serde(default)]
    pub kind: SectionKind,
}

/// What a part of a song does, from its bass, drums and energy.
#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum SectionKind {
    Intro,
    /// Beat and bass running, no drop: verses, hooks, a house groove.
    #[default]
    Groove,
    /// Tension before a drop: the bass is held back or the energy climbs.
    Build,
    Drop,
    /// The beat is gone or thin.
    Break,
    Outro,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug, Default, PartialEq)]
#[ts(export)]
pub struct WaveOverview {
    pub low: Vec<u8>,
    pub mid: Vec<u8>,
    pub high: Vec<u8>,
    pub peak: Vec<u8>,
}

/// Where a track switches tempo for good ("ALL THE TIME": 138 -> 174 BPM), or
/// keeps its tempo and starts its beat again somewhere else ("Scrap Attack":
/// half a beat off after the breakdown).
#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TempoChange {
    /// First bar at the new tempo, and the time of its downbeat.
    pub bar: u32,
    pub time: f64,
    /// Seconds per beat from there on.
    pub beat: f64,
}

#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Analysis {
    pub version: u32,
    pub duration: f64,
    pub bpm: f64,
    /// Seconds per beat at the original tempo.
    pub beat: f64,
    pub first_beat: f64,
    /// Time of bar 0's downbeat (earliest one at or after 0 s).
    pub downbeat0: f64,
    /// Mean onset strength on the grid / mean overall. ~1 = no grid, >2 = trustworthy.
    pub grid_conf: f64,
    pub key: String,
    pub camelot: String,
    pub key_conf: f64,
    pub bars: u32,
    pub start_bar: u32,
    pub sections: Vec<Section>,
    pub drops: Vec<u32>,
    pub breaks: Vec<u32>,
    pub outro_bar: u32,
    pub bar_energy: Vec<f32>,
    /// How much bass each bar has, 0..1 of the track's own full level.
    #[serde(default)]
    pub bar_bass: Vec<f32>,
    /// How hard the kick and snare hit in each bar, 0..1 of the track's own full level.
    #[serde(default)]
    pub bar_drums: Vec<f32>,
    /// Playback gain bringing the loud parts to `TARGET_LUFS`.
    pub gain_db: f64,
    /// Short-term (3 s) BS.1770 loudness of the track's loud parts (90th percentile), LUFS.
    #[serde(default)]
    pub loudness: f64,
    /// Sample peak of the decoded audio, dBFS.
    pub peak_db: f64,
    pub centroid: f64,
    pub onset_rate: f64,
    pub wave: WaveOverview,
    /// `bpm`, `beat` and `downbeat0` hold until here (None: one tempo throughout).
    #[serde(default)]
    pub change: Option<TempoChange>,
    /// How strongly the twelve notes (from C) sound in every `NOTE_BARS` bars, 0..255
    /// (see `harmony.rs`). Empty in results from before version 15.
    #[serde(default)]
    #[ts(skip)]
    pub notes: Vec<[u8; 12]>,
    /// What its loud parts sound like: the level of `TONE` bands from low to high, dB
    /// around their mean.
    #[serde(default)]
    #[ts(skip)]
    pub tone: Vec<f32>,
}

/// Bars to an entry of `Analysis::notes`.
pub const NOTE_BARS: u32 = 4;
const TONE: usize = 8;

impl Analysis {
    /// Track time of a bar line.
    pub fn bar_time(&self, bar: u32) -> f64 {
        match self.change {
            Some(c) if bar >= c.bar => c.time + (bar - c.bar) as f64 * 4.0 * c.beat,
            c => (self.downbeat0 + bar as f64 * 4.0 * self.beat).min(c.map_or(f64::MAX, |c| c.time)),
        }
    }
    /// Tempo at a bar.
    pub fn bpm_at(&self, bar: u32) -> f64 {
        self.change.filter(|c| bar >= c.bar).map_or(self.bpm, |c| 60.0 / c.beat)
    }
    /// The one tempo bars [lo, hi] hold, or None when the track switches in between.
    pub fn bpm_over(&self, lo: u32, hi: u32) -> Option<f64> {
        self.change.is_none_or(|c| hi <= c.bar || lo >= c.bar).then(|| self.bpm_at(lo))
    }
    /// Seconds from one bar line to another, at the original speed.
    pub fn secs(&self, from: u32, to: u32) -> f64 {
        (self.bar_time(to) - self.bar_time(from)).max(0.0)
    }
    /// The same song counted twice as fast: every bar becomes two. (See `genres::counted_at_half`;
    /// a song that switches tempo is left alone, as only one of its halves may be miscounted.)
    pub fn in_full_time(mut self) -> Self {
        if self.change.is_some_and(|c| (c.beat / self.beat - 1.0).abs() > 0.01) {
            return self;
        }
        let twice = |v: &mut Vec<f32>| *v = v.iter().flat_map(|x| [*x, *x]).collect();
        self.bpm *= 2.0;
        self.beat /= 2.0;
        self.bars *= 2;
        self.start_bar *= 2;
        self.outro_bar *= 2;
        self.drops.iter_mut().chain(&mut self.breaks).for_each(|b| *b *= 2);
        for s in &mut self.sections {
            s.start *= 2;
            s.end *= 2;
        }
        twice(&mut self.bar_energy);
        twice(&mut self.bar_bass);
        twice(&mut self.bar_drums);
        self.notes = self.notes.iter().flat_map(|x| [*x, *x]).collect();
        if let Some(c) = &mut self.change {
            c.bar *= 2;
            c.beat /= 2.0;
        }
        self
    }
    /// Tempo the track ends on.
    pub fn exit_bpm(&self) -> f64 {
        self.change.map_or(self.bpm, |c| 60.0 / c.beat)
    }
}

struct Spectrum {
    /// Row-major frames x BINS magnitudes.
    mag: Vec<f32>,
    frames: usize,
    rate: f64,
}

impl Spectrum {
    fn row(&self, f: usize) -> &[f32] {
        &self.mag[f * BINS..(f + 1) * BINS]
    }
    fn fps(&self) -> f64 {
        self.rate / HOP as f64
    }
    fn bin_of(&self, hz: f64) -> usize {
        ((hz * NFFT as f64 / self.rate) as usize).min(BINS - 1)
    }
}

/// Gain that brings the loud parts to `TARGET_LUFS`, boosting no further than
/// a peak of `BOOST_PEAK_CEIL_DB`.
pub fn norm_gain(loudness: f64, peak_db: f64) -> f64 {
    let want = TARGET_LUFS - loudness;
    // Cutting is always fine; only a boost is limited by the peak.
    if want <= 0.0 {
        want.max(-15.0)
    } else {
        want.min((BOOST_PEAK_CEIL_DB - peak_db).max(0.0)).min(15.0)
    }
}

/// Sub-bass level (< ~150 Hz, dB) over each beat starting at `beats_t`.
///
/// Only frames whose whole window lies inside the beat count: a centred
/// 2048-point frame near the end of a silent beat already hears ~40 ms of the
/// next one, and averaged in power that leak read as a >= 10 dB jump, so a
/// drop's slam was found a beat early (and bar lines were "corrected" a beat
/// short of the real downbeat).
///
/// `frac` < 1 measures only the beat's first part: where a hit *lands*. A
/// bass that comes in an eighth early (a common DnB push into the drop)
/// fills the end of the previous beat, which the full-beat level counts.
fn sub_db_per_beat(sp: &Spectrum, beats_t: &[f64], beat: f64, frac: f64) -> Vec<f64> {
    let fps = sp.fps();
    let half = (NFFT / 2) as f64 / sp.rate;
    let margin = half.min(0.3 * beat);
    // The sub itself, 20-100 Hz: up to 150 Hz caught a build's riser and
    // kick punch on the beat before the drop.
    let (lo_bin, hi_bin) = (sp.bin_of(20.0).max(1), sp.bin_of(100.0) + 1);
    beats_t
        .iter()
        .map(|t| {
            let a = (((t + margin) * fps).ceil() as usize).min(sp.frames.saturating_sub(1));
            let end = if frac < 1.0 { t + frac * beat } else { t + beat - margin };
            let b = ((end * fps).floor() as usize + 1).clamp(a + 1, sp.frames.max(a + 1));
            let e: f64 = (a..b.min(sp.frames))
                .map(|f| sp.row(f)[lo_bin..hi_bin.max(lo_bin + 1)].iter().map(|v| (*v as f64).powi(2)).sum::<f64>())
                .sum();
            10.0 * (e / (b - a).max(1) as f64 + 1e-12).log10()
        })
        .collect()
}

/// Sub-bass per beat: over the whole beat, and over its first half (where a hit lands).
struct Bass {
    sub: Vec<f64>,
    head: Vec<f64>,
}

/// Power mean of dB values, in dB.
fn pmean_db(v: &[f64]) -> f64 {
    10.0 * (v.iter().map(|d| 10f64.powf(d / 10.0)).sum::<f64>() / v.len().max(1) as f64 + 1e-12).log10()
}

/// How hard the bass returns at beat `i`: the next 2 bars' sub level over
/// the median of the 2 bars before, when the sub also jumps >= 10 dB on
/// that very beat (a pickup or a rhythmic bassline doesn't count).
fn slam_at(b: &Bass, full: f64, i: i64) -> f64 {
    let (sub, head) = (&b.sub, &b.head);
    if i < 8 || i as usize + 8 > sub.len() {
        return 0.0;
    }
    let i = i as usize;
    // ...and it reaches the track's full bass level: a riser or snare roll
    // coming out of a silent break jumps too, but stays well below it.
    if head[i] - head[i - 1] < 10.0 || head[i] < full - 8.0 || pmean_db(&sub[i..i + 8]) < full - 6.0 {
        return 0.0;
    }
    let mut pre = sub[i - 8..i].to_vec();
    pre.sort_by(|a, b| a.total_cmp(b));
    pmean_db(&sub[i..i + 8]) - 0.5 * (pre[3] + pre[4])
}

/// Drops placed where the sub-bass actually slams back in, to the beat.
/// Each energy drop moves to the hardest slam within 8 bars before to 4
/// after it (full-band energy put DnB drops 4-8 bars late: the build is as
/// loud as the drop); clear slams the energy curve missed are added. Also
/// returns, per beat of the bar (0..4), how strongly the slams land there:
/// they should land on the one, so a consistent other beat means the bar
/// line is off by that much.
fn refine_drops(drops: &[u32], bass: &Bass, first_beat: i64, energy: &[f32], start_bar: usize) -> (Vec<u32>, [f64; 4]) {
    let (sub, head) = (&bass.sub, &bass.head);
    let nb = energy.len();
    let mut votes = [0f64; 4];
    let full = {
        let mut v = sub.to_vec();
        v.sort_by(|a, b| a.total_cmp(b));
        v.get(v.len() * 4 / 5).copied().unwrap_or(0.0)
    };
    let loud = |b: usize| {
        let e = &energy[b.min(nb)..(b + 8).min(nb)];
        !e.is_empty() && e.iter().sum::<f32>() / e.len() as f32 >= 0.55
    };
    // A slam at beat `i` -> (bar, beat within bar); a slam a beat before the
    // line counts as that bar's (an early bar line), as does one up to 2 after.
    let place = |i: i64| -> (i64, usize) {
        let k = (i - first_beat).rem_euclid(4) as usize;
        let bar = (i - first_beat).div_euclid(4) + if k == 3 { 1 } else { 0 };
        (bar, k)
    };
    // The bass jump into beat `i` (dB), when it lands at full level.
    let jump = |i: i64| -> f64 {
        if i < 1 || i as usize + 1 >= sub.len() || head[i as usize] < full - 8.0 {
            return 0.0;
        }
        head[i as usize] - head[i as usize - 1]
    };
    let mut out: Vec<u32> = vec![];
    let mut unconfirmed: Vec<u32> = vec![];
    let mut hard = 0;
    for &d in drops {
        let lo = first_beat + 4 * (d as i64 - 8).max(start_bar as i64);
        let hi = first_beat + 4 * (d as i64 + 4);
        let best = (lo..=hi).map(|i| (i, slam_at(bass, full, i))).filter(|(_, s)| *s >= 12.0).max_by(|a, b| a.1.total_cmp(&b.1));
        match best {
            Some((i, sc)) => {
                let (bar, k) = place(i);
                votes[k] += sc;
                hard += 1;
                out.push(bar.max(0) as u32);
            }
            None => {
                // No break before it (an intro with a bassline drops softer):
                // the biggest one-beat bass jump around it, else keep it as
                // the energy curve put it, unless the track has real slams.
                let lo = first_beat + 4 * (d as i64 - 2).max(start_bar as i64);
                let soft = (lo..=first_beat + 4 * (d as i64 + 1))
                    .map(|i| (i, jump(i)))
                    .filter(|(_, j)| *j >= 8.0)
                    .max_by(|a, b| a.1.total_cmp(&b.1));
                match soft {
                    Some((i, _)) => out.push(place(i).0.max(0) as u32),
                    None => unconfirmed.push(d),
                }
            }
        }
    }
    for i in (first_beat + 4 * start_bar.max(2) as i64)..(first_beat + 4 * nb.saturating_sub(4) as i64) {
        let sc = slam_at(bass, full, i);
        let (bar, k) = place(i);
        if sc >= 15.0 && bar >= 0 && loud(bar as usize) && out.iter().all(|d| (*d as i64 - bar).abs() >= 12) {
            votes[k] += sc;
            hard += 1;
            out.push(bar as u32);
        }
    }
    // A track whose drops slam (DnB, dubstep, most EDM) has no drop where the
    // bass never left: those were loud bars, and a double drop timed on one
    // landed "while the other is still building".
    if hard < 2 {
        out.extend(unconfirmed);
    }
    out.sort_unstable();
    let mut spaced: Vec<u32> = vec![];
    for d in out {
        if spaced.last().is_none_or(|l| d >= l + 16) {
            spaced.push(d);
        }
    }
    (spaced, votes)
}

/// RBJ biquad, direct form I, in place (the two ITU-R BS.1770 K-weighting stages).
fn biquad(x: &mut [f64], b: [f64; 3], a: [f64; 3]) {
    let (mut x1, mut x2, mut y1, mut y2) = (0.0, 0.0, 0.0, 0.0);
    for v in x.iter_mut() {
        let y = (b[0] * *v + b[1] * x1 + b[2] * x2 - a[1] * y1 - a[2] * y2) / a[0];
        x2 = x1;
        x1 = *v;
        y2 = y1;
        y1 = y;
        *v = y;
    }
}

/// BS.1770 short-term loudness (3 s windows, 1 s hop) of a mono downmix,
/// expressed as the equivalent stereo LUFS; the 90th percentile of the
/// non-silent windows, so quiet intros and breakdowns don't count.
pub fn loud_parts_lufs(x: &[f32], rate: f64) -> f64 {
    let mut y: Vec<f64> = x.iter().map(|v| *v as f64).collect();
    let (g, q, fc) = (4.0f64, std::f64::consts::FRAC_1_SQRT_2, 1500.0);
    let a = 10f64.powf(g / 40.0);
    let w = 2.0 * std::f64::consts::PI * fc / rate;
    let (c, al) = (w.cos(), w.sin() / (2.0 * q));
    let sa = 2.0 * a.sqrt() * al;
    biquad(
        &mut y,
        [a * ((a + 1.0) + (a - 1.0) * c + sa), -2.0 * a * ((a - 1.0) + (a + 1.0) * c), a * ((a + 1.0) + (a - 1.0) * c - sa)],
        [(a + 1.0) - (a - 1.0) * c + sa, 2.0 * ((a - 1.0) - (a + 1.0) * c), (a + 1.0) - (a - 1.0) * c - sa],
    );
    let w = 2.0 * std::f64::consts::PI * 38.0 / rate;
    let (c, al) = (w.cos(), w.sin() / (2.0 * 0.5));
    biquad(&mut y, [(1.0 + c) / 2.0, -(1.0 + c), (1.0 + c) / 2.0], [1.0 + al, -2.0 * c, 1.0 - al]);
    let hop = rate as usize;
    let blocks: Vec<f64> = y.chunks(hop.max(1)).map(|b| b.iter().map(|v| v * v).sum::<f64>() / b.len() as f64).collect();
    // Mono summed to two identical channels reads +3.01 dB in BS.1770.
    let mut st: Vec<f64> =
        blocks.windows(3).map(|w| -0.691 + 10.0 * ((w[0] + w[1] + w[2]) / 3.0 + 1e-12).log10() + 3.0103).filter(|l| *l > -60.0).collect();
    if st.is_empty() {
        return -60.0;
    }
    st.sort_by(|a, b| a.total_cmp(b));
    st[((st.len() - 1) as f64 * 0.9).round() as usize]
}

fn stft(x: &[f32], rate: u32) -> Spectrum {
    let pad = NFFT / 2;
    let mut padded = vec![0f32; pad];
    padded.extend_from_slice(x);
    padded.extend(std::iter::repeat_n(0f32, pad));
    let frames = 1 + (padded.len() - NFFT) / HOP;
    let win: Vec<f32> = (0..NFFT).map(|i| 0.5 - 0.5 * (2.0 * std::f32::consts::PI * i as f32 / NFFT as f32).cos()).collect();
    let fft: Arc<dyn rustfft::Fft<f32>> = FftPlanner::new().plan_fft_forward(NFFT);
    let mut mag = vec![0f32; frames * BINS];
    mag.par_chunks_mut(BINS * 256).enumerate().for_each(|(chunk, out)| {
        let mut buf = vec![Complex32::new(0.0, 0.0); NFFT];
        let mut scratch = vec![Complex32::new(0.0, 0.0); fft.get_inplace_scratch_len()];
        for (k, row) in out.chunks_mut(BINS).enumerate() {
            let f = chunk * 256 + k;
            let s = &padded[f * HOP..f * HOP + NFFT];
            for i in 0..NFFT {
                buf[i] = Complex32::new(s[i] * win[i], 0.0);
            }
            fft.process_with_scratch(&mut buf, &mut scratch);
            for (r, c) in row.iter_mut().zip(&buf[..BINS]) {
                *r = c.norm();
            }
        }
    });
    Spectrum { mag, frames, rate: rate as f64 }
}

fn log1p10(v: f32) -> f32 {
    (1.0 + 10.0 * v).ln()
}

fn flux(sp: &Spectrum, lo: usize, hi: usize) -> Vec<f64> {
    std::iter::once(0.0)
        .chain((1..sp.frames).map(|f| {
            let (a, b) = (sp.row(f - 1), sp.row(f));
            (lo..hi).map(|k| (log1p10(b[k]) - log1p10(a[k])).max(0.0) as f64).sum()
        }))
        .collect()
}

fn detrend(x: &[f64], win: usize) -> Vec<f64> {
    // max(x - centred moving average, 0); prefix sums keep it O(n).
    let n = x.len();
    let mut pre = vec![0f64; n + 1];
    for i in 0..n {
        pre[i + 1] = pre[i] + x[i];
    }
    let h = win / 2;
    (0..n)
        .map(|i| {
            let a = i.saturating_sub(h);
            let b = (i + win - h).min(n);
            (x[i] - (pre[b] - pre[a]) / win as f64).max(0.0)
        })
        .collect()
}

fn interp(xs: &[f64], pos: f64) -> f64 {
    if pos <= 0.0 {
        return xs[0];
    }
    let i = pos.floor() as usize;
    if i + 1 >= xs.len() {
        return *xs.last().unwrap_or(&0.0);
    }
    let t = pos - i as f64;
    xs[i] * (1.0 - t) + xs[i + 1] * t
}

fn autocorr(x: &[f64]) -> Vec<f64> {
    let n = x.len();
    let m = (2 * n).next_power_of_two();
    let mean = x.iter().sum::<f64>() / n as f64;
    let mut buf: Vec<rustfft::num_complex::Complex64> =
        (0..m).map(|i| rustfft::num_complex::Complex64::new(if i < n { x[i] - mean } else { 0.0 }, 0.0)).collect();
    let mut planner = FftPlanner::<f64>::new();
    planner.plan_fft_forward(m).process(&mut buf);
    buf.iter_mut().for_each(|c| *c = rustfft::num_complex::Complex64::new(c.norm_sqr(), 0.0));
    planner.plan_fft_inverse(m).process(&mut buf);
    let z = buf[0].re.max(1e-12);
    buf[..n].iter().map(|c| c.re / z).collect()
}

/// Tempo by comb-weighted autocorrelation over 70-190 BPM, weighted by a
/// log-Gaussian prior (`center` BPM, `width` in octaves).
fn estimate_tempo(onset: &[f64], fps: f64, center: f64, width: f64) -> f64 {
    let ac = autocorr(onset);
    let mut best = (f64::MIN, center);
    let mut bpm = 70.0;
    while bpm < 190.0 {
        let lag = 60.0 * fps / bpm;
        // Comb over multiples: a true period also scores at 2x, 3x, 4x its lag.
        let mut s: f64 = (1..=4).map(|m| interp(&ac, lag * m as f64) / m as f64).sum();
        s *= (-0.5 * ((bpm / center).log2() / width).powi(2)).exp();
        if s > best.0 {
            best = (s, bpm);
        }
        bpm += 0.05;
    }
    best.1
}

fn grid_search(onset: &[f64], lo: f64, hi: f64, step: f64, phase_step: f64, fps: f64) -> (f64, f64, f64) {
    let n = onset.len() as f64;
    let steps = ((hi - lo) / step).ceil() as usize;
    (0..steps)
        .into_par_iter()
        .map(|i| {
            let b = lo + i as f64 * step;
            let period = 60.0 * fps / b;
            let mut best = (f64::MIN, b, 0.0);
            let mut ph = 0.0;
            while ph < period {
                let (mut sum, mut cnt, mut t) = (0.0, 0usize, ph);
                while t < n - period {
                    sum += interp(onset, t);
                    cnt += 1;
                    t += period;
                }
                let s = sum / cnt.max(1) as f64;
                if s > best.0 {
                    best = (s, b, ph);
                }
                ph += phase_step;
            }
            best
        })
        .reduce(|| (f64::MIN, lo, 0.0), |a, b| if b.0 > a.0 { b } else { a })
}

/// Below this the low band has no clear kick pattern to pin a grid to.
pub const KICK_SHARPNESS: f64 = 1.6;

/// Offset (s) that best aligns a grid (`beat`, first beat `phase`) with the
/// track's kicks, searched over +-`range`, and how clear that optimum is
/// (best / mean score; ~1 means no kick structure).
///
/// A kick is a low thump *and* a high click at the same instant; a bass note
/// is only the first, a hi-hat only the second. Scoring the product of the
/// low-band (< 150 Hz) and high-band (> 2 kHz) energy rises keeps the grid
/// off a tech-house bassline that hits a 16th after the kick (measured: a
/// low-band-only detector locked 49-60 ms off on such tracks). 64-sample
/// hops (2.9 ms at 22 kHz) are fine enough to beatmatch by. Near-ties go to
/// the smaller correction.
pub fn kick_phase_offset(samples: &[f32], rate: f64, beat: f64, phase: f64, range: f64) -> (f64, f64) {
    let kl = 1.0 - (-2.0 * std::f64::consts::PI * 150.0 / rate).exp();
    let kh = 1.0 - (-2.0 * std::f64::consts::PI * 2000.0 / rate).exp();
    const HOP: usize = 64;
    let (mut lp, mut lp2) = (0.0, 0.0);
    let (mut lo, mut hi) = (Vec::with_capacity(samples.len() / HOP + 1), Vec::with_capacity(samples.len() / HOP + 1));
    let (mut al, mut ah) = (0.0, 0.0);
    for (i, s) in samples.iter().enumerate() {
        let x = *s as f64;
        lp += kl * (x - lp);
        lp2 += kh * (x - lp2);
        al += lp * lp;
        ah += (x - lp2) * (x - lp2);
        if (i + 1) % HOP == 0 {
            lo.push(al.sqrt());
            hi.push(ah.sqrt());
            al = 0.0;
            ah = 0.0;
        }
    }
    let rise = |e: &[f64]| -> Vec<f64> {
        let r: Vec<f64> = e.windows(2).map(|w| (w[1] - w[0]).max(0.0)).collect();
        let m = r.iter().sum::<f64>() / r.len().max(1) as f64;
        r.into_iter().map(|v| v / (m + 1e-12)).collect()
    };
    let (rl, rh) = (rise(&lo), rise(&hi));
    let kick: Vec<f64> = rl.iter().zip(&rh).map(|(a, b)| a * (0.25 + b)).collect();
    if kick.is_empty() {
        return (0.0, 0.0);
    }
    let fps = rate / HOP as f64;
    let end = kick.len() as f64 / fps - 0.01;
    let score = |d: f64| {
        let (mut s, mut t) = (0.0, phase + d);
        while t < end {
            if t >= 0.0 {
                // A 3-hop window (8.7 ms) forgives tiny jitter in the transient.
                let i = (t * fps) as usize;
                s += kick[i.saturating_sub(1)..(i + 2).min(kick.len())].iter().cloned().fold(0.0, f64::max);
            }
            t += beat;
        }
        s
    };
    let steps = (range / 0.001).round() as i64;
    let scores: Vec<(f64, f64)> = (-steps..=steps).map(|i| (i as f64 * 0.001, score(i as f64 * 0.001))).collect();
    let top = scores.iter().map(|s| s.1).fold(f64::MIN, f64::max);
    let mean = scores.iter().map(|s| s.1).sum::<f64>() / scores.len() as f64;
    // Within 3% of the top, the smallest correction wins.
    let best = scores.iter().filter(|s| s.1 >= 0.97 * top).min_by(|a, b| a.0.abs().total_cmp(&b.0.abs())).map(|s| s.0).unwrap_or(0.0);
    (best, if mean > 0.0 { top / mean } else { 0.0 })
}

/// Corrects a tempo that is a few hundredths of a BPM off, which no single
/// phase offset can fix: the grid sits on the kicks at one point and drifts
/// away from them across the track. Measured on a real library: "Karate"
/// read -9 / -4 / 0 ms over its thirds before and -1 / 0 / 0 after, and 17
/// tracks got tighter with none worse. It can't fix tracks whose tempo
/// really changes, or whose kicks are too weak to measure per window.
///
/// The kick offset is measured on every 8-bar window with clear kicks
/// (`KICK_SHARPNESS`) and a straight line is fitted to offset against time.
/// The line is a Theil-Sen fit, so a few wild windows (kickless breaks,
/// fills) can't pull it; windows more than 6 ms from it are dropped and the
/// rest are fitted by least squares. Its slope is the tempo error, its
/// intercept the phase error. Changes nothing unless at least 6 windows,
/// and three quarters of the clear ones, agree with the line, and the grid
/// drifts by more than 5 ms over the track: looser gates let hip-hop and
/// tempo-changing intros tilt grids that were right. A correction over
/// 0.3% means the fit is wrong, not the BPM, and is refused.
pub fn refine_tempo_by_kicks(samples: &[f32], rate: f64, beat: f64, phase: f64) -> (f64, f64) {
    let win = (32.0 * beat * rate) as usize;
    if win == 0 {
        return (beat, phase);
    }
    let range = (0.25 * beat).min(0.125);
    let mut pts: Vec<(f64, f64)> = vec![];
    let mut s0 = 0;
    while s0 + win <= samples.len() {
        let t0 = s0 as f64 / rate;
        let ph = (phase - t0).rem_euclid(beat);
        let (o, sharp) = kick_phase_offset(&samples[s0..s0 + win], rate, beat, ph, range);
        if sharp >= KICK_SHARPNESS {
            pts.push((t0 + win as f64 / rate / 2.0, o));
        }
        s0 += win;
    }
    let fit = |p: &[(f64, f64)]| -> (f64, f64) {
        let n = p.len() as f64;
        let (mt, mo) = (p.iter().map(|q| q.0).sum::<f64>() / n, p.iter().map(|q| q.1).sum::<f64>() / n);
        let var = p.iter().map(|q| (q.0 - mt).powi(2)).sum::<f64>();
        let b = if var > 0.0 { p.iter().map(|q| (q.0 - mt) * (q.1 - mo)).sum::<f64>() / var } else { 0.0 };
        (mo - b * mt, b)
    };
    if pts.len() < 6 {
        return (beat, phase);
    }
    // Theil-Sen: the median of the pairwise slopes and the median intercept
    // ignore a minority of wild windows that pull a least-squares line.
    let med = |mut v: Vec<f64>| {
        v.sort_by(f64::total_cmp);
        v[v.len() / 2]
    };
    let mut slopes = vec![];
    for (i, p) in pts.iter().enumerate() {
        for q in &pts[i + 1..] {
            slopes.push((q.1 - p.1) / (q.0 - p.0));
        }
    }
    let b0 = med(slopes);
    let a0 = med(pts.iter().map(|q| q.1 - b0 * q.0).collect());
    let inl: Vec<(f64, f64)> = pts.iter().copied().filter(|q| (q.1 - (a0 + b0 * q.0)).abs() <= 0.006).collect();
    if inl.len() < 6 || inl.len() * 4 < pts.len() * 3 {
        return (beat, phase);
    }
    let (a, b) = fit(&inl);
    let span = samples.len() as f64 / rate;
    if (b * span).abs() < 0.005 || b.abs() > 0.003 {
        return (beat, phase);
    }
    // Kick k lands at T_k + a + b*T_k with T_k = phase + k*beat.
    (beat * (1.0 + b), phase * (1.0 + b) + a)
}

/// Joint (bpm, phase) search for one grid over the whole track. The peak is
/// very sharp (measured: 706 at 174.0 vs 220 at 173.8 on a synthetic DnB
/// track), so a coarse +-2.5% pass at 0.05 BPM finds it and a fine pass pins
/// it; a narrower first window missed whenever the autocorrelation guess was
/// ~1% off.
fn fit_grid(onset: &[f64], bpm: f64, fps: f64) -> (f64, f64, f64) {
    let (_, b1, _) = grid_search(onset, bpm * 0.975, bpm * 1.025, 0.05, 1.0, fps);
    let (score, b, phase) = grid_search(onset, b1 - 0.06, b1 + 0.06, 0.005, 0.1, fps);
    let mean = onset.iter().sum::<f64>() / onset.len() as f64;
    (b, phase / fps + ONSET_LAG, score / (mean + 1e-9))
}

/// A beat 1.5x too long ("dotted"): half-time DnB and hip-hop at 175 or 150 BPM
/// read as 117 or 100. The rhythm gives it away: on such a grid the onsets
/// repeat at 1/3 and 2/3 of the beat but not at 1/2 or 3/2 of it, the reverse
/// of a real beat. Triplet-heavy tracks look a little like that too, so one
/// more sign is needed: 2/3 of the beat repeats about as well as the beat
/// itself, or the kicks don't repeat on the beat at all. Measured on 125 real
/// tracks: six were dotted, all caught; the closest right one ("Twerk Anthem")
/// reads 0.54 for the ratio with kicks repeating at 0.23.
///
/// Returns the corrected tempo: 3/2 or 3/4 of `bpm`, whichever the prior
/// (`center`, `width`) prefers.
fn undot_tempo(onset: &[f64], low: &[f64], bpm: f64, fps: f64, center: f64, width: f64) -> f64 {
    let lag = 60.0 * fps / bpm;
    let (ac, ac_low) = (autocorr(onset), autocorr(low));
    // +-1 frame: the lags fall between 23 ms frames.
    let at = |ac: &[f64], q: f64| (-2..=2).map(|d| interp(ac, lag * q + d as f64 * 0.5)).fold(f64::MIN, f64::max);
    let two_thirds = at(&ac, 2.0 / 3.0);
    let sign = at(&ac, 1.0 / 3.0).min(two_thirds) - at(&ac, 0.5).max(at(&ac, 1.5));
    let ratio = two_thirds / at(&ac, 1.0).max(1e-3);
    if sign < 0.2 || !(ratio >= 0.8 || (ratio >= 0.5 && at(&ac_low, 1.0) < 0.1)) {
        return bpm;
    }
    let prior = |b: f64| if (70.0..190.0).contains(&b) { -((b / center).log2() / width).powi(2) } else { f64::MIN };
    if prior(bpm * 1.5) >= prior(bpm * 0.75) {
        bpm * 1.5
    } else {
        bpm * 0.75
    }
}

/// How well a rhythm repeats 1 to 8 beats on, at `bpm`.
fn comb(ac: &[f64], fps: f64, bpm: f64) -> f64 {
    // (+-0.4%: eight beats on, a tempo a little off has left the peak.)
    (-4..=4)
        .map(|e| (1..=8).map(|m| interp(ac, m as f64 * 60.0 * fps / (bpm * (1.0 + e as f64 * 0.001)))).sum::<f64>() / 8.0)
        .fold(f64::MIN, f64::max)
}

/// A tempo read at two thirds or three quarters of the real one, told by how the
/// rhythm repeats over eight beats rather than one: `undot_tempo` looks at a single
/// beat, where drum & bass at 174 still passed for 116 ("Told You", "Repression").
/// Kicks and all attacks count alike. On a real library of 863 songs the ten misread ones
/// repeat at least 1.04 times (3/2) or 1.26 times (4/3) as well at the faster tempo; the
/// closest right one reaches 0.76 and 0.87.
fn beats_count(onset: &[f64], low: &[f64], bpm: f64, fps: f64) -> f64 {
    let (ac, ac_low) = (autocorr(onset), autocorr(low));
    let at = |b: f64| comb(&ac, fps, b) + comb(&ac_low, fps, b);
    let own = at(bpm).max(at(bpm * 2.0)).max(0.02);
    let best = [(1.5, 1.0), (4.0 / 3.0, 1.1)]
        .into_iter()
        .filter(|(q, _)| bpm * q < 190.0)
        .map(|(q, need)| (at(bpm * q) / own / need, bpm * q))
        .max_by(|a, b| a.0.total_cmp(&b.0));
    best.filter(|(gain, _)| *gain >= 1.0).map_or(bpm, |(_, b)| b)
}

/// Which part of the beat the kicks are really on: 0 (the grid is right), 0.5
/// (it sits on the off-beat), 0.25 or 0.75.
///
/// House hi-hats are sharper than the kicks they alternate with, so the onset
/// fit and `kick_phase_offset` (which only looks a few ms around it) can both
/// settle on them. Measured on a real library: 36 of 101 steady tracks were
/// half a beat out ("Losing It", "Where You Are"), so mixed with a right one
/// the kicks alternated instead of landing together.
///
/// Averaged over all beats, the kick is where the lows (< 110 Hz) jump and
/// the mids (300-1500 Hz, its knock) attack; an off-beat bass swells in later
/// and has no knock. The half-beat wins only if it is clearly more kick-like
/// than the grid. That agreed with a neural beat tracker (Beat This!) on all
/// 96 tracks it placed on either half. A quarter off is rarer and syncopated
/// kicks can mimic it, so it needs nearly twice the evidence (four more tracks
/// fixed, none that was right moved).
fn kick_part(samples: &[f32], rate: f64, beat: f64, phase: f64) -> f64 {
    const N: usize = 24;
    let k = |f: f64| 1.0 - (-2.0 * std::f64::consts::PI * f / rate).exp();
    let (k_low, k_hi, k_lo) = (k(110.0), k(1500.0), k(300.0));
    let (mut l1, mut l2, mut m1, mut m2) = (0.0, 0.0, 0.0, 0.0);
    let (mut low, mut mid) = ([0.0f64; N], [0.0f64; N]);
    for (i, s) in samples.iter().enumerate() {
        let x = *s as f64;
        l1 += k_low * (x - l1);
        l2 += k_low * (l1 - l2);
        m1 += k_hi * (x - m1);
        m2 += k_lo * (m1 - m2);
        let b = (((i as f64 / rate - phase) / beat).rem_euclid(1.0) * N as f64) as usize % N;
        low[b] += l2 * l2;
        mid[b] += (m1 - m2) * (m1 - m2);
    }
    for v in [&mut low, &mut mid] {
        let top = v.iter().cloned().fold(1e-12, f64::max);
        v.iter_mut().for_each(|x| *x /= top);
    }
    // How much like a kick the hit at bin `q` is.
    let kick = |q: usize| {
        let at = |v: &[f64; N], d: i32| v[(q as i32 + d).rem_euclid(N as i32) as usize];
        let mean = |v: &[f64; N], a: i32, b: i32| (a..b).map(|d| at(v, d)).sum::<f64>() / (b - a) as f64;
        let rise = mean(&low, 1, 7) - mean(&low, -3, 0);
        let jump = (1..5).map(|d| at(&low, d) - at(&low, d - 3)).fold(f64::MIN, f64::max);
        let knock = at(&mid, 0) - mean(&mid, -2, 0);
        rise + jump + 0.5 * knock
    };
    let half = if kick(N / 2) - kick(0) > 0.45 { N / 2 } else { 0 };
    let quarter = if kick(N / 4) > kick(3 * N / 4) { N / 4 } else { 3 * N / 4 };
    let part = if kick(quarter) - kick(half) > 0.82 { quarter } else { half };
    part as f64 / N as f64
}

const NOTES: [&str; 12] = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"];
const MAJ: [f64; 12] = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MIN: [f64; 12] = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const CAM_MAJ: [u8; 12] = [8, 3, 10, 5, 12, 7, 2, 9, 4, 11, 6, 1];
const CAM_MIN: [u8; 12] = [5, 12, 7, 2, 9, 4, 11, 6, 1, 8, 3, 10];

/// How strongly each note sounds in every frame. Only spectral *peaks* above 100 Hz vote:
/// below that a 10.8 Hz bin spacing spans several semitones (the kick alone
/// read as A), and whitening each frame stops noisy hats from voting.
fn note_frames(sp: &Spectrum) -> Vec<[f32; 12]> {
    let (lo, hi) = (sp.bin_of(100.0).max(1), sp.bin_of(2500.0));
    let pcs: Vec<usize> = (lo..hi)
        .map(|k| {
            let hz = k as f64 * sp.rate / NFFT as f64;
            ((12.0 * (hz / 440.0).log2()).round() as i64 + 9).rem_euclid(12) as usize
        })
        .collect();
    let mut out = vec![[0f32; 12]; sp.frames];
    let mut row: Vec<f32> = vec![0.0; hi - lo];
    for (f, chroma) in out.iter_mut().enumerate() {
        let r = sp.row(f);
        for (i, k) in (lo..hi).enumerate() {
            row[i] = log1p10(r[k]);
        }
        let mut sorted = row.clone();
        sorted.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let med = sorted[sorted.len() / 2];
        for i in 1..row.len() - 1 {
            let v = row[i] - med;
            if v > 0.0 && row[i] > row[i - 1] && row[i] > row[i + 1] {
                chroma[pcs[i]] += v;
            }
        }
    }
    out
}

/// The notes of every `NOTE_BARS` bars, each block against its own strongest.
fn notes(frames: &[[f32; 12]], fps: f64, a: &Analysis) -> Vec<[u8; 12]> {
    (0..a.bars)
        .step_by(NOTE_BARS as usize)
        .map(|b| {
            let at = |bar: u32| ((a.bar_time(bar) * fps) as usize).min(frames.len());
            let (from, to) = (at(b), at((b + NOTE_BARS).min(a.bars)));
            let mut sum = [0f64; 12];
            for f in &frames[from.min(to)..to] {
                sum.iter_mut().zip(f).for_each(|(s, v)| *s += *v as f64);
            }
            let top = sum.iter().cloned().fold(1e-9, f64::max);
            sum.map(|v| (255.0 * (v / top).sqrt()).round() as u8)
        })
        .collect()
}

/// The level of `TONE` bands (60 Hz to 10 kHz) over the louder half of the song.
fn tone(sp: &Spectrum) -> Vec<f32> {
    let edge = |i: usize| sp.bin_of(60.0 * (10_000f64 / 60.0).powf(i as f64 / TONE as f64));
    let loud: Vec<f32> = (0..sp.frames).map(|f| sp.row(f).iter().map(|v| v * v).sum()).collect();
    let half = percentile(&loud, 50.0);
    let mut sum = [0f64; TONE];
    for f in (0..sp.frames).filter(|f| loud[*f] >= half) {
        for (i, s) in sum.iter_mut().enumerate() {
            let (a, b) = (edge(i), edge(i + 1).max(edge(i) + 1).min(BINS));
            *s += sp.row(f)[a.min(b)..b].iter().map(|v| (*v as f64).powi(2)).sum::<f64>();
        }
    }
    let db = sum.map(|v| 10.0 * (v + 1e-12).log10());
    let mean = db.iter().sum::<f64>() / TONE as f64;
    db.iter().map(|v| ((v - mean) * 10.0).round() as f32 / 10.0).collect()
}

/// Notes -> Krumhansl correlation.
fn key(frames: &[[f32; 12]]) -> (String, String, f64) {
    let mut chroma = [0f64; 12];
    for f in frames {
        chroma.iter_mut().zip(f).for_each(|(s, v)| *s += *v as f64);
    }
    let norm = |v: &[f64; 12]| {
        let m = v.iter().sum::<f64>() / 12.0;
        let sd = (v.iter().map(|x| (x - m).powi(2)).sum::<f64>() / 12.0).sqrt().max(1e-9);
        v.map(|x| (x - m) / sd)
    };
    let c = norm(&chroma);
    let mut best = (f64::MIN, 0usize, false);
    for r in 0..12 {
        for (minor, prof) in [(false, &MAJ), (true, &MIN)] {
            let mut p = [0f64; 12];
            for i in 0..12 {
                p[(i + r) % 12] = prof[i];
            }
            let p = norm(&p);
            let corr = c.iter().zip(&p).map(|(a, b)| a * b).sum::<f64>() / 12.0;
            if corr > best.0 {
                best = (corr, r, minor);
            }
        }
    }
    let (conf, r, minor) = best;
    if minor {
        (format!("{}m", NOTES[r]), format!("{}A", CAM_MIN[r]), conf)
    } else {
        (NOTES[r].to_string(), format!("{}B", CAM_MAJ[r]), conf)
    }
}

/// Drops/breakdowns from 4-bar block energy, phrase-aligned to the music start.
/// A drop is the first block of a sustained loud region that a quieter block
/// leads into. Builds are ramps (measured 0.60 -> 0.72 -> 0.85 -> 0.97 on the
/// test house track), so "first block near the top after a step" lands on
/// the drop itself, not the start of the build.
fn drops_breaks(e: &[f32], start_bar: usize) -> (Vec<u32>, Vec<u32>) {
    let starts: Vec<usize> = (start_bar..e.len().saturating_sub(3)).step_by(4).collect();
    let blocks: Vec<f32> = starts.iter().map(|&i| e[i..i + 4].iter().sum::<f32>() / 4.0).collect();
    if blocks.len() < 3 {
        return (vec![], vec![]);
    }
    let hi = percentile(&blocks, 85.0);
    let (mut drops, mut breaks) = (Vec::<u32>::new(), Vec::<u32>::new());
    for k in 1..blocks.len() {
        let prev_max = blocks[k.saturating_sub(2)..k].iter().cloned().fold(f32::MIN, f32::max);
        if blocks[k] >= 0.92 * hi && blocks[k - 1] < blocks[k] - 0.08 && prev_max < blocks[k] - 0.05 {
            if drops.last().is_none_or(|&d| starts[k] as u32 - d >= 16) {
                drops.push(starts[k] as u32);
            }
        } else if blocks[k] < blocks[k - 1] - 0.15 && breaks.last().is_none_or(|&b| starts[k] as u32 - b >= 8) {
            breaks.push(starts[k] as u32);
        }
    }
    (drops, breaks)
}

fn sections(feats: &[[f64; 4]], energy: &[f32], start_bar: usize, extra: &[u32]) -> Vec<Section> {
    let nb = feats.len();
    let mut mean = [0f64; 4];
    let mut sd = [0f64; 4];
    for f in feats {
        for j in 0..4 {
            mean[j] += f[j] / nb as f64;
        }
    }
    for f in feats {
        for j in 0..4 {
            sd[j] += (f[j] - mean[j]).powi(2) / nb as f64;
        }
    }
    let z: Vec<[f64; 4]> = feats.iter().map(|f| std::array::from_fn(|j| (f[j] - mean[j]) / (sd[j].sqrt() + 1e-9))).collect();
    let w = 8usize;
    let mut nov = vec![0f64; nb];
    for (i, slot) in nov.iter_mut().enumerate().take(nb.saturating_sub(w / 2)).skip(w / 2) {
        let avg = |a: usize, b: usize| -> [f64; 4] {
            let n = (b - a).max(1) as f64;
            std::array::from_fn(|j| z[a..b].iter().map(|r| r[j]).sum::<f64>() / n)
        };
        let (a, b) = (avg(i.saturating_sub(w), i), avg(i, (i + w).min(nb)));
        *slot = (0..4).map(|j| (b[j] - a[j]).powi(2)).sum::<f64>().sqrt();
    }
    let nm = nov.iter().sum::<f64>() / nb as f64;
    let nsd = (nov.iter().map(|v| (v - nm).powi(2)).sum::<f64>() / nb as f64).sqrt();
    let thr = nm + 0.4 * nsd;
    let mut bounds = vec![start_bar as u32];
    let mut i = start_bar + 4;
    while i + 2 < nb {
        let local = nov[i.saturating_sub(4)..(i + 5).min(nb)].iter().cloned().fold(f64::MIN, f64::max);
        if nov[i] >= thr && nov[i] >= local - 1e-9 && i as u32 - bounds.last().unwrap() >= 4 {
            bounds.push(i as u32);
        }
        i += 4;
    }
    bounds.extend_from_slice(extra);
    bounds.sort_unstable();
    bounds.dedup();
    let mut merged: Vec<u32> = vec![];
    for b in bounds {
        if merged.last().is_none_or(|&m| b - m >= 4) {
            merged.push(b);
        }
    }
    merged.push(nb as u32);
    merged
        .windows(2)
        .map(|p| {
            let (s, e) = (p[0] as usize, p[1] as usize);
            Section { start: p[0], end: p[1], energy: energy[s..e].iter().sum::<f32>() / (e - s).max(1) as f32, kind: SectionKind::Groove }
        })
        .collect()
}

/// Drops the energy steps miss: the bass and drums come back in full, near
/// the track's top, after at least four bars with the bass or the beat out.
/// The energy finder keeps drops 16 bars apart, so a radio edit's "drop,
/// four bars of break, drop again" lost its second drop (6 of 157 real
/// tracks, 12-14 bars after the first). Here 8 bars apart is enough, since
/// the bass going away in between says it is a drop of its own.
fn with_bass_returns(mut drops: Vec<u32>, energy: &[f32], bass: &[f32], drums: &[f32], start_bar: usize) -> Vec<u32> {
    let nb = energy.len().min(bass.len()).min(drums.len());
    if nb < start_bar + 16 {
        return drops;
    }
    let loud = percentile(&energy[..nb], 90.0);
    let thin = |b: usize| bass[b] < 0.45 || drums[b] < 0.45;
    let full = |b: usize| bass[b] >= 0.8 && drums[b] >= 0.6;
    let mut b = start_bar + 4;
    while b + 4 <= nb {
        let comes_back = (b - 4..b).all(thin) && (b..b + 4).all(full) && energy[b..b + 4].iter().sum::<f32>() / 4.0 >= 0.85 * loud;
        if comes_back && drops.iter().all(|&d| (d as i64 - b as i64).abs() >= 8) {
            drops.push(b as u32);
            b += 8;
        } else {
            b += 1;
        }
    }
    drops.sort_unstable();
    drops
}

/// Where the track winds down for good: its last break in the final 40%,
/// or else the phrase after the last bar that is still full (drums, bass and
/// energy all up), so a song that thins out over its last 24 bars gets a
/// 24-bar outro and one that plays full to the end gets its last 8 to 16
/// bars. Never before the last drop has had 8 bars.
fn outro_start(breaks: &[u32], drops: &[u32], energy: &[f32], bass: &[f32], drums: &[f32], start_bar: usize) -> u32 {
    let nb = energy.len();
    if let Some(b) = breaks.iter().rev().find(|b| **b as f64 > nb as f64 * 0.6) {
        return *b;
    }
    let fallback = nb.saturating_sub(16).max(start_bar) as u32;
    if nb < start_bar + 24 {
        return fallback;
    }
    let loud = percentile(energy, 90.0);
    let full = |b: usize| energy[b] >= 0.8 * loud && bass.get(b).is_some_and(|&x| x >= 0.6) && drums.get(b).is_some_and(|&x| x >= 0.6);
    let lo = (nb as f64 * 0.6) as usize;
    let Some(last) = (lo..nb).rev().find(|&b| full(b)) else { return fallback };
    let after_drop = drops.iter().filter(|&&d| (d as usize) < nb).max().map_or(0, |&d| d as usize + 8);
    // The next 4-bar line from the song's own first bar.
    let line = |b: usize| start_bar + (b.saturating_sub(start_bar)).div_ceil(4) * 4;
    let b = line(last + 1).max(after_drop).max(nb.saturating_sub(48));
    let b = if b + 8 > nb { line(nb.saturating_sub(16)).max(after_drop) } else { b };
    b.min(nb.saturating_sub(4)).max(start_bar) as u32
}

/// Name each section. A drop is where the analyser found one; what leads into
/// it with the bass held back (or the energy climbing) is its build; a part
/// with little beat or bass left is a break.
fn name_sections(secs: &mut [Section], drops: &[u32], outro_bar: u32, bass: &[f32], drums: &[f32]) {
    let mean = |v: &[f32], s: &Section| {
        let r = &v[(s.start as usize).min(v.len())..(s.end as usize).min(v.len())];
        r.iter().sum::<f32>() / r.len().max(1) as f32
    };
    for i in 0..secs.len() {
        let (b, d, s) = (mean(bass, &secs[i]), mean(drums, &secs[i]), &secs[i]);
        let prev = i.checked_sub(1).map(|j| (secs[j].kind, secs[j].energy));
        let before_drop = secs.get(i + 1).is_some_and(|n| drops.contains(&n.start));
        let thin = d < 0.45 || b < 0.35;
        let kind = if drops.iter().any(|x| (s.start..s.end).contains(x)) {
            SectionKind::Drop
        } else if s.start >= outro_bar {
            SectionKind::Outro
        } else if before_drop && i > 0 && (b < 0.6 || prev.is_some_and(|p| s.energy > p.1 + 0.08)) {
            SectionKind::Build
        } else if i == 0 && (thin || s.energy < 0.6) {
            SectionKind::Intro
        } else if thin {
            SectionKind::Break
        } else if prev.is_some_and(|p| p.0 == SectionKind::Drop && s.energy > p.1 - 0.12) {
            SectionKind::Drop // the drop goes on
        } else {
            SectionKind::Groove
        };
        secs[i].kind = kind;
    }
}

/// Whether the bar line sits on the backbeat: a song's kick is on beats 1 and
/// 3 and its snare on 2 and 4 of its bar. `low` and `snare` are the attack in
/// each band on every beat, counted from the bar line. Kicks also land
/// anywhere (a four-on-the-floor has one on every beat) and snares play
/// tricks, so both must point the same way, strongly. Against a neural beat
/// tracker on 125 real tracks: three bar lines were on the backbeat (kick 1.36
/// or more, snare 0.95 or more); the closest right one read 0.79 and 1.25.
fn on_backbeat(low: &[f64], snare: &[f64]) -> bool {
    let n = low.len().min(snare.len());
    let mut hit: Vec<f64> = (0..n).map(|i| low[i] + snare[i]).collect();
    hit.sort_by(f64::total_cmp);
    let Some(floor) = hit.get(n / 2).map(|m| m * 0.5) else { return false };
    let odd_over_even = |v: &[f64]| {
        let (mut sum, mut k) = ([0.0; 4], [0.0; 4]);
        for i in (0..n).filter(|i| low[*i] + snare[*i] > floor) {
            sum[i % 4] += v[i];
            k[i % 4] += 1.0;
        }
        let m: [f64; 4] = std::array::from_fn(|j| sum[j] / f64::max(k[j], 1.0));
        (m[1] + m[3] - m[0] - m[2]) / (sum.iter().sum::<f64>() / k.iter().sum::<f64>().max(1.0)).max(1e-9)
    };
    let (kick, snare) = (odd_over_even(low), -odd_over_even(snare));
    kick > 1.05 && snare > 0.7
}

fn percentile(v: &[f32], p: f32) -> f32 {
    let mut s = v.to_vec();
    s.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let idx = ((p / 100.0) * (s.len() - 1) as f32).round() as usize;
    s[idx.min(s.len() - 1)]
}

/// `bpm_range` (from a tag/folder genre guess) folds octave errors: DnB read
/// at 86 becomes 172. Without it the estimate is left alone.
/// Full analysis of a track, on one beat grid or, when it switches tempo
/// part-way, on two joined at a bar line.
pub fn analyze_pcm(pcm: &Pcm, bpm_range: Option<(f64, f64)>) -> Analysis {
    let whole = analyze_part(pcm, bpm_range);
    match find_tempo_change(pcm).or_else(|| find_beat_jump(pcm, &whole)) {
        Some(at) => join_parts(pcm, bpm_range, &whole, at).unwrap_or(whole),
        None => whole,
    }
}

/// Seconds in each window `find_tempo_change` reads a tempo from, and between windows.
const TEMPO_WIN: f64 = 12.0;
const TEMPO_STEP: f64 = 4.0;

/// Roughly when (s) a track switches to another tempo for good, if it does.
///
/// Every window scores every tempo; one tempo for the whole track is then
/// compared with the best "one tempo, then another" split. Half, double and
/// triplet readings of one tempo aren't a change, so each window scores a
/// tempo by its best octave.
fn find_tempo_change(pcm: &Pcm) -> Option<f64> {
    let (scores, bpms) = window_tempos(pcm);
    let (at, gain, a, b) = best_split(&scores, &bpms)?;
    let ratio = (b / a).max(a / b);
    let ratio = ratio.min(2.0 / ratio);
    (gain >= CHANGE_GAIN && ratio >= 1.05).then_some(at as f64 * TEMPO_STEP + (TEMPO_WIN - TEMPO_STEP) / 2.0)
}

/// Roughly when (s) the beat jumps off the grid for good at the same tempo,
/// if it does: an edit, or a breakdown that isn't a whole number of beats.
///
/// Each window's attacks are averaged as an angle around the beat, low end and
/// high end apart. A new groove moves one of them (off-beat hats alone are
/// half a beat away from the kick); a jump moves both. On 125 real tracks the
/// one that jumps gained 0.61 with both bands 0.4+ beats away, and no other
/// track with both away gained over 0.28.
fn find_beat_jump(pcm: &Pcm, whole: &Analysis) -> Option<f64> {
    let sp = stft(&pcm.samples, pcm.rate);
    let fps = sp.fps();
    let (win, step) = ((TEMPO_WIN * fps) as usize, (TEMPO_STEP * fps) as usize);
    let tau = 2.0 * std::f64::consts::PI;
    // Per band: every window's mean attack, summed up to each window.
    let sums = [(sp.bin_of(40.0), sp.bin_of(150.0)), (sp.bin_of(1000.0), sp.bin_of(5500.0))].map(|(lo, hi)| {
        let on = flux(&sp, lo, hi);
        let mut sum = vec![(0.0, 0.0, 0.0)]; // x, y, length
        for s in (0..).map(|k| k * step).take_while(|s| s + win <= on.len()) {
            let (mut x, mut y, mut n) = (0.0, 0.0, 1e-9);
            for (i, v) in on[s..s + win].iter().enumerate() {
                let a = tau * ((s + i) as f64 / fps + ONSET_LAG - whole.downbeat0) / whole.beat;
                (x, y, n) = (x + v * a.cos(), y + v * a.sin(), n + v);
            }
            let l = sum[sum.len() - 1];
            sum.push((l.0 + x / n, l.1 + y / n, l.2 + (x / n).hypot(y / n)));
        }
        sum
    });
    let n = sums[0].len() - 1;
    let min = 6; // windows on each side, as for tempos
                 // One band's (length before, length after, angle between them in beats) for a split.
    let split = |b: &[(f64, f64, f64)], k: usize| {
        let (p, q) = (b[k], b[n]);
        let (u, v) = ((p.0, p.1), (q.0 - p.0, q.1 - p.1));
        let turn = (v.1.atan2(v.0) - u.1.atan2(u.0)) / tau;
        (u.0.hypot(u.1), v.0.hypot(v.1), (turn - turn.round()).abs())
    };
    let gain = |k: usize| -> f64 {
        let total: f64 = sums.iter().map(|b| b[n].2).sum();
        let one: f64 = sums.iter().map(|b| b[n].0.hypot(b[n].1)).sum();
        let two: f64 = sums.iter().map(|b| split(b, k)).map(|(u, v, _)| u + v).sum();
        (two - one) / total.max(1e-9)
    };
    let k = (min..=n.saturating_sub(min)).max_by(|&a, &b| gain(a).total_cmp(&gain(b)))?;
    let jumped = sums.iter().all(|b| {
        let (u, v, turn) = split(b, k);
        turn >= 0.25 && u >= 0.6 * b[k].2 && v >= 0.6 * (b[n].2 - b[k].2)
    });
    (jumped && gain(k) >= JUMP_GAIN).then_some(k as f64 * TEMPO_STEP + (TEMPO_WIN - TEMPO_STEP) / 2.0)
}

/// How much of the attacks' strength one grid must lose, and two keep, for a jump.
const JUMP_GAIN: f64 = 0.4;

/// How much better (share of the one-tempo score) two tempos must fit than one.
const CHANGE_GAIN: f64 = 0.25;

/// Periodicity of every window at every tempo of one octave (95-190 BPM, 0.5 steps).
fn window_tempos(pcm: &Pcm) -> (Vec<Vec<f64>>, Vec<f64>) {
    let sp = stft(&pcm.samples, pcm.rate);
    let fps = sp.fps();
    let onset = detrend(&flux(&sp, 0, BINS), fps as usize);
    let bpms: Vec<f64> = (0..190).map(|i| 95.0 + i as f64 * 0.5).collect();
    let (win, step) = ((TEMPO_WIN * fps) as usize, (TEMPO_STEP * fps) as usize);
    let mut out = vec![];
    let mut s = 0;
    while s + win <= onset.len() {
        let ac = autocorr(&onset[s..s + win]);
        // Beats 1..8 apart: long lags tell 160 from 175 where one beat can't.
        out.push(bpms.iter().map(|b| (1..=8).map(|m| interp(&ac, m as f64 * 60.0 * fps / b)).sum::<f64>() / 8.0).collect());
        s += step;
    }
    (out, bpms)
}

/// Best (window of the change, gain over one tempo, tempo before, tempo after).
fn best_split(scores: &[Vec<f64>], bpms: &[f64]) -> Option<(usize, f64, f64, f64)> {
    let (n, m) = (scores.len(), bpms.len());
    // A part shorter than ~24 s isn't a tempo of its own.
    let min = 6;
    if n < 2 * min {
        return None;
    }
    let best = |v: &[f64]| v.iter().cloned().enumerate().max_by(|a, b| a.1.total_cmp(&b.1)).unwrap_or((0, 0.0));
    let mut total = vec![0.0; m];
    for w in scores {
        total.iter_mut().zip(w).for_each(|(t, x)| *t += x);
    }
    let one = best(&total).1.max(1e-9);
    let mut before = vec![0.0; m];
    let mut top: Option<(usize, f64, f64, f64)> = None;
    for (k, score) in scores.iter().enumerate() {
        if k >= min && n - k >= min {
            let after: Vec<f64> = total.iter().zip(&before).map(|(t, b)| t - b).collect();
            let (a, b) = (best(&before), best(&after));
            let gain = (a.1 + b.1) / one - 1.0;
            if top.is_none_or(|t| gain > t.1) {
                top = Some((k, gain, bpms[a.0], bpms[b.0]));
            }
        }
        before.iter_mut().zip(score).for_each(|(t, x)| *t += x);
    }
    top
}

/// Analyse both sides of a tempo change near `at` (s) and join them: bars
/// count on from one part to the next, and the new tempo starts on one of
/// its own downbeats.
fn join_parts(pcm: &Pcm, range: Option<(f64, f64)>, whole: &Analysis, at: f64) -> Option<Analysis> {
    let rate = pcm.rate as f64;
    let cut = |a: f64, b: f64| Pcm {
        samples: pcm.samples[((a * rate) as usize).min(pcm.samples.len())..((b * rate) as usize).min(pcm.samples.len())].to_vec(),
        rate: pcm.rate,
    };
    // Grids from well inside each part, where nothing of the other is heard.
    let margin = TEMPO_WIN / 2.0;
    let (g1, g2) = (analyze_part(&cut(0.0, at - margin), range), analyze_part(&cut(at + margin, whole.duration), range));
    let start2 = at + margin + g2.downbeat0;
    // The switch: the bar line of the second grid up to which the track keeps
    // the first part's rhythm and after which it has the second's. Each
    // part's rhythm is its average onset strength around the beat, learnt
    // well inside it; a rhythm read at the wrong tempo averages to nothing.
    // (Scoring onsets on the beats alone put a switch 15 s early: that
    // track's strongest attacks sat between its beats.)
    let sp = stft(&pcm.samples, pcm.rate);
    let fps = sp.fps();
    let onset = detrend(&flux(&sp, 0, BINS), fps as usize);
    let frames = |a: f64, b: f64| ((a.max(0.0) * fps) as usize).min(onset.len())..((b.max(0.0) * fps) as usize).min(onset.len());
    const SLOTS: usize = 12;
    let slot = |i: usize, first: f64, beat: f64| {
        let ph = ((i as f64 / fps + ONSET_LAG - first) / beat).rem_euclid(1.0);
        (ph * SLOTS as f64) as usize % SLOTS
    };
    let rhythm = |first: f64, beat: f64, a: f64, b: f64| -> Vec<f64> {
        let (mut sum, mut n) = ([0.0; SLOTS], [0.0; SLOTS]);
        for i in frames(a, b) {
            let k = slot(i, first, beat);
            sum[k] += onset[i];
            n[k] += 1.0;
        }
        let v: Vec<f64> = (0..SLOTS).map(|k| sum[k] / f64::max(n[k], 1.0)).collect();
        let mean = v.iter().sum::<f64>() / SLOTS as f64;
        let sd = (v.iter().map(|x| (x - mean).powi(2)).sum::<f64>() / SLOTS as f64).sqrt().max(1e-9);
        v.iter().map(|x| (x - mean) / sd).collect()
    };
    let (lo, hi) = ((at - 2.0 * TEMPO_WIN).max(0.0), (at + 2.0 * TEMPO_WIN).min(whole.duration));
    let r1 = rhythm(g1.first_beat, g1.beat, at - 5.0 * TEMPO_WIN, at - margin);
    let r2 = rhythm(start2, g2.beat, at + margin, at + 5.0 * TEMPO_WIN);
    // Evidence for the first rhythm over the second, summed up to each frame.
    let span = frames(lo, hi);
    let mut sum = 0.0;
    let evidence: Vec<f64> = span
        .clone()
        .map(|i| {
            sum += onset[i] * (r1[slot(i, g1.first_beat, g1.beat)] - r2[slot(i, start2, g2.beat)]);
            sum
        })
        .collect();
    let bar2 = 4.0 * g2.beat;
    let time = (-40..=40).map(|k| start2 + k as f64 * bar2).filter(|t| *t > lo + 2.0 && *t < hi - 2.0).max_by(|a, b| {
        let e = |t: f64| evidence[((t * fps) as usize).saturating_sub(span.start).min(evidence.len() - 1)];
        e(*a).total_cmp(&e(*b))
    })?;
    let (p1, mut p2) = (analyze_part(&cut(0.0, time), range), analyze_part(&cut(time, whole.duration), range));
    let same = |a: f64, b: f64| (a / b - 1.0).abs() < 0.01;
    if !same(p1.beat, g1.beat) || !same(p2.beat, g2.beat) {
        return None; // a part too short or loose to hold its own grid
    }
    if same(p1.beat, p2.beat) {
        // One tempo, one rhythm: the kick stands in the same place of it on
        // both sides. A part whose own grid is weaker can sit on something
        // else (Scrap Attack's second: on the bass a third of a beat after the
        // kick), so turn it until the two rhythms line up.
        let one = rhythm(p1.first_beat, p1.beat, 0.0, time - margin);
        let two = rhythm(time + p2.first_beat, p2.beat, time + margin, whole.duration);
        let fit = |k: usize| (0..SLOTS).map(|i| one[i] * two[(i + k) % SLOTS]).sum::<f64>();
        let turn = (0..SLOTS).max_by(|a, b| fit(*a).total_cmp(&fit(*b))).unwrap_or(0);
        if turn != 0 && p1.grid_conf > p2.grid_conf {
            let turn = if turn > SLOTS / 2 { turn as f64 - SLOTS as f64 } else { turn as f64 };
            let moved = turn / SLOTS as f64 * p2.beat;
            let part = cut(time, whole.duration);
            let moved = moved + kick_phase_offset(&part.samples, rate, p2.beat, p2.first_beat + moved, 0.05).0;
            p2.first_beat += moved;
            p2.downbeat0 += moved;
        }
        // And the second part must really be off the first one's beat.
        let off = (time + p2.first_beat - p1.first_beat) / p1.beat;
        if (off - off.round()).abs() < 0.2 {
            return None;
        }
    }
    // The second part's bar 0 sits on its first downbeat, at most a bar in.
    let time = time + p2.downbeat0;
    let bar = ((time - p1.downbeat0) / (4.0 * p1.beat)).round() as u32;
    if bar < 8 || p2.bars < 8 {
        return None;
    }
    // Each part's energies are relative to its own loud parts; bring both to the louder one's.
    let top = p1.loudness.max(p2.loudness);
    let level = |p: &Analysis| (0.65 * (top - p.loudness) / 24.0).clamp(0.0, 0.5) as f32;
    let (l1, l2) = (level(&p1), level(&p2));
    let mut bar_energy: Vec<f32> =
        (0..bar as usize).map(|b| p1.bar_energy.get(b).or(p1.bar_energy.last()).map_or(0.0, |e| (e - l1).max(0.0))).collect();
    bar_energy.extend(p2.bar_energy.iter().map(|e| (e - l2).max(0.0)));
    let mut sections: Vec<Section> = p1.sections.iter().filter(|s| s.start < bar).cloned().collect();
    sections.iter_mut().for_each(|s| s.energy = (s.energy - l1).max(0.0));
    if let Some(s) = sections.last_mut() {
        s.end = bar;
    }
    sections.extend(p2.sections.iter().enumerate().map(|(i, s)| Section {
        start: if i == 0 { bar } else { s.start + bar },
        end: s.end + bar,
        energy: (s.energy - l2).max(0.0),
        kind: s.kind,
    }));
    let bars_of = |a: &[f32], b: &[f32]| -> Vec<f32> {
        (0..bar as usize).map(|i| a.get(i).or(a.last()).copied().unwrap_or(0.0)).chain(b.iter().copied()).collect()
    };
    let (bar_bass, bar_drums) = (bars_of(&p1.bar_bass, &p2.bar_bass), bars_of(&p1.bar_drums, &p2.bar_drums));
    let joined = |a: &[u32], b: &[u32]| a.iter().copied().filter(|x| x + 4 <= bar).chain(b.iter().map(|x| x + bar)).collect::<Vec<u32>>();
    // Named again as one song: the first part's outro is not the song's.
    let (drops, outro_bar) = (joined(&p1.drops, &p2.drops), bar + p2.outro_bar);
    name_sections(&mut sections, &drops, outro_bar, &bar_bass, &bar_drums);
    let mut done = Analysis {
        bpm: p1.bpm,
        beat: p1.beat,
        first_beat: p1.first_beat,
        downbeat0: p1.downbeat0,
        grid_conf: p1.grid_conf.min(p2.grid_conf),
        bars: bar + p2.bars,
        start_bar: p1.start_bar,
        sections,
        drops,
        breaks: joined(&p1.breaks, &p2.breaks),
        outro_bar,
        bar_energy,
        bar_bass,
        bar_drums,
        change: Some(TempoChange { bar, time, beat: p2.beat }),
        ..whole.clone()
    };
    done.notes = notes(&note_frames(&sp), sp.fps(), &done);
    Some(done)
}

fn analyze_part(pcm: &Pcm, bpm_range: Option<(f64, f64)>) -> Analysis {
    let x = &pcm.samples;
    let rate = pcm.rate;
    let dur = x.len() as f64 / rate as f64;
    let sp = stft(x, rate);
    let fps = sp.fps();
    let nfr = sp.frames;

    let onset = detrend(&flux(&sp, 0, BINS), fps as usize);
    let low_bins = sp.bin_of(150.0) + 1;
    let low_on = detrend(&flux(&sp, 0, low_bins), fps as usize);

    // A genre hint is a *soft* prior: it tilts the scoring toward the genre's
    // tempo range without excluding the rest. Measured on a real 157-track
    // library against librosa: a hard restriction to the hinted range forced a
    // ~172 BPM collab into "house tempo" (116) just because one listed artist
    // is a house artist; octave folding alone missed 3:2 errors. The prior
    // keeps strong evidence winning and breaks ties the genre's way.
    let (center, width) = match bpm_range {
        Some((lo, hi)) => ((lo * hi).sqrt(), 0.45),
        None => (125.0, 1.0),
    };
    let bpm0 = estimate_tempo(&onset, fps, center, width);
    let mut fit = fit_grid(&onset, bpm0, fps);
    let undotted = undot_tempo(&onset, &low_on, fit.0, fps, center, width);
    if undotted != fit.0 {
        fit = fit_grid(&onset, undotted, fps);
    }
    let faster = beats_count(&onset, &low_on, fit.0, fps);
    if faster != fit.0 {
        fit = fit_grid(&onset, faster, fps);
    }
    let (bpm, phase_t, grid_conf) = fit;
    // The kicks then correct a tempo the onset fit got slightly wrong.
    let (beat, phase_t) = refine_tempo_by_kicks(x, rate as f64, 60.0 / bpm, phase_t);
    let bpm = 60.0 / beat;
    // Pin the grid to the kicks themselves. The fit above works on 23 ms
    // frames of a 93 ms-window flux, corrected by one average lag; measured on
    // a real library its error ran from -60 to +51 ms per track, so two
    // "beatmatched" decks could flam by 110 ms. Only where the kicks are
    // clear (sharpness), else the fit stands.
    let (d, sharp) = kick_phase_offset(x, rate as f64, beat, phase_t, (0.25 * beat).min(0.125));
    let mut phase_t = if sharp >= KICK_SHARPNESS { phase_t + d } else { phase_t };
    let part = kick_part(x, rate as f64, beat, phase_t);
    if part > 0.0 {
        phase_t += part * beat;
        // Pin to the kicks, which rarely sit exactly between the hats.
        // A quarter-beat move came from a syncopated reading, so it is the
        // rougher one ("Flashing Lights": the kick was 83 ms further on).
        let range = if part == 0.5 { 0.04 } else { (0.2 * beat).min(0.12) };
        let (d, _) = kick_phase_offset(x, rate as f64, beat, phase_t, range);
        phase_t = (phase_t + d).rem_euclid(beat);
    }
    while phase_t < 0.0 {
        phase_t += beat;
    }

    // Downbeat: the beat phase (mod 4) where the kick lands hardest, plus where
    // energy rises (sections start on a "one").
    let frame_rms: Vec<f64> = (0..nfr).map(|f| (sp.row(f).iter().map(|v| (*v as f64).powi(2)).sum::<f64>() / BINS as f64).sqrt()).collect();
    let mut beats_t = vec![];
    let mut t = phase_t;
    while t < dur {
        beats_t.push(t);
        t += beat;
    }
    let bf: Vec<usize> = beats_t.iter().map(|t| ((t * fps) as usize).min(nfr - 1)).collect();
    let low_at: Vec<f64> = bf.iter().map(|&f| low_on[f.saturating_sub(2)..(f + 3).min(nfr)].iter().cloned().fold(0.0, f64::max)).collect();
    let span = ((beat * fps) as usize).max(1);
    let rms_at: Vec<f64> = bf.iter().map(|&f| frame_rms[f..(f + span).min(nfr)].iter().sum::<f64>() / span as f64).collect();
    let rise: Vec<f64> =
        (0..rms_at.len()).map(|i| if i == 0 { 0.0 } else { ((rms_at[i] + 1e-6).ln() - (rms_at[i - 1] + 1e-6).ln()).max(0.0) }).collect();
    let avg = |v: &[f64]| v.iter().sum::<f64>() / v.len().max(1) as f64;
    let (lm, rm) = (avg(&low_at), avg(&rise));
    let bass = Bass { sub: sub_db_per_beat(&sp, &beats_t, beat, 1.0), head: sub_db_per_beat(&sp, &beats_t, beat, 0.5) };
    let downness = |p: usize| {
        let l: Vec<f64> = low_at.iter().skip(p).step_by(4).cloned().collect();
        let r: Vec<f64> = rise.iter().skip(p).step_by(4).cloned().collect();
        avg(&l) / (lm + 1e-9) + 1.5 * avg(&r) / (rm + 1e-9)
    };
    let dphase = (0..4).max_by(|a, b| downness(*a).total_cmp(&downness(*b))).unwrap_or(0);
    let snare_on = detrend(&flux(&sp, sp.bin_of(1500.0), sp.bin_of(6000.0)), fps as usize);
    let peaks = |on: &[f64]| -> Vec<f64> {
        bf.iter().map(|&f| on[f.saturating_sub(2)..(f + 3).min(nfr)].iter().cloned().fold(0.0, f64::max)).collect()
    };
    let snare_at = peaks(&snare_on);
    let sm = avg(&snare_at);
    let hit_at = |i: usize| low_at.get(i).map_or(0.0, |l| l / (lm + 1e-9) + snare_at[i] / (sm + 1e-9));
    let first_down = beats_t.get(dphase).copied().unwrap_or(phase_t);
    let bar = 4.0 * beat;
    let mut downbeat0 = first_down - (first_down / bar).floor() * bar;

    // Bar structure for a downbeat: features, energy, drops (snapped to where
    // the sub-bass returns: in DnB the build is as loud as the drop, and the
    // full-band curve put drops 4-8 bars late), breaks, sections.
    let hi_bin = sp.bin_of(4000.0);
    let beat_idx = |db0: f64| ((db0 - phase_t) / beat).round() as i64;
    let structure = |downbeat0: f64| {
        let mut feats: Vec<[f64; 4]> = vec![];
        let mut t = downbeat0;
        while t < dur - bar * 0.5 {
            let (a, b) = ((t * fps) as usize, (((t + bar) * fps) as usize).min(nfr));
            let rows = if b > a { a..b } else { nfr.saturating_sub(2)..nfr };
            let n = rows.len().max(1) as f64;
            let (mut e, mut lo, mut hi) = (0f64, 0f64, 0f64);
            for f in rows.clone() {
                let r = sp.row(f);
                e += r.iter().map(|v| (*v as f64).powi(2)).sum::<f64>() / BINS as f64;
                lo += r[..low_bins * 2].iter().map(|v| *v as f64).sum::<f64>() / (low_bins * 2) as f64;
                hi += r[hi_bin..].iter().map(|v| *v as f64).sum::<f64>() / (BINS - hi_bin) as f64;
            }
            let fl = if b > a { onset[a..b].iter().sum::<f64>() / (b - a) as f64 } else { 0.0 };
            feats.push([10.0 * (e / n + 1e-18).log10(), 20.0 * (lo / n + 1e-9).log10(), 20.0 * (hi / n + 1e-9).log10(), fl]);
            t += bar;
        }
        if feats.is_empty() {
            feats.push([-90.0, -90.0, -90.0, 0.0]);
        }
        let rms_db: Vec<f32> = feats.iter().map(|f| f[0] as f32).collect();
        let top = percentile(&rms_db, 95.0);
        // 0..1 relative energy; 0 = 24 dB below the loud parts.
        let rms_e: Vec<f32> = rms_db.iter().map(|d| ((d - (top - 24.0)) / 24.0).clamp(0.0, 1.0)).collect();
        let fmax = feats.iter().map(|f| f[3]).fold(0.0, f64::max) + 1e-9;
        let bar_energy: Vec<f32> =
            rms_e.iter().zip(&feats).map(|(r, f)| (0.65 * r + 0.35 * (f[3] / fmax) as f32).clamp(0.0, 1.0)).collect();
        let start_bar = rms_e.iter().position(|v| *v > 0.25).unwrap_or(0);
        let (drops, breaks) = drops_breaks(&bar_energy, start_bar);
        let (drops, votes) = refine_drops(&drops, &bass, beat_idx(downbeat0), &bar_energy, start_bar);
        (feats, bar_energy, start_bar, drops, breaks, votes)
    };
    let (mut feats, mut bar_energy, mut start_bar, mut drops, mut breaks, votes) = structure(downbeat0);
    // A drop slams on the "one". When the drops' bass consistently lands on
    // another beat (measured: a DnB track whose drop hit on beat 2, so its
    // double drops landed a beat off), the bar line is off by that much:
    // move it and measure again.
    let total: f64 = votes.iter().sum();
    if let Some((k, w)) = votes.iter().enumerate().max_by(|a, b| a.1.total_cmp(b.1)) {
        if k != 0 && total > 0.0 && *w >= 0.6 * total && *w >= 25.0 {
            let shift = if k == 3 { -1.0 } else { k as f64 };
            downbeat0 = (downbeat0 + shift * beat).rem_euclid(bar);
            (feats, bar_energy, start_bar, drops, breaks, _) = structure(downbeat0);
        }
    }
    // The bar line can't be on the backbeat, wherever the kicks and the drops
    // put it: if it is, take the better of its two neighbours.
    let at = beat_idx(downbeat0).rem_euclid(4) as usize;
    if on_backbeat(low_at.get(at..).unwrap_or(&[]), snare_at.get(at..).unwrap_or(&[])) {
        let shift = if downness((at + 1) % 4) >= downness((at + 3) % 4) { beat } else { -beat };
        downbeat0 = (downbeat0 + shift).rem_euclid(bar);
        (feats, bar_energy, start_bar, drops, breaks, _) = structure(downbeat0);
    }
    let nb = feats.len();
    // Each bar's bass and drums against the track's own full level.
    let lows: Vec<f32> = feats.iter().map(|f| f[1] as f32).collect();
    let full = percentile(&lows, 90.0);
    let bar_bass: Vec<f32> = lows.iter().map(|d| ((d - full + 15.0) / 15.0).clamp(0.0, 1.0)).collect();
    let first = beat_idx(downbeat0);
    let hits: Vec<f32> =
        (0..nb as i64).map(|b| (0..4).filter_map(|k| usize::try_from(first + b * 4 + k).ok()).map(hit_at).sum::<f64>() as f32).collect();
    let full = percentile(&hits, 80.0).max(1e-9);
    let bar_drums: Vec<f32> = hits.iter().map(|h| (h / full).clamp(0.0, 1.0)).collect();
    let drops = with_bass_returns(drops, &bar_energy, &bar_bass, &bar_drums, start_bar);
    let outro_bar = outro_start(&breaks, &drops, &bar_energy, &bar_bass, &bar_drums, start_bar);
    // The outro is a section of its own: without the boundary a last drop ran
    // to the end of the file and 37 of 157 real tracks showed no outro.
    let extra: Vec<u32> = drops.iter().chain(&breaks).chain([&outro_bar]).cloned().collect();
    let mut secs = sections(&feats, &bar_energy, start_bar, &extra);
    name_sections(&mut secs, &drops, outro_bar, &bar_bass, &bar_drums);

    let heard = note_frames(&sp);
    let (key_name, camelot, key_conf) = key(&heard);
    let peak_db = 20.0 * (x.iter().fold(0f32, |m, v| m.max(v.abs())) as f64 + 1e-9).log10();
    let loudness = loud_parts_lufs(x, rate as f64);
    let gain_db = norm_gain(loudness, peak_db);

    let mut spec_mean = vec![0f64; BINS];
    for f in 0..nfr {
        for (m, v) in spec_mean.iter_mut().zip(sp.row(f)) {
            *m += *v as f64;
        }
    }
    let centroid = spec_mean.iter().enumerate().map(|(k, v)| v * k as f64 * sp.rate / NFFT as f64).sum::<f64>()
        / (spec_mean.iter().sum::<f64>() + 1e-9);
    let om = avg(&onset);
    let osd = (onset.iter().map(|v| (v - om).powi(2)).sum::<f64>() / onset.len() as f64).sqrt();
    let onset_rate = onset.iter().filter(|v| **v > om + osd).count() as f64 / onset.len() as f64 * fps;

    let mut done = Analysis {
        version: ANALYSIS_VERSION,
        duration: dur,
        bpm: (bpm * 1000.0).round() / 1000.0,
        beat,
        first_beat: phase_t,
        downbeat0,
        grid_conf,
        key: key_name,
        camelot,
        key_conf,
        bars: nb as u32,
        start_bar: start_bar as u32,
        sections: secs,
        drops,
        breaks,
        outro_bar,
        bar_energy: bar_energy.iter().map(|v| (v * 1000.0).round() / 1000.0).collect(),
        bar_bass: bar_bass.iter().map(|v| (v * 100.0).round() / 100.0).collect(),
        bar_drums: bar_drums.iter().map(|v| (v * 100.0).round() / 100.0).collect(),
        gain_db,
        loudness,
        peak_db,
        centroid,
        onset_rate,
        wave: overview(&sp, x, low_bins.max(1), hi_bin),
        change: None,
        notes: vec![],
        tone: tone(&sp),
    };
    done.notes = notes(&heard, sp.fps(), &done);
    done
}

fn overview(sp: &Spectrum, x: &[f32], _low: usize, hi_bin: usize) -> WaveOverview {
    const COLS: usize = 1200;
    let mid_bin = sp.bin_of(250.0);
    let band = |a: usize, b: usize| -> Vec<u8> {
        let per_frame: Vec<f64> =
            (0..sp.frames).map(|f| sp.row(f)[a..b].iter().map(|v| *v as f64).sum::<f64>() / (b - a).max(1) as f64).collect();
        let cols: Vec<f64> = (0..COLS)
            .map(|c| {
                let (s, e) = (c * sp.frames / COLS, ((c + 1) * sp.frames / COLS).max(c * sp.frames / COLS + 1).min(sp.frames));
                per_frame[s..e].iter().sum::<f64>() / (e - s).max(1) as f64
            })
            .collect();
        let mut sorted = cols.clone();
        sorted.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let p99 = sorted[(0.99 * (COLS - 1) as f64) as usize] + 1e-9;
        cols.iter().map(|v| ((v / p99).clamp(0.0, 1.0) * 255.0) as u8).collect()
    };
    let n = x.len();
    let peaks: Vec<f32> = (0..COLS)
        .map(|c| x[c * n / COLS..((c + 1) * n / COLS).max(c * n / COLS + 1).min(n)].iter().fold(0f32, |m, v| m.max(v.abs())))
        .collect();
    let pmax = peaks.iter().cloned().fold(1e-9, f32::max);
    WaveOverview {
        low: band(0, mid_bin),
        mid: band(mid_bin, hi_bin),
        high: band(hi_bin, BINS),
        peak: peaks.iter().map(|p| ((p / pmax) * 255.0) as u8).collect(),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// Synthetic track with known tempo/offset/structure; mirrors the
    /// prototype's generator so the measured numbers in comments still apply.
    pub fn synth(bpm: f64, offset: f64, layout: &[(&str, usize)], rate: u32, seed: u64) -> Pcm {
        let beat = 60.0 / bpm;
        let bar = 4.0 * beat;
        let total = offset + layout.iter().map(|l| l.1).sum::<usize>() as f64 * bar + 2.0;
        let mut y = vec![0f32; (total * rate as f64) as usize];
        let mut rng = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
        let mut noise = move || {
            rng = rng.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            ((rng >> 33) as f32 / (1u64 << 31) as f32) * 2.0 - 1.0
        };
        let sr = rate as f32;
        let add = |y: &mut Vec<f32>, start: usize, len: usize, f: &mut dyn FnMut(f32) -> f32| {
            for i in 0..len {
                if start + i < y.len() {
                    y[start + i] += f(i as f32 / sr);
                }
            }
        };
        let mut t0 = offset;
        for (sec, n) in layout {
            for b in 0..*n {
                for s in 0..16 {
                    let st = ((t0 + b as f64 * bar + s as f64 * beat / 4.0) * rate as f64) as usize;
                    if (*sec == "drop" || *sec == "intro" || *sec == "outro") && s % 2 == 0 {
                        add(&mut y, st, 3000, &mut |t| noise() * (-t * 60.0).exp() * 0.25);
                    }
                    let kick = |amp: f32| {
                        move |t: f32| {
                            let ph = 2.0 * std::f32::consts::PI * (50.0 * t + 120.0 / 35.0 * (1.0 - (-t * 35.0).exp()));
                            ph.sin() * (-t * 7.0).exp() * amp
                        }
                    };
                    if *sec == "drop" {
                        if s == 0 || s == 10 {
                            add(&mut y, st, 12000, &mut kick(0.9));
                        }
                        if s == 4 || s == 12 {
                            add(&mut y, st, 8000, &mut |t| {
                                (noise() * 0.6 + (2.0 * std::f32::consts::PI * 190.0 * t).sin() * 0.5) * (-t * 18.0).exp() * 0.6
                            });
                        }
                    }
                    if (*sec == "intro" || *sec == "outro") && s % 4 == 0 && b % 2 == 0 {
                        add(&mut y, st, 12000, &mut kick(0.5));
                    }
                    if *sec == "build" && s % (if b < 4 { 4 } else { 1 }) == 0 {
                        let amp = 0.2 + 0.5 * b as f32 / *n as f32;
                        add(&mut y, st, 4000, &mut |t| noise() * (-t * 18.0).exp() * amp);
                    }
                }
            }
            t0 += *n as f64 * bar;
        }
        let peak = y.iter().fold(1e-9f32, |m, v| m.max(v.abs()));
        y.iter_mut().for_each(|v| *v = *v / peak * 0.9);
        Pcm { samples: y, rate }
    }

    pub const LAYOUT: [(&str, usize); 7] =
        [("intro", 16), ("build", 8), ("drop", 32), ("break", 16), ("build", 8), ("drop", 32), ("outro", 16)];

    #[test]
    fn sections_are_named_after_what_they_do() {
        let a = analyze_pcm(&synth(174.0, 0.5, &LAYOUT, 22_050, 3), Some((160.0, 180.0)));
        assert_eq!(a.bar_bass.len(), a.bars as usize);
        assert_eq!(a.bar_drums.len(), a.bars as usize);
        for d in &a.drops {
            let s = a.sections.iter().find(|s| (s.start..s.end).contains(d)).unwrap();
            assert_eq!(s.kind, SectionKind::Drop);
        }
        assert!(
            a.sections.iter().any(|s| matches!(s.kind, SectionKind::Break | SectionKind::Build | SectionKind::Intro)),
            "{:?}",
            a.sections
        );
    }

    #[test]
    fn a_bar_line_on_the_backbeat_is_noticed() {
        let beats = |pat: [f64; 4]| -> Vec<f64> { (0..200).map(|i| pat[i % 4]).collect() };
        let (kick, snare) = ([1.0, 0.1, 0.8, 0.1], [0.1, 1.0, 0.1, 1.0]);
        assert!(!on_backbeat(&beats(kick), &beats(snare)));
        assert!(on_backbeat(&beats([0.1, 1.0, 0.1, 0.8]), &beats([1.0, 0.1, 1.0, 0.1])));
        // Four on the floor says nothing about the bar.
        assert!(!on_backbeat(&beats([1.0; 4]), &beats([1.0, 0.1, 1.0, 0.1])));
    }

    #[test]
    fn tempo_grid_and_downbeat_are_exact_on_dnb() {
        let a = analyze_pcm(&synth(174.0, 1.37, &LAYOUT, 22_050, 1), Some((160.0, 180.0)));
        assert!((a.bpm - 174.0).abs() < 0.02, "bpm {}", a.bpm);
        // Downbeat at 1.37 s folds to 1.37 mod bar (1.379 s) = 1.37.
        let bar = 4.0 * a.beat;
        let err = ((a.downbeat0 - 1.37 % bar + bar / 2.0).rem_euclid(bar) - bar / 2.0).abs();
        assert!(err < 0.03, "downbeat {} err {}", a.downbeat0, err);
        assert!(a.grid_conf > 2.0, "grid_conf {}", a.grid_conf);
    }

    #[test]
    fn kicks_correct_a_tempo_a_few_hundredths_off() {
        // 0.05 BPM off drifts ~55 ms over this track: the grid starts on the
        // kicks and ends a 16th-of-a-beat away from them.
        let pcm = synth(174.0, 1.37, &LAYOUT, 22_050, 1);
        let (beat, phase) = refine_tempo_by_kicks(&pcm.samples, 22_050.0, 60.0 / 174.05, 1.37);
        assert!((60.0 / beat - 174.0).abs() < 0.01, "bpm {}", 60.0 / beat);
        assert!((phase - 1.37).abs() < 0.005, "phase {phase}");
        // A grid that is already right is left alone.
        let (b2, p2) = refine_tempo_by_kicks(&pcm.samples, 22_050.0, 60.0 / 174.0, 1.37);
        assert_eq!((b2, p2), (60.0 / 174.0, 1.37));
    }

    #[test]
    fn a_bass_pushed_an_eighth_early_still_drops_on_the_one() {
        // DnB drops often bring the sub in an eighth before the bar. The
        // analyser used to hear that as a slam a beat early and moved the
        // bar line, so double drops landed a beat apart.
        let (bpm, off, rate) = (174.0, 1.37, 22_050u32);
        let mut pcm = synth(bpm, off, &LAYOUT, rate, 1);
        let (beat, bar) = (60.0 / bpm, 240.0 / bpm);
        for (from, to) in [(24.0, 56.0), (80.0, 112.0)] {
            let (s, e) = (((off + from * bar - beat / 2.0) * rate as f64) as usize, ((off + to * bar) * rate as f64) as usize);
            for i in s..e.min(pcm.samples.len()) {
                pcm.samples[i] += 0.35 * (2.0 * std::f32::consts::PI * 45.0 * i as f32 / rate as f32).sin();
            }
        }
        let a = analyze_pcm(&pcm, Some((160.0, 180.0)));
        assert!(a.drops.contains(&24) && a.drops.contains(&80), "drops {:?}", a.drops);
        let err = ((a.downbeat0 - off % bar + bar / 2.0).rem_euclid(bar) - bar / 2.0).abs();
        assert!(err < 0.03, "the bar line must stay put: downbeat {} err {err}", a.downbeat0);
    }

    #[test]
    fn structure_finds_both_drops_on_house() {
        let a = analyze_pcm(&synth(124.0, 0.5, &LAYOUT, 22_050, 3), None);
        assert!((a.bpm - 124.0).abs() < 0.02, "bpm {}", a.bpm);
        assert_eq!(a.drops, vec![24, 80], "drops {:?} sections {:?}", a.drops, a.sections);
        assert!(a.breaks.contains(&56), "breaks {:?}", a.breaks);
    }

    #[test]
    fn loudness_matches_bs1770_on_a_sine() {
        // A 997 Hz sine at -20 dBFS on both channels reads -20 LUFS.
        let rate = 22_050.0;
        let x: Vec<f32> = (0..(rate as usize * 10)).map(|i| 0.1 * (std::f64::consts::TAU * 997.0 * i as f64 / rate).sin() as f32).collect();
        let l = loud_parts_lufs(&x, rate);
        assert!((l + 20.0).abs() < 0.25, "{l} LUFS");
    }

    #[test]
    fn gain_brings_quiet_and_loud_masters_to_the_target() {
        let mut quiet = synth(124.0, 0.5, &LAYOUT, 22_050, 3);
        quiet.samples.iter_mut().for_each(|v| *v *= 0.5);
        let q = analyze_pcm(&quiet, None);
        // Lifted to the target, or as far as the peak ceiling allows.
        let at_target = (q.loudness + q.gain_db - TARGET_LUFS).abs() < 0.1;
        let at_ceiling = (q.peak_db + q.gain_db - BOOST_PEAK_CEIL_DB).abs() < 0.1;
        assert!(q.gain_db > 5.0 && (at_target || at_ceiling), "quiet: {} + {} (peak {})", q.loudness, q.gain_db, q.peak_db);
        assert!(q.peak_db + q.gain_db <= BOOST_PEAK_CEIL_DB + 1e-9);
        // A hot master is cut, never limited by its peak.
        assert!((norm_gain(-5.0, 2.5) - (TARGET_LUFS + 5.0)).abs() < 1e-9);
        // A boost stops where the peak would pass the ceiling.
        assert!((norm_gain(-16.0, 0.0) - BOOST_PEAK_CEIL_DB).abs() < 1e-9);
    }

    #[test]
    fn a_dotted_tempo_is_corrected_and_a_right_one_kept() {
        let fps = 43.0;
        // Onsets every `period` frames, each a small bump.
        let train = |period: f64| -> Vec<f64> {
            let mut v = vec![0.0; 6000];
            let mut t = 5.0;
            while t < 5990.0 {
                v[t as usize] += 1.0;
                v[t as usize + 1] += 0.5;
                t += period;
            }
            v
        };
        let beat = 60.0 * fps / 175.0;
        // Eighths with the beat accented, as in any real groove.
        let hats: Vec<f64> = train(beat / 2.0).iter().zip(&train(beat)).map(|(h, k)| h + 0.5 * k).collect();
        let fixed = undot_tempo(&hats, &hats, 175.0 / 1.5, fps, 125.0, 1.0);
        assert!((fixed - 175.0).abs() < 1e-6, "{fixed}");
        assert_eq!(undot_tempo(&hats, &hats, 175.0, fps, 125.0, 1.0), 175.0);
        // Triplet hats over a kick on every beat are a rhythm, not a wrong tempo.
        let b = 60.0 * fps / 128.0;
        let kick = train(b);
        let mix: Vec<f64> = train(b / 3.0).iter().zip(&kick).map(|(h, k)| 0.6 * h + 2.0 * k).collect();
        assert_eq!(undot_tempo(&mix, &kick, 128.0, fps, 125.0, 1.0), 128.0);
    }

    #[test]
    fn a_tempo_is_told_by_eight_beats_not_one() {
        let fps = 43.0;
        let hits = |at: &dyn Fn(usize) -> Vec<(f64, f64)>, beat: f64| -> Vec<f64> {
            let mut v = vec![0.0; 6000];
            for bar in 0.. {
                for (b, loud) in at(bar) {
                    let t = 5.0 + (bar as f64 * 4.0 + b) * beat;
                    if t > 5990.0 {
                        return v;
                    }
                    v[t as usize] += loud;
                    v[t as usize + 1] += 0.5 * loud;
                }
            }
            v
        };
        // Drum & bass: kick, snare, a kick on the "and" of three, snare.
        let bar = |_| vec![(0.0, 1.0), (1.0, 0.8), (2.5, 0.9), (3.0, 0.8)];
        let dnb = hits(&bar, 60.0 * fps / 174.0);
        let near = |a: f64, b: f64| (a / b - 1.0).abs() < 0.001;
        assert!(near(beats_count(&dnb, &dnb, 116.0, fps), 174.0), "read at two thirds");
        assert!(near(beats_count(&dnb, &dnb, 174.0 * 0.75, fps), 174.0), "read at three quarters");
        for right in [174.0, 87.0] {
            assert_eq!(beats_count(&dnb, &dnb, right, fps), right);
        }
        let house = hits(&|_| (0..8).map(|i| (i as f64 / 2.0, if i % 2 == 0 { 1.0 } else { 0.6 })).collect(), 60.0 * fps / 126.0);
        assert_eq!(beats_count(&house, &house, 126.0, fps), 126.0);
    }

    #[test]
    fn a_track_that_switches_tempo_gets_two_grids() {
        let layout = [("intro", 8), ("drop", 32), ("outro", 8)];
        let mut x = synth(138.0, 0.3, &layout, 22_050, 1);
        // Cut on a bar line, then on at 174 from its own first downbeat.
        let at = 0.3 + 48.0 * 4.0 * 60.0 / 138.0;
        x.samples.truncate((at * 22_050.0) as usize);
        x.samples.extend(synth(174.0, 0.0, &LAYOUT, 22_050, 2).samples);
        let a = analyze_pcm(&x, None);
        let c = a.change.expect("the switch is found");
        assert!((a.bpm - 138.0).abs() < 0.1 && (60.0 / c.beat - 174.0).abs() < 0.1, "{} -> {}", a.bpm, 60.0 / c.beat);
        let bar2 = 4.0 * c.beat;
        let off = (c.time - at) / bar2;
        assert!((off - off.round()).abs() < 0.03 && off.abs() < 4.1, "switch {:.3} s, really {at:.3}", c.time);
        assert!((a.bar_time(c.bar) - c.time).abs() < 1e-9 && a.bar_energy.len() == a.bars as usize);
        assert!(a.sections.windows(2).all(|w| w[0].end == w[1].start), "{:?}", a.sections);
        assert!((a.bpm_at(0) - 138.0).abs() < 0.1 && (a.exit_bpm() - 174.0).abs() < 0.1);
        assert!(analyze_pcm(&synth(128.0, 0.4, &LAYOUT, 22_050, 5), None).change.is_none());
    }

    #[test]
    fn a_beat_that_starts_again_elsewhere_gets_a_second_grid() {
        let beat = 60.0 / 150.0;
        let mut x = synth(150.0, 0.3, &LAYOUT, 22_050, 3);
        // The same tempo goes on 0.45 of a beat late.
        let at = 0.3 + (LAYOUT.iter().map(|l| l.1).sum::<usize>() as f64 * 4.0 + 0.45) * beat;
        x.samples.resize((at * 22_050.0) as usize, 0.0);
        x.samples.extend(synth(150.0, 0.0, &LAYOUT, 22_050, 4).samples);
        let a = analyze_pcm(&x, None);
        let c = a.change.expect("the jump is found");
        assert!((60.0 / c.beat - 150.0).abs() < 0.1 && (a.bpm - 150.0).abs() < 0.1);
        let off = (c.time - at) / beat;
        assert!((off - off.round()).abs() < 0.06 && off.abs() < 17.0, "restarts at {:.3} s, really {at:.3}", c.time);
    }

    #[test]
    fn a_grid_on_the_offbeat_hats_is_spotted() {
        let (rate, beat) = (22050.0f64, 60.0 / 126.0);
        // Kicks at 0.1 s + k beats, louder and sharper open hats between them.
        let mut seed = 1u32;
        let x: Vec<f32> = (0..(rate * 60.0) as usize)
            .map(|i| {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                let noise = seed as f64 / u32::MAX as f64 - 0.5;
                let since = |off: f64| (i as f64 / rate - 0.1 - off).rem_euclid(beat);
                let (k, h) = (since(0.0), since(beat / 2.0));
                let body = (2.0 * std::f64::consts::PI * 55.0 * k).sin() * (-k / 0.09).exp();
                let knock = (2.0 * std::f64::consts::PI * 700.0 * k).sin() * (-k / 0.01).exp();
                (0.4 * body + 0.2 * knock + 0.5 * noise * (-h / 0.04).exp()) as f32
            })
            .collect();
        for (off, part) in [(0.0, 0.0), (0.5, 0.5), (0.25, 0.75), (0.75, 0.25)] {
            assert_eq!(kick_part(&x, rate, beat, 0.1 + off * beat), part, "grid {off} of a beat late");
        }
    }

    #[test]
    fn octave_hint_folds_half_time_reading() {
        let a = analyze_pcm(&synth(172.0, 0.2, &LAYOUT, 22_050, 2), Some((160.0, 180.0)));
        assert!((a.bpm - 172.0).abs() < 0.02, "bpm {}", a.bpm);
    }
}

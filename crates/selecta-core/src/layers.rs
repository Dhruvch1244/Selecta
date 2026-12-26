//! Layers: a loop of one song played over another on the extra decks (C, D).
//!
//! What a DJ with more than two decks does: a sung hook from an earlier
//! track comes back over a later one (callback), the next track's hook is
//! teased over the current one before it arrives (tease), a signature loop
//! keeps returning through the set (anthem), or a loop from a song that is
//! not even in the set rides several tracks (tool: one famous bassline over
//! a run of drum & bass). Vocal layers loop the vocal stem; riff layers loop
//! a drop's instrumental and swap out the host's own bass. The engine
//! time-stretches and key-shifts every loop to the host as it plays.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::analysis::Analysis;
use crate::harmony;
use crate::intent::Intent;
use crate::planner::{
    break_cut_of, camelot_score, phrases, pull_up_of, shift_camelot, vocal_hook, vox, Candidate, Rng, SetTrack, TransitionKind,
};

#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum LayerKind {
    /// From a track that already played.
    Callback,
    /// From the next track, before it comes in.
    Tease,
    /// The set's recurring loop (the same source over several tracks).
    Anthem,
    /// From a library track that isn't in the set.
    Tool,
}

#[derive(Serialize, Deserialize, TS, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum LayerPart {
    /// The source's vocal stem; the host's vocals are ducked.
    Vocal,
    /// The source's drop, vocals removed; the host's bass is swapped out.
    Riff,
    /// A third track's drop joining a double drop a phrase in (a triple
    /// drop): its synths and lead only, in place of the outgoing's. Its bass,
    /// drums and vocal are cut: the double drop already has them.
    Drop,
}

impl LayerPart {
    pub fn from_id(s: &str) -> Option<Self> {
        match s {
            "vocal" | "vocals" | "hook" | "acapella" => Some(Self::Vocal),
            "riff" | "bass" | "bassline" | "instrumental" | "beat" => Some(Self::Riff),
            "drop" | "triple" | "triple_drop" => Some(Self::Drop),
            _ => None,
        }
    }
}

#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Layer {
    pub kind: LayerKind,
    pub part: LayerPart,
    /// Source track.
    pub id: String,
    pub path: String,
    pub artist: String,
    pub title: String,
    /// Loop in source bars: `src_bars` bars from `src_bar`.
    pub src_bar: u32,
    pub src_bars: u32,
    /// Host bars the loop plays over: [from_bar, to_bar).
    pub from_bar: u32,
    pub to_bar: u32,
    /// Host beats per source beat (1, or 2 / 0.5 for a half/double-time vocal).
    pub beat_ratio: f64,
    /// Semitones the source is shifted to sit in the host's key.
    pub key_shift: i32,
    pub reason: String,
    /// Rides a transition (a double drop) rather than one track's solo
    /// bars: both decks' vocals make room for it.
    #[serde(default)]
    pub over_mix: bool,
    /// A voice that lands on a drop: played as it was sung, not cut up.
    #[serde(default)]
    pub sung: bool,
}

/// An AI request: loop `src`'s `part` over the tracks in `over`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct AiLayer {
    pub src: String,
    pub over: Vec<String>,
    pub part: Option<LayerPart>,
}

/// The loop a source offers for a part: (bar, bars).
pub fn material(c: &Candidate, part: LayerPart) -> Option<(u32, u32)> {
    let a = &c.analysis;
    match part {
        // Where its hook is sung (vocal stem required). The engine finds the
        // hook word in there and chops it into a rhythm (engine/chops.ts):
        // the whole phrase on repeat sounded like a stuck record.
        LayerPart::Vocal => vocal_hook(c).filter(|(b, n)| a.bpm_over(*b, b + n).is_some()),
        // The first 4 bars of a drop that is energetic and (when known) not sung over.
        LayerPart::Riff => a
            .drops
            .iter()
            .copied()
            .find(|d| {
                let e = &a.bar_energy;
                // A whole 8-bar riff phrase: 4 bars was heard as "too short".
                let (lo, hi) = (*d as usize, (*d as usize + 8).min(e.len()));
                *d + 12 < a.bars
                    && a.bpm_over(*d, *d + 8).is_some()
                    && hi > lo
                    && e[lo..hi].iter().sum::<f32>() / (hi - lo) as f32 >= 0.6
                    && c.vocals.as_ref().is_none_or(|_| vox(c, *d, *d + 8) < 0.3)
            })
            .map(|d| (d, 8)),
        // 8 bars of a full drop: bass and drums both rolling (the lead that
        // goes with them is what lands), on a steady grid, not sung over.
        LayerPart::Drop => a
            .drops
            .iter()
            .copied()
            .find(|d| {
                let (lo, hi) = (*d, *d + 8);
                let mean = |v: &[f32]| {
                    let r = &v[(lo as usize).min(v.len())..(hi as usize).min(v.len())];
                    r.iter().sum::<f32>() / r.len().max(1) as f32
                };
                hi + 4 < a.bars
                    && a.bpm_over(lo, hi).is_some()
                    && mean(&a.bar_energy) >= 0.65
                    && mean(&a.bar_bass) >= 0.7
                    && mean(&a.bar_drums) >= 0.7
                    && c.vocals.as_ref().is_none_or(|_| vox(c, lo, hi) < 0.3)
            })
            .map(|d| (d, 8)),
    }
}

/// (host beats per source beat, playback rate of the source) to sit on the
/// host's played tempo, or None when the stretch would be audible.
pub fn fit_tempo(src_bpm: f64, host_bpm: f64, part: LayerPart) -> Option<(f64, f64)> {
    let (ratios, win): (&[f64], f64) = match part {
        LayerPart::Vocal => (&[1.0, 2.0, 0.5], 0.12),
        // Drums and bass smear when stretched far, and don't sit half-time.
        LayerPart::Riff | LayerPart::Drop => (&[1.0], 0.08),
    };
    ratios
        .iter()
        .map(|m| (*m, host_bpm / (m * src_bpm)))
        .filter(|(_, r)| (r - 1.0).abs() <= win)
        .min_by(|a, b| (a.1 - 1.0).abs().total_cmp(&(b.1 - 1.0).abs()))
}

/// (semitones, harmonic score) for the source over the host's key. Riffs
/// carry a bassline, so they need confident keys and a real match.
pub fn fit_key(src: &Candidate, host: &SetTrack, host_a: &Analysis, part: LayerPart) -> Option<(i32, f64)> {
    // One semitone at most (two bends a voice or a lead audibly), none for a
    // third drop over two others.
    let reach = if part == LayerPart::Drop { 0 } else { 1 };
    // By the notes of the bars it is taken from, where they are known.
    if let Some((x, y)) = harmony::whole(host_a).zip(material(src, part).and_then(|(b, n)| harmony::over(&src.analysis, b, b + n))) {
        let (ks, score) = harmony::shift_for(&x, host.key_shift, &y, reach);
        return (score >= 0.85).then_some((ks, score - 0.06 * (ks as f64).abs()));
    }
    let hk = shift_camelot(&host.camelot, host.key_shift);
    let confident = src.analysis.key_conf >= 0.6 && host_a.key_conf >= 0.6;
    if !confident {
        // A guess at the key is how a loop ends up sung out of tune.
        return None;
    }
    let need = 0.85;
    (-reach..=reach)
        .map(|ks| (ks, camelot_score(&shift_camelot(&src.analysis.camelot, ks), &hk) - 0.06 * (ks as f64).abs()))
        .filter(|(ks, s)| *s + 0.06 * (*ks as f64).abs() >= need)
        .max_by(|a, b| a.1.total_cmp(&b.1))
}

/// Whether bars `at` of `src`, moved by `shift`, fit `t` as it is heard.
fn in_key_with(src: &Candidate, at: (u32, u32), shift: i32, t: &SetTrack, a: &Analysis) -> bool {
    if let Some((x, y)) = harmony::whole(a).zip(harmony::over(&src.analysis, at.0, at.0 + at.1)) {
        return harmony::fit(&x, &y, shift - t.key_shift) >= 0.85;
    }
    a.key_conf >= 0.6 && camelot_score(&shift_camelot(&src.analysis.camelot, shift), &shift_camelot(&t.camelot, t.key_shift)) >= 0.85
}

/// Host bars free of transitions, for track `i`: after the previous track
/// has gone and a bar before the next transition starts.
pub fn solo_range(tracks: &[SetTrack], i: usize) -> (u32, u32) {
    let t = &tracks[i];
    let lo = if i == 0 { t.in_bar + 16 } else { t.in_bar + (t.trans.from_bar + t.trans.len).saturating_sub(t.trans.enter_at) + 2 };
    let hi = tracks.get(i + 1).map(|n| n.trans.from_bar.saturating_sub(1)).unwrap_or(t.out_bar.saturating_sub(8));
    // A loop locked to the host can't ride its tempo ramp: keep loops before it.
    let hi = t.ramp.map_or(hi, |r| hi.min(r.from_bar.saturating_sub(1)));
    (lo, hi)
}

struct Opt {
    host: usize,
    src: usize,
    part: LayerPart,
    kind: LayerKind,
    from: u32,
    to: u32,
    ratio: f64,
    shift: i32,
    loop_at: (u32, u32),
    score: f64,
    over_mix: bool,
    sung: bool,
}

/// Effects that take over the host deck's playback (rolls, stutters, stops):
/// a loop riding on top would keep going while the host stutters.
fn takes_over_playback(fx: &str) -> bool {
    ["roll:", "tri_roll:", "solo:", "stutter:", "tape_stop:", "gate:", "brake:", "backspin:"].iter().any(|p| fx.starts_with(p))
}

/// Place layers on a scripted set. `hosts[i]` is the candidate behind
/// `tracks[i]`; `tools` are library tracks outside the set that fit the
/// prompt (with their fit). Returns notes on what was layered.
pub fn place(
    tracks: &mut [SetTrack],
    hosts: &[&Candidate],
    tools: &[(&Candidate, f64)],
    intent: &Intent,
    ai: &[AiLayer],
    rng: &mut Rng,
) -> Vec<String> {
    let n = tracks.len();
    if n < 2 {
        return vec![];
    }
    // Sources: the set's own tracks, then the tools.
    let srcs: Vec<(&Candidate, Option<usize>, f64)> =
        hosts.iter().enumerate().map(|(i, c)| (*c, Some(i), 1.0)).chain(tools.iter().map(|(c, f)| (*c, None, *f))).collect();
    let ai_wants = |src: &str, host: &str, part: LayerPart| {
        ai.iter().any(|l| l.src == src && l.over.iter().any(|h| h == host) && l.part.is_none_or(|p| p == part))
    };
    // "Bassline"/"riff" in the prompt asks for riff layers; "vocals"/"hook" for vocal ones.
    let said = |words: &[&str]| words.iter().any(|w| intent.prompt.to_lowercase().contains(w));
    let want_riff = said(&["bassline", "bass line", "riff", "basslines"]);
    // A wild set flips one bassline on its own (a bootleg prompt two): the
    // engine cuts it up (stabs, drop-outs, repeats) over the host's drums,
    // the way a bootleg DJ does. Capped below: an event, not wallpaper.
    let flip_asked = said(&["bootleg", "flip", "edits"]);
    let flip_riff = !want_riff && (intent.chaos >= 0.75 || flip_asked);
    let want_vocal = said(&["vocal", "acapella", "hook", "voice"]);
    let mut opts: Vec<Opt> = vec![];
    for i in 0..n {
        let (lo, hi) = solo_range(tracks, i);
        if hi < lo + 8 {
            continue;
        }
        let h = hosts[i];
        let ha = &h.analysis;
        // A riff plays its 8-bar phrase twice; vocal chops say it in 8 bars and leave.
        let len_for = |part: LayerPart| if part == LayerPart::Riff { 16 } else { 8 };
        for (si, (s, set_at, fit)) in srcs.iter().enumerate() {
            let kind = match set_at {
                Some(j) if *j + 2 <= i => LayerKind::Callback,
                Some(j) if *j == i + 1 && !tracks[i + 1].trans.kind.stems() => LayerKind::Tease,
                Some(_) => continue,
                None => LayerKind::Tool,
            };
            if s.track.id == h.track.id {
                continue;
            }
            for part in [LayerPart::Vocal, LayerPart::Riff] {
                // A tease is the next track's voice, not its beat.
                if kind == LayerKind::Tease && part == LayerPart::Riff {
                    continue;
                }
                let len = len_for(part);
                // (Not across the host's own tempo switch: the loop is locked to one tempo.)
                // Nor over a pull-up: the host jumps back under it.
                let pulled = |b: u32| {
                    let cut = tracks[i].fx.iter().filter_map(break_cut_of).any(|(at, to)| b < to && b + len > at);
                    cut || tracks[i].fx.iter().filter_map(pull_up_of).any(|(at, back)| b < at + 1 && b + len > back)
                };
                let starts: Vec<u32> = phrases(ha, lo, hi.saturating_sub(len))
                    .into_iter()
                    .filter(|b| b + len <= hi && ha.bpm_over(*b, b + len).is_some() && !pulled(*b))
                    .collect();
                if starts.is_empty() {
                    continue;
                }
                // A second song's bass and synths over a full track is mostly
                // mud: only when the prompt or the AI asks for it.
                if part == LayerPart::Riff && !want_riff && !flip_riff && !ai_wants(&s.track.id, &h.track.id, part) {
                    continue;
                }
                let Some(loop_at) = material(s, part) else {
                    continue;
                };
                let fit_at = |b: u32| fit_tempo(s.analysis.bpm_at(loop_at.0), ha.bpm_at(b) * tracks[i].rate, part);
                if !starts.iter().any(|b| fit_at(*b).is_some()) {
                    continue;
                }
                let Some((shift, key)) = fit_key(s, &tracks[i], ha, part) else {
                    continue;
                };
                // The best window: over the host's energetic bars, and for a
                // vocal where the host isn't singing; a tease sits as late as possible.
                let energy_at = |b: u32| -> f64 {
                    let e = &ha.bar_energy;
                    let (x, y) = ((b as usize).min(e.len()), ((b + len) as usize).min(e.len()));
                    if y > x {
                        e[x..y].iter().sum::<f32>() as f64 / (y - x) as f64
                    } else {
                        0.0
                    }
                };
                // A real voice coming in on the drop is what people remember of a
                // set: there, over a drop nobody sings on, it is played as sung.
                let lands = |b: u32| part == LayerPart::Vocal && h.vocals.is_some() && ha.drops.contains(&b) && vox(h, b, b + len) < 0.3;
                let window = |b: u32| -> f64 {
                    let energy = energy_at(b);
                    let free = match (part, h.vocals.is_some()) {
                        (LayerPart::Vocal, true) => 1.0 - (1.6 * vox(h, b, b + len)).min(1.0),
                        (LayerPart::Vocal, false) => 0.45,
                        (LayerPart::Riff | LayerPart::Drop, _) => 1.0,
                    };
                    let late = if kind == LayerKind::Tease { (b + len) as f64 / hi as f64 } else { 0.5 };
                    energy * if part == LayerPart::Riff { 1.4 } else { 0.8 } + free + 0.6 * late + if lands(b) { 0.6 } else { 0.0 }
                };
                let best = starts.iter().filter_map(|b| Some((*b, window(*b), fit_at(*b)?))).max_by(|a, b| a.1.total_cmp(&b.1));
                let Some((from, wscore, (ratio, rate))) = best else { continue };
                // A riff needs a drop to ride.
                if part == LayerPart::Riff && energy_at(from) < 0.55 {
                    continue;
                }
                let bonus = match kind {
                    LayerKind::Callback => 0.3,
                    LayerKind::Tease => 0.4,
                    LayerKind::Tool => 0.5 * fit.min(1.0) - 0.1,
                    LayerKind::Anthem => 0.0,
                };
                let ai_bonus = if ai_wants(&s.track.id, &h.track.id, part) { 2.0 } else { 0.0 };
                let asked = match part {
                    LayerPart::Riff if want_riff => 0.6,
                    LayerPart::Vocal if want_vocal => 0.4,
                    _ => 0.0,
                };
                // Voices over riffs: a sung hook reads as a mashup, a second
                // bassline mostly as mud (heard on a real set), unless asked for.
                let voice = match part {
                    LayerPart::Vocal => 0.35,
                    LayerPart::Riff if want_riff => 0.0,
                    LayerPart::Riff | LayerPart::Drop => -0.2,
                };
                let score = wscore + 0.8 * key + 0.5 * (1.0 - 6.0 * (rate - 1.0).abs()) + bonus + ai_bonus + asked + voice + rng.gauss(0.08)
                    // (That bonus finds the drop; most of it doesn't count against a triple drop.)
                    - if lands(from) { 0.4 } else { 0.0 };
                opts.push(Opt {
                    host: i,
                    src: si,
                    part,
                    kind,
                    from,
                    to: from + len,
                    ratio,
                    shift,
                    loop_at,
                    score,
                    over_mix: false,
                    sung: lands(from),
                });
            }
        }
    }

    // Double drops get a voice. Two instrumental drops slamming together
    // are a wall of bass; a sung hook on a third deck on top of both is what
    // a DJ like Hedex does to make it a moment. Only where neither drop is
    // really sung (then that vocal carries it, see the planner's vocal lead), in key with both tracks.
    // A triple drop: a phrase into the double drop a third track's lead takes
    // the outgoing's place over the double drop's bass. The rarest trick in
    // the box: one in a wild set, more only when asked for (six in a set,
    // each a third lead on top of two, "sound very off").
    let ask_triple = said(&["triple"]);
    let want_triple = intent.chaos >= 0.75 || ask_triple;
    let max_triples = if ask_triple { (n / 4).max(1) } else { 1 };
    let mut dd_hosts: Vec<usize> = vec![];
    let mut triple_hosts: Vec<usize> = vec![];
    for i in 0..n - 1 {
        let nt = &tracks[i + 1];
        let Some(drop) = nt.trans.swap_at.filter(|_| nt.trans.kind == TransitionKind::DoubleDrop) else { continue };
        let to = (drop + 8).min(tracks[i].out_bar);
        if to < drop + 8 {
            continue;
        }
        let inc = |x: u32| (nt.in_bar + x).saturating_sub(nt.trans.enter_at);
        // Over the mix: the host has finished any tempo ride by now.
        let host_bpm = hosts[i].analysis.bpm_at(drop) * tracks[i].exit_rate();
        for (si, (s, set_at, fit)) in srcs.iter().enumerate() {
            let ai = ai_wants(&s.track.id, &hosts[i].track.id, LayerPart::Drop)
                || ai_wants(&s.track.id, &hosts[i + 1].track.id, LayerPart::Drop);
            if !want_triple && !ai || tracks[i].out_bar < drop + 16 {
                break;
            }
            let kind = match set_at {
                Some(j) if *j < i => LayerKind::Callback,
                Some(j) if *j >= i + 2 => LayerKind::Tease,
                Some(_) => continue,
                None => LayerKind::Tool,
            };
            let Some(loop_at) = material(s, LayerPart::Drop) else { continue };
            let Some((ratio, rate)) = fit_tempo(s.analysis.bpm_at(loop_at.0), host_bpm, LayerPart::Drop) else { continue };
            // A lead over two tracks: in key with both, and the keys known.
            let Some((shift, key)) = fit_key(s, &tracks[i], &hosts[i].analysis, LayerPart::Drop) else { continue };
            if !in_key_with(s, loop_at, shift, nt, &hosts[i + 1].analysis) {
                continue;
            }
            let bonus = if kind == LayerKind::Callback { 0.3 } else { 0.5 * fit.min(1.0) - 0.1 };
            let asked = if ask_triple || ai { 2.0 } else { 0.0 };
            // Below a voice unless asked for: a double drop needs a voice more
            // than a third lead (a wild set stacks both, on C and D).
            let score = 2.4 + (intent.chaos - 0.6) + 0.8 * key + 0.5 * (1.0 - 6.0 * (rate - 1.0).abs()) + bonus + asked + rng.gauss(0.08);
            // The room hears the double drop first; the third drop is the next
            // phrase's surprise, and leaves with the outgoing.
            let (from, to) = (drop + 8, drop + 16);
            opts.push(Opt {
                host: i,
                src: si,
                part: LayerPart::Drop,
                kind,
                from,
                to,
                ratio,
                shift,
                loop_at,
                score,
                over_mix: true,
                sung: false,
            });
            if !triple_hosts.contains(&i) {
                triple_hosts.push(i);
            }
        }
        // (The stem picks up some synth bleed in a loud drop: below ~0.6 nobody really sings.)
        if vox(hosts[i], drop, to).max(vox(hosts[i + 1], inc(drop), inc(to))) >= 0.6 {
            continue;
        }

        for (si, (s, set_at, fit)) in srcs.iter().enumerate() {
            // Any third track: one that played, one still to come (a tease), or a tool.
            let kind = match set_at {
                Some(j) if *j < i => LayerKind::Callback,
                Some(j) if *j >= i + 2 => LayerKind::Tease,
                Some(_) => continue,
                None => LayerKind::Tool,
            };
            let Some(loop_at) = material(s, LayerPart::Vocal) else { continue };
            let Some((ratio, rate)) = fit_tempo(s.analysis.bpm_at(loop_at.0), host_bpm, LayerPart::Vocal) else { continue };
            let Some((shift, key)) = fit_key(s, &tracks[i], &hosts[i].analysis, LayerPart::Vocal) else { continue };
            if !in_key_with(s, loop_at, shift, nt, &hosts[i + 1].analysis) {
                continue;
            }
            let ai = ai_wants(&s.track.id, &hosts[i].track.id, LayerPart::Vocal)
                || ai_wants(&s.track.id, &hosts[i + 1].track.id, LayerPart::Vocal);
            let bonus = if kind == LayerKind::Callback { 0.3 } else { 0.5 * fit.min(1.0) - 0.1 };
            let score = 3.0 + 0.8 * key + 0.5 * (1.0 - 6.0 * (rate - 1.0).abs()) + bonus + if ai { 2.0 } else { 0.0 } + rng.gauss(0.08);
            // Every other one as sung: two full drops also carry a loop well.
            let sung = i % 2 == 0;
            opts.push(Opt {
                host: i,
                src: si,
                part: LayerPart::Vocal,
                kind,
                from: drop,
                to,
                ratio,
                shift,
                loop_at,
                score,
                over_mix: true,
                sung,
            });
            if !dd_hosts.contains(&i) {
                dd_hosts.push(i);
            }
        }
    }

    // How many: a few per set, more for chaotic/mashup prompts, at most one
    // track in three. A 26-song set with 21 loops (a voice, a bassline or a
    // drop from another song over nearly every track) had no songs left in
    // it: "everything feels random, not a proper set".
    let style = intent.style.as_deref().and_then(crate::styles::by_id).map_or(1.0, |s| s.loops);
    let dens = (0.13 + 0.12 * intent.chaos + 0.12 * intent.mashups) * style * if intent.smooth { 0.5 } else { 1.0 };
    let max = (n / 3).max(1);
    // Two loops at once over one host only when the prompt is about that.
    let stack = said(&["mashup", "mash up", "bootleg", "4 deck", "four deck"]);
    // Double drops ask for a voice: every other one gets it.
    let target = ((n as f64 * dens).round() as usize + dd_hosts.len().div_ceil(2)).max(ai.len().min(max)).min(max)
        + if ask_triple { triple_hosts.len().min(max_triples) } else { 0 };
    let mut chosen: Vec<Opt> = vec![];
    while chosen.len() < target {
        // Re-scored every round: a source already layered gets a bonus (the
        // same part coming back is what makes a motif), but it comes back
        // once, at least four tracks later: three uses two tracks apart
        // was heard as the same hook all set long.
        let best = opts
            .iter()
            .enumerate()
            .filter(|(_, o)| {
                // Neighbouring songs both looped over leaves no song on its own.
                if !stack && chosen.iter().any(|c| c.host.abs_diff(o.host) <= 1 && !(o.part == LayerPart::Drop && ask_triple)) {
                    return false;
                }
                let on_host: Vec<&Opt> = chosen.iter().filter(|c| c.host == o.host && c.over_mix == o.over_mix).collect();
                let host_ok = on_host.is_empty() || (stack && on_host.len() == 1 && on_host[0].part != o.part && on_host[0].src != o.src);
                let drops_ok = o.part != LayerPart::Drop || chosen.iter().filter(|c| c.part == LayerPart::Drop).count() < max_triples;
                let uses: Vec<&Opt> = chosen.iter().filter(|c| c.src == o.src).collect();
                // Unasked-for basslines: one a set, two for a bootleg prompt.
                let riffs_ok = o.part != LayerPart::Riff
                    || want_riff
                    || ai_wants(&srcs[o.src].0.track.id, &hosts[o.host].track.id, LayerPart::Riff)
                    || chosen.iter().filter(|c| c.part == LayerPart::Riff).count() < if flip_asked { 2 } else { 1 };
                host_ok && riffs_ok && drops_ok && uses.len() < 2 && uses.iter().all(|u| u.host.abs_diff(o.host) >= 4 && u.part == o.part)
            })
            .map(|(k, o)| {
                let reuse = chosen.iter().any(|c| c.src == o.src && c.loop_at == o.loop_at);
                (k, o.score + if reuse { 0.3 } else { 0.0 })
            })
            .max_by(|a, b| a.1.total_cmp(&b.1));
        let Some((k, _)) = best else { break };
        let mut o = opts.swap_remove(k);
        // Stacked layers share the window of the first one on that host.
        // (A triple drop keeps its own phrase, after the voice.)
        let same = |c: &&Opt| c.host == o.host && c.over_mix == o.over_mix && (c.part == LayerPart::Drop) == (o.part == LayerPart::Drop);
        if let Some(first) = chosen.iter().find(same) {
            (o.from, o.to) = (first.from, first.to);
        }
        chosen.push(o);
    }

    let mut notes = vec![];
    let mut motifs: Vec<usize> = vec![];
    for o in &chosen {
        if chosen.iter().filter(|c| c.src == o.src).count() >= 2 && !motifs.contains(&o.src) {
            motifs.push(o.src);
        }
    }
    chosen.sort_by_key(|o| (o.host, o.from));
    for o in chosen {
        let s = srcs[o.src].0;
        let kind = if motifs.contains(&o.src) { LayerKind::Anthem } else { o.kind };
        let what = match o.part {
            LayerPart::Vocal => "vocal",
            LayerPart::Riff => "riff",
            LayerPart::Drop => "drop",
        };
        let reason = match kind {
            _ if o.part == LayerPart::Drop => format!("triple drop: {}'s drop joins the double drop", s.track.title),
            _ if o.sung && !o.over_mix => format!("{}'s voice lands on the drop, as it was sung", s.track.title),
            _ if o.over_mix => format!("{}'s {what} over the double drop", s.track.title),
            LayerKind::Callback => format!("{}'s {what} comes back over this one", s.track.title),
            LayerKind::Tease => format!("teases {}'s {what} before it drops", s.track.title),
            LayerKind::Anthem => format!("{}'s {what} again: the set's recurring loop", s.track.title),
            LayerKind::Tool => format!("{}'s {what} as a tool over this drop", s.track.title),
        };
        let host = &mut tracks[o.host];
        // The host's own playback effects would fight the loop.
        let (a, b) = (o.from as f64 - 1.0, o.to as f64);
        host.fx.retain(|c| !(c.bar >= a && c.bar < b && takes_over_playback(&c.fx)));
        host.layers.push(Layer {
            kind,
            part: o.part,
            id: s.track.id.clone(),
            path: s.track.path.clone(),
            artist: s.track.artist.clone(),
            title: s.track.title.clone(),
            src_bar: o.loop_at.0,
            src_bars: o.loop_at.1,
            from_bar: o.from,
            to_bar: o.to,
            beat_ratio: o.ratio,
            key_shift: o.shift,
            reason,
            over_mix: o.over_mix,
            sung: o.sung,
        });
    }
    let total: usize = tracks.iter().map(|t| t.layers.len()).sum();
    if total > 0 {
        let names: Vec<String> = motifs.iter().map(|m| srcs[*m].0.track.title.clone()).collect();
        notes.push(format!(
            "{total} layered loop{} on the extra decks{}.",
            if total == 1 { "" } else { "s" },
            if names.is_empty() { String::new() } else { format!("; recurring: {}", names.join(", ")) }
        ));
    }
    notes
}

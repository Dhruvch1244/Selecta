//! A set changed by hand: one song swapped, taken out, moved or added. The songs
//! stay as they were up to the change; from there the hand-overs are planned again,
//! and pairs that are still neighbours keep the move they had.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::intent::Intent;
use crate::layers::AiLayer;
use crate::planner::{self, Candidate, SetPlan, SetTrack, TransitionKind};
use crate::{genres, harmony};

#[derive(Serialize, Deserialize, TS, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum SetEdit {
    /// Another song in the place of the one at `at`.
    Swap {
        at: u32,
        id: String,
    },
    Remove {
        at: u32,
    },
    /// The song at `at` played `to`-th instead (counted without it).
    Move {
        at: u32,
        to: u32,
    },
    /// The song at `at` comes in by this move (a `TransitionKind::id`).
    Enter {
        at: u32,
        how: String,
    },
    /// One more song, where it mixes best.
    Add {
        id: String,
    },
}

/// A song that could take another's place.
#[derive(Serialize, TS, Clone, Debug)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Swap {
    pub id: String,
    pub artist: String,
    pub title: String,
    pub bpm: f64,
    pub camelot: String,
    /// Why it would work, in a few words.
    pub why: String,
}

/// Edits aren't dice: the same change gives the same hand-overs.
const SEED: u64 = 0x5e1ec7a;

fn find<'a>(library: &'a [Candidate], id: &str) -> Option<&'a Candidate> {
    library.iter().find(|c| c.track.id == id)
}

/// How well `b` comes after `a`: 1.7 is the same tempo and in key, under 0 a jump.
fn after(a: &Candidate, b: &Candidate, keylock: bool) -> f64 {
    let same = crate::request::main_genre(a) == crate::request::main_genre(b);
    let lead = |c: &Candidate| genres::split_artists(&c.track.artist).into_iter().next();
    planner::mix_score(&a.analysis, &b.analysis, keylock)
        - if same { 0.0 } else { 0.2 }
        - if planner::jumps(&a.analysis, &b.analysis, keylock) { 1.0 } else { 0.0 }
        // An artist twice running.
        - if lead(a) == lead(b) { 0.3 } else { 0.0 }
}

/// The running order after an edit, and the first place in it that is new. `locked`: the
/// songs from the start that can't change any more (played, playing, or being loaded).
fn order(plan: &SetPlan, library: &[Candidate], edit: &SetEdit, locked: usize, keylock: bool) -> Result<Vec<String>, String> {
    let mut ids: Vec<String> = plan.tracks.iter().map(|t| t.id.clone()).collect();
    let free = |at: u32| {
        let at = at as usize;
        if at >= plan.tracks.len() {
            Err("That song isn't in the set any more.".to_string())
        } else if at < locked {
            Err("That song is already on its way.".to_string())
        } else {
            Ok(at)
        }
    };
    let new = |id: &str| {
        let c = find(library, id).ok_or("That song isn't analysed yet.")?;
        let twice = plan.tracks.iter().any(|t| find(library, &t.id).is_some_and(|x| planner::same_song(x, c)));
        if twice {
            Err("That song is already in the set.".to_string())
        } else {
            Ok(c)
        }
    };
    match edit {
        SetEdit::Swap { at, id } => {
            let at = free(*at)?;
            new(id)?;
            ids[at] = id.clone();
        }
        SetEdit::Remove { at } => {
            let at = free(*at)?;
            if ids.len() <= 2 {
                return Err("A set needs two songs at least.".into());
            }
            ids.remove(at);
        }
        SetEdit::Move { at, to } => {
            let id = ids.remove(free(*at)?);
            ids.insert((*to as usize).clamp(locked, ids.len()), id);
        }
        SetEdit::Enter { at, .. } => {
            if free(*at)? == 0 {
                return Err("The first song has nothing to come in over.".into());
            }
        }
        SetEdit::Add { id } => {
            let c = new(id)?;
            let songs: Vec<Option<&Candidate>> = ids.iter().map(|x| find(library, x)).collect();
            let score = |i: usize| {
                let (a, b) = (i.checked_sub(1).and_then(|k| songs[k]), songs.get(i).copied().flatten());
                let mut s = a.map_or(0.0, |a| after(a, c, keylock)) + b.map_or(0.0, |b| after(c, b, keylock));
                if let (Some(a), Some(b)) = (a, b) {
                    s -= after(a, b, keylock);
                }
                s
            };
            let at = (locked.max(1)..=ids.len()).max_by(|x, y| score(*x).total_cmp(&score(*y))).unwrap_or(ids.len());
            ids.insert(at, id.clone());
        }
    }
    Ok(ids)
}

/// The set after an edit.
pub fn apply(plan: &SetPlan, library: &[Candidate], edit: &SetEdit, locked: usize, keylock: bool) -> Result<SetPlan, String> {
    let ids = order(plan, library, edit, locked, keylock)?;
    let old: Vec<&str> = plan.tracks.iter().map(|t| t.id.as_str()).collect();
    let asked = match edit {
        SetEdit::Enter { at, how } => Some((*at as usize, TransitionKind::from_id(how).ok_or("No such hand-over.")?)),
        _ => None,
    };
    let at = asked.map(|(at, _)| at).or_else(|| ids.iter().zip(&old).position(|(a, b)| a != b)).unwrap_or(ids.len().min(old.len()));
    if at == ids.len() && ids.len() == old.len() {
        return Ok(plan.clone());
    }
    // What was next to each other and still is keeps its move, and the loops over it are asked for again.
    let pair = |i: usize| i > 0 && old.windows(2).any(|w| w[0] == ids[i - 1] && w[1] == ids[i]);
    let was = |id: &str| plan.tracks.iter().find(|t| t.id == id);
    let mut moves: BTreeMap<String, String> =
        (at..ids.len()).filter(|i| pair(*i)).filter_map(|i| Some((ids[i].clone(), was(&ids[i])?.trans.kind.id().to_string()))).collect();
    if let Some((at, how)) = asked {
        moves.insert(ids[at].clone(), how.id().to_string());
    }
    let loops: Vec<AiLayer> = ids[at..]
        .iter()
        .filter_map(|id| was(id))
        .flat_map(|t| t.layers.iter().map(|l| AiLayer { src: l.id.clone(), over: vec![t.id.clone()], part: Some(l.part) }))
        .collect();
    let from = at.checked_sub(1).map(|k| &plan.tracks[k]);
    let tail = planner::rescript_as(&plan.intent, library, from, &ids[at..], Some(&moves), &loops, SEED, keylock)?;
    let mut out = plan.clone();
    out.tracks.truncate(at.saturating_sub(1));
    out.tracks.extend(tail);
    if out.tracks.len() != ids.len() {
        return Err("Some of the set's songs aren't in your library any more.".into());
    }
    if asked.is_some_and(|(at, how)| out.tracks[at].trans.kind != how) {
        return Err("That hand-over doesn't fit between these two songs.".into());
    }
    out.est_total_sec = (out.tracks.iter().map(|t| t.est_sec).sum::<f64>() * 10.0).round() / 10.0;
    out.arc = planner::arc_of(&plan.intent, ids.len());
    out.notes = notes(plan, &out.tracks);
    Ok(out)
}

/// The hand-overs that work into the song at `at`, the one it has now included.
pub fn ways(plan: &SetPlan, library: &[Candidate], at: usize, keylock: bool) -> Vec<String> {
    let Some(from) = at.checked_sub(1).and_then(|k| plan.tracks.get(k)) else { return vec![] };
    let Some(song) = plan.tracks.get(at) else { return vec![] };
    // Only these two songs: nothing else decides whether a move fits between them.
    let pair: Vec<Candidate> = library.iter().filter(|c| c.track.id == from.id || c.track.id == song.id).cloned().collect();
    let ids = [song.id.clone()];
    TransitionKind::ALL
        .iter()
        .filter(|k| {
            let moves = BTreeMap::from([(song.id.clone(), k.id().to_string())]);
            planner::rescript_as(&plan.intent, &pair, Some(from), &ids, Some(&moves), &[], SEED, keylock)
                .is_ok_and(|t| t.get(1).is_some_and(|t| t.trans.kind == **k))
        })
        .map(|k| k.id().to_string())
        .collect()
}

/// The notes that are still true: one about a song goes when its neighbours or its way in changed
/// ("4 · Title: ..." tells how it comes in), one about when each part begins always does.
fn notes(plan: &SetPlan, tracks: &[SetTrack]) -> Vec<String> {
    let around = |t: &[SetTrack], i: usize| {
        let id = |k: Option<usize>| k.and_then(|k| t.get(k)).map(|x| x.id.clone());
        (id(i.checked_sub(1)), id(Some(i)), id(Some(i + 1)), t.get(i).map(|x| x.trans.kind))
    };
    plan.notes
        .iter()
        .filter(|n| !(n.starts_with("In ") && n.contains(" parts: ")))
        .filter_map(|n| {
            let Some((k, text)) = n.split_once(" · ").and_then(|(k, t)| Some((k.parse::<usize>().ok()?, t))) else {
                return Some(n.clone());
            };
            let was = around(&plan.tracks, k.checked_sub(1)?);
            let now = (0..tracks.len()).find(|i| around(tracks, *i) == was)?;
            Some(format!("{} · {text}", now + 1))
        })
        .collect()
}

/// Songs that could play instead of the one at `at`: they suit the prompt, mix with
/// the songs on both sides, and are about as hard.
pub fn swaps(plan: &SetPlan, library: &[Candidate], at: usize, n: usize, keylock: bool) -> Vec<Swap> {
    let Some(old) = plan.tracks.get(at).and_then(|t| find(library, &t.id)) else { return vec![] };
    let side = |i: Option<usize>| i.and_then(|i| plan.tracks.get(i)).and_then(|t| find(library, &t.id));
    let (before, next) = (side(at.checked_sub(1)), side(Some(at + 1)));
    // In a set of several parts, one that suits the part it stands in.
    let intent: &Intent =
        if plan.intent.parts.is_empty() { &plan.intent } else { &plan.intent.parts[planner::leg_of(old, &plan.intent.parts)] };
    let set: Vec<&Candidate> = plan.tracks.iter().filter_map(|t| find(library, &t.id)).collect();
    let hot = |c: &Candidate| {
        let e = &c.analysis.bar_energy;
        e.iter().filter(|x| **x > 0.75).count() as f64 / e.len().max(1) as f64
    };
    let mut v: Vec<(f64, &Candidate)> = planner::one_each(library, &intent.folders)
        .into_iter()
        .filter(|c| !set.iter().any(|s| planner::same_song(s, c)))
        .map(|c| (planner::fit(c, intent), c))
        .filter(|(f, _)| *f >= 0.3)
        .map(|(f, c)| {
            let mixes = before.map_or(0.0, |b| after(b, c, keylock)) + next.map_or(0.0, |x| after(c, x, keylock));
            let liked = if c.track.taste > 0 { 0.3 } else { 0.0 };
            (1.3 * f.min(1.0) + mixes + liked - 0.5 * (hot(c) - hot(old)).abs(), c)
        })
        .collect();
    v.sort_by(|a, b| b.0.total_cmp(&a.0));
    let fits = |a: Option<&Candidate>, b: Option<&Candidate>| Some(harmony::pair(&a?.analysis, 0, &b?.analysis, keylock).1 >= 0.85);
    let off = |bpm: f64| (bpm - old.analysis.bpm).abs();
    let mut led: Vec<String> = vec![];
    let mut out = vec![];
    for (_, c) in v {
        // One song by an artist: five by the same one is no choice.
        let lead = genres::split_artists(&c.track.artist).into_iter().next().unwrap_or_default();
        if led.contains(&lead) {
            continue;
        }
        led.push(lead);
        let key = match (fits(before, Some(c)), fits(Some(c), next)) {
            (Some(true), Some(true)) => "in key with both neighbours",
            (Some(true), None) | (None, Some(true)) => "in key with its neighbour",
            (Some(true), _) => "in key with the song before",
            (_, Some(true)) => "in key with the song after",
            _ => "a change of key",
        };
        let why = if c.track.taste > 0 { format!("a favourite, {key}") } else { key.to_string() };
        out.push(Swap {
            id: c.track.id.clone(),
            artist: c.track.artist.clone(),
            title: c.track.title.clone(),
            // (87 is 175 counted in half: said the way the song it stands in for is.)
            bpm: [1.0, 2.0, 0.5]
                .map(|m| m * c.analysis.bpm)
                .into_iter()
                .min_by(|a, b| off(*a).total_cmp(&off(*b)))
                .unwrap_or(c.analysis.bpm),
            camelot: c.analysis.camelot.clone(),
            why,
        });
        if out.len() == n {
            break;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::planner::{plan, tests::library, Options, TransitionKind};

    fn set() -> (Vec<Candidate>, SetPlan) {
        let lib = library();
        let opts = Options { seed: 3, exclude: vec![], curation: None, keylock: true, whole: false, recent: vec![] };
        // (Four of the five DnB songs, so that one is left to swap in.)
        let it = crate::intent::parse("dnb set 5 min", &[]);
        let mut p = plan(&it, &lib, &opts).unwrap();
        let ids: Vec<String> = lib.iter().filter(|c| c.analysis.bpm > 160.0).take(4).map(|c| c.track.id.clone()).collect();
        p.tracks = planner::rescript_as(&it, &lib, None, &ids, None, &[], 1, true).unwrap();
        p.est_total_sec = p.tracks.iter().map(|t| t.est_sec).sum();
        p.arc = planner::arc_of(&it, 4);
        (lib, p)
    }

    fn ids(p: &SetPlan) -> Vec<&str> {
        p.tracks.iter().map(|t| t.id.as_str()).collect()
    }

    /// What the conductor needs of any plan.
    fn sound(p: &SetPlan) {
        assert_eq!(p.tracks[0].trans.kind, TransitionKind::Start);
        for w in p.tracks.windows(2) {
            assert!(w[1].trans.kind != TransitionKind::Start && w[1].trans.enter_at > w[0].in_bar, "{:?}", w[1].trans);
        }
        assert!((p.est_total_sec - p.tracks.iter().map(|t| t.est_sec).sum::<f64>()).abs() < 0.2);
        assert_eq!(p.arc.len(), p.tracks.len());
    }

    #[test]
    fn songs_are_swapped_taken_out_moved_and_added() {
        let (lib, p) = set();
        let was: Vec<String> = ids(&p).into_iter().map(String::from).collect();
        let spare = lib.iter().find(|c| c.analysis.bpm > 160.0 && !was.contains(&c.track.id)).unwrap().track.id.clone();
        let run = |e: SetEdit| apply(&p, &lib, &e, 0, true).inspect(sound);

        let s = run(SetEdit::Swap { at: 2, id: spare.clone() }).unwrap();
        assert_eq!(ids(&s), [&was[0], &was[1], &spare, &was[3]]);
        // The first hand-over isn't touched by it.
        assert_eq!(s.tracks[0].out_bar, p.tracks[0].out_bar);
        assert_eq!((s.tracks[1].in_bar, s.tracks[1].rate), (p.tracks[1].in_bar, p.tracks[1].rate));

        assert_eq!(ids(&run(SetEdit::Remove { at: 0 }).unwrap()), [&was[1], &was[2], &was[3]]);
        assert_eq!(ids(&run(SetEdit::Remove { at: 3 }).unwrap()), [&was[0], &was[1], &was[2]]);
        assert_eq!(ids(&run(SetEdit::Move { at: 0, to: 2 }).unwrap()), [&was[1], &was[2], &was[0], &was[3]]);
        assert_eq!(ids(&run(SetEdit::Move { at: 3, to: 99 }).unwrap()), ids(&p));
        let a = run(SetEdit::Add { id: spare.clone() }).unwrap();
        assert!(a.tracks.len() == 5 && a.tracks[0].id == was[0] && ids(&a).contains(&spare.as_str()));
        // Twice in one set, or a song that isn't there.
        assert!(run(SetEdit::Add { id: was[1].clone() }).is_err());
        assert!(run(SetEdit::Swap { at: 9, id: spare }).is_err());
    }

    #[test]
    fn a_hand_over_is_chosen_by_hand_and_kept() {
        let (lib, p) = set();
        let ways = ways(&p, &lib, 2, true);
        assert!(ways.len() >= 3, "{ways:?}");
        let mut kept = 0;
        for how in &ways {
            let s = apply(&p, &lib, &SetEdit::Enter { at: 2, how: how.clone() }, 0, true).unwrap_or_else(|e| panic!("{how}: {e}"));
            sound(&s);
            assert_eq!(s.tracks[2].trans.kind.id(), how);
            assert_eq!(ids(&s), ids(&p));
            // The other hand-overs stay, now and after another change.
            assert_eq!(s.tracks[1].trans.kind, p.tracks[1].trans.kind);
            assert_eq!(s.tracks[3].trans.kind, p.tracks[3].trans.kind);
            let t = apply(&s, &lib, &SetEdit::Remove { at: 0 }, 0, true).unwrap();
            kept += usize::from(t.tracks[1].trans.kind.id() == how);
        }
        // (The song before now opens the set, from another bar: a move that needs one moment of it may be gone.)
        assert!(kept * 4 >= ways.len() * 3, "{kept} of {}", ways.len());
        assert!(apply(&p, &lib, &SetEdit::Enter { at: 0, how: "blend".into() }, 0, true).is_err());
        assert!(apply(&p, &lib, &SetEdit::Enter { at: 2, how: "start".into() }, 0, true).is_err());
        assert!(apply(&p, &lib, &SetEdit::Enter { at: 2, how: ways[0].clone() }, 3, true).is_err(), "it is on its way");
    }

    #[test]
    fn what_plays_already_cant_be_changed() {
        let (lib, p) = set();
        assert!(apply(&p, &lib, &SetEdit::Remove { at: 1 }, 2, true).is_err());
        let m = apply(&p, &lib, &SetEdit::Move { at: 3, to: 0 }, 2, true).unwrap();
        assert_eq!(m.tracks[..2].iter().map(|t| &t.id).collect::<Vec<_>>(), p.tracks[..2].iter().map(|t| &t.id).collect::<Vec<_>>());
        assert_eq!(m.tracks[2].id, p.tracks[3].id);
        assert_eq!(m.tracks[1].in_bar, p.tracks[1].in_bar);
    }

    #[test]
    fn a_note_goes_with_the_songs_it_is_about() {
        let (lib, mut p) = set();
        p.notes = ["1 · A: opens", "4 · D: closes", "In 2 parts: House from 0:00", "A note on all of it"].map(String::from).to_vec();
        let r = apply(&p, &lib, &SetEdit::Remove { at: 1 }, 0, true).unwrap();
        assert_eq!(r.notes, ["3 · D: closes", "A note on all of it"]);
    }

    #[test]
    fn a_swap_is_of_the_same_kind_and_never_a_song_ruled_out() {
        let (mut lib, p) = set();
        let s = swaps(&p, &lib, 1, 5, true);
        let spare = lib.iter().position(|c| c.analysis.bpm > 160.0 && !ids(&p).contains(&c.track.id.as_str())).unwrap();
        assert_eq!(s[0].id, lib[spare].track.id, "{s:?}");
        lib[spare].track.taste = -1;
        assert!(swaps(&p, &lib, 1, 5, true).iter().all(|x| x.id != s[0].id));
        for seed in 0..6 {
            let q = plan(
                &crate::intent::parse("dnb set 20 min", &[]),
                &lib,
                &Options { seed, exclude: vec![], curation: None, keylock: true, whole: false, recent: vec![] },
            )
            .unwrap();
            assert!(q.tracks.iter().all(|t| t.id != s[0].id && t.layers.iter().all(|l| l.id != s[0].id)));
        }
    }
}

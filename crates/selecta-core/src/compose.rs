//! Prompt + library -> set: the whole pipeline, AI-led when the AI is on.
//!
//! 1. The AI reads the request (genres, energy, pacing, mashup appetite).
//! 2. The AI places the songs: a running order with a transition per pair,
//!    from per-track facts (tempo, key, energy, vocals, hooks, drops).
//! 3. The planner scripts that order exactly: cue points, beatmatching, stem
//!    moves, FX (falling back only where a pair can't support a move).
//! 4. The AI writes the notes from the final set, so they match what plays.
//!
//! Lives in the core (not the desktop shell) so tools and tests run exactly
//! what the app runs.

use crate::intent::Intent;
use crate::llm::{self, AiConfig};
use crate::planner::{self, Candidate, SetPlan};

/// `restyle` re-applies hand-set switches after the AI's reading (they win);
/// `say` reports progress; `notes` collects AI failures (never fatal).
#[allow(clippy::too_many_arguments)]
pub fn build_set(
    it: &mut Intent,
    cands: &[Candidate],
    ai: &AiConfig,
    ai_on: bool,
    seed: u64,
    keylock: bool,
    whole: bool,
    recent: Vec<Vec<String>>,
    restyle: &dyn Fn(&mut Intent),
    say: &dyn Fn(&str),
    notes: &mut Vec<String>,
) -> Result<SetPlan, String> {
    // The AI builds the set, end to end, on the user's model (no fast-model
    // shortcut, no rules drafts: a good set is worth a few minutes).
    if ai_on {
        say(&format!("Claude ({}) is reading the request", ai.model));
        match llm::refine_intent(ai, it) {
            Ok(()) => restyle(it), // switches and knobs set by hand win over the AI's reading
            Err(e) => notes.push(format!("AI couldn't read the prompt ({e}); used rules.")),
        }
    }
    let mut curation = None;
    if ai_on && ai.curate {
        // A hand-picked list is shown whole, whatever its genres.
        let wide = if whole { cands.iter().take(220).collect() } else { planner::shortlist(it, cands, 220, seed, &recent) };
        if !wide.is_empty() {
            let per = song_secs(it);
            let need = ((it.duration_min * 60.0 / per).round() as usize).max(3);
            say(&format!(
                "Claude ({}) is placing the songs: {} candidates with tempo, key, energy, vocals, hooks and drops",
                ai.model,
                wide.len()
            ));
            match llm::curate(ai, it, &wide, need, &recent) {
                Ok(c) => {
                    say(&format!(
                        "Claude placed {} songs, chose {} transitions and asked for {} layered loops",
                        c.order.len(),
                        c.moves.len(),
                        c.layers.iter().map(|l| l.over.len()).sum::<usize>()
                    ));
                    curation = Some(c);
                }
                Err(e) => notes.push(format!("AI curation unavailable ({e}); planned by rules.")),
            }
        }
    }
    say(if curation.is_some() {
        "Scripting Claude's running order: cue points, beatmatching, vocal hooks"
    } else {
        "Ordering by key, tempo and energy arc"
    });
    let mut plan = planner::plan(it, cands, &planner::Options { seed, exclude: vec![], curation, keylock, whole, recent })?;
    if ai_on {
        // Written last, from the set as it will actually play.
        say(&format!("Claude ({}) is writing the set's notes from the final running order", ai.model));
        match llm::liner_notes(ai, &plan) {
            Ok(n) => {
                if let Some(t) = n.title {
                    plan.title = t;
                }
                if n.vibe.is_some() {
                    plan.intent.vibe = n.vibe;
                }
                plan.notes.retain(|x| !x.starts_with("DJ idea"));
                for (i, note) in n.moments {
                    plan.notes.push(format!("{} · {}: {note}", i + 1, plan.tracks[i].title));
                }
            }
            Err(e) => notes.push(format!("AI notes unavailable ({e}).")),
        }
    }
    Ok(plan)
}

/// Seconds a song really plays in a curated set, to ask the AI for enough of
/// them: 26 saved sets ran 74-87 s a song in hip hop, bollywood and drum & bass
/// and 113 s in house. (Asked at 110 for everything, the AI picked 14 songs for
/// a half-hour bollywood party and they were over in 18 minutes.)
pub(crate) fn song_secs(it: &Intent) -> f64 {
    if it.rapid {
        return 60.0;
    }
    let (sum, weight) = it
        .genres
        .iter()
        .filter_map(|(g, w)| crate::genres::profile(g).map(|p| ((p.play.0 + 10.0).min(115.0) * w, *w)))
        .fold((0.0, 0.0), |a, b| (a.0 + b.0, a.1 + b.1));
    let secs = if weight > 0.0 { sum / weight } else { 85.0 } * it.style.as_deref().and_then(crate::styles::by_id).map_or(1.0, |s| s.play);
    // (Calm songs stay on longer: 21 of them were asked for where 16 fill the time.)
    secs * if it.energy == crate::intent::Energy::Chill { 1.25 } else { 1.0 }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_ai_is_asked_for_as_many_songs_as_the_time_takes() {
        let secs = |p: &str| song_secs(&crate::intent::parse(p, &[]));
        assert!((75.0..=90.0).contains(&secs("bollywood party")), "{}", secs("bollywood party"));
        assert!((80.0..=90.0).contains(&secs("dnb set")), "{}", secs("dnb set"));
        assert!((105.0..=120.0).contains(&secs("deep house set")), "{}", secs("deep house set"));
        assert!((60.0..=120.0).contains(&secs("something nice")));
    }
}

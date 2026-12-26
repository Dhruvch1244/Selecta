//! Do two songs' notes fit where they are heard together? Compared by the notes
//! themselves, bars against bars, not by the songs' key labels.
//!
//! Measured on 110 songs of a real library, telling a pair that fits (two parts of one
//! song) from the same pair a wrong number of semitones apart: labels 0.68, notes 0.91
//! (0.5 is guessing); a song's voice over its own music: 0.57 and 0.84. The idea is
//! AutoMashUpper's (Davies et al. 2014), whose best matches by notes, rhythm and
//! spectrum listeners rated 6.7, the middling ones 4.7.

use crate::analysis::{Analysis, NOTE_BARS};
use crate::planner::{best_key_shift, camelot_score, shift_camelot};

/// How strongly each of the twelve notes sounds.
pub type Notes = [f64; 12];

/// The notes over bars `from..to` (whatever of them there is).
pub fn over(a: &Analysis, from: u32, to: u32) -> Option<Notes> {
    let blocks = (from / NOTE_BARS) as usize..(to.max(from + 1).div_ceil(NOTE_BARS) as usize).min(a.notes.len());
    let mut sum = [0.0; 12];
    for b in a.notes.get(blocks)? {
        sum.iter_mut().zip(b).for_each(|(s, v)| *s += *v as f64);
    }
    // (A beat with no tune to it fits anything: nothing to judge by.)
    (sum.iter().sum::<f64>() > 0.0).then_some(sum)
}

/// The notes of the whole song.
pub fn whole(a: &Analysis) -> Option<Notes> {
    over(a, 0, a.notes.len() as u32 * NOTE_BARS)
}

/// How alike two sets of notes are with `y` moved up by `semi`, -1..1.
fn likeness(x: &Notes, y: &Notes, semi: i32) -> f64 {
    let (mx, my) = (x.iter().sum::<f64>() / 12.0, y.iter().sum::<f64>() / 12.0);
    let (mut xy, mut xx, mut yy) = (0.0, 0.0, 0.0);
    for i in 0..12 {
        let (a, b) = (x[i] - mx, y[(i as i32 - semi).rem_euclid(12) as usize] - my);
        xy += a * b;
        xx += a * a;
        yy += b * b;
    }
    xy / (xx * yy).sqrt().max(1e-9)
}

/// 0.15 (clash) to 1 (the same notes), on `camelot_score`'s scale: 0.85 fits.
pub fn fit(x: &Notes, y: &Notes, semi: i32) -> f64 {
    (0.15 + likeness(x, y, semi) * 0.7 / FITS).clamp(0.15, 1.0)
}

/// The likeness from which notes fit.
const FITS: f64 = 0.55;

/// The shift (at most `reach` semitones, the smallest that does it) that makes `b` fit
/// `a`, which is itself heard `a_shift` up, and how well it then fits. By the
/// notes, or by the key labels for a song read before notes were kept. The last is
/// whether to trust it.
pub fn pair(a: &Analysis, a_shift: i32, b: &Analysis, keylock: bool) -> (i32, f64, bool) {
    if let (Some(x), Some(y)) = (whole(a), whole(b)) {
        let (ks, score) = shift_for(&x, a_shift, &y, if keylock { 2 } else { 0 });
        return (ks, score, true);
    }
    let heard = shift_camelot(&a.camelot, a_shift);
    if a.key_conf >= 0.6 && b.key_conf >= 0.6 {
        let (ks, score) = best_key_shift(&heard, &b.camelot, keylock);
        (ks, score, true)
    } else {
        (0, camelot_score(&heard, &b.camelot), false)
    }
}

/// The same for two stretches of notes.
pub fn shift_for(x: &Notes, x_shift: i32, y: &Notes, reach: i32) -> (i32, f64) {
    let own = fit(x, y, -x_shift);
    if own >= 0.85 {
        return (0, own);
    }
    for r in 1..=reach {
        let best = [r, -r].map(|s| (s, fit(x, y, s - x_shift))).into_iter().max_by(|a, b| a.1.total_cmp(&b.1)).unwrap();
        if best.1 >= 0.85 {
            return best;
        }
    }
    (0, own)
}

#[cfg(test)]
mod tests {
    use super::*;

    // A minor's notes, and the same a semitone up.
    const AM: Notes = [6.0, 0.0, 3.0, 0.0, 5.0, 2.0, 0.0, 3.0, 0.0, 8.0, 0.0, 2.0];
    fn up(n: Notes, s: usize) -> Notes {
        std::array::from_fn(|i| n[(i + 12 - s) % 12])
    }

    #[test]
    fn a_clash_is_shifted_away_and_a_fit_left_alone() {
        assert_eq!(shift_for(&AM, 0, &AM, 2), (0, 1.0));
        assert_eq!(shift_for(&AM, 0, &up(AM, 1), 2).0, -1);
        assert_eq!(shift_for(&up(AM, 1), 0, &AM, 2).0, 1);
        assert_eq!(shift_for(&AM, 0, &up(AM, 2), 1).0, 0, "two is too far for a whole song");
        // The outgoing is heard a semitone up: the incoming goes along.
        assert_eq!(shift_for(&AM, 1, &AM, 2).0, 1);
        assert!(fit(&AM, &up(AM, 1), 0) < 0.4);
    }
}

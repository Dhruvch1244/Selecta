//! Edit real sets at random and check that each can still be played:
//!
//!   cargo run --release -p selecta-core --example edit_check -- COPY_OF_library.db [EDITS_PER_SET] "PROMPT"...
//!
//! Pass a *copy* of the database: opening it runs migrations.

use std::path::Path;
use std::time::Instant;

use rayon::prelude::*;
use selecta_core::edit::{apply, swaps, ways, SetEdit};
use selecta_core::library::Library;
use selecta_core::planner::{plan, Options, Rng, SetPlan, TransitionKind};
use selecta_core::request;

/// Faults as planned, all faults, edits, refused, moves kept, pairs that stayed, ms an edit,
/// loops a song before and after.
type Outcome = (usize, Vec<String>, i32, i32, usize, usize, Vec<f64>, f64, f64);

/// What is wrong with a set, if anything.
fn faults(p: &SetPlan) -> Vec<String> {
    let mut out = vec![];
    for (i, w) in p.tracks.windows(2).enumerate() {
        let (a, b, t) = (&w[0], &w[1], &w[1].trans);
        let mut say = |s: &str| out.push(format!("{}: {s} ({} -> {}, {:?})", i + 1, a.title, b.title, t.kind));
        if t.kind == TransitionKind::Start {
            say("no way in");
        }
        let free = if i == 0 { a.in_bar } else { a.in_bar + (a.trans.from_bar + a.trans.len).saturating_sub(a.trans.enter_at) };
        if t.from_bar < free || t.enter_at < free.min(t.from_bar) {
            say("leaves before it has come in");
        }
        if t.from_bar + t.len > a.out_bar + 1 {
            say("the move runs past its end");
        }
        if a.ramp.is_some_and(|r| r.to_bar > t.from_bar || r.from_bar < free) {
            say("a tempo ride inside a move");
        }
        if a.layers.iter().any(|l| !l.over_mix && l.to_bar > t.from_bar) {
            say("a loop into the hand-over");
        }
        if a.fx.windows(2).any(|f| f[0].bar > f[1].bar) {
            say("effects out of order");
        }
    }
    let mut ids: Vec<&str> = p.tracks.iter().map(|t| t.id.as_str()).collect();
    ids.sort_unstable();
    if ids.windows(2).any(|w| w[0] == w[1]) {
        out.push("a song twice".into());
    }
    out
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (db, rest) = args.split_first().expect("usage: edit_check DB [N] PROMPT...");
    let n: usize = rest.first().and_then(|a| a.parse().ok()).unwrap_or(20);
    let prompts: Vec<&String> = rest.iter().filter(|a| a.parse::<usize>().is_err()).collect();
    let lib = Library::open(Path::new(db)).expect("open library").candidates().expect("candidates");
    let all: Vec<Outcome> = prompts
        .par_iter()
        .enumerate()
        .map(|(i, prompt)| {
            let it = request::read(prompt, &lib);
            let opts = Options { seed: 1000 + i as u64, exclude: vec![], curation: None, keylock: true, whole: false, recent: vec![] };
            let first = plan(&it, &lib, &opts).expect("plan");
            let mut rng = Rng::new(77 + i as u64);
            let mut roll = |n: usize| (rng.next_f64() * n as f64) as usize;
            let (mut p, mut bad, mut ms) = (first.clone(), faults(&first), vec![]);
            let planned = bad.len();
            let (mut edits, mut kept, mut pairs, mut refused) = (0, 0, 0, 0);
            for _ in 0..n {
                let len = p.tracks.len();
                let locked = roll(len.min(6));
                let at = locked + roll(len - locked);
                let e = match roll(5) {
                    0 => match swaps(&p, &lib, at, 5, true).get(roll(5)) {
                        Some(s) => SetEdit::Swap { at: at as u32, id: s.id.clone() },
                        None => continue,
                    },
                    1 if len > 6 => SetEdit::Remove { at: at as u32 },
                    2 => SetEdit::Move { at: at as u32, to: (locked + roll(len - locked)) as u32 },
                    3 if at > 0 => match ways(&p, &lib, at, true) {
                        w if w.is_empty() => continue,
                        w => SetEdit::Enter { at: at as u32, how: w[roll(w.len())].clone() },
                    },
                    _ => match swaps(&p, &lib, at, 5, true).get(roll(5)) {
                        Some(s) => SetEdit::Add { id: s.id.clone() },
                        None => continue,
                    },
                };
                let t = Instant::now();
                let q = match apply(&p, &lib, &e, locked, true) {
                    Ok(q) => q,
                    Err(why) => {
                        eprintln!("{prompt}: {e:?}: {why}");
                        refused += 1;
                        continue;
                    }
                };
                ms.push(t.elapsed().as_secs_f64() * 1000.0);
                edits += 1;
                bad.extend(faults(&q).into_iter().map(|f| format!("{prompt} after {e:?}: {f}")));
                if q.tracks.iter().zip(&p.tracks).take(locked).any(|(a, b)| a.id != b.id || a.in_bar != b.in_bar || a.rate != b.rate) {
                    bad.push(format!("{prompt} after {e:?}: a locked song changed"));
                }
                for w in q.tracks.windows(2) {
                    if let Some(o) = p.tracks.windows(2).find(|o| o[0].id == w[0].id && o[1].id == w[1].id) {
                        pairs += 1;
                        kept += usize::from(o[1].trans.kind == w[1].trans.kind);
                    }
                }
                p = q;
            }
            let loops = |p: &SetPlan| p.tracks.iter().map(|t| t.layers.len()).sum::<usize>();
            let per = |p: &SetPlan| loops(p) as f64 / p.tracks.len() as f64;
            (planned, bad, edits, refused, kept, pairs, ms, per(&first), per(&p))
        })
        .collect();
    let sum = |f: fn(&Outcome) -> f64| all.iter().map(f).sum::<f64>();
    let mut ms: Vec<f64> = all.iter().flat_map(|a| a.6.clone()).collect();
    ms.sort_by(f64::total_cmp);
    println!("{} sets, {} edits, {} refused", all.len(), sum(|a| a.2 as f64), sum(|a| a.3 as f64));
    println!("faults: {} in the sets as planned, {} after edits", sum(|a| a.0 as f64), sum(|a| (a.1.len() - a.0) as f64));
    println!("neighbours that stayed kept their move: {:.0}%", 100.0 * sum(|a| a.4 as f64) / sum(|a| a.5 as f64).max(1.0));
    println!("loops a song: {:.2} planned, {:.2} after all edits", sum(|a| a.7) / all.len() as f64, sum(|a| a.8) / all.len() as f64);
    println!("an edit takes {:.0} ms, 95% under {:.0} ms", ms[ms.len() / 2], ms[ms.len() * 95 / 100]);
    for f in all.iter().flat_map(|a| a.1.iter()).take(25) {
        println!("  {f}");
    }
}

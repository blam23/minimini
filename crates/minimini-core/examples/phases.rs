//! Where the time inside minimini goes, on growing synthetic histories:
//!
//!   cargo run --release -p minimini-core --example phases
//!
//! `parse` excludes token counting, which is measured by parsing again with a
//! counter that does nothing. `reuse` is the usual call of a session, with the
//! previous boundaries still fitting; `move` has to choose new ones. `tools/latency.mjs` measures what the CLI adds.

use minimini_core::synth::{self, Dialect};
use minimini_core::tokens::TokenCounter;
use minimini_core::{Compactor, Config, Request, Target, formats};
use std::time::Instant;

struct NoCount;
impl TokenCounter for NoCount {
    fn count(&self, _: &str) -> u32 {
        0
    }
}

/// Median and p95 in milliseconds.
fn stats(mut xs: Vec<f64>) -> String {
    xs.sort_by(f64::total_cmp);
    format!("{:.2}/{:.2}", xs[xs.len() / 2], xs[xs.len() * 95 / 100])
}

fn main() {
    let c = Compactor::new(Config::default());
    println!("median/p95 ms over 40 runs");
    println!("steps  MB     parse        count        reuse        move         write");
    for steps in [50, 200, 800, 2000] {
        let input = synth::session(steps, 1, Dialect::Pi).to_string();
        let mut t: [Vec<f64>; 5] = Default::default();
        for _ in 0..40 {
            let ms = |t0: Instant| t0.elapsed().as_secs_f64() * 1000.0;
            let t0 = Instant::now();
            drop(formats::parse(&input, &NoCount, 4).unwrap());
            let parse = ms(t0);
            let t0 = Instant::now();
            let mut doc = formats::parse(&input, c.counter(), 4).unwrap();
            let counted = ms(t0);
            let mut run = |prev: Option<(u32, u32)>| {
                doc.conv.reset();
                let t0 = Instant::now();
                let rep = c.compact(
                    &mut doc.conv,
                    &Request {
                        target: Target::Tokens(24_000),
                        prev_cutoff: prev.map(|p| p.0),
                        prev_drop: prev.map(|p| p.1),
                        hold: Some(48_000),
                    },
                );
                (ms(t0), (rep.cutoff_step, rep.drop_step))
            };
            let (moved, boundaries) = run(None);
            let (reuse, _) = run(Some(boundaries));
            let t0 = Instant::now();
            let mut out = String::new();
            doc.write(&mut out).unwrap();
            for (v, x) in
                t.iter_mut()
                    .zip([parse, (counted - parse).max(0.0), reuse, moved, ms(t0)])
            {
                v.push(x);
            }
        }
        let [parse, count, reuse, moved, write] = t.map(stats);
        println!(
            "{steps:<6} {:<6.2} {parse:<12} {count:<12} {reuse:<12} {moved:<12} {write}",
            input.len() as f64 / 1e6
        );
    }
}

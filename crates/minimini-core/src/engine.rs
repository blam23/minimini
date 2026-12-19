//! Drives the reduction ladder towards a token goal.

use crate::config::{Config, Mode};
use crate::ir::{Conversation, Role};
use crate::note;
use crate::stages::{self, Ctx, Stage, StageStats};
use crate::tokens::{Heuristic, TokenCounter};
use serde::Serialize;
use std::time::Instant;

#[derive(Clone, Copy, Debug)]
pub enum Target {
    /// Absolute token budget.
    Tokens(u64),
    /// Fraction of the current size.
    Ratio(f64),
}

#[derive(Clone, Debug)]
pub struct Request {
    pub target: Target,
    /// Stable mode: the cutoff step reported by the previous call for this
    /// conversation. Reusing it while it still meets the goal keeps the
    /// prefix byte-identical; when it must move, it moves to a low-water
    /// mark so it stays put for a while.
    pub prev_cutoff: Option<u32>,
    /// Stable mode: the drop step reported by the previous call.
    pub prev_drop: Option<u32>,
    /// Stable mode: hysteresis ceiling in tokens (default: the target).
    /// Previous boundaries are kept while the result stays within `hold`;
    /// only when they stop fitting does everything move, to the low-water
    /// mark below the target. With `hold` above the target, `target` is where
    /// a move lands and `hold` is when one happens: the meaning of a
    /// trigger/target pair. Without it, every call above the target moves the
    /// boundaries again and the prompt cache is rewritten.
    pub hold: Option<u64>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct Report {
    pub mode: &'static str,
    pub tokens_before: u64,
    pub tokens_after: u64,
    pub goal: u64,
    pub met: bool,
    /// Stable mode: assistant step before which everything was compacted
    /// (pass back as `prev_cutoff` next call).
    pub cutoff_step: u32,
    /// Stable mode: whole assistant steps before this one were removed
    /// (pass back as `prev_drop`).
    pub drop_step: u32,
    /// Stable mode: budget fallback had to edit after the cutoff, so the
    /// prefix may differ from the previous call's.
    pub stability_broken: bool,
    pub messages: usize,
    pub steps: u32,
    pub stages: Vec<StageStats>,
    pub micros: u64,
}

pub struct Compactor {
    pub cfg: Config,
    stages: Vec<Box<dyn Stage>>,
    counter: Box<dyn TokenCounter>,
}

impl Compactor {
    pub fn new(cfg: Config) -> Self {
        let counter = Box::new(Heuristic {
            scale: cfg.tokens.scale,
            digit_group: cfg.tokens.digit_group,
        });
        Self::with_counter(cfg, counter)
    }

    pub fn with_counter(cfg: Config, counter: Box<dyn TokenCounter>) -> Self {
        let stages = cfg.stages.iter().map(stages::build).collect();
        Self {
            cfg,
            stages,
            counter,
        }
    }

    /// Add a custom stage at the end of the ladder.
    pub fn push_stage(&mut self, stage: Box<dyn Stage>) {
        self.stages.push(stage);
    }

    pub fn counter(&self) -> &dyn TokenCounter {
        self.counter.as_ref()
    }

    pub fn compact(&self, conv: &mut Conversation<'_>, req: &Request) -> Report {
        let t0 = Instant::now();
        let before = conv.total_tokens();
        let target = match req.target {
            Target::Tokens(t) => t,
            Target::Ratio(r) => (before as f64 * r) as u64,
        };
        let goal = (target as f64 * (1.0 - self.cfg.safety_margin)) as u64;
        let hold_raw = req.hold.unwrap_or(target).max(target);
        let hold = (hold_raw as f64 * (1.0 - self.cfg.safety_margin)) as u64;
        let steps = conv.step_count();
        let w = self.window(conv, goal);
        let first_protected = if steps > w { steps - w + 1 } else { 1 };
        let window_start = if steps > w {
            conv.step_start(first_protected)
        } else {
            0
        };

        let mut rep = Report {
            mode: match self.cfg.mode {
                Mode::Budget => "budget",
                Mode::Stable => "stable",
            },
            tokens_before: before,
            goal,
            messages: conv.messages.len(),
            steps,
            ..Default::default()
        };

        let mut total = before;
        let n = conv.messages.len();
        match self.cfg.mode {
            Mode::Budget => {
                if total > goal {
                    total = self.run(
                        conv,
                        &mut rep,
                        total,
                        goal,
                        false,
                        0..n,
                        n,
                        window_start,
                        |_| true,
                    );
                    total = self.add_note(conv, total, window_start, true);
                } else {
                    total = self.run_always(conv, &mut rep, total, goal, n);
                }
            }
            Mode::Stable => {
                let q = self.cfg.stable.quantum_steps.max(1);
                // Latest possible cutoff: the start of the protected window.
                let maxk = if steps > w { first_protected } else { 0 };
                let (pk, pd) = (req.prev_cutoff.unwrap_or(0), req.prev_drop.unwrap_or(0));
                let hinted = pk > 0 && pk <= maxk && pd <= pk;
                if total > hold || pk > 0 {
                    // Reuse the previous boundaries while they still fit: the
                    // rendering depends only on (input, k, d), so the prefix
                    // is byte-identical to the previous call's.
                    let reuse = if hinted {
                        let res = self.attempt(conv, before, goal, pk, pd);
                        (res.0 <= hold).then_some((pk, pd, res))
                    } else {
                        None
                    };
                    let (k, d, res) = match reuse {
                        Some(r) => r,
                        None => {
                            // Move (or set) the boundaries, aiming below the
                            // goal so they hold while the conversation grows.
                            let tgt = (goal as f64 * self.cfg.stable.low_water) as u64;
                            let (min_k, min_d) = if hinted { (pk, pd) } else { (0, 0) };
                            let next = |x: u32, max: u32| {
                                (x / q).saturating_add(1).saturating_mul(q).min(max)
                            };
                            let mut k = if maxk > 0 {
                                self.choose_cutoff(conv, total, tgt, maxk, q, min_k)
                            } else {
                                0
                            };
                            let mut d = min_d.min(k);
                            let mut res = self.attempt(conv, before, goal, k, d);
                            while res.0 > tgt && k < maxk {
                                k = next(k, maxk);
                                res = self.attempt(conv, before, goal, k, d);
                            }
                            // Masking alone has a floor (each step keeps a
                            // stub), so long sessions also drop whole steps
                            // before a second boundary `d <= k`.
                            if k > 0 && res.0 > tgt {
                                // Drops rewrite the start of the history (a
                                // full prefix-cache miss), so aim lower.
                                let tgt_d = (goal as f64 * self.cfg.stable.drop_low_water) as u64;
                                d = self.choose_drop(conv, res.0, tgt_d, k, q, d);
                                res = self.attempt(conv, before, goal, k, d);
                                while res.0 > tgt_d && d < k {
                                    d = next(d, k);
                                    res = self.attempt(conv, before, goal, k, d);
                                }
                            }
                            (k, d, res)
                        }
                    };
                    total = res.0;
                    rep.stages = res.1;
                    rep.cutoff_step = k;
                    rep.drop_step = d;
                } else {
                    // Nothing to compact; item-local always-on stages (the
                    // ingestion cap) still apply, as they would inside any
                    // later attempt, so the bytes do not change at that point.
                    total = self.run_always(conv, &mut rep, total, goal, n);
                }
                if total > hold {
                    // Budget fallback after the cutoff. Edits are oldest-first
                    // and grow monotonically with the conversation, but a
                    // later call may edit messages this one left alone.
                    let c = if rep.cutoff_step > 0 {
                        conv.step_start(rep.cutoff_step)
                    } else {
                        0
                    };
                    let before_b = total;
                    total = self.run(
                        conv,
                        &mut rep,
                        total,
                        goal,
                        false,
                        c..n,
                        n,
                        window_start,
                        |s| !s.local(),
                    );
                    rep.stability_broken = total != before_b;
                }
            }
        }
        rep.tokens_after = total;
        debug_assert_eq!(total, conv.total_tokens());
        rep.met = total <= hold_raw;
        rep.micros = t0.elapsed().as_micros() as u64;
        rep
    }

    /// Recent-window size in steps: `window_steps`, shrunk (to no fewer than
    /// `window_min_steps`) while the window's raw size exceeds
    /// `window_max_fraction` of the goal, so small context windows still
    /// leave room for the compacted history.
    fn window(&self, conv: &Conversation<'_>, goal: u64) -> u32 {
        let cap = (goal as f64 * self.cfg.window_max_fraction) as u64;
        let max = self.cfg.window_steps;
        let min = self.cfg.window_min_steps.min(max);
        let mut tokens = 0u64;
        let mut w = 0u32;
        for m in conv.messages.iter().rev() {
            let r = m.items.start as usize..m.items.end as usize;
            tokens += m.overhead as u64
                + conv.items[r]
                    .iter()
                    .map(|i| i.tokens_orig as u64)
                    .sum::<u64>();
            if m.role == Role::Assistant {
                // Including this step's assistant message completes step w+1.
                if tokens > cap && w >= min {
                    break;
                }
                w += 1;
                if w >= max {
                    break;
                }
            }
        }
        w.max(min)
    }

    /// Run only the stages that apply regardless of budget (`always`), over
    /// the whole conversation.
    fn run_always(
        &self,
        conv: &mut Conversation<'_>,
        rep: &mut Report,
        total: u64,
        goal: u64,
        n: usize,
    ) -> u64 {
        if !self.stages.iter().any(|s| s.always()) {
            return total;
        }
        self.run(conv, rep, total, goal, true, 0..n, n, 0, |s| s.always())
    }

    /// One stable-mode rendering: local stages everywhere, prefix stages
    /// before step `k`, steps before `d` dropped, then the note. Depends only
    /// on (input, k, d), so equal hints give byte-equal prefixes.
    fn attempt(
        &self,
        conv: &mut Conversation<'_>,
        before: u64,
        goal: u64,
        k: u32,
        d: u32,
    ) -> (u64, Vec<StageStats>) {
        conv.reset();
        let n = conv.messages.len();
        let mut r = Report::default();
        let mut t = self.run(conv, &mut r, before, goal, true, 0..n, n, 0, |s| s.local());
        if k > 0 {
            let c = conv.step_start(k);
            let prefix = |s: &dyn Stage| s.stable_prefix() && !s.local();
            t = self.run(conv, &mut r, t, goal, true, 0..c, c, c, prefix);
            if d > 0 {
                let ds = conv.step_start(d.min(k));
                let mut st = StageStats {
                    name: "drop_steps",
                    ..Default::default()
                };
                // Pinned content and the latest write steps stay.
                let keep = stages::protected_steps(conv, &self.cfg.tools, ds);
                for (m, kept) in keep.iter().enumerate() {
                    if *kept {
                        continue;
                    }
                    let msg = &mut conv.messages[m];
                    if matches!(msg.role, Role::Assistant | Role::Tool) && !msg.dropped {
                        msg.dropped = true;
                        let r = msg.items.start as usize..msg.items.end as usize;
                        let tok = msg.overhead as u64
                            + conv.items[r].iter().map(|i| i.tokens as u64).sum::<u64>();
                        t -= tok;
                        st.edits += 1;
                        st.saved += tok as i64;
                    }
                }
                r.stages.push(st);
            }
            t = self.add_note(conv, t, c, false);
        }
        (t, r.stages)
    }

    /// Pick the drop step: the first candidate (multiples of `q` from
    /// `min`, then `k`) whose removal brings the current rendering to `tgt`.
    fn choose_drop(
        &self,
        conv: &Conversation<'_>,
        t: u64,
        tgt: u64,
        k: u32,
        q: u32,
        min: u32,
    ) -> u32 {
        let c = conv.step_start(k);
        // Mirror `attempt`: pinned content and the latest write steps stay.
        let keep = stages::protected_steps(conv, &self.cfg.tools, c);
        let mut saved = vec![0u64; c + 1];
        for m in 0..c {
            let msg = &conv.messages[m];
            let s = if !keep[m] && matches!(msg.role, Role::Assistant | Role::Tool) && !msg.dropped
            {
                let r = msg.items.start as usize..msg.items.end as usize;
                msg.overhead as u64 + conv.items[r].iter().map(|i| i.tokens as u64).sum::<u64>()
            } else {
                0
            };
            saved[m + 1] = saved[m] + s;
        }
        let after = |d: u32| t.saturating_sub(saved[conv.step_start(d).min(c)]);
        candidates(q, min, k)
            .find(|&d| after(d) <= tgt)
            .unwrap_or(k)
    }

    /// Pick the cutoff step: the first candidate (multiples of `q` from
    /// `min`, then `maxk`) whose estimated result reaches `tgt`.
    fn choose_cutoff(
        &self,
        conv: &mut Conversation<'_>,
        total: u64,
        tgt: u64,
        maxk: u32,
        q: u32,
        min: u32,
    ) -> u32 {
        // Dry run over the largest possible prefix to estimate savings per
        // message, then undo it.
        let c_max = conv.step_start(maxk);
        let n = conv.messages.len();
        let mut scratch = Report::default();
        self.run(conv, &mut scratch, total, 0, true, 0..n, n, 0, |s| {
            s.local()
        });
        let tail_saved: u64 = conv.items[conv.messages[c_max.min(n - 1)].items.start as usize..]
            .iter()
            .map(|i| (i.tokens_orig as u64).saturating_sub(i.tokens as u64))
            .sum();
        self.run(
            conv,
            &mut scratch,
            total,
            0,
            true,
            0..c_max,
            c_max,
            c_max,
            |s| s.stable_prefix() && !s.local(),
        );
        let mut saved_before = vec![0u64; c_max + 1];
        for m in 0..c_max {
            let r = conv.items_of(m);
            let s: u64 = conv.items[r]
                .iter()
                .map(|i| (i.tokens_orig as u64).saturating_sub(i.tokens as u64))
                .sum();
            saved_before[m + 1] = saved_before[m] + s;
        }
        conv.reset();
        let after =
            |k: u32| total.saturating_sub(saved_before[conv.step_start(k).min(c_max)] + tail_saved);
        candidates(q, min, maxk)
            .find(|&k| after(k) <= tgt)
            .unwrap_or(maxk)
    }

    #[allow(clippy::too_many_arguments)]
    fn run(
        &self,
        conv: &mut Conversation<'_>,
        rep: &mut Report,
        total: u64,
        goal: u64,
        exhaustive: bool,
        region: std::ops::Range<usize>,
        horizon: usize,
        window_start: usize,
        filter: impl Fn(&dyn Stage) -> bool,
    ) -> u64 {
        let mut cx = Ctx {
            conv,
            counter: self.counter.as_ref(),
            tools: &self.cfg.tools,
            total,
            goal,
            exhaustive,
            region,
            horizon,
            window_start,
            stats: StageStats::default(),
        };
        for st in &self.stages {
            if cx.done() {
                break;
            }
            if !filter(st.as_ref()) {
                continue;
            }
            let t = Instant::now();
            cx.stats = StageStats {
                name: st.name(),
                ..Default::default()
            };
            st.run(&mut cx);
            cx.stats.micros = t.elapsed().as_micros() as u64;
            if cx.stats.edits > 0 {
                rep.stages.push(cx.stats.clone());
            }
        }
        cx.total
    }

    /// Append the compaction note to the last edited tool result before
    /// `end` (messages). In budget mode the note covers up to that result.
    fn add_note(&self, conv: &mut Conversation<'_>, total: u64, end: usize, budget: bool) -> u64 {
        if !self.cfg.note.enabled || end == 0 {
            return total;
        }
        let Some(anchor) = note::anchor(conv, end) else {
            return total;
        };
        let upto = if budget {
            conv.items[anchor].msg as usize + 1
        } else {
            end
        };
        let text = note::build(conv, upto, &self.cfg);
        if text.is_empty() {
            return total;
        }
        let it = &mut conv.items[anchor];
        let new = format!("{}\n{}", it.text(), text);
        let tokens = self.counter.count(&new);
        let old = it.tokens;
        it.tokens = tokens;
        it.edit = Some(new);
        total + tokens as u64 - old as u64
    }
}

/// Boundary candidates: `min` itself (if > 0), multiples of `q` above it, and
/// finally `max`.
fn candidates(q: u32, min: u32, max: u32) -> impl Iterator<Item = u32> {
    let q = q.max(1);
    let first = (min > 0 && min <= max).then_some(min);
    let start = (min / q).saturating_add(1);
    first
        .into_iter()
        .chain(
            (start..)
                .map_while(move |i| i.checked_mul(q))
                .take_while(move |&x| x < max),
        )
        .chain(std::iter::once(max))
}

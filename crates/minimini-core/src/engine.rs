//! Drives the reduction ladder towards a token goal.

use crate::config::{Config, Mode, StageConfig};
use crate::ir::{Conversation, Item, Kind, Role};
use crate::note::{self, Note};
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
    /// Stable mode only (budget mode ignores it): hysteresis ceiling, i.e. the
    /// trigger, in tokens (default: the target).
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
    /// Requested target in tokens (a ratio is resolved against
    /// `tokens_before`).
    pub target: u64,
    /// Internal stopping point: the target less the safety margin.
    pub goal: u64,
    /// The count `met` is judged against: the target in budget mode, the
    /// hold (trigger) in stable mode.
    pub ceiling: u64,
    /// Whether the result is within `ceiling`. In stable mode a result
    /// between the target and the hold is fine; see `target_met`.
    pub met: bool,
    /// Whether the result is within the requested target.
    pub target_met: bool,
    /// Hard limit in effect, if one was set.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hard_limit: Option<u64>,
    /// Whether the estimated result is within the hard limit. Token counts
    /// are estimates, so this is not a guarantee that the request fits.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub within_hard_limit: Option<bool>,
    /// Stable mode exceeded the hard limit and was replaced by a budget
    /// rendering from scratch: the prefix is new and there are no boundaries.
    pub recovered: bool,
    /// Tokens no built-in stage can remove under this configuration: a lower
    /// bound on any result.
    pub protected_tokens: u64,
    /// Why `met` is false.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub miss_reason: Option<MissReason>,
    /// Non-text content parts (images, ...) in the input. They are passed
    /// through but not counted: the caller must reserve room for them.
    pub uncounted_parts: u32,
    /// Tokens the compaction note added. Not part of `stages`:
    /// `tokens_after = tokens_before - sum(stages.saved) + note_tokens`.
    pub note_tokens: i64,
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

/// Why a result is above its ceiling.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MissReason {
    /// Protected content alone exceeds the ceiling: no compaction can help.
    ProtectedContent,
    /// The stages ran out of things to reduce.
    StagesExhausted,
}

/// A note appended to a tool result, with what is needed to take it back.
struct PlacedNote {
    item: usize,
    /// End of the messages the note covers.
    upto: usize,
    prev_edit: Option<String>,
    prev_tokens: u32,
    delta: i64,
}

/// One stable-mode rendering.
struct Rendering {
    total: u64,
    stages: Vec<StageStats>,
    note: Option<PlacedNote>,
}

pub struct Compactor {
    pub cfg: Config,
    /// See [`Compactor::with_hard_limit`].
    hard_limit: Option<u64>,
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
            hard_limit: None,
            stages,
            counter,
        }
    }

    /// Set the most message tokens a request may hold (the context window
    /// less whatever the caller reserves). With target and hold (trigger):
    /// above the trigger, compaction aims for the target; above the hard
    /// limit, stable mode gives up its prefix and boundaries if a fresh
    /// budget rendering is smaller. Requires target <= hold <= hard limit.
    pub fn with_hard_limit(mut self, tokens: u64) -> Self {
        self.hard_limit = Some(tokens);
        self
    }

    /// Check the ordering target <= hold <= hard limit. Without a hard limit
    /// anything goes (a hold below the target is raised to it).
    pub fn check(&self, req: &Request) -> Result<(), String> {
        if let Target::Ratio(r) = req.target {
            if !r.is_finite() || r <= 0.0 {
                return Err(format!("ratio must be finite and > 0, got {r}"));
            }
        }
        let Some(hard) = self.hard_limit else {
            return Ok(());
        };
        if let Target::Tokens(t) = req.target {
            if t > hard {
                return Err(format!("target ({t}) must be <= hard limit ({hard})"));
            }
            if let Some(h) = req.hold.filter(|&h| h < t) {
                return Err(format!("target ({t}) must be <= hold ({h})"));
            }
        }
        if let Some(h) = req.hold.filter(|&h| h > hard) {
            return Err(format!("hold ({h}) must be <= hard limit ({hard})"));
        }
        Ok(())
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
        let hard = self.hard_limit.unwrap_or(u64::MAX);
        let target = target.min(hard);
        let goal = (target as f64 * (1.0 - self.cfg.safety_margin)) as u64;
        let hold_raw = req.hold.unwrap_or(target).max(target).min(hard);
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
            target,
            goal,
            ceiling: match self.cfg.mode {
                Mode::Budget => target,
                Mode::Stable => hold_raw,
            },
            hard_limit: self.hard_limit,
            protected_tokens: self.protected(conv, window_start),
            uncounted_parts: conv.uncounted_parts,
            messages: conv.messages.len(),
            steps,
            ..Default::default()
        };

        let mut total = before;
        let n = conv.messages.len();
        match self.cfg.mode {
            Mode::Budget => {
                total = self.budget_pass(conv, &mut rep, total, goal, window_start);
            }
            Mode::Stable => {
                let q = self.cfg.stable.quantum_steps.max(1);
                // Latest possible cutoff: the start of the protected window.
                let maxk = if steps > w { first_protected } else { 0 };
                let (pk, pd) = (req.prev_cutoff.unwrap_or(0), req.prev_drop.unwrap_or(0));
                let hinted = pk > 0 && pk <= maxk && pd <= pk;
                let mut note = None;
                if total > hold || pk > 0 {
                    // Reuse the previous boundaries while they still fit: the
                    // rendering depends only on (input, k, d), so the prefix
                    // is byte-identical to the previous call's.
                    let reuse = if hinted {
                        let res = self.attempt(conv, before, goal, pk, pd);
                        (res.total <= hold).then_some((pk, pd, res))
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
                            while res.total > tgt && k < maxk {
                                k = next(k, maxk);
                                res = self.attempt(conv, before, goal, k, d);
                            }
                            // Masking alone has a floor (each step keeps a
                            // stub), so long sessions also drop whole steps
                            // before a second boundary `d <= k`.
                            if k > 0 && res.total > tgt {
                                // Drops rewrite the start of the history (a
                                // full prefix-cache miss), so aim lower.
                                let tgt_d = (goal as f64 * self.cfg.stable.drop_low_water) as u64;
                                d = self.choose_drop(conv, res.total, tgt_d, k, q, d);
                                res = self.attempt(conv, before, goal, k, d);
                                while res.total > tgt_d && d < k {
                                    d = next(d, k);
                                    res = self.attempt(conv, before, goal, k, d);
                                }
                            }
                            (k, d, res)
                        }
                    };
                    total = res.total;
                    rep.stages = res.stages;
                    rep.note_tokens = res.note.as_ref().map_or(0, |p| p.delta);
                    note = res.note;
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
                    if let Some(p) = note.filter(|_| total > hold_raw) {
                        total = self.refit_note(conv, &mut rep, total, hold_raw, hard, p);
                    }
                }
                if total > hard {
                    total = self.recover(conv, &mut rep, before, total, goal, window_start);
                }
            }
        }
        rep.tokens_after = total;
        debug_assert_eq!(total, conv.total_tokens());
        rep.met = total <= rep.ceiling;
        rep.target_met = total <= target;
        rep.within_hard_limit = self.hard_limit.map(|h| total <= h);
        if !rep.met {
            rep.miss_reason = Some(if rep.protected_tokens > rep.ceiling {
                MissReason::ProtectedContent
            } else {
                MissReason::StagesExhausted
            });
        }
        rep.micros = t0.elapsed().as_micros() as u64;
        rep
    }

    /// Budget mode: the ladder until the goal is met, then the note, sized to
    /// stay within the target.
    fn budget_pass(
        &self,
        conv: &mut Conversation<'_>,
        rep: &mut Report,
        total: u64,
        goal: u64,
        window_start: usize,
    ) -> u64 {
        let n = conv.messages.len();
        if total <= goal {
            return self.run_always(conv, rep, total, goal, n);
        }
        let total = self.run(conv, rep, total, goal, false, 0..n, n, window_start, |_| {
            true
        });
        let (total, note) = self.add_note(conv, total, window_start, Some(rep.target));
        rep.note_tokens = note.map_or(0, |p| p.delta);
        total
    }

    /// The stable rendering is above the hard limit: try budget mode from
    /// scratch and keep whichever is smaller. A request that is rejected
    /// costs more than a cold prompt cache.
    fn recover(
        &self,
        conv: &mut Conversation<'_>,
        rep: &mut Report,
        before: u64,
        stable_total: u64,
        goal: u64,
        window_start: usize,
    ) -> u64 {
        let items: Vec<_> = conv
            .items
            .iter_mut()
            .map(|i| (i.edit.take(), i.tokens, i.pinned, i.stubbed))
            .collect();
        let dropped: Vec<bool> = conv.messages.iter().map(|m| m.dropped).collect();
        conv.reset();
        let mut r = Report {
            target: rep.target,
            ..Default::default()
        };
        let total = self.budget_pass(conv, &mut r, before, goal, window_start);
        if total < stable_total {
            rep.stages = r.stages;
            rep.note_tokens = r.note_tokens;
            rep.cutoff_step = 0;
            rep.drop_step = 0;
            rep.stability_broken = true;
            rep.recovered = true;
            return total;
        }
        for (it, (edit, tokens, pinned, stubbed)) in conv.items.iter_mut().zip(items) {
            it.edit = edit;
            it.tokens = tokens;
            it.pinned = pinned;
            it.stubbed = stubbed;
        }
        for (m, d) in conv.messages.iter_mut().zip(dropped) {
            m.dropped = d;
        }
        stable_total
    }

    /// Lower bound on any result: what the built-in stages never edit or
    /// drop. System, user and other non-agent text always counts. Steps that
    /// cannot be dropped (the recent window and the latest writes) count
    /// their framing, replies and results of excluded tools, plus, inside the
    /// window, their tool calls. Reducible content is not counted.
    fn protected(&self, conv: &Conversation<'_>, window_start: usize) -> u64 {
        let can_drop = self.cfg.mode == Mode::Stable
            || self
                .cfg
                .stages
                .iter()
                .any(|s| matches!(s, StageConfig::DropOldest(d) if !d.disabled));
        let writes = stages::protected_steps(conv, &self.cfg.tools, window_start);
        let excluded = |i: &Item<'_>| {
            i.tool_name
                .as_deref()
                .is_some_and(|n| self.cfg.tools.exclude.iter().any(|e| e == n))
        };
        let mut sum = 0u64;
        for (mi, m) in conv.messages.iter().enumerate() {
            let agent = matches!(m.role, Role::Assistant | Role::Tool);
            let recent = mi >= window_start;
            if agent && can_drop && !recent && !writes[mi] {
                continue;
            }
            sum += m.overhead as u64;
            for it in &conv.items[conv.items_of(mi)] {
                let fixed = match it.kind {
                    Kind::System | Kind::User | Kind::AssistantText => true,
                    Kind::ToolCall => recent,
                    Kind::ToolResult => excluded(it),
                    Kind::Thinking => false,
                };
                if fixed {
                    sum += it.tokens_orig as u64;
                }
            }
        }
        sum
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
    ) -> Rendering {
        conv.reset();
        let n = conv.messages.len();
        let mut r = Report::default();
        let mut t = self.run(conv, &mut r, before, goal, true, 0..n, n, 0, |s| s.local());
        let mut note = None;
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
            // Always the full note: its text may only depend on (input, k, d).
            (t, note) = self.add_note(conv, t, c, None);
        }
        Rendering {
            total: t,
            stages: r.stages,
            note,
        }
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
    /// `end` (messages). With a `limit` (budget mode) the note covers up to
    /// that result, and is shortened or left out to keep the total within it.
    fn add_note(
        &self,
        conv: &mut Conversation<'_>,
        total: u64,
        end: usize,
        limit: Option<u64>,
    ) -> (u64, Option<PlacedNote>) {
        if !self.cfg.note.enabled || end == 0 {
            return (total, None);
        }
        let Some(anchor) = note::anchor(conv, end) else {
            return (total, None);
        };
        let upto = if limit.is_some() {
            conv.items[anchor].msg as usize + 1
        } else {
            end
        };
        self.place_note(conv, total, anchor, upto, limit.unwrap_or(u64::MAX))
    }

    /// Put the largest note that keeps the total within `limit` on item
    /// `anchor`, counting the whole edited text.
    fn place_note(
        &self,
        conv: &mut Conversation<'_>,
        total: u64,
        anchor: usize,
        upto: usize,
        limit: u64,
    ) -> (u64, Option<PlacedNote>) {
        let old = conv.items[anchor].tokens;
        let rest = total - old as u64;
        let fitted = {
            let Some(note) = Note::collect(conv, upto, &self.cfg) else {
                return (total, None);
            };
            let base = conv.items[anchor].text();
            let fit = |keep: Option<usize>| {
                let text = format!("{base}\n{}", note.render(keep));
                let tokens = self.counter.count(&text);
                (rest + tokens as u64 <= limit).then_some((text, tokens))
            };
            fit(None).or_else(|| {
                // Largest number of entries that fits. `best` is always a
                // counted fit, so a non-monotonic counter only costs entries.
                let (mut lo, mut hi, mut best) = (1, note.listed().saturating_sub(1), None);
                while lo <= hi {
                    let mid = lo + (hi - lo) / 2;
                    match fit(Some(mid)) {
                        Some(f) => {
                            best = Some(f);
                            lo = mid + 1;
                        }
                        None => hi = mid - 1,
                    }
                }
                best
            })
        };
        let Some((text, tokens)) = fitted else {
            return (total, None);
        };
        let it = &mut conv.items[anchor];
        it.tokens = tokens;
        let placed = PlacedNote {
            item: anchor,
            upto,
            prev_edit: it.edit.replace(text),
            prev_tokens: old,
            delta: tokens as i64 - old as i64,
        };
        (rest + tokens as u64, Some(placed))
    }

    /// Stable mode is over `limit` even after the fallback. If the note is
    /// what does not fit, shorten or remove it; that changes the prefix.
    fn refit_note(
        &self,
        conv: &mut Conversation<'_>,
        rep: &mut Report,
        total: u64,
        hold: u64,
        hard: u64,
        p: PlacedNote,
    ) -> u64 {
        let it = &mut conv.items[p.item];
        // The fallback may have dropped or cut the anchor since.
        let intact = it.tokens as i64 == p.prev_tokens as i64 + p.delta
            && !conv.messages[it.msg as usize].dropped;
        let without = (total as i64 - p.delta) as u64;
        // If even the base rendering exceeds hold, only change the note
        // when that can save this rendering from hard-limit recovery.
        let limit = if without > hold && total > hard {
            hard
        } else {
            hold
        };
        if !intact || without > limit {
            return total;
        }
        it.edit = p.prev_edit;
        it.tokens = p.prev_tokens;
        let (total, note) = self.place_note(conv, without, p.item, p.upto, limit);
        rep.note_tokens = note.map_or(0, |n| n.delta);
        rep.stability_broken = true;
        total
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn note_can_be_omitted_to_meet_hard_limit_when_hold_is_unreachable() {
        let c = Compactor::new(Config::default());
        let input = r#"[
            {"role":"assistant","content":null,"tool_calls":[
                {"id":"a","type":"function","function":{"name":"bash","arguments":"{\"command\":\"echo hello\"}"}}
            ]},
            {"role":"tool","tool_call_id":"a","content":"hello"}
        ]"#;
        let mut conv = crate::formats::parse(input, c.counter(), 4).unwrap().conv;
        let anchor = conv.items.len() - 1;
        let base = conv.total_tokens();
        let (total, note) = c.place_note(&mut conv, base, anchor, 2, u64::MAX);
        let note = note.expect("fixture should produce a note");
        assert!(total > base);
        let mut rep = Report {
            note_tokens: note.delta,
            ..Default::default()
        };

        assert_eq!(
            c.refit_note(&mut conv, &mut rep, total, base - 1, base, note),
            base
        );
        assert_eq!(conv.total_tokens(), base);
        assert_eq!(conv.items[anchor].text(), "hello");
        assert_eq!(rep.note_tokens, 0);
        assert!(rep.stability_broken);
    }
}

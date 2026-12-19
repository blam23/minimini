//! The reduction ladder. Each stage edits items through [`Ctx`], which keeps
//! the running token total and tells the stage when to stop.
//!
//! To add a stage: implement [`Stage`], add a variant to
//! [`crate::config::StageConfig`] and a line to [`build`].

mod cap;
mod dedup;
mod drop_oldest;
mod mask;
mod normalize;
mod thinking;
mod truncate;

pub use cap::Cap;
pub use dedup::Dedup;
pub use drop_oldest::DropOldest;
pub use mask::Mask;
pub use normalize::Normalize;
pub use thinking::Thinking;
pub use truncate::Truncate;

use crate::config::{StageConfig, ToolsConfig};
use crate::ir::{Conversation, Kind};
use crate::tokens::TokenCounter;
use serde::Serialize;
use std::ops::Range;

pub trait Stage: Send + Sync {
    fn name(&self) -> &'static str;

    /// Whether this stage runs when building a cache-stable prefix. Stages
    /// that only make sense under budget pressure (truncating recent output,
    /// dropping steps) return false.
    fn stable_prefix(&self) -> bool {
        true
    }

    /// Whether the stage is item-local and deterministic (an item's result
    /// depends only on that item). Stable mode applies local stages to the
    /// whole conversation, since they cannot disturb a cached prefix.
    fn local(&self) -> bool {
        false
    }

    /// Whether the stage applies even when the history is under budget and
    /// no compaction is needed (an ingestion cap). Only meaningful together
    /// with [`Stage::local`]: an always-on stage must not depend on other
    /// items, or it could disturb a cached prefix.
    fn always(&self) -> bool {
        false
    }

    fn run(&self, cx: &mut Ctx<'_, '_>);
}

pub fn build(cfg: &StageConfig) -> Box<dyn Stage> {
    match cfg {
        StageConfig::Normalize(c) => Box::new(Normalize(c.clone())),
        StageConfig::Cap(c) => Box::new(Cap(c.clone())),
        StageConfig::Dedup(c) => Box::new(Dedup(c.clone())),
        StageConfig::Thinking(c) => Box::new(Thinking(c.clone())),
        StageConfig::Mask(c) => Box::new(Mask(c.clone())),
        StageConfig::Truncate(c) => Box::new(Truncate(c.clone())),
        StageConfig::DropOldest(c) => Box::new(DropOldest(c.clone())),
    }
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct StageStats {
    pub name: &'static str,
    pub edits: u32,
    pub saved: i64,
    pub micros: u64,
}

/// Steps (an assistant message plus the tool results after it) among the
/// first `limit` messages that must not be dropped: steps holding pinned
/// content, and the last `tools.keep_write_steps` steps that called a write
/// tool. Indexed by message.
pub fn protected_steps(conv: &Conversation<'_>, tools: &ToolsConfig, limit: usize) -> Vec<bool> {
    let limit = limit.min(conv.messages.len());
    let mut keep = vec![false; limit];
    let mut mark = |call_msg: usize| {
        let mut m = call_msg;
        while m < limit && (m == call_msg || conv.messages[m].role == crate::ir::Role::Tool) {
            keep[m] = true;
            m += 1;
        }
    };
    for it in conv.items.iter().filter(|i| i.pinned) {
        mark(
            it.call_item
                .map_or(it.msg as usize, |c| conv.items[c as usize].msg as usize),
        );
    }
    if tools.keep_write_steps > 0 {
        let mut writes: Vec<usize> = Vec::new();
        for it in &conv.items {
            let msg = it.msg as usize;
            if it.kind == Kind::ToolCall
                && msg < limit
                && it
                    .tool_name
                    .as_deref()
                    .is_some_and(|n| tools.write.iter().any(|w| w == n))
                && writes.last() != Some(&msg)
            {
                writes.push(msg);
            }
        }
        let from = writes.len().saturating_sub(tools.keep_write_steps as usize);
        for &msg in &writes[from..] {
            mark(msg);
        }
    }
    keep
}

/// What a stage may touch and when it should stop.
pub struct Ctx<'c, 'a> {
    pub conv: &'c mut Conversation<'a>,
    pub counter: &'c dyn TokenCounter,
    pub tools: &'c ToolsConfig,
    /// Current token total.
    pub total: u64,
    /// Stop once `total <= goal` (unless `exhaustive`).
    pub goal: u64,
    /// Apply to every eligible item regardless of the goal (stable prefix).
    pub exhaustive: bool,
    /// Messages a stage may edit.
    pub region: Range<usize>,
    /// Messages at or after this index must not influence edits (keeps a
    /// stable prefix independent of later content).
    pub horizon: usize,
    /// Start of the protected recent window; masking-type stages stay
    /// before it.
    pub window_start: usize,
    pub stats: StageStats,
}

impl<'c, 'a> Ctx<'c, 'a> {
    #[inline]
    pub fn done(&self) -> bool {
        !self.exhaustive && self.total <= self.goal
    }

    /// Region clipped to before the recent window.
    pub fn old_region(&self) -> Range<usize> {
        self.region.start..self.region.end.min(self.window_start)
    }

    /// Item index range for a message range.
    pub fn item_range(&self, msgs: Range<usize>) -> Range<usize> {
        if msgs.is_empty() {
            return 0..0;
        }
        let s = self.conv.messages[msgs.start].items.start as usize;
        let e = self.conv.messages[msgs.end - 1].items.end as usize;
        s..e
    }

    /// Replace an item's text, updating token accounting.
    pub fn set(&mut self, item: usize, text: String) {
        let it = &mut self.conv.items[item];
        let tokens = self.counter.count(&text);
        let old = it.tokens;
        it.tokens = tokens;
        it.edit = Some(text);
        let msg = it.msg as usize;
        if !self.conv.messages[msg].dropped {
            self.total = self.total + tokens as u64 - old as u64;
        }
        self.stats.edits += 1;
        self.stats.saved += old as i64 - tokens as i64;
    }

    pub fn drop_message(&mut self, msg: usize) {
        let m = &mut self.conv.messages[msg];
        if m.dropped {
            return;
        }
        m.dropped = true;
        let r = m.items.start as usize..m.items.end as usize;
        let t: u64 = m.overhead as u64
            + self.conv.items[r]
                .iter()
                .map(|i| i.tokens as u64)
                .sum::<u64>();
        self.total -= t;
        self.stats.edits += 1;
        self.stats.saved += t as i64;
    }

    /// Whether results of this tool must not be edited.
    pub fn excluded(&self, item: usize) -> bool {
        let it = &self.conv.items[item];
        match &it.tool_name {
            Some(n) => self.tools.exclude.iter().any(|e| e == n.as_ref()),
            None => false,
        }
    }

    /// Whether this tool result came from a file-reading tool.
    pub fn is_read(&self, item: usize) -> bool {
        let it = &self.conv.items[item];
        it.tool_name
            .as_deref()
            .is_some_and(|n| self.tools.read.iter().any(|r| r == n))
    }

    /// File path argument of the tool call behind a result, if any.
    pub fn result_path(&self, item: usize) -> Option<String> {
        let call = self.conv.items[item].call_item? as usize;
        let args: serde_json::Map<String, serde_json::Value> =
            serde_json::from_str(&self.conv.items[call].orig).ok()?;
        self.tools
            .path_keys
            .iter()
            .find_map(|k| args.get(k)?.as_str().map(str::to_owned))
    }

    /// Latest read result of each of the `k` most recently touched files,
    /// judged only from messages before the horizon (so a stable prefix
    /// does not depend on later content).
    pub fn recent_file_reads(&self, k: usize, max_tokens: u32) -> Vec<usize> {
        if k == 0 {
            return Vec::new();
        }
        let tools = self.tools;
        let mut touched: Vec<String> = Vec::new();
        let mut latest_read: Vec<(String, usize)> = Vec::new();
        for i in self.results_in(0..self.horizon).into_iter().rev() {
            let Some(name) = self.conv.items[i].tool_name.as_deref() else {
                continue;
            };
            let read = tools.read.iter().any(|r| r == name);
            if !read && !tools.write.iter().any(|w| w == name) {
                continue;
            }
            let Some(path) = self.result_path(i) else {
                continue;
            };
            if !touched.contains(&path) {
                touched.push(path.clone());
            }
            if read && !latest_read.iter().any(|(p, _)| *p == path) {
                latest_read.push((path, i));
            }
        }
        touched
            .iter()
            .take(k)
            .filter_map(|p| latest_read.iter().find(|(q, _)| q == p).map(|&(_, i)| i))
            .filter(|&i| self.conv.items[i].tokens_orig <= max_tokens)
            .collect()
    }

    /// Indices of tool-result items in `msgs`, oldest first.
    pub fn results_in(&self, msgs: Range<usize>) -> Vec<usize> {
        self.item_range(msgs)
            .filter(|&i| self.conv.items[i].kind == Kind::ToolResult)
            .collect()
    }
}

//! Deterministic compaction note: which files were read and modified, which
//! commands ran, how many elided outputs reported errors. Artifact tracking
//! is what LLM summaries lose most often, so it is kept explicitly here.
//! The note only reads messages before `upto`, so it is stable for a fixed
//! cutoff.

use crate::config::Config;
use crate::ir::{Conversation, Kind};
use crate::text;
use serde::Deserialize;
use serde_json::value::RawValue;
use std::borrow::Cow;
use std::collections::BTreeMap;
use std::fmt::Write as _;

/// Last edited tool result before message `end`.
pub fn anchor(conv: &Conversation<'_>, end: usize) -> Option<usize> {
    let end_item = if end >= conv.messages.len() {
        conv.items.len()
    } else {
        conv.messages[end].items.start as usize
    };
    let live = |i: usize| {
        conv.items[i].kind == Kind::ToolResult && !conv.messages[conv.items[i].msg as usize].dropped
    };
    (0..end_item)
        .rev()
        .find(|&i| live(i) && conv.items[i].changed())
        // Everything before `end` was dropped: use the first result after it.
        .or_else(|| (end_item..conv.items.len()).find(|&i| live(i)))
}

#[derive(Deserialize)]
struct CowStr<'a>(#[serde(borrow)] Cow<'a, str>);

/// Ordered set with counts.
#[derive(Default)]
struct Tally<'a> {
    order: Vec<Cow<'a, str>>,
    counts: Vec<u32>,
}

impl<'a> Tally<'a> {
    fn add(&mut self, s: Cow<'a, str>) {
        if let Some(i) = self.order.iter().position(|x| *x == s) {
            self.counts[i] += 1;
        } else {
            self.order.push(s);
            self.counts.push(1);
        }
    }

    fn render(&self, max: usize, quote: bool) -> String {
        let mut out = String::new();
        for (i, (s, c)) in self.order.iter().zip(&self.counts).enumerate() {
            if i == max {
                let _ = write!(out, ", … {} more", self.order.len() - max);
                break;
            }
            if i > 0 {
                out.push_str(", ");
            }
            let clean = text::sanitize_inline(s, true, quote);
            if quote {
                let _ = write!(out, "`{clean}`");
            } else {
                out.push_str(&clean);
            }
            if *c > 1 {
                let _ = write!(out, " (×{c})");
            }
        }
        out
    }
}

fn arg<'a>(args: &BTreeMap<CowStr<'a>, &'a RawValue>, keys: &[String]) -> Option<Cow<'a, str>> {
    for k in keys {
        if let Some((_, v)) = args.iter().find(|(name, _)| name.0 == k.as_str()) {
            if let Ok(s) = serde_json::from_str::<CowStr<'a>>(v.get()) {
                return Some(s.0);
            }
        }
    }
    None
}

impl PartialEq for CowStr<'_> {
    fn eq(&self, o: &Self) -> bool {
        self.0 == o.0
    }
}
impl Eq for CowStr<'_> {}
impl PartialOrd for CowStr<'_> {
    fn partial_cmp(&self, o: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(o))
    }
}
impl Ord for CowStr<'_> {
    fn cmp(&self, o: &Self) -> std::cmp::Ordering {
        self.0.cmp(&o.0)
    }
}

pub fn build(conv: &Conversation<'_>, upto: usize, cfg: &Config) -> String {
    let t = &cfg.tools;
    let mut read = Tally::default();
    let mut written = Tally::default();
    let mut commands = Tally::default();
    let mut elided = 0u32;
    let mut errors = 0u32;
    let end_item = if upto >= conv.messages.len() {
        conv.items.len()
    } else {
        conv.messages[upto].items.start as usize
    };
    for it in &conv.items[..end_item] {
        match it.kind {
            Kind::ToolCall => {
                let name = it.tool_name.as_deref().unwrap_or("");
                let is = |list: &[String]| list.iter().any(|x| x == name);
                let (r, w, s) = (is(&t.read), is(&t.write), is(&t.shell));
                if !(r || w || s) {
                    continue;
                }
                let Ok(args) = serde_json::from_str::<BTreeMap<CowStr<'_>, &RawValue>>(&it.orig)
                else {
                    continue;
                };
                if r || w {
                    if let Some(p) = arg(&args, &t.path_keys) {
                        if r { read.add(p) } else { written.add(p) }
                    }
                } else if let Some(c) = arg(&args, &t.command_keys) {
                    let line = c.lines().next().unwrap_or("");
                    commands.add(Cow::Owned(text::clip(line, 100).to_string()));
                }
            }
            Kind::ToolResult if it.changed() => {
                elided += 1;
                if text::first_error_line(&it.orig).is_some() {
                    errors += 1;
                }
            }
            _ => {}
        }
    }
    if read.order.is_empty() && written.order.is_empty() && commands.order.is_empty() {
        return String::new();
    }
    let dropped = conv.messages[..upto.min(conv.messages.len())]
        .iter()
        .filter(|m| m.dropped && m.role == crate::ir::Role::Assistant)
        .count();
    let mut s = String::from("[minimini note: earlier context was compacted");
    let _ = write!(s, "; {elided} tool outputs shortened");
    if dropped > 0 {
        let _ = write!(
            s,
            "; {dropped} earlier steps removed (their files and commands are still listed here)"
        );
    }
    if errors > 0 {
        let _ = write!(s, ", {errors} of which reported errors");
    }
    s.push(']');
    let n = &cfg.note;
    if !written.order.is_empty() {
        let _ = write!(
            s,
            "\nfiles modified: {}",
            written.render(n.max_files, false)
        );
    }
    if !read.order.is_empty() {
        let _ = write!(s, "\nfiles read: {}", read.render(n.max_files, false));
    }
    if !commands.order.is_empty() {
        let _ = write!(
            s,
            "\ncommands run: {}",
            commands.render(n.max_commands, true)
        );
    }
    s
}

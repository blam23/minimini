//! Deterministic compaction note: which files were read and modified, which
//! commands ran, how many elided outputs reported errors. Artifact tracking
//! is what LLM summaries lose most often, so it is kept explicitly here.
//! The note only reads messages before `upto`, so it is stable for a fixed
//! cutoff.

use crate::config::Config;
use crate::ir::{Conversation, Kind};
use crate::text;
use foldhash::HashMap;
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

/// Ordered set with counts. `order` keeps first-seen order for rendering;
/// `index` only makes lookups cheap when a history holds many distinct entries.
#[derive(Default)]
struct Tally<'a> {
    order: Vec<Cow<'a, str>>,
    counts: Vec<u32>,
    index: HashMap<Cow<'a, str>, usize>,
}

impl<'a> Tally<'a> {
    fn add(&mut self, s: Cow<'a, str>) {
        if let Some(&i) = self.index.get(&s) {
            self.counts[i] += 1;
        } else {
            self.index.insert(s.clone(), self.order.len());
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

/// The facts behind a note, collected once so it can be rendered at several
/// sizes.
pub struct Note<'a> {
    read: Tally<'a>,
    written: Tally<'a>,
    commands: Tally<'a>,
    elided: u32,
    errors: u32,
    dropped: usize,
    max_files: usize,
    max_commands: usize,
}

/// Full note text for the messages before `upto`, or an empty string when
/// there is nothing to list.
pub fn build(conv: &Conversation<'_>, upto: usize, cfg: &Config) -> String {
    Note::collect(conv, upto, cfg).map_or_else(String::new, |n| n.render(None))
}

impl<'a> Note<'a> {
    /// Gather files, commands and counts from the messages before `upto`.
    /// `None` when no file or command was seen.
    pub fn collect(conv: &'a Conversation<'_>, upto: usize, cfg: &Config) -> Option<Self> {
        let t = &cfg.tools;
        let mut n = Note {
            read: Tally::default(),
            written: Tally::default(),
            commands: Tally::default(),
            elided: 0,
            errors: 0,
            dropped: 0,
            max_files: cfg.note.max_files,
            max_commands: cfg.note.max_commands,
        };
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
                    let Ok(args) =
                        serde_json::from_str::<BTreeMap<CowStr<'_>, &RawValue>>(&it.orig)
                    else {
                        continue;
                    };
                    if r || w {
                        if let Some(p) = arg(&args, &t.path_keys) {
                            if r { n.read.add(p) } else { n.written.add(p) }
                        }
                    } else if let Some(c) = arg(&args, &t.command_keys) {
                        let line = c.lines().next().unwrap_or("");
                        n.commands
                            .add(Cow::Owned(text::clip(line, 100).to_string()));
                    }
                }
                Kind::ToolResult if it.changed() => {
                    n.elided += 1;
                    if text::first_error_line(&it.orig).is_some() {
                        n.errors += 1;
                    }
                }
                _ => {}
            }
        }
        if n.entries() == 0 {
            return None;
        }
        n.dropped = conv.messages[..upto.min(conv.messages.len())]
            .iter()
            .filter(|m| m.dropped && m.role == crate::ir::Role::Assistant)
            .count();
        Some(n)
    }

    /// Distinct files and commands seen (an upper bound on what is listed).
    pub fn entries(&self) -> usize {
        self.written.order.len() + self.read.order.len() + self.commands.order.len()
    }

    /// Entries a full note lists, after `max_files` / `max_commands`.
    pub fn listed(&self) -> usize {
        self.written.order.len().min(self.max_files)
            + self.read.order.len().min(self.max_files)
            + self.commands.order.len().min(self.max_commands)
    }

    /// Render the note. `keep` limits the number of listed entries: modified
    /// files first (losing track of an edit costs the most), then files
    /// read, then commands. A list left without entries is omitted.
    pub fn render(&self, keep: Option<usize>) -> String {
        let mut s = String::from("[minimini note: earlier context was compacted");
        let _ = write!(s, "; {} tool outputs shortened", self.elided);
        if self.dropped > 0 {
            let _ = write!(
                s,
                "; {} earlier steps removed ({})",
                self.dropped,
                if keep.is_none() {
                    "their files and commands are still listed here"
                } else {
                    "some of their files and commands are listed here"
                }
            );
        }
        if self.errors > 0 {
            let _ = write!(s, ", {} of which reported errors", self.errors);
        }
        s.push(']');
        let mut left = keep.unwrap_or(usize::MAX);
        for (title, tally, max, quote) in [
            ("files modified", &self.written, self.max_files, false),
            ("files read", &self.read, self.max_files, false),
            ("commands run", &self.commands, self.max_commands, true),
        ] {
            let n = tally.order.len().min(max).min(left);
            if tally.order.is_empty() || (keep.is_some() && n == 0) {
                continue;
            }
            left -= n;
            let _ = write!(s, "\n{title}: {}", tally.render(n, quote));
        }
        s
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tally_keeps_first_seen_order_and_counts() {
        let mut t = Tally::default();
        for s in ["b", "a", "b", "c", "a", "b"] {
            t.add(Cow::Borrowed(s));
        }
        assert_eq!(t.render(10, false), "b (×3), a (×2), c");
        assert_eq!(t.render(2, true), "`b` (×3), `a` (×2), … 1 more");
    }
}

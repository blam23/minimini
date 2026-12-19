//! Rung 1: stub results made redundant by later content - the same tool
//! called again with identical arguments, or identical output repeated.
//! Only content before the horizon may count as "later", so a stable prefix
//! never depends on messages after its cutoff.

use super::{Ctx, Stage};
use crate::config::DedupConfig;
use crate::ir::Kind;
use crate::text;
use foldhash::{HashMap, HashMapExt};
use xxhash_rust::xxh3::xxh3_64;

pub struct Dedup(pub DedupConfig);

/// Cheap stand-in for the mask stage's identifier budget.
const STUB_REFS: usize = 6;

impl Stage for Dedup {
    fn name(&self) -> &'static str {
        "dedup"
    }

    fn run(&self, cx: &mut Ctx<'_, '_>) {
        let scan = cx.results_in(0..cx.horizon);
        // Item indices (ascending) per key hash; exact equality is verified on lookup.
        let mut by_call: HashMap<u64, Vec<usize>> = HashMap::with_capacity(scan.len());
        let mut by_text: HashMap<u64, Vec<usize>> = HashMap::with_capacity(scan.len());
        let mut call_key: Vec<Option<u64>> = Vec::with_capacity(scan.len());
        let mut text_key: Vec<Option<u64>> = Vec::with_capacity(scan.len());
        for &i in &scan {
            let it = &cx.conv.items[i];
            let ck = it.call_item.map(|c| {
                let call = &cx.conv.items[c as usize];
                let name = call.tool_name.as_deref().unwrap_or("");
                xxh3_64(name.as_bytes()) ^ xxh3_64(call.orig.as_bytes()).rotate_left(1)
            });
            let tk = (it.tokens >= self.0.min_tokens).then(|| xxh3_64(it.text().as_bytes()));
            if let Some(k) = ck {
                by_call.entry(k).or_default().push(i);
            }
            if let Some(k) = tk {
                by_text.entry(k).or_default().push(i);
            }
            call_key.push(ck);
            text_key.push(tk);
        }

        let region = cx.item_range(cx.region.clone());
        // Inside the recent window only exact repeats are stubbed (no
        // information lost); superseding a call there would hide history
        // the model may still be reasoning about.
        let old = cx.item_range(cx.old_region());
        for (n, &i) in scan.iter().enumerate() {
            if cx.done() {
                return;
            }
            if !region.contains(&i) || cx.excluded(i) {
                continue;
            }
            let it = &cx.conv.items[i];
            if it.kind != Kind::ToolResult || it.tokens < self.0.min_tokens || it.stubbed {
                continue;
            }
            let has_later_call = || {
                let Some(ck) = call_key[n] else {
                    return false;
                };
                let Some(ci) = it.call_item else {
                    return false;
                };
                let call = &cx.conv.items[ci as usize];
                by_call[&ck].iter().rev().take_while(|&&j| j > i).any(|&j| {
                    cx.conv.items[j].call_item.is_some_and(|cj| {
                        let other = &cx.conv.items[cj as usize];
                        other.tool_name == call.tool_name && other.orig == call.orig
                    })
                })
            };
            let has_later_text = || {
                let Some(tk) = text_key[n] else {
                    return false;
                };
                let text = it.text();
                by_text[&tk]
                    .iter()
                    .rev()
                    .take_while(|&&j| j > i)
                    .any(|&j| cx.conv.items[j].text() == text)
            };
            let reason = if self.0.superseded_calls && old.contains(&i) && has_later_call() {
                "superseded: same call repeated later"
            } else if self.0.identical_outputs && has_later_text() {
                "identical output repeated later"
            } else {
                continue;
            };
            let hinted;
            let reason = if cx.is_read(i) {
                hinted = if it.tokens >= text::LARGE_READ_TOKENS {
                    format!(
                        "{reason}; re-read the file before editing it{}",
                        text::LARGE_READ_HINT
                    )
                } else {
                    format!("{reason}; re-read the file before editing it")
                };
                hinted.as_str()
            } else {
                reason
            };
            // Never lift a "saved at" path out of file contents: a file can say anything.
            let saved = if cx.is_read(i) {
                None
            } else {
                text::saved_output_path(it.text(), &cx.tools.saved_output_markers)
            };
            let s = text::stub_with(reason, it.text(), it.tokens, STUB_REFS, saved);
            // A stub can outweigh a small result (it carries refs and the
            // first error); only replace when it actually saves tokens.
            if cx.counter.count(&s) < it.tokens {
                cx.set(i, s);
                cx.conv.items[i].stubbed = true;
            }
        }
    }
}

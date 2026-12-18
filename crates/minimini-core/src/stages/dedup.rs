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
        // Last occurrence (item index) per key.
        let mut last_call: HashMap<u64, usize> = HashMap::with_capacity(scan.len());
        let mut last_text: HashMap<u64, usize> = HashMap::with_capacity(scan.len());
        let mut call_key = vec![0u64; 0];
        let mut text_key = vec![0u64; 0];
        call_key.reserve(scan.len());
        text_key.reserve(scan.len());
        for &i in &scan {
            let it = &cx.conv.items[i];
            let ck = it.call_item.map(|c| {
                let call = &cx.conv.items[c as usize];
                let name = call.tool_name.as_deref().unwrap_or("");
                xxh3_64(name.as_bytes()) ^ xxh3_64(call.orig.as_bytes()).rotate_left(1)
            });
            let ck = ck.unwrap_or(0);
            let tk = if it.tokens >= self.0.min_tokens {
                xxh3_64(it.text().as_bytes())
            } else {
                0
            };
            if ck != 0 {
                last_call.insert(ck, i);
            }
            if tk != 0 {
                last_text.insert(tk, i);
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
            if it.kind != Kind::ToolResult
                || it.tokens < self.0.min_tokens
                || it.text().starts_with("[minimini:")
            {
                continue;
            }
            let reason = if self.0.superseded_calls
                && old.contains(&i)
                && call_key[n] != 0
                && last_call[&call_key[n]] != i
            {
                "superseded: same call repeated later"
            } else if self.0.identical_outputs && text_key[n] != 0 && last_text[&text_key[n]] != i {
                "identical output repeated later"
            } else {
                continue;
            };
            let hinted;
            let reason = if cx.is_read(i) {
                hinted = format!("{reason}; re-read the file before editing it");
                hinted.as_str()
            } else {
                reason
            };
            let s = text::stub(reason, it.text(), it.tokens, STUB_REFS);
            // A stub can outweigh a small result (it carries refs and the
            // first error); only replace when it actually saves tokens.
            if cx.counter.count(&s) < it.tokens {
                cx.set(i, s);
            }
        }
    }
}

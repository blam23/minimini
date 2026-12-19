//! Ingestion cap: oversized tool results are cut to head + tail + error
//! lines as soon as they appear, whatever the budget. A 50 KB `ls -R` would
//! otherwise take half a small context window in one step, and the model
//! tends to run it again once compaction has shrunk it.
//!
//! The cut depends only on the result's own text, so it is identical on
//! every call and never disturbs a cached prefix. File reads are skipped by
//! default (the model needs exact text to edit them).

use super::{Ctx, Stage};
use crate::config::CapConfig;
use crate::text;

pub struct Cap(pub CapConfig);

impl Stage for Cap {
    fn name(&self) -> &'static str {
        "cap"
    }

    fn local(&self) -> bool {
        true
    }

    fn always(&self) -> bool {
        true
    }

    fn run(&self, cx: &mut Ctx<'_, '_>) {
        let c = &self.0;
        for i in cx.results_in(cx.region.clone()) {
            let it = &cx.conv.items[i];
            if it.tokens <= c.max_tokens
                || it.stubbed
                || it.pinned
                || cx.excluded(i)
                || (!c.include_reads && cx.is_read(i))
            {
                continue;
            }
            // Byte budget proportional to the token budget for this text.
            let bpt = it.text().len() as f64 / it.tokens.max(1) as f64;
            let max_bytes = (c.max_tokens as f64 * bpt) as usize;
            let saved = if cx.is_read(i) {
                None
            } else {
                text::saved_output_path(it.text(), &cx.tools.saved_output_markers)
            };
            if let Some(mut s) = text::head_tail(
                it.text(),
                c.head_lines,
                c.tail_lines,
                c.error_context,
                c.max_error_lines,
                max_bytes,
            ) {
                let kept = cx.counter.count(&s);
                s.push('\n');
                s.push_str(&text::cap_note(kept, it.tokens, saved));
                // The note must not make a barely-over result bigger.
                if cx.counter.count(&s) < it.tokens {
                    cx.set(i, s);
                }
            }
        }
    }
}

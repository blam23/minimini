//! Rung 4: oversized tool results anywhere (including the recent window)
//! are cut to head + tail + error lines with context.

use super::{Ctx, Stage};
use crate::config::TruncateConfig;
use crate::text;

pub struct Truncate(pub TruncateConfig);

impl Stage for Truncate {
    fn name(&self) -> &'static str {
        "truncate"
    }

    fn stable_prefix(&self) -> bool {
        false
    }

    fn run(&self, cx: &mut Ctx<'_, '_>) {
        let c = &self.0;
        for i in cx.results_in(cx.region.clone()) {
            if cx.done() {
                return;
            }
            let it = &cx.conv.items[i];
            if it.tokens <= c.max_tokens || cx.excluded(i) {
                continue;
            }
            // Byte budget proportional to the token budget for this text.
            let bpt = it.text().len() as f64 / it.tokens.max(1) as f64;
            let max_bytes = (c.max_tokens as f64 * bpt) as usize;
            if let Some(s) = text::head_tail(
                it.text(),
                c.head_lines,
                c.tail_lines,
                c.error_context,
                c.max_error_lines,
                max_bytes,
            ) {
                cx.set(i, s);
            }
        }
    }
}

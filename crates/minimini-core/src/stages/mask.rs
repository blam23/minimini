//! Rung 3: observation masking. Tool results older than the recent window
//! become one-line stubs that keep size, first error and identifiers; long
//! string arguments of the matching tool calls are shortened. The calls
//! themselves stay, so the model still sees what it did.

use super::{Ctx, Stage};
use crate::config::MaskConfig;
use crate::ir::Kind;
use crate::text;

pub struct Mask(pub MaskConfig);

impl Stage for Mask {
    fn name(&self) -> &'static str {
        "mask"
    }

    fn run(&self, cx: &mut Ctx<'_, '_>) {
        let items = cx.item_range(cx.old_region());
        for i in items {
            if cx.done() {
                return;
            }
            if cx.excluded(i) {
                continue;
            }
            let it = &cx.conv.items[i];
            match it.kind {
                Kind::ToolResult => {
                    if it.tokens < self.0.min_tokens || it.text().starts_with("[minimini:") {
                        continue;
                    }
                    let s = text::stub("output elided", it.text(), it.tokens, self.0.max_refs);
                    if (s.len() as u64) < it.text().len() as u64 {
                        cx.set(i, s);
                    }
                }
                Kind::ToolCall => {
                    if let Some(s) = text::shorten_json_strings(it.text(), self.0.arg_max_chars) {
                        cx.set(i, s);
                    }
                }
                _ => {}
            }
        }
    }
}

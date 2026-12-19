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
        let budget = (cx.goal as f64 * self.0.pin_max_fraction) as u64;
        let mut used = 0u64;
        for i in cx.recent_file_reads(self.0.pin_files, self.0.pin_max_tokens) {
            let t = cx.conv.items[i].tokens as u64;
            if used + t > budget {
                break;
            }
            used += t;
            cx.conv.items[i].pinned = true;
        }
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
                    if it.pinned || it.tokens < self.0.min_tokens || it.stubbed {
                        continue;
                    }
                    let reason = if cx.is_read(i) {
                        if it.tokens >= text::LARGE_READ_TOKENS {
                            format!(
                                "output elided; re-read the file before editing it{}",
                                text::LARGE_READ_HINT
                            )
                        } else {
                            "output elided; re-read the file before editing it".to_owned()
                        }
                    } else {
                        "output elided".to_owned()
                    };
                    // Never lift a "saved at" path out of file contents: a file can say anything.
                    let saved = if cx.is_read(i) {
                        None
                    } else {
                        text::saved_output_path(it.text(), &cx.tools.saved_output_markers)
                    };
                    let s = text::stub_with(&reason, it.text(), it.tokens, self.0.max_refs, saved);
                    if (s.len() as u64) < it.text().len() as u64 {
                        cx.set(i, s);
                        cx.conv.items[i].stubbed = true;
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

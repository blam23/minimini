//! Rung 2: drop reasoning/thinking blocks except on the most recent
//! assistant messages.

use super::{Ctx, Stage};
use crate::config::ThinkingConfig;
use crate::ir::Kind;

pub struct Thinking(pub ThinkingConfig);

impl Stage for Thinking {
    fn name(&self) -> &'static str {
        "thinking"
    }

    fn run(&self, cx: &mut Ctx<'_, '_>) {
        let all: Vec<usize> = cx
            .item_range(cx.region.clone())
            .filter(|&i| cx.conv.items[i].kind == Kind::Thinking)
            .collect();
        // In a stable prefix everything before the cutoff goes; otherwise
        // keep the last `keep_last` reasoning blocks of the conversation.
        let keep = if cx.exhaustive {
            0
        } else {
            self.0.keep_last as usize
        };
        let n = all.len().saturating_sub(keep);
        for &i in &all[..n] {
            if cx.done() {
                return;
            }
            if !cx.conv.items[i].text().is_empty() {
                cx.set(i, String::new());
            }
        }
    }
}

//! Last resort: remove whole assistant steps (the assistant message and its
//! tool results) oldest first, before the recent window. User and system
//! messages are never dropped, and a tool call never loses its result.

use super::{Ctx, Stage};
use crate::config::DropOldestConfig;
use crate::ir::Role;

pub struct DropOldest(pub DropOldestConfig);

impl Stage for DropOldest {
    fn name(&self) -> &'static str {
        "drop_oldest"
    }

    fn stable_prefix(&self) -> bool {
        false
    }

    fn run(&self, cx: &mut Ctx<'_, '_>) {
        if self.0.disabled {
            return;
        }
        let r = cx.old_region();
        let mut m = r.start;
        while m < r.end {
            if cx.done() {
                return;
            }
            if cx.conv.messages[m].role != Role::Assistant {
                m += 1;
                continue;
            }
            // The step is the assistant message plus the tool messages that
            // follow it.
            let mut end = m + 1;
            while end < cx.conv.messages.len() && cx.conv.messages[end].role == Role::Tool {
                end += 1;
            }
            if end > r.end {
                return;
            }
            for k in m..end {
                cx.drop_message(k);
            }
            m = end;
        }
    }
}

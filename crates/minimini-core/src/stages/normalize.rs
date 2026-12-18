//! Rung 0: lossless cleanup of tool output (ANSI, progress bars, repeated
//! lines, trailing whitespace).

use super::{Ctx, Stage};
use crate::config::NormalizeConfig;
use crate::text;

pub struct Normalize(pub NormalizeConfig);

impl Stage for Normalize {
    fn name(&self) -> &'static str {
        "normalize"
    }

    fn local(&self) -> bool {
        true
    }

    fn run(&self, cx: &mut Ctx<'_, '_>) {
        for i in cx.results_in(cx.region.clone()) {
            if cx.done() {
                return;
            }
            if cx.excluded(i) {
                continue;
            }
            let item = &cx.conv.items[i];
            if let Some(t) =
                text::normalize(item.text(), self.0.collapse_repeats, self.0.squeeze_blank)
            {
                cx.set(i, t);
            }
        }
    }
}

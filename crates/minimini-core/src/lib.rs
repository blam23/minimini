//! minimini: fast, LLM-free compaction of agent conversation histories.
//!
//! ```no_run
//! use minimini_core::{compact_json, Compactor, Config, Request, Target};
//! let compactor = Compactor::new(Config::default());
//! let input = std::fs::read_to_string("request.json").unwrap();
//! let req = Request { target: Target::Tokens(24_000), prev_cutoff: None, prev_drop: None, hold: None };
//! let (output, report) = compact_json(&input, &compactor, &req).unwrap();
//! ```

pub mod config;
pub mod engine;
pub mod file_state;
pub mod formats;
pub mod ir;
pub mod note;
pub mod stages;
pub mod synth;
pub mod text;
pub mod tokens;

pub use config::{Config, Mode};
pub use engine::{Compactor, MissReason, Report, Request, Target};
pub use formats::Error;

/// Parse `input` (array, request object or JSONL), compact it and serialize
/// it back in the same shape.
pub fn compact_json(
    input: &str,
    compactor: &Compactor,
    req: &Request,
) -> Result<(String, Report), Error> {
    compactor.check(req).map_err(formats::Error)?;
    let mut doc = formats::parse(input, compactor.counter(), compactor.cfg.message_overhead)?;
    let report = compactor.compact(&mut doc.conv, req);
    let mut out = String::with_capacity(input.len() / 2);
    doc.write(&mut out)?;
    Ok((out, report))
}

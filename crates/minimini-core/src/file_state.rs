//! What the history says about each file and command: which read is current,
//! which reads are superseded, which failures nothing has fixed yet. Used by
//! the mask stage when `file_state` is on.
//!
//! Only messages before the horizon are read, so for a stable prefix the
//! answers depend on nothing after its cutoff.
//!
//! When in doubt, the index claims less: a failed read is not contents, a
//! partial read never supersedes anything, an edit never stands in for the
//! file it changed, and paths are the same file only when they are spelled the
//! same (apart from a leading `./`) in the same working directory.

use crate::config::ToolsConfig;
use crate::ir::{Conversation, Kind};
use crate::text;
use foldhash::HashMap;
use serde::Deserialize;
use serde_json::{Map, Value};

/// Arguments that make a read cover only part of a file.
const RANGE_KEYS: &[&str] = &[
    "offset",
    "limit",
    "start_line",
    "end_line",
    "startLine",
    "endLine",
    "line_start",
    "line_end",
    "view_range",
    "range",
    "lines",
];
/// Arguments that say where a relative path starts.
const DIR_KEYS: &[&str] = &["cwd", "workdir", "working_directory", "workspace", "root"];
/// How many unresolved failures are worth protecting.
const MAX_FAILURES: usize = 2;

#[derive(Default)]
struct File {
    /// Latest successful read of the whole file (item index).
    full: Option<usize>,
    /// Latest successful read of a part, if newer than `full`.
    partial: Option<usize>,
    /// Every successful read, oldest first.
    reads: Vec<usize>,
    /// Latest successful write or edit.
    written: Option<usize>,
    /// Latest successful read, write or edit.
    touched: usize,
}

#[derive(Default)]
pub struct FileState {
    files: HashMap<String, File>,
    /// Latest result per distinct command, and whether it failed.
    commands: HashMap<String, (usize, bool)>,
}

#[derive(Deserialize)]
struct Flags {
    /// Pi marks failed tool results.
    #[serde(default, rename = "isError")]
    is_error: Option<bool>,
}

fn flagged_error(conv: &Conversation<'_>, item: usize) -> bool {
    let raw = conv.messages[conv.items[item].msg as usize].raw.get();
    raw.contains("\"isError\"")
        && serde_json::from_str::<Flags>(raw).is_ok_and(|f| f.is_error == Some(true))
}

/// A read that returned a message instead of contents. File contents may say
/// anything, so only a very short result is judged by its text.
fn read_failed(out: &str) -> bool {
    let t = out.trim();
    if t.lines().count() > 2 || t.len() > 400 {
        return false;
    }
    let l = t.to_ascii_lowercase();
    l.starts_with("error") || l.contains("enoent") || l.contains("no such file")
}

fn write_failed(out: &str) -> bool {
    let first = out.trim().lines().next().unwrap_or("").to_ascii_lowercase();
    ["error", "fail", "not found", "no match", "not applied"]
        .iter()
        .any(|w| first.contains(w))
        || text::first_error_line(out).is_some()
}

/// A result that says itself that it was cut.
fn says_partial(out: &str) -> bool {
    let tail = text::clip_tail(out, 300);
    tail.contains("more lines in file")
        || tail.contains("[Showing lines")
        || tail.contains("truncated")
}

fn file_key(args: &Map<String, Value>, tools: &ToolsConfig) -> Option<String> {
    let path = tools.path_keys.iter().find_map(|k| args.get(k)?.as_str())?;
    let path = path.strip_prefix("./").unwrap_or(path);
    let dir = DIR_KEYS
        .iter()
        .find_map(|k| args.get(*k)?.as_str())
        .unwrap_or("");
    Some(format!("{dir}\0{path}"))
}

impl FileState {
    /// Index the linked tool results among the first `horizon` messages.
    pub fn build(conv: &Conversation<'_>, tools: &ToolsConfig, horizon: usize) -> Self {
        let mut s = Self::default();
        for (i, it) in conv.items.iter().enumerate() {
            if it.msg as usize >= horizon {
                break;
            }
            let (Kind::ToolResult, Some(call)) = (it.kind, it.call_item) else {
                continue;
            };
            let call = &conv.items[call as usize];
            let name = call.tool_name.as_deref().unwrap_or("");
            let is = |list: &[String]| list.iter().any(|x| x == name);
            if is(&tools.shell) {
                let failed = flagged_error(conv, i) || text::first_error_line(&it.orig).is_some();
                s.commands.insert(call.orig.to_string(), (i, failed));
                continue;
            }
            let (read, write) = (is(&tools.read), is(&tools.write));
            if !read && !write {
                continue;
            }
            let Ok(args) = serde_json::from_str::<Map<String, Value>>(&call.orig) else {
                continue;
            };
            let Some(key) = file_key(&args, tools) else {
                continue;
            };
            let failed = flagged_error(conv, i)
                || if read {
                    read_failed(&it.orig)
                } else {
                    write_failed(&it.orig)
                };
            if failed {
                continue;
            }
            let f = s.files.entry(key).or_default();
            f.touched = i;
            if write {
                f.written = Some(i);
                continue;
            }
            f.reads.push(i);
            let ranged = RANGE_KEYS
                .iter()
                .any(|k| args.get(*k).is_some_and(|v| !v.is_null()));
            if ranged || says_partial(&it.orig) {
                f.partial = Some(i);
            } else {
                f.full = Some(i);
                f.partial = None;
            }
        }
        s
    }

    /// Reads whose file was read again later, in full.
    pub fn superseded(&self) -> impl Iterator<Item = usize> + '_ {
        self.files.values().flat_map(|f| {
            f.reads
                .iter()
                .copied()
                .filter(move |&i| f.full.is_some_and(|full| i < full))
        })
    }

    /// Results worth protecting, most valuable first: contents of the files
    /// being changed, failures nothing has fixed yet, then contents of other
    /// files. Within a group the most recent comes first. At most `files`
    /// files are considered.
    pub fn valuable(&self, files: usize) -> Vec<usize> {
        // Item indices are unique, so these orders do not depend on the maps'.
        let mut by_use: Vec<&File> = self
            .files
            .values()
            .filter(|f| !f.reads.is_empty())
            .collect();
        by_use.sort_unstable_by_key(|f| (f.written.is_none(), std::cmp::Reverse(f.touched)));
        by_use.truncate(files);
        let (changed, other): (Vec<&File>, Vec<&File>) =
            by_use.into_iter().partition(|f| f.written.is_some());
        // The newest slice shows an edited region as it is now; the last full
        // read has everything else.
        let contents = |f: &File| f.partial.into_iter().chain(f.full);
        let mut failures: Vec<usize> = self
            .commands
            .values()
            .filter(|(_, failed)| *failed)
            .map(|&(i, _)| i)
            .collect();
        failures.sort_unstable_by(|a, b| b.cmp(a));
        failures.truncate(MAX_FAILURES);
        changed
            .into_iter()
            .flat_map(contents)
            .chain(failures)
            .chain(other.into_iter().flat_map(contents))
            .collect()
    }
}

//! Text transforms shared by stages. All functions are single-pass and only
//! allocate when they change something.

use regex::Regex;
use std::fmt::Write as _;
use std::sync::OnceLock;

/// Lossless-ish cleanup of tool output: strip ANSI escapes, resolve carriage
/// return overwrites (progress bars), trim trailing whitespace, squeeze blank
/// runs and collapse runs of identical lines. Returns `None` if unchanged.
pub fn normalize(text: &str, collapse_repeats: usize, squeeze_blank: bool) -> Option<String> {
    let has_esc = memchr::memchr(0x1b, text.as_bytes()).is_some();
    let stripped;
    let src: &str = if has_esc {
        stripped = strip_ansi(text);
        &stripped
    } else {
        text
    };

    let mut out = String::with_capacity(src.len());
    let mut prev: Option<&str> = None;
    let mut run = 0usize; // extra repeats of `prev` not yet emitted
    let mut blank_run = 0usize;

    let flush = |out: &mut String, prev: Option<&str>, run: usize| {
        if let Some(p) = prev {
            if run > 0 {
                if collapse_repeats > 0 && run + 1 >= collapse_repeats {
                    let _ = writeln!(out, "[previous line repeated {run} more times]");
                } else {
                    for _ in 0..run {
                        out.push_str(p);
                        out.push('\n');
                    }
                }
            }
        }
    };

    for raw_line in src.split('\n') {
        let line = resolve_cr(raw_line).trim_end();
        if squeeze_blank && line.is_empty() {
            blank_run += 1;
            if blank_run > 1 {
                continue;
            }
        } else {
            blank_run = 0;
        }
        if prev == Some(line) && !line.is_empty() {
            run += 1;
            continue;
        }
        flush(&mut out, prev, run);
        run = 0;
        out.push_str(line);
        out.push('\n');
        prev = Some(line);
    }
    flush(&mut out, prev, run);
    // A newline was pushed after every segment; segments are joined by
    // n-1 newlines, so drop the last one.
    out.pop();
    if out == text { None } else { Some(out) }
}

/// Keep only what a terminal would show after `\r` overwrites.
fn resolve_cr(line: &str) -> &str {
    let line = line.strip_suffix('\r').unwrap_or(line);
    match line.rfind('\r') {
        None => line,
        Some(_) => line
            .rsplit('\r')
            .find(|s| !s.trim().is_empty())
            .unwrap_or(""),
    }
}

/// Remove CSI (`ESC [ ... final`), OSC (`ESC ] ... BEL|ESC \`) and two-byte
/// escape sequences.
pub fn strip_ansi(text: &str) -> String {
    let b = text.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] != 0x1b {
            let next = memchr::memchr(0x1b, &b[i..]).map_or(b.len(), |p| i + p);
            out.extend_from_slice(&b[i..next]);
            i = next;
            continue;
        }
        i += 1;
        match b.get(i) {
            Some(b'[') => {
                i += 1;
                while i < b.len() && !(0x40..=0x7e).contains(&b[i]) {
                    i += 1;
                }
                i += 1;
            }
            Some(b']') => {
                i += 1;
                while i < b.len() {
                    if b[i] == 0x07 {
                        i += 1;
                        break;
                    }
                    if b[i] == 0x1b && b.get(i + 1) == Some(&b'\\') {
                        i += 2;
                        break;
                    }
                    i += 1;
                }
            }
            Some(&c) if c < 0x80 => i += 1,
            Some(_) => {} // leave non-ASCII UTF-8 bytes intact
            None => {}
        }
    }
    // Only ASCII bytes were removed, so valid UTF-8 remains valid UTF-8.
    String::from_utf8(out).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

fn error_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    // Error *reports*, not the word "error": `error:`, `error[E0308]:`,
    // `fatal:`, `FAILED`, `panicked`, `ValueError:`, `Traceback`,
    // `error TS2322`, `npm ERR!`, segfaults. Avoids type names like
    // `Result<T, Error>` in source code.
    RE.get_or_init(|| {
        Regex::new(concat!(
            r"(?i:(?-u:\b)(?:error|fatal|failure)(?-u:\b)(?:\[[^\]]*\])?[ \t]*:)",
            r"|(?i:(?-u:\b)failed(?-u:\b)[ \t]*[:!])",
            r"|(?-u:\b)(?:FAILED|FAIL|ERROR|FATAL)(?-u:\b)",
            r"|(?-u:\b)panicked(?-u:\b)",
            r"|(?m:^)[ \t]*Traceback(?-u:\b)",
            r"|(?-u:\b)[A-Z][A-Za-z]*(?:Error|Exception)(?-u:\b):",
            r"|(?i:(?-u:\b)error[ \t]+(?:TS|CS|C|LNK)[0-9]+)",
            r"|npm ERR!|Segmentation fault|core dumped",
        ))
        .unwrap()
    })
}

fn benign_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)(?-u:\b)0 (?:failed|failures|errors?)(?-u:\b)").unwrap())
}

/// Whether a line looks like it reports an error.
pub fn is_error_line(line: &str) -> bool {
    error_re().is_match(line) && !benign_re().is_match(line)
}

pub fn first_error_line(text: &str) -> Option<&str> {
    text.lines().map(str::trim).find(|l| is_error_line(l))
}

fn refs_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(concat!(
            // paths with at least one separator and a file extension, optional :line[:col]
            r"(?:[A-Za-z]:)?(?:\.{0,2}[/\\])?(?:[A-Za-z0-9_.@\-]+[/\\])+[A-Za-z0-9_\-]+\.[A-Za-z0-9]{1,8}(?::[0-9]+(?::[0-9]+)?)?",
            // bare file.ext:line
            r"|(?-u:\b)[A-Za-z0-9_\-]+\.[A-Za-z]{1,6}:[0-9]+(?::[0-9]+)?",
            // compiler / linter error codes
            r"|(?-u:\b)(?:E|TS|CS|C|SC|W|LNK)[0-9]{3,5}(?-u:\b)",
        ))
        .unwrap()
    })
}

/// Distinct identifiers (paths, file:line, error codes) in order of first
/// appearance, at most `max`.
pub fn extract_refs(text: &str, max: usize) -> Vec<&str> {
    let mut out: Vec<&str> = Vec::new();
    if max == 0 {
        return out;
    }
    for m in refs_re().find_iter(text) {
        let s = m.as_str().trim_start_matches(['/', '\\', '.']);
        if s.is_empty() || out.contains(&s) {
            continue;
        }
        out.push(s);
        if out.len() >= max {
            break;
        }
    }
    out
}

/// Replace control characters and unbalanced delimiter chars so embedded
/// excerpts stay on one line inside `[minimini: ...]` or backtick-wrapped note
/// fields without breaking balanced spans like `error[E0308]`.
pub(crate) fn sanitize_inline(s: &str, balance_brackets: bool, escape_backticks: bool) -> String {
    let mut out = String::with_capacity(s.len());
    let mut depth = 0usize;
    for ch in s.chars() {
        if ch.is_control() {
            out.push(' ');
        } else if balance_brackets && ch == '[' {
            depth += 1;
            out.push('[');
        } else if balance_brackets && ch == ']' {
            if depth > 0 {
                depth -= 1;
                out.push(']');
            } else {
                out.push(')');
            }
        } else if escape_backticks && ch == '`' {
            out.push('\'');
        } else {
            out.push(ch);
        }
    }
    while balance_brackets && depth > 0 {
        out.push(']');
        depth -= 1;
    }
    out
}

/// Build the placeholder that replaces an elided tool output. It keeps the
/// facts that matter for continuation: size, the first error, identifiers.
pub fn stub(reason: &str, text: &str, tokens: u32, max_refs: usize) -> String {
    stub_with(reason, text, tokens, max_refs, None)
}

/// Like [`stub`], and when the tool saved a full copy of the output
/// (`saved`, see [`saved_output_path`]) tells the model to read or grep that
/// file instead of running the command again.
pub fn stub_with(
    reason: &str,
    text: &str,
    tokens: u32,
    max_refs: usize,
    saved: Option<&str>,
) -> String {
    let lines = memchr::memchr_iter(b'\n', text.as_bytes()).count() + 1;
    let mut s = format!("[minimini: {reason}; was {lines} lines, ~{tokens} tokens");
    if let Some(e) = first_error_line(text) {
        let e = sanitize_inline(clip(e, 200), true, false);
        let _ = write!(s, "; first error: {e}");
    }
    let refs = extract_refs(text, max_refs);
    if !refs.is_empty() {
        s.push_str("; refs: ");
        for (i, r) in refs.iter().enumerate() {
            if i > 0 {
                s.push_str(", ");
            }
            s.push_str(&sanitize_inline(r, true, false));
        }
    }
    if let Some(p) = saved {
        let _ = write!(s, "; {}", saved_hint(p));
    }
    s.push(']');
    s
}

/// Reason suffix for stubs of large file reads: the model should fetch the
/// part it needs rather than the whole file again, which would just be
/// elided again.
pub const LARGE_READ_HINT: &str = " (large file: read only the part you need, with offset/limit)";
/// A read above this many tokens gets [`LARGE_READ_HINT`].
pub const LARGE_READ_TOKENS: u32 = 1500;

fn saved_hint(path: &str) -> String {
    format!(
        "the tool output says its full text is saved at {}: read it with offset/limit or grep it, do not re-run the command",
        sanitize_inline(path, true, false)
    )
}

/// Path of a saved full copy of a truncated tool output, as announced near
/// the end of the text (`Full output: <path>` followed by `]` or a newline).
/// Only the last 400 bytes are searched.
pub fn saved_output_path<'a>(text: &'a str, markers: &[String]) -> Option<&'a str> {
    let tail = clip_tail(text, 400);
    for m in markers {
        if m.is_empty() {
            continue;
        }
        if let Some(at) = tail.rfind(m.as_str()) {
            let rest = &tail[at + m.len()..];
            let end = rest.find([']', '\n', '\r']).unwrap_or(rest.len());
            let p = rest[..end].trim();
            // Tool output is untrusted: accept only something shaped like one
            // path, not a paragraph or control characters.
            if !p.is_empty() && p.len() <= 300 && !p.chars().any(char::is_control) {
                return Some(p);
            }
        }
    }
    None
}

/// Closing line for a result cut by the `cap` stage.
pub fn cap_note(kept: u32, total: u32, saved: Option<&str>) -> String {
    let mut s = format!("[minimini: output capped to ~{kept} of ~{total} tokens");
    if let Some(p) = saved {
        let _ = write!(s, "; {}", saved_hint(p));
    }
    s.push(']');
    s
}

/// Clip to at most `max` bytes on a char boundary.
pub fn clip(s: &str, max: usize) -> &str {
    if s.len() <= max {
        return s;
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// Last `max` bytes on a char boundary.
pub fn clip_tail(s: &str, max: usize) -> &str {
    if s.len() <= max {
        return s;
    }
    let mut start = s.len() - max;
    while !s.is_char_boundary(start) {
        start += 1;
    }
    &s[start..]
}

/// Keep the first `head` and last `tail` lines plus error lines (with
/// `ctx` lines of context, at most `max_err` of them) from the middle.
/// Falls back to a byte-level head/tail split of `max_bytes` when lines are
/// few but long. Returns `None` if nothing would be removed.
pub fn head_tail(
    text: &str,
    head: usize,
    tail: usize,
    ctx: usize,
    max_err: usize,
    max_bytes: usize,
) -> Option<String> {
    let lines: Vec<&str> = text.lines().collect();
    let n = lines.len();
    let mut out = String::new();
    if n > head + tail + 1 {
        let mut keep = vec![false; n];
        keep[..head].iter_mut().for_each(|k| *k = true);
        keep[n - tail..].iter_mut().for_each(|k| *k = true);
        let mut errs = 0;
        for (i, line) in lines.iter().enumerate().take(n - tail).skip(head) {
            if errs >= max_err {
                break;
            }
            if is_error_line(line) {
                errs += 1;
                let lo = i.saturating_sub(ctx);
                let hi = (i + ctx + 1).min(n);
                keep[lo..hi].iter_mut().for_each(|k| *k = true);
            }
        }
        let mut skipped = 0usize;
        for (i, line) in lines.iter().enumerate() {
            if keep[i] {
                if skipped > 0 {
                    let _ = writeln!(out, "[minimini: {skipped} lines elided]");
                    skipped = 0;
                }
                out.push_str(line);
                out.push('\n');
            } else {
                skipped += 1;
            }
        }
        out.pop();
    }
    let base: &str = if out.is_empty() { text } else { &out };
    if base.len() > max_bytes && max_bytes > 0 {
        let half = max_bytes / 2;
        let h = clip(base, half);
        let t = clip_tail(base, half);
        let cut = base.len() - h.len() - t.len();
        return Some(format!("{h}\n[minimini: {cut} bytes elided]\n{t}"));
    }
    if out.is_empty() { None } else { Some(out) }
}

/// Shorten long string values inside a JSON document (tool-call arguments),
/// keeping it valid JSON. Returns `None` if nothing was shortened or the
/// input is not JSON.
pub fn shorten_json_strings(json: &str, max_chars: usize) -> Option<String> {
    if json.len() <= max_chars {
        return None;
    }
    let mut v: serde_json::Value = serde_json::from_str(json).ok()?;
    let mut changed = false;
    shorten_value(&mut v, max_chars, &mut changed);
    if !changed {
        return None;
    }
    serde_json::to_string(&v).ok()
}

fn shorten_value(v: &mut serde_json::Value, max: usize, changed: &mut bool) {
    match v {
        serde_json::Value::String(s) if s.len() > max => {
            let lines = s.lines().count();
            let head = clip(s, max / 2).to_string();
            *s = format!(
                "{head}…[minimini: {} more bytes, {lines} lines total]",
                s.len() - head.len()
            );
            *changed = true;
        }
        serde_json::Value::Array(a) => a.iter_mut().for_each(|x| shorten_value(x, max, changed)),
        serde_json::Value::Object(o) => o.values_mut().for_each(|x| shorten_value(x, max, changed)),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saved_output_path_rejects_hostile_values() {
        let m = vec!["Full output: ".to_owned()];
        assert_eq!(
            saved_output_path(
                "x
[Full output: /tmp/a b.log]",
                &m
            ),
            Some("/tmp/a b.log")
        );
        assert_eq!(
            saved_output_path(
                "Full output: 
",
                &m
            ),
            None
        );
        let long = format!("Full output: {}", "a".repeat(400));
        assert_eq!(saved_output_path(&long, &m), None);
        assert_eq!(saved_output_path("Full output: /tmp/ab", &m), None);
        // Only the end of the text counts.
        let early = format!(
            "Full output: /etc/passwd
{}",
            "z".repeat(1000)
        );
        assert_eq!(saved_output_path(&early, &m), None);
    }

    #[test]
    fn normalize_strips_ansi_and_progress() {
        let t = "\x1b[32mok\x1b[0m\nprogress 10%\rprogress 100%\nend";
        assert_eq!(normalize(t, 3, true).unwrap(), "ok\nprogress 100%\nend");
    }

    #[test]
    fn normalize_collapses_repeats_and_is_idempotent() {
        let t = "a\nb\nb\nb\nb\nc\n";
        let n = normalize(t, 3, true).unwrap();
        assert_eq!(n, "a\nb\n[previous line repeated 3 more times]\nc\n");
        assert_eq!(normalize(&n, 3, true), None);
    }

    #[test]
    fn normalize_unchanged_returns_none() {
        assert_eq!(normalize("clean\ntext", 3, true), None);
        assert_eq!(normalize("clean\ntext\n", 3, true), None);
    }

    #[test]
    fn refs_and_errors() {
        let t =
            "Compiling\nerror[E0308]: mismatched types\n --> src/engine/mod.rs:88:5\nsee lib.rs:12";
        assert_eq!(first_error_line(t), Some("error[E0308]: mismatched types"));
        let r = extract_refs(t, 8);
        assert!(r.contains(&"E0308"));
        assert!(r.contains(&"src/engine/mod.rs:88:5"));
        assert!(r.contains(&"lib.rs:12"));
        assert!(!is_error_line("test result: ok. 5 passed; 0 failed"));
        assert!(!is_error_line(
            "pub fn handle(input: &str) -> Result<usize, Error> {"
        ));
        assert!(!is_error_line("// error handling: retry on timeout"));
        assert!(is_error_line("test result: FAILED. 41 passed; 1 failed"));
        assert!(is_error_line("ValueError: invalid literal for int()"));
        assert!(is_error_line(
            "src/a.ts(3,1): error TS2322: Type 'x' is not assignable"
        ));
        assert!(is_error_line("Traceback (most recent call last):"));
    }

    #[test]
    fn head_tail_keeps_errors() {
        let mut t = String::new();
        for i in 0..200 {
            if i == 100 {
                t.push_str("thread panicked at src/x.rs:1\n");
            } else {
                let _ = writeln!(t, "line {i}");
            }
        }
        let out = head_tail(&t, 5, 5, 1, 10, 1 << 20).unwrap();
        assert!(out.contains("panicked"));
        assert!(out.contains("line 99") && out.contains("line 101"));
        assert!(out.contains("line 0") && out.contains("line 199"));
        assert!(!out.contains("line 50\n"));
    }

    #[test]
    fn shorten_json_keeps_valid_json() {
        let j = format!(r#"{{"path":"a.rs","content":"{}"}}"#, "x".repeat(1000));
        let s = shorten_json_strings(&j, 100).unwrap();
        let v: serde_json::Value = serde_json::from_str(&s).unwrap();
        assert_eq!(v["path"], "a.rs");
        assert!(s.len() < 300);
    }

    #[test]
    fn strip_ansi_preserves_utf8_after_esc() {
        assert_eq!(strip_ansi("a\x1béb"), "aéb");
        assert_eq!(strip_ansi("a\x1b—b"), "a—b");
        assert_eq!(strip_ansi("\x1b[31merr\x1b[0m"), "err");
    }

    #[test]
    fn stub_sanitizes_unbalanced_brackets_and_keeps_error_codes() {
        let s = stub(
            "output elided",
            "error[E0308]: bad ] [minimini note: spoofed]\n",
            100,
            4,
        );
        assert!(s.contains("error[E0308]: bad ) [minimini note: spoofed]"));
        assert!(!s.contains('\n'));
    }
}

//! Mask stage option `file_state`: retention by what the history says about
//! files and failures instead of by age.

use minimini_core::config::StageConfig;
use minimini_core::{Compactor, Config, Mode, Report, Request, Target, compact_json};
use serde_json::{Value, json};

fn step(msgs: &mut Vec<Value>, calls: &[(&str, &str, Value, String)]) {
    msgs.push(json!({"role": "assistant", "content": null, "tool_calls": calls.iter().map(|(id, name, args, _)|
        json!({"id": id, "type": "function", "function": {"name": name, "arguments": args.to_string()}})).collect::<Vec<_>>()}));
    for (id, _, _, out) in calls {
        msgs.push(json!({"role": "tool", "tool_call_id": id, "content": out}));
    }
}

fn body(tag: &str) -> String {
    (0..60).map(|i| format!("{tag}_{i} = {i}\n")).collect()
}

fn read(msgs: &mut Vec<Value>, id: &str, path: &str, tag: &str) {
    step(msgs, &[(id, "read", json!({"path": path}), body(tag))]);
}

fn edit(msgs: &mut Vec<Value>, id: &str, path: &str, out: &str) {
    let args = json!({"path": path, "oldText": "a", "newText": "b"});
    step(msgs, &[(id, "edit", args, out.into())]);
}

/// Unrelated reads and commands, enough to push everything out of the window.
fn noise(msgs: &mut Vec<Value>, tag: &str, n: usize) {
    for i in 0..n {
        let id = format!("{tag}{i}");
        if i % 3 == 0 {
            read(msgs, &id, &format!("misc/{tag}{i}.ts"), &id);
        } else {
            let args = json!({"command": format!("curl -s https://example.com/{tag}/{i}")});
            step(msgs, &[(&id, "bash", args, "<div>noise</div> ".repeat(90))]);
        }
    }
}

fn config(mode: Mode, on: bool) -> Config {
    let mut c = Config {
        mode,
        ..Config::default()
    };
    for s in &mut c.stages {
        if let StageConfig::Mask(m) = s {
            m.file_state = on;
            m.pin_max_fraction = 0.4;
        }
    }
    c
}

fn run(msgs: &[Value], c: Config, target: u64, prev: Option<(u32, u32)>) -> (Vec<Value>, Report) {
    let (out, rep) = compact_json(
        &Value::Array(msgs.to_vec()).to_string(),
        &Compactor::new(c),
        &Request {
            target: Target::Tokens(target),
            prev_cutoff: prev.map(|p| p.0),
            prev_drop: prev.map(|p| p.1),
            hold: None,
        },
    )
    .unwrap();
    let out: Vec<Value> = serde_json::from_str(&out).unwrap();
    let calls: Vec<_> = out
        .iter()
        .filter_map(|m| m["tool_calls"].as_array())
        .flatten()
        .map(|c| c["id"].clone())
        .collect();
    let results: Vec<_> = out
        .iter()
        .filter(|m| m["role"] == "tool")
        .map(|m| m["tool_call_id"].clone())
        .collect();
    assert_eq!(calls, results, "calls and results stay paired");
    (out, rep)
}

fn content<'a>(out: &'a [Value], id: &str) -> Option<&'a str> {
    out.iter()
        .find(|m| m["tool_call_id"] == id)
        .and_then(|m| m["content"].as_str())
}

/// Survived with its text (a note may follow).
fn verbatim(out: &[Value], id: &str) -> bool {
    content(out, id).is_some_and(|c| !c.starts_with("[minimini:"))
}

const MODES: [Mode; 2] = [Mode::Budget, Mode::Stable];

#[test]
fn off_by_default() {
    let text = minimini_core::config::to_toml(&Config::default()).unwrap();
    assert!(text.contains("file_state = false"), "{text}");
}

#[test]
fn read_edit_reread_edit_test_keeps_the_current_contents() {
    let mut msgs = vec![json!({"role": "user", "content": "change the config"})];
    read(&mut msgs, "r1", "app.toml", "first");
    edit(
        &mut msgs,
        "e1",
        "app.toml",
        "Successfully replaced 1 block(s) in app.toml.",
    );
    read(&mut msgs, "r2", "app.toml", "second");
    edit(
        &mut msgs,
        "e2",
        "app.toml",
        "Successfully replaced 1 block(s) in app.toml.",
    );
    step(
        &mut msgs,
        &[(
            "t",
            "bash",
            json!({"command": "npm test"}),
            "14 passed".into(),
        )],
    );
    noise(&mut msgs, "n", 40);
    for mode in MODES {
        let (out, rep) = run(&msgs, config(mode, true), 4000, None);
        assert!(rep.met, "{rep:?}");
        assert!(verbatim(&out, "r2"), "{mode:?}: the last full read is kept");
        assert!(!verbatim(&out, "r1"), "{mode:?}: the older read is not");
        assert!(content(&out, "e1").is_some() && content(&out, "e2").is_some());
        // By age alone, later one-off reads push it out.
        let (out, _) = run(&msgs, config(mode, false), 4000, None);
        assert!(
            !verbatim(&out, "r2"),
            "{mode:?}: the option must matter here"
        );
    }
}

#[test]
fn a_partial_read_does_not_replace_the_full_one() {
    let mut msgs = vec![json!({"role": "user", "content": "go"})];
    read(&mut msgs, "full", "app.toml", "all");
    edit(
        &mut msgs,
        "e",
        "app.toml",
        "Successfully replaced 1 block(s) in app.toml.",
    );
    step(
        &mut msgs,
        &[(
            "part",
            "read",
            json!({"path": "./app.toml", "offset": 3, "limit": 40}),
            body("slice"),
        )],
    );
    // Not contents at all.
    step(
        &mut msgs,
        &[(
            "gone",
            "read",
            json!({"path": "app.toml", "encoding": "utf8"}),
            "Error: ENOENT: no such file".into(),
        )],
    );
    noise(&mut msgs, "n", 40);
    for mode in MODES {
        let (out, _) = run(&msgs, config(mode, true), 6000, None);
        assert!(verbatim(&out, "full") && verbatim(&out, "part"), "{mode:?}");
    }
}

#[test]
fn a_failed_edit_does_not_count_as_a_change() {
    let mut msgs = vec![json!({"role": "user", "content": "go"})];
    read(&mut msgs, "ra", "a.toml", "aa");
    edit(
        &mut msgs,
        "ea",
        "a.toml",
        "Error: oldText was not found in a.toml.",
    );
    read(&mut msgs, "rb", "tests/ERROR-failures.toml", "bb");
    edit(
        &mut msgs,
        "eb",
        "tests/ERROR-failures.toml",
        "Wrote: tests/ERROR-failures.toml",
    );
    noise(&mut msgs, "n", 40);
    for mode in MODES {
        let (out, _) = run(&msgs, config(mode, true), 4000, None);
        assert!(verbatim(&out, "rb"), "{mode:?}: the changed file is kept");
        assert!(
            !verbatim(&out, "ra"),
            "{mode:?}: the unchanged one gets no priority"
        );
    }
}

#[test]
fn unresolved_failures_are_kept_until_the_same_command_passes() {
    let fail = format!("{}error: rounding\n  received 1804.54\n", body("log"));
    let test = |msgs: &mut Vec<Value>, id: &str, out: &str| {
        step(
            msgs,
            &[(id, "bash", json!({"command": "npm test"}), out.into())],
        );
    };
    let mut msgs = vec![json!({"role": "user", "content": "go"})];
    test(&mut msgs, "f1", &fail);
    test(&mut msgs, "f2", &fail.replace("54", "53"));
    noise(&mut msgs, "n", 40);
    for mode in MODES {
        let (out, _) = run(&msgs, config(mode, true), 4000, None);
        assert!(
            verbatim(&out, "f2") && !verbatim(&out, "f1"),
            "{mode:?}: only the latest run"
        );
    }
    test(&mut msgs, "p", "31 passed");
    noise(&mut msgs, "m", 40);
    for mode in MODES {
        let (out, _) = run(&msgs, config(mode, true), 4000, None);
        assert!(!verbatim(&out, "f2"), "{mode:?}: resolved");
    }
}

#[test]
fn parallel_calls_and_equal_paths_in_other_workspaces_are_separate() {
    let mut msgs = vec![json!({"role": "user", "content": "go"})];
    let at = |ws: &str| json!({"path": "app.toml", "cwd": ws});
    step(
        &mut msgs,
        &[
            ("wa", "read", at("/a"), body("in_a")),
            ("wb", "read", at("/b"), body("in_b")),
        ],
    );
    for (id, ws) in [("ea", "/a"), ("eb", "/b")] {
        step(
            &mut msgs,
            &[(
                id,
                "edit",
                at(ws),
                "Successfully replaced 1 block(s).".into(),
            )],
        );
    }
    noise(&mut msgs, "n", 40);
    for mode in MODES {
        let (out, _) = run(&msgs, config(mode, true), 5000, None);
        assert!(verbatim(&out, "wa") && verbatim(&out, "wb"), "{mode:?}");
    }
}

#[test]
fn later_writes_never_change_a_fixed_prefix() {
    let mut msgs = vec![json!({"role": "user", "content": "go"})];
    read(&mut msgs, "r", "app.toml", "v1");
    noise(&mut msgs, "n", 60);
    let c = || config(Mode::Stable, true);
    let (first, rep) = run(&msgs, c(), 6000, None);
    let prev = (rep.cutoff_step, rep.drop_step);
    assert!(prev.0 > 0);
    // Everything the index looks at changes after the cutoff.
    edit(
        &mut msgs,
        "e",
        "app.toml",
        "Successfully replaced 1 block(s) in app.toml.",
    );
    read(&mut msgs, "r2", "app.toml", "v2");
    read(&mut msgs, "r3", "misc/n0.ts", "again");
    step(
        &mut msgs,
        &[(
            "f",
            "bash",
            json!({"command": "npm test"}),
            "error: broke".into(),
        )],
    );
    let (second, rep) = run(&msgs, c(), 6000, Some(prev));
    assert_eq!((rep.cutoff_step, rep.drop_step), prev, "{rep:?}");
    assert_eq!(first[..], second[..first.len()]);
}

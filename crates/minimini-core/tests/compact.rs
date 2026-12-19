use minimini_core::synth::{self, Dialect};
use minimini_core::{Compactor, Config, Mode, Request, Target, compact_json};
use serde_json::Value;

fn cfg(mode: Mode) -> Config {
    Config {
        mode,
        ..Config::default()
    }
}

fn run(
    input: &str,
    mode: Mode,
    target: Target,
    prev: Option<u32>,
) -> (String, minimini_core::Report) {
    run2(input, mode, target, prev, None)
}

fn run2(
    input: &str,
    mode: Mode,
    target: Target,
    prev: Option<u32>,
    prev_drop: Option<u32>,
) -> (String, minimini_core::Report) {
    let c = Compactor::new(cfg(mode));
    compact_json(
        input,
        &c,
        &Request {
            target,
            prev_cutoff: prev,
            prev_drop,
        },
    )
    .unwrap()
}

fn messages(s: &str) -> Vec<Value> {
    match serde_json::from_str::<Value>(s).unwrap() {
        Value::Array(a) => a,
        Value::Object(mut o) => match o.remove("messages") {
            Some(Value::Array(a)) => a,
            _ => panic!("no messages"),
        },
        _ => panic!("bad shape"),
    }
}

/// Every tool call has exactly one result and vice versa (OpenAI or Pi).
fn assert_paired(msgs: &[Value]) {
    let mut calls = Vec::new();
    let mut results = Vec::new();
    for m in msgs {
        if let Some(tc) = m["tool_calls"].as_array() {
            calls.extend(tc.iter().map(|c| c["id"].as_str().unwrap().to_string()));
        }
        if let Some(parts) = m["content"].as_array() {
            for p in parts {
                if p["type"] == "toolCall" {
                    calls.push(p["id"].as_str().unwrap().to_string());
                }
            }
        }
        if let Some(id) = m["tool_call_id"].as_str().or(m["toolCallId"].as_str()) {
            results.push(id.to_string());
        }
    }
    assert_eq!(calls, results, "tool calls and results must stay paired");
}

fn texts_of_role<'a>(msgs: &'a [Value], role: &str) -> Vec<&'a Value> {
    msgs.iter()
        .filter(|m| m["role"] == role)
        .map(|m| &m["content"])
        .collect()
}

#[test]
fn under_budget_is_byte_identical() {
    let input = synth::session(20, 1, Dialect::OpenAi).to_string();
    for mode in [Mode::Budget, Mode::Stable] {
        let (out, rep) = run(&input, mode, Target::Tokens(10_000_000), None);
        assert_eq!(out, input);
        assert_eq!(rep.tokens_after, rep.tokens_before);
    }
}

#[test]
fn request_object_passthrough_fields() {
    let msgs = synth::session(30, 2, Dialect::OpenAi);
    let req =
        serde_json::json!({"model": "qwen", "temperature": 0.2, "messages": msgs, "stream": true});
    let input = req.to_string();
    let (out, rep) = run(&input, Mode::Budget, Target::Ratio(0.5), None);
    let v: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(v["model"], "qwen");
    assert_eq!(v["stream"], true);
    assert!(rep.met, "{rep:?}");
}

#[test]
fn budget_hits_target_and_preserves_invariants() {
    let input = synth::session(120, 3, Dialect::OpenAi).to_string();
    let orig = messages(&input);
    for ratio in [0.6, 0.3, 0.15] {
        let (out, rep) = run(&input, Mode::Budget, Target::Ratio(ratio), None);
        assert!(rep.met, "ratio {ratio}: {rep:?}");
        let msgs = messages(&out);
        assert_paired(&msgs);
        // System and user messages are never touched.
        assert_eq!(
            texts_of_role(&msgs, "system"),
            texts_of_role(&orig, "system")
        );
        assert_eq!(texts_of_role(&msgs, "user"), texts_of_role(&orig, "user"));
        // Recent tool results are never replaced by stubs (they may be
        // normalized or, under heavy pressure, truncated).
        // (The window shrinks under pressure, but never below 2 steps.)
        for m in msgs.iter().rev().take(4) {
            if m["role"] == "tool" {
                let c = m["content"].as_str().unwrap();
                assert!(
                    !c.starts_with("[minimini:") || c.contains("identical output"),
                    "{c}"
                );
            }
        }
    }
}

#[test]
fn budget_is_minimal_for_small_overshoot() {
    let input = synth::session(80, 4, Dialect::OpenAi).to_string();
    let (_, full) = run(&input, Mode::Budget, Target::Tokens(10_000_000), None);
    let target = (full.tokens_before as f64 * 0.97) as u64;
    let (out, rep) = run(&input, Mode::Budget, Target::Tokens(target), None);
    assert!(rep.met);
    // A small overshoot is absorbed by lossless cleanup alone: nothing is
    // stubbed, truncated or dropped.
    assert_eq!(rep.stages.len(), 1, "{rep:?}");
    assert_eq!(rep.stages[0].name, "normalize");
    assert!(!out.contains("[minimini:"));
    assert_eq!(messages(&out).len(), messages(&input).len());
}

#[test]
fn stable_prefix_survives_growth() {
    // Tight enough that masking alone cannot reach it: whole steps must be
    // dropped before a second stable boundary.
    let target = Target::Tokens(20_000);
    let full = synth::session(200, 5, Dialect::OpenAi);
    let all = full.as_array().unwrap();
    // Conversation grows by one step (2 messages) at a time.
    let mut prev_cutoff = None;
    let mut prev_drop = None;
    let mut max_drop = 0;
    let mut prev_out: Option<Vec<Value>> = None;
    let mut moves = 0;
    let mut checks = 0;
    for len in (150..=all.len()).filter(|&l| all[l - 1]["role"] == "tool") {
        let input = Value::Array(all[..len].to_vec()).to_string();
        let (out, rep) = run2(&input, Mode::Stable, target, prev_cutoff, prev_drop);
        assert!(rep.met, "{rep:?}");
        assert!(!rep.stability_broken, "{rep:?}");
        let msgs = messages(&out);
        assert_paired(&msgs);
        if let (Some(p), Some(prev)) = (prev_cutoff, &prev_out) {
            if p == rep.cutoff_step && prev_drop == Some(rep.drop_step) {
                // Same cutoff: everything up to the previous output's end
                // minus the recent window must be identical.
                let n = prev.len().min(msgs.len()).saturating_sub(22);
                assert_eq!(&prev[..n], &msgs[..n], "prefix changed at len {len}");
                checks += 1;
            } else {
                let pd = prev_drop.unwrap_or(0);
                assert!(
                    rep.cutoff_step >= p && rep.drop_step >= pd,
                    "boundary moved backwards"
                );
                assert!(rep.cutoff_step > p || rep.drop_step > pd);
                moves += 1;
            }
        }
        prev_cutoff = Some(rep.cutoff_step);
        prev_drop = Some(rep.drop_step);
        max_drop = max_drop.max(rep.drop_step);
        prev_out = Some(msgs);
    }
    assert!(max_drop > 0, "drop boundary never used");
    assert!(checks > 10, "checks {checks}");
    // Hysteresis: the cutoff moves rarely.
    assert!(moves * 4 < checks, "moves {moves} checks {checks}");
}

#[test]
fn stable_without_hint_is_deterministic() {
    let input = synth::session(150, 6, Dialect::OpenAi).to_string();
    let (a, ra) = run(&input, Mode::Stable, Target::Tokens(15_000), None);
    let (b, rb) = run(&input, Mode::Stable, Target::Tokens(15_000), None);
    assert_eq!(a, b);
    assert_eq!(ra.cutoff_step, rb.cutoff_step);
    assert!(ra.cutoff_step > 0);
}

#[test]
fn pi_dialect_roundtrip_and_compaction() {
    let input = synth::session(120, 7, Dialect::Pi).to_string();
    let (same, _) = run(&input, Mode::Stable, Target::Tokens(10_000_000), None);
    assert_eq!(same, input);
    let (out, rep) = run(&input, Mode::Stable, Target::Ratio(0.3), None);
    assert!(rep.met, "{rep:?}");
    let msgs = messages(&out);
    assert_paired(&msgs);
    // Pi metadata survives edits; arguments stay objects.
    let first_asst = msgs.iter().find(|m| m["role"] == "assistant").unwrap();
    assert_eq!(first_asst["provider"], "llama.cpp");
    assert_eq!(first_asst["stopReason"], "toolUse");
    for m in &msgs {
        if let Some(parts) = m["content"].as_array() {
            for p in parts {
                if p["type"] == "toolCall" {
                    assert!(p["arguments"].is_object());
                }
            }
        }
    }
    // Old thinking parts were removed.
    let thinking = msgs
        .iter()
        .filter_map(|m| m["content"].as_array())
        .flatten()
        .filter(|p| p["type"] == "thinking")
        .count();
    assert!(thinking < 30, "thinking parts left: {thinking}");
}

#[test]
fn stubs_keep_identifiers_and_note_lists_files() {
    let input = synth::session(120, 8, Dialect::OpenAi).to_string();
    let (out, _) = run(&input, Mode::Stable, Target::Ratio(0.3), None);
    assert!(out.contains("first error: error[E0308]: mismatched types"));
    assert!(out.contains("src/parser/lexer.rs:142:17"));
    assert!(out.contains("[minimini note: earlier context was compacted"));
    assert!(out.contains("files read: "));
    assert!(out.contains("commands run: `cargo test --all`"));
}

#[test]
fn jsonl_shape() {
    let v = synth::session(60, 9, Dialect::OpenAi);
    let input: String = v
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m.to_string() + "\n")
        .collect();
    let (out, rep) = run(&input, Mode::Budget, Target::Ratio(0.4), None);
    assert!(rep.met);
    for line in out.lines() {
        let _: Value = serde_json::from_str(line).unwrap();
    }
    assert_eq!(out.lines().count(), input.lines().count());
}

#[test]
fn config_from_toml() {
    let c = Config::from_toml(
        r#"
        mode = "budget"
        window_steps = 4
        [[stages]]
        type = "mask"
        min_tokens = 10
        "#,
    )
    .unwrap();
    assert_eq!(c.mode, Mode::Budget);
    assert_eq!(c.stages.len(), 1);
    assert!(Config::from_toml("bogus = 1").is_err());
}

#[test]
fn stages_never_grow_items() {
    // Small, identical, ref-heavy outputs: a stub would be larger than the
    // original, so no stage may report negative savings.
    let small =
        "see src/a/b.rs:1 src/c/d.rs:2 src/e/f.rs:3 lib/g.rs:4 E0308 TS2322 and src/h/i.rs:5";
    let mut msgs = vec![serde_json::json!({"role": "user", "content": "task"})];
    for i in 0..40 {
        msgs.push(serde_json::json!({"role": "assistant", "content": null,
            "tool_calls": [{"id": format!("c{i}"), "type": "function", "function": {"name": "bash", "arguments": format!("{{\"command\":\"echo {i}\"}}")}}]}));
        msgs.push(
            serde_json::json!({"role": "tool", "tool_call_id": format!("c{i}"), "content": small}),
        );
    }
    let input = Value::Array(msgs).to_string();
    for mode in [Mode::Budget, Mode::Stable] {
        let (_, rep) = run(&input, mode, Target::Ratio(0.5), None);
        for s in &rep.stages {
            assert!(s.saved >= 0, "{mode:?} {}: {rep:?}", s.name);
        }
    }
}

/// The latest read of a recently touched file must survive masking: Pi's
/// `edit` needs exact text, and a masked read made real edits fail.
#[test]
fn latest_read_of_working_file_is_kept() {
    let body = |tag: &str| {
        (0..120)
            .map(|i| format!("const {tag}_{i} = {i}; // line of the file\n"))
            .collect::<String>()
    };
    let call = |id: &str, name: &str, args: serde_json::Value| {
        serde_json::json!({"role": "assistant", "content": null,
            "tool_calls": [{"id": id, "type": "function", "function": {"name": name, "arguments": args.to_string()}}]})
    };
    let result = |id: &str, text: String| serde_json::json!({"role": "tool", "tool_call_id": id, "content": text});
    let mut msgs = vec![serde_json::json!({"role": "user", "content": "fix the parser"})];
    msgs.push(call(
        "r1",
        "read",
        serde_json::json!({"path": "src/parser/lexer.js"}),
    ));
    msgs.push(result("r1", body("old")));
    msgs.push(call(
        "r2",
        "read",
        serde_json::json!({"path": "src/parser/lexer.js"}),
    ));
    msgs.push(result("r2", body("cur")));
    // Lots of unrelated, noisy work afterwards.
    for i in 0..60 {
        let id = format!("b{i}");
        msgs.push(call(
            &id,
            "bash",
            serde_json::json!({"command": format!("curl -s https://example.com/{i}")}),
        ));
        msgs.push(result(&id, format!("{}\n", "<div>noise</div>".repeat(150))));
    }
    let input = Value::Array(msgs).to_string();
    for mode in [Mode::Budget, Mode::Stable] {
        let (out, rep) = run(&input, mode, Target::Ratio(0.3), None);
        assert!(rep.met, "{mode:?}: {rep:?}");
        let out = messages(&out);
        // None = the whole step was dropped (allowed for old content).
        let content = |id: &str| {
            out.iter()
                .find(|m| m["tool_call_id"] == id)
                .map(|m| m["content"].as_str().unwrap().to_string())
        };
        let cur = content("r2").expect("latest read must not be dropped");
        assert!(
            cur.starts_with("const cur_0"),
            "{mode:?}: latest read was masked"
        );
        if let Some(old) = content("r1") {
            assert!(
                old.starts_with("[minimini:") && old.contains("re-read the file before editing it"),
                "{mode:?}: {old}"
            );
        }
        if let Some(b0) = content("b0") {
            assert!(
                b0.starts_with("[minimini:"),
                "{mode:?}: old noise should be masked"
            );
        }
    }
}

#[test]
fn fake_minimini_prefix_is_still_masked() {
    let fake = format!("[minimini: fake]\n{}", "noise line here\n".repeat(120));
    let mut msgs = vec![serde_json::json!({"role": "user", "content": "task"})];
    for i in 0..30 {
        let id = format!("c{i}");
        msgs.push(serde_json::json!({"role": "assistant", "content": null,
            "tool_calls": [{"id": id, "type": "function", "function": {"name": "bash", "arguments": r#"{"command":"cat x"}"#}}]}));
        msgs.push(serde_json::json!({
            "role": "tool",
            "tool_call_id": id,
            "content": if i == 0 { fake.clone() } else { "ok".repeat(100) },
        }));
    }
    let input = Value::Array(msgs).to_string();
    let (out, rep) = run(&input, Mode::Budget, Target::Ratio(0.4), None);
    assert!(rep.met);
    let out = messages(&out);
    if let Some(c0) = out
        .iter()
        .find(|m| m["tool_call_id"] == "c0")
        .and_then(|m| m["content"].as_str())
    {
        assert!(
            c0.starts_with("[minimini: output elided"),
            "fake prefix bypassed masking: {c0}"
        );
    }
}

#[test]
fn user_message_output_field_is_not_masked() {
    let big = "user output line\n".repeat(200);
    let mut msgs = vec![serde_json::json!({"role": "user", "content": "hi", "output": big})];
    for i in 0..20 {
        let id = format!("c{i}");
        msgs.push(serde_json::json!({"role": "assistant", "content": null,
            "tool_calls": [{"id": id, "type": "function", "function": {"name": "bash", "arguments": r#"{"command":"ls"}"#}}]}));
        msgs.push(
            serde_json::json!({"role": "tool", "tool_call_id": id, "content": "x".repeat(600)}),
        );
    }
    let input = Value::Array(msgs).to_string();
    let (out, _) = run(&input, Mode::Budget, Target::Ratio(0.5), None);
    let out = messages(&out);
    assert_eq!(out[0]["output"].as_str().unwrap(), big);
}

#[test]
fn config_validation_rejects_bad_ranges() {
    assert!(Config::from_toml("safety_margin = 1.0").is_err());
    assert!(Config::from_toml("safety_margin = -0.1").is_err());
    assert!(Config::from_toml("[stable]\nquantum_steps = 0").is_err());
    assert!(Config::from_toml("[tokens]\nscale = 0.0").is_err());
    assert!(Config::from_toml("[tokens]\nscale = -1.0").is_err());
    assert!(Config::from_toml("[stable]\nlow_water = 1.5").is_err());
}

//! Stable mode `hold`: trigger/target hysteresis for the compaction boundaries.

use minimini_core::{Compactor, Config, Mode, Report, Request, Target, compact_json};
use serde_json::Value;

fn call(id: &str, command: &str) -> Value {
    serde_json::json!({"role": "assistant", "content": null,
        "tool_calls": [{"id": id, "type": "function",
            "function": {"name": "bash", "arguments": serde_json::json!({"command": command}).to_string()}}]})
}

fn result(id: &str, text: String) -> Value {
    serde_json::json!({"role": "tool", "tool_call_id": id, "content": text})
}

/// One noisy step: a command and a few hundred tokens of output.
fn noise(i: usize) -> [Value; 2] {
    let id = format!("b{i}");
    [
        call(&id, &format!("curl -s https://example.com/{i}")),
        result(&id, format!("{}\n", "<div>noise</div>".repeat(150))),
    ]
}

fn conversation(steps: usize) -> Vec<Value> {
    let mut msgs = vec![serde_json::json!({"role": "user", "content": "scrape things"})];
    for i in 0..steps {
        msgs.extend(noise(i));
    }
    msgs
}

fn run(
    msgs: &[Value],
    target: u64,
    prev: Option<(u32, u32)>,
    hold: Option<u64>,
) -> (Vec<Value>, Report) {
    let c = Compactor::new(Config {
        mode: Mode::Stable,
        ..Config::default()
    });
    let (out, rep) = compact_json(
        &Value::Array(msgs.to_vec()).to_string(),
        &c,
        &Request {
            target: Target::Tokens(target),
            prev_cutoff: prev.map(|p| p.0),
            prev_drop: prev.map(|p| p.1),
            hold,
        },
    )
    .unwrap();
    (serde_json::from_str(&out).unwrap(), rep)
}

#[test]
fn hold_keeps_boundaries_between_target_and_hold() {
    let mut msgs = conversation(40);
    let (target, hold) = (6000u64, 14000u64);
    let (out1, rep1) = run(&msgs, target, None, None);
    let first = (rep1.cutoff_step, rep1.drop_step);
    assert!(first.0 > 0, "{rep1:?}");

    let mut checked = 0;
    for i in 40..70 {
        msgs.extend(noise(i));
        let (_, plain) = run(&msgs, target, Some(first), None);
        let (out_h, held) = run(&msgs, target, Some(first), Some(hold));
        if (plain.cutoff_step, plain.drop_step) == first {
            continue; // still fits the target: nothing to compare yet
        }
        // Without hold the boundaries moved. With hold they stay while the
        // result is within the hold limit...
        if held.tokens_after <= hold && held.tokens_after > plain.goal {
            assert_eq!(
                (held.cutoff_step, held.drop_step),
                first,
                "step {i}: {held:?}"
            );
            // ...and the cached prefix is byte-identical to the first call's.
            let n = out1.len() - 1;
            assert_eq!(out1[..n], out_h[..n], "step {i}: prefix changed");
            checked += 1;
        }
    }
    assert!(
        checked > 0,
        "never saw a state between the target and the hold limit"
    );
}

#[test]
fn hold_moves_when_exceeded_and_a_low_hold_is_ignored() {
    let msgs = conversation(80);
    // Previous boundaries far too shallow for this history: must move even
    // with a generous hold, and land within it.
    let (_, rep) = run(&msgs, 6000, Some((2, 0)), Some(9000));
    assert!(rep.cutoff_step > 2, "{rep:?}");
    assert!(rep.tokens_after <= 9000, "{rep:?}");
    // A hold below the target is raised to the target: same as no hold.
    let (_, a) = run(&msgs, 6000, None, Some(100));
    let (_, b) = run(&msgs, 6000, None, None);
    assert_eq!(
        (a.cutoff_step, a.drop_step, a.tokens_after),
        (b.cutoff_step, b.drop_step, b.tokens_after)
    );
}

#[test]
fn no_first_compaction_while_within_hold() {
    // 20 steps is above a 3000-token target but below a 60000-token hold:
    // with hold, nothing is compacted yet (the trigger has not been reached).
    let msgs = conversation(20);
    let (out, rep) = run(&msgs, 3000, None, Some(60_000));
    assert_eq!((rep.cutoff_step, rep.drop_step), (0, 0), "{rep:?}");
    assert_eq!(out, msgs);
    let (_, plain) = run(&msgs, 3000, None, None);
    assert!(
        plain.cutoff_step > 0,
        "without hold the same call does compact: {plain:?}"
    );
}

// ---- target, trigger (hold) and hard limit ----------------------------------

fn limited(
    msgs: &[Value],
    (target, hold, hard): (u64, u64, u64),
    prev: Option<(u32, u32)>,
) -> Result<(Vec<Value>, Report), String> {
    let c = Compactor::new(Config::default()).with_hard_limit(hard);
    compact_json(
        &Value::Array(msgs.to_vec()).to_string(),
        &c,
        &Request {
            target: Target::Tokens(target),
            prev_cutoff: prev.map(|p| p.0),
            prev_drop: prev.map(|p| p.1),
            hold: Some(hold),
        },
    )
    .map(|(out, rep)| (serde_json::from_str(&out).unwrap(), rep))
    .map_err(|e| e.to_string())
}

#[test]
fn limits_must_be_ordered() {
    let msgs = conversation(3);
    assert!(limited(&msgs, (100, 100, 100), None).is_ok());
    for (bad, names) in [
        ((300, 200, 400), ["target", "hold"]),
        ((100, 500, 400), ["hold", "hard limit"]),
        ((500, 500, 400), ["target", "hard limit"]),
    ] {
        let e = limited(&msgs, bad, None).unwrap_err();
        assert!(names.iter().all(|n| e.contains(n)), "{e}");
    }
}

#[test]
fn trigger_boundary_and_separate_attainment() {
    let msgs = conversation(20);
    let size = run(&msgs, 1_000_000, None, None).1.tokens_before;
    // The trigger is judged with the safety margin: pick holds whose margin
    // lands just below, at and above the current size.
    let hold_for = |t: u64| (t as f64 / 0.95).ceil() as u64;
    for (hold, moves) in [
        (hold_for(size - 5), true),
        (hold_for(size), false),
        (hold_for(size + 5), false),
    ] {
        let (_, rep) = limited(&msgs, (3000, hold, 100_000), None).unwrap();
        assert_eq!(rep.cutoff_step > 0, moves, "hold {hold}: {rep:?}");
        assert!(rep.met && rep.within_hard_limit == Some(true));
        assert_eq!(rep.target_met, moves, "{rep:?}");
    }
}

#[test]
fn a_hard_limit_that_is_not_reached_changes_nothing() {
    let mut msgs = conversation(40);
    let mut prev = None;
    for i in 40..60 {
        msgs.extend(noise(i));
        let (a, ra) = run(&msgs, 6000, prev, Some(9000));
        let (b, rb) = limited(&msgs, (6000, 9000, 12_000), prev).unwrap();
        assert_eq!(a, b);
        assert!(!rb.recovered);
        prev = Some((ra.cutoff_step, ra.drop_step));
    }
}

#[test]
fn hard_limit_just_below_at_and_above_a_protected_minimum() {
    // Only user text: nothing can be removed, whatever the limit.
    let msgs = vec![serde_json::json!({"role": "user", "content": "abc ".repeat(500)})];
    for (hard, fits) in [(503, false), (504, true), (505, true)] {
        let (out, rep) = limited(&msgs, (100, 200, hard), None).unwrap();
        assert_eq!(out, msgs);
        assert_eq!(rep.within_hard_limit, Some(fits), "{rep:?}");
        assert!(!rep.met && !rep.target_met && !rep.recovered);
        assert_eq!(
            rep.miss_reason,
            Some(minimini_core::MissReason::ProtectedContent)
        );
    }
}

#[test]
fn above_the_hard_limit_recovery_beats_prefix_reuse() {
    // Judged from the fixed prefix alone, big.js is a file being worked on, so
    // stable mode pins it. Budget mode sees the three files read since.
    let read = |id: &str, path: &str, text: String| {
        [
            serde_json::json!({"role": "assistant", "content": null,
                "tool_calls": [{"id": id, "type": "function", "function": {"name": "read",
                    "arguments": serde_json::json!({"path": path}).to_string()}}]}),
            result(id, text),
        ]
    };
    let mut msgs = vec![serde_json::json!({"role": "user", "content": "fix it"})];
    msgs.extend(read(
        "big",
        "big.js",
        (0..400).map(|i| format!("const x{i} = 1;\n")).collect(),
    ));
    for i in 0..10 {
        let id = format!("s{i}");
        msgs.extend(read(
            &id,
            &format!("s{}.js", i % 3),
            format!("let s = {i};\n"),
        ));
    }
    let mut cfg = Config::default();
    if let Some(minimini_core::config::StageConfig::Mask(m)) = cfg
        .stages
        .iter_mut()
        .find(|s| matches!(s, minimini_core::config::StageConfig::Mask(_)))
    {
        m.pin_max_fraction = 1.0;
    }
    let before = run(&msgs, 1_000_000, None, None).1.tokens_before;
    let limit = before - 20;
    let req = Request {
        target: Target::Tokens(limit),
        prev_cutoff: None,
        prev_drop: None,
        hold: Some(limit),
    };
    let input = Value::Array(msgs.clone()).to_string();
    let (_, stable) = compact_json(&input, &Compactor::new(cfg.clone()), &req).unwrap();
    assert!(!stable.met, "fixture must miss in stable mode: {stable:?}");
    let c = Compactor::new(cfg).with_hard_limit(limit);
    let (out, rep) = compact_json(&input, &c, &req).unwrap();
    assert!(rep.met && rep.recovered && rep.stability_broken, "{rep:?}");
    assert_eq!((rep.cutoff_step, rep.drop_step), (0, 0));
    assert_eq!(rep.within_hard_limit, Some(true));
    let saved: i64 = rep.stages.iter().map(|s| s.saved).sum();
    assert_eq!(
        rep.tokens_before as i64 - saved + rep.note_tokens,
        rep.tokens_after as i64
    );
    let out: Vec<Value> = serde_json::from_str(&out).unwrap();
    assert_eq!(out.len(), msgs.len(), "the big read is masked, not dropped");
}

#[test]
fn a_model_switch_recomputes_against_the_new_limits() {
    // Boundaries chosen for a large window are only hints: with a smaller
    // model's limits the result must still land under its trigger.
    let msgs = conversation(80);
    let (_, big) = limited(&msgs, (12_000, 20_000, 24_000), None).unwrap();
    let prev = Some((big.cutoff_step, big.drop_step));
    let (_, small) = limited(&msgs, (3_000, 5_000, 6_000), prev).unwrap();
    assert!(
        small.met && small.within_hard_limit == Some(true),
        "{small:?}"
    );
    assert!(small.cutoff_step >= big.cutoff_step);
}

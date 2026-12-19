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

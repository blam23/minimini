//! Deterministic synthetic agent sessions for tests and benchmarks.
//! Mimics a coding-agent loop: file reads (some repeated), shell commands
//! with ANSI-coloured, progress-bar and error-laden output, edits.

use serde_json::{Value, json};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Dialect {
    OpenAi,
    Pi,
}

struct Lcg(u64);

impl Lcg {
    fn next(&mut self) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        self.0 >> 33
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n.max(1)
    }
}

fn file_body(rng: &mut Lcg, path: &str, lines: usize) -> String {
    let mut s = String::with_capacity(lines * 40);
    for i in 0..lines {
        match rng.below(6) {
            0 => s.push_str(&format!(
                "// {path} helper {i}: keeps state for the parser\n"
            )),
            1 => s.push_str(&format!(
                "pub fn handle_{i}(input: &str) -> Result<usize, Error> {{\n"
            )),
            2 => s.push_str(&format!(
                "    let value_{i} = input.len() * {};\n",
                rng.below(1000)
            )),
            3 => s.push_str("    }\n"),
            4 => s.push_str(&format!(
                "    tracing::debug!(\"step {i} done in {{}}ms\", {});\n",
                rng.below(90)
            )),
            _ => s.push('\n'),
        }
    }
    s
}

fn cargo_output(rng: &mut Lcg, fail: bool) -> String {
    let mut s = String::new();
    for i in 0..rng.below(30) + 10 {
        s.push_str(&format!(
            "\x1b[1m\x1b[32m   Compiling\x1b[0m crate_{i} v0.{}.{}\n",
            rng.below(9),
            rng.below(20)
        ));
    }
    for p in (0..=100).step_by(10) {
        s.push_str(&format!("Building [{:<10}] {p}%\r", "=".repeat(p / 10)));
    }
    s.push('\n');
    for _ in 0..rng.below(5) + 3 {
        s.push_str("warning: unused variable: `x`\n");
    }
    for i in 0..rng.below(40) + 20 {
        s.push_str(&format!("test tests::case_{i} ... ok\n"));
    }
    if fail {
        s.push_str("error[E0308]: mismatched types\n --> src/parser/lexer.rs:142:17\n");
        s.push_str("thread 'tests::roundtrip' panicked at src/parser/mod.rs:88:5\n");
        s.push_str("test result: FAILED. 41 passed; 1 failed\n");
    } else {
        s.push_str("test result: ok. 42 passed; 0 failed\n");
    }
    s
}

/// A session with one task message followed by `steps` assistant steps.
pub fn session(steps: usize, seed: u64, dialect: Dialect) -> Value {
    let mut rng = Lcg(seed ^ 0x9e37_79b9_7f4a_7c15);
    let files = [
        "src/parser/mod.rs",
        "src/parser/lexer.rs",
        "src/engine/run.rs",
        "src/main.rs",
        "Cargo.toml",
    ];
    let mut msgs = vec![
        json!({"role": "system", "content": "You are a coding agent. Use tools to inspect and change the repository."}),
        json!({"role": "user", "content": "The parser roundtrip test fails after the lexer refactor. Find the cause in src/parser and fix it; keep the public API unchanged."}),
    ];
    for step in 0..steps {
        let id = format!("call_{step}");
        let (tool, args, result) = match rng.below(10) {
            0..=3 => {
                let f = files[rng.below(files.len() as u64) as usize];
                let lines = 60 + rng.below(200) as usize;
                let body = file_body(&mut rng, f, lines);
                ("read", json!({"path": f}), body)
            }
            4..=6 => {
                let fail = rng.below(3) != 0;
                (
                    "bash",
                    json!({"command": "cargo test --all"}),
                    cargo_output(&mut rng, fail),
                )
            }
            7 | 8 => {
                let f = files[rng.below(files.len() as u64) as usize];
                let new_text = file_body(&mut rng, f, 30);
                (
                    "edit",
                    json!({"path": f, "old_text": "let value = 1;", "new_text": new_text}),
                    format!("Edited {f}"),
                )
            }
            _ => ("bash", json!({"command": "rg -n \"fn handle\" src"}), {
                let mut s = String::new();
                for i in 0..rng.below(80) + 5 {
                    s.push_str(&format!(
                        "src/parser/mod.rs:{}:pub fn handle_{i}(input: &str)\n",
                        i * 7 + 3
                    ));
                }
                s
            }),
        };
        let thought =
            format!("Step {step}: I should run {tool} to learn more about the failing roundtrip.");
        match dialect {
            Dialect::OpenAi => {
                msgs.push(json!({
                    "role": "assistant",
                    "content": if step % 4 == 0 { Value::String(format!("Checking with {tool}.")) } else { Value::Null },
                    "reasoning_content": thought,
                    "tool_calls": [{"id": id, "type": "function", "function": {"name": tool, "arguments": args.to_string()}}]
                }));
                msgs.push(json!({"role": "tool", "tool_call_id": id, "content": result}));
            }
            Dialect::Pi => {
                msgs.push(json!({
                    "role": "assistant",
                    "content": [
                        {"type": "thinking", "thinking": thought},
                        {"type": "toolCall", "id": id, "name": tool, "arguments": args}
                    ],
                    "api": "openai-completions", "provider": "llama.cpp", "model": "local",
                    "usage": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 0,
                              "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0}},
                    "stopReason": "toolUse", "timestamp": 1_700_000_000_000u64 + step as u64
                }));
                msgs.push(json!({
                    "role": "toolResult", "toolCallId": id, "toolName": tool,
                    "content": [{"type": "text", "text": result}],
                    "isError": false, "timestamp": 1_700_000_000_500u64 + step as u64
                }));
            }
        }
        if step > 0 && step % 25 == 0 {
            msgs.push(json!({"role": "user", "content": format!("Progress check {step}: also make sure `cargo clippy` stays clean.")}));
        }
    }
    if dialect == Dialect::Pi {
        // Pi's context hook excludes system messages.
        msgs.remove(0);
    }
    Value::Array(msgs)
}

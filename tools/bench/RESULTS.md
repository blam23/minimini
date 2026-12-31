# Measurements, 31 December 2026

Correctness is covered by the test suites. These are measurements, taken on one
Windows 11 machine at revision `ece847b` plus the changes described.

**No live model has been run yet.** "Retained" means that the text answering a
question is still in the prompt, not that a model used it. Prompt-cache figures
are byte-prefix estimates.

## Retention (`node tools/bench.mjs`)

Ten synthetic histories, 16 questions, 16k window, seed 1. "Before" is
`ece847b`, measured before any retention rule changed.

| Variant | Before | After | Tokens saved | Unchanged prefix |
|---|---|---|---|---|
| none | 16/16 | 16/16 | 0% (over the limit on 110 of 290 turns) | 1.00 |
| stable | 6/16 | 6/16 | 70% | 0.92 |
| budget | 9/16 | 9/16 | 76% | 0.37 |
| stable + `file_state` | | 9/16 | 69% | 0.92 |
| budget + `file_state` | | 11/16 | 76% | 0.36 |

`file_state` gained 2 or 3 answers in each mode on seeds 1 to 6, and 2 or 3 at
a 24k window. It lost none in total on any of them. It stays off by default:
the fixtures were written alongside the feature, and nothing shows yet that
models do better with it. To decide, run the live comparison on a Qwen and a
Gemma profile:

```sh
node tools/bench.mjs --base http://127.0.0.1:8080/v1 --repeat 5 \
  --config profiles/qwen4-unsloth.toml --backend "llama.cpp <version>, <GPU>" --out qwen.json
```

Still lost with every variant: results of one-off reads and commands that were
never edited or failed, and (stable mode) plans the assistant wrote in a reply.

## Note index

Core time of `compact --ratio 0.3`, median of 5, byte-identical output:

| Commands | Linear lookup | Map |
|---|---|---|
| 20,000 repeated | 243 ms | 227 ms |
| 500 distinct | 5.8 ms | 5.3 ms |
| 5,000 distinct | 107 ms | 50 ms |
| 20,000 distinct | 957 ms | 235 ms |

## Is a persistent worker worth it? No.

`node tools/latency.mjs` and the `phases` example, median/p95 in ms, for a call
that reuses its boundaries (the usual case):

| Steps | Input | Process start | Host serialise | Whole call | Parse | Count | Stages | Peak memory |
|---|---|---|---|---|---|---|---|---|
| 50 | 0.2 MB | 17/20 | 0.6/0.7 | 23/26 | 0.7/1.0 | 0.1/0.4 | 1.2/1.7 | |
| 200 | 0.9 MB | 17/20 | 1.9/2.4 | 32/41 | 3.0/5.0 | 0.8/2.0 | 6.2/9.3 | 8 MB |
| 800 | 3.5 MB | 18/20 | 5.7/8.4 | 71/77 | 10/12 | 3.9/5.7 | 25/32 | 16 MB |
| 2000 | 8.9 MB | 18/20 | 14/18 | 149/178 | 26/33 | 9.4/14 | 66/86 | 31 MB |

Transfer was not measured separately; it is part of the whole call. Moving the
boundaries costs up to 190 ms in the stages at 2,000 steps, but that also makes
the server process the prompt again, which takes seconds. A worker could save
about 20 ms per request in ordinary sessions, which does not justify session
state, invalidation and restart handling. No worker was built.

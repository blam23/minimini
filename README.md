<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/wordmark-dark.svg">
    <img alt="minimini: fast, LLM-free context compaction" src="assets/wordmark-light.svg" width="560">
  </picture>
</p>

# minimini

Fast, LLM-free compaction of agent conversation histories, aimed at local
LLMs. Input is an OpenAI-compatible message list (or Pi `AgentMessage[]`);
output is the same format, shrunk to a token target.

## Usage

```sh
cargo build --release
minimini compact --target 24000 < request.json > compacted.json
minimini compact --ratio 0.4 --mode budget -i session.jsonl -o out.jsonl --report -
minimini count -i request.json          # token estimates by kind
minimini default-config > my.toml       # every knob, with defaults
minimini synth --steps 500 > s.json     # synthetic session for testing
```

Input shapes: a JSON array of messages, a request object with `messages`
(other fields pass through untouched), or JSONL. Unedited messages are
copied byte-for-byte.

Pi: see [`integrations/pi/minimini.ts`](integrations/pi/minimini.ts).

## How it works

A ladder of reductions, least lossy first. Each step works oldest-first and
stops as soon as the goal is met:

| Stage | What | Evidence |
|---|---|---|
| `normalize` | strip ANSI, resolve `\r` progress bars, collapse repeated lines | lossless |
| `dedup` | stub results superseded by an identical later call, or identical repeats | TraceLite (41.75% of observations overlap), AgentDiet |
| `thinking` | drop old reasoning blocks | Anthropic `clear_thinking` keeps 1 |
| `mask` | old tool results → stub with size, first error, paths/codes | JetBrains "Complexity Trap" (≈-50% cost, same solve rate), SWE-agent |
| `truncate` | huge results → head + tail + error lines | Codex CLI head/tail split |
| `drop_oldest` | remove whole old steps | OpenHands amortized forgetting |

User and system messages are never edited. A tool call never loses its
result. A deterministic note (files read/modified, commands run, error
count) is attached at the compaction boundary. Artifact tracking is what LLM
summaries lose most often (Factory.ai evaluation).

### Modes

- `budget`: minimal edits, oldest first.
- `stable` (default): the compacted prefix is byte-identical across calls,
  so llama.cpp/LM Studio prefix caches stay warm.
  - Two boundaries are used: a cutoff (mask before it) and a drop step
    (remove whole steps before it).
  - Each call reports both. Pass them back with `--prev-cutoff` /
    `--prev-drop`; they are reused while they fit.
  - When they must move, they move to a low-water mark so they hold for a
    while.

### Tokens

The default counter is a single-pass heuristic. On synthetic sessions it
lands within 0.3% of the Qwen2.5 tokenizer in aggregate (±20% per prose
message) and runs about 50× faster than exact tokenization.

For exact counts or calibration, build with `--features hf`, then use
`--tokenizer tokenizer.json` or `minimini calibrate`.

## Layout

- `crates/minimini-core`: IR, formats, stages, engine. No I/O.
- `crates/minimini-cli`: the `minimini` binary.
- `integrations/pi`: the Pi extension and a mock-Pi test harness.
- `profiles/`: TOML presets.

To add a stage, implement `stages::Stage` and register it in
`stages::build` and `config::StageConfig`.

On Windows, build from PowerShell or cmd. Git Bash's `link.exe` shadows the
MSVC linker.

## License

MIT. See [LICENSE](LICENSE).

# Changelog

## Unreleased

The integrations now pass `--hard-limit`, so they need a `minimini` binary from
this version.

- Budget mode: the note no longer pushes a result over the target. It is shortened or left out instead.
- Budget mode ignores `--hold`, which could report an unmet target as met.
- `--hard-limit`, for the most message tokens a request may hold.
- Reports add `target`, `ceiling`, `target_met`, `protected_tokens`, `miss_reason`, `note_tokens`, `uncounted_parts`, `recovered`, `hard_limit` and `within_hard_limit`.
- Pi and LM Studio: an unmet budget is retried once in budget mode, then reported. Pi's own compaction may run again until a request fits; LM Studio stops before inference if the request is over the model's context length.
- Pi and LM Studio: room is reserved for images, and invalid settings are named in a warning. Pi's tool schemas are measured where possible.
- LM Studio: boundaries are kept until the trigger, so the prompt cache is rewritten less often.
- Notes on histories with thousands of distinct commands are built about four times faster.
- Experimental: `file_state` in the `mask` stage keeps results by file state instead of age. Off by default.
- `tools/bench.mjs` measures what survives compaction; `tools/latency.mjs` measures the cost per call.

## v0.1.0

First release.

- `minimini` command-line binaries for Windows x64, Linux x64 and arm64, and macOS (Apple Silicon and Intel), built with exact token counting (`--tokenizer`).
- [`minimini-core`](https://crates.io/crates/minimini-core), the library behind it, on crates.io.
- Deterministic, cache-aware compaction of OpenAI-compatible chat and Pi `AgentMessage[]` histories.
- A Pi extension and an experimental LM Studio plugin, in the repository.

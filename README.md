<p align="center">
  <img alt="minimini: fast, LLM-free context compaction" src="assets/wordmark-dark-path.svg#gh-dark-mode-only" width="380">
  <img alt="minimini: fast, LLM-free context compaction" src="assets/wordmark-light-path.svg#gh-light-mode-only" width="380">
</p>

# minimini

[![crates.io](https://img.shields.io/crates/v/minimini-core?label=minimini-core)](https://crates.io/crates/minimini-core)
[![GitHub release](https://img.shields.io/github/v/release/blam23/minimini)](https://github.com/blam23/minimini/releases/latest)

Fast, LLM-free compaction of agent conversation histories, aimed at local
LLMs. It is meant to be called by agent harnesses: give it a message list
and a token target, and it returns the same format, shrunk to fit.

- **No model calls.** Deterministic rules run in milliseconds, so the GPU
  stays with your local model.
- **Formats:** OpenAI-compatible chat (llama.cpp, Ollama, LM Studio, vLLM)
  and [Pi](https://pi.dev) `AgentMessage[]`. Unedited messages are copied
  byte-for-byte.
- **Cache-aware:** the default mode keeps the compacted prefix identical
  between calls, so llama.cpp prefix caches stay warm.

> Status: early. Tested on synthetic sessions and real Pi sessions with local
> Qwen4 and Gemma 4 models. The LM Studio plugin is experimental. Expect
> rough edges.

## Install

**Binaries:** [GitHub Releases](https://github.com/blam23/minimini/releases/latest)
has archives for Windows x64 (`.zip`), and Linux x64 and arm64 (glibc 2.35 or
later) and macOS Apple Silicon and Intel (`.tar.gz`). Each holds the `minimini`
binary, built with `--features hf`, and the profiles. Check a download against
`SHA256SUMS`, or with `gh attestation verify <file> --repo blam23/minimini`.

**Library:** [`minimini-core` on crates.io](https://crates.io/crates/minimini-core).

```sh
cargo add minimini-core
```

The Pi extension and LM Studio plugin live in this repository. To run them with
a downloaded binary, set `MINIMINI_BIN` to its path.

**From source:** `cargo build --release` puts the binary in `target/release/`.

## Usage

```sh
minimini compact --target 24000 < request.json > compacted.json
minimini compact --ratio 0.4 --mode budget -i session.jsonl -o out.jsonl --report -
minimini count -i request.json          # token estimates by kind
minimini default-config > my.toml       # every knob, with defaults
minimini synth --steps 500 > s.json     # synthetic session for testing
```

Input can be a JSON array of messages, a request object with `messages`
(other fields pass through untouched), or JSONL. `--report -` prints a JSON
report to stderr: tokens before and after, the boundaries chosen, per-stage
savings and timing. `met` says whether the result is within its `ceiling`;
if not, `miss_reason` is `protected_content` (what may never be removed is
already too big, see `protected_tokens`) or `stages_exhausted`.

### With Pi

[`integrations/pi/minimini.ts`](integrations/pi/minimini.ts) hooks Pi's
per-request `context` event. Pi's saved session is never changed, only what
is sent to the model.

1. `cargo build --release`
2. Put a one-line shim in `~/.pi/agent/extensions/minimini.ts`:
   ```ts
   export { default } from "/path/to/minimini/integrations/pi/minimini.ts";
   ```
3. Optionally copy
   [`minimini.local.example.json`](integrations/pi/minimini.local.example.json)
   to `minimini.local.json` next to the extension (gitignored) to choose a
   profile and thresholds. `MINIMINI_*` environment variables override it.
4. To use a different profile per model, add a `profiles` list to
   `minimini.local.json`. The first entry whose `match` (a case-insensitive
   regex tested against `provider/id`) fits the active model wins, and its
   `config`, `trigger`, `target` and `capChars` replace the top-level ones.
   Switching models in Pi (`/model`) takes effect on the next request and
   forgets the old model's compaction boundaries. With `debug` on, Pi shows
   which profile was picked. `node integrations/pi/test-profiles.mjs` tests
   this.
5. Pi has its own auto-compaction: past `window - 16384` tokens it asks the
   model to summarize the whole history (slow, lossy, and it rewrites the
   prompt cache). That point is usually just where minimini's trigger is, and
   Pi checks first, so minimini never runs. By default the extension cancels
   that threshold compaction while it manages the model (setting `takeover`,
   `MINIMINI_TAKEOVER=0` to turn off). Manual `/compact` and overflow recovery
   still work. This was found on a real Qwen4 session: a 36 s pause and a
   fully re-processed prompt at 66k tokens, with no minimini compaction.

6. If a result is still over its budget, the extension retries once in budget
   mode. If that misses too, it warns with the count and lets Pi's own
   compaction run until a request fits.

| Setting | Environment | Default | |
|---|---|---|---|
| `trigger` | `MINIMINI_TRIGGER` | 0.6 | fraction of the window, in (0, 1] |
| `target` | `MINIMINI_TARGET` | 0.45 | fraction of the window, at most `trigger` |
| `hold` | `MINIMINI_HOLD` | 1 | keep boundaries until the trigger |
| `takeover` | `MINIMINI_TAKEOVER` | 1 | cancel Pi's threshold compaction |
| `capChars` | `MINIMINI_CAP_CHARS` | 0 (off) | run for a single result this long |
| `timeout` | `MINIMINI_TIMEOUT` | 5000 | ms per run |
| `toolsAllowance` | `MINIMINI_TOOLS_ALLOWANCE` | measured, else 2000 | tokens reserved for tool schemas |
| `imageTokens` | `MINIMINI_IMAGE_TOKENS` | 1200 | tokens reserved per image |
| `config`, `bin`, `debug` | `MINIMINI_CONFIG`, `_BIN`, `_DEBUG` | | profile, binary, notices |

A bad value is replaced by its default, with a warning that names the setting
and the profile it came from.

This also works with `unsloth start pi`, which links `~/.pi/agent/extensions`
into its own agent directory.

### With LM Studio (experimental)

[`integrations/lmstudio`](integrations/lmstudio) is a plugin that compacts a
chat's history before each request. Experimental: checked by hand in LM Studio
0.4.31 (it loads, can be toggled per chat, compacts a chat, and runs tool calls),
with long sessions still untested. See its README.

### With llama.cpp directly

[`tools/serve-gemma4.ps1`](tools/serve-gemma4.ps1) serves the Gemma 4 12B QAT
GGUF (the file LM Studio downloaded) with `llama-server`
(`winget install ggml.llamacpp`), on `127.0.0.1:8080`, in router mode (a
preset file). Pi's llama.cpp extension only understands router mode; against
a plain `llama-server -m` it cannot refresh its model list, keeps a stale
4096-token context, and then sends `max_tokens=1`, which shows up as
"Response was truncated before completion". On an RTX 3080 Ti the
winget Vulkan build generates about 82 tok/s, faster than the CUDA build
bundled with LM Studio (about 64). The default context is 64k, which fits a
12 GB card (about 8.5 GiB for the model and cache). Gemma uses sliding-window
attention, and llama.cpp re-processes most of the prompt after an edit to
earlier history, so the tuned profile
[`profiles/gemma4-llamacpp.toml`](profiles/gemma4-llamacpp.toml) is meant to
be used with a `profiles` entry of trigger 0.85 / target 0.40 (see the
[Pi section](#with-pi)): compaction moves rarely, and each move is a single
re-process. `--swa-full` would avoid it but did not fit in 12 GB.

### Tune a profile for your own model

`tools/tune.mjs` measures your model and writes a profile. It works with any
OpenAI-compatible endpoint (LM Studio, llama.cpp, Ollama, vLLM) and
needs only Node 22+ and a built binary.

```sh
node tools/tune.mjs --base http://127.0.0.1:1234/v1 --name my-model
node tools/tune.mjs --base ... --name my-model --tools request-tools.json
```

1. **Calibrate** (measured): sends synthetic sessions with `max_tokens=1` and
   fits `tokens.scale` and `message_overhead` to the server's own
   `usage.prompt_tokens`.
2. **Cache probe** (measured): times prompt edits at 5%, 50% and 95% of the
   prompt. A flexible cache recomputes only what follows the edit; a rigid one
   (hybrid/recurrent models) recomputes nearly everything, so `low_water` is
   set low to compact rarely.
3. **Tool names** (your local model, validated): given the harness's `tools`
   array, the model sorts tools into read / write / shell and names their
   path and command arguments. Claims about tools or arguments that do not
   exist in the real schema are discarded.

The result is checked with the real parser before it is written to
`profiles/<name>.toml`. Probe timing is wall-clock, so close other GPU work
first; a profile's header records the numbers it was based on.

### Check settings on your own sessions

`tools/replay.mjs` runs recorded Pi sessions
(`~/.pi/agent/sessions/<project>/*.jsonl`) through the real extension under any
window, trigger, target and profile, and reports what the llama.cpp prompt
cache would have paid: turns where already-cached text had to change, tokens
re-processed because of that, prompt sizes, and re-reads of files that were
already stubbed.

```sh
node tools/replay.mjs session.jsonl --window 65536 --trigger 0.85 --target 0.4 \
  --config profiles/gemma4-llamacpp.toml --cap 12000
```

On two real Gemma 4 sessions (96 turns), the first settings tried re-processed
410k tokens; trigger/target hysteresis (`hold`) cut that to 348k, and a 64k
window with trigger 0.85 / target 0.40 cut it to 99k. The model's own
behaviour is whatever it was when recorded, so this measures the compaction,
not how the model would react to it.

### Check what survives compaction

`tools/bench.mjs` replays synthetic histories with known answers (early
constraints, current file contents, open errors, interrupted work, ...) without
compaction and with each mode, and reports which answers are still in the
prompt, how often the window overflows, tokens saved and how much of the prefix
stays unchanged. Use a binary that supports `--hard-limit`. The replay passes
that limit to each compaction and clears stable boundary hints when branching.
It runs offline, and `--check` compares with the committed baseline in CI.
With `--base URL` it also asks a real model the questions, and
records its answers, tool calls, cache hits and times. Results so far:
[`tools/bench/RESULTS.md`](tools/bench/RESULTS.md).

```sh
node tools/bench.mjs --config profiles/my-model.toml
```

## How it works

A ladder of reductions, least lossy first. Each stage works oldest-first and
stops as soon as the goal is met:

| Stage | What | Evidence |
|---|---|---|
| `normalize` | strip ANSI, resolve `\r` progress bars, collapse repeated lines | lossless |
| `dedup` | stub results superseded by an identical later call, or identical repeats | TraceLite (41.75% of observations overlap), AgentDiet |
| `thinking` | drop old reasoning blocks | Anthropic `clear_thinking` keeps 1 |
| `mask` | old tool results become stubs with size, first error, paths and codes | "The Complexity Trap" (≈50% cheaper, same solve rate), SWE-agent |
| `truncate` | huge results become head + tail + error lines | Codex CLI head/tail split |
| `drop_oldest` | remove whole old steps | OpenHands amortized forgetting |

Stubs and capped results point the model at the saved copy when the tool
kept one (Pi's bash tool ends truncated output with `Full output: <path>`;
see `tools.saved_output_markers`): "read it with offset/limit or grep it, do
not re-run the command". Stubs of large file reads say to read only the part
needed. Without this, a stub that says "re-read the file" can send the model
into a loop of reading the same big file (seen with Gemma 4 in Pi).

To use `cap` with the Pi extension, add `[[stages]] type = "cap"` to the
profile (see `profiles/gemma4-llamacpp.toml`) and set `capChars` (for example
12000) in `minimini.local.json`, so the extension also calls minimini below
the compaction trigger when a single result is that long.

Things that are never lost:

- User and system messages are never edited.
- A tool call never loses its result.
- The latest read of the files being worked on (the 3 most recently
  touched) stays verbatim. Edit tools need exact text, and masking that read
  made real edits fail. Older read stubs tell the model to re-read first.
- The last 6 steps that wrote or edited a file keep their tool call and
  result (`tools.keep_write_steps`). Once an edit is dropped, the model sees
  the user's request and no sign it was done, and does the work again.
- A deterministic note lists files read and modified, commands run, and how
  many shortened outputs had errors. Artifact tracking is what LLM summaries
  lose most often (Factory.ai's evaluation).

### Modes

- `budget`: minimal edits, oldest first.
- `stable` (default): the compacted prefix is byte-identical between calls.
  - Two boundaries are used: a cutoff (mask before it) and a drop step
    (remove whole steps before it).
  - Each call reports both. Pass them back with `--prev-cutoff` /
    `--prev-drop`; they are reused while they fit.
  - When they must move, they jump to a low-water mark so they hold for a
    while.
  - `--hold N` (tokens, above `--target`) adds hysteresis: the previous
    boundaries are kept while the result fits `N`, and a move lands at the
    target. Without it every call above the target moves them again, and the
    server's prompt cache is rewritten. The Pi extension passes the trigger
    level as `N` (setting `hold`, on by default). Budget mode ignores it.
  - `--hard-limit N` is the most message tokens a request may hold: the window
    less the system prompt, tools, images and reply. It needs
    `target <= hold <= hard limit`. Above it, fitting matters more than the
    cache: the prefix is given up if a fresh budget rendering is smaller. For
    example, a 64k window might use 26k, 48k and 56k. Counts are estimates, so
    staying within it does not guarantee that the server accepts the request.

`file_state = true` in the `mask` stage (experimental, off by default) decides
what to keep verbatim by what the history says about files and failures, not by
age: contents of the files being changed first, then failures that nothing has
fixed yet, then other current files.

**Hybrid and recurrent models** (Qwen3-Next/Qwen4-style, Mamba hybrids):
llama.cpp can only resume these from context checkpoints. Any change to
earlier history then recomputes almost the whole prompt, wherever the change
is. Compact rarely and deeply: use low `low_water` values, as in
[`profiles/qwen4-unsloth.toml`](profiles/qwen4-unsloth.toml).

### Tokens

minimini counts the messages it is given, plus the profile's
`message_overhead` for each. It does not count tool schemas, a system prompt
sent separately, or images (`uncounted_parts` in the report): the caller takes
those off the window, once. Both integrations do.

The default counter is a single-pass heuristic, calibrated with a scale and
a per-message overhead in the profile. Against real server counts from a Qwen
session, the calibrated estimate had a median per-request error of 1.9%. It
runs about 50× faster than exact tokenization.

For exact counts or calibration, build with `--features hf`, then use
`--tokenizer tokenizer.json` or `minimini calibrate`.

### Performance

Measured on synthetic sessions:

- **Throughput:** about 100–200 MB/s single-threaded.
- **In Pi:** a typical session takes about 5–15 ms per call, plus process
  start-up (about 7 ms on Windows).
- **Memory:** peak is about 3× the input size.

## Layout

- `crates/minimini-core`: IR, formats, stages, engine. No I/O.
- `crates/minimini-cli`: the `minimini` binary.
- `integrations/pi`: the Pi extension and a mock-Pi test harness (Node 22.6+).
- `integrations/lmstudio`: the LM Studio plugin (experimental).
- `tools/`: `tune.mjs` (measure a model, write a profile), `replay.mjs` (replay Pi sessions to compare settings), `bench.mjs` (what survives compaction), `latency.mjs` (cost per call), `serve-gemma4.ps1` (serve Gemma 4 with llama.cpp).
- `profiles/`: TOML presets.
- `assets/`: logo. `*-path.svg` are the same logos with the text converted to outlines, so they do not depend on an installed font; the README and the site use those. The font-based `logo.svg`, `mark.svg` and `wordmark-*.svg` come from `python assets/make_logo.py`.
- `docs/`: the GitHub Pages site; deployed by `.github/workflows/pages.yml`.

## Releases

One version, one `vX.Y.Z` tag, one release: the binaries on GitHub and
`minimini-core` on crates.io.

1. Note changes under `## Unreleased` in [`CHANGELOG.md`](CHANGELOG.md).
2. `node scripts/bump-version.mjs X.Y.Z`, then commit and merge to `main`.
3. Tag that commit on `main` and push the tag: `git tag vX.Y.Z && git push origin vX.Y.Z`.

[`release.yml`](.github/workflows/release.yml) checks the tag, builds every
platform, creates the GitHub Release with the changelog section as its notes,
and publishes the crate. To finish a failed publish, re-run the failed jobs.
A manual run of the workflow publishes nothing unless `publish` says otherwise.

To add a stage, implement `stages::Stage` and register it in
`stages::build` and `config::StageConfig`.

On Windows, build from PowerShell or cmd. Git Bash's `link.exe` shadows the
MSVC linker.

## References

- Lindenbauer et al., [The Complexity Trap: Simple Observation Masking Is as Efficient as LLM Summarization for Agent Context Management](https://arxiv.org/abs/2508.21433) (2025)
- Yang et al., [SWE-agent: Agent-Computer Interfaces Enable Automated Software Engineering](https://arxiv.org/abs/2405.15793) (2024)
- [AgentDiet: trajectory reduction for coding agents](https://arxiv.org/abs/2509.23586) (2025)
- [TraceLite](https://arxiv.org/abs/2610.28612) and [Evaluating Context Compaction on the Questions That Come Later](https://arxiv.org/abs/2610.27301) (2026 preprints)
- Liu et al., [Lost in the Middle](https://arxiv.org/abs/2307.03172) (2023)
- Factory.ai, [Evaluating context compression](https://factory.com/news/evaluating-compression)
- Anthropic, [context editing](https://platform.claude.com/docs/en/build-with-claude/context-editing) and [effective context engineering for AI agents](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)
- OpenHands, [context condensation](https://openhands.dev/blog/openhands-context-condensensation-for-more-efficient-ai-agents)

## License

MIT. See [LICENSE](LICENSE).

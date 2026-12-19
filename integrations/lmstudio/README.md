# minimini for LM Studio (experimental)

A prediction-loop plugin for LM Studio: when it is enabled for a chat, it
compacts the history with `minimini` before every request, then runs the
model (and its tools) as usual. The saved conversation is never changed,
only what the model sees.

**Status: experimental.** The history conversion is tested offline against
the real `minimini` binary, the plugin typechecks against `@lmstudio/sdk`
1.4.0, and `lms dev` builds it and registers the prediction-loop handler. It
has **not been run in a real chat** yet, so treat everything below the
conversion layer (streaming, tool confirmation, how the plugin is enabled in
the app) as unverified.

## How it works

1. `ctl.pullHistory()` gives the whole chat. Each message is converted to an
   OpenAI-style message tagged with `_mm` (its index).
2. `minimini compact --mode stable` runs with the previous cutoff/drop
   boundaries for that conversation, so the compacted prefix stays
   byte-identical between turns and llama.cpp's prefix cache stays warm.
3. minimini keeps unknown fields, so `_mm` comes back on every surviving
   message. Unedited messages are reused as-is; edited ones (masked tool
   results, shortened arguments) are rebuilt from plain data.
4. The compacted chat goes to `model.act(...)` with the chat's tools.
   Tool calls are confirmed through `requestConfirmToolCall`, so LM Studio's
   normal confirmation settings still apply.

Anything unmappable (a user message that changed, a tag that is missing, a
timeout, a crash) falls back to sending the full history, with a red status
line in the chat. The plugin never blocks a reply.

Compaction happens once per user turn. Messages added during a tool loop in
that same turn are not compacted until the next turn.

## Install (development)

```sh
cargo build --release              # from the repo root
cd integrations/lmstudio
npm install
lms dev                            # keep running; or `lms dev --install`
```

Then enable **minimini-compaction** for a chat and set **Profile (TOML)** in
the plugin settings, for example `profiles/gemma4-lmstudio.toml`. Settings:
enable switch, profile, binary path, trigger and target percent of the
context window, a fallback window size, and a status line toggle.

## Tests

```sh
node integrations/lmstudio/test/core.test.mts      # needs target/release/minimini
npx tsc --noEmit -p integrations/lmstudio          # typecheck against the SDK
```

The offline test round-trips a synthetic session through the real binary and
checks that tool calls keep their results, the first and last messages are
untouched, the prefix is stable as the history grows, and unmappable output is
rejected.

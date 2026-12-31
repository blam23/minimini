# minimini for LM Studio (experimental)

A prediction-loop plugin for LM Studio: when it is enabled for a chat, it
compacts the history with `minimini` before every request, then runs the
model (and its tools) as usual. The saved conversation is never changed,
only what the model sees.

**Status: experimental.** The history conversion is tested offline against
the real `minimini` binary, and the plugin typechecks against
`@lmstudio/sdk` 1.4.0.

Verified by hand in LM Studio 0.4.31 with Gemma 4: `lms dev` builds and
registers it, it shows up as a toggle next to Think and Vision in the chat
input, a chat runs through it, and a compaction happened and was reported in
the chat (`minimini: 4.8k → 2.0k tokens (cutoff 5, drop 5, …)`).

Tool calls also work (LM Studio's JS sandbox: request block, confirmation, run,
result, answer), with confirmation shown in the app or auto-allowed in its
"allow all" mode.

**Not verified yet:** masking real tool results after a compaction, long
sessions, and cache behaviour after a compaction.

## How it works

1. `ctl.pullHistory()` gives the whole chat. Each message is converted to an
   OpenAI-style message tagged with `_mm` (its index).
   LM Studio hands an assistant message over as one text (the reasoning, a
   synthetic `__LM_STUDIO_INTERNAL_LSEP_SYNTHETIC_REASONING_END_…__` separator,
   then the answer), so the plugin splits it: minimini can then remove old
   reasoning on its own and keep the replies.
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
line in the chat.

If the result is still over the trigger, the plugin retries once in budget
mode, and shows a red status line if that misses too. The request is sent
anyway, unless its estimated size is over the context length the model
reports: then the plugin stops with an error before inference.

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
the plugin settings, for example `profiles/gemma4-lmstudio.toml`. Left empty,
the plugin uses `profiles/lmstudio-chat.toml` from the repo (found like the
binary), which lands close to the goal so whole replies are dropped only when
removing old reasoning is not enough. Settings:
enable switch, profile, binary path, trigger and target percent of the
context window, a fallback window size, tokens to reserve per message with files
(not counted otherwise), and a status line toggle.

## Dependency patch

`package.json` overrides `zod` to `^4.6.6` to resolve Dependabot alert #1
(`GHSA-mrhx-c7xc-m3w5` / `CVE-2023-54404`). Because `@lmstudio/sdk` still
requires Zod 3 APIs (including `2.1.0`), `postinstall` runs
`patches/apply.mjs` to apply `patches/@lmstudio+sdk+1.4.0.patch`, which
redirects the SDK's `zod` imports in `dist/index.{cjs,d.ts,mjs}` to `zod/v3`.

This patch, `patches/apply.mjs`, `postinstall`, and `overrides.zod` can all be
removed once `@lmstudio/sdk` supports Zod `>= 4.6.6` natively (or imports from
`zod/v3` itself).

## Tests

```sh
node integrations/lmstudio/test/core.test.mts      # needs target/release/minimini
npx tsc --noEmit -p integrations/lmstudio          # typecheck against the SDK
```

The offline test round-trips a synthetic session through the real binary and
checks that tool calls keep their results, the first and last messages are
untouched, the prefix is stable as the history grows, and unmappable output is
rejected.

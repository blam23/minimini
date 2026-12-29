# minimini-core

Fast, LLM-free compaction of agent conversation histories, aimed at local LLMs.

This is the library crate behind [`minimini`](https://github.com/blam23/minimini).
It has no I/O: give it a message list (OpenAI-compatible chat JSON or Pi
`AgentMessage[]`, as an array, request object, or JSONL) and a token target,
and it returns the same format shrunk to fit.

- **No model calls.** Deterministic rules run in milliseconds.
- **Unedited messages are copied byte-for-byte.**
- **Cache-aware.** The default `stable` mode keeps the compacted prefix
  identical between calls so prefix caches (e.g. llama.cpp) stay warm.

Command-line binaries are on
[GitHub Releases](https://github.com/blam23/minimini/releases).

## Example

```rust,no_run
use minimini_core::{compact_json, Compactor, Config, Request, Target};

let compactor = Compactor::new(Config::default());
let input = std::fs::read_to_string("request.json").unwrap();
let req = Request {
    target: Target::Tokens(24_000),
    prev_cutoff: None,
    prev_drop: None,
    hold: None,
};
let (output, report) = compact_json(&input, &compactor, &req).unwrap();
```

## Features

- `hf`: optional exact token counts from a local Hugging Face `tokenizer.json`
  via the `tokenizers` crate.

## License

MIT

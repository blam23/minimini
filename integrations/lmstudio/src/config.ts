import { createConfigSchematics } from "@lmstudio/sdk";

export const configSchematics = createConfigSchematics()
	.field(
		"enabled",
		"boolean",
		{ displayName: "Compact context", subtitle: "Shrink old tool output before each request. Chat history is never changed." },
		true,
	)
	.field(
		"profile",
		"string",
		{
			displayName: "Profile (TOML)",
			subtitle: "Path to a minimini profile, e.g. profiles/gemma4-lmstudio.toml. Empty = profiles/lmstudio-chat.toml from the repo if found, else built-in defaults.",
			placeholder: "path/to/minimini/profiles/gemma4-lmstudio.toml",
		},
		"",
	)
	.field(
		"binary",
		"string",
		{ displayName: "minimini binary", subtitle: "Empty = auto-detect (MINIMINI_BIN, repo build, or PATH).", placeholder: "minimini" },
		"",
	)
	.field(
		"triggerPercent",
		"numeric",
		{ displayName: "Start compacting at (% of context)", int: true, min: 10, max: 95, slider: { min: 10, max: 95, step: 5 } },
		60,
	)
	.field(
		"targetPercent",
		"numeric",
		{ displayName: "Compact down to (% of context)", int: true, min: 10, max: 90, slider: { min: 10, max: 90, step: 5 } },
		45,
	)
	.field(
		"fallbackWindow",
		"numeric",
		{
			displayName: "Context window if unknown (tokens)",
			subtitle: "Only used when the selected model does not report its context length.",
			int: true,
			min: 1024,
		},
		16384,
	)
	.field(
		"imageTokens",
		"numeric",
		{
			displayName: "Tokens to reserve per image",
			subtitle: "The compactor estimates image cost using this allowance. Actual cost depends on the model.",
			int: true,
			min: 0,
		},
		1200,
	)
	.field("debug", "boolean", { displayName: "Show compaction status in chat" }, true)
	.build();

// Drives integrations/pi/minimini.ts with a mock Pi ExtensionAPI, replaying a
// synthetic Pi session as it grows one step at a time.
//
//   node integrations/pi/test-harness.mjs [steps]   (uses target/release/minimini if built)
//
// Checks: every call returns a valid message list, tool calls stay paired,
// and the compacted prefix is byte-stable between calls that keep the same
// cutoff.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const built = fileURLToPath(new URL(`../../target/release/minimini${process.platform === "win32" ? ".exe" : ""}`, import.meta.url));
const BIN = process.env.MINIMINI_BIN || (existsSync(built) ? built : "minimini");
// Pin the harness's own settings (env beats minimini.local.json).
Object.assign(process.env, {
	MINIMINI_BIN: BIN,
	MINIMINI_CONFIG: fileURLToPath(new URL("../../profiles/default.toml", import.meta.url)),
	MINIMINI_TRIGGER: "0.6",
	MINIMINI_TARGET: "0.45",
	MINIMINI_DEBUG: "1",
});
const { default: ext } = await import("./minimini.ts");
const steps = Number(process.argv[2] ?? 300);
const WINDOW = 32768;

const all = JSON.parse(execFileSync(BIN, ["synth", "--steps", String(steps), "--seed", "3", "--pi"], { maxBuffer: 1 << 30 }));

const handlers = {};
const pi = { on: (ev, h) => ((handlers[ev] ??= []).push(h), () => {}) };
ext(pi);

const notes = [];
const ctx = (tokens) => ({
	model: { contextWindow: WINDOW },
	getContextUsage: () => ({ tokens, contextWindow: WINDOW, percent: (100 * tokens) / WINDOW }),
	getSystemPrompt: () => "You are a coding agent.".repeat(50),
	ui: { notify: (m, level) => notes.push(`${level}: ${m}`) },
	signal: undefined,
});

function paired(msgs) {
	const calls = [];
	const results = [];
	for (const m of msgs) {
		if (Array.isArray(m.content)) for (const p of m.content) if (p.type === "toolCall") calls.push(p.id);
		if (m.role === "toolResult") results.push(m.toolCallId);
	}
	assert.deepEqual(calls, results);
}

// Characters the model actually sees (Pi metadata such as usage/timestamps
// is not sent).
function modelChars(msgs) {
	let n = 0;
	for (const m of msgs) {
		if (typeof m.content === "string") n += m.content.length;
		else if (Array.isArray(m.content))
			for (const p of m.content) n += (p.text ?? p.thinking ?? "").length + (p.arguments ? JSON.stringify(p.arguments).length : 0);
	}
	return n;
}

let prev;
let calls = 0, spawned = 0, stableChecks = 0, moves = 0, totalMs = 0;
for (let len = 2; len <= all.length; len++) {
	if (all[len - 1].role !== "toolResult") continue;
	const messages = all.slice(0, len);
	const approxTokens = modelChars(messages) / 3;
	const t0 = performance.now();
	const res = await handlers.context[0]({ type: "context", messages: structuredClone(messages) }, ctx(approxTokens));
	totalMs += performance.now() - t0;
	calls++;
	if (!res) continue; // below trigger: no spawn
	spawned++;
	paired(res.messages);
	const sizeAfter = modelChars(res.messages) / 3;
	assert.ok(sizeAfter < WINDOW * 0.6, `still too big: ${sizeAfter} (${len} msgs) ${notes.at(-1)}`);
	if (prev) {
		// Messages before the newest 30 must match the previous output
		// whenever no stub/note was introduced there this call.
		const n = Math.min(prev.length, res.messages.length) - 30;
		const same = n > 0 && JSON.stringify(prev.slice(0, n)) === JSON.stringify(res.messages.slice(0, n));
		if (same) stableChecks++;
		else moves++;
	}
	prev = res.messages;
}
// Reload: boundaries are forgotten, and Pi's usage reports the last
// (compacted) request while the raw history is far larger. Must still compact.
for (const h of handlers.session_start ?? []) await h({ type: "session_start" }, {});
{
	const res = await handlers.context[0]({ type: "context", messages: structuredClone(all) }, ctx(1000));
	assert.ok(res, "after reload, a large history must still be compacted");
	assert.ok(modelChars(res.messages) / 3 < WINDOW, "after reload the request must fit the window");
	console.log("reload check: ok");
}
assert.equal(notes.filter((n) => n.startsWith("warning")).length, 0, notes.join("\n"));
console.log(
	`calls ${calls}, compactions ${spawned}, prefix stable ${stableChecks}, prefix moved ${moves}, avg ${(totalMs / calls).toFixed(1)} ms/call`,
);
assert.ok(spawned > 0, "compaction never triggered");
const core = notes.map((n) => Number(/, ([0-9.]+) ms/.exec(n)?.[1])).filter((x) => !Number.isNaN(x));
if (core.length) console.log(`compactor core avg ${(core.reduce((a, b) => a + b, 0) / core.length).toFixed(1)} ms (rest is spawn + JSON)`);
assert.ok(moves < stableChecks, "prefix moved more often than it held");
console.log("ok");

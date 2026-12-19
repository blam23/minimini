// Per-model profile selection in integrations/pi/minimini.ts.
//
//   node integrations/pi/test-profiles.mjs        (uses target/release/minimini if built)
//
// 1. resolveSettings(): precedence (env > matching profile > top-level > default),
//    matching rules, bad input.
// 2. The extension with a mock Pi: the profile follows the model, and switching
//    models forgets the previous model's compaction boundaries.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const root = fileURLToPath(new URL("../../", import.meta.url));
const built = join(root, "target", "release", process.platform === "win32" ? "minimini.exe" : "minimini");
const BIN = process.env.MINIMINI_BIN || (existsSync(built) ? built : "minimini");
const GEMMA = join(root, "profiles", "gemma4-llamacpp.toml");
const QWEN = join(root, "profiles", "qwen4-unsloth.toml");

const local = {
	config: "TOP.toml",
	trigger: 0.6,
	target: 0.45,
	capChars: 0,
	debug: true,
	profiles: [
		{ match: "gemma", name: "gemma4", config: GEMMA, trigger: 0.75, target: 0.6, capChars: 12000 },
		{ match: "qwen|unsloth", config: QWEN },
		{ match: "(", config: "BAD-REGEX.toml" }, // invalid regex: never matches
		{ match: "gemma", config: "SECOND.toml" }, // first match wins
	],
};

// Settings file for the extension (env beats nothing here: pinned below).
const dir = mkdtempSync(join(tmpdir(), "minimini-profiles-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const localPath = join(dir, "minimini.local.json");
writeFileSync(localPath, JSON.stringify(local));
Object.assign(process.env, { MINIMINI_LOCAL: localPath, MINIMINI_BIN: BIN });
for (const k of ["MINIMINI_CONFIG", "MINIMINI_TRIGGER", "MINIMINI_TARGET", "MINIMINI_CAP_CHARS", "MINIMINI_DEBUG", "MINIMINI_TIMEOUT"]) delete process.env[k];

const { default: ext, resolveSettings } = await import("./minimini.ts");

// ---- 1. resolveSettings ------------------------------------------------------
{
	const m = (provider, id) => ({ provider, id });
	const g = resolveSettings(m("llama.cpp", "gemma-4-12b-qat"), local, {});
	assert.equal(g.profile, "gemma4");
	assert.equal(g.settings.config, GEMMA);
	assert.equal(g.settings.trigger, 0.75);
	assert.equal(g.settings.target, 0.6);
	assert.equal(g.settings.capChars, 12000);
	assert.equal(g.settings.debug, true, "unset in the profile: falls back to the top level");

	const q = resolveSettings(m("unsloth", "Qwen4-35B-A3B"), local, {});
	assert.equal(q.profile, "qwen|unsloth", "unnamed profile is shown by its match");
	assert.equal(q.settings.config, QWEN);
	assert.equal(q.settings.trigger, 0.6, "profile without trigger: top-level value");
	assert.equal(q.settings.capChars, 0);

	// Matching is on provider/id, case-insensitive, first entry wins.
	assert.equal(resolveSettings(m("X", "GEMMA-9"), local, {}).settings.config, GEMMA);
	assert.equal(resolveSettings(m("unsloth", "anything"), local, {}).settings.config, QWEN, "matches the provider part");

	// No match, no model, no profiles: top-level settings and defaults.
	const none = resolveSettings(m("openai", "gpt-x"), local, {});
	assert.equal(none.profile, undefined);
	assert.equal(none.settings.config, "TOP.toml");
	assert.equal(resolveSettings(undefined, local, {}).settings.config, "TOP.toml");
	const bare = resolveSettings(m("a", "b"), {}, {});
	assert.deepEqual([bare.settings.trigger, bare.settings.target, bare.settings.timeoutMs, bare.settings.capChars, bare.settings.debug], [0.6, 0.45, 5000, 0, false]);
	assert.equal(bare.settings.config, undefined);

	// Environment variables beat everything.
	const e = resolveSettings(m("llama.cpp", "gemma"), local, { MINIMINI_TRIGGER: "0.9", MINIMINI_CONFIG: "ENV.toml" });
	assert.equal(e.settings.trigger, 0.9);
	assert.equal(e.settings.config, "ENV.toml");
	assert.equal(e.settings.target, 0.6, "other fields still come from the profile");

	// Junk values fall back instead of throwing.
	const junk = resolveSettings(m("a", "gemma"), { profiles: [{ match: "gemma", trigger: "lots", timeout: -3 }], trigger: 0.5 }, {});
	assert.equal(junk.settings.trigger, 0.6, "non-numeric profile value: default, not NaN");
	assert.equal(junk.settings.timeoutMs, 5000);
	assert.doesNotThrow(() => resolveSettings(m("a", "b"), { profiles: "nope" }, {}));
	assert.doesNotThrow(() => resolveSettings(m("a", "b"), { profiles: [null, 3, {}] }, {}));
	console.log("ok  resolveSettings: precedence, matching, bad input");
}

// ---- 2. the extension with a mock Pi ------------------------------------------
{
	const all = JSON.parse(execFileSync(BIN, ["synth", "--steps", "200", "--seed", "5", "--pi"], { maxBuffer: 1 << 30, encoding: "utf8" }));
	const mkInstance = () => {
		const handlers = {};
		const notes = [];
		ext({ on: (ev, h) => ((handlers[ev] ??= []).push(h), () => {}) });
		const ctxFor = (model) => ({
			model: { ...model, contextWindow: 32768 },
			getContextUsage: () => ({ tokens: 0 }),
			getSystemPrompt: () => "You are a coding agent.",
			ui: { notify: (m) => notes.push(m) },
			signal: undefined,
		});
		const call = async (model, messages) => {
			let res;
			for (const h of handlers.context) res = await h({ messages }, ctxFor(model));
			return res?.messages ?? messages;
		};
		return { handlers, notes, call };
	};
	const gemma = { provider: "llama.cpp", id: "gemma-4-12b-qat" };
	const qwen = { provider: "unsloth", id: "Qwen4-35B-A3B" };
	assert.ok(mkInstance().handlers.model_select?.length, "extension must listen to model_select");

	// A grows boundaries under gemma, then the model switches to qwen.
	const A = mkInstance();
	await A.call(gemma, all.slice(0, 120));
	await A.call(gemma, all.slice(0, 130)); // boundaries now set
	assert.ok(A.notes.some((n) => n.includes('profile "gemma4"')), `expected a gemma4 profile notice: ${A.notes.join(" | ")}`);
	const afterSwitch = await A.call(qwen, all.slice(0, 140));
	assert.ok(A.notes.some((n) => n.includes('profile "qwen|unsloth"')), "expected a notice for the qwen profile");

	// B never saw gemma: a first call as qwen. Same input, so same output, if A forgot gemma's boundaries.
	const B = mkInstance();
	const fresh = await B.call(qwen, all.slice(0, 140));
	assert.equal(JSON.stringify(afterSwitch), JSON.stringify(fresh), "switching models must reset the compaction boundaries");
	console.log("ok  extension: profile follows the model; model switch resets boundaries");
}

// ---- 3. Pi's own threshold compaction is cancelled while minimini manages the model
{
	const handlers = {};
	ext({ on: (ev, h) => ((handlers[ev] ??= []).push(h), () => {}) });
	assert.ok(handlers.session_before_compact?.length, "extension must listen to session_before_compact");
	const notes = [];
	const ctx = (model) => ({ model: model && { contextWindow: 32768, ...model }, ui: { notify: (m) => notes.push(m) } });
	const fire = (reason, model) => handlers.session_before_compact[0]({ type: "session_before_compact", reason }, ctx(model));
	const gemma = { provider: "llama.cpp", id: "gemma-4-12b-qat" };

	assert.deepEqual(fire("threshold", gemma), { cancel: true }, "threshold compaction is cancelled");
	assert.ok(notes.some((n) => n.includes("skipped Pi's own threshold compaction")), "debug notice");
	assert.equal(fire("manual", gemma), undefined, "manual /compact is left alone");
	assert.equal(fire("overflow", gemma), undefined, "overflow recovery is left alone");
	assert.equal(fire("threshold", undefined), undefined, "no model/window: minimini is not active, Pi keeps its compaction");
	assert.equal(fire("threshold", { ...gemma, contextWindow: 0 }), undefined, "no context window: Pi keeps its compaction");

	// After a failed run (missing binary) Pi's own compaction is the safety net.
	{
		const h = {};
		ext({ on: (ev, f) => ((h[ev] ??= []).push(f), () => {}) });
		const c = { model: { ...gemma, contextWindow: 32768 }, getContextUsage: () => ({ tokens: 0 }), getSystemPrompt: () => "", ui: { notify: () => {} }, signal: undefined };
		const bigText = "x".repeat(32768 * 3);
		const prev = process.env.MINIMINI_BIN;
		process.env.MINIMINI_BIN = join(tmpdir(), "no-such-minimini-binary");
		try {
			await h.context[0]({ messages: [{ role: "user", content: bigText }] }, c);
		} finally {
			if (prev === undefined) delete process.env.MINIMINI_BIN;
			else process.env.MINIMINI_BIN = prev;
		}
		assert.equal(h.session_before_compact[0]({ reason: "threshold" }, c), undefined, "failed minimini: threshold compaction is not cancelled");
	}

	// A profile can opt out, and the environment can override.
	const { resolveSettings: rs } = await import("./minimini.ts");
	const optOut = { profiles: [{ match: "gemma", takeover: false }] };
	assert.equal(rs(gemma, optOut, {}).settings.takeover, false);
	assert.equal(rs({ provider: "x", id: "qwen" }, optOut, {}).settings.takeover, true, "other models keep the default");
	assert.equal(rs(gemma, {}, { MINIMINI_TAKEOVER: "0" }).settings.takeover, false);
	assert.equal(rs(gemma, optOut, { MINIMINI_TAKEOVER: "1" }).settings.takeover, true, "env beats the profile");
	console.log("ok  Pi's threshold compaction is cancelled; manual and overflow are not");
}

console.log("ok");

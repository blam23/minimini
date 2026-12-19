// Offline test of the LM Studio plugin's conversion logic against the real
// minimini binary. Run: node integrations/lmstudio/test/core.test.mts (Node 22.6+)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type MsgLike, type OaMessage, MappingError, conversationKey, planRebuild, toOpenAI, visibleChars } from "../src/core.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const BIN = join(ROOT, "target", "release", process.platform === "win32" ? "minimini.exe" : "minimini");
assert.ok(existsSync(BIN), `build first: cargo build --release (${BIN})`);

const mm = (args: string[], input?: string) => {
	const r = spawnSync(BIN, args, { input, encoding: "utf8", maxBuffer: 1 << 28 });
	assert.equal(r.status, 0, r.stderr);
	return r;
};

class FakeMsg implements MsgLike {
	role: "assistant" | "system" | "tool" | "user";
	text: string;
	calls: Array<{ id?: string; name: string; arguments?: Record<string, any> }>;
	results: Array<{ content: string; toolCallId?: string; name?: string }>;
	constructor(
		role: "assistant" | "system" | "tool" | "user",
		text = "",
		calls: Array<{ id?: string; name: string; arguments?: Record<string, any> }> = [],
		results: Array<{ content: string; toolCallId?: string; name?: string }> = [],
	) {
		this.role = role;
		this.text = text;
		this.calls = calls;
		this.results = results;
	}
	getRole() { return this.role; }
	getText() { return this.text; }
	getToolCallRequests() { return this.calls; }
	getToolCallResults() { return this.results; }
}

/** OpenAI-style synthetic session -> LM Studio-shaped messages. */
function lmstudioSession(steps: number): FakeMsg[] {
	const raw = JSON.parse(mm(["synth", "--steps", String(steps), "--seed", "7"]).stdout) as any[];
	return raw.map((m) => {
		if (m.role === "tool") return new FakeMsg("tool", "", [], [{ content: m.content, toolCallId: m.tool_call_id, name: "bash" }]);
		const calls = (m.tool_calls ?? []).map((c: any) => ({ id: c.id, name: c.function.name, arguments: JSON.parse(c.function.arguments) }));
		return new FakeMsg(m.role, typeof m.content === "string" ? m.content : "", calls);
	});
}

function compactViaBinary(msgs: FakeMsg[], target: number) {
	const oa = toOpenAI(msgs);
	const r = mm(["compact", "--mode", "stable", "--target", String(target), "--report", "-"], JSON.stringify({ messages: oa }));
	const report = JSON.parse(r.stderr.trim().split("\n").pop()!);
	const compacted = (JSON.parse(r.stdout) as { messages: OaMessage[] }).messages;
	return { oa, compacted, report };
}

// --- 1. large session: compaction maps back cleanly --------------------------
{
	const msgs = lmstudioSession(120);
	const before = visibleChars(msgs);
	const { oa, compacted, report } = compactViaBinary(msgs, 8000);
	assert.ok(report.tokens_after < report.tokens_before, "should have compacted");
	const plans = planRebuild(msgs, oa, compacted);

	assert.ok(plans.length < msgs.length, "some messages dropped");
	const rebuilt = plans.map((p) => ("keep" in p ? msgs[p.keep] : new FakeMsg(p.replace.role, "", [], [])));
	assert.equal(plans.filter((p) => "replace" in p).length > 0, true, "some messages edited");

	// system + first user survive untouched, last message is the final user/last one
	assert.ok("keep" in plans[0] && plans[0].keep === 0);
	const lastPlan = plans[plans.length - 1];
	assert.ok("keep" in lastPlan && lastPlan.keep === msgs.length - 1, "last message kept verbatim");

	// every kept tool result still has its call, in order
	const callIds = new Set<string>();
	plans.forEach((p, n) => {
		const data = "keep" in p ? msgs[p.keep] : null;
		if (data) {
			for (const c of data.getToolCallRequests()) callIds.add(c.id!);
			for (const r of data.getToolCallResults()) assert.ok(callIds.has(r.toolCallId!), `result ${r.toolCallId} lost its call`);
		} else if ("replace" in p) {
			if (p.replace.role === "assistant") {
				for (const part of p.replace.content) if (part.type === "toolCallRequest") callIds.add(part.toolCallRequest.id!);
			} else {
				for (const part of p.replace.content) assert.ok(callIds.has(part.toolCallId!), `edited result ${part.toolCallId} lost its call (plan ${n})`);
			}
		}
	});
	void rebuilt;
	void before;
	console.log(`ok  large session: ${msgs.length} -> ${plans.length} messages, ${report.tokens_before} -> ${report.tokens_after} tokens`);
}

// --- 2. stable boundaries reproduce the same prefix --------------------------
{
	const msgs = lmstudioSession(120);
	const first = compactViaBinary(msgs, 8000);
	const grown = [...msgs, new FakeMsg("assistant", "ok", [{ id: "x1", name: "bash", arguments: { command: "ls" } }]), new FakeMsg("tool", "", [], [{ content: "a\nb", toolCallId: "x1", name: "bash" }]), new FakeMsg("user", "next")];
	const oa = toOpenAI(grown);
	const r = mm(["compact", "--mode", "stable", "--target", "8000", "--report", "-", "--prev-cutoff", String(first.report.cutoff_step), "--prev-drop", String(first.report.drop_step)], JSON.stringify({ messages: oa }));
	const second = (JSON.parse(r.stdout) as { messages: OaMessage[] }).messages;
	const n = Math.min(first.compacted.length, second.length) - 2;
	assert.ok(n > 5);
	for (let i = 0; i < n; i++) assert.equal(JSON.stringify(first.compacted[i]), JSON.stringify(second[i]), `prefix differs at ${i}`);
	console.log(`ok  stable prefix: first ${n} compacted messages byte-identical after the history grew`);
}

// --- 3. multiple results in one LM Studio tool message -------------------------
{
	const msgs = [
		new FakeMsg("system", "sys"),
		new FakeMsg("user", "go"),
		new FakeMsg("assistant", "", [{ id: "a", name: "bash", arguments: { command: "x" } }, { id: "b", name: "bash", arguments: { command: "y" } }]),
		new FakeMsg("tool", "", [], [{ content: "A".repeat(50), toolCallId: "a", name: "bash" }, { content: "B".repeat(50), toolCallId: "b", name: "bash" }]),
		new FakeMsg("user", "done?"),
	];
	const oa = toOpenAI(msgs);
	assert.equal(oa.length, 6, "split tool message into two");
	assert.deepEqual(oa.filter((m) => m.role === "tool").map((m) => m._mmPart), [0, 1]);
	// identity "compaction": nothing edited -> all keeps
	const plans = planRebuild(msgs, oa, oa);
	assert.ok(plans.every((p) => "keep" in p));
	// one part edited -> replace with both parts
	const edited = oa.map((m) => (m._mmPart === 1 ? { ...m, content: "[stub]" } : m));
	const p2 = planRebuild(msgs, oa, edited);
	const rep = p2[3];
	assert.ok("replace" in rep && rep.replace.role === "tool" && rep.replace.content.length === 2 && rep.replace.content[1].content === "[stub]");
	console.log("ok  multi-result tool message round trip");
}

// --- 4. safety: unmappable output is rejected --------------------------------
{
	const msgs = [new FakeMsg("system", "s"), new FakeMsg("user", "u")];
	const oa = toOpenAI(msgs);
	assert.throws(() => planRebuild(msgs, oa, [{ ...oa[1], content: "tampered" }]), MappingError);
	assert.throws(() => planRebuild(msgs, oa, [{ ...oa[1], _mm: 9 }]), MappingError);
	assert.throws(() => planRebuild(msgs, oa, [{ role: "user", content: "x" } as OaMessage]), MappingError);
	assert.equal(conversationKey(msgs), conversationKey([...msgs, new FakeMsg("user", "later")]), "key is stable as the chat grows");
	console.log("ok  rejects unmappable output; conversation key is stable");
}

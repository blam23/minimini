// Tool-call lifecycle of the prediction loop, driven by a fake controller and
// a fake model.act(). Run: node test/loop.test.mts (Node 22.6+)
import assert from "node:assert/strict";
import { predictionLoop } from "../src/loop.ts";

type Rec = { op: string; args: any[] };

function harness(opts: { verdict: any; requestId?: string; actWith: (cb: any, rec: Rec[]) => Promise<void> }) {
	const rec: Rec[] = [];
	const block = (name: string) => new Proxy({}, { get: (_t, op: string) => (...args: any[]) => void rec.push({ op: `${name}.${op}`, args }) });
	const status = (id: number) => new Proxy({}, { get: (_t, op: string) => (...args: any[]) => void rec.push({ op: `status${id}.${op}`, args }) });
	const model = { act: async (_chat: unknown, _tools: unknown, cb: any) => opts.actWith(cb, rec) };
	const defaults: Record<string, unknown> = { enabled: true, profile: "", binary: "", triggerPercent: 60, targetPercent: 45, fallbackWindow: 16384, debug: false };
	const history = { getMessagesArray: () => [] };
	const ctl: any = {
		getPluginConfig: () => ({ get: (k: string) => defaults[k] }),
		pullHistory: async () => history,
		tokenSource: async () => model,
		startToolUseSession: async () => ({ tools: [{ name: "run", description: "d", parametersJsonSchema: {} }], [Symbol.dispose]() {} }),
		createContentBlock: (o?: any) => block(o?.roleOverride ? "toolblock" : "block"),
		createToolStatus: (id: number) => status(id),
		requestConfirmToolCall: async (r: any) => (rec.push({ op: "confirm", args: [r] }), opts.verdict),
		debug: () => {},
		createStatus: () => {},
		abortSignal: new AbortController().signal,
	};
	return { ctl, rec };
}

const statuses = (rec: Rec[], id: number) => rec.filter((r) => r.op === `status${id}.setStatus`).map((r) => r.args[0].type);
const guard = (verdict: any, allowed: string[]) => ({
	tool: { name: "run" },
	toolCallRequest: { id: undefined as string | undefined, name: "run", arguments: { cmd: "ls" } },
	allow: () => allowed.push("allow"),
	deny: (r: string) => allowed.push(`deny:${r}`),
	allowAndOverrideParameters: (p: any) => allowed.push(`override:${JSON.stringify(p)}`),
});

async function call(cb: any, callId: number, req: any, c: any) {
	cb.onToolCallRequestStart(0, callId);
	cb.onToolCallRequestNameReceived(0, callId, "run");
	cb.onToolCallRequestEnd(0, callId, { toolCallRequest: req, isQueued: false });
	await cb.guardToolCall(0, callId, c);
	cb.onToolCallRequestFinalized(0, callId, { toolCallRequest: req });
}
const toolMsg = (results: Array<{ content: string; toolCallId?: string }>) => ({ getRole: () => "tool", getToolCallResults: () => results });

// 1. Allowed call with an id: block exists before confirmation; status walks the lifecycle; result is shown.
{
	const outcome: string[] = [];
	const { ctl, rec } = harness({
		verdict: { type: "allow" },
		actWith: async (cb) => {
			cb.onRoundStart();
			const c = guard(null, outcome);
			c.toolCallRequest.id = "abc";
			await call(cb, 1, { id: "abc", name: "run", arguments: { cmd: "ls" } }, c);
			cb.onMessage(toolMsg([{ content: "out", toolCallId: "abc" }]));
		},
	});
	await predictionLoop(ctl);
	assert.deepEqual(outcome, ["allow"]);
	const ops = rec.map((r) => r.op);
	assert.ok(ops.indexOf("block.appendToolRequest") < ops.indexOf("confirm"), "request block exists before confirmation is asked");
	assert.deepEqual(statuses(rec, 1), ["generatingToolCall", "confirmingToolCall", "callingTool", "toolCallSucceeded"]);
	assert.ok(rec.some((r) => r.op === "toolblock.appendToolResult" && r.args[0].content === "out"));
	assert.ok(ops.includes("block.replaceToolRequest"), "finalized parameters replace the request");
	console.log("ok  allowed tool call: block before confirm, status lifecycle, result shown");
}

// 2. Parameters edited in the confirmation dialog are passed on.
{
	const outcome: string[] = [];
	const { ctl } = harness({
		verdict: { type: "allow", toolArgsOverride: { cmd: "pwd" } },
		actWith: async (cb) => {
			const c = guard(null, outcome);
			await call(cb, 1, { id: "a", name: "run", arguments: {} }, c);
		},
	});
	await predictionLoop(ctl);
	assert.deepEqual(outcome, ['override:{"cmd":"pwd"}']);
	console.log("ok  edited parameters are applied");
}

// 3. Denied call: denied status is not overwritten by "succeeded" when the denial result arrives.
{
	const outcome: string[] = [];
	const { ctl, rec } = harness({
		verdict: { type: "deny", denyReason: "no" },
		actWith: async (cb) => {
			await call(cb, 1, { id: "a", name: "run", arguments: {} }, guard(null, outcome));
			cb.onMessage(toolMsg([{ content: "denied", toolCallId: "a" }]));
		},
	});
	await predictionLoop(ctl);
	assert.deepEqual(outcome, ["deny:no"]);
	assert.deepEqual(statuses(rec, 1), ["generatingToolCall", "confirmingToolCall", "toolCallDenied"]);
	console.log("ok  denied tool call keeps its denied status");
}

// 4. A request without an id still gets its result shown and its status finished.
{
	const { ctl, rec } = harness({
		verdict: { type: "allow" },
		actWith: async (cb) => {
			await call(cb, 7, { name: "run", arguments: {} }, guard(null, []));
			cb.onMessage(toolMsg([{ content: "out" }]));
		},
	});
	await predictionLoop(ctl);
	assert.ok(rec.some((r) => r.op === "toolblock.appendToolResult" && r.args[0].callId === 7), "result of an id-less call is shown");
	assert.deepEqual(statuses(rec, 7).at(-1), "toolCallSucceeded");
	console.log("ok  id-less tool call: result matched by order");
}

// 5. A non-tool message is ignored and the session is disposed even when act() throws.
{
	let disposed = false;
	const { ctl, rec } = harness({
		verdict: { type: "allow" },
		actWith: async (cb) => {
			cb.onMessage({ getRole: () => "assistant", getToolCallResults: () => [] });
			throw new Error("boom");
		},
	});
	const orig = ctl.startToolUseSession;
	ctl.startToolUseSession = async () => {
		const s = await orig();
		return { ...s, [Symbol.dispose]() { disposed = true; } };
	};
	await assert.rejects(predictionLoop(ctl), /boom/);
	assert.ok(disposed, "tool session disposed");
	assert.ok(!rec.some((r) => r.op.startsWith("toolblock")));
	console.log("ok  errors propagate and the tool session is disposed");
}

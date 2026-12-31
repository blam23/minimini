// Unmet budgets and failures in the prediction loop, with a scripted stand-in
// for the minimini binary (no build needed).
// Run: node --import ./test/register.mjs test/budget.test.mts
import assert from "node:assert/strict";
import { Chat } from "@lmstudio/sdk";
import { fakeMinimini, flag } from "../../test-support/fake-minimini.mjs";
import { budgets, checkLimits } from "../src/core.ts";
import { predictionLoop } from "../src/loop.ts";

const fake = fakeMinimini();
const WINDOW = 16384;
const TRIGGER = Math.floor(WINDOW * 0.6);

let chats = 0;
/** A new conversation each time (boundaries are kept per conversation). */
function chat(chars = WINDOW * 3) {
	const id = ++chats;
	return Chat.from([
		{ role: "system", content: `chat ${id}` },
		{ role: "user", content: "x".repeat(chars) },
		{ role: "assistant", content: `answer ${id}` },
		{ role: "user", content: "go on" },
	]);
}

async function run(history: Chat, opts: { known?: boolean; signal?: AbortSignal; settings?: Record<string, unknown>; tools?: unknown[]; window?: number } = {}) {
	const sent: Chat[] = [];
	const errors: string[] = [];
	const debug: string[] = [];
	const window = opts.window ?? WINDOW;
	const settings: Record<string, unknown> = { enabled: true, profile: "none.toml", binary: fake.bin, triggerPercent: 60, targetPercent: 45, fallbackWindow: window, imageTokens: 1200, debug: false, ...opts.settings };
	let disposed = false;
	const ctl: any = {
		getPluginConfig: () => ({ get: (k: string) => settings[k] }),
		pullHistory: async () => history,
		tokenSource: async () => ({
			...(opts.known === false ? {} : { getContextLength: async () => window }),
			act: async (c: Chat) => void sent.push(c),
		}),
		startToolUseSession: async () => ({ tools: opts.tools ?? [], [Symbol.dispose]() { disposed = true; } }),
		createStatus: (s: any) => void (s.status === "error" && errors.push(s.text)),
		client: { files: {} },
		debug: (text: string) => void debug.push(text),
		abortSignal: opts.signal ?? new AbortController().signal,
	};
	const before = JSON.stringify(history.getMessagesArray().map((m) => [m.getRole(), m.getText()]));
	let thrown: Error | undefined;
	try {
		await predictionLoop(ctl);
	} catch (e) {
		thrown = e as Error;
	}
	assert.equal(JSON.stringify(history.getMessagesArray().map((m) => [m.getRole(), m.getText()])), before, "saved history must not change");
	assert.ok(disposed, "tool session disposed");
	return { sent, errors, thrown, debug };
}

const ok = { report: { tokens_after: 5000, cutoff_step: 8, drop_step: 4 }, keepLast: 1 };
const miss = { report: { tokens_after: TRIGGER + 1, cutoff_step: 8, drop_step: 4 }, keepLast: 1 };

// 1. A stable miss is retried once in budget mode; the retry fits.
{
	const c = chat();
	fake.plan(ok);
	await run(c);
	fake.plan(miss, { report: { tokens_after: TRIGGER }, keepLast: 1 });
	const r = await run(c);
	assert.equal(r.sent[0].getLength(), 1);
	assert.deepEqual([r.errors, r.thrown], [[], undefined]);
	const [first, second, ...more] = fake.calls();
	assert.equal(more.length, 0, "at most two invocations");
	assert.deepEqual([flag(first, "--mode"), flag(first, "--prev-cutoff"), flag(first, "--hold")], ["stable", "8", String(TRIGGER)]);
	assert.deepEqual([flag(second, "--mode"), flag(second, "--prev-cutoff"), flag(second, "--hold")], ["budget", undefined, undefined]);
	assert.equal(flag(second, "--target"), flag(first, "--target"));
	fake.plan(ok);
	await run(c);
	assert.equal(flag(fake.calls()[0], "--prev-cutoff"), undefined, "stale boundaries are gone");
	console.log("ok  a stable miss falls back to budget mode and forgets the boundaries");
}

// 2. Unchanged and over the model's own context length: fail before inference.
{
	const c = chat();
	fake.plan({ report: {} }, { report: {} });
	const r = await run(c);
	assert.equal(fake.calls().length, 2);
	assert.equal(r.sent.length, 0, "no inference");
	assert.match(r.thrown!.message, /90\.0k message tokens.*does not fit/);
	assert.equal(r.errors.length, 1, "shown even with debug off");
	// The next valid request goes through.
	fake.plan(ok);
	const next = await run(c);
	assert.deepEqual([next.sent.length, next.errors, next.thrown], [1, [], undefined]);
	console.log("ok  an unchanged request over the context length fails before inference, then recovers");
}

// 3. Over the budget but within the window, or an unknown window: warn and send.
{
	fake.plan(miss, miss);
	const r = await run(chat());
	assert.deepEqual([r.sent.length, r.errors.length, r.thrown], [1, 1, undefined]);
	fake.plan({ report: {} }, { report: {} });
	const u = await run(chat(), { known: false });
	assert.deepEqual([u.sent.length, u.errors.length, u.thrown], [1, 1, undefined]);
	fake.plan({ report: { tokens_after: TRIGGER + 1, protected_tokens: TRIGGER + 1 }, keepLast: 1 });
	await run(chat());
	assert.equal(fake.calls().length, 1, "protected content alone is too big: no retry");
	console.log("ok  other misses are shown and sent");
}

// 4. Process failure and malformed output fall back to the full history, no retry.
for (const step of [{ exit: 3 }, { noReport: true }, { stdout: "nope", report: { tokens_after: 5000 } }]) {
	const c = chat();
	fake.plan(step);
	const r = await run(c, { settings: { debug: true } });
	assert.equal(fake.calls().length, 1);
	assert.equal(r.sent[0], c);
	assert.match(r.errors[0], /failed, sending full history/);
}
console.log("ok  process failures and malformed output are told apart from misses");

// 5. Cancelled: no retry, no error, nothing sent.
for (const steps of [[{ hang: true }], [miss, { hang: true }]]) {
	const ac = new AbortController();
	fake.plan(...steps);
	const pending = run(chat(), { signal: ac.signal });
	await fake.started(steps.length);
	ac.abort();
	const r = await pending;
	assert.deepEqual([r.sent.length, r.errors, r.thrown, fake.calls().length], [0, [], undefined, steps.length]);
}
console.log("ok  cancellation: no retry, no error");

// 6. Reservations and settings.
{
	assert.deepEqual(budgets(65536, 75, 40, 6000), { target: 20214, trigger: 43152, hard: 59536 });
	assert.equal(budgets(4096, 60, 45, 5000), undefined);
	fake.plan();
	const r = await run(chat(100), { window: 4096, tools: [{ name: "t", description: "d".repeat(20000), parametersJsonSchema: {} }] });
	assert.equal(fake.calls().length, 0);
	assert.match(r.thrown!.message, /leaves nothing of the 4\.1k window/);

	const { limits, problems } = checkLimits({ trigger: Number.NaN, target: 70, imageTokens: -1 });
	assert.deepEqual(limits, { trigger: 60, target: 60, imageTokens: 1200 });
	assert.deepEqual(problems.map((p) => p.split(" ")[0]), ["triggerPercent", "targetPercent", "imageTokens"]);
	console.log("ok  reservations over the window and bad settings are reported");
}

{
	const file = (name: string, fileType: "image" | "text/plain") =>
		({ type: "file" as const, name, identifier: name, sizeBytes: 1, fileType });
	const history = Chat.from({ messages: [{ role: "user", content: [file("left.png", "image"), file("right.png", "image")] }] });
	fake.plan();
	const over = await run(history, { window: 2200 });
	assert.equal(over.sent.length, 0);
	assert.match(over.thrown!.message, /leaves nothing/);
	assert.equal(fake.calls().length, 0);

	const mixed = Chat.from({ messages: [{ role: "user", content: [file("left.png", "image"), file("notes.txt", "text/plain")] }] });
	const fits = await run(mixed, { window: 2200 });
	assert.deepEqual([fits.sent.length, fits.errors, fits.thrown], [1, [], undefined]);
	assert.equal(fake.calls().length, 0);
	console.log("ok  image reservations count each image and exclude text files");
}

{
	const unchangedRetry = { report: { tokens_after: TRIGGER + 1 }, keepLast: 1 };
	for (const steps of [
		[{ ...miss, report: { ...miss.report, protected_tokens: TRIGGER + 1 } }],
		[miss, { exit: 3 }],
		[miss, unchangedRetry],
	]) {
		fake.plan(...steps);
		const r = await run(chat());
		assert.match(r.debug.find((line) => line.includes("→"))!, /cutoff 8, drop 4/);
		assert.ok(r.debug.every((line) => !line.includes("budget mode fallback")));
	}
	fake.plan({ ...ok, report: { ...ok.report, cutoff_step: 0, drop_step: 0, recovered: true, stability_broken: true } });
	const r = await run(chat());
	assert.match(r.debug.find((line) => line.includes("→"))!, /budget mode recovery, cache prefix moved/);
	console.log("ok  status describes the selected rendering");
}

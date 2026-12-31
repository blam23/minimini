// Unmet budgets, failures and accounting in integrations/pi/minimini.ts, with a
// scripted stand-in for the minimini binary (no build needed).
//
//   node integrations/pi/test-budget.mjs
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { fakeMinimini, flag } from "../test-support/fake-minimini.mjs";

const fake = fakeMinimini();
for (const k of Object.keys(process.env)) if (k.startsWith("MINIMINI_")) delete process.env[k];
writeFileSync("local.json", "{}");
Object.assign(process.env, { MINIMINI_LOCAL: "local.json", MINIMINI_BIN: fake.bin });
const { default: ext, resolveSettings, budgets } = await import("./minimini.ts");

const WINDOW = 32768;
const RESERVED = 2000; // no system prompt, default tool allowance
const TRIGGER = Math.floor(WINDOW * 0.6) - RESERVED;
const TARGET = Math.floor(WINDOW * 0.45) - RESERVED;
const big = () => [
	{ role: "user", content: "x".repeat(WINDOW * 3) },
	{ role: "user", content: "and now this" },
];

function host({ window = WINDOW, system = "", api = {} } = {}) {
	const h = {};
	const notes = [];
	ext({ on: (ev, f) => ((h[ev] ??= []).push(f), () => {}), ...api });
	const ctx = (signal) => ({
		model: { provider: "p", id: "m", contextWindow: window },
		getContextUsage: () => ({ tokens: 0 }),
		getSystemPrompt: () => system,
		ui: { notify: (text, level) => notes.push({ text, level }) },
		signal,
	});
	return {
		notes,
		warnings: () => notes.filter((n) => n.level === "warning").map((n) => n.text),
		send: (messages, signal) => h.context[0]({ messages }, ctx(signal)),
		piMayCompact: () => h.session_before_compact[0]({ reason: "threshold" }, ctx()) === undefined,
		fire: (ev) => h[ev].forEach((f) => f({}, ctx())),
	};
}

/** Run a request and check that Pi's own history was not touched. */
async function send(p, messages, signal) {
	const before = JSON.stringify(messages);
	const res = await p.send(messages, signal);
	assert.equal(JSON.stringify(messages), before, "saved history must not change");
	return res;
}

const ok = { report: { tokens_after: 9000, cutoff_step: 8, drop_step: 4 }, keepLast: 1 };
const miss = { report: { tokens_after: TRIGGER + 1, cutoff_step: 8, drop_step: 4 }, keepLast: 1 };

// 1. A stable miss is retried once in budget mode; the retry fits.
{
	const p = host();
	fake.plan(ok);
	await send(p, big());
	fake.plan(miss, { report: { tokens_after: TRIGGER }, keepLast: 1 });
	const res = await send(p, big());
	assert.equal(res.messages.length, 1);
	const [first, second, ...more] = fake.calls();
	assert.equal(more.length, 0, "at most two invocations");
	assert.deepEqual([flag(first, "--mode"), flag(first, "--prev-cutoff"), flag(first, "--prev-drop")], ["stable", "8", "4"]);
	assert.deepEqual([flag(second, "--mode"), flag(second, "--prev-cutoff"), flag(second, "--prev-drop"), flag(second, "--hold")], ["budget", undefined, undefined, undefined]);
	assert.equal(flag(second, "--target"), flag(first, "--target"));
	assert.deepEqual([flag(first, "--target"), flag(first, "--hold"), flag(first, "--hard-limit")].map(Number), [TARGET, TRIGGER, WINDOW - RESERVED]);
	assert.deepEqual(p.warnings(), []);
	assert.equal(p.piMayCompact(), false, "still managing the context");
	// Stale stable boundaries are gone.
	fake.plan(ok);
	await send(p, big());
	assert.equal(flag(fake.calls()[0], "--prev-cutoff"), undefined);
	console.log("ok  a stable miss falls back to budget mode and forgets the boundaries");
}

// 2. An unchanged result can still be too big.
{
	const p = host();
	fake.plan({ report: {} }, { report: {} });
	assert.equal(await send(p, big()), undefined);
	assert.equal(fake.calls().length, 2);
	assert.match(p.warnings()[0], new RegExp(`90000 message tokens.*${TRIGGER} are available`));
	assert.equal(p.piMayCompact(), true, "native recovery can run");
	// The warning is not repeated on every request of the same streak.
	fake.plan({ report: {} }, { report: {} });
	await send(p, big());
	assert.equal(p.warnings().length, 1);
	// The next request that fits takes over again.
	fake.plan(ok);
	assert.ok(await send(p, big()));
	assert.equal(p.piMayCompact(), false);
	console.log("ok  an unchanged oversized result warns, releases takeover, and recovers");
}

// 3. Protected content alone is over the budget: no pointless second run.
{
	const p = host();
	fake.plan({ report: { protected_tokens: TRIGGER + 1 } });
	await send(p, big());
	assert.equal(fake.calls().length, 1);
	assert.match(p.warnings()[0], /protected content alone/);
	// Native compaction shortened the history: under the trigger, all is well.
	p.fire("session_compact");
	assert.equal(p.piMayCompact(), false);
	// minimini's own budget rendering (hard limit) is not repeated either.
	fake.plan({ report: { tokens_after: 80000, recovered: true }, keepLast: 1 });
	assert.equal((await send(p, big())).messages.length, 1, "the smaller history is still sent");
	assert.equal(fake.calls().length, 1);
	console.log("ok  hopeless and already recovered results are not retried");
}

// 4. Process failure and malformed output are not budget misses.
for (const [name, step, text] of [
	["exit code", { exit: 3 }, /exited 3/],
	["no report", { noReport: true }, /no report/],
	["not JSON", { stdout: "nope", report: { tokens_after: 9000 } }, /no message list/],
	["no messages", { stdout: "{}", report: { tokens_after: 9000 } }, /no message list/],
]) {
	const p = host();
	fake.plan(step);
	assert.equal(await send(p, big()), undefined);
	assert.equal(fake.calls().length, 1, `${name}: not retried`);
	assert.equal(p.warnings().length, 1);
	assert.match(p.warnings()[0], text);
	assert.doesNotMatch(p.warnings()[0], /available/);
	assert.equal(p.piMayCompact(), true);
	fake.plan(ok);
	assert.ok(await send(p, big()), `${name}: recovers`);
	assert.equal(p.piMayCompact(), false);
}
{
	const p = host();
	fake.plan(miss, { exit: 3 });
	assert.equal((await send(p, big())).messages.length, 1, "the stable result is still the best one");
	assert.equal(fake.calls().length, 2);
	assert.match(p.warnings().join("\n"), /retry in budget mode failed: .*exited 3[\s\S]*available/);
	console.log("ok  process failures and malformed output are told apart from misses");
}

// 5. A cancelled request is never retried and is not a failure.
for (const steps of [[{ hang: true }], [miss, { hang: true }]]) {
	const p = host();
	fake.plan(...steps);
	const ac = new AbortController();
	const pending = send(p, big(), ac.signal);
	await fake.started(steps.length);
	ac.abort();
	assert.equal(await pending, undefined);
	assert.equal(fake.calls().length, steps.length);
	assert.deepEqual(p.warnings(), []);
	assert.equal(p.piMayCompact(), false);
}
{
	const p = host();
	fake.plan();
	await send(p, big(), AbortSignal.abort());
	assert.equal(fake.calls().length, 0, "already cancelled: nothing is started");
	console.log("ok  cancellation: no retry, no warning");
}

// 6. The payload is only serialised when a run is needed.
{
	const p = host();
	let serialised = 0;
	const msg = (o) => Object.defineProperty({ ...o }, "toJSON", { enumerable: false, value: () => (serialised++, o) });
	fake.plan();
	assert.equal(await p.send([msg({ role: "user", content: "short" })]), undefined);
	assert.deepEqual([serialised, fake.calls().length], [0, 0], "short history: no serialisation, no spawn");

	writeFileSync("local.json", "{}");
	process.env.MINIMINI_CAP_CHARS = "1000";
	fake.plan(ok);
	await p.send([msg({ role: "toolResult", toolCallId: "a", content: [{ type: "text", text: "y".repeat(2000) }] })]);
	delete process.env.MINIMINI_CAP_CHARS;
	assert.deepEqual([serialised, fake.calls().length], [1, 1], "a huge result still triggers");

	fake.plan(ok);
	await p.send([msg({ role: "user", content: "short" })]);
	assert.equal(flag(fake.calls()[0], "--prev-cutoff"), "8", "existing boundaries still trigger");
	console.log("ok  the fast path skips serialisation and spawning");
}

// 7. Reservations: deducted once, from host data where there is some.
{
	assert.deepEqual(budgets(65536, { target: 0.4, trigger: 0.75 }, 6000), { target: 20214, trigger: 43152, hard: 59536 });
	assert.deepEqual(budgets(4096, { target: 0.45, trigger: 0.6 }, 3500), { target: 596, trigger: 596, hard: 596 });
	assert.equal(budgets(4096, { target: 0.45, trigger: 0.6 }, 4096), undefined);

	const image = { type: "image", data: "AA", mimeType: "image/png" };
	const schema = { type: "object", description: "d".repeat(2900) };
	const api = { getAllTools: () => [{ name: "a", description: "", parameters: schema }, { name: "off", description: "", parameters: schema }], getActiveTools: () => ["a"] };
	const p = host({ system: "s".repeat(4000), api });
	fake.plan(ok);
	await send(p, [...big(), { role: "user", content: [image, image] }]);
	const tools = Math.ceil((1 + JSON.stringify(schema).length) / 3);
	assert.equal(Number(flag(fake.calls()[0], "--hard-limit")), WINDOW - 1000 - tools - 2 * 1200, "system + active tools + images");
	assert.ok(p.notes.some((n) => /image cost is unknown/.test(n.text)));

	process.env.MINIMINI_IMAGE_TOKENS = "300";
	process.env.MINIMINI_TOOLS_ALLOWANCE = "0";
	const q = host();
	fake.plan(ok);
	await send(q, [...big(), { role: "user", content: [image] }]);
	delete process.env.MINIMINI_IMAGE_TOKENS;
	delete process.env.MINIMINI_TOOLS_ALLOWANCE;
	assert.equal(Number(flag(fake.calls()[0], "--hard-limit")), WINDOW - 300, "configured values win");
	assert.ok(!q.notes.some((n) => /unknown/.test(n.text)));

	// The system prompt alone is larger than the window.
	const r = host({ window: 4096, system: "s".repeat(20000) });
	fake.plan();
	assert.equal(await send(r, [{ role: "user", content: "hi" }]), undefined);
	assert.equal(fake.calls().length, 0);
	assert.match(r.warnings()[0], /need about 7000 tokens.*4096-token window/);
	assert.equal(r.piMayCompact(), true);
	console.log("ok  reservations are deducted once; a reservation over the window is reported");
}

// 8. Bad settings are named, with their source.
{
	const local = { trigger: 0.5, profiles: [{ match: "(" }, { match: "m", name: "prof", trigger: 1.5, capChars: -1 }] };
	const { settings, problems } = resolveSettings({ provider: "p", id: "m" }, local, { MINIMINI_TARGET: "NaN", MINIMINI_IMAGE_TOKENS: "-5" });
	assert.deepEqual([settings.trigger, settings.target, settings.capChars, settings.imageTokens], [0.6, 0.45, 0, undefined]);
	for (const want of [/match "\("/, /profile "prof": trigger must be a fraction/, /profile "prof": capChars must be/, /^MINIMINI_TARGET must be/, /^MINIMINI_IMAGE_TOKENS must be/]) {
		assert.ok(problems.some((x) => want.test(x)), `${want} not in ${problems.join("; ")}`);
	}
	const order = resolveSettings(undefined, { trigger: 0.5, target: 0.7 }, {});
	assert.equal(order.settings.target, 0.5);
	assert.match(order.problems[0], /target \(0.7\) must not exceed trigger \(0.5\)/);
	assert.deepEqual(resolveSettings(undefined, { trigger: 0.3 }, {}).problems, [], "a default is not the user's mistake");
	console.log("ok  invalid settings name the field and where it came from");
}
console.log("ok");

{
	const p = host({ window: 4096, system: "s".repeat(3600) });
	const payload = [{ role: "user", content: "x".repeat(3900) }];
	fake.plan({ report: { tokens_after: 1300, protected_tokens: 1300 } });
	await send(p, payload);
	assert.equal(flag(fake.calls()[0], "--hard-limit"), "1196");
	assert.match(p.warnings()[0], /1300 message tokens/);
	assert.equal(p.piMayCompact(), true);
	console.log("ok  a cold usage estimate includes system and tool reservations");
}

{
	const previous = process.env.MINIMINI_DEBUG;
	process.env.MINIMINI_DEBUG = "1";
	try {
		const p = host();
		fake.plan({ ...ok, report: { ...ok.report, cutoff_step: 0, drop_step: 0, recovered: true, stability_broken: true } });
		await send(p, big());
		assert.ok(p.notes.some((n) => n.text.includes("budget mode recovery")));
	} finally {
		if (previous === undefined) delete process.env.MINIMINI_DEBUG;
		else process.env.MINIMINI_DEBUG = previous;
	}
	console.log("ok  debug status names internal budget recovery");
}

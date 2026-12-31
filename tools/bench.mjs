#!/usr/bin/env node
/**
 * Retention benchmark: does the agent still have what it needs after
 * compaction? Replays synthetic histories with known answers
 * (tools/bench/fixtures.mjs) as they grow, without compaction and with each
 * variant, and prints a per-fixture comparison and a summary.
 *
 *   node tools/bench.mjs                                  # offline, deterministic
 *   node tools/bench.mjs --check                          # compare with the committed baseline
 *   node tools/bench.mjs --config profiles/my-model.toml  # add profiles (tools/tune.mjs writes them)
 *   node tools/bench.mjs --base http://127.0.0.1:8080/v1 --repeat 5 --out run.json
 *
 * Offline, a probe counts as retained when the text that answers it is still in
 * the prompt, and as stale when only the outdated text is. That measures what
 * the model is given, not what it does with it. With --base, each probe is
 * asked for real and the answers, tool calls, cache hits and times are recorded.
 *
 *   --bin PATH      minimini binary (default: MINIMINI_BIN or target/release)
 *   --config FILE   also run this profile in stable mode (repeatable)
 *   --window N      context window (default 16384)   --reserve N  (default 900)
 *   --trigger F     fraction of the window (default 0.75)
 *   --target F      fraction of the window (default 0.4)
 *   --seed N        fixture seed (default 1)
 *   --stride N      replay every Nth step (default 3)
 *   --only NAME     one fixture                      --out FILE   full results as JSON
 *   --check         fail if a deterministic result got worse than the baseline
 *   --update        rewrite the baseline
 * Live only:
 *   --base URL  --model ID  --api-key KEY  --repeat N (default 3)
 *   --backend TEXT  free text stored with the results (server, version, GPU)
 *   --cache cold|warm  cold: ask the server not to reuse a cached prompt
 *                   (llama.cpp's cache_prompt); warm (default): send the previous
 *                   turn first, as a session would
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildFixtures } from "./bench/fixtures.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE = join(ROOT, "tools", "bench", "baseline.json");
const FLAGS = new Set(["check", "update"]);
const KNOWN = new Set(["bin", "config", "window", "reserve", "trigger", "target", "seed", "stride", "only", "out", "base", "model", "api-key", "repeat", "backend", "cache", ...FLAGS]);
const opt = { config: [] };
for (let a = process.argv.slice(2), i = 0; i < a.length; i++) {
	const k = a[i].replace(/^--/, "");
	if (!a[i].startsWith("--") || !KNOWN.has(k)) fail(`unknown argument: ${a[i]} (see the top of tools/bench.mjs)`);
	if (FLAGS.has(k)) opt[k] = true;
	else if (a[i + 1] === undefined) fail(`--${k} needs a value`);
	else if (k === "config") opt.config.push(a[++i]);
	else opt[k] = a[++i];
}
function fail(msg) {
	console.error(msg);
	process.exit(2);
}
function number(name, fallback, ok) {
	const n = Number(opt[name] ?? fallback);
	if (!Number.isFinite(n) || !ok(n)) fail(`--${name}: bad value ${opt[name]}`);
	return n;
}
const WINDOW = number("window", 16384, (n) => n > 0);
const RESERVE = number("reserve", 900, (n) => n >= 0 && n < WINDOW);
const TRIGGER = number("trigger", 0.75, (n) => n > 0 && n <= 1);
const TARGET = number("target", 0.4, (n) => n > 0 && n <= TRIGGER);
const SEED = number("seed", 1, Number.isInteger);
const STRIDE = number("stride", 3, (n) => Number.isInteger(n) && n > 0);
const REPEAT = number("repeat", 3, (n) => Number.isInteger(n) && n > 0);
const HARD = WINDOW - RESERVE;
const LIMITS = { target: Math.floor(WINDOW * TARGET) - RESERVE, hold: Math.floor(WINDOW * TRIGGER) - RESERVE };
if (LIMITS.target <= 0) fail("--reserve leaves no room for the target");
if ((opt.check || opt.update) && (opt.only || opt.config.length)) fail("--check and --update run the built-in variants on all fixtures");

const exe = process.platform === "win32" ? "minimini.exe" : "minimini";
const BIN = opt.bin ?? process.env.MINIMINI_BIN ?? join(ROOT, "target", "release", exe);
if (!existsSync(BIN)) fail(`minimini binary not found: ${BIN} (cargo build --release)`);

function mm(args, input) {
	const t0 = performance.now();
	const r = spawnSync(BIN, args, { input, encoding: "utf8", maxBuffer: 1 << 28 });
	if (r.status !== 0) throw new Error(`minimini ${args.join(" ")}: ${r.stderr}`);
	return { out: r.stdout, err: r.stderr, wall: performance.now() - t0 };
}

// ------------------------------------------------------------------ variants
const tmp = mkdtempSync(join(tmpdir(), "minimini-bench-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const variants = [{ name: "none" }, { name: "stable", mode: "stable" }, { name: "budget", mode: "budget" }];
{
	// Proposed changes, as edits of the default profile. Skipped by binaries that
	// do not have the option.
	const base = mm(["default-config"]).out;
	if (/^file_state = false$/m.test(base)) {
		const f = join(tmp, "file_state.toml");
		writeFileSync(f, base.replace(/^file_state = false$/m, "file_state = true"));
		variants.push({ name: "stable+file_state", mode: "stable", config: f }, { name: "budget+file_state", mode: "budget", config: f });
	}
}
for (const c of opt.config) variants.push({ name: basename(c, ".toml"), mode: "stable", config: resolve(c) });

function compact(variant, messages, prev) {
	const args = ["compact", "--mode", variant.mode, "--target", String(LIMITS.target), "--report", "-"];
	if (variant.mode === "stable") {
		args.push("--hold", String(LIMITS.hold));
		if (prev) args.push("--prev-cutoff", String(prev.cutoff_step), "--prev-drop", String(prev.drop_step));
	}
	if (variant.config) args.push("--config", variant.config);
	const { out, err, wall } = mm(args, JSON.stringify(messages));
	return { messages: JSON.parse(out), text: out, report: JSON.parse(err.trim().split("\n").pop()), wall };
}

const tokens = (messages) => Number(/total tokens \(incl\. overhead\): (\d+)/.exec(mm(["count"], JSON.stringify(messages)).out)[1]);
const median = (xs) => (xs.length ? [...xs].sort((a, b) => a - b)[xs.length >> 1] : 0);
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const sd = (xs) => Math.sqrt(mean(xs.map((x) => (x - mean(xs)) ** 2)));

/** Text the model sees, without JSON escaping. */
function visible(messages) {
	const out = [];
	for (const m of messages) {
		if (typeof m.content === "string") out.push(m.content);
		for (const c of m.tool_calls ?? []) {
			// Decoded, so that a quote in an argument matches a quote in a file.
			try {
				out.push(...Object.values(JSON.parse(c.function.arguments)).map(String));
			} catch {
				out.push(c.function.arguments);
			}
		}
	}
	return out.join("\n");
}

function assertPaired(messages, where) {
	const calls = messages.flatMap((m) => (m.tool_calls ?? []).map((c) => c.id));
	const results = messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id);
	if (calls.join() !== results.join()) throw new Error(`${where}: tool calls and results are not paired`);
}

/** Grow the history step by step, the way a session would call minimini. */
function replay(fx, variant) {
	const turns = [];
	let prev;
	let last;
	let raw;
	const visit = (list) => {
		raw = list;
		let cur = { messages: list, text: JSON.stringify(list), report: undefined, wall: 0 };
		if (variant.mode) {
			cur = compact(variant, list, prev);
			prev = cur.report;
			assertPaired(cur.messages, `${fx.name}/${variant.name}`);
		}
		const size = cur.report?.tokens_after ?? tokens(list);
		// Bytes in front of the first difference from the previous turn: what a
		// prefix cache could reuse at best. Not a measured cache hit.
		let common = 0;
		if (last) while (common < last.text.length && last.text[common] === cur.text[common]) common++;
		turns.push({
			before: cur.report?.tokens_before ?? size,
			after: size,
			over: size > HARD,
			prefix: last ? common / last.text.length : undefined,
			core: (cur.report?.micros ?? 0) / 1000,
			wall: cur.wall,
		});
		const previous = last;
		last = cur;
		return { cur, previous };
	};
	const grow = (messages, from) => {
		let result;
		let n = 0;
		for (let len = from; len <= messages.length; len++) {
			const end = len === messages.length;
			// Only at points where the model would be called: after a user message
			// or a complete step.
			if (messages[len - 1].role === "assistant" || (!end && messages[len].role === "tool")) continue;
			if (end || n++ % STRIDE === 0) result = visit(messages.slice(0, len));
		}
		return result;
	};
	let result = grow(fx.messages, 2);
	if (fx.branch) {
		const branched = [...fx.messages.slice(0, fx.branch.at), ...fx.branch.messages];
		result = grow(branched, Math.floor(branched.length * 0.8));
	}
	return { turns, raw, final: result.cur, previous: result.previous };
}

// ---------------------------------------------------------------------- live
const live = opt.base ? { base: opt.base.replace(/\/$/, ""), cache: opt.cache ?? "warm" } : undefined;
if (live && !["cold", "warm"].includes(live.cache)) fail("--cache must be cold or warm");
const TOOLS = [
	["read", { path: { type: "string" }, offset: { type: "integer" }, limit: { type: "integer" } }],
	["bash", { command: { type: "string" } }],
].map(([name, properties]) => ({ type: "function", function: { name, description: `${name} tool`, parameters: { type: "object", properties } } }));

async function post(path, body) {
	const headers = { "content-type": "application/json", ...(opt["api-key"] ? { authorization: `Bearer ${opt["api-key"]}` } : {}) };
	const res = await fetch(`${live.base}${path}`, body ? { method: "POST", headers, body: JSON.stringify(body) } : { headers });
	const text = await res.text();
	if (!res.ok) throw new Error(`${res.status}: ${text.slice(0, 200)}`);
	return JSON.parse(text);
}

async function ask(messages, probe, previous, seed) {
	const body = (list, max) => ({ model: live.model, messages: list, tools: TOOLS, temperature: 0.2, seed, max_tokens: max, cache_prompt: live.cache === "warm" });
	// The previous turn puts its prefix in the server's cache.
	if (live.cache === "warm" && previous) await post("/chat/completions", body(previous.messages, 1));
	const question = { role: "user", content: `${probe.q} Answer from what you already know in one short sentence. Use a tool only if you cannot.` };
	const t0 = performance.now();
	const j = await post("/chat/completions", body([...messages, question], 2000));
	const ms = performance.now() - t0;
	const msg = j.choices[0].message;
	const answer = msg.content ?? "";
	const right = answer.includes(probe.answer ?? probe.expect);
	return {
		right,
		stale: !right && !!probe.stale && answer.includes(probe.stale),
		toolCalls: msg.tool_calls?.length ?? 0,
		ms,
		// Only what the server itself reports; undefined when it does not.
		promptMs: j.timings?.prompt_ms,
		promptTokens: j.usage?.prompt_tokens,
		cachedTokens: j.usage?.prompt_tokens_details?.cached_tokens ?? j.timings?.cache_n,
	};
}

// ---------------------------------------------------------------------- run
const git = (...a) => spawnSync("git", a, { cwd: ROOT, encoding: "utf8" }).stdout?.trim();
const meta = {
	date: new Date().toISOString(),
	revision: git("rev-parse", "--short", "HEAD"),
	dirty: !!git("status", "--porcelain", "--untracked-files=no"),
	binary: mm(["--version"]).out.trim(),
	profiles: Object.fromEntries(variants.map((v) => [v.name, opt.config.find((c) => resolve(c) === v.config) ?? "built-in"])),
	window: WINDOW,
	reserve: RESERVE,
	limits: { ...LIMITS, hard: HARD },
	seed: SEED,
	stride: STRIDE,
};
if (live) {
	live.model = opt.model ?? (await post("/models")).data.find((m) => !/embed/i.test(m.id))?.id;
	if (!live.model) fail("no chat model found; pass --model");
	Object.assign(meta, { model: live.model, backend: opt.backend ?? "unspecified", cache: live.cache, repeat: REPEAT });
}

const results = [];
for (const fx of buildFixtures(SEED).filter((f) => !opt.only || f.name === opt.only)) {
	for (const v of variants) {
		const { turns, raw, final, previous } = replay(fx, v);
		const seen = visible(final.messages);
		const probes = fx.probes.map((p) => ({ q: p.q, retained: seen.includes(p.expect), stale: !!p.stale && !seen.includes(p.expect) && seen.includes(p.stale) }));
		const t = turns.at(-1);
		const row = {
			fixture: fx.name,
			variant: v.name,
			probes: probes.length,
			retained: probes.filter((p) => p.retained).length,
			stale: probes.filter((p) => p.stale).length,
			overflow: turns.filter((x) => x.over).length,
			turns: turns.length,
			tokensBefore: t.before,
			tokensAfter: t.after,
			prefix: +mean(turns.slice(1).map((x) => x.prefix)).toFixed(3),
			coreMs: median(turns.map((x) => x.core)),
			wallMs: median(turns.map((x) => x.wall)),
			lost: probes.filter((p) => !p.retained).map((p) => p.q),
		};
		if (live) {
			row.live = [];
			for (const p of fx.probes) {
				for (let i = 0; i < REPEAT; i++) {
					try {
						row.live.push({ q: p.q, ...(await ask(final.messages, p, previous, SEED + i)) });
					} catch (e) {
						// An overflowing request is a result, not a reason to stop.
						row.live.push({ q: p.q, error: e.message });
					}
				}
			}
		}
		if (v.name === "none" && raw.length !== final.messages.length) throw new Error("the control must be the raw history");
		results.push(row);
	}
}

// -------------------------------------------------------------------- report
const table = (head, rows) => {
	const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
	for (const r of [head, ...rows]) console.log(r.map((c, i) => (i < 2 ? String(c).padEnd(w[i]) : String(c).padStart(w[i]))).join("  "));
};
const share = (a, b) => `${a}/${b}`;
console.log(`minimini bench: ${meta.binary}, revision ${meta.revision}${meta.dirty ? " (modified)" : ""}, window ${WINDOW}, target ${LIMITS.target}, trigger ${LIMITS.hold}, hard ${HARD}, seed ${SEED}\n`);
table(
	["fixture", "variant", "retained", "stale", "overflow", "tokens", "prefix", "core ms", "wall ms"],
	results.map((r) => [r.fixture, r.variant, share(r.retained, r.probes), r.stale, share(r.overflow, r.turns), `${r.tokensBefore}>${r.tokensAfter}`, r.prefix.toFixed(2), r.coreMs.toFixed(1), r.wallMs.toFixed(0)]),
);
const sum = (rows, k) => rows.reduce((n, r) => n + r[k], 0);
const summary = variants.map((v) => {
	const rows = results.filter((r) => r.variant === v.name);
	return {
		variant: v.name,
		retained: sum(rows, "retained"),
		probes: sum(rows, "probes"),
		stale: sum(rows, "stale"),
		overflow: sum(rows, "overflow"),
		turns: sum(rows, "turns"),
		saved: 1 - sum(rows, "tokensAfter") / sum(rows, "tokensBefore"),
		prefix: mean(rows.map((r) => r.prefix)),
		coreMs: median(rows.map((r) => r.coreMs)),
	};
});
console.log("\nsummary (prefix = share of the previous prompt's bytes left unchanged, an upper bound on cache reuse)");
table(
	["variant", "", "retained", "stale", "overflow", "tokens saved", "prefix", "core ms"],
	summary.map((s) => [s.variant, "", share(s.retained, s.probes), s.stale, share(s.overflow, s.turns), `${(100 * s.saved).toFixed(0)}%`, s.prefix.toFixed(2), s.coreMs.toFixed(1)]),
);
if (live) {
	console.log(`\nlive: ${live.model}, backend ${meta.backend}, cache ${live.cache}, ${REPEAT} runs per probe (mean ± sd over runs)`);
	const pm = (xs) => (xs.length ? `${mean(xs).toFixed(0)} ± ${sd(xs).toFixed(0)}` : "n/a");
	const rate = (rows, k) => {
		const perRun = Array.from({ length: REPEAT }, (_, i) => mean(rows.filter((_, j) => j % REPEAT === i).map((r) => (r[k] ? 100 : 0))));
		return pm(perRun);
	};
	table(
		["variant", "", "correct %", "stale %", "tool calls", "errors", "prompt ms", "cached tokens", "total ms"],
		variants.map((v) => {
			const rows = results.filter((r) => r.variant === v.name).flatMap((r) => r.live);
			const has = (k) => rows.map((r) => r[k]).filter((x) => x !== undefined);
			return [v.name, "", rate(rows, "right"), rate(rows, "stale"), has("toolCalls").reduce((a, b) => a + b, 0), rows.filter((r) => r.error).length, pm(has("promptMs")), pm(has("cachedTokens")), pm(has("ms"))];
		}),
	);
}
if (opt.out) writeFileSync(opt.out, JSON.stringify({ meta, summary, results }, null, "\t"));

// Only values that do not depend on the machine.
const stable = (r) => ({ retained: r.retained, stale: r.stale, overflow: r.overflow, tokensAfter: r.tokensAfter, prefix: r.prefix });
const key = (r) => `${r.fixture}/${r.variant}`;
if (opt.update) {
	const settings = { window: WINDOW, reserve: RESERVE, limits: meta.limits, seed: SEED, stride: STRIDE };
	writeFileSync(BASELINE, `${JSON.stringify({ settings, results: Object.fromEntries(results.map((r) => [key(r), stable(r)])) }, null, "\t")}\n`);
	console.log(`\nwrote ${BASELINE}`);
}
if (opt.check) {
	const base = JSON.parse(readFileSync(BASELINE, "utf8"));
	if (JSON.stringify(base.settings) !== JSON.stringify({ window: WINDOW, reserve: RESERVE, limits: meta.limits, seed: SEED, stride: STRIDE })) fail("--check needs the settings the baseline was made with");
	const worse = [];
	let changed = 0;
	for (const r of results) {
		const b = base.results[key(r)];
		if (!b) continue;
		const s = stable(r);
		if (JSON.stringify(b) !== JSON.stringify(s)) changed++;
		if (s.retained < b.retained || s.stale > b.stale || s.overflow > b.overflow || s.prefix < b.prefix - 0.02) worse.push(`${key(r)}: ${JSON.stringify(b)} -> ${JSON.stringify(s)}`);
	}
	const missing = Object.keys(base.results).filter((k) => !results.some((r) => key(r) === k));
	if (missing.length) worse.push(`not run: ${missing.join(", ")}`);
	console.log(`\ncheck: ${changed} of ${results.length} results differ from the baseline, ${worse.length} worse`);
	if (worse.length) {
		console.error(worse.join("\n"));
		process.exit(1);
	}
}

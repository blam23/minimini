#!/usr/bin/env node
/**
 * Replay recorded Pi sessions through the real minimini extension and report
 * what the llama.cpp prompt cache would have paid. Use it to compare profiles
 * and settings on YOUR sessions before trusting them.
 *
 *   node tools/replay.mjs <session.jsonl>... [options]
 *
 *   --window N     context window in tokens (default 32768)
 *   --trigger F    start compacting above this fraction of the window (default 0.6)
 *   --target F     compact down to this fraction (default 0.45)
 *   --config FILE  minimini TOML profile (default: built-in)
 *   --cap N        capChars setting of the extension (default 0)
 *   --hold 0|1     extension `hold` setting (default: the extension's default)
 *   --system N     assumed system-prompt tokens (default 900)
 *   --verbose      one line per turn
 *
 * Sessions are Pi's own files (~/.pi/agent/sessions/<project>/*.jsonl). The
 * model's behaviour is whatever it was when recorded, so this measures the
 * compaction, not how the model would have reacted to it.
 *
 * Reported per session:
 *   moved      turns where text the server had already cached had to change
 *   wasted     tokens re-processed only because the prefix changed (new tool
 *              output, which any strategy must pay for, is not counted)
 *   reread     times the model re-read a file whose earlier read was still
 *              visible (verbatim) vs already a stub; a stub tells the model to
 *              re-read, which is how read loops start
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const files = [];
const opt = {};
for (let i = 0; i < argv.length; i++) {
	if (!argv[i].startsWith("--")) { files.push(argv[i]); continue; }
	const k = argv[i].slice(2);
	if (k === "verbose") opt.verbose = true;
	else opt[k] = argv[++i];
}
if (!files.length) {
	console.error("usage: node tools/replay.mjs <session.jsonl>... [--window N] [--trigger F] [--target F] [--config FILE] [--cap N] [--hold 0|1] [--system N] [--verbose]");
	process.exit(2);
}
const WINDOW = Number(opt.window ?? 32768);
const SYSTEM = Number(opt.system ?? 900);
const exe = process.platform === "win32" ? "minimini.exe" : "minimini";
const BIN = process.env.MINIMINI_BIN || join(ROOT, "target", "release", exe);
if (!existsSync(BIN)) { console.error(`minimini binary not found: ${BIN} (cargo build --release)`); process.exit(1); }

// Settings for the extension, via its own settings file.
const local = { debug: false, trigger: Number(opt.trigger ?? 0.6), target: Number(opt.target ?? 0.45) };
if (opt.config) local.config = resolve(opt.config);
if (opt.cap) local.capChars = Number(opt.cap);
if (opt.hold !== undefined) local.hold = opt.hold === "1" || opt.hold === "true";
const dir = mkdtempSync(join(tmpdir(), "minimini-replay-"));
writeFileSync(join(dir, "local.json"), JSON.stringify(local));
process.env.MINIMINI_LOCAL = join(dir, "local.json");
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
process.env.MINIMINI_BIN = BIN;
for (const k of ["MINIMINI_CONFIG", "MINIMINI_TRIGGER", "MINIMINI_TARGET", "MINIMINI_CAP_CHARS", "MINIMINI_DEBUG", "MINIMINI_HOLD", "MINIMINI_TOOLS_ALLOWANCE", "MINIMINI_IMAGE_TOKENS"]) delete process.env[k];
const { default: ext } = await import(new URL(`file:///${join(ROOT, "integrations", "pi", "minimini.ts").replace(/\\/g, "/")}`).href);

function countTokens(messages) {
	if (!messages.length) return 0;
	const args = ["count"];
	if (local.config) args.push("--config", local.config);
	const r = spawnSync(BIN, args, { input: JSON.stringify({ messages }), encoding: "utf8", maxBuffer: 1 << 28 });
	const m = /total tokens \(incl\. overhead\): (\d+)/.exec(r.stdout);
	return m ? Number(m[1]) : 0;
}
const text = (m) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((p) => p.text ?? "").join(""));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// The extension's handler is async; drive it sequentially.
async function run(file) {
	const msgs = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === "message").map((e) => e.message);
	const handlers = {};
	ext({ on: (ev, h) => ((handlers[ev] ??= []).push(h), () => {}) });
	let lastTokens = 0;
	const ctx = () => ({
		model: { provider: "replay", id: "model", contextWindow: WINDOW },
		getContextUsage: () => ({ tokens: lastTokens }),
		getSystemPrompt: () => "x".repeat(SYSTEM * 4),
		ui: { notify() {} },
		signal: undefined,
	});
	const s = { turns: 0, moved: 0, wasted: 0, promptSum: 0, promptMax: 0, rereadVisible: 0, rereadStub: 0, over: 0, compacted: 0 };
	const rows = [];
	let prevOut = null;
	const readPath = new Map(); // toolCallId -> path (all read calls so far)
	const latestRead = new Map(); // path -> toolCallId (latest completed read)
	for (let i = 0; i < msgs.length; i++) {
		const m = msgs[i];
		// Track reads as they complete (before the turn that follows them).
		if (m.role === "toolResult" && readPath.has(m.toolCallId)) latestRead.set(readPath.get(m.toolCallId), m.toolCallId);
		if (m.role !== "assistant") continue;
		s.turns++;
		const list = msgs.slice(0, i);
		let out = list;
		for (const h of handlers.context) {
			const r = await h({ messages: list }, ctx());
			if (r?.messages) out = r.messages;
		}
		if (out !== list) s.compacted++;
		const prompt = countTokens(out) + SYSTEM;
		s.promptSum += prompt;
		s.promptMax = Math.max(s.promptMax, prompt);
		if (prompt > WINDOW) s.over++;
		// Cache: how much of the previous output (+ the two messages appended since) is unchanged?
		let common = 0;
		let wasted = 0;
		if (prevOut) {
			while (common < Math.min(prevOut.length, out.length) && same(prevOut[common], out[common])) common++;
			if (common < prevOut.length) {
				s.moved++;
				// Everything from the first changed message on is re-processed; the appended
				// messages (the previous reply and its tool result) would be paid anyway.
				const appended = list.slice(-2);
				wasted = Math.max(0, countTokens(out.slice(common)) - countTokens(appended));
				s.wasted += wasted;
			}
		}
		// Re-reads: does this turn re-read a file whose earlier read is still verbatim?
		for (const p of m.content ?? []) {
			if (p.type !== "toolCall") continue;
			if (p.name === "read" && p.arguments?.path) {
				const path = p.arguments.path;
				const prev = latestRead.get(path);
				if (prev) {
					const earlier = out.find((x) => x.role === "toolResult" && x.toolCallId === prev);
					if (earlier) (text(earlier).startsWith("[minimini") ? (s.rereadStub++) : (s.rereadVisible++));
					else s.rereadStub++; // the whole step was dropped
				}
				readPath.set(p.id, path);
			}
		}
		rows.push({ turn: s.turns, raw: countTokens(list) + SYSTEM, prompt, moved: prevOut && common < prevOut.length, wasted });
		lastTokens = prompt;
		prevOut = out;
	}
	return { s, rows };
}

const total = { turns: 0, moved: 0, wasted: 0, promptSum: 0, rereadVisible: 0, rereadStub: 0, over: 0 };
for (const f of files) {
	const { s, rows } = await run(f);
	if (opt.verbose) for (const r of rows) console.log(`  turn ${String(r.turn).padStart(3)}  raw ${String(r.raw).padStart(6)} -> prompt ${String(r.prompt).padStart(6)}${r.moved ? `  MOVED, ~${r.wasted} tokens re-processed` : ""}`);
	const name = f.split(/[\\/]/).slice(-2).join("/");
	console.log(`${name}`);
	console.log(
		`  ${s.turns} turns | prompt avg ${Math.round(s.promptSum / s.turns)} max ${s.promptMax} (window ${WINDOW}${s.over ? `, OVER on ${s.over}` : ""}) | compacted ${s.compacted}` +
			`\n  moved ${s.moved} turns | wasted ${s.wasted} tokens (${(s.wasted / Math.max(1, s.turns)).toFixed(0)}/turn, ~${(s.wasted / 1900).toFixed(0)} s of prefill at 1900 tok/s)` +
			`\n  re-reads of a file: ${s.rereadVisible + s.rereadStub} (earlier read still visible: ${s.rereadVisible}, already a stub: ${s.rereadStub})`,
	);
	for (const k of Object.keys(total)) total[k] += s[k] ?? 0;
}
if (files.length > 1) {
	console.log(`ALL  ${total.turns} turns | moved ${total.moved} | wasted ${total.wasted} tokens | re-reads visible ${total.rereadVisible} / stub ${total.rereadStub}`);
}

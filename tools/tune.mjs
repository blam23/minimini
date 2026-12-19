#!/usr/bin/env node
/**
 * minimini tune: build a profile for YOUR model + harness by measuring it.
 *
 * Works against any OpenAI-compatible endpoint (LM Studio, llama.cpp,
 * Ollama, vLLM). Zero dependencies; Node 22+.
 *
 *   node tools/tune.mjs --base http://127.0.0.1:1234/v1 --name gemma4-lmstudio
 *   node tools/tune.mjs --base ... --tools tools.json     # tool names from a request
 *
 * What it does (nothing here needs an LLM except step 3):
 *   1. calibrate  sends synthetic sessions with max_tokens=1 and fits
 *                 real prompt_tokens = scale * heuristic + overhead * messages.
 *   2. cache      times prompt edits near the start vs the end to learn how
 *                 rigid the server's prefix cache is (hybrid/SWA models are
 *                 rigid), which decides how rarely compaction should move.
 *   3. tools      asks the local model to sort the harness's tool names into
 *                 read / write / shell. Output is validated against the real
 *                 tool list, and shown to you, never trusted blindly.
 *   4. emit       writes profiles/<name>.toml and checks it with the binary.
 *
 * Flags: --base URL  --model ID  --api-key KEY  --name NAME  --bin PATH
 *        --tools FILE (OpenAI `tools` array, or a request body containing it)
 *        --window N (context tokens per slot; default: probe sizes stay small)
 *        --skip-cache  --skip-tools  --out FILE  --yes (no prompts)
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const args = (() => {
	const a = process.argv.slice(2);
	const o = {};
	for (let i = 0; i < a.length; i++) {
		if (!a[i].startsWith("--")) continue;
		const k = a[i].slice(2);
		const next = a[i + 1];
		if (next === undefined || next.startsWith("--")) o[k] = true;
		else (o[k] = next), i++;
	}
	return o;
})();

const BASE = String(args.base ?? process.env.MINIMINI_TUNE_BASE ?? "http://127.0.0.1:1234/v1").replace(/\/$/, "");
const KEY = args["api-key"] ?? process.env.MINIMINI_TUNE_KEY ?? "";
const NAME = String(args.name ?? "tuned");
const exe = process.platform === "win32" ? "minimini.exe" : "minimini";
const BIN = String(args.bin ?? join(ROOT, "target", "release", exe));
const log = (...m) => console.error(...m);

if (!existsSync(BIN)) {
	log(`minimini binary not found at ${BIN}. Run: cargo build --release`);
	process.exit(1);
}

function mm(cmdArgs, input) {
	const r = spawnSync(BIN, cmdArgs, { input, encoding: "utf8", maxBuffer: 1 << 28 });
	if (r.status !== 0) throw new Error(`minimini ${cmdArgs.join(" ")} failed: ${r.stderr}`);
	return r.stdout;
}

async function chat(body) {
	const t0 = performance.now();
	const res = await fetch(`${BASE}/chat/completions`, {
		method: "POST",
		headers: { "content-type": "application/json", ...(KEY ? { authorization: `Bearer ${KEY}` } : {}) },
		body: JSON.stringify(body),
	});
	const ms = performance.now() - t0;
	const text = await res.text();
	if (!res.ok) throw new Error(`${res.status} from server: ${text.slice(0, 300)}`);
	return { json: JSON.parse(text), ms };
}

async function pickModel() {
	if (args.model) return String(args.model);
	const res = await fetch(`${BASE}/models`, { headers: KEY ? { authorization: `Bearer ${KEY}` } : {} });
	const ids = (await res.json()).data.map((m) => m.id).filter((id) => !/embed/i.test(id));
	if (!ids.length) throw new Error("no chat model found; pass --model");
	return ids[0];
}

/** Heuristic token count and message count of a message list, with neutral config. */
function heuristic(messages) {
	const out = mm(["count"], JSON.stringify(messages));
	const total = Number(/total tokens \(incl\. overhead\): (\d+)/.exec(out)[1]);
	const n = Number(/messages: (\d+)/.exec(out)[1]);
	return { total, n };
}

/** Context window per slot, from --window or llama.cpp's /props; Infinity if unknown. */
async function contextWindow() {
	if (args.window) return Number(args.window);
	try {
		const origin = new URL(BASE).origin;
		const res = await fetch(`${origin}/props`, { headers: KEY ? { authorization: `Bearer ${KEY}` } : {} });
		if (res.ok) {
			const n = (await res.json())?.default_generation_settings?.n_ctx;
			if (Number.isFinite(n) && n > 0) return n;
		}
	} catch {
		// not llama.cpp, or unreachable: no limit known
	}
	return Infinity;
}

// ---------------------------------------------------------------- 1. calibrate
async function calibrate(model, window) {
	log("\n[1/4] calibrating token counter against the server...");
	if (Number.isFinite(window)) log(`  context window ${window} tokens: skipping sessions that would not fit`);
	const rows = [];
	for (const [steps, seed] of [[1, 1], [3, 2], [6, 3], [12, 4], [24, 5], [40, 6]]) {
		const messages = JSON.parse(mm(["synth", "--steps", String(steps), "--seed", String(seed)]));
		const h = heuristic(messages);
		// Real counts run up to ~15% above the heuristic; keep a safe margin.
		if (h.total * 1.15 > window * 0.85) continue;
		const { json } = await chat({ model, messages, max_tokens: 1, temperature: 0 });
		rows.push({ h: h.total, n: h.n, real: json.usage.prompt_tokens });
		log(`  ${String(h.n).padStart(3)} msgs  heuristic ${String(h.total).padStart(6)}  real ${String(json.usage.prompt_tokens).padStart(6)}`);
	}
	if (rows.length < 3) throw new Error("context window too small to calibrate; raise it or pass --window");
	// least squares: real = scale*h + overhead*n  (2x2 normal equations)
	let hh = 0, hn = 0, nn = 0, hr = 0, nr = 0;
	// Weighted by 1/real^2 so the fit minimises RELATIVE error; otherwise the
	// largest sessions dominate and the per-message overhead is lost.
	for (const r of rows) {
		const w = 1 / (r.real * r.real);
		hh += w * r.h * r.h;
		hn += w * r.h * r.n;
		nn += w * r.n * r.n;
		hr += w * r.h * r.real;
		nr += w * r.n * r.real;
	}
	const det = hh * nn - hn * hn;
	let scale = (hr * nn - nr * hn) / det;
	let overhead = (nr * hh - hr * hn) / det;
	if (!(scale > 0.3 && scale < 3) || !(overhead >= 0)) {
		// ill-conditioned fit: fall back to scale-only through the origin
		scale = hr / hh;
		overhead = 0;
	}
	const errs = rows.map((r) => Math.abs(scale * r.h + overhead * r.n - r.real) / r.real).sort((a, b) => a - b);
	const median = errs[Math.floor(errs.length / 2)];
	log(`  fit: scale ${scale.toFixed(3)}, overhead ${overhead.toFixed(1)}/msg, median error ${(median * 100).toFixed(1)}%, worst ${(errs.at(-1) * 100).toFixed(1)}%`);
	return { scale: +scale.toFixed(2), overhead: Math.round(overhead), median, worst: errs.at(-1) };
}

// -------------------------------------------------------------------- 2. cache
function filler(tag, tokens) {
	// Deterministic, non-repeating text so the server cannot trivially cache it.
	let s = "";
	let i = 0;
	while (s.length < tokens * 3.2) s += `${tag}${i++}: the quick brown fox ${(i * 2654435761) % 99991} jumps over lazy dog ${(i * 40503) % 7919}.\n`;
	return s;
}

async function timed(model, userText) {
	const { json, ms } = await chat({
		model,
		messages: [{ role: "user", content: userText }],
		max_tokens: 1,
		temperature: 0,
	});
	return { ms, tokens: json.usage.prompt_tokens };
}

async function cacheProbe(model, window) {
	log("\n[2/4] probing prefix-cache behaviour (timing based)...");
	const N = Math.min(Number(args["probe-tokens"] ?? 4000), Number.isFinite(window) ? Math.floor(window * 0.3) : Infinity);
	const base = filler("A", N);
	const half = Math.floor(base.length / 2);
	// Cold cost: a never-seen prompt.
	const cold = await timed(model, filler("Z", N) + "?");
	await timed(model, base + "?"); // prime
	const warm = await timed(model, base + "?"); // fully cached
	// Edit late (last 5%) vs early (first 5%) vs middle.
	const edit = (at) => base.slice(0, at) + "#EDIT#" + base.slice(at);
	const late = await timed(model, edit(Math.floor(base.length * 0.95)) + "?");
	await timed(model, base + "?"); // restore cache state
	const mid = await timed(model, edit(half) + "?");
	await timed(model, base + "?");
	const early = await timed(model, edit(Math.floor(base.length * 0.05)) + "?");
	const span = Math.max(cold.ms - warm.ms, 1);
	const frac = (t) => Math.min(1.2, Math.max(0, (t.ms - warm.ms) / span));
	log(`  ${cold.tokens} tokens: cold ${cold.ms.toFixed(0)} ms, warm ${warm.ms.toFixed(0)} ms`);
	log(`  recompute fraction after an edit at 5%: ${frac(early).toFixed(2)}, 50%: ${frac(mid).toFixed(2)}, 95%: ${frac(late).toFixed(2)}`);
	// A flexible cache recomputes roughly (1 - position) of the prompt.
	// A rigid one (hybrid/recurrent or SWA without a nearby checkpoint)
	// recomputes about everything regardless of where the edit was.
	// An edit in the MIDDLE of the prompt is the discriminator: a flexible cache redoes about half, a rigid one almost all.
	const rigid = frac(mid) > 0.8 || frac(late) > 0.6;
	const signal = cold.ms - warm.ms > 150;
	if (!signal) log("  (prompt processing too fast to measure reliably; assuming flexible. Re-run with --probe-tokens 8000)");
	log(`  verdict: ${rigid ? "RIGID (an edit mid-prompt recomputes most of it)" : "flexible (recompute is proportional to what comes after the edit)"}`);
	return { rigid: signal && rigid, early: frac(early), mid: frac(mid), late: frac(late), signal };
}

// -------------------------------------------------------------------- 3. tools
const BUILTIN = {
	read: ["read", "read_file", "view", "cat", "open_file", "Read"],
	write: ["write", "edit", "write_file", "edit_file", "apply_patch", "str_replace", "str_replace_editor", "create_file", "Write", "Edit", "MultiEdit"],
	shell: ["bash", "shell", "exec", "run", "run_command", "terminal", "Bash"],
};

function loadTools() {
	if (!args.tools) return null;
	const j = JSON.parse(readFileSync(String(args.tools), "utf8"));
	const arr = Array.isArray(j) ? j : j.tools;
	if (!Array.isArray(arr)) throw new Error("--tools file must be an array of tools or an object with `tools`");
	return arr.map((t) => ({
		name: t.function?.name ?? t.name,
		description: (t.function?.description ?? t.description ?? "").slice(0, 300),
		params: Object.keys(t.function?.parameters?.properties ?? t.parameters?.properties ?? t.input_schema?.properties ?? {}),
	})).filter((t) => t.name);
}

async function classifyTools(model, tools) {
	log(`\n[3/4] asking ${model} to classify ${tools.length} tools...`);
	const listing = tools.map((t) => `- ${t.name}(${t.params.join(", ")}): ${t.description}`).join("\n");
	const prompt = `Classify each tool of a coding agent into exactly one category:
"read": only reads existing file contents (cat, view, open file).
"write": creates or modifies files (write, edit, patch, replace).
"shell": runs shell commands or code.
"other": everything else (search, web, listing, memory, planning, ...).
Then name, for read/write tools, which argument holds the file path, and for shell tools which argument holds the command.

Tools:
${listing}

Reply with ONLY JSON: {"tools":[{"name":"...","category":"read|write|shell|other","path_arg":"... or null","command_arg":"... or null"}]}`;
	// Reasoning models spend tokens thinking first, so allow plenty and retry
	// once with more room if the answer was cut off.
	let parsed;
	for (const budget of [6000, 16000]) {
		const { json } = await chat({
			model,
			messages: [{ role: "user", content: prompt }],
			temperature: 0,
			max_tokens: budget,
		});
		const choice = json.choices[0];
		const text = choice.message.content ?? "";
		const m = /\{[\s\S]*\}/.exec(text);
		try {
			if (m) parsed = JSON.parse(m[0]);
		} catch {
			// fall through to the diagnostic below
		}
		if (parsed) break;
		log(`  no usable JSON (finish_reason=${choice.finish_reason}, ${json.usage.completion_tokens} tokens, content: ${JSON.stringify(text.slice(0, 120))})`);
		if (choice.finish_reason !== "length") break;
	}
	if (!parsed) throw new Error("model did not return JSON");
	const known = new Map(tools.map((t) => [t.name, t]));
	const out = { read: [], write: [], shell: [], path_keys: new Set(), command_keys: new Set(), rejected: [] };
	for (const t of parsed.tools ?? []) {
		const spec = known.get(t.name);
		if (!spec) { out.rejected.push(`${t.name} (not a real tool)`); continue; }
		if (!["read", "write", "shell"].includes(t.category)) continue;
		// Validate the model's claims against the real schema.
		if (t.path_arg && !spec.params.includes(t.path_arg)) { out.rejected.push(`${t.name}.${t.path_arg} (no such argument)`); t.path_arg = null; }
		if (t.command_arg && !spec.params.includes(t.command_arg)) { out.rejected.push(`${t.name}.${t.command_arg} (no such argument)`); t.command_arg = null; }
		out[t.category].push(t.name);
		if (t.path_arg && t.category !== "shell") out.path_keys.add(t.path_arg);
		if (t.command_arg && t.category === "shell") out.command_keys.add(t.command_arg);
	}
	return out;
}

// --------------------------------------------------------------------- 4. emit
function toml(list) {
	return `[${list.map((s) => JSON.stringify(s)).join(", ")}]`;
}

function emit(model, cal, cache, tools) {
	const rigid = cache?.rigid;
	const lines = [];
	lines.push(`# ${model} via ${BASE}`);
	lines.push(`# Generated by tools/tune.mjs on ${new Date().toISOString().slice(0, 10)}.`);
	lines.push(`# Token fit: real = ${cal.scale} * heuristic + ${cal.overhead} per message`);
	lines.push(`# (median error ${(cal.median * 100).toFixed(1)}%, worst ${(cal.worst * 100).toFixed(1)}% over 6 sessions).`);
	if (cache?.signal) {
		lines.push(`# Cache probe: recompute after an edit at 5%/50%/95% of the prompt was`);
		lines.push(`# ${cache.early.toFixed(2)}/${cache.mid.toFixed(2)}/${cache.late.toFixed(2)} of a cold prompt => ${rigid ? "rigid" : "flexible"} cache.`);
	}
	lines.push("");
	lines.push('mode = "stable"');
	lines.push(`message_overhead = ${cal.overhead}`);
	lines.push("");
	lines.push("[tokens]");
	lines.push(`scale = ${cal.scale}`);
	lines.push("");
	lines.push("[stable]");
	lines.push("quantum_steps = 8");
	if (rigid) {
		lines.push("# Rigid cache: any change to earlier history recomputes most of the prompt,");
		lines.push("# so compact rarely and deeply.");
		lines.push("low_water = 0.4");
		lines.push("drop_low_water = 0.4");
	} else {
		lines.push("low_water = 0.75");
		lines.push("drop_low_water = 0.6");
	}
	if (tools && (tools.read.length || tools.write.length || tools.shell.length)) {
		lines.push("");
		lines.push("# Classified by the local model, then validated against the real tool list.");
		lines.push("[tools]");
		if (tools.read.length) lines.push(`read = ${toml(tools.read)}`);
		if (tools.write.length) lines.push(`write = ${toml(tools.write)}`);
		if (tools.shell.length) lines.push(`shell = ${toml(tools.shell)}`);
		const defaults = new Set(["path", "file_path", "filePath", "filename", "file"]);
		const pk = [...tools.path_keys];
		if (pk.length) lines.push(`path_keys = ${toml([...new Set([...pk, ...defaults])])}`);
		const ck = [...tools.command_keys];
		if (ck.length) lines.push(`command_keys = ${toml([...new Set([...ck, "command", "cmd", "script"])])}`);
	}
	return lines.join("\n") + "\n";
}

// ------------------------------------------------------------------------ main
const model = await pickModel();
log(`endpoint ${BASE}\nmodel    ${model}`);
const window = await contextWindow();
const cal = await calibrate(model, window);
const cache = args["skip-cache"] ? null : await cacheProbe(model, window);
let tools = null;
if (!args["skip-tools"]) {
	const specs = loadTools();
	if (!specs) log("\n[3/4] skipped: pass --tools <file> (tools array from a captured request) to classify tool names.");
	else {
		try {
			tools = await classifyTools(model, specs);
			for (const c of ["read", "write", "shell"]) log(`  ${c.padEnd(5)} ${tools[c].join(", ") || "-"}`);
			if (tools.rejected.length) log(`  rejected claims: ${tools.rejected.join("; ")}`);
		} catch (e) {
			log(`  tool classification failed (${e.message}); falling back to built-in names`);
		}
	}
}

const outPath = String(args.out ?? join(ROOT, "profiles", `${NAME}.toml`));
const text = emit(model, cal, cache, tools);
writeFileSync(outPath, text);
// Validate with the real parser.
mm(["count", "--config", outPath], JSON.stringify(JSON.parse(mm(["synth", "--steps", "2"]))));
log(`\n[4/4] wrote ${outPath} (validated by minimini)\n`);
console.log(text);

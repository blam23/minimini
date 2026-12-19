/**
 * minimini compaction for Pi (https://pi.dev) — LLM-free, cache-stable.
 *
 * Hooks Pi's per-request `context` event: before every LLM call the message
 * list is piped through `minimini compact --mode stable`, which masks old
 * tool output, drops stale reasoning, dedupes repeated calls and appends a
 * deterministic note of files/commands. Nothing in the session file changes;
 * only what is sent to the model.
 *
 * Stable mode keeps the compacted prefix byte-identical between calls (the
 * cutoff only moves in quantized jumps), so llama.cpp / LM Studio prefix
 * caches stay warm. The cutoff from each call is fed back via
 * `--prev-cutoff`.
 *
 * Install (works for plain `pi` and `unsloth start pi`, which links
 * ~/.pi/agent/extensions into its own agent dir): put a one-line shim in
 * ~/.pi/agent/extensions/minimini.ts:
 *
 *   export { default } from "/path/to/minimini/integrations/pi/minimini.ts";
 *
 * Settings come from, in order: MINIMINI_* environment variables, then
 * `minimini.local.json` next to this file (gitignored), then defaults.
 *
 * Per-model profiles: a `profiles` array in minimini.local.json picks settings
 * from the active model. The first entry whose `match` (a case-insensitive
 * regex tested against "provider/id") fits the model wins; its fields override
 * the top-level ones, and env vars still override both. Switching models
 * (model_select) re-resolves everything and forgets the compaction boundaries.
 *
 *   { "profiles": [
 *     { "name": "gemma4", "match": "gemma", "config": "/path/gemma4-llamacpp.toml",
 *       "trigger": 0.75, "target": 0.6, "capChars": 12000 },
 *     { "name": "qwen4",  "match": "qwen|unsloth", "config": "/path/qwen4-unsloth.toml" } ] }
 *
 *   hold / MINIMINI_HOLD       1 (default): once compacting, keep the compaction
 *                              boundaries until the prompt is back at the
 *                              trigger level, so the server's prompt cache is
 *                              rewritten less often. 0: move them whenever the
 *                              prompt exceeds the target.
 *   takeover / MINIMINI_TAKEOVER
 *                              1 (default): cancel Pi's own threshold-triggered
 *                              compaction (an LLM summary of the whole history,
 *                              which fires at window - 16384 tokens, usually
 *                              before minimini's trigger). Manual /compact and
 *                              overflow recovery are left alone. 0: leave Pi's
 *                              compaction on.
 *   MINIMINI_LOCAL             use this settings file instead of the one next
 *                              to this extension (tests, per-project setups)
 *
 *   bin / MINIMINI_BIN         binary (default: ../../target/release/minimini
 *                              next to this file if built, else "minimini")
 *   config / MINIMINI_CONFIG   TOML profile (optional)
 *   trigger / MINIMINI_TRIGGER start compacting above this fraction of the
 *                              context window (default 0.6)
 *   target / MINIMINI_TARGET   compact the message history to this fraction
 *                              of the window (default 0.45); the system
 *                              prompt is subtracted
 *   timeout / MINIMINI_TIMEOUT ms before giving up and sending the original
 *                              (default 5000)
 *   debug / MINIMINI_DEBUG     notify after each compaction
 *   capChars / MINIMINI_CAP_CHARS
 *                              also run minimini below the trigger when any
 *                              tool result is longer than this many characters,
 *                              so a profile's `cap` stage can shorten it as it
 *                              arrives (default 0 = off)
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function hereDir(): string {
	try {
		return dirname(fileURLToPath(import.meta.url));
	} catch {
		// CommonJS-style loaders
		return typeof __dirname === "string" ? __dirname : process.cwd();
	}
}

const HERE = hereDir();

function localSettings(): Record<string, unknown> {
	const p = process.env.MINIMINI_LOCAL || join(HERE, "minimini.local.json");
	try {
		return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : {};
	} catch {
		return {};
	}
}

const LOCAL = localSettings();

function defaultBin(): string {
	const exe = process.platform === "win32" ? "minimini.exe" : "minimini";
	const built = join(HERE, "..", "..", "target", "release", exe);
	return existsSync(built) ? built : "minimini";
}

export interface Settings {
	bin: string;
	config?: string;
	trigger: number;
	target: number;
	timeoutMs: number;
	debug: boolean;
	capChars: number;
	/** Send --hold so boundaries are kept until the prompt reaches the trigger level. */
	hold: boolean;
	/** Cancel Pi's own threshold-triggered (LLM summary) compaction; minimini manages the context. */
	takeover: boolean;
}

export interface ModelLike {
	provider?: string;
	id?: string;
}

const num = (v: string | undefined, fallback: number): number => {
	const n = Number(v);
	return v !== undefined && Number.isFinite(n) ? n : fallback;
};

/**
 * Settings for the active model. Per field: MINIMINI_* environment variable,
 * then the first entry of `profiles` whose `match` (a case-insensitive regex
 * tested against "provider/id") fits the model, then the top-level setting in
 * minimini.local.json, then the default. A `profiles` entry may set config,
 * trigger, target, capChars, timeout, debug, bin and name.
 */
export function resolveSettings(
	model: ModelLike | undefined,
	local: Record<string, unknown>,
	environment: Record<string, string | undefined>,
): { settings: Settings; profile?: string } {
	const key = `${model?.provider ?? ""}/${model?.id ?? ""}`;
	let entry: Record<string, unknown> | undefined;
	if (Array.isArray(local.profiles)) {
		for (const p of local.profiles as Array<Record<string, unknown>>) {
			try {
				if (p && typeof p.match === "string" && new RegExp(p.match, "i").test(key)) {
					entry = p;
					break;
				}
			} catch {
				// an invalid regex never matches
			}
		}
	}
	const get = (envName: string, k: string): string | undefined => {
		const v = environment[envName] ?? (entry?.[k] as unknown) ?? local[k];
		return v === undefined || v === null || v === "" ? undefined : String(v);
	};
	const timeout = num(get("MINIMINI_TIMEOUT", "timeout"), 5000);
	const cap = num(get("MINIMINI_CAP_CHARS", "capChars"), 0);
	return {
		settings: {
			bin: get("MINIMINI_BIN", "bin") ?? defaultBin(),
			config: get("MINIMINI_CONFIG", "config"),
			trigger: num(get("MINIMINI_TRIGGER", "trigger"), 0.6),
			target: num(get("MINIMINI_TARGET", "target"), 0.45),
			timeoutMs: timeout > 0 ? timeout : 5000,
			debug: ["1", "true"].includes(String(get("MINIMINI_DEBUG", "debug") ?? "").toLowerCase()),
			capChars: cap > 0 ? cap : 0,
			hold: !["0", "false"].includes(String(get("MINIMINI_HOLD", "hold") ?? "1").toLowerCase()),
			takeover: !["0", "false"].includes(String(get("MINIMINI_TAKEOVER", "takeover") ?? "1").toLowerCase()),
		},
		profile: entry ? String(entry.name ?? entry.match) : undefined,
	};
}
/** Rough allowance for tool schemas, which are not part of the message list. */
const TOOLS_ALLOWANCE = 2000;

interface Report {
	tokens_before: number;
	tokens_after: number;
	goal: number;
	met: boolean;
	cutoff_step: number;
	drop_step: number;
	stability_broken: boolean;
	micros: number;
}

function runCompactor(settings: Settings, payload: string, args: string[], signal?: AbortSignal): Promise<{ out: string; report?: Report }> {
	return new Promise((resolve, reject) => {
		const child = spawn(settings.bin, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		const maxOut = Math.max(payload.length * 2, 1 << 20);
		const maxErr = 1 << 20;
		let outBytes = 0;
		let errBytes = 0;
		let settled = false;
		const cleanup = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		};
		const fail = (e: Error) => {
			if (settled) return;
			settled = true;
			cleanup();
			child.kill();
			reject(e);
		};
		const timer = setTimeout(() => fail(new Error(`minimini timed out after ${settings.timeoutMs}ms`)), settings.timeoutMs);
		const onAbort = () => fail(new Error("minimini aborted"));
		signal?.addEventListener("abort", onAbort, { once: true });
		child.stdout.on("data", (d: Buffer) => {
			outBytes += d.length;
			if (outBytes > maxOut) return fail(new Error("minimini stdout exceeded size limit"));
			out.push(d);
		});
		child.stderr.on("data", (d: Buffer) => {
			errBytes += d.length;
			if (errBytes <= maxErr) err.push(d);
		});
		child.on("error", (e) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(e);
		});
		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			cleanup();
			const stderr = Buffer.concat(err).toString("utf8").trim();
			if (code !== 0) return reject(new Error(`minimini exited ${code}: ${stderr}`));
			let report: Report | undefined;
			const last = stderr.split("\n").pop();
			try {
				report = last ? JSON.parse(last) : undefined;
			} catch {
				// ignore
			}
			resolve({ out: Buffer.concat(out).toString("utf8"), report });
		});
		child.stdin.on("error", () => {}); // reported via close/error
		child.stdin.end(payload);
	});
}

/** Characters of message content the model sees (text, reasoning, tool
 * calls and results), ignoring Pi metadata such as usage and timestamps. */
function visibleChars(messages: unknown[]): number {
	let n = 0;
	for (const m of messages as Array<Record<string, unknown>>) {
		const c = m.content;
		if (typeof c === "string") n += c.length;
		else if (Array.isArray(c)) {
			for (const p of c as Array<Record<string, unknown>>) {
				if (typeof p.text === "string") n += p.text.length;
				if (typeof p.thinking === "string") n += p.thinking.length;
				if (p.arguments !== undefined) n += JSON.stringify(p.arguments).length;
			}
		}
		for (const k of ["output", "summary", "command"]) if (typeof m[k] === "string") n += (m[k] as string).length;
	}
	return n;
}

/** Whether any single tool result is longer than `limit` characters. */
function hasHugeResult(messages: unknown[], limit: number): boolean {
	for (const m of messages as Array<Record<string, unknown>>) {
		if (m.role === "toolResult" && Array.isArray(m.content)) {
			let n = 0;
			for (const p of m.content as Array<Record<string, unknown>>) if (typeof p.text === "string") n += p.text.length;
			if (n > limit) return true;
		}
		if (typeof m.output === "string" && m.output.length > limit) return true;
	}
	return false;
}

export default function (pi: ExtensionAPI) {
	// Boundaries from the previous call; undefined until compaction starts.
	let prevCutoff: number | undefined;
	let prevDrop: number | undefined;

	const reset = () => {
		prevCutoff = undefined;
		prevDrop = undefined;
	};
	// A new session, or Pi's own compaction, renumbers the history.
	pi.on("session_start", reset);
	pi.on("session_compact", reset);
	// A different model has its own cache, window and usually its own profile.
	pi.on("model_select", reset);

	// Pi compacts on its own once the context passes (window - reserveTokens,
	// 16384 by default) by asking the model for a summary: slow (it prefills
	// the whole history), lossy, and it rewrites the prompt cache. That
	// threshold sits right where minimini's trigger usually is, and Pi checks
	// first, so minimini never gets to act. While minimini manages the model,
	// cancel that threshold compaction. Manual /compact and overflow recovery
	// (the server rejected the request) stay available as safety nets.
	pi.on("session_before_compact", (event, ctx) => {
		if (event.reason !== "threshold") return;
		// Without a context window minimini does nothing, and after a failed run
		// it is not managing the context: leave Pi's own compaction as the net.
		if (!ctx?.model?.contextWindow || compactorFailed) return;
		const { settings: S } = resolveSettings(ctx?.model as ModelLike | undefined, LOCAL, process.env);
		if (!S.takeover) return;
		if (S.debug) ctx?.ui?.notify?.("minimini: skipped Pi's own threshold compaction (minimini manages the context)", "info");
		return { cancel: true };
	});
	let activeKey: string | undefined;
	// The last minimini run failed (missing binary, timeout, bad output).
	let compactorFailed = false;

	pi.on("context", async (event, ctx) => {
		const window = ctx.model?.contextWindow;
		if (!window) return;

		const { settings: S, profile } = resolveSettings(ctx.model as ModelLike | undefined, LOCAL, process.env);
		// Settings follow the model: when the model or its profile changes
		// (also without a model_select event, e.g. a restored session), the old
		// boundaries belong to another cache.
		const key = `${(ctx.model as ModelLike | undefined)?.provider ?? ""}/${(ctx.model as ModelLike | undefined)?.id ?? ""}|${profile ?? ""}`;
		if (key !== activeKey) {
			if (activeKey !== undefined) reset();
			activeKey = key;
			if (S.debug) ctx.ui.notify(`minimini: ${profile ? `profile "${profile}"` : "default settings"} for ${key.split("|")[0]}${S.config ? ` (${S.config})` : ""}`, "info");
		}

		const payload = JSON.stringify({ messages: event.messages });
		// Size of what is about to be sent. Pi's getContextUsage() reports the
		// LAST request, which minimini already shrank, while Pi's stored
		// history keeps growing - so after a reload/restart (no saved
		// boundaries) usage alone would skip compaction and overflow the
		// window. Estimate the outgoing size directly (~3 chars per token,
		// erring high) and take the larger.
		const estimate = visibleChars(event.messages) / 3;
		const used = Math.max(ctx.getContextUsage()?.tokens ?? 0, estimate);
		// Fast path: below the trigger and not yet compacting — no process spawn.
		if (prevCutoff === undefined && used < window * S.trigger && !(S.capChars && hasHugeResult(event.messages, S.capChars))) return;

		const system = Math.ceil((ctx.getSystemPrompt()?.length ?? 0) / 4);
		const target = Math.max(1024, Math.floor(window * S.target) - system - TOOLS_ALLOWANCE);
		const args = ["compact", "--mode", "stable", "--target", String(target), "--report", "-"];
		if (prevCutoff !== undefined) args.push("--prev-cutoff", String(prevCutoff));
		if (prevDrop !== undefined) args.push("--prev-drop", String(prevDrop));
		// Hysteresis: land at the target, but keep the boundaries (and with them
		// the server's prompt cache) until the prompt is back at the trigger level.
		if (S.hold && S.trigger > S.target) {
			args.push("--hold", String(Math.max(target, Math.floor(window * S.trigger) - system - TOOLS_ALLOWANCE)));
		}
		if (S.config) args.push("--config", S.config);

		try {
			const { out, report } = await runCompactor(S, payload, args, ctx.signal);
			compactorFailed = false;
			// Nothing to do yet (under the goal, no boundaries): leave Pi's list
			// untouched and keep using the fast path.
			if (report && report.cutoff_step === 0 && report.drop_step === 0 && report.tokens_after === report.tokens_before) {
				return;
			}
			const parsed = JSON.parse(out) as { messages: typeof event.messages };
			// Notify only when a boundary moves (that is when the prompt cache
			// is invalidated); every other request reuses the same prefix.
			const moved = report && (report.cutoff_step !== prevCutoff || report.drop_step !== prevDrop);
			if (report) {
				prevCutoff = report.cutoff_step;
				prevDrop = report.drop_step;
			}
			if (S.debug && report && moved) {
				ctx.ui.notify(
					`minimini: ${report.tokens_before} → ${report.tokens_after} tokens (cutoff ${report.cutoff_step}, drop ${report.drop_step}, ${(report.micros / 1000).toFixed(1)} ms${report.stability_broken ? ", cache prefix moved" : ""})`,
					"info",
				);
			}
			return { messages: parsed.messages };
		} catch (e) {
			// Never block the agent: fall back to the uncompacted context.
			if (!ctx.signal?.aborted) compactorFailed = true;
			ctx.ui.notify(`minimini failed, sending full context: ${(e as Error).message}`, "warning");
			return;
		}
	});
}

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
 *                              (default 5000); applies to each run, and an
 *                              unmet budget is retried once
 *   debug / MINIMINI_DEBUG     notify after each compaction
 *   capChars / MINIMINI_CAP_CHARS
 *                              also run minimini below the trigger when any
 *                              tool result is longer than this many characters,
 *                              so a profile's `cap` stage can shorten it as it
 *                              arrives (default 0 = off)
 *   toolsAllowance / MINIMINI_TOOLS_ALLOWANCE
 *                              tokens reserved for tool schemas (default:
 *                              measured from Pi's active tools, or 2000 when
 *                              Pi does not expose them)
 *   imageTokens / MINIMINI_IMAGE_TOKENS
 *                              tokens reserved per image (default 1200, with a
 *                              notice: the real cost depends on the model)
 *
 * Who counts what: minimini counts the message list, including the per-message
 * template overhead of its profile. The system prompt, tool schemas and images
 * are outside that count, so this extension takes them off the window once,
 * before deriving three message budgets:
 *   target <= trigger (--hold) <= hard limit (window - reservations).
 * Invalid settings fall back to their defaults and are named in a warning.
 *
 * Unmet budgets: if the stable result is above the trigger, minimini runs once
 * more in budget mode. If that misses too, a warning gives the count, and Pi's
 * own threshold compaction is allowed again until a request fits.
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
	} catch (e) {
		localError = `${p}: ${(e as Error).message}`;
		return {};
	}
}

let localError: string | undefined;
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
	/** Tokens reserved for tool schemas; undefined = measure Pi's active tools. */
	toolsAllowance?: number;
	/** Tokens reserved per image; undefined = unknown, use DEFAULT_IMAGE_TOKENS. */
	imageTokens?: number;
}

export interface ModelLike {
	provider?: string;
	id?: string;
}

/**
 * Settings for the active model. Per field: MINIMINI_* environment variable,
 * then the first entry of `profiles` whose `match` (a case-insensitive regex
 * tested against "provider/id") fits the model, then the top-level setting in
 * minimini.local.json, then the default. A `profiles` entry may set config,
 * trigger, target, capChars, timeout, debug, bin and name.
 *
 * Bad values never throw: the default is used and `problems` names the field,
 * where it came from (environment variable, profile or top level) and why.
 */
export function resolveSettings(
	model: ModelLike | undefined,
	local: Record<string, unknown>,
	environment: Record<string, string | undefined>,
): { settings: Settings; profile?: string; problems: string[] } {
	const key = `${model?.provider ?? ""}/${model?.id ?? ""}`;
	const problems: string[] = [];
	let entry: Record<string, unknown> | undefined;
	if (Array.isArray(local.profiles)) {
		for (const p of local.profiles as Array<Record<string, unknown>>) {
			try {
				if (p && typeof p.match === "string" && new RegExp(p.match, "i").test(key)) {
					entry = p;
					break;
				}
			} catch {
				problems.push(`profiles: match ${JSON.stringify(p.match)} is not a valid regex (ignored)`);
			}
		}
	}
	const get = (envName: string, k: string): string | undefined => {
		const v = environment[envName] ?? (entry?.[k] as unknown) ?? local[k];
		return v === undefined || v === null || v === "" ? undefined : String(v);
	};
	const profile = entry ? String(entry.name ?? entry.match) : undefined;
	/** Where `get` found a field, for messages. */
	const source = (envName: string, k: string): string => {
		if (environment[envName] !== undefined) return envName;
		return (entry?.[k] ?? undefined) !== undefined ? `profile "${profile}": ${k}` : k;
	};
	/** A finite number accepted by `ok`, else undefined (reported if it was set). */
	const number = (envName: string, k: string, ok: (n: number) => boolean, want: string): number | undefined => {
		const v = get(envName, k);
		if (v === undefined) return undefined;
		const n = Number(v);
		if (Number.isFinite(n) && ok(n)) return n;
		problems.push(`${source(envName, k)} must be ${want}, got ${JSON.stringify(v)} (using the default)`);
		return undefined;
	};
	const fraction = (n: number) => n > 0 && n <= 1;
	const nonNegative = (n: number) => n >= 0;
	const trigger = number("MINIMINI_TRIGGER", "trigger", fraction, "a fraction in (0, 1]") ?? 0.6;
	let target = number("MINIMINI_TARGET", "target", fraction, "a fraction in (0, 1]") ?? Math.min(0.45, trigger);
	if (target > trigger) {
		problems.push(`${source("MINIMINI_TARGET", "target")} (${target}) must not exceed trigger (${trigger}) (using ${trigger})`);
		target = trigger;
	}
	return {
		settings: {
			bin: get("MINIMINI_BIN", "bin") ?? defaultBin(),
			config: get("MINIMINI_CONFIG", "config"),
			trigger,
			target,
			timeoutMs: number("MINIMINI_TIMEOUT", "timeout", (n) => n > 0, "a positive number of milliseconds") ?? 5000,
			debug: ["1", "true"].includes(String(get("MINIMINI_DEBUG", "debug") ?? "").toLowerCase()),
			capChars: number("MINIMINI_CAP_CHARS", "capChars", nonNegative, "a number >= 0") ?? 0,
			hold: !["0", "false"].includes(String(get("MINIMINI_HOLD", "hold") ?? "1").toLowerCase()),
			takeover: !["0", "false"].includes(String(get("MINIMINI_TAKEOVER", "takeover") ?? "1").toLowerCase()),
			toolsAllowance: number("MINIMINI_TOOLS_ALLOWANCE", "toolsAllowance", nonNegative, "a number >= 0"),
			imageTokens: number("MINIMINI_IMAGE_TOKENS", "imageTokens", nonNegative, "a number >= 0"),
		},
		profile,
		problems,
	};
}

/** Allowance for tool schemas when Pi does not expose them. */
const DEFAULT_TOOLS_ALLOWANCE = 2000;
/** Reserve per image when `imageTokens` is not set. A guess: it depends on the model. */
const DEFAULT_IMAGE_TOKENS = 1200;

export interface Budgets {
	/** Where a compaction lands. */
	target: number;
	/** When one happens (`--hold`). */
	trigger: number;
	/** Window minus reservations. */
	hard: number;
}

/**
 * Message-token budgets once `reserved` tokens (system prompt, tool schemas,
 * images) are taken off the window. Undefined when nothing is left.
 */
export function budgets(window: number, S: { trigger: number; target: number }, reserved: number): Budgets | undefined {
	const hard = Math.floor(window - reserved);
	if (hard <= 0) return undefined;
	const target = Math.min(hard, Math.max(1024, Math.floor(window * S.target) - reserved));
	const trigger = Math.min(hard, Math.max(target, Math.floor(window * S.trigger) - reserved));
	return { target, trigger, hard };
}

interface Report {
	tokens_before: number;
	tokens_after: number;
	goal: number;
	met: boolean;
	cutoff_step: number;
	drop_step: number;
	stability_broken: boolean;
	micros: number;
	/** The rest is absent from older binaries. */
	target?: number;
	ceiling?: number;
	target_met?: boolean;
	within_hard_limit?: boolean;
	protected_tokens?: number;
	miss_reason?: "protected_content" | "stages_exhausted";
	recovered?: boolean;
}

type FailureKind = "cancelled" | "process" | "malformed";

/** minimini did not produce a usable result (as opposed to one that misses its budget). */
class CompactorError extends Error {
	kind: FailureKind;
	constructor(kind: FailureKind, message: string) {
		super(message);
		this.kind = kind;
	}
}

function runCompactor(settings: Settings, payload: string, args: string[], signal?: AbortSignal): Promise<{ out: string; report: Report }> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(new CompactorError("cancelled", "minimini aborted"));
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
		const timer = setTimeout(() => fail(new CompactorError("process", `minimini timed out after ${settings.timeoutMs}ms`)), settings.timeoutMs);
		const onAbort = () => fail(new CompactorError("cancelled", "minimini aborted"));
		signal?.addEventListener("abort", onAbort, { once: true });
		child.stdout.on("data", (d: Buffer) => {
			outBytes += d.length;
			if (outBytes > maxOut) return fail(new CompactorError("malformed", "minimini stdout exceeded size limit"));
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
			reject(new CompactorError("process", e.message));
		});
		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			cleanup();
			const stderr = Buffer.concat(err).toString("utf8").trim();
			if (code !== 0) return reject(new CompactorError("process", `minimini exited ${code}: ${stderr}`));
			let report: Report | undefined;
			const last = stderr.split("\n").pop();
			try {
				report = last ? JSON.parse(last) : undefined;
			} catch {
				// reported below
			}
			if (typeof report?.tokens_after !== "number" || typeof report.cutoff_step !== "number") {
				return reject(new CompactorError("malformed", "minimini produced no report"));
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

/** Images in the history. minimini passes them through without counting them. */
function countImages(messages: unknown[]): number {
	let n = 0;
	for (const m of messages as Array<Record<string, unknown>>) {
		if (Array.isArray(m.content)) for (const p of m.content as Array<Record<string, unknown>>) if (p.type === "image") n++;
	}
	return n;
}

/** Estimated tokens of the tool schemas Pi sends, or undefined if this Pi does not expose them. */
function measureTools(pi: ExtensionAPI): number | undefined {
	try {
		const api = pi as unknown as {
			getAllTools?: () => Array<{ name: string; description?: string; parameters?: unknown }>;
			getActiveTools?: () => string[];
		};
		const all = api.getAllTools?.();
		if (!Array.isArray(all) || !all.length || all.some((t) => t.parameters === undefined)) return undefined;
		const names = api.getActiveTools?.();
		const active = Array.isArray(names) ? all.filter((t) => names.includes(t.name)) : all;
		// ~3 characters per token, erring high.
		return Math.ceil(active.reduce((n, t) => n + t.name.length + (t.description ?? "").length + JSON.stringify(t.parameters).length, 0) / 3);
	} catch {
		return undefined;
	}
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

	const forget = () => {
		prevCutoff = undefined;
		prevDrop = undefined;
	};
	// The last request stayed above its budget even after a retry.
	let budgetMissed = false;
	const reset = () => {
		forget();
		budgetMissed = false;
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
		// or an unmet budget it is not managing the context: leave Pi's own
		// compaction as the net.
		if (!ctx?.model?.contextWindow || compactorFailed || budgetMissed) return;
		const { settings: S } = resolveSettings(ctx?.model as ModelLike | undefined, LOCAL, process.env);
		if (!S.takeover) return;
		if (S.debug) ctx?.ui?.notify?.("minimini: skipped Pi's own threshold compaction (minimini manages the context)", "info");
		return { cancel: true };
	});
	let activeKey: string | undefined;
	// The last minimini run failed (missing binary, timeout, bad output).
	let compactorFailed = false;
	// Unknown image cost already pointed out for this model.
	let imagesFlagged = false;

	pi.on("context", async (event, ctx) => {
		const window = ctx.model?.contextWindow;
		if (!window) return;

		const { settings: S, profile, problems } = resolveSettings(ctx.model as ModelLike | undefined, LOCAL, process.env);
		// Settings follow the model: when the model or its profile changes
		// (also without a model_select event, e.g. a restored session), the old
		// boundaries belong to another cache.
		const key = `${(ctx.model as ModelLike | undefined)?.provider ?? ""}/${(ctx.model as ModelLike | undefined)?.id ?? ""}|${profile ?? ""}`;
		if (key !== activeKey) {
			if (activeKey !== undefined) reset();
			activeKey = key;
			imagesFlagged = false;
			const bad = localError ? [localError, ...problems] : problems;
			if (bad.length) ctx.ui.notify(`minimini settings: ${bad.join("; ")}`, "warning");
			if (S.debug) ctx.ui.notify(`minimini: ${profile ? `profile "${profile}"` : "default settings"} for ${key.split("|")[0]}${S.config ? ` (${S.config})` : ""}`, "info");
		}

		// Room for what minimini does not count, deducted once, here.
		const images = countImages(event.messages);
		const imageTokens = images * (S.imageTokens ?? DEFAULT_IMAGE_TOKENS);
		if (images && S.imageTokens === undefined && !imagesFlagged) {
			imagesFlagged = true;
			ctx.ui.notify(`minimini: image cost is unknown for this model, reserving ${DEFAULT_IMAGE_TOKENS} tokens each (setting imageTokens)`, "info");
		}
		const system = Math.ceil((ctx.getSystemPrompt()?.length ?? 0) / 4);
		const tools = S.toolsAllowance ?? measureTools(pi) ?? DEFAULT_TOOLS_ALLOWANCE;
		const reserved = system + tools + imageTokens;
		const B = budgets(window, S, reserved);

		// Pi's threshold compaction is allowed again until a request fits. Say so
		// once per streak, not on every request.
		const missed = (why: string) => {
			forget();
			if (!budgetMissed || S.debug) ctx.ui.notify(`minimini: ${why}. Pi's own compaction is allowed until a request fits.`, "warning");
			budgetMissed = true;
		};
		if (!B) {
			missed(`the system prompt, tools and images need about ${reserved} tokens, which leaves nothing of the ${window}-token window for messages`);
			return;
		}

		// Size of what is about to be sent. Pi's getContextUsage() reports the
		// LAST request, which minimini already shrank, while Pi's stored
		// history keeps growing - so after a reload/restart (no saved
		// boundaries) usage alone would skip compaction and overflow the
		// window. Estimate the outgoing size directly (~3 chars per token,
		// erring high) and take the larger.
		const estimate = visibleChars(event.messages) / 3 + reserved;
		const used = Math.max(ctx.getContextUsage()?.tokens ?? 0, estimate);
		// Fast path: below the trigger and not yet compacting — no process spawn.
		if (prevCutoff === undefined && used < window * S.trigger && !(S.capChars && hasHugeResult(event.messages, S.capChars))) {
			budgetMissed = false;
			return;
		}

		const payload = JSON.stringify({ messages: event.messages });
		// Hysteresis: land at the target, but keep the boundaries (and with them
		// the server's prompt cache) until the prompt is back at the trigger level.
		const available = S.hold ? B.trigger : B.target;
		const common = ["--target", String(B.target), "--hard-limit", String(B.hard), "--report", "-"];
		if (S.config) common.push("--config", S.config);
		const args = ["compact", "--mode", "stable", ...common];
		if (prevCutoff !== undefined) args.push("--prev-cutoff", String(prevCutoff));
		if (prevDrop !== undefined) args.push("--prev-drop", String(prevDrop));
		if (available > B.target) args.push("--hold", String(available));

		type Messages = typeof event.messages;
		const invoke = async (a: string[]): Promise<{ messages: Messages; report: Report }> => {
			const { out, report } = await runCompactor(S, payload, a, ctx.signal);
			let messages: unknown;
			try {
				messages = (JSON.parse(out) as { messages?: unknown }).messages;
			} catch {
				// reported below
			}
			if (!Array.isArray(messages)) throw new CompactorError("malformed", "minimini produced no message list");
			return { messages: messages as Messages, report };
		};
		const fits = (r: Report) => r.tokens_after <= available;

		try {
			let best = await invoke(args);
			compactorFailed = false;
			if (!fits(best.report)) {
				// Checked before the "nothing changed" shortcut: an unchanged result
				// can still be too big. Budget mode is not bound to a stable prefix,
				// so it can reach further; try it once, unless protected content alone
				// is over the budget or minimini already fell back to it by itself.
				const hopeless = (best.report.protected_tokens ?? 0) > available;
				let retried = false;
				if (!hopeless && !best.report.recovered) {
					try {
						const retry = await invoke(["compact", "--mode", "budget", ...common]);
						if (retry.report.tokens_after < best.report.tokens_after) best = retry;
						retried = true;
					} catch (e) {
						if ((e as CompactorError).kind === "cancelled") throw e;
						compactorFailed = true;
						ctx.ui.notify(`minimini: retry in budget mode failed: ${(e as Error).message}`, "warning");
					}
				}
				const { tokens_after: after, tokens_before: before } = best.report;
				if (!fits(best.report)) {
					missed(
						`about ${after} message tokens, but only ${available} are available${hopeless ? " and protected content alone is larger" : retried ? ", also after a retry in budget mode" : ""}`,
					);
					// Still send the smaller history; it is closer to fitting.
					return after < before ? { messages: best.messages } : undefined;
				}
				// The stable boundaries describe a rendering that was not sent.
				forget();
				budgetMissed = false;
				if (S.debug) ctx.ui.notify(`minimini: ${before} → ${after} tokens (budget mode fallback, cache prefix moved)`, "info");
				return { messages: best.messages };
			}
			budgetMissed = false;
			const { messages, report } = best;
			// Nothing to do yet (under the goal, no boundaries): leave Pi's list
			// untouched and keep using the fast path.
			if (report.cutoff_step === 0 && report.drop_step === 0 && report.tokens_after === report.tokens_before) return;
			// Notify only when a boundary moves (that is when the prompt cache
			// is invalidated); every other request reuses the same prefix.
			const moved = report.cutoff_step !== prevCutoff || report.drop_step !== prevDrop;
			if (report.recovered) forget();
			else {
				prevCutoff = report.cutoff_step;
				prevDrop = report.drop_step;
			}
			if (S.debug && (moved || report.recovered)) {
				const rendering = report.recovered ? "budget mode recovery" : `cutoff ${report.cutoff_step}, drop ${report.drop_step}`;
				ctx.ui.notify(
					`minimini: ${report.tokens_before} → ${report.tokens_after} tokens (${rendering}, ${(report.micros / 1000).toFixed(1)} ms${report.stability_broken ? ", cache prefix moved" : ""})`,
					"info",
				);
			}
			return { messages };
		} catch (e) {
			// The user cancelled the request: nothing failed, nothing to report.
			if ((e as CompactorError).kind === "cancelled") return;
			// Never block the agent: fall back to the uncompacted context.
			compactorFailed = true;
			ctx.ui.notify(`minimini failed, sending full context: ${(e as Error).message}`, "warning");
			return;
		}
	});
}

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
	const p = join(HERE, "minimini.local.json");
	try {
		return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : {};
	} catch {
		return {};
	}
}

const LOCAL = localSettings();
const env = process.env;
const pick = (envName: string, key: string): string | undefined => {
	const v = env[envName] ?? LOCAL[key];
	return v === undefined || v === null || v === "" ? undefined : String(v);
};

function defaultBin(): string {
	const exe = process.platform === "win32" ? "minimini.exe" : "minimini";
	const built = join(HERE, "..", "..", "target", "release", exe);
	return existsSync(built) ? built : "minimini";
}

const BIN = pick("MINIMINI_BIN", "bin") ?? defaultBin();
const CONFIG = pick("MINIMINI_CONFIG", "config");
const TRIGGER = Number(pick("MINIMINI_TRIGGER", "trigger") ?? 0.6);
const TARGET = Number(pick("MINIMINI_TARGET", "target") ?? 0.45);
const rawTimeout = Number(pick("MINIMINI_TIMEOUT", "timeout") ?? 5000);
const TIMEOUT_MS = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 5000;
const DEBUG = ["1", "true"].includes(String(pick("MINIMINI_DEBUG", "debug") ?? "").toLowerCase());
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

function runCompactor(payload: string, args: string[], signal?: AbortSignal): Promise<{ out: string; report?: Report }> {
	return new Promise((resolve, reject) => {
		const child = spawn(BIN, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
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
		const timer = setTimeout(() => fail(new Error(`minimini timed out after ${TIMEOUT_MS}ms`)), TIMEOUT_MS);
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

	pi.on("context", async (event, ctx) => {
		const window = ctx.model?.contextWindow;
		if (!window) return;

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
		if (prevCutoff === undefined && used < window * TRIGGER) return;

		const system = Math.ceil((ctx.getSystemPrompt()?.length ?? 0) / 4);
		const target = Math.max(1024, Math.floor(window * TARGET) - system - TOOLS_ALLOWANCE);
		const args = ["compact", "--mode", "stable", "--target", String(target), "--report", "-"];
		if (prevCutoff !== undefined) args.push("--prev-cutoff", String(prevCutoff));
		if (prevDrop !== undefined) args.push("--prev-drop", String(prevDrop));
		if (CONFIG) args.push("--config", CONFIG);

		try {
			const { out, report } = await runCompactor(payload, args, ctx.signal);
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
			if (DEBUG && report && moved) {
				ctx.ui.notify(
					`minimini: ${report.tokens_before} → ${report.tokens_after} tokens (cutoff ${report.cutoff_step}, drop ${report.drop_step}, ${(report.micros / 1000).toFixed(1)} ms${report.stability_broken ? ", cache prefix moved" : ""})`,
					"info",
				);
			}
			return { messages: parsed.messages };
		} catch (e) {
			// Never block the agent: fall back to the uncompacted context.
			ctx.ui.notify(`minimini failed, sending full context: ${(e as Error).message}`, "warning");
			return;
		}
	});
}

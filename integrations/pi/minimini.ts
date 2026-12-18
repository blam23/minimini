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
 * Install: copy to ~/.pi/agent/extensions/minimini.ts (or run
 * `pi -e path/to/minimini.ts`) and put the `minimini` binary on PATH or set
 * MINIMINI_BIN.
 *
 * Environment:
 *   MINIMINI_BIN       path to the binary (default: "minimini")
 *   MINIMINI_CONFIG    path to a TOML profile (optional)
 *   MINIMINI_TRIGGER   start compacting above this fraction of the context
 *                      window (default 0.6)
 *   MINIMINI_TARGET    compact message history to this fraction of the
 *                      window (default 0.45); system prompt is subtracted
 *   MINIMINI_TIMEOUT   ms before giving up and sending the original (default 5000)
 *   MINIMINI_DEBUG     set to 1 to show a notification per compaction
 */

import { spawn } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const BIN = process.env.MINIMINI_BIN || "minimini";
const CONFIG = process.env.MINIMINI_CONFIG;
const TRIGGER = Number(process.env.MINIMINI_TRIGGER ?? 0.6);
const TARGET = Number(process.env.MINIMINI_TARGET ?? 0.45);
const TIMEOUT_MS = Number(process.env.MINIMINI_TIMEOUT ?? 5000);
const DEBUG = process.env.MINIMINI_DEBUG === "1";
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
		const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
		const onAbort = () => child.kill();
		signal?.addEventListener("abort", onAbort, { once: true });
		child.stdout.on("data", (d: Buffer) => out.push(d));
		child.stderr.on("data", (d: Buffer) => err.push(d));
		child.on("error", (e) => {
			clearTimeout(timer);
			reject(e);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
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
		const usage = ctx.getContextUsage();
		const used = usage?.tokens ?? payload.length / 4;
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
			const parsed = JSON.parse(out) as { messages: typeof event.messages };
			if (report) {
				prevCutoff = report.cutoff_step;
				prevDrop = report.drop_step;
			}
			if (DEBUG && report) {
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

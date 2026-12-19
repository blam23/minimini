import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Report } from "./core";

declare const __dirname: string | undefined;

export function resolveBin(configured: string): string {
	if (configured) return configured;
	if (process.env.MINIMINI_BIN) return process.env.MINIMINI_BIN;
	const exe = process.platform === "win32" ? "minimini.exe" : "minimini";
	// `lms dev` runs the plugin from integrations/lmstudio inside the repo.
	const roots = [process.cwd(), typeof __dirname === "string" ? dirname(__dirname) : ""].filter(Boolean);
	for (const r of roots) {
		for (const up of ["..\\..", "../.."]) {
			const p = join(r, up, "target", "release", exe);
			if (existsSync(p)) return p;
		}
	}
	return "minimini";
}

/**
 * The profile to run with: the configured one, else profiles/lmstudio-chat.toml
 * from the repo (found like the binary), else none (built-in defaults).
 */
export function resolveProfile(configured: string): string {
	if (configured) return configured;
	const roots = [process.cwd(), typeof __dirname === "string" ? dirname(__dirname) : ""].filter(Boolean);
	for (const r of roots) {
		for (const up of ["..\\..", "../.."]) {
			const p = join(r, up, "profiles", "lmstudio-chat.toml");
			if (existsSync(p)) return p;
		}
	}
	return "";
}

/** Run `minimini compact`, resolving with the output text and its report. */
export function runCompactor(
	bin: string,
	payload: string,
	args: string[],
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<{ out: string; report: Report }> {
	return new Promise((resolve, reject) => {
		const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		const maxOut = Math.max(payload.length * 2, 1 << 20);
		let outBytes = 0;
		let settled = false;
		const done = (f: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			f();
		};
		const fail = (e: Error) =>
			done(() => {
				child.kill();
				reject(e);
			});
		const timer = setTimeout(() => fail(new Error(`minimini timed out after ${timeoutMs}ms`)), timeoutMs);
		const onAbort = () => fail(new Error("minimini aborted"));
		signal?.addEventListener("abort", onAbort, { once: true });
		child.stdout.on("data", (d: Buffer) => {
			outBytes += d.length;
			if (outBytes > maxOut) return fail(new Error("minimini output exceeded size limit"));
			out.push(d);
		});
		child.stderr.on("data", (d: Buffer) => {
			if (err.reduce((n, b) => n + b.length, 0) < 1 << 20) err.push(d);
		});
		child.on("error", (e) => done(() => reject(e)));
		child.on("close", (code) =>
			done(() => {
				const stderr = Buffer.concat(err).toString("utf8").trim();
				if (code !== 0) return reject(new Error(`minimini exited ${code}: ${stderr.slice(0, 500)}`));
				try {
					const report = JSON.parse(stderr.split("\n").pop() ?? "") as Report;
					resolve({ out: Buffer.concat(out).toString("utf8"), report });
				} catch {
					reject(new Error("minimini produced no report"));
				}
			}),
		);
		child.stdin.on("error", () => {});
		child.stdin.end(payload);
	});
}

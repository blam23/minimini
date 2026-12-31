import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CompactorError, type Report } from "./core";

declare const __dirname: string | undefined;

/**
 * Directories searched for the repo's build and profiles. Only the plugin's
 * own location: never the process working directory, which an untrusted
 * folder could control (a planted `target/release/minimini` would be run on
 * every chat).
 */
function repoRoots(): string[] {
	const roots: string[] = [];
	if (typeof __dirname === "string") roots.push(join(dirname(__dirname), "..", ".."));
	// `lms dev` runs from the plugin folder; accept the working directory only
	// when it is that folder (it holds this plugin's package.json).
	try {
		const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as { name?: string };
		if (pkg.name === "minimini-lmstudio") roots.push(join(process.cwd(), "..", ".."));
	} catch {
		// not the plugin folder
	}
	return roots;
}

export function resolveBin(configured: string): string {
	if (configured) return configured;
	if (process.env.MINIMINI_BIN) return process.env.MINIMINI_BIN;
	const exe = process.platform === "win32" ? "minimini.exe" : "minimini";
	for (const r of repoRoots()) {
		const p = join(r, "target", "release", exe);
		if (existsSync(p)) return p;
	}
	return "minimini";
}

/**
 * The profile to run with: the configured one, else profiles/lmstudio-chat.toml
 * from the repo (found like the binary), else none (built-in defaults).
 */
export function resolveProfile(configured: string): string {
	if (configured) return configured;
	for (const r of repoRoots()) {
		const p = join(r, "profiles", "lmstudio-chat.toml");
		if (existsSync(p)) return p;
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
		if (signal?.aborted) return reject(new CompactorError("cancelled", "minimini aborted"));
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
		const timer = setTimeout(() => fail(new CompactorError("process", `minimini timed out after ${timeoutMs}ms`)), timeoutMs);
		const onAbort = () => fail(new CompactorError("cancelled", "minimini aborted"));
		signal?.addEventListener("abort", onAbort, { once: true });
		child.stdout.on("data", (d: Buffer) => {
			outBytes += d.length;
			if (outBytes > maxOut) return fail(new CompactorError("malformed", "minimini output exceeded size limit"));
			out.push(d);
		});
		child.stderr.on("data", (d: Buffer) => {
			if (err.reduce((n, b) => n + b.length, 0) < 1 << 20) err.push(d);
		});
		child.on("error", (e) => done(() => reject(new CompactorError("process", e.message))));
		child.on("close", (code) =>
			done(() => {
				const stderr = Buffer.concat(err).toString("utf8").trim();
				if (code !== 0) return reject(new CompactorError("process", `minimini exited ${code}: ${stderr.slice(0, 500)}`));
				try {
					const report = JSON.parse(stderr.split("\n").pop() ?? "") as Report;
					if (typeof report?.tokens_after !== "number" || typeof report.cutoff_step !== "number") throw new Error("not a report");
					resolve({ out: Buffer.concat(out).toString("utf8"), report });
				} catch {
					reject(new CompactorError("malformed", "minimini produced no report"));
				}
			}),
		);
		child.stdin.on("error", () => {});
		child.stdin.end(payload);
	});
}

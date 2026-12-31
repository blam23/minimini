#!/usr/bin/env node
/**
 * What one stateless `minimini compact` call costs a host, on growing
 * histories: is a persistent worker worth having?
 *
 *   node tools/latency.mjs [--runs N]
 *
 *   start      spawn a process that does nothing (`minimini --version`)
 *   serialise  JSON.stringify of the history in the host
 *   call       spawn, send the history, compact, read the result, with the
 *              previous boundaries as in a session
 *   parse      JSON.parse of the result in the host
 *
 * `call - start` is transfer plus minimini's own work; for that split see
 * `cargo run --release -p minimini-core --example phases`. A worker could save
 * at most `start` and the work repeated on the unchanged part of the history.
 */
import { spawn, spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BIN = process.env.MINIMINI_BIN || join(ROOT, "target", "release", process.platform === "win32" ? "minimini.exe" : "minimini");
const at = process.argv.indexOf("--runs");
const RUNS = at > 0 ? Number(process.argv[at + 1]) : 40;
if (!Number.isInteger(RUNS) || RUNS < 1) throw new Error("--runs needs a positive integer");

/** Asynchronous, like the integrations. */
const call = (args, input) =>
	new Promise((done, fail) => {
		const t0 = performance.now();
		const child = spawn(BIN, args, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
		const out = [];
		child.stdout.on("data", (d) => out.push(d));
		child.on("error", fail);
		child.on("close", (code) => (code === 0 ? done({ ms: performance.now() - t0, out: Buffer.concat(out).toString("utf8") }) : fail(new Error(`exit ${code}`))));
		child.stdin.end(input);
	});
const timed = (f) => {
	const t0 = performance.now();
	f();
	return performance.now() - t0;
};
const stats = (xs) => {
	xs.sort((a, b) => a - b);
	return `${xs[xs.length >> 1].toFixed(1)}/${xs[Math.floor(xs.length * 0.95)].toFixed(1)}`;
};

console.log(`median/p95 ms over ${RUNS} runs`);
console.log(["steps", "MB", "start", "serialise", "call", "parse"].map((s) => s.padEnd(12)).join(""));
for (const steps of [50, 200, 800, 2000]) {
	const messages = JSON.parse(spawnSync(BIN, ["synth", "--steps", String(steps), "--pi"], { encoding: "utf8", maxBuffer: 1 << 30 }).stdout);
	const input = JSON.stringify({ messages });
	const limits = ["compact", "--mode", "stable", "--target", "24000", "--hold", "48000"];
	const rep = JSON.parse(spawnSync(BIN, [...limits, "--report", "-"], { input, encoding: "utf8", maxBuffer: 1 << 30 }).stderr);
	const args = [...limits, "--prev-cutoff", String(rep.cutoff_step), "--prev-drop", String(rep.drop_step)];
	const t = { start: [], serialise: [], call: [], parse: [] };
	let payload;
	for (let i = 0; i < RUNS; i++) {
		t.start.push((await call(["--version"], "")).ms);
		t.serialise.push(timed(() => (payload = JSON.stringify({ messages }))));
		const r = await call(args, payload);
		t.call.push(r.ms);
		t.parse.push(timed(() => JSON.parse(r.out)));
	}
	console.log([steps, (payload.length / 1e6).toFixed(2), ...Object.values(t).map(stats)].map((s) => String(s).padEnd(12)).join(""));
}

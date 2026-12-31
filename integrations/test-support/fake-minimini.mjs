// A scripted stand-in for the minimini binary, for the host adapters' tests.
//
// Adapters spawn `<bin> compact ...`. With Node itself as the binary, that runs
// a file called `compact` in the working directory, so the fake is that file.
// It works the same on Windows, where scripts cannot be spawned directly.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = `
const fs = require("node:fs");
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const args = process.argv.slice(2);
const n = fs.existsSync("calls.jsonl") ? fs.readFileSync("calls.jsonl", "utf8").split("\\n").filter(Boolean).length : 0;
fs.appendFileSync("calls.jsonl", JSON.stringify(args) + "\\n");
const step = JSON.parse(fs.readFileSync("plan.json", "utf8"))[n];
if (!step) { console.error("unexpected call " + n); process.exit(9); }
if (step.hang) setTimeout(() => {}, 60000);
else if (step.exit) { console.error("boom"); process.exit(step.exit); }
else {
  process.stdout.write(step.stdout ?? JSON.stringify({ ...input, messages: step.keepLast ? input.messages.slice(-step.keepLast) : input.messages }));
  if (!step.noReport) console.error(JSON.stringify({ tokens_before: 90000, tokens_after: 90000, goal: 1, met: false, cutoff_step: 0, drop_step: 0, stability_broken: false, micros: 1, ...step.report }));
}
`;

export function fakeMinimini() {
	const dir = mkdtempSync(join(tmpdir(), "minimini-fake-"));
	const home = process.cwd();
	writeFileSync(join(dir, "compact"), SCRIPT);
	process.chdir(dir);
	process.on("exit", () => {
		process.chdir(home);
		rmSync(dir, { recursive: true, force: true });
	});
	const log = join(dir, "calls.jsonl");
	return {
		bin: process.execPath,
		/** Script the next calls, one entry each; forgets earlier calls. */
		plan(...steps) {
			rmSync(log, { force: true });
			writeFileSync(join(dir, "plan.json"), JSON.stringify(steps));
		},
		/** Arguments of every call since `plan`. */
		calls: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []),
		/** Resolves once `n` calls have started. */
		async started(n) {
			while (this.calls().length < n) await new Promise((r) => setTimeout(r, 10));
		},
	};
}

/** Value of a `--flag value` pair, or undefined. */
export const flag = (args, name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

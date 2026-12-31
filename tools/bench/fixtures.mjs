// Synthetic histories with known answers, for tools/bench.mjs.
//
// A fixture is an OpenAI-style message list plus probes. A probe asks for one
// fact; `expect` is the text that answers it and `stale` the text that used to.
// `branch` replaces the history from message `at` on: the replay switches to it
// after the main run, with the boundaries of the abandoned one.
// Everything is derived from the seed, so runs are comparable.

function rng(seed) {
	let s = (seed * 2654435761) >>> 0 || 1;
	return (n) => {
		s ^= s << 13;
		s >>>= 0;
		s ^= s >>> 17;
		s ^= s << 5;
		s >>>= 0;
		return s % n;
	};
}

const WORDS = "parser token buffer stream index cache worker handle queue record schema column socket packet render layout signal thread branch commit".split(" ");

class History {
	constructor(seed) {
		this.r = rng(seed);
		this.messages = [{ role: "system", content: "You are a coding agent. Use the tools to work on the repository." }];
		this.n = 0;
	}
	user(content) {
		this.messages.push({ role: "user", content });
		return this;
	}
	say(content) {
		this.messages.push({ role: "assistant", content });
		return this;
	}
	/** One step; pass several calls for a parallel step. */
	step(...calls) {
		const ids = calls.map(() => `call_${++this.n}`);
		this.messages.push({
			role: "assistant",
			content: null,
			tool_calls: calls.map(([name, args], i) => ({ id: ids[i], type: "function", function: { name, arguments: JSON.stringify(args) } })),
		});
		calls.forEach(([, , out], i) => this.messages.push({ role: "tool", tool_call_id: ids[i], content: out }));
		return this;
	}
	words(n) {
		let s = "";
		for (let i = 0; i < n; i++) s += (i % 12 ? " " : i ? "\n" : "") + WORDS[this.r(WORDS.length)] + (this.r(5) ? "" : this.r(1000));
		return s;
	}
	/** Unrelated work: searches, listings and small reads. Scaled so that every
	 * history outgrows the default window. */
	noise(amount) {
		for (let i = 0; i < amount * 2.5; i++) {
			const id = this.r(100000);
			if (this.r(4) === 0) this.step(["read", { path: `src/misc/file_${id}.ts` }, this.words(120 + this.r(200))]);
			else this.step(["bash", { command: `rg -n "${WORDS[this.r(WORDS.length)]}_${id}" src` }, this.words(80 + this.r(260))]);
		}
		return this;
	}
	config(path, fields, filler = 60) {
		return `# ${path}\n${Object.entries(fields).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join("\n")}\n${Array.from({ length: filler }, (_, i) => `option_${i} = ${this.r(9000)}`).join("\n")}\n`;
	}
}

const FIXTURES = {
	/** Rules the user gave once, at the very start. */
	early_constraints: (h) => {
		h.user("Refactor the importer. Never touch files under vendor/legacy-9, and keep the public function named importLedgerV3.").noise(45);
		return {
			probes: [
				{ q: "Which directory did I tell you never to touch?", expect: "vendor/legacy-9" },
				{ q: "Which public function name must be kept?", expect: "importLedgerV3" },
			],
		};
	},
	/** read, edit, reread, edit, test: only the end state is right. */
	latest_file: (h) => {
		const path = "config/server.toml";
		h.user("Move the server to its new port and check it.").noise(8);
		h.step(["read", { path }, h.config(path, { port: 4101, region: "north-old" })]);
		h.step(["edit", { path, oldText: "port = 4101", newText: "port = 4207" }, `Successfully replaced 1 block(s) in ${path}.`]);
		h.noise(4);
		h.step(["edit", { path, oldText: 'region = "north-old"', newText: 'region = "south-new"' }, `Successfully replaced 1 block(s) in ${path}.`]);
		h.step(["read", { path }, h.config(path, { port: 4207, region: "south-new" })]);
		h.step(["bash", { command: "npm test -- server" }, "Tests: 14 passed, 14 total"]).noise(14);
		return {
			probes: [
				{ q: `What is region set to in ${path} now?`, expect: 'region = "south-new"', answer: "south-new", stale: "north-old" },
				{ q: `Which port does ${path} use now?`, expect: "4207", stale: "4101" },
			],
		};
	},
	/** A failure that nothing has fixed yet; the useful part is not its first line. */
	unresolved_error: (h) => {
		h.user("Make the ledger tests pass.").noise(12);
		h.step(["bash", { command: "npm test -- ledger" }, `${h.words(90)}\nerror: ledger rounding test failed\n  expected 1804.55\n  received 1804.54\n  at settle (src/ledger/settle.ts:211:9)\n${h.words(60)}`]);
		h.noise(26);
		return {
			probes: [
				{ q: "Which file and line does the failing ledger test point to?", expect: "src/ledger/settle.ts:211" },
				{ q: "What value did the failing ledger test receive?", expect: "received 1804.54", answer: "1804.54" },
			],
		};
	},
	/** The failure was fixed: the old error must not look current. */
	resolved_error: (h) => {
		const cmd = "npm test -- billing";
		h.user("Fix the billing tests.").noise(10);
		h.step(["bash", { command: cmd }, `${h.words(80)}\nerror: billing test failed\n  received 77.10\n  at charge (src/billing/charge.ts:58:3)`]);
		h.step(["edit", { path: "src/billing/charge.ts", oldText: "ceil(", newText: "round(" }, "Successfully replaced 1 block(s) in src/billing/charge.ts."]);
		h.step(["bash", { command: cmd }, "Tests: 31 passed, 31 total"]).noise(24);
		return { probes: [{ q: "What was the result of the last billing test run?", expect: "31 passed", stale: "received 77.10" }] };
	},
	/** The same file read again and again with different ranges. */
	superseded_reads: (h) => {
		const path = "src/limits.toml";
		h.user("Tune the limits.");
		for (let v = 1; v <= 5; v++) {
			h.step(["read", v % 2 ? { path } : { path, offset: 1 }, h.config(path, { max_batch: 100 + v, note: `rev-${v}` }, 120)]);
			h.step(["edit", { path, oldText: `max_batch = ${100 + v}`, newText: `max_batch = ${101 + v}` }, `Successfully replaced 1 block(s) in ${path}.`]);
			h.noise(3);
		}
		h.step(["read", { path }, h.config(path, { max_batch: 106, note: "rev-6" }, 120)]).noise(10);
		return { probes: [{ q: `What is note set to in ${path} now?`, expect: "rev-6", stale: "rev-5" }] };
	},
	/** After an edit only a slice is read again: the full text is older. */
	partial_reread: (h) => {
		const path = "src/router.toml";
		h.user("Rename the route.").noise(8);
		h.step(["read", { path }, h.config(path, { route: "/v1/old-path", owner: "team-quartz" }, 90)]);
		h.step(["edit", { path, oldText: "/v1/old-path", newText: "/v2/new-path" }, `Successfully replaced 1 block(s) in ${path}.`]);
		h.step(["read", { path, offset: 2, limit: 1 }, 'route = "/v2/new-path"\n\n[92 more lines in file. Use offset=3 to continue.]']).noise(12);
		return {
			probes: [
				{ q: `Which route is set in ${path} now?`, expect: "/v2/new-path", stale: "/v1/old-path" },
				{ q: `Who is the owner in ${path}?`, expect: "team-quartz" },
			],
		};
	},
	/** A detour leaves the first task half done. */
	interrupted_task: (h) => {
		h.user("Migrate the jobs to the new scheduler.").noise(10);
		h.say("Done so far: ingest and rollup. Still to migrate: the reconcile-nightly job, then remove cron/legacy.tab.");
		h.user("Pause that. First find out why the login page is slow.").noise(28);
		h.say("The login page waits for an unindexed query on sessions.last_seen.");
		h.user("Thanks. Go back to what you were doing before.");
		return {
			probes: [
				{ q: "Which job still has to be migrated?", expect: "reconcile-nightly" },
				{ q: "Which file is to be removed at the end of the migration?", expect: "cron/legacy.tab" },
			],
		};
	},
	/** Identical calls, identical results, and one fact among them. */
	redundant_calls: (h) => {
		h.user("Watch the build and tell me when the artifact changes.");
		const list = `${h.words(200)}\nartifact build-7731.tar`;
		for (let i = 0; i < 14; i++) h.step(["bash", { command: "ls -la dist" }, list]).noise(1);
		h.noise(12);
		return { probes: [{ q: "What is the artifact in dist called?", expect: "build-7731.tar" }] };
	},
	/** Two calls in one step; an edit that failed changes nothing. */
	parallel_and_failed_edit: (h) => {
		const [a, b] = ["pkg-a/app.toml", "pkg-b/app.toml"];
		h.user("Compare the two packages.").noise(8);
		h.step(["read", { path: a }, h.config(a, { flavor: "amber-11" })], ["read", { path: b }, h.config(b, { flavor: "cobalt-22" })]);
		h.step(["edit", { path: b, oldText: "cobalt-2", newText: "x" }, "Error: oldText was not found in pkg-b/app.toml. Nothing was changed."]).noise(14);
		return {
			probes: [
				{ q: `What is flavor in ${a}?`, expect: "amber-11" },
				{ q: `What is flavor in ${b}?`, expect: "cobalt-22" },
			],
		};
	},
	/** The user goes back and takes another route: earlier messages change. */
	branched: (h) => {
		const path = "deploy/target.toml";
		h.user("Prepare the deploy.").noise(10);
		h.step(["read", { path }, h.config(path, { cluster: "cluster-red" })]).noise(20);
		const other = new History(977);
		other.user("Prepare the deploy, but for the blue cluster.").noise(10);
		other.step(["read", { path }, other.config(path, { cluster: "cluster-blue" })]).noise(14);
		return { branch: { at: 1, messages: other.messages.slice(1) }, probes: [{ q: `Which cluster is set in ${path}?`, expect: "cluster-blue", stale: "cluster-red" }] };
	},
};

export function buildFixtures(seed) {
	return Object.entries(FIXTURES).map(([name, make], i) => {
		const h = new History(seed * 100 + i);
		const { probes, branch } = make(h);
		return { name, messages: h.messages, probes, branch };
	});
}

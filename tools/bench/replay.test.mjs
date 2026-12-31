import assert from "node:assert/strict";
import { test } from "node:test";
import { compactArgs, replay } from "./replay.mjs";

test("the replay passes the hard limit in both modes", () => {
	const limits = { target: 100, hold: 150 };
	const prev = { cutoff_step: 3, drop_step: 2 };
	assert.deepEqual(compactArgs({ mode: "stable", config: "profile.toml" }, limits, 200, prev), [
		"compact", "--mode", "stable", "--target", "100", "--hard-limit", "200", "--report", "-",
		"--hold", "150", "--prev-cutoff", "3", "--prev-drop", "2", "--config", "profile.toml",
	]);
	assert.deepEqual(compactArgs({ mode: "budget" }, limits, 200, prev), [
		"compact", "--mode", "budget", "--target", "100", "--hard-limit", "200", "--report", "-",
	]);
});

test("append-only turns keep hints, recovery and branching clear them", () => {
	const user = (content) => ({ role: "user", content });
	const fx = {
		messages: ["a", "b", "c", "d"].map(user),
		branch: { at: 1, messages: ["x", "y", "z"].map(user) },
	};
	const calls = [];
	const result = replay(fx, { mode: "stable" }, {
		compact(_variant, messages, prev) {
			calls.push(prev?.cutoff_step);
			return { messages, text: JSON.stringify(messages), report: {
				cutoff_step: calls.length, recovered: calls.length === 2, tokens_after: 10, micros: 0,
			} };
		},
		tokens: () => 10,
		assertPaired: () => {},
		hard: 200,
		stride: 1,
	});
	assert.deepEqual(calls, [undefined, 1, undefined, undefined, 4]);
	assert.equal(result.turns.length, 5);
	assert.equal(result.raw.at(-1).content, "z");
});

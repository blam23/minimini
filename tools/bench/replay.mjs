export function compactArgs(variant, limits, hard, prev) {
	const args = ["compact", "--mode", variant.mode, "--target", String(limits.target), "--hard-limit", String(hard), "--report", "-"];
	if (variant.mode === "stable") {
		args.push("--hold", String(limits.hold));
		if (prev) args.push("--prev-cutoff", String(prev.cutoff_step), "--prev-drop", String(prev.drop_step));
	}
	if (variant.config) args.push("--config", variant.config);
	return args;
}

/** Grow the history step by step, the way a session would call minimini. */
export function replay(fx, variant, { compact, tokens, assertPaired, hard, stride }) {
	const turns = [];
	let prev;
	let last;
	let raw;
	const visit = (list) => {
		raw = list;
		let cur = { messages: list, text: JSON.stringify(list), report: undefined, wall: 0 };
		if (variant.mode) {
			cur = compact(variant, list, prev);
			prev = cur.report.recovered ? undefined : cur.report;
			assertPaired(cur.messages, `${fx.name}/${variant.name}`);
		}
		const size = cur.report?.tokens_after ?? tokens(list);
		// Bytes in front of the first difference from the previous turn: what a
		// prefix cache could reuse at best. Not a measured cache hit.
		let common = 0;
		if (last) while (common < last.text.length && last.text[common] === cur.text[common]) common++;
		turns.push({
			before: cur.report?.tokens_before ?? size,
			after: size,
			over: size > hard,
			prefix: last ? common / last.text.length : undefined,
			core: (cur.report?.micros ?? 0) / 1000,
			wall: cur.wall,
		});
		const previous = last;
		last = cur;
		return { cur, previous };
	};
	const grow = (messages, from) => {
		let result;
		let n = 0;
		for (let len = from; len <= messages.length; len++) {
			const end = len === messages.length;
			// Only at points where the model would be called: after a user message
			// or a complete step.
			if (messages[len - 1].role === "assistant" || (!end && messages[len].role === "tool")) continue;
			if (end || n++ % stride === 0) result = visit(messages.slice(0, len));
		}
		return result;
	};
	let result = grow(fx.messages, 2);
	if (fx.branch) {
		const branched = [...fx.messages.slice(0, fx.branch.at), ...fx.branch.messages];
		prev = undefined;
		result = grow(branched, Math.floor(branched.length * 0.8));
	}
	return { turns, raw, final: result.cur, previous: result.previous };
}

/**
 * Pure logic for the LM Studio plugin: no SDK imports, so it can be
 * tested offline.
 *
 * LM Studio chat history -> OpenAI-style messages (tagged with `_mm`, the index
 * of the source message) -> `minimini compact` -> rebuild the kept messages.
 * minimini preserves unknown fields on edited messages, so the `_mm` tag
 * survives and tells us exactly which original each output came from and
 * whether it was edited.
 */

/** The subset of the SDK's ChatMessage that the conversion needs. */
export interface MsgLike {
	getRole(): "assistant" | "system" | "tool" | "user";
	getText(): string;
	getToolCallRequests(): Array<{ id?: string; name: string; arguments?: Record<string, any> }>;
	getToolCallResults(): Array<{ content: string; toolCallId?: string; name?: string }>;
	hasFiles?(): boolean;
}

export interface OaMessage {
	role: "system" | "user" | "assistant" | "tool";
	content: string;
	tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
	tool_call_id?: string;
	name?: string;
	_mm: number;
	/** For tool messages split from one LM Studio message: which result part. */
	_mmPart?: number;
	/** Assistant reasoning, split from the answer so minimini can drop old reasoning on its own. */
	reasoning_content?: string;
	/** The separator LM Studio put between reasoning and answer, to put back when rebuilding. */
	_sep?: string;
}

const SEPARATOR = /__LM_STUDIO_INTERNAL_LSEP_SYNTHETIC_REASONING_END_[0-9a-f]+__\n?/g;

/**
 * LM Studio hands an assistant message over as one text: the reasoning, a
 * synthetic separator, then the answer. Without splitting, reasoning (often
 * two thirds of the tokens) cannot be removed separately and whole replies get
 * dropped instead. The last separator wins; earlier ones stay inside the
 * reasoning.
 */
export function splitReasoning(text: string): { reasoning: string; sep: string; answer: string } | null {
	let last: RegExpMatchArray | undefined;
	for (const m of text.matchAll(SEPARATOR)) last = m;
	if (!last || last.index === undefined) return null;
	return { reasoning: text.slice(0, last.index), sep: last[0], answer: text.slice(last.index + last[0].length) };
}

export function toOpenAI(messages: MsgLike[]): OaMessage[] {
	const out: OaMessage[] = [];
	messages.forEach((m, i) => {
		const role = m.getRole();
		if (role === "tool") {
			m.getToolCallResults().forEach((r, j) => {
				out.push({
					role: "tool",
					content: r.content,
					tool_call_id: r.toolCallId ?? `call_${i}_${j}`,
					...(r.name ? { name: r.name } : {}),
					_mm: i,
					_mmPart: j,
				});
			});
			return;
		}
		const text = m.getText();
			const split = role === "assistant" ? splitReasoning(text) : null;
			const msg: OaMessage = split
				? { role, content: split.answer, ...(split.reasoning ? { reasoning_content: split.reasoning } : {}), _sep: split.sep, _mm: i }
				: { role, content: text, _mm: i };
		if (role === "assistant") {
			const calls = m.getToolCallRequests();
			if (calls.length) {
				msg.tool_calls = calls.map((c, j) => ({
					id: c.id ?? `call_${i}_${j}`,
					type: "function" as const,
					function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
				}));
			}
		}
		out.push(msg);
	});
	return out;
}

/** Plain data for a rebuilt message (accepted by ChatMessage.from). */
export type RebuiltData =
	| { role: "assistant"; content: Array<{ type: "text"; text: string } | { type: "toolCallRequest"; toolCallRequest: { id?: string; type: "function"; name: string; arguments: Record<string, any> } }> }
	| { role: "tool"; content: Array<{ type: "toolCallResult"; content: string; toolCallId?: string; name?: string }> };

/** Either keep the original message object, or replace it with new data. */
export type Plan = { keep: number } | { replace: RebuiltData };

export class MappingError extends Error {}

function parseArgs(s: string): Record<string, any> {
	try {
		const v = JSON.parse(s);
		if (v && typeof v === "object" && !Array.isArray(v)) return v;
	} catch {
		// shortened by minimini (not valid JSON any more)
	}
	return { _shortened: s };
}

/**
 * Map minimini's output back onto the original messages. Throws MappingError
 * when the output cannot be mapped exactly; the caller then sends the
 * original history unchanged.
 */
export function planRebuild(original: MsgLike[], oa: OaMessage[], compacted: OaMessage[]): Plan[] {
	const bySource = new Map<number, OaMessage[]>();
	for (const c of compacted) {
		if (typeof c._mm !== "number" || c._mm < 0 || c._mm >= original.length) {
			throw new MappingError("compacted message without a valid _mm tag");
		}
		const list = bySource.get(c._mm) ?? [];
		list.push(c);
		bySource.set(c._mm, list);
	}
	const sent = new Map<number, OaMessage[]>();
	for (const o of oa) sent.set(o._mm, [...(sent.get(o._mm) ?? []), o]);

	const plans: Plan[] = [];
	for (let i = 0; i < original.length; i++) {
		const kept = bySource.get(i);
		if (!kept) continue; // dropped by minimini
		const was = sent.get(i) ?? [];
		const role = original[i].getRole();

		if (role === "tool") {
			const orig = original[i].getToolCallResults();
			const parts = kept.map((k) => {
				const j = k._mmPart ?? -1;
				if (j < 0 || j >= orig.length) throw new MappingError("tool part out of range");
				return { j, content: k.content, r: orig[j] };
			});
			const unchanged = parts.length === orig.length && parts.every((p) => p.content === p.r.content);
			plans.push(
				unchanged
					? { keep: i }
					: {
							replace: {
								role: "tool",
								content: parts.map((p) => ({
									type: "toolCallResult" as const,
									content: p.content,
									...(p.r.toolCallId ? { toolCallId: p.r.toolCallId } : {}),
									...(p.r.name ? { name: p.r.name } : {}),
								})),
							},
						},
			);
			continue;
		}

		if (kept.length !== 1 || was.length !== 1) throw new MappingError("unexpected message multiplicity");
		const k = kept[0];
		const w = was[0];
		if (role !== "assistant") {
			// user/system messages are never edited by minimini
			if (k.content !== w.content) throw new MappingError(`${role} message was edited`);
			plans.push({ keep: i });
			continue;
		}
		const sameCalls = JSON.stringify(k.tool_calls ?? []) === JSON.stringify(w.tool_calls ?? []);
		const sameReasoning = (k.reasoning_content ?? "") === (w.reasoning_content ?? "");
		if (k.content === w.content && sameCalls && sameReasoning) {
			plans.push({ keep: i });
			continue;
		}
		const content: Array<any> = [];
		// Reasoning minimini kept goes back in front of the answer with LM Studio's
		// separator; reasoning it removed is simply gone.
		const text = k.reasoning_content ? k.reasoning_content + (k._sep ?? "\n") + k.content : k.content;
		if (text) content.push({ type: "text", text });
		for (const tc of k.tool_calls ?? []) {
			content.push({
				type: "toolCallRequest",
				toolCallRequest: { id: tc.id, type: "function", name: tc.function.name, arguments: parseArgs(tc.function.arguments) },
			});
		}
		plans.push({ replace: { role: "assistant", content } });
	}
	return plans;
}

/** Characters the model will see; used for the cheap trigger check. */
export function visibleChars(messages: MsgLike[]): number {
	let n = 0;
	for (const m of messages) {
		n += m.getText().length;
		for (const r of m.getToolCallResults()) n += r.content.length;
		for (const c of m.getToolCallRequests()) n += JSON.stringify(c.arguments ?? {}).length;
	}
	return n;
}

/**
 * Stable key for "the same conversation" across turns: the first two
 * messages plus the first assistant reply (which differs between chats that
 * start with the same opener). Two chats can still collide only if all of
 * those are identical; the engine validates boundaries, so that costs a
 * moved cache prefix, never a wrong history.
 */
export function conversationKey(messages: MsgLike[]): string {
	const first = messages.find((m) => m.getRole() === "assistant");
	const parts = [...messages.slice(0, 2), ...(first ? [first] : [])];
	const head = parts.map((m) => `${m.getRole()}:${m.getText().slice(0, 200)}:${JSON.stringify(m.getToolCallRequests().map((c) => [c.name, c.arguments]).slice(0, 3)).slice(0, 200)}`).join("|");
	// FNV-1a over UTF-16 units, 64 bits via two lanes.
	let h1 = 0x811c9dc5;
	let h2 = 0x01000193;
	for (let i = 0; i < head.length; i++) {
		const c = head.charCodeAt(i);
		h1 = Math.imul(h1 ^ c, 0x01000193);
		h2 = Math.imul(h2 + c, 0x85ebca6b) ^ (h2 >>> 13);
	}
	return `${(h1 >>> 0).toString(16)}${(h2 >>> 0).toString(16)}`;
}

export interface Report {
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

export type FailureKind = "cancelled" | "process" | "malformed";

/** minimini did not produce a usable result (as opposed to one that misses its budget). */
export class CompactorError extends Error {
	kind: FailureKind;
	constructor(kind: FailureKind, message: string) {
		super(message);
		this.kind = kind;
	}
}

export interface Budgets {
	/** Where a compaction lands. */
	target: number;
	/** When one happens (`--hold`). */
	trigger: number;
	/** Window minus reservations. */
	hard: number;
}

/**
 * Message-token budgets once `reserved` tokens (tool schemas, attached files)
 * are taken off the window. The system prompt is part of LM Studio's history,
 * so minimini counts it and it must not be reserved again. Undefined when
 * nothing is left for messages.
 */
export function budgets(window: number, triggerPercent: number, targetPercent: number, reserved: number): Budgets | undefined {
	const hard = Math.floor(window - reserved);
	if (hard <= 0) return undefined;
	const target = Math.min(hard, Math.max(1024, Math.floor(window * (targetPercent / 100)) - reserved));
	const trigger = Math.min(hard, Math.max(target, Math.floor(window * (triggerPercent / 100)) - reserved));
	return { target, trigger, hard };
}

export interface Limits {
	trigger: number;
	target: number;
	imageTokens: number;
}

/** Replace unusable plugin settings and say which ones and why. */
export function checkLimits(raw: { trigger: unknown; target: unknown; imageTokens: unknown }): { limits: Limits; problems: string[] } {
	const problems: string[] = [];
	const num = (field: string, v: unknown, ok: (n: number) => boolean, want: string, fallback: number): number => {
		if (v === undefined) return fallback;
		if (typeof v === "number" && Number.isFinite(v) && ok(v)) return v;
		problems.push(`${field} must be ${want}, got ${String(v)} (using ${fallback})`);
		return fallback;
	};
	const percent = (n: number) => n > 0 && n <= 100;
	const trigger = num("triggerPercent", raw.trigger, percent, "in (0, 100]", 60);
	let target = num("targetPercent", raw.target, percent, "in (0, 100]", Math.min(45, trigger));
	if (target > trigger) {
		problems.push(`targetPercent (${target}) must not exceed triggerPercent (${trigger}) (using ${trigger})`);
		target = trigger;
	}
	return { limits: { trigger, target, imageTokens: num("imageTokens", raw.imageTokens, (n) => n >= 0, ">= 0", 1200) }, problems };
}

export interface Boundaries {
	cutoff?: number;
	drop?: number;
	/** Messages in the history when the boundaries were recorded. */
	length: number;
}

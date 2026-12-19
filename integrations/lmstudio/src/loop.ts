import { Chat, ChatMessage, type PredictionLoopHandlerController, type Tool } from "@lmstudio/sdk";
import { configSchematics } from "./config";
import {
	type Boundaries,
	MappingError,
	type MsgLike,
	type OaMessage,
	conversationKey,
	planRebuild,
	toOpenAI,
	visibleChars,
} from "./core";
import { resolveBin, resolveProfile, runCompactor } from "./runner";

/** Boundaries per conversation, so the compacted prefix stays byte-stable. */
const states = new Map<string, Boundaries>();
const MAX_STATES = 50;
const TIMEOUT_MS = 5000;

function remember(key: string, b: Boundaries) {
	states.delete(key);
	states.set(key, b);
	while (states.size > MAX_STATES) states.delete(states.keys().next().value as string);
}

async function windowOf(model: unknown, fallback: number): Promise<number> {
	try {
		const f = (model as { getContextLength?: () => Promise<number> }).getContextLength;
		if (typeof f === "function") {
			const n = await f.call(model);
			if (Number.isFinite(n) && n > 0) return n;
		}
	} catch {
		// generator plugins have no context length
	}
	return fallback;
}

function k(n: number): string {
	return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

interface Outcome {
	chat: Chat;
	status?: string;
}

async function compact(
	chat: Chat,
	window: number,
	toolsAllowance: number,
	cfg: { profile: string; binary: string; trigger: number; target: number },
	signal?: AbortSignal,
): Promise<Outcome> {
	const msgs = chat.getMessagesArray();
	const key = conversationKey(msgs as unknown as MsgLike[]);
	let st = states.get(key);
	// History got shorter (message deleted / regenerated): old boundaries are meaningless.
	if (st && msgs.length < st.length) {
		states.delete(key);
		st = undefined;
	}
	const estimate = visibleChars(msgs as unknown as MsgLike[]) / 3 + toolsAllowance;
	// Fast path: small history and not compacting yet -> no process spawn.
	if (!st && estimate < window * (cfg.trigger / 100)) return { chat };

	const target = Math.max(1024, Math.floor(window * (cfg.target / 100)) - toolsAllowance);
	const oa = toOpenAI(msgs as unknown as MsgLike[]);
	const args = ["compact", "--mode", "stable", "--target", String(target), "--report", "-"];
	if (st?.cutoff !== undefined) args.push("--prev-cutoff", String(st.cutoff));
	if (st?.drop !== undefined) args.push("--prev-drop", String(st.drop));
	const profile = resolveProfile(cfg.profile);
	if (profile) args.push("--config", profile);

	const { out, report } = await runCompactor(resolveBin(cfg.binary), JSON.stringify({ messages: oa }), args, TIMEOUT_MS, signal);
	if (report.cutoff_step === 0 && report.drop_step === 0 && report.tokens_after === report.tokens_before) return { chat };

	const compacted = (JSON.parse(out) as { messages: OaMessage[] }).messages;
	const plans = planRebuild(msgs as unknown as MsgLike[], oa, compacted);
	const rebuilt = Chat.empty();
	for (const p of plans) {
		if ("keep" in p) rebuilt.append(msgs[p.keep]);
		else rebuilt.append(ChatMessage.from(p.replace as never));
	}
	// The history must still end with what the user just said.
	if (rebuilt.getLength() === 0 || rebuilt.at(rebuilt.getLength() - 1).getRole() !== msgs[msgs.length - 1].getRole()) {
		throw new MappingError("compacted history does not end like the original");
	}
	const moved = st?.cutoff !== report.cutoff_step || st?.drop !== report.drop_step;
	remember(key, { cutoff: report.cutoff_step, drop: report.drop_step, length: msgs.length });
	return {
		chat: rebuilt,
		status: `minimini: ${k(report.tokens_before)} → ${k(report.tokens_after)} tokens (cutoff ${report.cutoff_step}, drop ${report.drop_step}${
			report.stability_broken || moved ? ", cache prefix moved" : ""
		}, ${(report.micros / 1000).toFixed(1)} ms)`,
	};
}

export async function predictionLoop(ctl: PredictionLoopHandlerController): Promise<void> {
	const cfg = ctl.getPluginConfig(configSchematics);
	const history = await ctl.pullHistory();
	const model = await ctl.tokenSource();

	const session = await ctl.startToolUseSession();
	try {
		const tools: Tool[] = session.tools;
		let chat = history;

		if (cfg.get("enabled")) {
			try {
				const window = await windowOf(model, cfg.get("fallbackWindow"));
				const allowance = Math.ceil(
					tools.reduce((n, t) => n + JSON.stringify((t as { parametersJsonSchema?: unknown }).parametersJsonSchema ?? {}).length + t.description.length, 0) / 3,
				);
				const r = await compact(
					history,
					window,
					allowance,
					{ profile: cfg.get("profile"), binary: cfg.get("binary"), trigger: cfg.get("triggerPercent"), target: cfg.get("targetPercent") },
					ctl.abortSignal,
				);
				chat = r.chat;
				if (r.status) {
					ctl.debug(r.status);
					if (cfg.get("debug")) ctl.createStatus({ status: "done", text: r.status });
				}
			} catch (e) {
				// Never block the chat: fall back to the full history.
				const msg = `minimini failed, sending full history: ${(e as Error).message}`;
				ctl.debug(msg);
				if (cfg.get("debug")) ctl.createStatus({ status: "error", text: msg });
				chat = history;
			}
		}

		type Block = ReturnType<typeof ctl.createContentBlock>;
		let answer: Block | null = null;
		let thinking: Block | null = null;
		const block = () => (answer ??= ctl.createContentBlock());
		// Per tool call: what the UI needs to show it. LM Studio attaches the
		// confirmation controls (or auto-allows, in "allow all" mode) to the tool
		// *request* block with the same callId, so that block has to exist before
		// confirmation is asked. act() calls: onToolCallRequestEnd (parsed) ->
		// guardToolCall (confirm) -> onToolCallRequestFinalized (params settled).
		const callIds = new Map<string, number>();
		const toolBlock = new Map<number, Block>();
		const toolStatus = new Map<number, ReturnType<typeof ctl.createToolStatus>>();
		const callingSince = new Map<number, number>();
		const denied = new Set<number>();
		// Calls whose request carried no id: their results are matched in order.
		const unkeyed: number[] = [];
		const pluginOf = (name: string) => (tools.find((t) => t.name === name) as { pluginIdentifier?: string } | undefined)?.pluginIdentifier;

		await model.act(chat, tools, {
			onRoundStart: () => {
				answer = null;
				thinking = null;
			},
			onPredictionFragment: (f) => {
				if (f.reasoningType !== "none") {
					thinking ??= ctl.createContentBlock({ style: { type: "thinking" } });
					thinking.appendText(f.content, { tokensCount: f.tokensCount });
					if (f.reasoningType === "reasoningEndTag") {
						thinking.setStyle({ type: "thinking", ended: true });
						thinking = null;
					}
					return;
				}
				block().appendText(f.content, { tokensCount: f.tokensCount });
			},
			onToolCallRequestStart: (_round, callId) => {
				toolStatus.set(callId, ctl.createToolStatus(callId, { type: "generatingToolCall" }));
			},
			onToolCallRequestNameReceived: (_round, callId, name) => {
				toolStatus.get(callId)?.setStatus({ type: "generatingToolCall", name, pluginIdentifier: pluginOf(name) });
			},
			onToolCallRequestArgumentFragmentGenerated: (_round, callId, content) => {
				toolStatus.get(callId)?.appendArgumentFragment(content);
			},
			onToolCallRequestEnd: (_round, callId, info) => {
				const req = info.toolCallRequest;
				if (req.id) callIds.set(req.id, callId);
				else unkeyed.push(callId);
				const b = block();
				toolBlock.set(callId, b);
				b.appendToolRequest({
					callId,
					toolCallRequestId: req.id,
					name: req.name,
					parameters: req.arguments ?? {},
					pluginIdentifier: pluginOf(req.name),
				});
				if (info.isQueued) toolStatus.get(callId)?.setStatus({ type: "toolCallQueued" });
			},
			onToolCallRequestFailure: (_round, callId, error) => {
				toolStatus.get(callId)?.setStatus({
					type: "toolCallGenerationFailed",
					error: error.message,
					rawContent: (error as { rawContent?: string }).rawContent,
				});
			},
			guardToolCall: async (_round, callId, c) => {
				// The loop owns tool execution, so it also owns asking the user.
				const status = toolStatus.get(callId);
				status?.setStatus({ type: "confirmingToolCall" });
				const tool = c.tool as { pluginIdentifier?: string };
				const verdict = await ctl.requestConfirmToolCall({
					callId,
					pluginIdentifier: tool.pluginIdentifier,
					name: c.toolCallRequest.name,
					parameters: c.toolCallRequest.arguments ?? {},
				});
				if (verdict.type === "allow") {
					status?.setStatus({ type: "callingTool" });
					callingSince.set(callId, Date.now());
					if (verdict.toolArgsOverride) c.allowAndOverrideParameters(verdict.toolArgsOverride);
					else c.allow();
				} else {
					denied.add(callId);
					status?.setStatus({ type: "toolCallDenied", denyReason: verdict.denyReason });
					c.deny(verdict.denyReason);
				}
			},
			onToolCallRequestFinalized: (_round, callId, info) => {
				// Parameters may have been edited in the confirmation dialog.
				const req = info.toolCallRequest;
				toolBlock.get(callId)?.replaceToolRequest({
					callId,
					toolCallRequestId: req.id,
					name: req.name,
					parameters: req.arguments ?? {},
					pluginIdentifier: pluginOf(req.name),
				});
			},
			onMessage: (m) => {
				if (m.getRole() !== "tool") return;
				// Results live in a block with the tool role, not in the assistant's block.
				const results = ctl.createContentBlock({ roleOverride: "tool" });
				for (const r of m.getToolCallResults()) {
					let callId = r.toolCallId ? callIds.get(r.toolCallId) : undefined;
					if (callId === undefined) callId = unkeyed.shift();
					if (callId === undefined) continue;
					results.appendToolResult({ callId, toolCallRequestId: r.toolCallId, content: r.content });
					if (!denied.has(callId)) {
						toolStatus.get(callId)?.setStatus({ type: "toolCallSucceeded", timeMs: Date.now() - (callingSince.get(callId) ?? Date.now()) });
					}
				}
			},
			signal: ctl.abortSignal,
		});
	} finally {
		session[Symbol.dispose]();
	}
}

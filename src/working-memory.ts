import { observationLabels } from "./observation-label.ts";
import type { MemoryMode } from "./config.ts";
import { estimateActiveContextTokens, estimateMessageTokens } from "./token-window.ts";
import type { AgentLikeMessage, ProjectedEntryLike, SessionEntryLike, ToolResultLikeMessage } from "./types.ts";

export const MEMORY_TOOL = "orion_memory";
const FOLD_RECORD = "orion-fold-v1";
const PAGE_CHARS = 6_000;
const MAX_FOLDS = 16;
const MIN_AUTO_TOKENS = 1_024;

export function hasMemoryActions(mode: MemoryMode): boolean {
	return mode === "collaborative" || mode === "autonomous";
}

export interface MemoryView {
	branch: readonly SessionEntryLike[];
	projection: readonly ProjectedEntryLike[];
	window: number;
}

interface Observation {
	id: string;
	name: string;
	tokens: number;
	content: ToolResultLikeMessage["content"];
	savings: number;
	age?: number;
	folded: boolean;
}

export type MemoryRequest =
	| { action: "fold"; ids: string[] }
	| { action: "checkpoint"; focus?: string; memory?: string };

function marker(id: string): string {
	return `[ORION folded tool result ${id}; orion_memory recall id=${id}]`;
}

function isOurEdit(entry: SessionEntryLike, id: string): boolean {
	const content = entry.replacement?.content;
	return Array.isArray(content) && content.length === 1 && content[0]?.type === "text" && content[0].text === marker(id);
}

/** Only successful text observations followed by a model response are eligible.
 * A fold never grants read access to arbitrary omitted, edited or off-branch history. */
function observations({ branch, projection }: MemoryView, includeFolded = false): Observation[] {
	const eligible = new Map<string, { message: ToolResultLikeMessage; age: number }>();
	let age = 0;
	for (let i = projection.length - 1; i >= 0; i--) {
		const { messages, sourceEntry } = projection[i];
		for (let j = messages.length - 1; j >= 0; j--) {
			const message = messages[j];
			if (message.role === "assistant" && ["stop", "length", "toolUse"].includes(message.stopReason ?? "")) {
				age++;
			}
			if (age && message.role === "toolResult") eligible.set(sourceEntry.id, { message, age });
		}
	}
	const edited = new Set<string>();
	const folded = new Set<string>();
	for (let i = 0; i < branch.length; i++) {
		const edit = branch[i];
		if (edit.type !== "context_edit" || !edit.targetId) continue;
		const id = edit.targetId;
		const proof = branch[i + 1];
		if (includeFolded && !edited.has(id) && isOurEdit(edit, id) && proof?.type === "custom" &&
			proof.customType === FOLD_RECORD && proof.data === id) {
			folded.add(id);
		} else {
			folded.delete(id);
		}
		edited.add(id);
	}
	const result: Observation[] = [];
	for (const { id, message } of branch) {
		if (message?.role !== "toolResult" || message.toolName === MEMORY_TOOL || message.isError) continue;
		const active = eligible.get(id);
		const isFolded = folded.has(id);
		if (!isFolded && (edited.has(id) || !active || active.message.isError)) continue;
		const content = isFolded ? message.content : active!.message.content;
		if (!content.length || !content.every(p => p.type === "text" && typeof p.text === "string")) continue;
		// Never concatenate historical output on the per-request metering path.
		const chars = content.reduce((n, p) => n + (p.type === "text" && typeof p.text === "string" ? p.text.length : 0), 0);
		const cost = marker(id).length;
		if (chars + content.length - 1 <= cost + 64) continue;
		const tokens = Math.ceil(chars / 4);
		const savings = isFolded ? 0 : tokens - Math.ceil(cost / 4);
		if (!isFolded && savings <= 0) continue;
		result.push({ id, name: message.toolName, content, tokens, savings, age: active?.age, folded: isFolded });
	}
	return result;
}

function formatMeter(view: MemoryView, rows: readonly Observation[]): string {
	const used = estimateActiveContextTokens(view.projection, view.branch);
	let tools = 0;
	for (const entry of view.projection) {
		for (const msg of entry.messages) if (msg.role === "toolResult") tools += estimateMessageTokens(msg);
	}
	const capacity = view.window > 0
		? `~${used}/${view.window} (${Math.round(100 * used / view.window)}%) | free ~${Math.max(0, view.window - used)}`
		: `~${used}/? | free ?`;
	const reclaimable = rows.reduce((sum, row) => sum + row.savings, 0);
	return `[ORION ctx ${capacity} | tools ~${tools} | reclaimable ~${reclaimable}]`;
}

export function meter(view: MemoryView, tail?: AgentLikeMessage): string {
	const verify = tail?.role === "toolResult" && tail.toolName === MEMORY_TOOL && !tail.isError;
	const request = verify ? (tail.details as { request?: MemoryRequest } | undefined)?.request : undefined;
	const ids = request?.action === "fold" && Array.isArray(request.ids) ? request.ids : undefined;
	const rows = observations(view, !!ids);
	const line = formatMeter(view, rows);
	if (!ids?.length) return line;
	// Confirm from committed branch evidence, never from the tool's proposal alone.
	const count = rows.filter(row => row.folded && ids.includes(row.id)).length;
	return line + ` Fold verified: ${count}/${ids.length}.`;
}

/** Request-only suffix. Never rewrite system patches, forge a user turn, or persist the meter. */
export function withMeter(messages: AgentLikeMessage[], line: string): AgentLikeMessage[] | undefined {
	const tail = messages.at(-1);
	if (!tail || (tail.role !== "user" && tail.role !== "toolResult")) return undefined;
	if (tail.role === "toolResult" && !Array.isArray(tail.content)) return undefined;
	const suffix = `\n\n${line}`;
	const updated = typeof tail.content === "string"
		? { ...tail, role: "user" as const, content: tail.content + suffix }
		: { ...tail, content: [...tail.content, { type: "text" as const, text: suffix }] };
	return [...messages.slice(0, -1), updated];
}

/** Commit a batch only when it can pay for a prefix rewrite. Explicit requests are all-or-none. */
export function foldDrafts(view: MemoryView, ids?: readonly string[]) {
	const active = observations(view);
	const chosen = ids ? active.filter(o => ids.includes(o.id))
		: active.filter(o => o.tokens >= MIN_AUTO_TOKENS).sort((a, b) => b.tokens - a.tokens).slice(0, MAX_FOLDS);
	if (ids && (chosen.length !== ids.length || ids.length > MAX_FOLDS)) return [];
	const savings = chosen.reduce((sum, o) => sum + o.savings, 0);
	if (!ids && savings < Math.min(4096, Math.ceil(view.window * 0.05))) return [];
	return chosen.flatMap(({ id }) => [
		{ type: "context_edit" as const, targetId: id, replacement: { content: marker(id) } },
		{ type: "custom" as const, customType: FOLD_RECORD, data: id },
	]);
}

interface Input {
	action: "inspect" | "fold" | "recall" | "checkpoint";
	ids?: string[];
	id?: string;
	offset?: number;
	focus?: string;
	memory?: string;
}

function response(text: string, request?: MemoryRequest) {
	return { content: [{ type: "text", text }], details: { request } };
}

export function memoryTool(getView: (ctx: any) => MemoryView | undefined) {
	return {
		name: MEMORY_TOOL,
		label: "ORION memory",
		exposure: "model-only",
		executionMode: "sequential",
		description: "Inspect tool sources, age and estimated fold savings when needed. Batch fold large spent results by ids; prefix rewrites may cost cache hits. Recall by id. Checkpoint with focus for a summary OR memory for a complete replacement handoff including prior constraints. Call fold/checkpoint alone. Changes proposed at turn end; check the next meter for fold confirmation.",
		parameters: {
			type: "object", additionalProperties: false, required: ["action"],
			properties: {
				action: { type: "string", enum: ["inspect", "fold", "recall", "checkpoint"] },
				ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_FOLDS },
				id: { type: "string" },
				offset: { type: "integer", minimum: 0, description: "Zero-based inspect row or recall character offset" },
				focus: { type: "string", maxLength: 2000 },
				memory: { type: "string", maxLength: 16000 },
			},
		},
		async execute(_callId: string, input: Input, signal: AbortSignal | undefined, _update: unknown, ctx: any) {
			signal?.throwIfAborted();
			const view = getView(ctx);
			if (!view) throw new Error("ORION memory is disabled or unavailable");
			const offset = input.offset ?? 0;
			if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Invalid offset");
			switch (input.action) {
				case "inspect": {
					const rows = observations(view, true).sort((a, b) => b.savings - a.savings || b.tokens - a.tokens);
					const page = rows.slice(offset, offset + 24);
					const labels = observationLabels(view.projection, new Set(page.map(o => o.id)));
					const latest = view.branch.findLast(e => e.type === "compaction");
					return response([formatMeter(view, rows), `Last checkpoint: ${latest?.id ?? "none"}`,
						`${rows.length} observations (id, state, net save or folded original tokens, assistant replies ago, source):`,
						...page.map(o => {
							const size = o.folded ? `folded ~${o.tokens}` : `foldable ~${o.savings}`;
							const age = o.age === undefined ? "archived" : `${o.age} ago`;
							return `${o.id} ${size} ${age} | ${labels.get(o.id) ?? o.name}`;
						}),
						...(offset + page.length < rows.length ? [`Next offset: ${offset + page.length}`] : []),
					].join("\n"));
				}
				case "recall": {
					const item = observations(view, true).find(o => o.folded && o.id === input.id);
					if (!item) throw new Error("No ORION-folded result with that id on this branch");
					const text = item.content.map(p => p.type === "text" ? p.text : "").join("\n");
					const end = Math.min(offset + PAGE_CHARS, text.length);
					return response(`Historical tool output ${item.id} (${item.name})${end < text.length ? `; next offset: ${end}` : ""}\n${text.slice(offset, end)}`);
				}
				case "fold": {
					if (!input.ids?.length || !foldDrafts(view, input.ids).length) throw new Error("Use unique foldable ids from inspect");
					return response("Fold requested for this turn boundary.", { action: "fold", ids: input.ids });
				}
				case "checkpoint": {
					const focus = input.focus?.trim();
					const memory = input.memory?.trim();
					if (!!focus === !!memory || (focus?.length ?? 0) > 2000 || (memory?.length ?? 0) > 16000) {
						throw new Error("Provide either focus (≤2000 chars) or a complete memory handoff (≤16000 chars)");
					}
					return response("Checkpoint requested for this turn boundary.", { action: "checkpoint", focus, memory });
				}
				default: throw new Error("Unknown ORION memory action");
			}
		},
	};
}

// A hand-written checkpoint acknowledges its own control call. Consuming JUST that
// completed pair lets Pi continue from the new summary, not a second copy of it.
// Never count the handoff payload itself as reclaimed history. Fail closed on
// mixed calls, a changed projection, extra visible entries or a stale event.
export function handoffHistory(view: MemoryView, event: any, memory: string): MemoryView | undefined {
	const { projection } = view;
	const last = projection.findLastIndex(e => e.messages.length > 0);
	const result = projection[last];
	const resultMessage = result?.messages[0];
	if (result?.messages.length !== 1 || resultMessage?.role !== "toolResult" ||
		resultMessage.toolName !== MEMORY_TOOL || resultMessage.isError ||
		resultMessage.toolCallId !== event.toolResults[0].toolCallId ||
		(event.toolResultEntryIds && (event.toolResultEntryIds.length !== 1 || event.toolResultEntryIds[0] !== result.sourceEntry.id))) return;

	const caller = projection.slice(0, last).findLastIndex(e => e.messages.length > 0);
	const entry = projection[caller];
	const msg = entry?.messages[0];
	if (entry?.messages.length !== 1 || msg?.role !== "assistant" || msg.stopReason !== "toolUse" ||
		(event.messageEntryId && entry.sourceEntry.id !== event.messageEntryId)) return;
	const calls = msg.content.filter(p => p.type === "toolCall");
	const call = calls[0];
	if (calls.length !== 1 || call.type !== "toolCall" || call.name !== MEMORY_TOOL || call.id !== resultMessage.toolCallId) return;
	const args = call.arguments as { action?: string; memory?: string };
	if (args?.action !== "checkpoint" || typeof args.memory !== "string" || args.memory.trim() !== memory) return;
	// The initiating assistant already consumed every earlier tool result.
	// Keep a zero-content boundary for pendingToolStart, not the payload.
	const prior = projection.slice(0, caller);
	if (!prior.some(e => e.messages.some(m => m.role !== "system" && m.role !== "compactionSummary"))) return;
	return { ...view, projection: [...prior, {
		sourceEntry: entry.sourceEntry,
		messages: [{ role: "assistant", content: [], timestamp: msg.timestamp, stopReason: "toolUse" }],
	}] };
}

// A proposal travels with its actual successful tool result, never a global pending flag.
export function boundaryRequest(event: any): MemoryRequest | undefined {
	if (event.toolResults?.length !== 1 || !Array.isArray(event.message?.content)) return;
	const result = event.toolResults[0];
	if (result?.toolName !== MEMORY_TOOL || result.isError) return;
	const calls = event.message.content.filter((p: any) => p.type === "toolCall");
	if (calls.length !== 1 || calls[0].name !== MEMORY_TOOL || calls[0].id !== result.toolCallId) return;
	const call = calls[0];
	const request = result.details?.request;
	if (call && request?.action === call.arguments?.action) return request;
}

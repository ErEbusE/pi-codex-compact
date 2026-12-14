import { Buffer } from "node:buffer";
import { branchEdits, marker } from "./history.ts";
import type {
	AgentLikeMessage,
	AssistantLikeMessage,
	ContentPart,
	ContextWindowStatus,
	ModelSnapshot,
	PrefillBaselineSource,
	ProjectedEntryLike,
	ResolvedModelCompactConfig,
	SessionEntryLike,
	TokenUsage,
	TriggerDecision,
	TriggerEvaluationInput,
	WindowState,
} from "./types.ts";

export const WINDOW_STATE_CUSTOM_TYPE = "codex-compact-window";

const ESTIMATED_IMAGE_CHARS = 4800;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegativeFinite(value: unknown): number | null {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		return null;
	}
	return value;
}

function positiveOrZero(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function cloneModelSnapshot(model: ModelSnapshot): ModelSnapshot {
	return {
		provider: model.provider,
		id: model.id,
		contextWindow: model.contextWindow,
	};
}

function parseModelSnapshot(value: unknown): ModelSnapshot | null {
	if (!isRecord(value)) return null;
	if (
		typeof value.provider !== "string" ||
		value.provider.length === 0 ||
		typeof value.id !== "string" ||
		value.id.length === 0 ||
		typeof value.contextWindow !== "number" ||
		!Number.isFinite(value.contextWindow) ||
		value.contextWindow < 0
	) {
		return null;
	}
	return {
		provider: value.provider,
		id: value.id,
		contextWindow: value.contextWindow,
	};
}

function parsePrefillBaselineSource(value: unknown): PrefillBaselineSource | null {
	if (value === "server" || value === "estimated") {
		return value;
	}
	return null;
}

export function formatModelKey(model: Pick<ModelSnapshot, "provider" | "id">): string {
	return `${model.provider}/${model.id}`;
}

export function createInitialWindowState(model?: ModelSnapshot | null): WindowState {
	return {
		windowNumber: 0,
		prefillBaselineTokens: null,
		prefillBaselineSource: null,
		lastModel: model ? cloneModelSnapshot(model) : null,
		lastCompactionLeafId: null,
		lastCompactionAt: null,
	};
}

export function restoreWindowStateFromEntries(
	entries: readonly SessionEntryLike[],
	currentModel?: ModelSnapshot | null,
): WindowState {
	let state = createInitialWindowState(null);
	let latestCompactionIdx = -1;

	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		if (entry.type === "custom" && entry.customType === WINDOW_STATE_CUSTOM_TYPE && isRecord(entry.data)) {
			const data = entry.data;
			const windowNumber = nonNegativeFinite(data.windowNumber);
			const incomingWindowNumber = windowNumber !== null ? Math.floor(windowNumber) : null;
			const isStaleCustomWindow =
				(incomingWindowNumber !== null && incomingWindowNumber < state.windowNumber) ||
				(latestCompactionIdx >= 0 && incomingWindowNumber === null);

			const prefillBaselineTokens =
				data.prefillBaselineTokens === null ? null : nonNegativeFinite(data.prefillBaselineTokens);
			const hasValidBaselineField =
				data.prefillBaselineTokens === null || prefillBaselineTokens !== null;
			const parsedSource =
				data.prefillBaselineSource === null
					? null
					: parsePrefillBaselineSource(data.prefillBaselineSource);
			const hasValidSourceField =
				data.prefillBaselineSource === null || parsedSource !== null;
			const parsedLastModel =
				data.lastModel === null ? null : parseModelSnapshot(data.lastModel);
			const hasValidLastModelField =
				data.lastModel === null || parsedLastModel !== null;
			const lastCompactionLeafId =
				data.lastCompactionLeafId === null
					? null
					: typeof data.lastCompactionLeafId === "string"
						? data.lastCompactionLeafId
						: state.lastCompactionLeafId;
			const lastCompactionAt =
				data.lastCompactionAt === null
					? null
					: typeof data.lastCompactionAt === "number" && Number.isFinite(data.lastCompactionAt)
						? data.lastCompactionAt
						: state.lastCompactionAt;

			const nextBaseline = isStaleCustomWindow
				? state.prefillBaselineTokens
				: hasValidBaselineField
					? prefillBaselineTokens
					: state.prefillBaselineTokens;
			const nextSource = isStaleCustomWindow
				? state.prefillBaselineSource
				: nextBaseline === null
					? null
					: hasValidSourceField
						? parsedSource
						: state.prefillBaselineSource;

			state = {
				windowNumber:
					incomingWindowNumber !== null
						? Math.max(state.windowNumber, incomingWindowNumber)
						: state.windowNumber,
				prefillBaselineTokens: nextBaseline !== null ? Math.floor(nextBaseline) : null,
				prefillBaselineSource: nextSource,
				lastModel: hasValidLastModelField ? parsedLastModel : state.lastModel,
				lastCompactionLeafId,
				lastCompactionAt,
			};
		} else if (entry.type === "message" && entry.message?.role === "assistant" &&
			entry.message.stopReason !== "aborted" && entry.message.stopReason !== "error") {
			state = recordServerUsageBaseline(state, entry.message.usage);
		} else if (entry.type === "compaction") {
			latestCompactionIdx = i;
			const rawDetailsWindow = isRecord(entry.details) ? entry.details.windowNumber : undefined;
			const detailsWindow =
				typeof rawDetailsWindow === "number" &&
				Number.isInteger(rawDetailsWindow) &&
				rawDetailsWindow >= 0
					? rawDetailsWindow
					: null;
			const nextWindowNumber =
				detailsWindow !== null
					? Math.max(state.windowNumber + 1, detailsWindow)
					: state.windowNumber + 1;
			const parsedTimestamp =
				typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;

			state = {
				...state,
				windowNumber: nextWindowNumber,
				prefillBaselineTokens: null,
				prefillBaselineSource: null,
				lastCompactionLeafId: entry.id,
				lastCompactionAt: Number.isFinite(parsedTimestamp)
					? parsedTimestamp
					: state.lastCompactionAt,
			};
		}
	}

	if (currentModel && state.lastModel === null) {
		state = {
			...state,
			lastModel: cloneModelSnapshot(currentModel),
		};
	}

	return state;
}

export function calculateUsageTotalTokens(usage: TokenUsage | undefined): number {
	if (!usage) return 0;
	const total = positiveOrZero(usage.totalTokens);
	if (total > 0) return total;
	return (
		positiveOrZero(usage.input) +
		positiveOrZero(usage.output) +
		positiveOrZero(usage.cacheRead) +
		positiveOrZero(usage.cacheWrite)
	);
}

export function calculateUsageInputTokens(usage: TokenUsage | undefined): number {
	if (!usage) return 0;
	const inputSum =
		positiveOrZero(usage.input) +
		positiveOrZero(usage.cacheRead) +
		positiveOrZero(usage.cacheWrite);
	if (inputSum > 0) return inputSum;
	return positiveOrZero(usage.totalTokens);
}

function safeJsonLength(value: unknown, utf8 = false): number {
	if (value === undefined) return 0;
	try {
		const serialized = JSON.stringify(value);
		return serialized ? (utf8 ? Buffer.byteLength(serialized) : serialized.length) : 0;
	} catch {
		return 0;
	}
}

function estimateContentChars(content: string | readonly ContentPart[] | undefined): number {
	if (typeof content === "string") {
		return content.length;
	}
	if (!Array.isArray(content)) {
		return 0;
	}

	let chars = 0;
	for (const part of content) {
		if (!isRecord(part)) continue;
		if (part.type === "text" && typeof part.text === "string") {
			chars += part.text.length;
		} else if (part.type === "thinking" && typeof part.thinking === "string") {
			chars += part.thinking.length;
		} else if (part.type === "toolCall") {
			const nameLen = typeof part.name === "string" ? part.name.length : 0;
			const argsLen = safeJsonLength(part.arguments ?? {});
			chars += nameLen + argsLen;
		} else if (part.type === "image") {
			chars += ESTIMATED_IMAGE_CHARS;
		} else if (typeof part.text === "string") {
			chars += part.text.length;
		}
	}
	return chars;
}

// Composition is display-only. Keep the retention estimator unchanged.
export function visibleTokens(part: ContentPart | string): number {
	if (typeof part === "string") return Math.ceil(Buffer.byteLength(part) / 4);
	if (part.type === "text" && typeof part.text === "string") return visibleTokens(part.text);
	if (part.type === "image") return Math.ceil(ESTIMATED_IMAGE_CHARS / 4);
	if (part.type !== "toolCall") return 0;
	const nameBytes = typeof part.name === "string" ? Buffer.byteLength(part.name) : 0;
	return Math.ceil((nameBytes + safeJsonLength(part.arguments ?? {}, true)) / 4);
}

/** Visible fold deltas only. UTF-8 bytes/4 is a rough multilingual proxy,
 * not a tokenizer. Do not retune admission/retention thresholds or charge
 * the next request for private reasoning that may not be replayed. */
export function foldTextSize(message: AgentLikeMessage) {
	if ((message.role !== "assistant" && message.role !== "toolResult") || !Array.isArray(message.content)) return;
	let chars = 0;
	let bytes = 0;
	for (const part of message.content) {
		if (message.role === "assistant" && part.type === "thinking") continue;
		if (part.type !== "text" || typeof part.text !== "string") return;
		chars += part.text.length;
		bytes += Buffer.byteLength(part.text, "utf8");
	}
	return { chars, tokens: Math.ceil(bytes / 4) };
}

export function estimateMessageTokens(message: AgentLikeMessage): number {
	let chars = 0;

	switch (message.role) {
		case "system": {
			chars = estimateContentChars(message.content);
			if (isRecord(message.sections)) {
				for (const section of Object.values(message.sections)) {
					if (typeof section === "string") {
						chars += section.length;
					}
				}
			}
			if (message.toolsAdded !== undefined) {
				chars += safeJsonLength(message.toolsAdded);
			}
			return Math.ceil(chars / 4);
		}
		case "user":
		case "assistant":
		case "toolResult":
		case "custom": {
			chars = estimateContentChars(message.content);
			return Math.ceil(chars / 4);
		}
		case "bashExecution": {
			if (message.excludeFromContext === true) {
				return 0;
			}
			const commandLen = typeof message.command === "string" ? message.command.length : 0;
			const outputLen = typeof message.output === "string" ? message.output.length : 0;
			chars = commandLen + outputLen;
			return Math.ceil(chars / 4);
		}
		case "branchSummary":
		case "compactionSummary": {
			chars = typeof message.summary === "string" ? message.summary.length : 0;
			return Math.ceil(chars / 4);
		}
		default:
			return 0;
	}
}

export function estimateMessagesTokens(messages: readonly AgentLikeMessage[]): number {
	let total = 0;
	for (const message of messages) {
		total += estimateMessageTokens(message);
	}
	return total;
}

function getValidAssistantUsageTokens(message: AgentLikeMessage): number {
	if (message.role !== "assistant") return 0;
	const assistant = message as AssistantLikeMessage;
	if (assistant.stopReason === "aborted" || assistant.stopReason === "error") {
		return 0;
	}
	return calculateUsageTotalTokens(assistant.usage);
}

function estimateFallbackProjectedTokens(projectedEntries: readonly ProjectedEntryLike[]): number {
	let latestSystemMessage: AgentLikeMessage | null = null;
	let nonSystemTokens = 0;

	for (const entry of projectedEntries) {
		for (const message of entry.messages) {
			if (message.role === "system") {
				latestSystemMessage = message;
			} else {
				nonSystemTokens += estimateMessageTokens(message);
			}
		}
	}

	const systemTokens = latestSystemMessage ? estimateMessageTokens(latestSystemMessage) : 0;
	return systemTokens + nonSystemTokens;
}

export function hasUnconfirmedPostCompactionUsage(
	projectedEntries: readonly ProjectedEntryLike[],
	branchEntries: readonly SessionEntryLike[],
): boolean {
	let latestCompactionIdx = -1;
	for (let i = branchEntries.length - 1; i >= 0; i--) {
		if (branchEntries[i].type === "compaction") {
			latestCompactionIdx = i;
			break;
		}
	}
	if (latestCompactionIdx < 0) {
		return false;
	}

	const projectedUsageEntryIds = new Set<string>();
	for (const entry of projectedEntries) {
		if (entry.messages.some((message) => getValidAssistantUsageTokens(message) > 0)) {
			projectedUsageEntryIds.add(entry.sourceEntry.id);
		}
	}

	for (let i = latestCompactionIdx + 1; i < branchEntries.length; i++) {
		if (projectedUsageEntryIds.has(branchEntries[i].id)) {
			return false;
		}
	}
	return true;
}

/** A committed ORION batch changes only known, already-consumed blocks.
 * Rebase the last measured prefix by the visible text removed, rather than
 * retokenizing the entire multilingual window with the chars/4 heuristic.
 * Never carry a measurement across a cut, unknown edit, or missing target. */
function foldSavingsSinceUsage(
	projection: readonly ProjectedEntryLike[],
	branch: readonly SessionEntryLike[],
	usageIdx: number,
	branchUsageIdx: number,
): number | undefined {
	if (branchUsageIdx < 0) return;
	const edits = branchEdits(branch);
	const targets = new Set<string>();
	for (let i = branchUsageIdx + 1; i < branch.length; i++) {
		const entry = branch[i];
		if (entry.type === "compaction") return;
		if (entry.type !== "context_edit") continue;
		if (!entry.targetId || !edits.has(entry.targetId) || edits.get(entry.targetId) === "other") return;
		targets.add(entry.targetId);
	}
	let saved = 0;
	for (let i = 0; i < usageIdx && targets.size; i++) {
		const { sourceEntry, messages } = projection[i];
		if (!targets.delete(sourceEntry.id)) continue;
		const original = sourceEntry.message;
		const kind = edits.get(sourceEntry.id);
		if (!original || !kind || kind === "other" || original.role !== (kind === "assistant" ? "assistant" : "toolResult")) return;
		const [current] = messages;
		if (messages.length !== 1 || current.role !== original.role || !Array.isArray(current.content) ||
			current.content.length !== 1 || current.content[0].type !== "text" ||
			current.content[0].text !== marker(sourceEntry.id, kind)) return;
		const size = foldTextSize(original);
		if (!size) return;
		saved += Math.max(0, size.tokens - estimateMessageTokens(current));
	}
	return targets.size === 0 ? saved : undefined;
}

export function estimateActiveContextTokens(
	projectedEntries: readonly ProjectedEntryLike[],
	branchEntries?: readonly SessionEntryLike[],
): number {
	if (projectedEntries.length === 0) {
		return 0;
	}

	let usageEntryIdx = -1;
	let usageMsgIdx = -1;
	let usageTokens = 0;

	for (let entryIdx = projectedEntries.length - 1; entryIdx >= 0; entryIdx--) {
		const messages = projectedEntries[entryIdx].messages;
		for (let msgIdx = messages.length - 1; msgIdx >= 0; msgIdx--) {
			const tokens = getValidAssistantUsageTokens(messages[msgIdx]);
			if (tokens > 0) {
				usageEntryIdx = entryIdx;
				usageMsgIdx = msgIdx;
				usageTokens = tokens;
				break;
			}
		}
		if (usageEntryIdx >= 0) break;
	}

	if (usageEntryIdx >= 0) {
		let foldedTokens: number | undefined = 0;
		if (branchEntries !== undefined) {
			const usageSourceId = projectedEntries[usageEntryIdx].sourceEntry.id;
			const branchUsageIdx = branchEntries.findIndex((entry) => entry.id === usageSourceId);
			let latestInvalidatingIdx = -1;
			for (let i = branchEntries.length - 1; i >= 0; i--) {
				const type = branchEntries[i].type;
				if (type === "compaction" || type === "context_edit") {
					latestInvalidatingIdx = i;
					break;
				}
			}
			if (branchUsageIdx <= latestInvalidatingIdx) {
				foldedTokens = foldSavingsSinceUsage(projectedEntries, branchEntries, usageEntryIdx, branchUsageIdx);
			}
		}

		if (foldedTokens !== undefined) {
			let trailingTokens = 0;
			const firstEntryMsgs = projectedEntries[usageEntryIdx].messages;
			for (let msgIdx = usageMsgIdx + 1; msgIdx < firstEntryMsgs.length; msgIdx++) {
				trailingTokens += estimateMessageTokens(firstEntryMsgs[msgIdx]);
			}
			for (let entryIdx = usageEntryIdx + 1; entryIdx < projectedEntries.length; entryIdx++) {
				trailingTokens += estimateMessagesTokens(projectedEntries[entryIdx].messages);
			}
			const estimate = usageTokens + trailingTokens - foldedTokens;
			return foldedTokens > 0 ? Math.max(estimate, estimateFallbackProjectedTokens(projectedEntries)) : estimate;
		}
	}

	return estimateFallbackProjectedTokens(projectedEntries);
}

export function recordServerUsageBaseline(
	state: WindowState,
	usage: TokenUsage | undefined,
): WindowState {
	if (state.prefillBaselineSource === "server") {
		return state;
	}
	const baseline = calculateUsageInputTokens(usage);
	if (baseline <= 0) {
		return state;
	}
	return {
		...state,
		prefillBaselineTokens: Math.floor(baseline),
		prefillBaselineSource: "server",
	};
}

export function setEstimatedBaselineIfMissing(state: WindowState, tokens: number): WindowState {
	if (state.prefillBaselineSource === "server" || state.prefillBaselineTokens !== null) {
		return state;
	}
	if (!Number.isFinite(tokens)) {
		return state;
	}
	return {
		...state,
		prefillBaselineTokens: Math.max(0, Math.floor(tokens)),
		prefillBaselineSource: "estimated",
	};
}

export function advanceWindowState(
	state: WindowState,
	compactionLeafId: string | null,
	now?: number,
): WindowState {
	return {
		...state,
		windowNumber: state.windowNumber + 1,
		prefillBaselineTokens: null,
		prefillBaselineSource: null,
		lastCompactionLeafId: compactionLeafId,
		lastCompactionAt: now ?? Date.now(),
	};
}

export function computeContextWindowStatus(
	activeContextTokens: number,
	contextWindow: number,
	windowState: WindowState,
	config: ResolvedModelCompactConfig,
): ContextWindowStatus {
	const safeActiveTokens = Math.max(0, Number.isFinite(activeContextTokens) ? activeContextTokens : 0);
	const safeWindow = Math.max(0, Number.isFinite(contextWindow) ? contextWindow : 0);

	const hardWindowLimit = Math.max(1, Math.floor((safeWindow * config.hardWindowPercent) / 100));
	const percentLimit = Math.max(1, Math.floor((safeWindow * config.autoCompactPercent) / 100));

	let scopeTokens: number;
	let autoCompactLimit: number;

	if (config.scope === "body_after_prefix") {
		const baseline = windowState.prefillBaselineTokens ?? safeActiveTokens;
		scopeTokens = Math.max(0, safeActiveTokens - baseline);
		autoCompactLimit =
			config.bodyAfterPrefixTokenLimit ?? config.autoCompactTokenLimit ?? percentLimit;
	} else {
		scopeTokens = safeActiveTokens;
		autoCompactLimit =
			config.autoCompactTokenLimit !== undefined
				? Math.min(percentLimit, config.autoCompactTokenLimit)
				: percentLimit;
	}

	const hardLimitReached = safeActiveTokens >= hardWindowLimit;
	const tokenLimitReached = scopeTokens >= autoCompactLimit || hardLimitReached;

	const postTurnLimit =
		config.postTurnPercent > 0 ? Math.floor((safeWindow * config.postTurnPercent) / 100) : null;
	const postTurnReached =
		postTurnLimit !== null && (tokenLimitReached || scopeTokens >= postTurnLimit);

	const usagePercent =
		safeWindow > 0 ? Math.round((safeActiveTokens / safeWindow) * 1000) / 10 : 0;

	return {
		activeContextTokens: safeActiveTokens,
		scopeTokens,
		autoCompactLimit,
		hardWindowLimit,
		postTurnLimit,
		asyncThresholdLimit: null,
		prefillBaselineTokens: windowState.prefillBaselineTokens,
		usagePercent,
		tokenLimitReached,
		hardLimitReached,
		postTurnReached,
		asyncThresholdReached: false,
	};
}

export function evaluateCompactionTrigger(input: TriggerEvaluationInput): TriggerDecision {
	const {
		phase,
		activeContextTokens,
		currentModel,
		previousModel,
		windowState,
		config,
		hasFollowUpWork,
	} = input;

	const status = computeContextWindowStatus(
		activeContextTokens,
		currentModel.contextWindow,
		windowState,
		config,
	);

	if (!config.enabled || currentModel.contextWindow <= 0) {
		return {
			action: "none",
			reason: "disabled_or_invalid_window",
			status,
		};
	}

	// Priority 1: ModelDownshift pre-compaction using the larger previous model.
	if (
		config.modelDownshiftEnabled &&
		previousModel != null &&
		previousModel.contextWindow > currentModel.contextWindow &&
		(status.activeContextTokens >= status.autoCompactLimit ||
			status.activeContextTokens >= status.hardWindowLimit)
	) {
		return {
			action: "model_downshift",
			reason: "model_downshift_threshold_reached",
			status,
			compactionModel: previousModel,
		};
	}

	// Priority 2: Synchronous compaction when token limit or hard window limit is reached.
	const canSyncInPhase =
		phase === "pre_turn" ||
		(phase === "mid_turn" && hasFollowUpWork) ||
		phase === "post_turn";

	if (status.tokenLimitReached && canSyncInPhase) {
		return {
			action: "sync_compact",
			reason: status.hardLimitReached ? "hard_window_limit_reached" : "auto_compact_limit_reached",
			status,
		};
	}

	// Priority 3: Idle post-turn compaction.
	if (phase === "post_turn" && !hasFollowUpWork && status.postTurnReached) {
		return {
			action: "post_turn_compact",
			reason: "post_turn_threshold_reached",
			status,
		};
	}

	return {
		action: "none",
		reason: "below_thresholds",
		status,
	};
}

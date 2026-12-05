import { homedir } from "node:os";
import { isAbsolute, join, normalize, resolve } from "node:path";
import { estimateActiveContextTokens, estimateMessagesTokens } from "./token-window.ts";
import type {
	AgentLikeMessage,
	AssistantLikeMessage,
	BranchSummaryLikeMessage,
	CompactionSummaryLikeMessage,
	CompactionTriggerPhase,
	ContentPart,
	CustomLikeMessage,
	HybridRetentionPlan,
	ProjectedEntryLike,
	ResolvedModelCompactConfig,
	RetainedAssistantResponse,
	RetainedUserGoal,
	SessionEntryLike,
	TrackedFileOperations,
} from "./types.ts";

export const RETAINED_USER_GOALS_OPEN = "<retained-user-goals>";
export const RETAINED_USER_GOALS_CLOSE = "</retained-user-goals>";
export const LAST_ASSISTANT_RESPONSE_OPEN = "<last-assistant-response>";
export const LAST_ASSISTANT_RESPONSE_CLOSE = "</last-assistant-response>";

const TRUNCATION_SUFFIX = "\n...[truncated]";
const MIN_TRUNCATION_BUDGET_TOKENS = 32;

const DEFAULT_LAST_ASSISTANT_MAX_TOKENS = 3_000;
const OVERFLOW_LAST_ASSISTANT_MAX_TOKENS = 1_500;
const DEFAULT_LAST_ASSISTANT_WINDOW_RATIO = 0.1;
const OVERFLOW_LAST_ASSISTANT_WINDOW_RATIO = 0.05;
const COMBINED_ANCHORS_WINDOW_RATIO = 0.2;
const OVERFLOW_COMBINED_ANCHORS_WINDOW_RATIO = 0.1;
const MIN_LAST_ASSISTANT_BUDGET_TOKENS = 64;
export const GIANT_THINKING_DIVERT_THRESHOLD_TOKENS = 4_000;

const MODIFIED_TOOL_NAMES = new Set([
	"write",
	"edit",
	"multiedit",
	"multi_edit",
	"notebookedit",
	"notebook_edit",
	"create_file",
	"delete_file",
	"remove_file",
	"rename_file",
	"move_file",
	"apply_patch",
	"patch",
]);

const READ_TOOL_NAMES = new Set([
	"read",
	"read_file",
	"view",
	"view_file",
	"cat",
	"head",
	"tail",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseTimestampMs(value: string | undefined): number {
	if (typeof value !== "string") return 0;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : 0;
}

export function isValidCutPointMessage(message: AgentLikeMessage): boolean {
	switch (message.role) {
		case "user":
		case "bashExecution":
		case "custom":
		case "branchSummary":
			return true;
		case "assistant": {
			if (message.stopReason === "error" || message.stopReason === "aborted") {
				return false;
			}
			if (!Array.isArray(message.content) || message.content.length === 0) {
				return false;
			}
			return message.content.some((part) => {
				if (part.type === "thinking") {
					return false;
				}
				if (part.type === "text") {
					return typeof part.text === "string" && part.text.trim().length > 0;
				}
				return true;
			});
		}
		case "toolResult":
		case "system":
		case "compactionSummary":
			return false;
		default:
			return false;
	}
}

export function buildSimpleProjection(
	branchEntries: readonly SessionEntryLike[],
): ProjectedEntryLike[] {
	if (branchEntries.length === 0) {
		return [];
	}

	let compactionIdx = -1;
	for (let i = branchEntries.length - 1; i >= 0; i--) {
		if (branchEntries[i].type === "compaction") {
			compactionIdx = i;
			break;
		}
	}

	const contextEntries: SessionEntryLike[] = [];
	if (compactionIdx >= 0) {
		const latestCompaction = branchEntries[compactionIdx];
		contextEntries.push(latestCompaction);

		const firstKeptId = latestCompaction.firstKeptEntryId;
		if (typeof firstKeptId === "string" && firstKeptId.length > 0 && firstKeptId !== latestCompaction.id) {
			let firstKeptIdx = -1;
			for (let i = 0; i < compactionIdx; i++) {
				if (branchEntries[i].id === firstKeptId) {
					firstKeptIdx = i;
					break;
				}
			}
			if (firstKeptIdx >= 0) {
				for (let i = firstKeptIdx; i < compactionIdx; i++) {
					const entry = branchEntries[i];
					if (entry.type === "message" && entry.message?.role === "system") {
						continue;
					}
					contextEntries.push(entry);
				}
			}
		}

		for (let i = compactionIdx + 1; i < branchEntries.length; i++) {
			contextEntries.push(branchEntries[i]);
		}
	} else {
		for (const entry of branchEntries) {
			contextEntries.push(entry);
		}
	}

	const editsByTarget = new Map<string, { content: unknown } | null>();
	for (const entry of contextEntries) {
		if (entry.type === "context_edit" && typeof entry.targetId === "string" && entry.targetId.length > 0) {
			if (entry.replacement === null) {
				editsByTarget.set(entry.targetId, null);
			} else if (isRecord(entry.replacement) && "content" in entry.replacement) {
				editsByTarget.set(entry.targetId, { content: entry.replacement.content });
			}
		}
	}

	const projected: ProjectedEntryLike[] = [];

	for (let i = 0; i < contextEntries.length; i++) {
		const entry = contextEntries[i];
		const hasEdit = editsByTarget.has(entry.id);
		const edit = editsByTarget.get(entry.id);

		if (hasEdit && edit === null) {
			projected.push({ sourceEntry: entry, messages: [] });
			continue;
		}

		if (entry.type === "compaction") {
			if (i === 0 && compactionIdx >= 0) {
				const summaryMsg: CompactionSummaryLikeMessage = {
					role: "compactionSummary",
					summary: typeof entry.summary === "string" ? entry.summary : "",
					tokensBefore: typeof entry.tokensBefore === "number" ? entry.tokensBefore : 0,
					timestamp: parseTimestampMs(entry.timestamp),
				};
				const messages: AgentLikeMessage[] =
					isRecord(entry.systemMessage) && entry.systemMessage.role === "system"
						? [entry.systemMessage as AgentLikeMessage, summaryMsg]
						: [summaryMsg];
				projected.push({ sourceEntry: entry, messages });
			} else {
				projected.push({ sourceEntry: entry, messages: [] });
			}
			continue;
		}

		if (entry.type === "message") {
			if (!entry.message) {
				projected.push({ sourceEntry: entry, messages: [] });
				continue;
			}
			if (hasEdit && edit) {
				const role = entry.message.role;
				const wrappedContent =
					(role === "assistant" || role === "toolResult") && typeof edit.content === "string"
						? [{ type: "text" as const, text: edit.content }]
						: edit.content;
				const replaced = {
					...entry.message,
					content: wrappedContent,
				} as AgentLikeMessage;
				projected.push({ sourceEntry: entry, messages: [replaced] });
			} else {
				projected.push({ sourceEntry: entry, messages: [entry.message] });
			}
			continue;
		}

		if (entry.type === "custom_message") {
			const customMsg: CustomLikeMessage = {
				role: "custom",
				customType: typeof entry.customType === "string" ? entry.customType : "",
				content: (hasEdit && edit ? edit.content : (entry.content ?? "")) as string | ContentPart[],
				display: typeof entry.display === "boolean" ? entry.display : true,
				...(entry.details !== undefined ? { details: entry.details } : {}),
				timestamp: parseTimestampMs(entry.timestamp),
			};
			projected.push({ sourceEntry: entry, messages: [customMsg] });
			continue;
		}

		if (entry.type === "branch_summary") {
			const branchMsg: BranchSummaryLikeMessage = {
				role: "branchSummary",
				summary: typeof entry.summary === "string" ? entry.summary : "",
				fromId: typeof entry.fromId === "string" ? entry.fromId : null,
				timestamp: parseTimestampMs(entry.timestamp),
			};
			projected.push({ sourceEntry: entry, messages: [branchMsg] });
			continue;
		}

		projected.push({ sourceEntry: entry, messages: [] });
	}

	return projected;
}

export interface ExtractFileOperationsOptions {
	/** Working directory used to resolve relative paths to canonical absolute paths. */
	cwd?: string;
	/** Home directory override for `~` expansion (defaults to `os.homedir()`). */
	homeDir?: string;
}

/**
 * Normalize a tracked file path to a single canonical form so identical files
 * referenced via repo-relative, cwd-relative, tilde, `@`-prefixed, or absolute
 * paths never duplicate in `readFiles` / `modifiedFiles`.
 *
 * When `cwd` is provided, every path is resolved to a canonical absolute path.
 * When `cwd` is omitted (e.g. isolated unit tests), paths are still cleaned of
 * whitespace, leading `@`, `~` expansion, redundant separators, and leading `./`.
 */
export function normalizeTrackedFilePath(
	rawPath: string,
	options?: ExtractFileOperationsOptions,
): string | null {
	let cleaned = rawPath.trim();
	if (cleaned.startsWith("@")) {
		cleaned = cleaned.slice(1).trim();
	}
	if (cleaned.length === 0) {
		return null;
	}

	const home = options?.homeDir ?? homedir();
	if (cleaned === "~") {
		cleaned = home;
	} else if (cleaned.startsWith("~/") || cleaned.startsWith("~\\")) {
		cleaned = join(home, cleaned.slice(2));
	}

	const cwd = options?.cwd?.trim();
	if (cwd && cwd.length > 0) {
		const expandedCwd =
			cwd === "~"
				? home
				: cwd.startsWith("~/") || cwd.startsWith("~\\")
					? join(home, cwd.slice(2))
					: cwd;
		return resolve(expandedCwd, cleaned);
	}

	if (isAbsolute(cleaned)) {
		return resolve(cleaned);
	}

	const normalized = normalize(cleaned);
	if (normalized === ".") {
		return null;
	}
	return normalized.startsWith("./") || normalized.startsWith(".\\")
		? normalized.slice(2)
		: normalized;
}

function recordTrackedPath(
	targetSet: Set<string>,
	rawPath: string,
	options?: ExtractFileOperationsOptions,
): void {
	const canonical = normalizeTrackedFilePath(rawPath, options);
	if (canonical !== null) {
		targetSet.add(canonical);
	}
}

function extractToolPath(args: Record<string, unknown>): string | null {
	const candidates = [args.path, args.file_path, args.filePath];
	for (const candidate of candidates) {
		if (typeof candidate === "string") {
			const trimmed = candidate.trim();
			if (trimmed.length > 0) {
				return trimmed;
			}
		}
	}
	return null;
}

function recordToolFileOperation(
	toolNameRaw: unknown,
	argsRaw: unknown,
	readSet: Set<string>,
	modifiedSet: Set<string>,
	options?: ExtractFileOperationsOptions,
): void {
	const toolName = typeof toolNameRaw === "string" ? toolNameRaw.trim().toLowerCase() : "";
	const args = isRecord(argsRaw) ? argsRaw : null;
	if (!toolName || !args) {
		return;
	}
	if (toolName === "codemode" && typeof args.code === "string") {
		extractCodemodeFileOperations(args.code, readSet, modifiedSet, options);
		return;
	}
	const filePath = extractToolPath(args);
	if (!filePath) {
		return;
	}
	if (MODIFIED_TOOL_NAMES.has(toolName)) {
		recordTrackedPath(modifiedSet, filePath, options);
	} else if (READ_TOOL_NAMES.has(toolName)) {
		recordTrackedPath(readSet, filePath, options);
	}
}

const CODEMODE_TOOL_CALL_RE = /\btools\.([a-zA-Z_][a-zA-Z0-9_]*)\s*\(\s*\{/g;
const CODEMODE_PATH_PROP_RE =
	/\b(?:path|file_path|filePath)\s*:\s*(?:"([^"\\\r\n]+)"|'([^'\\\r\n]+)'|`([^`\\$\r\n]+)`)/;

function extractBalancedObjectSlice(source: string, openBraceIdx: number): string | null {
	let depth = 0;
	let quote: string | null = null;
	let escaped = false;

	for (let i = openBraceIdx; i < source.length; i++) {
		const ch = source[i];
		if (quote !== null) {
			if (escaped) {
				escaped = false;
			} else if (ch === "\\") {
				escaped = true;
			} else if (ch === quote) {
				quote = null;
			}
			continue;
		}
		if (ch === "\"" || ch === "'" || ch === "`") {
			quote = ch;
			continue;
		}
		if (ch === "{") {
			depth++;
		} else if (ch === "}") {
			depth--;
			if (depth === 0) {
				return source.slice(openBraceIdx + 1, i);
			}
		}
	}
	return null;
}

function extractCodemodeFileOperations(
	code: string,
	readSet: Set<string>,
	modifiedSet: Set<string>,
	options?: ExtractFileOperationsOptions,
): void {
	CODEMODE_TOOL_CALL_RE.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = CODEMODE_TOOL_CALL_RE.exec(code)) !== null) {
		const op = match[1].toLowerCase();
		if (!MODIFIED_TOOL_NAMES.has(op) && !READ_TOOL_NAMES.has(op)) {
			continue;
		}
		const openBraceIdx = match.index + match[0].length - 1;
		const body = extractBalancedObjectSlice(code, openBraceIdx);
		if (!body) {
			continue;
		}
		const pathMatch = CODEMODE_PATH_PROP_RE.exec(body);
		const filePath = (pathMatch?.[1] ?? pathMatch?.[2] ?? pathMatch?.[3] ?? "").trim();
		if (filePath.length === 0) {
			continue;
		}
		if (MODIFIED_TOOL_NAMES.has(op)) {
			recordTrackedPath(modifiedSet, filePath, options);
		} else {
			recordTrackedPath(readSet, filePath, options);
		}
	}
}

export function extractFileOperations(
	compactedEntries: readonly ProjectedEntryLike[],
	previousDetails?: unknown,
	options?: ExtractFileOperationsOptions,
): TrackedFileOperations {
	const readSet = new Set<string>();
	const modifiedSet = new Set<string>();

	if (isRecord(previousDetails)) {
		if (Array.isArray(previousDetails.readFiles)) {
			for (const item of previousDetails.readFiles) {
				if (typeof item === "string") {
					recordTrackedPath(readSet, item, options);
				}
			}
		}
		if (Array.isArray(previousDetails.modifiedFiles)) {
			for (const item of previousDetails.modifiedFiles) {
				if (typeof item === "string") {
					recordTrackedPath(modifiedSet, item, options);
				}
			}
		}
	}

	for (const entry of compactedEntries) {
		for (const message of entry.messages) {
			if (message.role === "toolResult") {
				// Pi records structured nested tool calls (e.g. from codemode scripts) on toolResult.
				const nestedCalls = isRecord(message.nestedCalls) ? message.nestedCalls.calls : undefined;
				if (Array.isArray(nestedCalls)) {
					for (const call of nestedCalls) {
						if (isRecord(call)) {
							recordToolFileOperation(call.name, call.arguments, readSet, modifiedSet, options);
						}
					}
				}
				continue;
			}
			if (message.role !== "assistant" || !Array.isArray(message.content)) {
				continue;
			}
			for (const part of message.content) {
				if (!isRecord(part) || part.type !== "toolCall") {
					continue;
				}
				recordToolFileOperation(part.name, part.arguments, readSet, modifiedSet, options);
			}
		}
	}

	const modifiedFiles = Array.from(modifiedSet).sort();
	const readFiles = Array.from(readSet)
		.filter((file) => !modifiedSet.has(file))
		.sort();

	return { readFiles, modifiedFiles };
}

function extractUserText(content: string | readonly ContentPart[]): string {
	if (typeof content === "string") {
		return content.trim();
	}
	if (!Array.isArray(content)) {
		return "";
	}
	const parts: string[] = [];
	for (const part of content) {
		if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
			const trimmed = part.text.trim();
			if (trimmed.length > 0) {
				parts.push(trimmed);
			}
		}
	}
	return parts.join("\n").trim();
}

function isCompactionSummaryWrapper(text: string): boolean {
	return (
		text.startsWith(RETAINED_USER_GOALS_OPEN) ||
		text.startsWith(LAST_ASSISTANT_RESPONSE_OPEN) ||
		text.startsWith("<compaction-summary>") ||
		text.startsWith("<summary>")
	);
}

const LOW_SIGNAL_USER_MESSAGES = new Set([
	"continue",
	"go on",
	"proceed",
	"resume",
	"keep going",
	"next",
	"ok",
	"okay",
	"yes",
	"yep",
	"yeah",
	"sure",
	"go",
	"go ahead",
	"start",
	"do it",
	"sounds good",
	"lgtm",
	"继续",
	"继续工作",
	"继续做",
	"继续吧",
	"继续执行",
	"可以",
	"开始",
	"好的",
	"好",
	"好吧",
	"行",
	"行吧",
	"嗯",
	"没问题",
	"同意",
]);

function normalizeUserGoalKey(text: string): string {
	return text.replace(/\s+/g, " ").trim().toLowerCase();
}

function isLowSignalContinuationMessage(normalized: string): boolean {
	const stripped = normalized.replace(/[.!?,;。！？，；]+$/u, "").trim();
	return LOW_SIGNAL_USER_MESSAGES.has(stripped);
}

export function extractRetainedUserGoals(
	compactedEntries: readonly ProjectedEntryLike[],
	maxTokens: number,
): RetainedUserGoal[] {
	if (!Number.isFinite(maxTokens) || maxTokens <= 0) {
		return [];
	}

	const selected: RetainedUserGoal[] = [];
	const seenNormalized = new Set<string>();
	let usedTokens = 0;

	for (let i = compactedEntries.length - 1; i >= 0; i--) {
		const entry = compactedEntries[i];
		for (let j = entry.messages.length - 1; j >= 0; j--) {
			const message = entry.messages[j];
			if (message.role !== "user") {
				continue;
			}
			const text = extractUserText(message.content);
			if (text.length === 0 || isCompactionSummaryWrapper(text)) {
				continue;
			}

			const normalizedKey = normalizeUserGoalKey(text);
			if (isLowSignalContinuationMessage(normalizedKey) || seenNormalized.has(normalizedKey)) {
				continue;
			}
			seenNormalized.add(normalizedKey);

			const estimatedTokens = Math.ceil(text.length / 4);
			const remainingTokens = maxTokens - usedTokens;
			if (remainingTokens <= 0) {
				return selected.reverse();
			}

			if (estimatedTokens <= remainingTokens) {
				selected.push({
					entryId: entry.sourceEntry.id,
					timestamp: message.timestamp,
					text,
					truncated: false,
				});
				usedTokens += estimatedTokens;
			} else {
				if (remainingTokens >= MIN_TRUNCATION_BUDGET_TOKENS) {
					const maxTotalChars = Math.floor(remainingTokens * 4);
					const maxPrefixChars = Math.max(0, maxTotalChars - TRUNCATION_SUFFIX.length);
					const prefix = text.slice(0, maxPrefixChars).trimEnd();
					const truncatedText = prefix.length > 0 ? `${prefix}${TRUNCATION_SUFFIX}` : TRUNCATION_SUFFIX.trimStart();
					selected.push({
						entryId: entry.sourceEntry.id,
						timestamp: message.timestamp,
						text: truncatedText,
						truncated: true,
					});
				}
				return selected.reverse();
			}
		}
	}

	return selected.reverse();
}

const NON_CONTEXT_METADATA_TYPES = new Set([
	"custom",
	"model_change",
	"thinking_level_change",
	"label",
	"session_info",
	"usage",
]);

function extractAssistantPlainText(content: readonly ContentPart[]): string {
	const parts: string[] = [];
	for (const part of content) {
		if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
			const trimmed = part.text.trim();
			if (trimmed.length > 0) {
				parts.push(trimmed);
			}
		}
	}
	return parts.join("\n").trim();
}

function hasToolCallParts(content: readonly ContentPart[]): boolean {
	return content.some((part) => isRecord(part) && part.type === "toolCall");
}

function estimateAssistantThinkingTokens(content: readonly ContentPart[]): number {
	let chars = 0;
	for (const part of content) {
		if (isRecord(part) && part.type === "thinking" && typeof part.thinking === "string") {
			chars += part.thinking.length;
		}
	}
	return Math.ceil(chars / 4);
}

function isEligibleFinalAssistantMessage(
	message: AgentLikeMessage,
): message is AssistantLikeMessage {
	if (message.role !== "assistant") {
		return false;
	}
	if (
		message.stopReason === "error" ||
		message.stopReason === "aborted" ||
		message.stopReason === "toolUse"
	) {
		return false;
	}
	if (!Array.isArray(message.content) || message.content.length === 0) {
		return false;
	}
	if (hasToolCallParts(message.content)) {
		return false;
	}
	return extractAssistantPlainText(message.content).length > 0;
}

function resolveLastAssistantFallbackBudgetTokens(args: {
	keepRecentTokens: number;
	triggerPhase?: CompactionTriggerPhase;
	targetContextWindow?: number;
}): number {
	const { keepRecentTokens, triggerPhase, targetContextWindow } = args;
	if (!Number.isFinite(keepRecentTokens) || keepRecentTokens <= 0) {
		return 0;
	}
	if (triggerPhase === "mid_turn") {
		return 0;
	}

	const isOverflow = triggerPhase === "overflow";
	const baseCap = isOverflow
		? OVERFLOW_LAST_ASSISTANT_MAX_TOKENS
		: DEFAULT_LAST_ASSISTANT_MAX_TOKENS;

	let budget = Math.min(baseCap, keepRecentTokens);
	if (
		typeof targetContextWindow === "number" &&
		Number.isFinite(targetContextWindow) &&
		targetContextWindow > 0
	) {
		const ratio = isOverflow
			? OVERFLOW_LAST_ASSISTANT_WINDOW_RATIO
			: DEFAULT_LAST_ASSISTANT_WINDOW_RATIO;
		budget = Math.min(budget, Math.floor(targetContextWindow * ratio));
	}

	if (budget < MIN_LAST_ASSISTANT_BUDGET_TOKENS) {
		return 0;
	}
	return Math.floor(budget);
}

function truncateAssistantHeadTail(
	text: string,
	maxTokens: number,
): { text: string; truncated: boolean } {
	const maxChars = Math.max(0, Math.floor(maxTokens * 4));
	if (text.length <= maxChars) {
		return { text, truncated: false };
	}
	if (maxChars === 0) {
		return { text: "", truncated: true };
	}

	const maxMarkerLen = `\n\n[... ${text.length} chars omitted; see summary above ...]\n\n`.length;
	const contentBudget = maxChars - maxMarkerLen;
	if (contentBudget >= 64) {
		const headChars = Math.floor(contentBudget * 0.35);
		const tailChars = contentBudget - headChars;
		const head = text.slice(0, headChars).trimEnd();
		const tail = text.slice(text.length - tailChars).trimStart();
		const omitted = Math.max(1, text.length - head.length - tail.length);
		const marker = `\n\n[... ${omitted} chars omitted; see summary above ...]\n\n`;
		return {
			text: `${head}${marker}${tail}`,
			truncated: true,
		};
	}

	const prefix = "...[truncated]\n";
	if (maxChars > prefix.length + 16) {
		const tail = text.slice(text.length - (maxChars - prefix.length)).trimStart();
		return { text: `${prefix}${tail}`, truncated: true };
	}
	return { text: text.slice(text.length - maxChars).trimStart(), truncated: true };
}

export function extractRetainedLastAssistantResponse(
	compactedEntries: readonly ProjectedEntryLike[],
	keptEntries: readonly ProjectedEntryLike[],
	maxTokens: number,
): RetainedAssistantResponse | undefined {
	if (!Number.isFinite(maxTokens) || maxTokens <= 0) {
		return undefined;
	}

	// Single source of truth: if keptEntries already contains an assistant message,
	// do not duplicate or invert timeline with an older fallback excerpt.
	if (keptEntries.some((entry) => entry.messages.some((message) => message.role === "assistant"))) {
		return undefined;
	}

	for (let i = compactedEntries.length - 1; i >= 0; i--) {
		const entry = compactedEntries[i];
		for (let j = entry.messages.length - 1; j >= 0; j--) {
			const message = entry.messages[j];
			if (message.role === "system" || message.role === "compactionSummary") {
				continue;
			}
			if (!isEligibleFinalAssistantMessage(message)) {
				return undefined;
			}
			const rawText = extractAssistantPlainText(message.content);
			const { text, truncated } = truncateAssistantHeadTail(rawText, maxTokens);
			if (text.length === 0) {
				return undefined;
			}
			return {
				entryId: entry.sourceEntry.id,
				timestamp: message.timestamp,
				text,
				truncated,
				...(message.stopReason !== undefined ? { stopReason: message.stopReason } : {}),
			};
		}
	}

	return undefined;
}

export interface HybridRetentionOptions {
	keepRecentTokensOverride?: number;
	triggerPhase?: CompactionTriggerPhase;
	targetContextWindow?: number;
	/** Working directory used to canonicalize tracked file paths to absolute paths. */
	cwd?: string;
	/** Home directory override for `~` expansion in tracked file paths. */
	homeDir?: string;
}

export function buildHybridRetentionPlan(
	projectedEntries: readonly ProjectedEntryLike[],
	branchEntries: readonly SessionEntryLike[],
	config: ResolvedModelCompactConfig,
	options?: HybridRetentionOptions,
): HybridRetentionPlan | null {
	if (projectedEntries.length === 0) {
		return null;
	}
	for (let i = branchEntries.length - 1; i >= 0; i--) {
		const type = branchEntries[i].type;
		if (NON_CONTEXT_METADATA_TYPES.has(type)) {
			continue;
		}
		if (type === "compaction") {
			return null;
		}
		break;
	}

	const firstSource = projectedEntries[0].sourceEntry;
	const hasActiveCompaction = firstSource.type === "compaction";
	const boundaryStartIndex = hasActiveCompaction ? 1 : 0;
	const previousSummary =
		hasActiveCompaction && typeof firstSource.summary === "string" && firstSource.summary.length > 0
			? firstSource.summary
			: undefined;
	const previousDetails = hasActiveCompaction ? firstSource.details : undefined;

	const keepRecentTokens = options?.keepRecentTokensOverride ?? config.keepRecentTokens;
	const fallbackAssistantMaxTokens = resolveLastAssistantFallbackBudgetTokens({
		keepRecentTokens,
		triggerPhase: options?.triggerPhase,
		targetContextWindow: options?.targetContextWindow,
	});

	let firstKeptIndex: number;
	let firstKeptEntryId: string | null;

	if (!Number.isFinite(keepRecentTokens) || keepRecentTokens <= 0) {
		firstKeptIndex = projectedEntries.length;
		firstKeptEntryId = null;
	} else {
		let accumulated = 0;
		let budgetBoundaryIndex = boundaryStartIndex;

		for (let i = projectedEntries.length - 1; i >= boundaryStartIndex; i--) {
			const entryTokens = estimateMessagesTokens(projectedEntries[i].messages);
			if (accumulated + entryTokens > keepRecentTokens) {
				budgetBoundaryIndex = i + 1;
				break;
			}
			accumulated += entryTokens;
		}

		let cutIdx = budgetBoundaryIndex;
		while (cutIdx < projectedEntries.length) {
			const messages = projectedEntries[cutIdx].messages;
			if (messages.length > 0 && isValidCutPointMessage(messages[0])) {
				break;
			}
			cutIdx++;
		}

		firstKeptIndex = cutIdx;
		firstKeptEntryId =
			cutIdx < projectedEntries.length ? projectedEntries[cutIdx].sourceEntry.id : null;
	}

	// If the sole kept context entry is a final assistant reply dominated by a giant
	// stale thinking block, avoid dragging that thinking payload into the new window:
	// divert it into compactedEntries so its clean plain-text reply is preserved via
	// the bounded <last-assistant-response> fallback block instead.
	if (fallbackAssistantMaxTokens > 0 && firstKeptIndex < projectedEntries.length) {
		const keptContextEntries = projectedEntries
			.slice(firstKeptIndex)
			.filter((entry) => entry.messages.length > 0);
		if (keptContextEntries.length === 1 && keptContextEntries[0].messages.length === 1) {
			const soleMessage = keptContextEntries[0].messages[0];
			if (isEligibleFinalAssistantMessage(soleMessage)) {
				const thinkingTokens = estimateAssistantThinkingTokens(soleMessage.content);
				const textTokens = Math.ceil(extractAssistantPlainText(soleMessage.content).length / 4);
				if (
					thinkingTokens >= GIANT_THINKING_DIVERT_THRESHOLD_TOKENS &&
					thinkingTokens > textTokens
				) {
					firstKeptIndex = projectedEntries.length;
					firstKeptEntryId = null;
				}
			}
		}
	}

	const compactedEntries = projectedEntries.slice(boundaryStartIndex, firstKeptIndex);
	const keptEntries = projectedEntries.slice(firstKeptIndex);

	const hasCompactedMessages = compactedEntries.some((entry) => entry.messages.length > 0);
	if (!hasCompactedMessages) {
		return null;
	}

	const firstKeptMsg =
		firstKeptIndex < projectedEntries.length ? projectedEntries[firstKeptIndex].messages[0] : undefined;
	const isSplitTurn =
		firstKeptMsg?.role === "assistant" &&
		compactedEntries.some((entry) => entry.messages.some((message) => message.role === "user"));

	const retainedLastAssistantResponse = extractRetainedLastAssistantResponse(
		compactedEntries,
		keptEntries,
		fallbackAssistantMaxTokens,
	);

	let effectiveUserGoalsBudget = config.retainedUserMessagesMaxTokens;
	if (
		retainedLastAssistantResponse &&
		typeof options?.targetContextWindow === "number" &&
		Number.isFinite(options.targetContextWindow) &&
		options.targetContextWindow > 0
	) {
		const combinedRatio =
			options.triggerPhase === "overflow"
				? OVERFLOW_COMBINED_ANCHORS_WINDOW_RATIO
				: COMBINED_ANCHORS_WINDOW_RATIO;
		const combinedCap = Math.floor(options.targetContextWindow * combinedRatio);
		const assistantTokens = Math.ceil(retainedLastAssistantResponse.text.length / 4);
		effectiveUserGoalsBudget = Math.min(
			effectiveUserGoalsBudget,
			Math.max(0, combinedCap - assistantTokens),
		);
	}

	const retainedUserGoals = extractRetainedUserGoals(
		compactedEntries,
		effectiveUserGoalsBudget,
	);
	const fileOps = extractFileOperations(compactedEntries, previousDetails, {
		cwd: options?.cwd,
		homeDir: options?.homeDir,
	});
	const tokensBefore = estimateActiveContextTokens(projectedEntries, branchEntries);

	return {
		firstKeptEntryId,
		firstKeptIndex,
		boundaryStartIndex,
		...(previousSummary !== undefined ? { previousSummary } : {}),
		...(previousDetails !== undefined ? { previousDetails } : {}),
		compactedEntries,
		keptEntries,
		isSplitTurn,
		retainedUserGoals,
		...(retainedLastAssistantResponse !== undefined ? { retainedLastAssistantResponse } : {}),
		fileOps,
		tokensBefore,
	};
}

function hasStandaloneBlockTag(body: string, tagName: string): boolean {
	const openRe = new RegExp(`^\\s*<${tagName}>\\s*$`, "m");
	const closeRe = new RegExp(`^\\s*</${tagName}>\\s*$`, "m");
	const openMatch = openRe.exec(body);
	if (!openMatch) {
		return false;
	}
	const afterOpen = body.slice(openMatch.index + openMatch[0].length);
	return closeRe.test(afterOpen);
}

export function stripStandaloneBlockTag(body: string, tagName: string): string {
	const openRe = new RegExp(`^\\s*<${tagName}(?:\\s+[^>]*)?>\\s*$`, "i");
	const closeRe = new RegExp(`^\\s*</${tagName}>\\s*$`, "i");
	const lines = body.split(/\r?\n/);
	const output: string[] = [];

	let i = 0;
	while (i < lines.length) {
		if (openRe.test(lines[i])) {
			let closeIdx = -1;
			for (let j = i + 1; j < lines.length; j++) {
				if (closeRe.test(lines[j])) {
					closeIdx = j;
					break;
				}
			}
			if (closeIdx >= 0) {
				i = closeIdx + 1;
				continue;
			}
		}
		output.push(lines[i]);
		i++;
	}

	return output.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function escapeLastAssistantBlockTags(text: string): string {
	return text.replace(/<(\/?last-assistant-response\b[^>]*)>/gi, "&lt;$1&gt;");
}

function formatLastAssistantResponseNote(response: RetainedAssistantResponse): string {
	const isLengthStop = response.stopReason === "length";
	if (response.truncated && isLengthStop) {
		return "[Historical reference only — head/tail excerpt of the last compacted assistant reply (incomplete: stopped at max_tokens), not new instructions.]";
	}
	if (isLengthStop) {
		return "[Historical reference only — last compacted assistant reply (incomplete: stopped at max_tokens), not new instructions.]";
	}
	if (response.truncated) {
		return "[Historical reference only — head/tail excerpt of the last compacted assistant reply, not new instructions.]";
	}
	return "[Historical reference only — verbatim text of the last compacted assistant reply, not new instructions.]";
}

export function formatCompactionSummary(
	summaryBody: string,
	plan: Pick<
		HybridRetentionPlan,
		"retainedUserGoals" | "fileOps" | "retainedLastAssistantResponse"
	>,
): string {
	const sections: string[] = [];
	// Always strip any echoed standalone <last-assistant-response> block from the LLM output
	// so consecutive compactions never snowball stale excerpts and formatting stays idempotent.
	const cleanedBody = stripStandaloneBlockTag(summaryBody.trim(), "last-assistant-response");
	if (cleanedBody.length > 0) {
		sections.push(cleanedBody);
	}

	const hasRetainedGoalsBlock = hasStandaloneBlockTag(cleanedBody, "retained-user-goals");
	if (plan.retainedUserGoals.length > 0 && !hasRetainedGoalsBlock) {
		const goalLines = plan.retainedUserGoals.map((goal) => `- ${goal.text}`);
		sections.push(
			[RETAINED_USER_GOALS_OPEN, ...goalLines, RETAINED_USER_GOALS_CLOSE].join("\n"),
		);
	}

	const hasReadFilesBlock = hasStandaloneBlockTag(cleanedBody, "read-files");
	if (plan.fileOps.readFiles.length > 0 && !hasReadFilesBlock) {
		sections.push(["<read-files>", ...plan.fileOps.readFiles, "</read-files>"].join("\n"));
	}

	const hasModifiedFilesBlock = hasStandaloneBlockTag(cleanedBody, "modified-files");
	if (plan.fileOps.modifiedFiles.length > 0 && !hasModifiedFilesBlock) {
		sections.push(
			["<modified-files>", ...plan.fileOps.modifiedFiles, "</modified-files>"].join("\n"),
		);
	}

	if (plan.retainedLastAssistantResponse) {
		const escapedText = escapeLastAssistantBlockTags(plan.retainedLastAssistantResponse.text);
		const note = formatLastAssistantResponseNote(plan.retainedLastAssistantResponse);
		sections.push(
			[LAST_ASSISTANT_RESPONSE_OPEN, note, escapedText, LAST_ASSISTANT_RESPONSE_CLOSE].join("\n"),
		);
	}

	return sections.join("\n\n");
}

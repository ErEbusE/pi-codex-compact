import { homedir } from "node:os";
import { isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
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
	ObservedFileOperation,
	ProjectedEntryLike,
	ResolvedModelCompactConfig,
	RetainedAssistantResponse,
	RetainedUserGoal,
	SessionEntryLike,
	TrackedFileOperations,
	TrackedFileToolConfig,
} from "./types.ts";

export const RETAINED_USER_GOALS_OPEN = "<retained-user-goals>";
export const RETAINED_USER_GOALS_CLOSE = "</retained-user-goals>";
export const LAST_ASSISTANT_RESPONSE_OPEN = "<last-assistant-response>";
export const LAST_ASSISTANT_RESPONSE_CLOSE = "</last-assistant-response>";
export const FILE_PATHS_BASE_NOTE_PREFIX = "Relative paths below are relative to ";

const UNICODE_SPACES_RE = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;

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
	/** Opt-in custom/local MCP file tools matched by exact tool name. */
	fileTools?: readonly TrackedFileToolConfig[];
	/** Runtime-observed succeeded nested file ops keyed by parent/root codemode toolCallId. */
	observedNestedOps?: ReadonlyMap<string, readonly ObservedFileOperation[]>;
}

function expandTildePath(input: string, home: string): string {
	if (input === "~") {
		return home;
	}
	if (input.startsWith("~/") || input.startsWith("~\\")) {
		return join(home, input.slice(2));
	}
	return input;
}

/**
 * Normalize a tracked local file path to a single canonical lexical form so
 * identical files referenced via cwd-relative, tilde, `@`-prefixed, `file://`,
 * or absolute paths never duplicate in `readFiles` / `modifiedFiles`.
 *
 * Rejects non-local URI schemes (e.g. `https://`, `s3://`, `git://`, `obsidian://`).
 * Preserves legal filenames with leading/trailing spaces (matching Pi's `utils/paths.ts`).
 */
export function normalizeTrackedFilePath(
	rawPath: string,
	options?: Pick<ExtractFileOperationsOptions, "cwd" | "homeDir">,
): string | null {
	if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
		return null;
	}

	let cleaned = rawPath.replace(UNICODE_SPACES_RE, " ");
	if (cleaned.startsWith("@")) {
		cleaned = cleaned.slice(1);
	}
	if (cleaned.length === 0 || cleaned.trim().length === 0) {
		return null;
	}

	if (/^file:\/\//i.test(cleaned)) {
		try {
			cleaned = fileURLToPath(cleaned);
		} catch {
			return null;
		}
	} else if (URI_SCHEME_RE.test(cleaned) && !WINDOWS_DRIVE_RE.test(cleaned)) {
		return null;
	}

	const home = options?.homeDir ?? homedir();
	cleaned = expandTildePath(cleaned, home);

	const cwd = options?.cwd?.trim();
	if (cwd && cwd.length > 0) {
		const expandedCwd = expandTildePath(cwd, home);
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
	options?: Pick<ExtractFileOperationsOptions, "cwd" | "homeDir">,
): void {
	const canonical = normalizeTrackedFilePath(rawPath, options);
	if (canonical !== null) {
		targetSet.add(canonical);
	}
}

function extractToolPath(args: Record<string, unknown>): string | null {
	const candidates = [args.path, args.file_path, args.filePath];
	for (const candidate of candidates) {
		if (typeof candidate === "string" && candidate.trim().length > 0) {
			return candidate;
		}
	}
	return null;
}

function buildCustomFileToolsMap(
	fileTools?: readonly TrackedFileToolConfig[],
): Map<string, TrackedFileToolConfig> | undefined {
	if (!fileTools || fileTools.length === 0) {
		return undefined;
	}
	const map = new Map<string, TrackedFileToolConfig>();
	for (const tool of fileTools) {
		if (tool && typeof tool.name === "string" && tool.name.length > 0) {
			map.set(tool.name, tool);
		}
	}
	return map.size > 0 ? map : undefined;
}

/**
 * Extract canonicalized local file operations from a single tool invocation.
 *
 * Shared by both persisted transcript extraction and runtime nested-call
 * observation so built-in and opt-in `fileTools` matching have a single source
 * of truth.
 */
export function extractFileOpsFromToolInvocation(
	toolNameRaw: unknown,
	argsRaw: unknown,
	options?: Pick<ExtractFileOperationsOptions, "cwd" | "homeDir" | "fileTools">,
	customToolsMap?: ReadonlyMap<string, TrackedFileToolConfig>,
): ObservedFileOperation[] {
	if (typeof toolNameRaw !== "string" || toolNameRaw.trim().length === 0) {
		return [];
	}
	const args = isRecord(argsRaw) ? argsRaw : null;
	if (!args) {
		return [];
	}

	const customMap = customToolsMap ?? buildCustomFileToolsMap(options?.fileTools);
	const customSpec = customMap?.get(toolNameRaw) ?? customMap?.get(toolNameRaw.trim());
	if (customSpec) {
		const rawVal = args[customSpec.pathArgument];
		const rawPaths: string[] =
			typeof rawVal === "string"
				? [rawVal]
				: Array.isArray(rawVal)
					? rawVal.filter((item): item is string => typeof item === "string")
					: [];
		const pathOptions = {
			cwd: customSpec.baseDir ?? options?.cwd,
			homeDir: options?.homeDir,
		};
		const ops: ObservedFileOperation[] = [];
		for (const rawPath of rawPaths) {
			const canonical = normalizeTrackedFilePath(rawPath, pathOptions);
			if (canonical !== null) {
				ops.push({ operation: customSpec.operation, path: canonical });
			}
		}
		return ops;
	}

	const toolName = toolNameRaw.trim().toLowerCase();
	const isModify = MODIFIED_TOOL_NAMES.has(toolName);
	const isRead = !isModify && READ_TOOL_NAMES.has(toolName);
	if (!isModify && !isRead) {
		return [];
	}

	const filePath = extractToolPath(args);
	if (!filePath) {
		return [];
	}
	const canonical = normalizeTrackedFilePath(filePath, options);
	if (canonical === null) {
		return [];
	}
	return [{ operation: isModify ? "modify" : "read", path: canonical }];
}

function addObservedOp(
	op: ObservedFileOperation,
	readSet: Set<string>,
	modifiedSet: Set<string>,
): void {
	if (op.operation === "modify") {
		modifiedSet.add(op.path);
	} else {
		readSet.add(op.path);
	}
}

// Persist only the path and operation that Pi omitted from a nested-call
// record. Link to the durable result entry, not a provider's reusable call ID.
export const FILE_SUPPLEMENT = "orion-file-ops-v1";

export function missingNestedFiles(
	result: AgentLikeMessage,
	observed: readonly ObservedFileOperation[],
): ObservedFileOperation[] {
	if (result.role !== "toolResult" || !isRecord(result.nestedCalls) || result.nestedCalls.complete !== false) return [];
	const handled = new Set<string>();
	if (Array.isArray(result.nestedCalls.calls)) {
		for (const call of result.nestedCalls.calls) {
			if (!isRecord(call) || typeof call.id !== "string") continue;
			if (call.status !== "ok" || isRecord(call.arguments)) handled.add(call.id);
		}
	}
	return observed.filter(op => op.callId && !handled.has(op.callId))
		.map(({ operation, path }) => ({ operation, path }));
}

function fileSupplements(entries: readonly ProjectedEntryLike[]): Map<string, ObservedFileOperation[]> {
	const supplements = new Map<string, ObservedFileOperation[]>();
	for (const { sourceEntry } of entries) {
		const { type, customType, data } = sourceEntry;
		if (type !== "custom" || customType !== FILE_SUPPLEMENT || !isRecord(data) ||
			typeof data.resultId !== "string" || !Array.isArray(data.operations)) continue;
		const ops: ObservedFileOperation[] = [];
		for (const op of data.operations) {
			if (isRecord(op) && (op.operation === "read" || op.operation === "modify") &&
				typeof op.path === "string" && isAbsolute(op.path)) {
				ops.push({ operation: op.operation, path: op.path });
			}
		}
		supplements.set(data.resultId, ops);
	}
	return supplements;
}

export function extractFileOperations(
	compactedEntries: readonly ProjectedEntryLike[],
	previousDetails?: unknown,
	options?: ExtractFileOperationsOptions,
): TrackedFileOperations {
	const readSet = new Set<string>();
	const modifiedSet = new Set<string>();
	const customToolsMap = buildCustomFileToolsMap(options?.fileTools);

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

	// Pass 1: collect failed direct toolCall IDs so failed reads/writes are never reported as succeeded.
	const supplements = fileSupplements(compactedEntries);
	const failedToolCallIds = new Set<string>();
	for (const entry of compactedEntries) {
		for (const message of entry.messages) {
			if (
				message.role === "toolResult" &&
				message.isError === true &&
				typeof message.toolCallId === "string" &&
				message.toolCallId.length > 0
			) {
				failedToolCallIds.add(message.toolCallId);
			}
		}
	}

	// Pass 2: collect succeeded direct tool calls, persisted nestedCalls, and runtime-observed nested ops.
	for (const entry of compactedEntries) {
		for (const message of entry.messages) {
			if (message.role === "toolResult") {
				for (const op of supplements.get(entry.sourceEntry.id) ?? []) addObservedOp(op, readSet, modifiedSet);
				const recordedNestedCallIds = new Set<string>();
				const nestedCalls = isRecord(message.nestedCalls) ? message.nestedCalls.calls : undefined;
				if (Array.isArray(nestedCalls)) {
					for (const call of nestedCalls) {
						if (!isRecord(call)) continue;
						// Exclude error / cancelled / unfinished nested calls; allow omitted status in legacy records.
						if (call.status !== undefined && call.status !== "ok") {
							continue;
						}
						if (!isRecord(call.arguments)) {
							continue;
						}
						if (typeof call.id === "string" && call.id.length > 0) {
							recordedNestedCallIds.add(call.id);
						}
						const ops = extractFileOpsFromToolInvocation(
							call.name,
							call.arguments,
							options,
							customToolsMap,
						);
						for (const op of ops) {
							addObservedOp(op, readSet, modifiedSet);
						}
					}
				}

				const observedOps =
					typeof message.toolCallId === "string"
						? options?.observedNestedOps?.get(message.toolCallId)
						: undefined;
				if (observedOps && observedOps.length > 0) {
					for (const op of observedOps) {
						if (op.callId && recordedNestedCallIds.has(op.callId)) {
							continue;
						}
						addObservedOp(op, readSet, modifiedSet);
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
				if (typeof part.id === "string" && failedToolCallIds.has(part.id)) {
					continue;
				}
				const ops = extractFileOpsFromToolInvocation(
					part.name,
					part.arguments,
					options,
					customToolsMap,
				);
				for (const op of ops) {
					addObservedOp(op, readSet, modifiedSet);
				}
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

// A brief answer may resolve a decision. Preserve the answer and attribute
// the question instead of inferring what the user approved.
function precedingQuestion(entries: readonly ProjectedEntryLike[], before: number): string | undefined {
	for (let i = before - 1; i >= 0; i--) {
		const msg = entries[i].messages.at(-1);
		if (!msg) continue;
		if (msg.role !== "assistant" || !isEligibleFinalAssistantMessage(msg)) return;
		const tail = extractAssistantPlainText(msg.content).slice(-400);
		return /[?？]/u.test(tail) ? tail : undefined;
	}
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

			const question = text.length <= 32 ? precedingQuestion(compactedEntries, i) : undefined;
			const anchor = question ? `${text} [reply to prior assistant: ${JSON.stringify(question)}]` : text;
			const normalizedKey = normalizeUserGoalKey(anchor);
			if ((!question && isLowSignalContinuationMessage(normalizedKey)) || seenNormalized.has(normalizedKey)) {
				continue;
			}
			seenNormalized.add(normalizedKey);

			const estimatedTokens = Math.ceil(anchor.length / 4);
			const remainingTokens = maxTokens - usedTokens;
			if (remainingTokens <= 0) {
				return selected.reverse();
			}

			if (estimatedTokens <= remainingTokens) {
				selected.push({
					entryId: entry.sourceEntry.id,
					timestamp: message.timestamp,
					text: anchor,
					truncated: false,
				});
				usedTokens += estimatedTokens;
			} else {
				if (remainingTokens >= MIN_TRUNCATION_BUDGET_TOKENS) {
					const maxTotalChars = Math.floor(remainingTokens * 4);
					const maxPrefixChars = Math.max(0, maxTotalChars - TRUNCATION_SUFFIX.length);
					const prefix = anchor.slice(0, maxPrefixChars).trimEnd();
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
	/** Opt-in local custom/MCP file tools override (defaults to `config.fileTools`). */
	fileTools?: readonly TrackedFileToolConfig[];
	/** Runtime-observed succeeded nested file ops keyed by parent/root codemode toolCallId. */
	observedNestedOps?: ReadonlyMap<string, readonly ObservedFileOperation[]>;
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
		fileTools: options?.fileTools ?? config.fileTools,
		observedNestedOps: options?.observedNestedOps,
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

export interface FormatCompactionSummaryOptions {
	/** Keep canonical paths in details, not in every subsequent model request. */
	fileIndex?: boolean;
	/** Current working directory used to shorten display paths inside `cwd`. */
	cwd?: string;
	/** Home directory override for `~` expansion on `cwd`. */
	homeDir?: string;
}

/**
 * Format a canonical tracked file path for summary display:
 * - Paths inside `options.cwd` are shortened via `path.relative` (POSIX `/` separators).
 * - Paths outside `options.cwd` (or when `cwd` is omitted) stay unchanged.
 */
export function formatTrackedPathForDisplay(
	filePath: string,
	options?: FormatCompactionSummaryOptions,
): { display: string; isRelativeToCwd: boolean } {
	const rawCwd = options?.cwd?.trim();
	if (rawCwd && rawCwd.length > 0 && isAbsolute(filePath)) {
		const home = options?.homeDir ?? homedir();
		const resolvedCwd = resolve(expandTildePath(rawCwd, home));
		const rel = relative(resolvedCwd, filePath);
		const isInsideCwd =
			rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
		if (isInsideCwd) {
			return { display: rel.split(sep).join("/"), isRelativeToCwd: true };
		}
	}
	return { display: filePath, isRelativeToCwd: false };
}

function stripFilePathsBaseNote(body: string): string {
	return body
		.split(/\r?\n/)
		.filter((line) => !line.trim().startsWith(FILE_PATHS_BASE_NOTE_PREFIX))
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

export function formatCompactionSummary(
	summaryBody: string,
	plan: Pick<
		HybridRetentionPlan,
		"retainedUserGoals" | "fileOps" | "retainedLastAssistantResponse"
	>,
	options?: FormatCompactionSummaryOptions,
): string {
	const sections: string[] = [];
	// Always strip echoed standalone blocks (<last-assistant-response>, <read-files>,
	// <modified-files>, and any base-dir note) so consecutive compactions and cwd
	// switches always render fresh details-backed paths and stay 100% idempotent.
	let cleanedBody = stripStandaloneBlockTag(summaryBody.trim(), "last-assistant-response");
	cleanedBody = stripStandaloneBlockTag(cleanedBody, "retained-user-goals");
	cleanedBody = stripStandaloneBlockTag(cleanedBody, "file-index");
	cleanedBody = stripStandaloneBlockTag(cleanedBody, "read-files");
	cleanedBody = stripStandaloneBlockTag(cleanedBody, "modified-files");
	cleanedBody = stripFilePathsBaseNote(cleanedBody);
	if (cleanedBody.length > 0) {
		sections.push(cleanedBody);
	}

	if (plan.retainedUserGoals.length > 0) {
		const goalLines = plan.retainedUserGoals.map((goal) => `- ${goal.text}`);
		sections.push(
			[RETAINED_USER_GOALS_OPEN, ...goalLines, RETAINED_USER_GOALS_CLOSE].join("\n"),
		);
	}

	if (options?.fileIndex) {
		const { readFiles, modifiedFiles } = plan.fileOps;
		if (readFiles.length || modifiedFiles.length) {
			sections.push(`<file-index>\nCheckpoint: ${readFiles.length} read, ${modifiedFiles.length} modified. Paths: orion_memory action=files.\n</file-index>`);
		}
	} else {
		appendFileLists(sections, plan.fileOps, options);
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

function appendFileLists(sections: string[], fileOps: TrackedFileOperations, options?: FormatCompactionSummaryOptions) {
	const formattedReads = fileOps.readFiles.map((p) => formatTrackedPathForDisplay(p, options));
	const formattedModified = fileOps.modifiedFiles.map((p) =>
		formatTrackedPathForDisplay(p, options),
	);
	const usedRelativePath =
		formattedReads.some((entry) => entry.isRelativeToCwd) ||
		formattedModified.some((entry) => entry.isRelativeToCwd);

	if (usedRelativePath && options?.cwd?.trim()) {
		const home = options.homeDir ?? homedir();
		const resolvedCwd = resolve(expandTildePath(options.cwd.trim(), home));
		sections.push(`${FILE_PATHS_BASE_NOTE_PREFIX}${resolvedCwd}`);
	}

	if (formattedReads.length > 0) {
		sections.push(
			["<read-files>", ...formattedReads.map((entry) => entry.display), "</read-files>"].join("\n"),
		);
	}

	if (formattedModified.length > 0) {
		sections.push(
			[
				"<modified-files>",
				...formattedModified.map((entry) => entry.display),
				"</modified-files>",
			].join("\n"),
		);
	}
}

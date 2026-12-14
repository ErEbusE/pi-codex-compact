import type {
	AgentLikeMessage,
	AssistantLikeMessage,
	BashExecutionLikeMessage,
	ContentPart,
	LlmLikeMessage,
	SummarizeInput,
	SummarizeResult,
	SummaryErrorClassifiers,
	SummaryModelRequest,
	SummaryModelRunnerOutput,
	SummaryRunnerResponseMetadata,
	ToolCallContentPart,
	ToolLike,
	ToolResultLikeMessage,
	UserLikeMessage,
} from "./types.ts";

// ============================================================================
// Summarization Prompts
// ============================================================================

export const SERIALIZED_SYSTEM_PROMPT = `You are a context summarization assistant preparing a structured handoff checkpoint for a coding agent.

Rules:
- Do NOT continue the conversation or attempt to solve pending tasks.
- Do NOT call any tools or output tool invocation syntax.
- Output ONLY the structured handoff checkpoint summary in Markdown.
- Preserve exact file paths, symbol names, commands, test results, error messages, and architectural decisions so the agent can seamlessly resume work.`;

export const SUMMARIZATION_PROMPT = `Create a structured handoff checkpoint summary of the conversation above so another agent can seamlessly continue the work with zero loss of critical context.

IMPORTANT:
- Do NOT call any tools.
- Do NOT continue executing tasks, writing code, or replying to the user as if continuing the conversation.
- Output ONLY the structured checkpoint summary using the exact headings below.
- Be concrete and preserve exact file paths, symbol names, commands, error messages, and constraints.

Use this exact Markdown structure:

## Goal
[Concise statement of the user's overarching goal and current objective]

## Constraints & Preferences
- [Hard requirements, coding constraints, user preferences, or explicit prohibitions]

## Progress
### Done
- [Completed milestones, edits, and verified checks with exact file paths]

### In Progress
- [Work currently underway and its exact state]

### Blocked
- [Blockers, failing checks, open questions, or "(none)"]

## Key Decisions
- [Important architectural, design, or implementation decisions and their rationale]

## Next Steps
1. [Immediate concrete next action]
2. [Subsequent actions in priority order]

## Critical Context
- [Exact file paths, function/type names, commands, error messages, config values, or invariants required to continue safely]`;

export const UPDATE_SUMMARIZATION_PROMPT = `Update the existing handoff checkpoint summary by merging all new progress, decisions, and findings from the conversation into the previous summary.

IMPORTANT:
- Do NOT call any tools.
- Do NOT continue executing tasks, writing code, or replying to the user as if continuing the conversation.
- Output ONLY the updated structured checkpoint summary using the exact headings below.
- Preserve still-relevant file paths, symbol names, constraints, key decisions, and unresolved error details from the previous summary.
- Incorporate still-relevant facts from any <retained-user-goals> or <last-assistant-response> blocks in the previous summary into the structured sections above; do NOT copy those XML blocks verbatim.
- Move newly completed items from "In Progress" or "Next Steps" into "Done", remove obsolete items, and reflect the latest state accurately.

Use this exact Markdown structure:

## Goal
[Updated overarching goal and current objective]

## Constraints & Preferences
- [Preserved and newly discovered requirements, constraints, or user preferences]

## Progress
### Done
- [All completed milestones, edits, and verified checks with exact file paths]

### In Progress
- [Work currently underway and its exact state]

### Blocked
- [Active blockers, failing checks, open questions, or "(none)"]

## Key Decisions
- [Preserved and new architectural, design, or implementation decisions and rationale]

## Next Steps
1. [Immediate concrete next action]
2. [Subsequent actions in priority order]

## Critical Context
- [Exact file paths, function/type names, commands, error messages, config values, or invariants required to continue safely]`;

// ============================================================================
// Constants & Internal Helpers
// ============================================================================

const OMITTED_TOOL_OUTPUT_PLACEHOLDER =
	"[Tool output omitted during compaction to fit context window]";

const DEFAULT_FALLBACK_TOOL_RESULT_MAX_CHARS = 2000;
const DEFAULT_FALLBACK_MESSAGE_MAX_CHARS = 8000;
const DEFAULT_FALLBACK_TOOL_CALL_ARGS_MAX_CHARS = 1000;
const IMAGE_TOKEN_CHAR_EQUIVALENT = 4800; // ~1200 tokens
const MESSAGE_OVERHEAD_CHARS = 16;

export interface PreTrimOverheadOptions {
	tools?: readonly ToolLike[];
	instructionText?: string;
	extraOverheadTokens?: number;
}

const UNAMBIGUOUS_OVERFLOW_PATTERNS: readonly RegExp[] = [
	/context[\s_-]?length[\s_-]?exceeded/i,
	/context[\s_-]?window/i,
	/max(?:imum)?[\s_-]?context[\s_-]?length/i,
	/context[\s_-]?overflow/i,
	/context[\s_-]?limit/i,
	/exceed(?:s|ed)?\s+(?:the\s+)?(?:available\s+)?context[\s_-]?size/i,
	/prompt\s+(?:is\s+)?too\s+long/i,
	/prompt\s+exceeds\s+max\s+length/i,
	/input\s+(?:is\s+)?too\s+long/i,
	/input\s+token(?:s|\s+count)?\s+exceed/i,
	/(?<![a-z0-9_])request[\s_-]?too[\s_-]?large(?![a-z0-9_])/i,
	/decoded\s+body\s+exceeds\s+\d+\s+bytes/i,
	/max(?:imum)?[\s_-]?prompt[\s_-]?(?:tokens|length)/i,
	/reduce\s+(?:the\s+length\s+of\s+(?:the\s+)?messages|your\s+prompt)/i,
	/input\s+length\s+and\s+max_tokens\s+exceed/i,
	/range\s+of\s+input\s+length\s+should\s+be/i,
	/^(?:[\w -]+ API error \(413\):|413(?:\s|:|$))/i,
	/^4(?:00|13)\s*(?:status code)?\s*\(no body\)/i,
];

const GENERAL_OVERFLOW_PATTERNS: readonly RegExp[] = [
	/too\s+many\s+(?:input\s+)?tokens/i,
	/exceed(?:s|ed)?\s+(?:the\s+)?max(?:imum)?\s+(?:allowed\s+)?(?:input\s+|context\s+|prompt\s+|token\s+|message\s+)?(?:length|size|tokens|context|limit)/i,
	/token[\s_-]?limit[\s_-]?exceeded/i,
	/exceed(?:s|ed)?\s+(?:the\s+)?(?:model\s+)?token[\s_-]?limit/i,
	/max(?:imum)?\s+number\s+of\s+tokens/i,
	/tokens?\s+exceed(?:s|ed)?\s+(?:the\s+)?(?:limit|max)/i,
	/exceed(?:s|ed)?\b.*?\b(?:context|token)/i,
];

/**
 * Non-overflow throttling, quota, or transient errors that must never be mistaken for
 * context overflow (e.g. AWS Bedrock throttling in Pi 1.8.0 #12574, Google AI Ultra
 * monthly/daily allowance & plan restrictions in Pi 1.9.0 #12614).
 */
const NON_OVERFLOW_PATTERNS: readonly RegExp[] = [
	/^(?:Throttling error|Service unavailable):/i,
	/too\s+many\s+requests/i,
	/reached\s+(?:your\s+monthly|today'?s)\s+.*?(?:allowance|limit)/i,
	/monthly\s+google\s+ai\s+ultra\s+allowance\s+reached/i,
	/is\s+not\s+available\s+on\s+the\s+google\s+ai\s+ultra\s+plan/i,
	/insufficient[_\s-]?quota/i,
];

const RATE_LIMIT_PATTERN =
	/rate[\s_-]?limit|requests?\s+per\s+min|tokens?\s+per\s+min|\b(?:rpm|tpm)\b|quota\s+exceeded/i;

const TRANSPORT_ERROR_PATTERN =
	/\b(?:ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|EPIPE|EAI_AGAIN)\b|fetch failed|socket hang up|network error|connection (?:closed|reset)|headers timed out|stream ended before/i;

const NON_RECOVERABLE_QUOTA_OR_PLAN_PATTERN =
	/reached\s+(?:your\s+monthly|today'?s)\s+.*?(?:allowance|limit)|monthly\s+google\s+ai\s+ultra\s+allowance\s+reached|is\s+not\s+available\s+on\s+the\s+google\s+ai\s+ultra\s+plan|insufficient[_\s-]?quota|billing|"code"\s*:\s*"?1308(?![0-9])/i;

const NON_RECOVERABLE_AUTH_PATTERN =
	/invalid\s+api\s+key|authentication\s+failed|\bunauthorized\b|\bforbidden\b|permission\s+denied|insufficient\s+authentication\s+scopes|no\s+credentials\s+for\s+provider/i;

const EXPLICIT_HTTP_STATUS_PREFIX_RE =
	/^(?:[\w .-]+ API error \((\d{3})\):|(?:HTTP\s+)?(\d{3})(?:\s|:|$))/i;
const EXPLICIT_HTTP_STATUS_FIELD_RE = /\bstatus(?:\s+code)?[:\s]+(\d{3})\b/i;

function createAbortError(message = "Compaction aborted"): Error {
	const error = new Error(message);
	error.name = "AbortError";
	return error;
}

function isAbortError(error: unknown): boolean {
	if (!(error instanceof Error)) {
		return false;
	}
	return error.name === "AbortError" || /\babort(?:ed)?\b/i.test(error.message);
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) {
		throw createAbortError();
	}
}

function safeJsonStringify(value: unknown): string {
	try {
		return JSON.stringify(value) ?? "";
	} catch {
		return "";
	}
}

function isToolCallPart(part: ContentPart): part is ToolCallContentPart {
	return part.type === "toolCall" && typeof part.id === "string" && typeof part.name === "string";
}

function estimateContentChars(content: string | readonly ContentPart[]): number {
	if (typeof content === "string") {
		return content.length;
	}
	let chars = 0;
	for (const part of content) {
		if (part.type === "text" && typeof part.text === "string") {
			chars += part.text.length;
		} else if (part.type === "thinking" && typeof part.thinking === "string") {
			chars += part.thinking.length;
		} else if (isToolCallPart(part)) {
			chars += part.name.length + safeJsonStringify(part.arguments ?? {}).length;
		} else if (part.type === "image") {
			chars += IMAGE_TOKEN_CHAR_EQUIVALENT;
		} else {
			chars += safeJsonStringify(part).length;
		}
	}
	return chars;
}

function estimateMessageTokens(message: LlmLikeMessage): number {
	let chars = estimateContentChars(message.content) + MESSAGE_OVERHEAD_CHARS;
	if (message.role === "system") {
		const sections = message.sections;
		if (sections && typeof sections === "object") {
			for (const value of Object.values(sections as Record<string, unknown>)) {
				if (typeof value === "string") {
					chars += value.length;
				}
			}
		}
		const toolsAdded = message.toolsAdded;
		if (Array.isArray(toolsAdded) && toolsAdded.length > 0) {
			chars += safeJsonStringify(toolsAdded).length;
		}
	}
	return Math.ceil(chars / 4);
}

function estimateTotalTokens(messages: readonly LlmLikeMessage[], systemPrompt?: string): number {
	let tokens = systemPrompt ? Math.ceil(systemPrompt.length / 4) : 0;
	for (const message of messages) {
		tokens += estimateMessageTokens(message);
	}
	return tokens;
}

/**
 * Estimates prompt token overhead for tool declarations and the appended
 * summarization instruction message.
 */
export function estimateRequestOverheadTokens(
	tools?: readonly ToolLike[],
	instructionText?: string,
): number {
	let chars = 0;
	if (tools && tools.length > 0) {
		chars += safeJsonStringify(tools).length;
	}
	if (instructionText && instructionText.length > 0) {
		chars += instructionText.length + MESSAGE_OVERHEAD_CHARS;
	}
	return Math.ceil(chars / 4);
}

function resolveExtraOverheadTokens(extra?: number | PreTrimOverheadOptions): number {
	if (typeof extra === "number") {
		return Number.isFinite(extra) && extra > 0 ? Math.ceil(extra) : 0;
	}
	if (extra && typeof extra === "object") {
		const explicit =
			typeof extra.extraOverheadTokens === "number" &&
			Number.isFinite(extra.extraOverheadTokens) &&
			extra.extraOverheadTokens > 0
				? Math.ceil(extra.extraOverheadTokens)
				: 0;
		return explicit + estimateRequestOverheadTokens(extra.tools, extra.instructionText);
	}
	return 0;
}

function truncateHeadTail(text: string, maxChars: number): string {
	const limit = Math.max(0, maxChars);
	if (text.length <= limit) {
		return text;
	}
	if (limit === 0) {
		return `...[truncated ${text.length} chars]`;
	}
	const estimatedMarkerLen = `\n...[truncated ${text.length} chars]\n`.length;
	const contentBudget = limit > estimatedMarkerLen + 16 ? limit - estimatedMarkerLen : limit;
	const headChars = Math.ceil(contentBudget * 0.7);
	const tailChars = contentBudget - headChars;
	const omitted = text.length - headChars - tailChars;
	if (tailChars === 0) {
		return `${text.slice(0, headChars)}\n...[truncated ${omitted} chars]`;
	}
	return `${text.slice(0, headChars)}\n...[truncated ${omitted} chars]\n${text.slice(text.length - tailChars)}`;
}

function truncateTail(text: string, maxChars: number): string {
	const limit = Math.max(0, maxChars);
	if (text.length <= limit) {
		return text;
	}
	const omitted = text.length - limit;
	return `${text.slice(0, limit)}...[truncated ${omitted} chars]`;
}

function fitBlocksToTotalChars(blocks: readonly string[], maxTotalChars: number): string {
	const full = blocks.join("\n\n");
	if (full.length <= maxTotalChars) {
		return full;
	}
	if (maxTotalChars <= 0) {
		return "";
	}

	if (blocks.length === 1) {
		const truncated = truncateHeadTail(full, maxTotalChars);
		return truncated.length <= maxTotalChars ? truncated : truncated.slice(0, maxTotalChars);
	}

	const markerFor = (count: number): string =>
		`[... ${count} transcript entries omitted to fit context window ...]`;
	const maxMarkerLen = markerFor(blocks.length).length + 4;

	if (maxTotalChars > maxMarkerLen + 32) {
		const usableBudget = maxTotalChars - maxMarkerLen;
		const headBudget = Math.floor(usableBudget * 0.25);

		const headBlocks: string[] = [];
		let headLen = 0;
		let headIdx = 0;
		while (headIdx < blocks.length) {
			const block = blocks[headIdx];
			const addedLen = headBlocks.length === 0 ? block.length : block.length + 2;
			if (headLen + addedLen > headBudget) {
				break;
			}
			headBlocks.push(block);
			headLen += addedLen;
			headIdx++;
		}

		const tailBudget = usableBudget - headLen;
		const tailBlocks: string[] = [];
		let tailLen = 0;
		let tailIdx = blocks.length - 1;
		while (tailIdx >= headIdx) {
			const block = blocks[tailIdx];
			const addedLen = tailBlocks.length === 0 ? block.length : block.length + 2;
			if (tailLen + addedLen > tailBudget) {
				break;
			}
			tailBlocks.push(block);
			tailLen += addedLen;
			tailIdx--;
		}
		tailBlocks.reverse();

		const omittedCount = tailIdx - headIdx + 1;
		if (headBlocks.length > 0 || tailBlocks.length > 0) {
			const parts: string[] = [];
			if (headBlocks.length > 0) {
				parts.push(headBlocks.join("\n\n"));
			}
			if (omittedCount > 0) {
				parts.push(markerFor(omittedCount));
			}
			if (tailBlocks.length > 0) {
				parts.push(tailBlocks.join("\n\n"));
			}
			const combined = parts.join("\n\n");
			if (combined.length <= maxTotalChars) {
				return combined;
			}
		}
	}

	const truncated = truncateHeadTail(full, maxTotalChars);
	return truncated.length <= maxTotalChars ? truncated : truncated.slice(0, maxTotalChars);
}

function computeFallbackTranscriptMaxChars(
	contextWindow: number,
	outputReserveTokens: number,
	previousSummary?: string,
	customInstructions?: string,
): number | undefined {
	if (contextWindow <= 0) {
		return undefined;
	}
	const availableInputTokens = Math.max(256, contextWindow - Math.max(0, outputReserveTokens));
	const promptSkeleton = buildFallbackPromptText("", previousSummary, customInstructions);
	const fixedOverheadTokens = Math.ceil(
		(SERIALIZED_SYSTEM_PROMPT.length + promptSkeleton.length + MESSAGE_OVERHEAD_CHARS) / 4,
	);
	const transcriptTokenBudget = Math.max(
		256,
		Math.floor((availableInputTokens - fixedOverheadTokens) * 0.85),
	);
	return transcriptTokenBudget * 4;
}

function measureToolResultChars(message: ToolResultLikeMessage): number {
	let chars = 0;
	for (const part of message.content) {
		if (part.type === "text" && typeof part.text === "string") {
			chars += part.text.length;
		} else if (part.type === "image") {
			chars +=
				typeof part.data === "string"
					? Math.max(part.data.length, IMAGE_TOKEN_CHAR_EQUIVALENT)
					: IMAGE_TOKEN_CHAR_EQUIVALENT;
		} else {
			chars += safeJsonStringify(part).length;
		}
	}
	return chars;
}

/** What a truncated bash execution says about its full output: where it is, or why it could not be saved. */
function formatBashTruncationNote(
	message: Pick<BashExecutionLikeMessage, "fullOutputPath" | "fullOutputError">,
): string {
	if (message.fullOutputPath) {
		return `Output truncated. Full output: ${message.fullOutputPath}`;
	}
	if (message.fullOutputError) {
		return `Output truncated. Could not save the full output: ${message.fullOutputError}`;
	}
	return "Output truncated";
}

function formatBashExecutionText(
	message: BashExecutionLikeMessage,
	maxOutputChars?: number,
): string {
	let text = `Ran \`${message.command}\`\n`;
	if (message.output) {
		let output = message.output;
		if (typeof maxOutputChars === "number" && output.length > maxOutputChars) {
			const limit = Math.max(0, maxOutputChars);
			const omitted = output.length - limit;
			output = `${output.slice(0, limit)}\n...[truncated ${omitted} chars]`;
		}
		text += `\`\`\`\n${output}\n\`\`\``;
	} else {
		text += "(no output)";
	}
	if (message.cancelled) {
		text += "\n\n(command cancelled)";
	} else if (message.exitCode !== null && message.exitCode !== undefined && message.exitCode !== 0) {
		text += `\n\nCommand exited with code ${message.exitCode}`;
	}
	if (message.truncated) {
		text += `\n\n[${formatBashTruncationNote(message)}]`;
	}
	return text;
}

function extractTextFromContent(content: string | readonly ContentPart[]): string {
	if (typeof content === "string") {
		return content;
	}
	const parts: string[] = [];
	for (const part of content) {
		if (part.type === "thinking") {
			continue;
		}
		if (part.type === "text" && typeof part.text === "string") {
			parts.push(part.text);
		} else if (part.type === "image") {
			parts.push("[image]");
		}
	}
	return parts.join("\n");
}

function hasSubstantiveAssistantContent(parts: readonly ContentPart[]): boolean {
	for (const part of parts) {
		if (part.type === "thinking") {
			continue;
		}
		if (part.type === "text") {
			if (typeof part.text === "string" && part.text.trim().length > 0) {
				return true;
			}
			continue;
		}
		return true;
	}
	return false;
}

/** Never report partial summaries or raw provider errors in a truncation warning. */
export class SummaryTruncatedError extends Error {
	readonly reasoningOnly: boolean;
	readonly counts: string;

	constructor(path: string, msg: AssistantLikeMessage, primary?: string) {
		// Pi exposes this optional subset of output on some providers only.
		const reasoning = msg.usage && "reasoning" in msg.usage ? msg.usage.reasoning : undefined;
		const reported = typeof reasoning === "number" && Number.isSafeInteger(reasoning) && reasoning >= 0
			? reasoning : undefined;
		const textChars = extractAssistantText(msg).length;
		const counts = `output=${msg.usage?.output ?? "unknown"}, reasoning=${reported ?? "unknown"}, textChars=${textChars}`;
		super(`${path} was truncated (stopReason: length; ${counts}${primary ? `; primary=${primary}` : ""}). Incomplete checkpoint not installed.`);
		this.reasoningOnly = textChars === 0 && (reported ?? 0) > 0;
		this.counts = counts;
	}
}

function buildInstructionText(previousSummary?: string, customInstructions?: string, inHistory = false): string {
	const sections: string[] = [];
	const trimmedPrevious = previousSummary?.trim();
	if (trimmedPrevious) {
		if (!inHistory) sections.push(`<previous-summary>\n${trimmedPrevious}\n</previous-summary>`);
		sections.push(UPDATE_SUMMARIZATION_PROMPT);
	} else {
		sections.push(SUMMARIZATION_PROMPT);
	}

	const trimmedCustom = customInstructions?.trim();
	if (trimmedCustom) {
		sections.push(`Additional checkpoint focus:\n${trimmedCustom}`);
	}
	return sections.join("\n\n");
}

function buildFallbackPromptText(
	serializedTranscript: string,
	previousSummary?: string,
	customInstructions?: string,
): string {
	const sections: string[] = [];
	const trimmedPrevious = previousSummary?.trim();
	if (trimmedPrevious) {
		sections.push(`<previous-summary>\n${trimmedPrevious}\n</previous-summary>`);
	}
	sections.push(`<conversation>\n${serializedTranscript}\n</conversation>`);
	sections.push(trimmedPrevious ? UPDATE_SUMMARIZATION_PROMPT : SUMMARIZATION_PROMPT);

	const trimmedCustom = customInstructions?.trim();
	if (trimmedCustom) {
		sections.push(`Additional checkpoint focus:\n${trimmedCustom}`);
	}
	return sections.join("\n\n");
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Detects context window / token overflow errors across OpenAI, Anthropic,
 * Google Gemini, DeepSeek, AWS Bedrock, vLLM, and llama.cpp.
 */
export function isContextOverflowErrorMessage(errorMessage: string | undefined): boolean {
	if (!errorMessage) {
		return false;
	}
	const normalized = errorMessage.trim();
	if (normalized.length === 0) {
		return false;
	}

	for (const pattern of NON_OVERFLOW_PATTERNS) {
		if (pattern.test(normalized)) {
			return false;
		}
	}

	for (const pattern of UNAMBIGUOUS_OVERFLOW_PATTERNS) {
		if (pattern.test(normalized)) {
			return true;
		}
	}

	if (RATE_LIMIT_PATTERN.test(normalized)) {
		return false;
	}

	for (const pattern of GENERAL_OVERFLOW_PATTERNS) {
		if (pattern.test(normalized)) {
			return true;
		}
	}

	return false;
}

function isValidHttpStatus(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599;
}

function parseExplicitErrorHttpStatus(errorMessage: string | undefined): number | undefined {
	if (!errorMessage) return undefined;
	const trimmed = errorMessage.trim();
	if (trimmed.length === 0) return undefined;
	const prefixMatch = EXPLICIT_HTTP_STATUS_PREFIX_RE.exec(trimmed);
	const prefixCode = prefixMatch ? Number(prefixMatch[1] ?? prefixMatch[2]) : Number.NaN;
	if (Number.isInteger(prefixCode) && prefixCode >= 400 && prefixCode <= 599) {
		return prefixCode;
	}
	const fieldMatch = EXPLICIT_HTTP_STATUS_FIELD_RE.exec(trimmed);
	const fieldCode = fieldMatch ? Number(fieldMatch[1]) : Number.NaN;
	if (Number.isInteger(fieldCode) && fieldCode >= 400 && fieldCode <= 599) {
		return fieldCode;
	}
	return undefined;
}

/**
 * Correlate observed HTTP status codes from `onResponse` with the final error.
 *
 * Returns an HTTP status only when it can be reliably associated with the final
 * failure — avoiding stale retry statuses (e.g. `429 -> retry -> 200 -> SSE error`
 * or `429 -> retry -> ECONNRESET`).
 */
export function extractCorrelatedHttpStatus(
	errorMessage: string | undefined,
	metadata?: SummaryRunnerResponseMetadata,
): number | undefined {
	if (isValidHttpStatus(metadata?.errorHttpStatus)) {
		return metadata.errorHttpStatus;
	}

	const observed = Array.isArray(metadata?.observedHttpStatuses)
		? metadata.observedHttpStatuses.filter((status): status is number => isValidHttpStatus(status))
		: [];

	const explicit = parseExplicitErrorHttpStatus(errorMessage);
	if (explicit !== undefined) {
		if (observed.length === 0 || observed.includes(explicit)) {
			return explicit;
		}
	}

	if (observed.length > 0) {
		const hadSuccessResponse = observed.some((status) => status >= 200 && status < 300);
		const lastStatus = observed[observed.length - 1];
		if (
			!hadSuccessResponse &&
			lastStatus >= 400 &&
			lastStatus <= 599 &&
			!(errorMessage && TRANSPORT_ERROR_PATTERN.test(errorMessage))
		) {
			return lastStatus;
		}
	}

	return undefined;
}

function normalizeMessageForUpstreamClassifier(message: AssistantLikeMessage): AssistantLikeMessage {
	if (message.usage !== undefined) {
		return message;
	}
	return {
		...message,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

function matchesUnambiguousOverflow(errorMessage: string | undefined): boolean {
	if (!errorMessage) return false;
	const normalized = errorMessage.trim();
	if (normalized.length === 0) return false;
	for (const pattern of NON_OVERFLOW_PATTERNS) {
		if (pattern.test(normalized)) return false;
	}
	for (const pattern of UNAMBIGUOUS_OVERFLOW_PATTERNS) {
		if (pattern.test(normalized)) return true;
	}
	return false;
}

/**
 * Layered context-overflow classifier combining correlated HTTP status evidence,
 * optional upstream `@earendil-works/pi-ai` `isContextOverflow`, and tightened
 * local fallback rules.
 */
export function classifyContextOverflow(
	message: AssistantLikeMessage,
	contextWindow: number,
	metadata?: SummaryRunnerResponseMetadata,
	classifiers?: SummaryErrorClassifiers,
): boolean {
	const correlatedStatus =
		message.stopReason === "error"
			? extractCorrelatedHttpStatus(message.errorMessage, metadata)
			: undefined;

	if (message.stopReason === "error") {
		if (correlatedStatus === 413) {
			return true;
		}
		if (
			correlatedStatus === 401 ||
			correlatedStatus === 402 ||
			correlatedStatus === 403 ||
			correlatedStatus === 404 ||
			correlatedStatus === 429
		) {
			return false;
		}
		if (correlatedStatus !== undefined && correlatedStatus >= 500) {
			return matchesUnambiguousOverflow(message.errorMessage);
		}
	}

	const hasRealUsage = message.usage !== undefined;
	const safeContextWindow =
		hasRealUsage && Number.isFinite(contextWindow) && contextWindow > 0
			? contextWindow
			: undefined;

	if (typeof classifiers?.isContextOverflow === "function") {
		try {
			const safeMsg = normalizeMessageForUpstreamClassifier(message);
			const result = classifiers.isContextOverflow(safeMsg, safeContextWindow);
			if (typeof result === "boolean") {
				return result;
			}
		} catch {
			// Fall back to local classifier if host classifier throws.
		}
	}

	if (message.stopReason === "error") {
		return isContextOverflowErrorMessage(message.errorMessage);
	}
	if (message.stopReason === "stop" && safeContextWindow !== undefined && message.usage) {
		return message.usage.input + message.usage.cacheRead > safeContextWindow;
	}
	if (message.stopReason === "length" && safeContextWindow !== undefined && message.usage) {
		return (
			message.usage.output === 0 &&
			message.usage.input + message.usage.cacheRead >= safeContextWindow * 0.99
		);
	}
	return false;
}

/**
 * Decide whether a failed same-prefix summarization attempt should fall back to
 * a smaller serialized-transcript request or fast-fail immediately.
 */
export function classifyFallbackEligibility(
	message: AssistantLikeMessage,
	metadata: SummaryRunnerResponseMetadata | undefined,
	isOverflow: boolean,
	classifiers?: SummaryErrorClassifiers,
): { allowFallback: boolean; reason: string } {
	if (isOverflow) {
		return { allowFallback: true, reason: "overflow" };
	}
	if (
		message.stopReason === "length" ||
		message.stopReason === "toolUse" ||
		message.stopReason === "stop"
	) {
		return { allowFallback: true, reason: message.stopReason };
	}

	const errorText = message.errorMessage ?? "";
	const correlatedStatus = extractCorrelatedHttpStatus(message.errorMessage, metadata);

	if (
		correlatedStatus === 401 ||
		correlatedStatus === 402 ||
		correlatedStatus === 403 ||
		correlatedStatus === 404
	) {
		return { allowFallback: false, reason: "non_recoverable_http_status" };
	}

	if (
		NON_RECOVERABLE_QUOTA_OR_PLAN_PATTERN.test(errorText) ||
		NON_RECOVERABLE_AUTH_PATTERN.test(errorText)
	) {
		return { allowFallback: false, reason: "quota_or_auth_error" };
	}

	if (correlatedStatus === 429) {
		if (typeof classifiers?.isRetryableAssistantError === "function") {
			try {
				const retryable = classifiers.isRetryableAssistantError(
					normalizeMessageForUpstreamClassifier(message),
				);
				if (retryable === false) {
					return { allowFallback: false, reason: "non_retryable_rate_limit" };
				}
			} catch {
				// Fall through to transient rate limit handling.
			}
		}
		return { allowFallback: true, reason: "transient_rate_limit" };
	}

	if (correlatedStatus !== undefined && correlatedStatus >= 500) {
		return { allowFallback: false, reason: "server_error" };
	}

	return { allowFallback: true, reason: "recoverable_or_shape_error" };
}

function normalizeRunnerOutput(raw: SummaryModelRunnerOutput): {
	message: AssistantLikeMessage;
	metadata?: SummaryRunnerResponseMetadata;
} {
	return "role" in raw ? { message: raw } : raw;
}

export interface ConvertAgentMessagesOptions {
	/**
	 * When true, preserves transcript `role: "system"` messages (including Pi 1.6.0
	 * leading `sections` / `toolsAdded` and mid-conversation delta system messages)
	 * so providers receive a byte-identical cached prefix.
	 */
	preserveSystemMessages?: boolean;
}

function transcriptHasDeclaredTools(messages: readonly LlmLikeMessage[]): boolean {
	for (const message of messages) {
		if (
			message.role === "system" &&
			Array.isArray(message.toolsAdded) &&
			message.toolsAdded.length > 0
		) {
			return true;
		}
	}
	return false;
}

/**
 * Converts AgentLikeMessages to provider-safe LlmLikeMessages while preserving
 * valid user/assistant/toolResult prefixes intact for prompt-cache hits.
 */
export function convertAgentMessagesToLlm(
	messages: readonly AgentLikeMessage[],
	options?: ConvertAgentMessagesOptions,
): LlmLikeMessage[] {
	const preserveSystem = options?.preserveSystemMessages === true;
	const raw: LlmLikeMessage[] = [];

	for (const message of messages) {
		switch (message.role) {
			case "system":
				if (preserveSystem) {
					raw.push(
						message.content == null ? { ...message, content: "" } : message,
					);
				}
				break;
			case "bashExecution":
				if (!message.excludeFromContext) {
					raw.push({
						role: "user",
						content: [{ type: "text", text: formatBashExecutionText(message) }],
						timestamp: message.timestamp,
					});
				}
				break;
			case "custom":
				raw.push({
					role: "user",
					content:
						typeof message.content === "string"
							? [{ type: "text", text: message.content }]
							: message.content,
					timestamp: message.timestamp,
				});
				break;
			case "branchSummary":
				raw.push({
					role: "user",
					content: [
						{
							type: "text",
							text: `The following is a summary of a branch that this conversation came back from:\n\n<summary>\n${message.summary}</summary>`,
						},
					],
					timestamp: message.timestamp,
				});
				break;
			case "compactionSummary":
				raw.push({
					role: "user",
					content: [
						{
							type: "text",
							text: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${message.summary}\n</summary>`,
						},
					],
					timestamp: message.timestamp,
				});
				break;
			case "user":
			case "assistant":
			case "toolResult":
				raw.push(message);
				break;
		}
	}

	// Sanitize assistant toolCall <-> toolResult pairing so strict providers never HTTP 400.
	const sanitized: LlmLikeMessage[] = [];
	for (let i = 0; i < raw.length; i++) {
		const current = raw[i];
		if (current.role === "system") {
			sanitized.push(current);
			continue;
		}
		if (current.role === "user") {
			sanitized.push(current);
			continue;
		}
		if (current.role === "toolResult") {
			// Any toolResult encountered directly was not paired with a preceding assistant toolCall.
			continue;
		}
		if (current.role === "assistant") {
			const parts = Array.isArray(current.content) ? current.content : [];
			const toolCallIds = new Set<string>();
			for (const part of parts) {
				if (isToolCallPart(part)) {
					toolCallIds.add(part.id);
				}
			}

			if (toolCallIds.size === 0) {
				if (hasSubstantiveAssistantContent(parts)) {
					sanitized.push(current);
				}
				continue;
			}

			// Collect immediately following consecutive toolResult messages matching this assistant's toolCalls.
			let lookahead = i + 1;
			const matchedToolResults: ToolResultLikeMessage[] = [];
			const seenResultIds = new Set<string>();

			while (lookahead < raw.length && raw[lookahead].role === "toolResult") {
				const toolResult = raw[lookahead] as ToolResultLikeMessage;
				if (toolCallIds.has(toolResult.toolCallId) && !seenResultIds.has(toolResult.toolCallId)) {
					seenResultIds.add(toolResult.toolCallId);
					matchedToolResults.push(toolResult);
				}
				lookahead++;
			}

			// Advance outer loop past the inspected consecutive toolResult run (dropping orphans/duplicates).
			i = lookahead - 1;

			if (seenResultIds.size === toolCallIds.size) {
				// All toolCalls have matching toolResults — preserve original objects untouched for cache hits.
				sanitized.push(current);
				for (const toolResult of matchedToolResults) {
					sanitized.push(toolResult);
				}
				continue;
			}

			// Strip unmatched/incomplete toolCall parts from this assistant message.
			const filteredContent = parts.filter(
				(part) => !isToolCallPart(part) || seenResultIds.has(part.id),
			);

			if (hasSubstantiveAssistantContent(filteredContent)) {
				sanitized.push({
					...current,
					content: filteredContent,
				});
				for (const toolResult of matchedToolResults) {
					sanitized.push(toolResult);
				}
			}
		}
	}

	return sanitized;
}

/**
 * Pre-trims oversized toolResult messages from newest to oldest when the
 * estimated prompt exceeds contextWindow - outputReserveTokens, preserving
 * earlier cached prefix segments as much as possible.
 */
export function preTrimLargeToolResults(
	messages: readonly LlmLikeMessage[],
	contextWindow: number,
	outputReserveTokens: number,
	maxToolResultChars: number,
	systemPrompt?: string,
	extraOverheadTokens?: number | PreTrimOverheadOptions,
): { messages: LlmLikeMessage[]; trimmedCount: number } {
	if (contextWindow <= 0) {
		return { messages: messages as LlmLikeMessage[], trimmedCount: 0 };
	}

	const budgetTokens = Math.max(1, contextWindow - Math.max(0, outputReserveTokens));
	let estimatedTokens =
		estimateTotalTokens(messages, systemPrompt) + resolveExtraOverheadTokens(extraOverheadTokens);
	if (estimatedTokens <= budgetTokens) {
		return { messages: messages as LlmLikeMessage[], trimmedCount: 0 };
	}

	const effectiveMaxChars = Math.max(0, maxToolResultChars);
	const minCharsToTrim = Math.max(effectiveMaxChars, OMITTED_TOOL_OUTPUT_PLACEHOLDER.length);
	let cloned: LlmLikeMessage[] | null = null;
	let trimmedCount = 0;

	for (let i = messages.length - 1; i >= 0 && estimatedTokens > budgetTokens; i--) {
		const message = messages[i];
		if (message.role !== "toolResult") {
			continue;
		}

		const contentChars = measureToolResultChars(message);
		if (contentChars <= minCharsToTrim) {
			continue;
		}

		const replacement: ToolResultLikeMessage = {
			...message,
			content: [{ type: "text", text: OMITTED_TOOL_OUTPUT_PLACEHOLDER }],
		};

		const beforeTokens = estimateMessageTokens(message);
		const afterTokens = estimateMessageTokens(replacement);

		if (cloned === null) {
			cloned = [...messages];
		}
		cloned[i] = replacement;
		trimmedCount++;
		estimatedTokens -= Math.max(0, beforeTokens - afterTokens);
	}

	if (cloned === null) {
		return { messages: messages as LlmLikeMessage[], trimmedCount: 0 };
	}

	return { messages: cloned, trimmedCount };
}

/**
 * Drops the oldest message group from the head of the message list while
 * maintaining toolCall/toolResult and user-first protocol safety (never
 * leaving an orphan toolResult or assistant message at index 0).
 * Returns null if no user message would remain.
 */
export function dropOldestMessageGroup(
	messages: readonly LlmLikeMessage[],
): LlmLikeMessage[] | null {
	let leadingSystemCount = 0;
	while (leadingSystemCount < messages.length && messages[leadingSystemCount].role === "system") {
		leadingSystemCount++;
	}

	const conversationCount = messages.length - leadingSystemCount;
	if (conversationCount <= 1) {
		return null;
	}

	let nextIndex = leadingSystemCount + 1;
	const dropped = messages[leadingSystemCount];

	if (dropped.role === "assistant") {
		const droppedToolCallIds = new Set<string>();
		for (const part of dropped.content) {
			if (isToolCallPart(part)) {
				droppedToolCallIds.add(part.id);
			}
		}
		if (droppedToolCallIds.size > 0) {
			while (nextIndex < messages.length && messages[nextIndex].role === "toolResult") {
				nextIndex++;
			}
		}
	}

	// Continue advancing past any leading non-user messages (assistant, toolResult, mid-convo system,
	// etc., plus their paired toolResults) so the conversation after any leading system message
	// always starts with role === "user".
	while (nextIndex < messages.length && messages[nextIndex].role !== "user") {
		nextIndex++;
	}

	if (nextIndex >= messages.length) {
		return null;
	}

	if (leadingSystemCount > 0) {
		return [...messages.slice(0, leadingSystemCount), ...messages.slice(nextIndex)];
	}
	return messages.slice(nextIndex);
}

/**
 * Serializes conversation messages into a flat plain-text transcript for
 * fallback summarization when a provider rejects same-prefix requests.
 */
export function serializeMessagesForFallback(
	messages: readonly AgentLikeMessage[],
	maxToolResultChars: number = DEFAULT_FALLBACK_TOOL_RESULT_MAX_CHARS,
	maxTotalChars?: number,
): string {
	const limit = Math.max(0, maxToolResultChars);
	const blocks: string[] = [];

	for (const message of messages) {
		switch (message.role) {
			case "system":
				break;

			case "user": {
				const text = extractTextFromContent(message.content).trim();
				if (text.length > 0) {
					blocks.push(`[User]: ${truncateHeadTail(text, DEFAULT_FALLBACK_MESSAGE_MAX_CHARS)}`);
				}
				break;
			}

			case "assistant": {
				const textParts: string[] = [];
				const toolCallParts: string[] = [];

				for (const part of message.content) {
					if (part.type === "thinking") {
						continue;
					}
					if (part.type === "text" && typeof part.text === "string") {
						const trimmed = part.text.trim();
						if (trimmed.length > 0) {
							textParts.push(trimmed);
						}
					} else if (isToolCallPart(part)) {
						const serializedArgs = truncateTail(
							safeJsonStringify(part.arguments ?? {}),
							DEFAULT_FALLBACK_TOOL_CALL_ARGS_MAX_CHARS,
						);
						toolCallParts.push(`${part.name}(${serializedArgs})`);
					}
				}

				if (textParts.length > 0) {
					const combinedText = truncateHeadTail(
						textParts.join("\n"),
						DEFAULT_FALLBACK_MESSAGE_MAX_CHARS,
					);
					blocks.push(`[Assistant]: ${combinedText}`);
				}
				if (toolCallParts.length > 0) {
					blocks.push(`[Assistant tool calls]: ${toolCallParts.join("; ")}`);
				}
				break;
			}

			case "toolResult": {
				let text = extractTextFromContent(message.content).trim();
				if (text.length > limit) {
					const omitted = text.length - limit;
					text = `${text.slice(0, limit)}\n...[truncated ${omitted} chars]`;
				}
				blocks.push(`[Tool result (${message.toolName})]: ${text}`);
				break;
			}

			case "bashExecution": {
				if (!message.excludeFromContext) {
					blocks.push(
						`[User]: ${truncateHeadTail(formatBashExecutionText(message, limit), DEFAULT_FALLBACK_MESSAGE_MAX_CHARS)}`,
					);
				}
				break;
			}

			case "custom": {
				const text = extractTextFromContent(message.content).trim();
				if (text.length > 0) {
					blocks.push(`[User]: ${truncateHeadTail(text, DEFAULT_FALLBACK_MESSAGE_MAX_CHARS)}`);
				}
				break;
			}

			case "branchSummary": {
				const text = message.summary.trim();
				if (text.length > 0) {
					blocks.push(
						`[User]: <branch-summary>\n${truncateHeadTail(text, DEFAULT_FALLBACK_MESSAGE_MAX_CHARS)}\n</branch-summary>`,
					);
				}
				break;
			}

			case "compactionSummary": {
				const text = message.summary.trim();
				if (text.length > 0) {
					blocks.push(
						`[User]: <compaction-summary>\n${truncateHeadTail(text, DEFAULT_FALLBACK_MESSAGE_MAX_CHARS)}\n</compaction-summary>`,
					);
				}
				break;
			}
		}
	}

	if (typeof maxTotalChars === "number") {
		return fitBlocksToTotalChars(blocks, maxTotalChars);
	}

	return blocks.join("\n\n");
}

/**
 * Extracts and joins all text content parts from an assistant message.
 */
export function extractAssistantText(message: AssistantLikeMessage): string {
	if (!Array.isArray(message.content)) {
		return "";
	}
	const texts: string[] = [];
	for (const part of message.content) {
		if (part.type === "text" && typeof part.text === "string") {
			texts.push(part.text);
		}
	}
	return texts.join("\n").trim();
}

/**
 * Main compaction summarization orchestrator.
 *
 * 1. Primary path: sends the unchanged systemPrompt, tools, and conversation
 *    prefix with an appended structured summarization instruction and
 *    toolChoice: "none" to maximize server-side KV prompt-cache hits.
 *    Handles pre-send large toolResult trimming and post-overflow oldest-group
 *    drop retries.
 * 2. Fallback path: serializes the conversation to plain text if the provider
 *    rejects the same-prefix request or cacheFriendlyPrefix is disabled.
 */
export async function summarizeForCompaction(input: SummarizeInput): Promise<SummarizeResult> {
	throwIfAborted(input.signal);

	let preTrimmedToolResults = 0;
	let droppedOldestGroups = 0;
	let primaryError: Error | null = null;

	const previousInHistory = input.activeMessages.some(m =>
		m.role === "compactionSummary" && m.summary === input.previousSummary);
	const instructionText = buildInstructionText(input.previousSummary, input.customInstructions, previousInHistory);

	// ------------------------------------------------------------------------
	// Primary Path: Cache-Friendly Same-Prefix Summarization
	// ------------------------------------------------------------------------
	if (input.config.cacheFriendlyPrefix) {
		const converted = convertAgentMessagesToLlm(input.activeMessages, {
			preserveSystemMessages: true,
		});
		const hasConversationMessages = converted.some((message) => message.role !== "system");
		if (hasConversationMessages) {
			const hasLeadingSystem = converted.length > 0 && converted[0].role === "system";
			const transcriptDeclaresTools = transcriptHasDeclaredTools(converted);

			let preparedMessages: LlmLikeMessage[] = converted;
			if (hasLeadingSystem && !transcriptDeclaresTools && input.tools && input.tools.length > 0) {
				preparedMessages = [
					{
						...converted[0],
						toolsAdded: input.tools,
					},
					...converted.slice(1),
				];
			}

			const requestSystemPrompt = hasLeadingSystem ? undefined : input.systemPrompt;
			const requestTools = hasLeadingSystem ? undefined : input.tools;
			const hasDeclaredTools =
				transcriptDeclaresTools || Boolean(input.tools && input.tools.length > 0);

			const extraOverheadTokens = estimateRequestOverheadTokens(requestTools, instructionText);
			const trimmed = preTrimLargeToolResults(
				preparedMessages,
				input.model.contextWindow,
				input.config.summaryOutputReserveTokens,
				input.config.preTrimToolResultMaxChars,
				requestSystemPrompt,
				extraOverheadTokens,
			);
			let workingMessages: LlmLikeMessage[] = trimmed.messages;
			preTrimmedToolResults = trimmed.trimmedCount;

			const maxRetries = Math.max(0, input.config.maxOverflowDropRetries);
			// Omit toolChoice on the initial same-prefix attempt to keep toolConfig/tool_choice
			// byte-identical to normal turns (Gemini, Bedrock, and Anthropic invalidate prompt
			// caches when toolChoice changes to "none"). Only enforce toolChoice: "none" if the
			// model ignores the prompt and actually emits stopReason: "toolUse".
			let forceNoTools = false;
			let retriedWithToolChoiceNone = false;
			let allowSerializedFallback = true;

			for (let attempt = 0; attempt <= maxRetries; attempt++) {
				throwIfAborted(input.signal);

				const instructionMessage: UserLikeMessage = {
					role: "user",
					content: previousInHistory && droppedOldestGroups > 0
						? buildInstructionText(input.previousSummary, input.customInstructions)
						: instructionText,
					timestamp: Date.now(),
				};

				const request: SummaryModelRequest = {
					model: input.model,
					systemPrompt: requestSystemPrompt,
					tools: requestTools,
					messages: [...workingMessages, instructionMessage],
					...(forceNoTools && hasDeclaredTools ? { toolChoice: "none" as const } : {}),
					sessionId: input.sessionId,
					cacheRetention: undefined,
					reasoning: input.thinkingLevel,
					signal: input.signal,
				};

				let response: AssistantLikeMessage;
				let metadata: SummaryRunnerResponseMetadata | undefined;
				try {
					const runnerOut = normalizeRunnerOutput(await input.runModel(request));
					response = runnerOut.message;
					metadata = runnerOut.metadata;
				} catch (err) {
					if (input.signal?.aborted || isAbortError(err)) {
						throw createAbortError();
					}
					const errMsg = err instanceof Error ? err.message : String(err);
					const errRecord = err as { status?: unknown; observedHttpStatuses?: unknown } | null;
					const errMeta: SummaryRunnerResponseMetadata = {
						...(isValidHttpStatus(errRecord?.status) ? { errorHttpStatus: errRecord.status } : {}),
						...(Array.isArray(errRecord?.observedHttpStatuses)
							? {
									observedHttpStatuses: errRecord.observedHttpStatuses.filter((s): s is number =>
										isValidHttpStatus(s),
									),
								}
							: {}),
					};
					const syntheticErrorMsg: AssistantLikeMessage = {
						role: "assistant",
						content: [],
						stopReason: "error",
						errorMessage: errMsg,
						timestamp: Date.now(),
					};
					const isOverflow = classifyContextOverflow(
						syntheticErrorMsg,
						input.model.contextWindow,
						errMeta,
						input.errorClassifiers,
					);
					if (isOverflow && !input.config.fallbackToSerializedTranscript && attempt < maxRetries) {
						const dropped = dropOldestMessageGroup(workingMessages);
						if (dropped !== null) {
							workingMessages = dropped;
							droppedOldestGroups++;
							continue;
						}
					}
					const eligibility = classifyFallbackEligibility(
						syntheticErrorMsg,
						errMeta,
						isOverflow,
						input.errorClassifiers,
					);
					if (!eligibility.allowFallback) {
						allowSerializedFallback = false;
					}
					primaryError = err instanceof Error ? err : new Error(errMsg);
					break;
				}

				if (input.signal?.aborted || response.stopReason === "aborted") {
					throw createAbortError();
				}

				if (response.stopReason === "length") {
					const isOverflow = classifyContextOverflow(
						response,
						input.model.contextWindow,
						metadata,
						input.errorClassifiers,
					);
					if (isOverflow && !input.config.fallbackToSerializedTranscript && attempt < maxRetries) {
						const dropped = dropOldestMessageGroup(workingMessages);
						if (dropped !== null) {
							workingMessages = dropped;
							droppedOldestGroups++;
							continue;
						}
					}
					primaryError = new SummaryTruncatedError("Compaction summary", response);
					break;
				}

				if (response.stopReason === "error") {
					const isOverflow = classifyContextOverflow(
						response,
						input.model.contextWindow,
						metadata,
						input.errorClassifiers,
					);
					if (isOverflow && !input.config.fallbackToSerializedTranscript && attempt < maxRetries) {
						const dropped = dropOldestMessageGroup(workingMessages);
						if (dropped !== null) {
							workingMessages = dropped;
							droppedOldestGroups++;
							continue;
						}
					}
					const eligibility = classifyFallbackEligibility(
						response,
						metadata,
						isOverflow,
						input.errorClassifiers,
					);
					if (!eligibility.allowFallback) {
						allowSerializedFallback = false;
					}
					primaryError = new Error(
						response.errorMessage || "Same-prefix summarization model returned an error",
					);
					break;
				}

				if (response.stopReason === "toolUse") {
					if (hasDeclaredTools && !retriedWithToolChoiceNone) {
						forceNoTools = true;
						retriedWithToolChoiceNone = true;
						attempt--;
						continue;
					}
					primaryError = new Error(
						"Same-prefix summarization model returned toolUse despite toolChoice: none",
					);
					break;
				}

				const isSilentOverflow = classifyContextOverflow(
					response,
					input.model.contextWindow,
					metadata,
					input.errorClassifiers,
				);
				if (isSilentOverflow) {
					if (!input.config.fallbackToSerializedTranscript && attempt < maxRetries) {
						const dropped = dropOldestMessageGroup(workingMessages);
						if (dropped !== null) {
							workingMessages = dropped;
							droppedOldestGroups++;
							continue;
						}
					}
					primaryError = new Error("Same-prefix summarization hit silent context overflow");
					break;
				}

				const summaryText = extractAssistantText(response);
				if (summaryText.length === 0) {
					primaryError = new Error("Same-prefix summarization model returned an empty summary");
					break;
				}

				// Never silently commit a summary that dropped oldest history when serialized fallback is enabled.
				if (droppedOldestGroups > 0 && input.config.fallbackToSerializedTranscript) {
					break;
				}

				return {
					summary: summaryText,
					strategy: "same_prefix_cache_friendly",
					usage: response.usage,
					preTrimmedToolResults,
					droppedOldestGroups,
					cacheReadTokens: response.usage?.cacheRead ?? 0,
				};
			}

			if (!input.config.fallbackToSerializedTranscript || !allowSerializedFallback) {
				throw primaryError ?? new Error("Same-prefix summarization failed");
			}
		} else if (!input.config.fallbackToSerializedTranscript) {
			throw new Error("No messages available for same-prefix summarization");
		}
	}

	// ------------------------------------------------------------------------
	// Fallback Path: Serialized Plain-Text Transcript Summarization
	// ------------------------------------------------------------------------
	throwIfAborted(input.signal);

	const fallbackSource =
		input.messagesToSummarize.length > 0 ? input.messagesToSummarize : input.activeMessages;
	const fallbackMaxChars = computeFallbackTranscriptMaxChars(
		input.model.contextWindow,
		input.config.summaryOutputReserveTokens,
		input.previousSummary,
		input.customInstructions,
	);
	const serializedTranscript = serializeMessagesForFallback(
		fallbackSource,
		DEFAULT_FALLBACK_TOOL_RESULT_MAX_CHARS,
		fallbackMaxChars,
	);
	const fallbackPrompt = buildFallbackPromptText(
		serializedTranscript,
		input.previousSummary,
		input.customInstructions,
	);

	const fallbackRequest: SummaryModelRequest = {
		model: input.model,
		systemPrompt: SERIALIZED_SYSTEM_PROMPT,
		tools: undefined,
		messages: [
			{
				role: "user",
				content: fallbackPrompt,
				timestamp: Date.now(),
			},
		],
		sessionId: input.sessionId,
		cacheRetention: "none",
		// Only lower effort on the existing retry when reasoning ran but no text emerged.
		reasoning: primaryError instanceof SummaryTruncatedError && primaryError.reasoningOnly &&
			["medium", "high", "xhigh"].includes(input.thinkingLevel ?? "") ? "low" : input.thinkingLevel,
		signal: input.signal,
	};

	let fallbackResponse: AssistantLikeMessage;
	try {
		fallbackResponse = normalizeRunnerOutput(await input.runModel(fallbackRequest)).message;
	} catch (err) {
		if (input.signal?.aborted || isAbortError(err)) {
			throw createAbortError();
		}
		throw err instanceof Error ? err : new Error(String(err));
	}

	if (input.signal?.aborted || fallbackResponse.stopReason === "aborted") {
		throw createAbortError();
	}

	if (fallbackResponse.stopReason === "length") {
		const primary = primaryError instanceof SummaryTruncatedError
			? `length (${primaryError.counts})` : primaryError ? "other failure" : "not attempted";
		throw new SummaryTruncatedError("Fallback compaction summary", fallbackResponse, primary);
	}

	if (fallbackResponse.stopReason === "error") {
		throw new Error(
			fallbackResponse.errorMessage || "Fallback summarization model returned an error",
		);
	}

	if (fallbackResponse.stopReason === "toolUse") {
		throw new Error("Fallback summarization model returned toolUse unexpectedly");
	}

	const fallbackSummary = extractAssistantText(fallbackResponse);
	if (fallbackSummary.length === 0) {
		throw new Error("Fallback summarization model returned an empty summary");
	}

	return {
		summary: fallbackSummary,
		strategy: "serialized_fallback",
		usage: fallbackResponse.usage,
		preTrimmedToolResults,
		droppedOldestGroups,
		cacheReadTokens: fallbackResponse.usage?.cacheRead ?? 0,
	};
}

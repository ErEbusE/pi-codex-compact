import type {
	AgentLikeMessage,
	AssistantLikeMessage,
	BashExecutionLikeMessage,
	ContentPart,
	LlmLikeMessage,
	SummarizeInput,
	SummarizeResult,
	SummaryModelRequest,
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
	/exceed(?:s|ed)?\s+(?:the\s+)?max(?:imum)?/i,
	/token[\s_-]?limit/i,
	/max(?:imum)?\s+number\s+of\s+tokens/i,
	/tokens?\s+exceed(?:s|ed)?\s+(?:the\s+)?(?:limit|max)/i,
	/exceed(?:s|ed)?\b.*?\b(?:context|token)/i,
];

/**
 * Non-overflow throttling / transient errors that must never be mistaken for
 * context overflow (for example AWS Bedrock's "Throttling error: Too many
 * tokens, please wait before trying again.", Pi 1.8.0 #12574).
 */
const NON_OVERFLOW_PATTERNS: readonly RegExp[] = [
	/^(?:Throttling error|Service unavailable):/i,
	/too\s+many\s+requests/i,
];

const RATE_LIMIT_PATTERN =
	/rate[\s_-]?limit|requests?\s+per\s+min|tokens?\s+per\s+min|\b(?:rpm|tpm)\b|quota\s+exceeded/i;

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

function buildInstructionText(previousSummary?: string, customInstructions?: string): string {
	const sections: string[] = [];
	const trimmedPrevious = previousSummary?.trim();
	if (trimmedPrevious) {
		sections.push(`<previous-summary>\n${trimmedPrevious}\n</previous-summary>`);
		sections.push(UPDATE_SUMMARIZATION_PROMPT);
	} else {
		sections.push(SUMMARIZATION_PROMPT);
	}

	const trimmedCustom = customInstructions?.trim();
	if (trimmedCustom) {
		sections.push(`Additional focus instructions from the user:\n${trimmedCustom}`);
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
		sections.push(`Additional focus instructions from the user:\n${trimmedCustom}`);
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

	const instructionText = buildInstructionText(input.previousSummary, input.customInstructions);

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

			for (let attempt = 0; attempt <= maxRetries; attempt++) {
				throwIfAborted(input.signal);

				const instructionMessage: UserLikeMessage = {
					role: "user",
					content: instructionText,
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
				try {
					response = await input.runModel(request);
				} catch (err) {
					if (input.signal?.aborted || isAbortError(err)) {
						throw createAbortError();
					}
					const errMsg = err instanceof Error ? err.message : String(err);
					if (isContextOverflowErrorMessage(errMsg)) {
						if (!input.config.fallbackToSerializedTranscript && attempt < maxRetries) {
							const dropped = dropOldestMessageGroup(workingMessages);
							if (dropped !== null) {
								workingMessages = dropped;
								droppedOldestGroups++;
								continue;
							}
						}
					}
					primaryError = err instanceof Error ? err : new Error(errMsg);
					break;
				}

				if (input.signal?.aborted || response.stopReason === "aborted") {
					throw createAbortError();
				}

				if (response.stopReason === "length") {
					primaryError = new Error("Compaction summary was truncated (stopReason: length)");
					break;
				}

				if (response.stopReason === "error") {
					if (isContextOverflowErrorMessage(response.errorMessage)) {
						if (!input.config.fallbackToSerializedTranscript && attempt < maxRetries) {
							const dropped = dropOldestMessageGroup(workingMessages);
							if (dropped !== null) {
								workingMessages = dropped;
								droppedOldestGroups++;
								continue;
							}
						}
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

			if (!input.config.fallbackToSerializedTranscript) {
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
		reasoning: input.thinkingLevel,
		signal: input.signal,
	};

	let fallbackResponse: AssistantLikeMessage;
	try {
		fallbackResponse = await input.runModel(fallbackRequest);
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
		throw new Error("Fallback compaction summary was truncated (stopReason: length)");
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

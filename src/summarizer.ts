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
const IMAGE_TOKEN_CHAR_EQUIVALENT = 4800; // ~1200 tokens
const MESSAGE_OVERHEAD_CHARS = 16;

const UNAMBIGUOUS_OVERFLOW_PATTERNS: readonly RegExp[] = [
	/context[\s_-]?length[\s_-]?exceeded/i,
	/context[\s_-]?window/i,
	/max(?:imum)?[\s_-]?context[\s_-]?length/i,
	/context[\s_-]?overflow/i,
	/context[\s_-]?limit/i,
	/exceed(?:s|ed)?\s+(?:the\s+)?(?:available\s+)?context[\s_-]?size/i,
	/prompt\s+(?:is\s+)?too\s+long/i,
	/input\s+(?:is\s+)?too\s+long/i,
	/input\s+token(?:s|\s+count)?\s+exceed/i,
	/request[\s_-]?too[\s_-]?large/i,
	/max(?:imum)?[\s_-]?prompt[\s_-]?(?:tokens|length)/i,
	/reduce\s+(?:the\s+length\s+of\s+(?:the\s+)?messages|your\s+prompt)/i,
	/input\s+length\s+and\s+max_tokens\s+exceed/i,
];

const GENERAL_OVERFLOW_PATTERNS: readonly RegExp[] = [
	/too\s+many\s+(?:input\s+)?tokens/i,
	/exceed(?:s|ed)?\s+(?:the\s+)?max(?:imum)?/i,
	/token[\s_-]?limit/i,
	/max(?:imum)?\s+number\s+of\s+tokens/i,
	/tokens?\s+exceed(?:s|ed)?\s+(?:the\s+)?(?:limit|max)/i,
	/exceed(?:s|ed)?\b.*?\b(?:context|token)/i,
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
	const chars = estimateContentChars(message.content) + MESSAGE_OVERHEAD_CHARS;
	return Math.ceil(chars / 4);
}

function estimateTotalTokens(messages: readonly LlmLikeMessage[], systemPrompt?: string): number {
	let tokens = systemPrompt ? Math.ceil(systemPrompt.length / 4) : 0;
	for (const message of messages) {
		tokens += estimateMessageTokens(message);
	}
	return tokens;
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

function formatBashExecutionText(message: BashExecutionLikeMessage, maxOutputChars?: number): string {
	const lines: string[] = [`Ran \`${message.command}\``];
	if (message.output) {
		if (typeof maxOutputChars === "number" && message.output.length > maxOutputChars) {
			const omitted = message.output.length - maxOutputChars;
			lines.push(`${message.output.slice(0, maxOutputChars)}\n...[truncated ${omitted} chars]`);
		} else {
			lines.push(message.output);
		}
	}
	if (message.cancelled) {
		lines.push("(command cancelled)");
	} else if (typeof message.exitCode === "number" && message.exitCode !== 0) {
		lines.push(`(exit code ${message.exitCode})`);
	}
	if (message.truncated && message.fullOutputPath) {
		lines.push(`(output truncated; full output at ${message.fullOutputPath})`);
	}
	return lines.join("\n");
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

/**
 * Converts AgentLikeMessages to provider-safe LlmLikeMessages while preserving
 * valid user/assistant/toolResult prefixes intact for prompt-cache hits.
 */
export function convertAgentMessagesToLlm(messages: readonly AgentLikeMessage[]): LlmLikeMessage[] {
	const raw: LlmLikeMessage[] = [];

	for (const message of messages) {
		switch (message.role) {
			case "system":
				// System prompt is sent via request.systemPrompt.
				break;
			case "bashExecution":
				if (!message.excludeFromContext) {
					raw.push({
						role: "user",
						content: formatBashExecutionText(message),
						timestamp: message.timestamp,
					});
				}
				break;
			case "custom":
				raw.push({
					role: "user",
					content: message.content,
					timestamp: message.timestamp,
				});
				break;
			case "branchSummary":
				raw.push({
					role: "user",
					content: `The following is a summary of a previous conversation branch:\n\n<summary>\n${message.summary}\n</summary>`,
					timestamp: message.timestamp,
				});
				break;
			case "compactionSummary":
				raw.push({
					role: "user",
					content: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${message.summary}\n</summary>`,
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
				if (parts.length > 0) {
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
): { messages: LlmLikeMessage[]; trimmedCount: number } {
	if (contextWindow <= 0) {
		return { messages: messages as LlmLikeMessage[], trimmedCount: 0 };
	}

	const budgetTokens = Math.max(1, contextWindow - Math.max(0, outputReserveTokens));
	let estimatedTokens = estimateTotalTokens(messages, systemPrompt);
	if (estimatedTokens <= budgetTokens) {
		return { messages: messages as LlmLikeMessage[], trimmedCount: 0 };
	}

	const effectiveMaxChars = Math.max(0, maxToolResultChars);
	let cloned: LlmLikeMessage[] | null = null;
	let trimmedCount = 0;

	for (let i = messages.length - 1; i >= 0 && estimatedTokens > budgetTokens; i--) {
		const message = messages[i];
		if (message.role !== "toolResult") {
			continue;
		}

		const contentChars = measureToolResultChars(message);
		if (contentChars <= effectiveMaxChars) {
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
 * maintaining toolCall/toolResult protocol safety (never leaving an orphan
 * toolResult at index 0). Returns null if no messages would remain.
 */
export function dropOldestMessageGroup(
	messages: readonly LlmLikeMessage[],
): LlmLikeMessage[] | null {
	if (messages.length <= 1) {
		return null;
	}

	let nextIndex = 1;
	const dropped = messages[0];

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

	// Ensure no leading orphan toolResult ever starts the message list.
	while (nextIndex < messages.length && messages[nextIndex].role === "toolResult") {
		nextIndex++;
	}

	if (nextIndex >= messages.length) {
		return null;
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
					blocks.push(`[User]: ${text}`);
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
						toolCallParts.push(`${part.name}(${safeJsonStringify(part.arguments ?? {})})`);
					}
				}

				if (textParts.length > 0) {
					blocks.push(`[Assistant]: ${textParts.join("\n")}`);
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
					blocks.push(`[User]: ${formatBashExecutionText(message, limit)}`);
				}
				break;
			}

			case "custom": {
				const text = extractTextFromContent(message.content).trim();
				if (text.length > 0) {
					blocks.push(`[User]: ${text}`);
				}
				break;
			}

			case "branchSummary": {
				const text = message.summary.trim();
				if (text.length > 0) {
					blocks.push(`[User]: <branch-summary>\n${text}\n</branch-summary>`);
				}
				break;
			}

			case "compactionSummary": {
				const text = message.summary.trim();
				if (text.length > 0) {
					blocks.push(`[User]: <compaction-summary>\n${text}\n</compaction-summary>`);
				}
				break;
			}
		}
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
		const converted = convertAgentMessagesToLlm(input.activeMessages);
		if (converted.length > 0) {
			const trimmed = preTrimLargeToolResults(
				converted,
				input.model.contextWindow,
				input.config.summaryOutputReserveTokens,
				input.config.preTrimToolResultMaxChars,
				input.systemPrompt,
			);
			let workingMessages: LlmLikeMessage[] = trimmed.messages;
			preTrimmedToolResults = trimmed.trimmedCount;

			const maxRetries = Math.max(0, input.config.maxOverflowDropRetries);

			for (let attempt = 0; attempt <= maxRetries; attempt++) {
				throwIfAborted(input.signal);

				const instructionMessage: UserLikeMessage = {
					role: "user",
					content: instructionText,
					timestamp: Date.now(),
				};

				const request: SummaryModelRequest = {
					model: input.model,
					systemPrompt: input.systemPrompt,
					tools: input.tools,
					messages: [...workingMessages, instructionMessage],
					toolChoice: "none",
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
					if (isContextOverflowErrorMessage(errMsg) && attempt < maxRetries) {
						const dropped = dropOldestMessageGroup(workingMessages);
						if (dropped !== null) {
							workingMessages = dropped;
							droppedOldestGroups++;
							continue;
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
					if (isContextOverflowErrorMessage(response.errorMessage) && attempt < maxRetries) {
						const dropped = dropOldestMessageGroup(workingMessages);
						if (dropped !== null) {
							workingMessages = dropped;
							droppedOldestGroups++;
							continue;
						}
					}
					primaryError = new Error(
						response.errorMessage || "Same-prefix summarization model returned an error",
					);
					break;
				}

				if (response.stopReason === "toolUse") {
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
	const serializedTranscript = serializeMessagesForFallback(fallbackSource);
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
		toolChoice: "none",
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
		throw new Error("Fallback summarization model returned toolUse despite toolChoice: none");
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

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	SERIALIZED_SYSTEM_PROMPT,
	SUMMARIZATION_PROMPT,
	UPDATE_SUMMARIZATION_PROMPT,
	classifyContextOverflow,
	classifyFallbackEligibility,
	convertAgentMessagesToLlm,
	dropOldestMessageGroup,
	estimateRequestOverheadTokens,
	extractAssistantText,
	extractCorrelatedHttpStatus,
	isContextOverflowErrorMessage,
	preTrimLargeToolResults,
	serializeMessagesForFallback,
	summarizeForCompaction,
} from "../src/summarizer.ts";
import type {
	AgentLikeMessage,
	AssistantLikeMessage,
	LlmLikeMessage,
	ModelLike,
	ResolvedModelCompactConfig,
	SummaryModelRequest,
	ToolLike,
	ToolResultLikeMessage,
	UserLikeMessage,
} from "../src/types.ts";

// ============================================================================
// Test Fixtures
// ============================================================================

const BASE_MODEL: ModelLike = {
	provider: "anthropic",
	id: "claude-sonnet-4-5",
	contextWindow: 200_000,
	maxTokens: 8192,
};

const BASE_TOOLS: ToolLike[] = [
	{
		name: "read",
		description: "Read a file from disk",
		parameters: { type: "object", properties: { path: { type: "string" } } },
	},
	{
		name: "edit",
		description: "Edit a file on disk",
		parameters: { type: "object", properties: { path: { type: "string" } } },
	},
];

function makeConfig(overrides: Partial<ResolvedModelCompactConfig> = {}): ResolvedModelCompactConfig {
	return {
		enabled: true,
		scope: "total",
		autoCompactPercent: 90,
		hardWindowPercent: 95,
		postTurnPercent: 80,
		asyncEnabled: false,
		asyncThresholdPercent: 75,
		modelDownshiftEnabled: true,
		keepRecentTokens: 12_000,
		retainedUserMessagesMaxTokens: 4_000,
		cacheFriendlyPrefix: true,
		preTrimToolResultMaxChars: 2_000,
		maxOverflowDropRetries: 3,
		fallbackToSerializedTranscript: true,
		summaryOutputReserveTokens: 4_000,
		showStatus: true,
		fileTools: [],
		...overrides,
	};
}

function userMsg(text: string, timestamp = 1000): UserLikeMessage {
	return { role: "user", content: text, timestamp };
}

function assistantTextMsg(
	text: string,
	extra: Partial<AssistantLikeMessage> = {},
): AssistantLikeMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		stopReason: "stop",
		timestamp: 1001,
		...extra,
	};
}

function toolResultMsg(
	toolCallId: string,
	toolName: string,
	text: string,
	timestamp = 1002,
): ToolResultLikeMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		timestamp,
	};
}

// ============================================================================
// Prompt Constants
// ============================================================================

describe("prompt constants", () => {
	it("defines structured Pi-grade summarization prompts prohibiting tool calls", () => {
		assert.match(SERIALIZED_SYSTEM_PROMPT, /Do NOT continue/i);
		assert.match(SERIALIZED_SYSTEM_PROMPT, /Do NOT call any tools/i);

		for (const heading of [
			"## Goal",
			"## Constraints & Preferences",
			"## Progress",
			"### Done",
			"### In Progress",
			"### Blocked",
			"## Key Decisions",
			"## Next Steps",
			"## Critical Context",
		]) {
			assert.ok(SUMMARIZATION_PROMPT.includes(heading), `SUMMARIZATION_PROMPT missing ${heading}`);
			assert.ok(
				UPDATE_SUMMARIZATION_PROMPT.includes(heading),
				`UPDATE_SUMMARIZATION_PROMPT missing ${heading}`,
			);
		}

		assert.match(SUMMARIZATION_PROMPT, /Do NOT call any tools/i);
		assert.match(UPDATE_SUMMARIZATION_PROMPT, /Do NOT call any tools/i);
		assert.match(UPDATE_SUMMARIZATION_PROMPT, /previous summary/i);
	});
});

// ============================================================================
// isContextOverflowErrorMessage
// ============================================================================

describe("isContextOverflowErrorMessage", () => {
	it("detects overflow patterns across major providers", () => {
		const overflowMessages = [
			"This model's maximum context length is 128000 tokens. (context_length_exceeded)",
			"prompt is too long: 210000 tokens > 200000 maximum",
			"Your request exceeds the context window of this model.",
			"The input token count exceeds the maximum number of tokens allowed (1048576).",
			"Error 413: request_too_large",
			"request-too-large",
			"Request too large",
			"Too many tokens in request payload",
			"Input is too long for requested model",
			"Request exceeds the available context size of 32768",
			"Please reduce the length of the messages and try again.",
			"Model token limit exceeded for prompt",
			"Message exceeds the maximum allowed length",
			'400: {"message":"Upstream request failed: [invalid_request_error] decoded body exceeds 50331648 bytes (request_id: abc)"}',
			"Prompt exceeds max length",
			"Range of input length should be [1, 128000]",
			'github-copilot API error (413): {"message":"failed to parse request","code":""}',
			"413 status code (no body)",
		];

		for (const msg of overflowMessages) {
			assert.equal(isContextOverflowErrorMessage(msg), true, `Expected overflow match for: ${msg}`);
		}
	});

	it("returns false for empty, unrelated, or rate-limit errors", () => {
		const nonOverflowMessages: Array<string | undefined> = [
			undefined,
			"",
			"   ",
			"Invalid API key provided",
			"Provider does not support tool_choice: none",
			"Connection reset by peer",
			"Rate limit exceeded: too many requests per minute (RPM)",
			"Rate limit reached on tokens per minute (TPM): exceeds the maximum allowed",
			"Throttling error: Too many tokens, please wait before trying again.",
			"Service unavailable: Too many tokens",
			"Too many requests, please slow down",
			"HTTP 503 Service Unavailable",
			"plugin_request_too_large",
			"my_request_too_large_error",
			"request_too_large_v2",
			"429 You've reached your monthly token limit. Resets in 12d 4h.",
			"429 You've reached today's usage limit.",
			"429 Monthly Google AI Ultra allowance reached (resets in 5h 18m). Use a Gemini API key until then.",
			"429 gemini-4-neon is not available on the Google AI Ultra plan. Choose another model.",
			"insufficient_quota: You exceeded your current quota",
		];

		for (const msg of nonOverflowMessages) {
			assert.equal(
				isContextOverflowErrorMessage(msg),
				false,
				`Expected non-overflow for: ${String(msg)}`,
			);
		}
	});
});

// ============================================================================
// convertAgentMessagesToLlm
// ============================================================================

describe("convertAgentMessagesToLlm", () => {
	it("drops system and excluded bashExecution messages and converts custom/summary roles to user", () => {
		const messages: AgentLikeMessage[] = [
			{ role: "system", content: "You are Pi." },
			{
				role: "bashExecution",
				command: "ls -la",
				output: "file1.ts",
				exitCode: 0,
				excludeFromContext: true,
				timestamp: 100,
			},
			{
				role: "bashExecution",
				command: "npm test",
				output: "3 passed",
				exitCode: 0,
				timestamp: 101,
			},
			{
				role: "custom",
				customType: "note",
				content: "Custom context note",
				display: true,
				timestamp: 102,
			},
			{
				role: "branchSummary",
				summary: "Branch explored option A",
				fromId: "entry-1",
				timestamp: 103,
			},
			{
				role: "compactionSummary",
				summary: "## Goal\nShip compaction",
				tokensBefore: 50_000,
				timestamp: 104,
			},
		];

		const converted = convertAgentMessagesToLlm(messages);
		assert.equal(converted.length, 4);
		assert.ok(converted.every((m) => m.role === "user"));
		assert.deepEqual(converted[0].content, [
			{ type: "text", text: "Ran `npm test`\n```\n3 passed\n```" },
		]);
		assert.deepEqual(converted[1].content, [{ type: "text", text: "Custom context note" }]);
		assert.deepEqual(converted[2].content, [
			{
				type: "text",
				text: "The following is a summary of a branch that this conversation came back from:\n\n<summary>\nBranch explored option A</summary>",
			},
		]);
		assert.deepEqual(converted[3].content, [
			{
				type: "text",
				text: "The conversation history before this point was compacted into the following summary:\n\n<summary>\n## Goal\nShip compaction\n</summary>",
			},
		]);
	});

	it("matches Pi v1.6.1 convertToLlm & bashExecutionToText parity across all variants", () => {
		const arrayContent = [
			{ type: "text", text: "Custom array part" },
			{ type: "image", data: "base64data", mimeType: "image/png" },
		];
		const messages: AgentLikeMessage[] = [
			{
				role: "bashExecution",
				command: "echo hi",
				output: "hi",
				exitCode: 0,
				timestamp: 1,
			},
			{
				role: "bashExecution",
				command: "true",
				output: "",
				exitCode: 0,
				timestamp: 2,
			},
			{
				role: "bashExecution",
				command: "false",
				output: "",
				exitCode: 1,
				timestamp: 3,
			},
			{
				role: "bashExecution",
				command: "sleep 10",
				output: "partial",
				exitCode: 130,
				cancelled: true,
				timestamp: 4,
			},
			{
				role: "bashExecution",
				command: "cat big.log",
				output: "head...",
				exitCode: 0,
				truncated: true,
				fullOutputPath: "/tmp/pi-bash-123.log",
				timestamp: 5,
			},
			{
				role: "bashExecution",
				command: "cat big.log",
				output: "head...",
				exitCode: 0,
				truncated: true,
				fullOutputError: "ENOSPC: no space left on device",
				timestamp: 6,
			},
			{
				role: "bashExecution",
				command: "cat big.log",
				output: "head...",
				exitCode: 0,
				truncated: true,
				timestamp: 7,
			},
			{
				role: "custom",
				customType: "str-note",
				content: "String custom note",
				display: true,
				timestamp: 8,
			},
			{
				role: "custom",
				customType: "arr-note",
				content: arrayContent,
				display: true,
				timestamp: 9,
			},
			{
				role: "branchSummary",
				summary: "Investigated auth bug",
				fromId: "leaf-1",
				timestamp: 10,
			},
			{
				role: "compactionSummary",
				summary: "## Goal\nFinish migration",
				tokensBefore: 12_000,
				timestamp: 11,
			},
		];

		const converted = convertAgentMessagesToLlm(messages);
		assert.equal(converted.length, 11);

		assert.deepEqual(converted[0], {
			role: "user",
			content: [{ type: "text", text: "Ran `echo hi`\n```\nhi\n```" }],
			timestamp: 1,
		});
		assert.deepEqual(converted[1], {
			role: "user",
			content: [{ type: "text", text: "Ran `true`\n(no output)" }],
			timestamp: 2,
		});
		assert.deepEqual(converted[2], {
			role: "user",
			content: [{ type: "text", text: "Ran `false`\n(no output)\n\nCommand exited with code 1" }],
			timestamp: 3,
		});
		assert.deepEqual(converted[3], {
			role: "user",
			content: [{ type: "text", text: "Ran `sleep 10`\n```\npartial\n```\n\n(command cancelled)" }],
			timestamp: 4,
		});
		assert.deepEqual(converted[4], {
			role: "user",
			content: [
				{
					type: "text",
					text: "Ran `cat big.log`\n```\nhead...\n```\n\n[Output truncated. Full output: /tmp/pi-bash-123.log]",
				},
			],
			timestamp: 5,
		});
		assert.deepEqual(converted[5], {
			role: "user",
			content: [
				{
					type: "text",
					text: "Ran `cat big.log`\n```\nhead...\n```\n\n[Output truncated. Could not save the full output: ENOSPC: no space left on device]",
				},
			],
			timestamp: 6,
		});
		assert.deepEqual(converted[6], {
			role: "user",
			content: [
				{
					type: "text",
					text: "Ran `cat big.log`\n```\nhead...\n```\n\n[Output truncated]",
				},
			],
			timestamp: 7,
		});
		assert.deepEqual(converted[7], {
			role: "user",
			content: [{ type: "text", text: "String custom note" }],
			timestamp: 8,
		});
		assert.deepEqual(converted[8], {
			role: "user",
			content: arrayContent,
			timestamp: 9,
		});
		assert.deepEqual(converted[9], {
			role: "user",
			content: [
				{
					type: "text",
					text: "The following is a summary of a branch that this conversation came back from:\n\n<summary>\nInvestigated auth bug</summary>",
				},
			],
			timestamp: 10,
		});
		assert.deepEqual(converted[10], {
			role: "user",
			content: [
				{
					type: "text",
					text: "The conversation history before this point was compacted into the following summary:\n\n<summary>\n## Goal\nFinish migration\n</summary>",
				},
			],
			timestamp: 11,
		});
	});

	it("preserves valid user/assistant/toolResult prefix faithfully for cache hits", () => {
		const u1 = userMsg("Read src/types.ts", 1);
		const a1: AssistantLikeMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Let me read the file." },
				{ type: "text", text: "Reading src/types.ts." },
				{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "src/types.ts" } },
			],
			timestamp: 2,
		};
		const tr1 = toolResultMsg("call-1", "read", "export interface Foo {}", 3);
		const a2 = assistantTextMsg("Done reading.", { timestamp: 4 });

		const converted = convertAgentMessagesToLlm([u1, a1, tr1, a2]);
		assert.equal(converted.length, 4);
		// Same references preserved untouched
		assert.equal(converted[0], u1);
		assert.equal(converted[1], a1);
		assert.equal(converted[2], tr1);
		assert.equal(converted[3], a2);
	});

	it("strips incomplete trailing toolCalls and drops orphan toolResults", () => {
		const messages: AgentLikeMessage[] = [
			// Leading orphan toolResult -> must be dropped
			toolResultMsg("orphan-0", "read", "stray output", 1),
			userMsg("Start task", 2),
			// Assistant with 2 tool calls, only 1 has a matching toolResult (+ 1 stray orphan)
			{
				role: "assistant",
				content: [
					{ type: "text", text: "Calling two tools" },
					{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } },
					{ type: "toolCall", id: "call-2", name: "read", arguments: { path: "b.ts" } },
				],
				timestamp: 3,
			},
			toolResultMsg("call-1", "read", "contents of a.ts", 4),
			toolResultMsg("unknown-id", "read", "bogus result", 5),
			// Trailing assistant with ONLY an unmatched toolCall -> entire assistant dropped
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "Trying one more tool" },
					{ type: "toolCall", id: "call-3", name: "edit", arguments: { path: "c.ts" } },
				],
				timestamp: 6,
			},
		];

		const converted = convertAgentMessagesToLlm(messages);
		assert.equal(converted.length, 3);
		assert.equal(converted[0].role, "user");
		assert.equal(converted[1].role, "assistant");
		assert.equal(converted[2].role, "toolResult");

		const assistantParts = (converted[1] as AssistantLikeMessage).content;
		assert.equal(assistantParts.length, 2);
		assert.equal(assistantParts[0].type, "text");
		assert.equal(assistantParts[1].type, "toolCall");
		assert.equal((assistantParts[1] as { id: string }).id, "call-1");
		assert.equal((converted[2] as ToolResultLikeMessage).toolCallId, "call-1");
	});

	it("drops assistant messages containing only thinking parts or blank text", () => {
		const u1 = userMsg("Explain the bug", 1);
		const thinkingOnly: AssistantLikeMessage = {
			role: "assistant",
			content: [{ type: "thinking", thinking: "Internal reasoning without visible output" }],
			timestamp: 2,
		};
		const thinkingAndWhitespace: AssistantLikeMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Still thinking" },
				{ type: "text", text: "   \n\t  " },
			],
			timestamp: 3,
		};
		const validAssistant: AssistantLikeMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Reasoned answer" },
				{ type: "text", text: "Here is the root cause." },
			],
			timestamp: 4,
		};

		const converted = convertAgentMessagesToLlm([
			u1,
			thinkingOnly,
			thinkingAndWhitespace,
			validAssistant,
		]);
		assert.equal(converted.length, 2);
		assert.equal(converted[0], u1);
		assert.equal(converted[1], validAssistant);
	});
});

// ============================================================================
// preTrimLargeToolResults
// ============================================================================

describe("preTrimLargeToolResults", () => {
	it("returns original array with trimmedCount 0 when under budget or contextWindow <= 0", () => {
		const msgs: LlmLikeMessage[] = [
			userMsg("hello"),
			toolResultMsg("c1", "read", "x".repeat(5000)),
		];

		const underBudget = preTrimLargeToolResults(msgs, 50_000, 4_000, 1_000, "sys");
		assert.equal(underBudget.trimmedCount, 0);
		assert.equal(underBudget.messages, msgs);

		const invalidWindow = preTrimLargeToolResults(msgs, 0, 0, 100);
		assert.equal(invalidWindow.trimmedCount, 0);
		assert.equal(invalidWindow.messages, msgs);
	});

	it("trims oversized toolResults from newest to oldest until fitting budget", () => {
		const oldLarge = toolResultMsg("c1", "read", "A".repeat(4_000), 1);
		const small = toolResultMsg("c2", "read", "tiny", 2);
		const newLarge = toolResultMsg("c3", "read", "B".repeat(4_000), 3);

		const msgs: LlmLikeMessage[] = [
			userMsg("start", 0),
			oldLarge,
			small,
			newLarge,
		];

		// Total ~ 2020 tokens. Reserve 500, window 1800 -> budget = 1300 tokens.
		// Trimming only newLarge (~1000 tokens saved) brings total to ~1035 <= 1300,
		// so oldLarge (earlier cached prefix) should remain untouched!
		const result = preTrimLargeToolResults(msgs, 1_800, 500, 1_000);
		assert.equal(result.trimmedCount, 1);
		assert.notEqual(result.messages, msgs);

		// Oldest large result kept intact for prompt cache
		assert.equal(result.messages[1], oldLarge);
		// Small result untouched
		assert.equal(result.messages[2], small);
		// Newest large result replaced with placeholder
		const replaced = result.messages[3] as ToolResultLikeMessage;
		assert.equal(replaced.role, "toolResult");
		assert.equal(replaced.toolCallId, "c3");
		assert.deepEqual(replaced.content, [
			{
				type: "text",
				text: "[Tool output omitted during compaction to fit context window]",
			},
		]);
		// Original array not mutated
		assert.equal(((msgs[3] as ToolResultLikeMessage).content[0] as { text: string }).text, "B".repeat(4_000));
	});

	it("accounts for tools + instructionText overhead tokens and never replaces a short toolResult with a longer placeholder", () => {
		const shortResult = toolResultMsg("c1", "read", "ok", 1);
		const equalPlaceholderResult = toolResultMsg(
			"c2",
			"read",
			"x".repeat("[Tool output omitted during compaction to fit context window]".length),
			2,
		);
		const largeResult = toolResultMsg("c3", "read", "D".repeat(1_600), 3);

		const msgs: LlmLikeMessage[] = [
			userMsg("inspect", 0),
			shortResult,
			equalPlaceholderResult,
			largeResult,
		];

		// Messages alone are ~430 tokens, so with window=1000 reserve=200 (budget=800), no trimming happens without overhead.
		const withoutOverhead = preTrimLargeToolResults(msgs, 1_000, 200, 10, "sys");
		assert.equal(withoutOverhead.trimmedCount, 0);

		// Adding large tools + instructionText overhead pushes total over 800-token budget.
		const largeTools: ToolLike[] = [
			{
				name: "complex_tool",
				description: "T".repeat(1_200),
				parameters: { type: "object", properties: { payload: { type: "string" } } },
			},
		];
		const instructionText = "I".repeat(1_200);
		const overheadTokens = estimateRequestOverheadTokens(largeTools, instructionText);
		assert.ok(overheadTokens >= 600);

		// Both numeric extraOverheadTokens and options object { tools, instructionText } trigger trimming.
		const withNumericOverhead = preTrimLargeToolResults(
			msgs,
			1_000,
			200,
			0,
			"sys",
			overheadTokens,
		);
		assert.equal(withNumericOverhead.trimmedCount, 1);
		// Short and equal-to-placeholder tool results must NOT be replaced (no negative savings).
		assert.equal(withNumericOverhead.messages[1], shortResult);
		assert.equal(withNumericOverhead.messages[2], equalPlaceholderResult);
		// Large tool result IS replaced.
		assert.equal(
			((withNumericOverhead.messages[3] as ToolResultLikeMessage).content[0] as { text: string }).text,
			"[Tool output omitted during compaction to fit context window]",
		);

		const withOptionsOverhead = preTrimLargeToolResults(msgs, 1_000, 200, 0, "sys", {
			tools: largeTools,
			instructionText,
		});
		assert.equal(withOptionsOverhead.trimmedCount, 1);
		assert.equal(withOptionsOverhead.messages[1], shortResult);
		assert.equal(withOptionsOverhead.messages[2], equalPlaceholderResult);
	});
});

// ============================================================================
// dropOldestMessageGroup
// ============================================================================

describe("dropOldestMessageGroup", () => {
	it("returns null for empty or single-element arrays", () => {
		assert.equal(dropOldestMessageGroup([]), null);
		assert.equal(dropOldestMessageGroup([userMsg("only")]), null);
	});

	it("drops an assistant toolCall message together with its matching toolResults", () => {
		const a1: AssistantLikeMessage = {
			role: "assistant",
			content: [
				{ type: "toolCall", id: "c1", name: "read", arguments: {} },
				{ type: "toolCall", id: "c2", name: "read", arguments: {} },
			],
			timestamp: 1,
		};
		const tr1 = toolResultMsg("c1", "read", "r1", 2);
		const tr2 = toolResultMsg("c2", "read", "r2", 3);
		const u2 = userMsg("next question", 4);

		const dropped = dropOldestMessageGroup([a1, tr1, tr2, u2]);
		assert.ok(dropped !== null);
		assert.equal(dropped.length, 1);
		assert.equal(dropped[0], u2);
	});

	it("drops leading orphan toolResults and returns null if nothing remains", () => {
		const a1: AssistantLikeMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }],
			timestamp: 1,
		};
		const tr1 = toolResultMsg("c1", "read", "r1", 2);
		assert.equal(dropOldestMessageGroup([a1, tr1]), null);

		const u1 = userMsg("first", 1);
		const orphan = toolResultMsg("stray", "read", "r", 2);
		const u2 = userMsg("second", 3);
		const dropped = dropOldestMessageGroup([u1, orphan, u2]);
		assert.ok(dropped !== null);
		assert.equal(dropped.length, 1);
		assert.equal(dropped[0], u2);
	});

	it("skips assistant messages after dropping user1 so returned array starts with user2, and returns null if no user remains", () => {
		const u1 = userMsg("first question", 1);
		const a1 = assistantTextMsg("first answer", { timestamp: 2 });
		const u2 = userMsg("second question", 3);
		const a2 = assistantTextMsg("second answer", { timestamp: 4 });

		const dropped1 = dropOldestMessageGroup([u1, a1, u2, a2]);
		assert.ok(dropped1 !== null);
		assert.equal(dropped1.length, 2);
		assert.equal(dropped1[0], u2);
		assert.equal(dropped1[0].role, "user");
		assert.equal(dropped1[1], a2);

		// Also skips assistant(toolCall) + toolResult between u1 and u2
		const aTool: AssistantLikeMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }],
			timestamp: 2,
		};
		const tr1 = toolResultMsg("c1", "read", "data", 3);
		const dropped2 = dropOldestMessageGroup([u1, aTool, tr1, a1, u2]);
		assert.ok(dropped2 !== null);
		assert.equal(dropped2.length, 1);
		assert.equal(dropped2[0], u2);

		// Returns null when no subsequent user message remains
		assert.equal(dropOldestMessageGroup([u1, a1]), null);
		assert.equal(dropOldestMessageGroup([u1, aTool, tr1]), null);
	});
});

// ============================================================================
// serializeMessagesForFallback & extractAssistantText
// ============================================================================

describe("serializeMessagesForFallback", () => {
	it("formats transcript, omits thinking blocks, and truncates long tool results", () => {
		const messages: AgentLikeMessage[] = [
			{ role: "system", content: "ignored system prompt" },
			userMsg("Fix the bug in src/app.ts"),
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "SECRET_INTERNAL_THINKING" },
					{ type: "text", text: "Let me inspect src/app.ts." },
					{ type: "toolCall", id: "c1", name: "read", arguments: { path: "src/app.ts" } },
				],
				timestamp: 2,
			},
			toolResultMsg("c1", "read", "Z".repeat(50), 3),
		];

		const transcript = serializeMessagesForFallback(messages, 20);
		assert.ok(!transcript.includes("ignored system prompt"));
		assert.ok(!transcript.includes("SECRET_INTERNAL_THINKING"));
		assert.ok(transcript.includes("[User]: Fix the bug in src/app.ts"));
		assert.ok(transcript.includes("[Assistant]: Let me inspect src/app.ts."));
		assert.ok(transcript.includes('[Assistant tool calls]: read({"path":"src/app.ts"})'));
		assert.ok(transcript.includes(`[Tool result (read)]: ${"Z".repeat(20)}`));
		assert.match(transcript, /truncated 30 chars/);
	});

	it("truncates massive user/assistant messages (keeping head and tail) and caps massive toolCall arguments", () => {
		const hugeUser = `START_GOAL: Build feature\n${"U".repeat(15_000)}\nEND_CONSTRAINT: Do not touch src/types.ts`;
		const hugeAssistant = `ASSISTANT_HEAD\n${"A".repeat(15_000)}\nASSISTANT_TAIL`;
		const hugeArgs = { content: "X".repeat(5_000), path: "src/huge.ts" };

		const messages: AgentLikeMessage[] = [
			userMsg(hugeUser, 1),
			{
				role: "assistant",
				content: [
					{ type: "text", text: hugeAssistant },
					{ type: "toolCall", id: "c1", name: "write", arguments: hugeArgs },
				],
				timestamp: 2,
			},
		];

		const transcript = serializeMessagesForFallback(messages);
		// User message preserves both head and tail constraint and is bounded
		assert.ok(transcript.includes("START_GOAL: Build feature"));
		assert.ok(transcript.includes("END_CONSTRAINT: Do not touch src/types.ts"));
		assert.match(transcript, /\.\.\.\[truncated \d+ chars\]/);

		// Assistant text preserves both head and tail
		assert.ok(transcript.includes("ASSISTANT_HEAD"));
		assert.ok(transcript.includes("ASSISTANT_TAIL"));

		// toolCall arguments are capped well below 5,000 chars
		assert.ok(transcript.includes("[Assistant tool calls]: write("));
		assert.ok(!transcript.includes("X".repeat(2_000)));
		assert.ok(transcript.length < 18_000);
	});

	it("enforces maxTotalChars budget cleanly on extreme transcripts", () => {
		const messages: AgentLikeMessage[] = [
			userMsg("INITIAL_GOAL: Ship hardened summarizer", 1),
		];
		for (let i = 1; i <= 40; i++) {
			messages.push(userMsg(`Middle turn ${i}: ${"M".repeat(400)}`, i * 2));
			messages.push(assistantTextMsg(`Reply ${i}: ${"R".repeat(400)}`, { timestamp: i * 2 + 1 }));
		}
		messages.push(userMsg("LATEST_STATUS: Final failing test at line 42", 200));

		const maxTotalChars = 2_000;
		const bounded = serializeMessagesForFallback(messages, 2_000, maxTotalChars);
		assert.ok(
			bounded.length <= maxTotalChars,
			`Expected length <= ${maxTotalChars}, got ${bounded.length}`,
		);
		assert.ok(bounded.includes("INITIAL_GOAL: Ship hardened summarizer"));
		assert.ok(bounded.includes("LATEST_STATUS: Final failing test at line 42"));
		assert.match(bounded, /omitted to fit context window/);

		// Even a single oversized message respects a tight maxTotalChars budget
		const singleBounded = serializeMessagesForFallback([userMsg("S".repeat(5_000))], 2_000, 300);
		assert.ok(singleBounded.length <= 300);
	});

	it("preserves fullOutputError on truncated bashExecution without fullOutputPath", () => {
		const messages: AgentLikeMessage[] = [
			{
				role: "bashExecution",
				command: "cat huge.bin",
				output: "X".repeat(100),
				exitCode: 1,
				truncated: true,
				fullOutputError: "EACCES: permission denied",
				timestamp: 1,
			},
		];

		const transcript = serializeMessagesForFallback(messages, 20);
		assert.ok(transcript.includes("[User]: Ran `cat huge.bin`"));
		assert.ok(transcript.includes(`\`\`\`\n${"X".repeat(20)}\n...[truncated 80 chars]\n\`\`\``));
		assert.ok(transcript.includes("Command exited with code 1"));
		assert.ok(
			transcript.includes(
				"[Output truncated. Could not save the full output: EACCES: permission denied]",
			),
		);
	});
});

describe("extractAssistantText", () => {
	it("joins text parts with newlines and ignores non-text parts", () => {
		const msg: AssistantLikeMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "ignored" },
				{ type: "text", text: "  First line" },
				{ type: "toolCall", id: "c1", name: "read", arguments: {} },
				{ type: "text", text: "Second line  " },
			],
			timestamp: 1,
		};
		assert.equal(extractAssistantText(msg), "First line\nSecond line");
	});
});

// ============================================================================
// summarizeForCompaction Orchestrator
// ============================================================================

describe("summarizeForCompaction", () => {
	it("preserves systemPrompt, tools, sessionId, omits toolChoice for cache compatibility, and leaves cacheRetention undefined on same-prefix path", async () => {
		const capturedRequests: SummaryModelRequest[] = [];
		const activeMessages: AgentLikeMessage[] = [
			userMsg("Implement feature X", 1),
			assistantTextMsg("Working on feature X", { timestamp: 2 }),
		];

		const result = await summarizeForCompaction({
			model: BASE_MODEL,
			systemPrompt: "You are Pi coding agent.",
			tools: BASE_TOOLS,
			activeMessages,
			messagesToSummarize: activeMessages,
			sessionId: "sess-123",
			thinkingLevel: "medium",
			config: makeConfig(),
			runModel: async (req) => {
				capturedRequests.push(req);
				return assistantTextMsg("## Goal\nImplement feature X", {
					usage: {
						input: 1200,
						output: 150,
						cacheRead: 1000,
						cacheWrite: 0,
						totalTokens: 1350,
					},
				});
			},
		});

		assert.equal(capturedRequests.length, 1);
		const req = capturedRequests[0];
		assert.equal(req.systemPrompt, "You are Pi coding agent.");
		assert.equal(req.tools, BASE_TOOLS);
		assert.equal(req.sessionId, "sess-123");
		assert.equal(req.toolChoice, undefined);
		assert.equal("toolChoice" in req, false);
		assert.equal(req.cacheRetention, undefined);
		assert.equal(req.reasoning, "medium");
		assert.equal(req.messages.length, 3);
		assert.equal(req.messages[2].role, "user");
		assert.ok(String(req.messages[2].content).includes("## Goal"));

		assert.equal(result.strategy, "same_prefix_cache_friendly");
		assert.equal(result.summary, "## Goal\nImplement feature X");
		assert.equal(result.preTrimmedToolResults, 0);
		assert.equal(result.droppedOldestGroups, 0);
		assert.equal(result.cacheReadTokens, 1000);
		assert.equal(result.usage?.totalTokens, 1350);
	});

	it("pre-trims oversized toolResults when approaching context window", async () => {
		const capturedRequests: SummaryModelRequest[] = [];
		const smallModel: ModelLike = {
			provider: "openai",
			id: "gpt-small",
			contextWindow: 1_500,
		};

		const activeMessages: AgentLikeMessage[] = [
			userMsg("Inspect huge log", 1),
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "app.log" } }],
				timestamp: 2,
			},
			toolResultMsg("c1", "read", "L".repeat(8_000), 3),
		];

		const result = await summarizeForCompaction({
			model: smallModel,
			systemPrompt: "sys",
			tools: BASE_TOOLS,
			activeMessages,
			messagesToSummarize: activeMessages,
			config: makeConfig({
				summaryOutputReserveTokens: 300,
				preTrimToolResultMaxChars: 500,
			}),
			runModel: async (req) => {
				capturedRequests.push(req);
				return assistantTextMsg("## Goal\nInspect huge log");
			},
		});

		assert.equal(result.strategy, "same_prefix_cache_friendly");
		assert.equal(result.preTrimmedToolResults, 1);
		assert.equal(capturedRequests.length, 1);
		const sentToolResult = capturedRequests[0].messages[2] as ToolResultLikeMessage;
		assert.equal(
			(sentToolResult.content[0] as { text: string }).text,
			"[Tool output omitted during compaction to fit context window]",
		);
	});

	it("omits toolChoice on initial same-prefix attempt and retries with toolChoice: none only if model emits toolUse", async () => {
		const activeMessages: AgentLikeMessage[] = [userMsg("Summarize this", 1)];

		// 1. Initial attempt omits toolChoice even when tools are declared (preserves Gemini/Bedrock/Anthropic cache)
		const happyReqs: SummaryModelRequest[] = [];
		const happyRes = await summarizeForCompaction({
			model: BASE_MODEL,
			systemPrompt: "sys",
			tools: BASE_TOOLS,
			activeMessages,
			messagesToSummarize: activeMessages,
			config: makeConfig({ cacheFriendlyPrefix: true }),
			runModel: async (req) => {
				happyReqs.push(req);
				return assistantTextMsg("## Goal\nCache hit summary");
			},
		});
		assert.equal(happyRes.strategy, "same_prefix_cache_friendly");
		assert.equal(happyReqs.length, 1);
		assert.equal(happyReqs[0].toolChoice, undefined);
		assert.equal("toolChoice" in happyReqs[0], false);

		// 2. If model disobeys prompt and returns toolUse, retry once with toolChoice: "none"
		const retryReqs: SummaryModelRequest[] = [];
		const retryRes = await summarizeForCompaction({
			model: BASE_MODEL,
			systemPrompt: "sys",
			tools: BASE_TOOLS,
			activeMessages,
			messagesToSummarize: activeMessages,
			config: makeConfig({ cacheFriendlyPrefix: true }),
			runModel: async (req) => {
				retryReqs.push(req);
				if (retryReqs.length === 1) {
					return {
						role: "assistant",
						content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "a.ts" } }],
						stopReason: "toolUse",
						timestamp: Date.now(),
					};
				}
				return assistantTextMsg("## Goal\nRetried with toolChoice none");
			},
		});
		assert.equal(retryRes.strategy, "same_prefix_cache_friendly");
		assert.equal(retryReqs.length, 2);
		assert.equal("toolChoice" in retryReqs[0], false);
		assert.equal(retryReqs[1].toolChoice, "none");

		// 3. If model still returns toolUse after toolChoice: none, fall back to tool-less serialized_fallback
		const fallbackReqs: SummaryModelRequest[] = [];
		const fallbackRes = await summarizeForCompaction({
			model: BASE_MODEL,
			systemPrompt: "sys",
			tools: BASE_TOOLS,
			activeMessages,
			messagesToSummarize: activeMessages,
			config: makeConfig({ cacheFriendlyPrefix: true, fallbackToSerializedTranscript: true }),
			runModel: async (req) => {
				fallbackReqs.push(req);
				if (fallbackReqs.length <= 2) {
					return {
						role: "assistant",
						content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "a.ts" } }],
						stopReason: "toolUse",
						timestamp: Date.now(),
					};
				}
				return assistantTextMsg("## Goal\nFallback after persistent toolUse");
			},
		});
		assert.equal(fallbackRes.strategy, "serialized_fallback");
		assert.equal(fallbackReqs.length, 3);
		assert.equal("toolChoice" in fallbackReqs[0], false);
		assert.equal(fallbackReqs[1].toolChoice, "none");
		assert.equal(fallbackReqs[2].tools, undefined);
		assert.equal("toolChoice" in fallbackReqs[2], false);
	});

	it("retries on context overflow by dropping oldest message groups when fallbackToSerializedTranscript is false, always starting with user", async () => {
		const attempts: LlmLikeMessage[][] = [];

		const activeMessages: AgentLikeMessage[] = [
			userMsg("Turn 1 request", 1),
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "a.ts" } }],
				timestamp: 2,
			},
			toolResultMsg("tc-1", "read", "contents of a.ts", 3),
			userMsg("Turn 2 request", 4),
			assistantTextMsg("Turn 2 response", { timestamp: 5 }),
			userMsg("Turn 3 request", 6),
			assistantTextMsg("Turn 3 response", { timestamp: 7 }),
		];

		let callCount = 0;
		const result = await summarizeForCompaction({
			model: BASE_MODEL,
			systemPrompt: "sys",
			tools: BASE_TOOLS,
			activeMessages,
			messagesToSummarize: activeMessages,
			config: makeConfig({
				maxOverflowDropRetries: 3,
				fallbackToSerializedTranscript: false,
			}),
			runModel: async (req) => {
				attempts.push(req.messages);
				callCount++;
				// Verify every attempt starts with role === "user" (never assistant or toolResult)
				assert.equal(req.messages[0].role, "user");

				if (callCount <= 2) {
					return {
						role: "assistant",
						content: [],
						stopReason: "error",
						errorMessage: "context_length_exceeded: prompt is too long",
						timestamp: Date.now(),
					};
				}
				return assistantTextMsg("## Goal\nRecovered after dropping oldest groups");
			},
		});

		assert.equal(callCount, 3);
		assert.equal(result.strategy, "same_prefix_cache_friendly");
		assert.equal(result.droppedOldestGroups, 2);

		// Attempt 1: all 7 active + 1 instruction = 8
		assert.equal(attempts[0].length, 8);
		assert.equal(attempts[0][0].content, "Turn 1 request");
		// Attempt 2: dropped user1 + assistant(tc-1) + toolResult(tc-1) -> starts with user2
		assert.equal(attempts[1].length, 5);
		assert.equal(attempts[1][0].role, "user");
		assert.equal(attempts[1][0].content, "Turn 2 request");
		// Attempt 3: dropped user2 + assistant2 -> starts with user3
		assert.equal(attempts[2].length, 3);
		assert.equal(attempts[2][0].role, "user");
		assert.equal(attempts[2][0].content, "Turn 3 request");
	});

	it("switches cleanly to serialized_fallback covering full messagesToSummarize on same-prefix overflow when fallbackToSerializedTranscript is true", async () => {
		const requests: SummaryModelRequest[] = [];

		const activeMessages: AgentLikeMessage[] = [
			userMsg("Turn 1 critical requirement: preserve invariant X", 1),
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "a.ts" } }],
				timestamp: 2,
			},
			toolResultMsg("tc-1", "read", "important test failure in a.ts", 3),
			userMsg("Turn 2 follow-up", 4),
			assistantTextMsg("Turn 2 reply", { timestamp: 5 }),
		];

		let callCount = 0;
		const result = await summarizeForCompaction({
			model: { ...BASE_MODEL, contextWindow: 8_000 },
			systemPrompt: "sys",
			tools: BASE_TOOLS,
			activeMessages,
			messagesToSummarize: activeMessages,
			config: makeConfig({
				maxOverflowDropRetries: 3,
				fallbackToSerializedTranscript: true,
				summaryOutputReserveTokens: 2_000,
			}),
			runModel: async (req) => {
				requests.push(req);
				callCount++;
				if (callCount === 1) {
					return {
						role: "assistant",
						content: [],
						stopReason: "error",
						errorMessage: "context_length_exceeded: prompt is too long",
						timestamp: Date.now(),
					};
				}
				return assistantTextMsg("## Goal\nFull summary including Turn 1");
			},
		});

		assert.equal(callCount, 2);
		assert.equal(result.strategy, "serialized_fallback");
		assert.equal(result.droppedOldestGroups, 0);
		assert.equal(result.summary, "## Goal\nFull summary including Turn 1");

		// Fallback request omits toolChoice and covers full messagesToSummarize (including Turn 1)
		const fallbackReq = requests[1];
		assert.equal(fallbackReq.tools, undefined);
		assert.equal(fallbackReq.toolChoice, undefined);
		const fallbackText = String(fallbackReq.messages[0].content);
		assert.ok(fallbackText.includes("Turn 1 critical requirement: preserve invariant X"));
		assert.ok(fallbackText.includes("important test failure in a.ts"));
		assert.ok(fallbackText.includes("Turn 2 follow-up"));
	});

	it("rejects stopReason: length and empty summaries", async () => {
		const activeMessages: AgentLikeMessage[] = [userMsg("Hello")];

		// Truncated summary with fallback disabled -> rejects
		await assert.rejects(
			() =>
				summarizeForCompaction({
					model: BASE_MODEL,
					activeMessages,
					messagesToSummarize: activeMessages,
					config: makeConfig({ fallbackToSerializedTranscript: false }),
					runModel: async () =>
						assistantTextMsg("## Goal\nTruncated...", { stopReason: "length" }),
				}),
			/truncated|length/i,
		);

		// Empty summary with fallback disabled -> rejects
		await assert.rejects(
			() =>
				summarizeForCompaction({
					model: BASE_MODEL,
					activeMessages,
					messagesToSummarize: activeMessages,
					config: makeConfig({ fallbackToSerializedTranscript: false }),
					runModel: async () => assistantTextMsg("   ", { stopReason: "stop" }),
				}),
			/empty/i,
		);

		// Truncated summary even on fallback -> rejects (never persists incomplete summary)
		await assert.rejects(
			() =>
				summarizeForCompaction({
					model: BASE_MODEL,
					activeMessages,
					messagesToSummarize: activeMessages,
					config: makeConfig({ fallbackToSerializedTranscript: true }),
					runModel: async () =>
						assistantTextMsg("## Goal\nStill truncated", { stopReason: "length" }),
				}),
			/truncated|length/i,
		);
	});

	it("keeps the original merge instructions and reasoning on direct or unrelated fallback", async () => {
		const previousSummary = "## Key Decisions\nKeep wire format v1 until the importer is migrated.\n" +
			"## Progress\n### Done\n- Verified the rollback path in src/import.ts.";
		const messages = [userMsg("Importer migration deferred; fix the parser first.")];
		for (const mode of ["direct", "rejected", "no-usage", "zero-reasoning"]) {
			const calls: SummaryModelRequest[] = [];
			const summary = "## Goal\n" + "Milestone details. ".repeat(700) + "\n## Critical Context\nKeep v1.";
			const result = await summarizeForCompaction({
				model: BASE_MODEL, activeMessages: messages, messagesToSummarize: messages,
				previousSummary, thinkingLevel: "high", customInstructions: "Check parser compatibility.",
				config: makeConfig({ cacheFriendlyPrefix: mode !== "direct" }),
				runModel: async req => {
					calls.push(req);
					if (mode === "direct" || calls.length === 2) return assistantTextMsg(summary);
					if (mode === "rejected") return assistantTextMsg("", {
						stopReason: "error", errorMessage: "Provider rejected tool_choice: none with tools array",
					});
					const usage = mode === "zero-reasoning" ? {
						input: 5000, output: 4000, totalTokens: 9000, cacheRead: 0, cacheWrite: 0, reasoning: 0,
					} : undefined;
					return assistantTextMsg("", { stopReason: "length", usage });
				},
			});
			assert.equal(result.strategy, "serialized_fallback");
			assert.equal(result.summary, summary);
			assert.equal(calls.length, mode === "direct" ? 1 : 2);
			for (const req of calls) {
				assert.equal(req.reasoning, "high");
				const prompt = String(req.messages.at(-1)!.content);
				assert.ok(prompt.includes(previousSummary));
				assert.ok(prompt.includes("Check parser compatibility."));
				assert.ok(prompt.includes("All completed milestones"));
				assert.doesNotMatch(prompt, /at most \d+ tokens/);
			}
		}
	});

	it("respects AbortSignal and never falls back on abort", async () => {
		const activeMessages: AgentLikeMessage[] = [userMsg("Hello")];

		// 1. Pre-aborted signal -> never calls runModel
		const preAborted = new AbortController();
		preAborted.abort();
		let calls = 0;
		await assert.rejects(
			() =>
				summarizeForCompaction({
					model: BASE_MODEL,
					activeMessages,
					messagesToSummarize: activeMessages,
					config: makeConfig({ fallbackToSerializedTranscript: true }),
					signal: preAborted.signal,
					runModel: async () => {
						calls++;
						return assistantTextMsg("should not run");
					},
				}),
			(err: unknown) => err instanceof Error && err.name === "AbortError",
		);
		assert.equal(calls, 0);

		// 2. stopReason: "aborted" -> throws AbortError immediately without fallback
		let abortedCalls = 0;
		await assert.rejects(
			() =>
				summarizeForCompaction({
					model: BASE_MODEL,
					activeMessages,
					messagesToSummarize: activeMessages,
					config: makeConfig({ fallbackToSerializedTranscript: true }),
					runModel: async () => {
						abortedCalls++;
						return {
							role: "assistant",
							content: [],
							stopReason: "aborted",
							timestamp: Date.now(),
						};
					},
				}),
			(err: unknown) => err instanceof Error && err.name === "AbortError",
		);
		assert.equal(abortedCalls, 1);

		// 3. Signal aborts while runModel is executing -> throws AbortError without fallback
		const midController = new AbortController();
		let midCalls = 0;
		await assert.rejects(
			() =>
				summarizeForCompaction({
					model: BASE_MODEL,
					activeMessages,
					messagesToSummarize: activeMessages,
					config: makeConfig({ fallbackToSerializedTranscript: true }),
					signal: midController.signal,
					runModel: async () => {
						midCalls++;
						midController.abort();
						throw new Error("Request cancelled by user");
					},
				}),
			(err: unknown) => err instanceof Error && err.name === "AbortError",
		);
		assert.equal(midCalls, 1);
	});

	it("falls back to serialized_fallback when provider rejects same-prefix request", async () => {
		const requests: SummaryModelRequest[] = [];
		const activeMessages: AgentLikeMessage[] = [
			userMsg("Old message", 1),
			assistantTextMsg("Old reply", { timestamp: 2 }),
			userMsg("Recent message", 3),
		];
		const messagesToSummarize: AgentLikeMessage[] = [
			userMsg("Old message", 1),
			assistantTextMsg("Old reply", { timestamp: 2 }),
		];

		let attempt = 0;
		const result = await summarizeForCompaction({
			model: BASE_MODEL,
			systemPrompt: "Original system prompt",
			tools: BASE_TOOLS,
			activeMessages,
			messagesToSummarize,
			sessionId: "sess-fallback",
			config: makeConfig({ fallbackToSerializedTranscript: true }),
			runModel: async (req) => {
				requests.push(req);
				attempt++;
				if (attempt === 1) {
					return {
						role: "assistant",
						content: [],
						stopReason: "error",
						errorMessage: "Provider rejected tool_choice: none with tools array",
						timestamp: Date.now(),
					};
				}
				return assistantTextMsg("## Goal\nFallback summary succeeded");
			},
		});

		assert.equal(requests.length, 2);
		assert.equal(result.strategy, "serialized_fallback");
		assert.equal(result.summary, "## Goal\nFallback summary succeeded");

		const fallbackReq = requests[1];
		assert.equal(fallbackReq.systemPrompt, SERIALIZED_SYSTEM_PROMPT);
		assert.equal(fallbackReq.tools, undefined);
		assert.equal(fallbackReq.toolChoice, undefined);
		assert.equal(fallbackReq.cacheRetention, "none");
		assert.equal(fallbackReq.messages.length, 1);
		const promptText = String(fallbackReq.messages[0].content);
		assert.ok(promptText.includes("[User]: Old message"));
		assert.ok(promptText.includes("[Assistant]: Old reply"));
		assert.ok(!promptText.includes("Recent message"));
	});

	it("uses UPDATE_SUMMARIZATION_PROMPT with previousSummary and customInstructions in both primary and fallback paths", async () => {
		const primaryRequests: SummaryModelRequest[] = [];
		const messages: AgentLikeMessage[] = [userMsg("Finished step 2")];

		// 1. Primary path
		await summarizeForCompaction({
			model: BASE_MODEL,
			systemPrompt: "sys",
			activeMessages: messages,
			messagesToSummarize: messages,
			previousSummary: "## Goal\nBuild summarizer\n### In Progress\n- Step 2",
			customInstructions: "Highlight exact test file paths.",
			config: makeConfig({ cacheFriendlyPrefix: true }),
			runModel: async (req) => {
				primaryRequests.push(req);
				return assistantTextMsg("## Goal\nUpdated summary");
			},
		});

		const primaryInstruction = String(
			primaryRequests[0].messages[primaryRequests[0].messages.length - 1].content,
		);
		assert.ok(primaryInstruction.includes("<previous-summary>"));
		assert.ok(primaryInstruction.includes("Build summarizer"));
		assert.ok(primaryInstruction.includes(UPDATE_SUMMARIZATION_PROMPT));
		assert.ok(primaryInstruction.includes("Highlight exact test file paths."));

		// 2. Direct serialized fallback path (cacheFriendlyPrefix: false)
		const fallbackRequests: SummaryModelRequest[] = [];
		const fallbackResult = await summarizeForCompaction({
			model: BASE_MODEL,
			systemPrompt: "sys",
			activeMessages: messages,
			messagesToSummarize: [], // falls back to activeMessages when empty
			previousSummary: "## Goal\nBuild summarizer",
			customInstructions: "Keep API names intact.",
			config: makeConfig({ cacheFriendlyPrefix: false }),
			runModel: async (req) => {
				fallbackRequests.push(req);
				return assistantTextMsg("## Goal\nUpdated fallback summary");
			},
		});

		assert.equal(fallbackResult.strategy, "serialized_fallback");
		assert.equal(fallbackRequests.length, 1);
		const fallbackText = String(fallbackRequests[0].messages[0].content);
		assert.ok(fallbackText.includes("<previous-summary>\n## Goal\nBuild summarizer\n</previous-summary>"));
		assert.ok(fallbackText.includes("[User]: Finished step 2"));
		assert.ok(fallbackText.includes(UPDATE_SUMMARIZATION_PROMPT));
		assert.ok(fallbackText.includes("Keep API names intact."));
	});

	it("preserves Pi 1.6.0 leading and mid-conversation system messages verbatim for prompt cache hits", async () => {
		const leadingSystem: AgentLikeMessage = {
			role: "system",
			content: "",
			sections: { preamble: "Original base prompt", tools: "<tools>...</tools>" },
			toolsAdded: BASE_TOOLS,
			timestamp: 1,
		};
		const midDeltaSystem: AgentLikeMessage = {
			role: "system",
			content: "",
			sections: { project_context: "AGENTS.md created mid-session" },
			timestamp: 4,
		};
		const activeMessages: AgentLikeMessage[] = [
			leadingSystem,
			userMsg("Turn 1", 2),
			assistantTextMsg("Reply 1", { timestamp: 3 }),
			midDeltaSystem,
			userMsg("Turn 2", 5),
			assistantTextMsg("Reply 2", { timestamp: 6 }),
		];

		const converted = convertAgentMessagesToLlm(activeMessages, { preserveSystemMessages: true });
		assert.equal(converted[0], leadingSystem);
		assert.equal(converted[3], midDeltaSystem);

		// dropOldestMessageGroup keeps leading system intact while dropping oldest user/assistant group
		const dropped = dropOldestMessageGroup(converted);
		assert.ok(dropped);
		assert.equal(dropped[0], leadingSystem);
		assert.equal(dropped[1].role, "user");
		assert.equal(dropped[1].content, "Turn 2");

		const capturedRequests: SummaryModelRequest[] = [];
		const result = await summarizeForCompaction({
			model: BASE_MODEL,
			systemPrompt: "Merged system prompt with AGENTS.md that would bust cache",
			tools: BASE_TOOLS,
			activeMessages,
			messagesToSummarize: activeMessages,
			sessionId: "sess-cache",
			config: makeConfig(),
			runModel: async (req) => {
				capturedRequests.push(req);
				return assistantTextMsg("## Goal\nCache-preserving summary", {
					usage: {
						input: 200,
						output: 80,
						cacheRead: 50_000,
						cacheWrite: 0,
						totalTokens: 50_280,
					},
				});
			},
		});

		assert.equal(capturedRequests.length, 1);
		const req = capturedRequests[0];
		// Leading system message already carries original prompt + toolsAdded -> omit context.systemPrompt, context.tools, and toolChoice
		assert.equal(req.systemPrompt, undefined);
		assert.equal(req.tools, undefined);
		assert.equal("toolChoice" in req, false);
		assert.equal(req.messages[0], leadingSystem);
		assert.equal(req.messages[3], midDeltaSystem);
		assert.equal(result.cacheReadTokens, 50_000);
	});

	it("correlates HTTP status only when consistent with final error (avoids stale retry statuses)", () => {
		// Direct 429 with no 200 and non-transport message -> 429
		assert.equal(
			extractCorrelatedHttpStatus("Too many requests", { observedHttpStatuses: [429] }),
			429,
		);
		// 429 -> retry -> 200 -> SSE stream error -> must NOT inherit stale 429
		assert.equal(
			extractCorrelatedHttpStatus("SSE stream error", { observedHttpStatuses: [429, 200] }),
			undefined,
		);
		// 429 -> retry -> ECONNRESET -> must NOT inherit stale 429
		assert.equal(
			extractCorrelatedHttpStatus("read ECONNRESET", { observedHttpStatuses: [429] }),
			undefined,
		);
		// Explicit 413 prefix -> 413
		assert.equal(
			extractCorrelatedHttpStatus("413 Payload Too Large", { observedHttpStatuses: [413] }),
			413,
		);
	});

	it("fast-fails 401/403/404, non-retryable 429 quota, 5xx, and HTTP-200 SSE quota without firing serialized_fallback", async () => {
		const activeMessages: AgentLikeMessage[] = [userMsg("Turn 1", 1), assistantTextMsg("Reply 1", { timestamp: 2 })];

		const fastFailCases: Array<{
			label: string;
			errorMessage: string;
			observedHttpStatuses?: number[];
			isRetryable?: boolean;
		}> = [
			{ label: "401 auth", errorMessage: "401 Unauthorized", observedHttpStatuses: [401] },
			{ label: "403 forbidden", errorMessage: "403 Forbidden", observedHttpStatuses: [403] },
			{ label: "404 missing model", errorMessage: "404 model not found", observedHttpStatuses: [404] },
			{
				label: "429 non-retryable Google AI Ultra allowance",
				errorMessage: "429 You've reached your monthly Google AI Ultra allowance in third-party apps.",
				observedHttpStatuses: [429],
				isRetryable: false,
			},
			{
				label: "503 server error",
				errorMessage: "503 Service Unavailable",
				observedHttpStatuses: [503],
			},
			{
				label: "200 SSE quota error",
				errorMessage: "Monthly Google AI Ultra allowance reached (resets in 5h).",
				observedHttpStatuses: [200],
			},
		];

		for (const testCase of fastFailCases) {
			let calls = 0;
			await assert.rejects(
				() =>
					summarizeForCompaction({
						model: BASE_MODEL,
						activeMessages,
						messagesToSummarize: activeMessages,
						config: makeConfig({ fallbackToSerializedTranscript: true }),
						errorClassifiers:
							testCase.isRetryable !== undefined
								? { isRetryableAssistantError: () => testCase.isRetryable! }
								: undefined,
						runModel: async () => {
							calls++;
							return {
								message: {
									role: "assistant",
									content: [],
									stopReason: "error",
									errorMessage: testCase.errorMessage,
									timestamp: Date.now(),
								},
								metadata: testCase.observedHttpStatuses
									? { observedHttpStatuses: testCase.observedHttpStatuses }
									: undefined,
							};
						},
					}),
				new RegExp(testCase.errorMessage.slice(0, 12).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
				`Expected fast-fail for ${testCase.label}`,
			);
			assert.equal(calls, 1, `Expected exactly 1 call (no fallback) for ${testCase.label}`);
		}
	});

	it("allows serialized_fallback on transient TPM 429 and on 413 payload overflow", async () => {
		const activeMessages: AgentLikeMessage[] = [userMsg("Turn 1", 1), assistantTextMsg("Reply 1", { timestamp: 2 })];

		for (const scenario of [
			{
				errorMessage: "429 rate limit exceeded: tokens per minute (TPM)",
				statuses: [429],
				retryable: true,
			},
			{
				errorMessage: "413 Request Entity Too Large",
				statuses: [413],
				retryable: false,
			},
		]) {
			let calls = 0;
			const result = await summarizeForCompaction({
				model: BASE_MODEL,
				activeMessages,
				messagesToSummarize: activeMessages,
				config: makeConfig({ fallbackToSerializedTranscript: true }),
				errorClassifiers: {
					isRetryableAssistantError: () => scenario.retryable,
				},
				runModel: async () => {
					calls++;
					if (calls === 1) {
						return {
							message: {
								role: "assistant",
								content: [],
								stopReason: "error",
								errorMessage: scenario.errorMessage,
								timestamp: Date.now(),
							},
							metadata: { observedHttpStatuses: scenario.statuses },
						};
					}
					return assistantTextMsg("## Goal\nRecovered via fallback");
				},
			});
			assert.equal(calls, 2);
			assert.equal(result.strategy, "serialized_fallback");
		}
	});

	it("delegates to upstream isContextOverflow for length+0 and silent stop overflow, and guards missing usage", async () => {
		const activeMessages: AgentLikeMessage[] = [
			userMsg("Turn 1", 1),
			assistantTextMsg("Reply 1", { timestamp: 2 }),
			userMsg("Turn 2", 3),
			assistantTextMsg("Reply 2", { timestamp: 4 }),
		];

		// Missing usage must not cause upstream classifier to throw
		const seenUsages: Array<unknown> = [];
		const overflowNoUsage = classifyContextOverflow(
			{ role: "assistant", content: [], stopReason: "error", errorMessage: "prompt is too long", timestamp: 1 },
			200_000,
			undefined,
			{
				isContextOverflow: (msg) => {
					seenUsages.push(msg.usage);
					// Access msg.usage.input like upstream pi-ai does
					return msg.usage!.input >= 0 && /prompt is too long/i.test(msg.errorMessage ?? "");
				},
			},
		);
		assert.equal(overflowNoUsage, true);
		assert.ok(seenUsages[0] !== undefined);

		// stopReason: "stop" with silent overflow (input + cacheRead > contextWindow) triggers fallback
		let silentCalls = 0;
		const silentResult = await summarizeForCompaction({
			model: { ...BASE_MODEL, contextWindow: 100_000 },
			activeMessages,
			messagesToSummarize: activeMessages,
			config: makeConfig({ fallbackToSerializedTranscript: true }),
			runModel: async () => {
				silentCalls++;
				if (silentCalls === 1) {
					return assistantTextMsg("## Goal\nPotentially truncated silent overflow", {
						stopReason: "stop",
						usage: {
							input: 90_000,
							output: 120,
							cacheRead: 20_000,
							cacheWrite: 0,
							totalTokens: 110_120,
						},
					});
				}
				return assistantTextMsg("## Goal\nClean fallback summary");
			},
		});
		assert.equal(silentCalls, 2);
		assert.equal(silentResult.strategy, "serialized_fallback");

		// stopReason: "length" with output === 0 and input filling window drops oldest group when fallback disabled
		let lengthCalls = 0;
		const lengthResult = await summarizeForCompaction({
			model: { ...BASE_MODEL, contextWindow: 100_000 },
			activeMessages,
			messagesToSummarize: activeMessages,
			config: makeConfig({ fallbackToSerializedTranscript: false, maxOverflowDropRetries: 2 }),
			runModel: async () => {
				lengthCalls++;
				if (lengthCalls === 1) {
					return assistantTextMsg("", {
						stopReason: "length",
						usage: {
							input: 99_500,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 99_500,
						},
					});
				}
				return assistantTextMsg("## Goal\nRecovered after dropping oldest group");
			},
		});
		assert.equal(lengthCalls, 2);
		assert.equal(lengthResult.droppedOldestGroups, 1);

		// Verify classifyFallbackEligibility returns expected reasons
		assert.equal(
			classifyFallbackEligibility(
				{ role: "assistant", content: [], stopReason: "error", errorMessage: "404 Not Found", timestamp: 1 },
				{ observedHttpStatuses: [404] },
				false,
			).allowFallback,
			false,
		);
	});
});

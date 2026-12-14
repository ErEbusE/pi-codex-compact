import test from "node:test";
import { FOLD_RECORD, RELEASE_RECORD, marker } from "../src/history.ts";
import assert from "node:assert/strict";

import { DEFAULT_CODEX_COMPACT_CONFIG, resolveModelCompactConfig, validateConfig } from "../src/config.ts";
import {
	WINDOW_STATE_CUSTOM_TYPE,
	advanceWindowState,
	calculateUsageInputTokens,
	calculateUsageTotalTokens,
	computeContextWindowStatus,
	createInitialWindowState,
	estimateActiveContextTokens,
	estimateMessageTokens,
	estimateMessagesTokens,
	evaluateCompactionTrigger,
	formatModelKey,
	hasUnconfirmedPostCompactionUsage,
	recordServerUsageBaseline,
	restoreWindowStateFromEntries,
	setEstimatedBaselineIfMissing,
} from "../src/token-window.ts";
import type {
	AgentLikeMessage,
	ModelSnapshot,
	ProjectedEntryLike,
	ResolvedModelCompactConfig,
	SessionEntryLike,
	WindowState,
} from "../src/types.ts";

function makeConfig(overrides: Partial<ResolvedModelCompactConfig> = {}): ResolvedModelCompactConfig {
	const { config } = validateConfig(DEFAULT_CODEX_COMPACT_CONFIG);
	return { ...resolveModelCompactConfig(config), ...overrides };
}

function makeModel(overrides: Partial<ModelSnapshot> = {}): ModelSnapshot {
	return {
		provider: "anthropic",
		id: "claude-sonnet-4-5",
		contextWindow: 100_000,
		...overrides,
	};
}

function makeEntry(
	id: string,
	type: string,
	extra: Partial<SessionEntryLike> = {},
): SessionEntryLike {
	return {
		id,
		type,
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		...extra,
	};
}

function makeProjected(id: string, messages: AgentLikeMessage[], type = "message"): ProjectedEntryLike {
	return {
		sourceEntry: makeEntry(id, type, messages.length === 1 && type === "message" ? { message: messages[0] } : {}),
		messages,
	};
}

test("formatModelKey and createInitialWindowState", () => {
	const model = makeModel({ provider: "openai", id: "gpt-5" });
	assert.equal(formatModelKey(model), "openai/gpt-5");

	const initial = createInitialWindowState(model);
	assert.deepEqual(initial, {
		windowNumber: 0,
		prefillBaselineTokens: null,
		prefillBaselineSource: null,
		lastModel: { provider: "openai", id: "gpt-5", contextWindow: 100_000 },
		lastCompactionLeafId: null,
		lastCompactionAt: null,
	});
	assert.notEqual(initial.lastModel, model);
});

test("restoreWindowStateFromEntries restores custom state and advances on compaction", () => {
	const model = makeModel();
	const entries: SessionEntryLike[] = [
		makeEntry("e1", "custom", {
			customType: WINDOW_STATE_CUSTOM_TYPE,
			data: {
				windowNumber: 1,
				prefillBaselineTokens: 12_000,
				prefillBaselineSource: "server",
				lastModel: { provider: "openai", id: "gpt-4.1", contextWindow: 128_000 },
				lastCompactionLeafId: "c0",
				lastCompactionAt: 1_700_000_000_000,
			},
		}),
		makeEntry("c1", "compaction", {
			timestamp: "2026-01-02T00:00:00.000Z",
			summary: "summary",
			firstKeptEntryId: "e2",
			details: { windowNumber: 2 },
		}),
	];

	const restored = restoreWindowStateFromEntries(entries, model);
	assert.equal(restored.windowNumber, 2);
	assert.equal(restored.prefillBaselineTokens, null);
	assert.equal(restored.prefillBaselineSource, null);
	assert.equal(restored.lastCompactionLeafId, "c1");
	assert.equal(restored.lastCompactionAt, Date.parse("2026-01-02T00:00:00.000Z"));
	assert.deepEqual(restored.lastModel, { provider: "openai", id: "gpt-4.1", contextWindow: 128_000 });
});

test("restoreWindowStateFromEntries fills lastModel from currentModel if missing", () => {
	const model = makeModel();
	const restored = restoreWindowStateFromEntries([], model);
	assert.deepEqual(restored.lastModel, model);
});

test("restoreWindowStateFromEntries keeps windowNumber monotonic and ignores stale prefillBaselineTokens", () => {
	const model = makeModel();
	const entries: SessionEntryLike[] = [
		makeEntry("c1", "compaction", {
			timestamp: "2026-01-02T00:00:00.000Z",
			summary: "summary 1",
			firstKeptEntryId: "e1",
			details: { windowNumber: 2 },
		}),
		makeEntry("e_stale", "custom", {
			customType: WINDOW_STATE_CUSTOM_TYPE,
			data: {
				windowNumber: 1,
				prefillBaselineTokens: 45_000,
				prefillBaselineSource: "server",
			},
		}),
		makeEntry("c2", "compaction", {
			timestamp: "2026-01-03T00:00:00.000Z",
			summary: "summary 2",
			firstKeptEntryId: "e2",
			details: { windowNumber: 1 },
		}),
	];

	const restored = restoreWindowStateFromEntries(entries, model);
	assert.equal(restored.windowNumber, 3);
	assert.equal(restored.prefillBaselineTokens, null);
	assert.equal(restored.prefillBaselineSource, null);
	assert.equal(restored.lastCompactionLeafId, "c2");
});

test("calculateUsageTotalTokens and calculateUsageInputTokens", () => {
	assert.equal(calculateUsageTotalTokens(undefined), 0);
	assert.equal(
		calculateUsageTotalTokens({
			input: 100,
			output: 50,
			cacheRead: 200,
			cacheWrite: 25,
			totalTokens: 0,
		}),
		375,
	);
	assert.equal(
		calculateUsageTotalTokens({
			input: 100,
			output: 50,
			cacheRead: 200,
			cacheWrite: 25,
			totalTokens: 500,
		}),
		500,
	);
	assert.equal(
		calculateUsageInputTokens({
			input: 100,
			output: 50,
			cacheRead: 200,
			cacheWrite: 25,
			totalTokens: 500,
		}),
		325,
	);
	assert.equal(
		calculateUsageInputTokens({
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 420,
		}),
		420,
	);
});

test("estimateMessageTokens handles all message roles", () => {
	const sys: AgentLikeMessage = {
		role: "system",
		content: "abcd",
		sections: { a: "1234" },
	};
	assert.equal(estimateMessageTokens(sys), 2);

	const user: AgentLikeMessage = {
		role: "user",
		content: "12345678",
		timestamp: 1,
	};
	assert.equal(estimateMessageTokens(user), 2);

	const asst: AgentLikeMessage = {
		role: "assistant",
		content: [
			{ type: "text", text: "1234" },
			{ type: "thinking", thinking: "1234" },
			{ type: "image", data: "x", mimeType: "image/png" },
		],
		timestamp: 2,
	};
	assert.equal(estimateMessageTokens(asst), Math.ceil((4 + 4 + 4800) / 4));

	const bashExcluded: AgentLikeMessage = {
		role: "bashExecution",
		command: "ls -la",
		output: "lots of output",
		excludeFromContext: true,
		timestamp: 3,
	};
	assert.equal(estimateMessageTokens(bashExcluded), 0);

	const bashIncluded: AgentLikeMessage = {
		role: "bashExecution",
		command: "1234",
		output: "5678",
		timestamp: 4,
	};
	assert.equal(estimateMessageTokens(bashIncluded), 2);

	const summary: AgentLikeMessage = {
		role: "compactionSummary",
		summary: "12345678",
		tokensBefore: 100,
		timestamp: 5,
	};
	assert.equal(estimateMessageTokens(summary), 2);
	assert.equal(estimateMessagesTokens([user, bashIncluded]), 4);
});

test("estimateActiveContextTokens uses valid assistant usage and invalidates on compaction/context_edit", () => {
	assert.equal(estimateActiveContextTokens([]), 0);

	const userMsg: AgentLikeMessage = { role: "user", content: "12345678", timestamp: 1 };
	const asstMsg: AgentLikeMessage = {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		stopReason: "stop",
		usage: { input: 900, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 1000 },
		timestamp: 2,
	};
	const trailingUser: AgentLikeMessage = { role: "user", content: "12345678", timestamp: 3 };

	const projected: ProjectedEntryLike[] = [
		makeProjected("m1", [userMsg]),
		makeProjected("m2", [asstMsg]),
		makeProjected("m3", [trailingUser]),
	];

	// 1000 from assistant usage + 2 from trailingUser
	assert.equal(estimateActiveContextTokens(projected), 1002);

	// Invalidated when context_edit appears after usage entry in branchEntries
	const branchWithEdit: SessionEntryLike[] = [
		projected[0].sourceEntry,
		projected[1].sourceEntry,
		projected[2].sourceEntry,
		makeEntry("edit1", "context_edit", { targetId: "m1", replacement: null }),
	];
	const fallbackTokens = estimateActiveContextTokens(projected, branchWithEdit);
	assert.equal(fallbackTokens, estimateMessagesTokens([userMsg, asstMsg, trailingUser]));
});

test("only verified folds rebase the measured prefix, once, preserving subsequent input", () => {
	const original: AgentLikeMessage = { role: "assistant", content: [
		{ type: "thinking", thinking: "hidden".repeat(500) },
		{ type: "text", text: "答".repeat(4000) },
	], stopReason: "stop", timestamp: 1 };
	const result: AgentLikeMessage = { role: "toolResult", content: [{ type: "text", text: "a".repeat(800) }],
		toolCallId: "test", toolName: "read", isError: false, timestamp: 2 };
	const usage = (id: string, input: number) => makeProjected(id, [{ role: "assistant", content: [],
		stopReason: "stop", usage: { input, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: input + 10 }, timestamp: 3 }]);
	const projected = [makeProjected("a", [original]), makeProjected("b", [result]), usage("measured", 9000),
		makeProjected("tail", [{ role: "user", content: "12345678", timestamp: 4 }])];
	const branch = projected.map(p => p.sourceEntry);
	let expected = 9012;
	for (const [index, targetId, kind, record] of [
		[0, "a", "assistant", FOLD_RECORD], [1, "b", "release", RELEASE_RECORD],
	] as const) {
		const content = [{ type: "text" as const, text: marker(targetId, kind) }];
		const edit = makeEntry("edit-" + targetId, "context_edit", { targetId, replacement: { content } });
		branch.push(edit, makeEntry("proof-" + targetId, "custom", { parentId: edit.id, customType: record, data: targetId }));
		projected[index].messages = [{ ...projected[index].messages[0], content } as AgentLikeMessage];
		expected -= (index ? 200 : 1000) - Math.ceil(content[0].text.length / 4);
	}
	assert.equal(estimateActiveContextTokens(projected, branch), expected);
	const fallback = estimateMessagesTokens(projected.flatMap(p => p.messages));
	assert.equal(estimateActiveContextTokens(projected, branch.slice(0, -1)), fallback);
	assert.equal(estimateActiveContextTokens(projected, [...branch, makeEntry("cut", "compaction")]), fallback);
	assert.equal(estimateActiveContextTokens(projected, [...branch, makeEntry("later", "context_edit", {
		targetId: "a", replacement: null,
	})]), fallback);
	const refreshed = usage("confirmed", 7700);
	assert.equal(estimateActiveContextTokens([...projected, refreshed], [...branch, refreshed.sourceEntry]), 7710);
});

test("hasUnconfirmedPostCompactionUsage mirrors Pi post-compaction unknown semantics", () => {
	const user1: AgentLikeMessage = { role: "user", content: "hi", timestamp: 1 };
	const asst1: AgentLikeMessage = {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		stopReason: "stop",
		usage: { input: 900, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 1000 },
		timestamp: 2,
	};
	const summaryMsg: AgentLikeMessage = { role: "compactionSummary", summary: "summary", tokensBefore: 1000, timestamp: 3 };
	const abortedAsst: AgentLikeMessage = {
		role: "assistant",
		content: [{ type: "text", text: "partial" }],
		stopReason: "aborted",
		usage: { input: 500, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 510 },
		timestamp: 4,
	};
	const postAsst: AgentLikeMessage = {
		role: "assistant",
		content: [{ type: "text", text: "resumed" }],
		stopReason: "stop",
		usage: { input: 400, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 450 },
		timestamp: 5,
	};

	const p1 = makeProjected("m1", [user1]);
	const p2 = makeProjected("m2", [asst1]);
	const pComp = makeProjected("c1", [summaryMsg], "compaction");
	const pAborted = makeProjected("m3", [abortedAsst]);
	const pPost = makeProjected("m4", [postAsst]);

	// Before any compaction: false
	assert.equal(hasUnconfirmedPostCompactionUsage([p1, p2], [p1.sourceEntry, p2.sourceEntry]), false);

	// Immediately after compaction (even when kept pre-compaction assistant exists in projection): true
	assert.equal(
		hasUnconfirmedPostCompactionUsage([pComp, p2], [p1.sourceEntry, p2.sourceEntry, pComp.sourceEntry]),
		true,
	);

	// Aborted/error post-compaction assistant does not confirm usage: still true
	assert.equal(
		hasUnconfirmedPostCompactionUsage(
			[pComp, pAborted],
			[p1.sourceEntry, p2.sourceEntry, pComp.sourceEntry, pAborted.sourceEntry],
		),
		true,
	);

	// Valid post-compaction assistant confirms usage: false
	assert.equal(
		hasUnconfirmedPostCompactionUsage(
			[pComp, pPost],
			[p1.sourceEntry, p2.sourceEntry, pComp.sourceEntry, pPost.sourceEntry],
		),
		false,
	);
});

test("recordServerUsageBaseline, setEstimatedBaselineIfMissing, and advanceWindowState", () => {
	let state: WindowState = createInitialWindowState(makeModel());

	state = setEstimatedBaselineIfMissing(state, 5_000);
	assert.equal(state.prefillBaselineTokens, 5_000);
	assert.equal(state.prefillBaselineSource, "estimated");

	// Server usage overrides estimated baseline
	state = recordServerUsageBaseline(state, {
		input: 10_000,
		output: 500,
		cacheRead: 2_000,
		cacheWrite: 0,
		totalTokens: 12_500,
	});
	assert.equal(state.prefillBaselineTokens, 12_000);
	assert.equal(state.prefillBaselineSource, "server");

	// Subsequent server usage does not overwrite locked server baseline
	state = recordServerUsageBaseline(state, {
		input: 50_000,
		output: 100,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 50_100,
	});
	assert.equal(state.prefillBaselineTokens, 12_000);

	// Advance window clears baseline
	state = advanceWindowState(state, "c2", 1_700_000_000_000);
	assert.equal(state.windowNumber, 1);
	assert.equal(state.prefillBaselineTokens, null);
	assert.equal(state.prefillBaselineSource, null);
	assert.equal(state.lastCompactionLeafId, "c2");
	assert.equal(state.lastCompactionAt, 1_700_000_000_000);
});

test("computeContextWindowStatus supports total and body_after_prefix scopes", () => {
	const state = createInitialWindowState(makeModel());
	const totalConfig = makeConfig({
		scope: "total",
		autoCompactPercent: 90,
		autoCompactTokenLimit: 80_000,
		hardWindowPercent: 95,
		postTurnPercent: 80,
		asyncEnabled: true,
		asyncThresholdPercent: 75,
	});

	const totalStatus = computeContextWindowStatus(81_000, 100_000, state, totalConfig);
	assert.equal(totalStatus.autoCompactLimit, 80_000);
	assert.equal(totalStatus.hardWindowLimit, 95_000);
	assert.equal(totalStatus.tokenLimitReached, true);
	assert.equal(totalStatus.hardLimitReached, false);
	assert.equal(totalStatus.postTurnReached, true);
	assert.equal(totalStatus.asyncThresholdReached, false);

	const bodyState: WindowState = {
		...state,
		prefillBaselineTokens: 50_000,
		prefillBaselineSource: "server",
	};
	const bodyConfig = makeConfig({
		scope: "body_after_prefix",
		bodyAfterPrefixTokenLimit: 25_000,
		hardWindowPercent: 95,
	});

	const underBody = computeContextWindowStatus(70_000, 100_000, bodyState, bodyConfig);
	assert.equal(underBody.scopeTokens, 20_000);
	assert.equal(underBody.tokenLimitReached, false);

	const largePrefix = computeContextWindowStatus(85_002, 100_000, {
		...bodyState, prefillBaselineTokens: 85_000,
	}, { ...bodyConfig, asyncEnabled: true, asyncThresholdPercent: 75, postTurnPercent: 80 });
	assert.equal(largePrefix.scopeTokens, 2);
	assert.equal(largePrefix.postTurnReached, false);
	assert.equal(largePrefix.asyncThresholdReached, false);

	const overBody = computeContextWindowStatus(76_000, 100_000, bodyState, bodyConfig);
	assert.equal(overBody.scopeTokens, 26_000);
	assert.equal(overBody.tokenLimitReached, true);
});

test("evaluateCompactionTrigger respects priority order across phases", () => {
	const smallModel = makeModel({ provider: "openai", id: "gpt-4o-mini", contextWindow: 100_000 });
	const largeModel = makeModel({ provider: "anthropic", id: "claude-opus-4", contextWindow: 200_000 });
	const state = createInitialWindowState(smallModel);
	const config = makeConfig();

	// 1. Model downshift
	const downshift = evaluateCompactionTrigger({
		phase: "pre_turn",
		activeContextTokens: 92_000,
		currentModel: smallModel,
		previousModel: largeModel,
		windowState: state,
		config,
		hasPendingAsyncCandidate: false,
		hasInFlightAsync: false,
		hasFollowUpWork: false,
	});
	assert.equal(downshift.action, "model_downshift");
	assert.deepEqual(downshift.compactionModel, largeModel);

	// 2. Sync compact mid-turn only if follow-up work exists
	const midNoFollowUp = evaluateCompactionTrigger({
		phase: "mid_turn",
		activeContextTokens: 92_000,
		currentModel: smallModel,
		windowState: state,
		config,
		hasPendingAsyncCandidate: false,
		hasInFlightAsync: false,
		hasFollowUpWork: false,
	});
	assert.equal(midNoFollowUp.action, "none");

	const midWithFollowUp = evaluateCompactionTrigger({
		phase: "mid_turn",
		activeContextTokens: 92_000,
		currentModel: smallModel,
		windowState: state,
		config,
		hasPendingAsyncCandidate: false,
		hasInFlightAsync: false,
		hasFollowUpWork: true,
	});
	assert.equal(midWithFollowUp.action, "sync_compact");

	// 3. Post-turn idle compaction at 80%
	const postTurn = evaluateCompactionTrigger({
		phase: "post_turn",
		activeContextTokens: 82_000,
		currentModel: smallModel,
		windowState: state,
		config,
		hasPendingAsyncCandidate: false,
		hasInFlightAsync: false,
		hasFollowUpWork: false,
	});
	assert.equal(postTurn.action, "post_turn_compact");

	// The former speculative threshold has no effect.
	const below = evaluateCompactionTrigger({
		phase: "mid_turn",
		activeContextTokens: 76_000,
		currentModel: smallModel,
		windowState: state,
		config,
		hasPendingAsyncCandidate: false,
		hasInFlightAsync: false,
		hasFollowUpWork: true,
	});
	assert.equal(below.action, "none");
});

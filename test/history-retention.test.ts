import test from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_CODEX_COMPACT_CONFIG, resolveModelCompactConfig, validateConfig } from "../src/config.ts";
import {
	FILE_PATHS_BASE_NOTE_PREFIX,
	GIANT_THINKING_DIVERT_THRESHOLD_TOKENS,
	LAST_ASSISTANT_RESPONSE_CLOSE,
	LAST_ASSISTANT_RESPONSE_OPEN,
	RETAINED_USER_GOALS_CLOSE,
	RETAINED_USER_GOALS_OPEN,
	buildHybridRetentionPlan,
	buildSimpleProjection,
	extractFileOperations,
	extractRetainedLastAssistantResponse,
	extractRetainedUserGoals,
	formatCompactionSummary,
	formatTrackedPathForDisplay,
	isValidCutPointMessage,
	normalizeTrackedFilePath,
	stripStandaloneBlockTag,
} from "../src/history-retention.ts";
import type {
	AgentLikeMessage,
	ProjectedEntryLike,
	ResolvedModelCompactConfig,
	SessionEntryLike,
} from "../src/types.ts";

function makeConfig(overrides: Partial<ResolvedModelCompactConfig> = {}): ResolvedModelCompactConfig {
	const { config } = validateConfig(DEFAULT_CODEX_COMPACT_CONFIG);
	return { ...resolveModelCompactConfig(config), ...overrides };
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

function makeMessageEntry(id: string, message: AgentLikeMessage): SessionEntryLike {
	return makeEntry(id, "message", { message });
}

test("isValidCutPointMessage accepts valid roles and rejects toolResult/system/compactionSummary/error assistants", () => {
	assert.equal(isValidCutPointMessage({ role: "user", content: "hi", timestamp: 1 }), true);
	assert.equal(
		isValidCutPointMessage({
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			stopReason: "stop",
			timestamp: 1,
		}),
		true,
	);
	assert.equal(
		isValidCutPointMessage({ role: "assistant", content: [], stopReason: "error", timestamp: 1 }),
		false,
	);
	assert.equal(
		isValidCutPointMessage({
			role: "assistant",
			content: [{ type: "text", text: "partial" }],
			stopReason: "aborted",
			timestamp: 1,
		}),
		false,
	);
	assert.equal(isValidCutPointMessage({ role: "assistant", content: [], timestamp: 1 }), false);
	assert.equal(
		isValidCutPointMessage({ role: "bashExecution", command: "ls", output: "", timestamp: 1 }),
		true,
	);
	assert.equal(
		isValidCutPointMessage({ role: "custom", customType: "x", content: "y", display: true, timestamp: 1 }),
		true,
	);
	assert.equal(
		isValidCutPointMessage({ role: "branchSummary", summary: "s", fromId: null, timestamp: 1 }),
		true,
	);

	assert.equal(
		isValidCutPointMessage({
			role: "toolResult",
			toolCallId: "tc1",
			toolName: "read",
			content: [],
			timestamp: 1,
		}),
		false,
	);
	assert.equal(isValidCutPointMessage({ role: "system", content: "sys" }), false);
	assert.equal(
		isValidCutPointMessage({ role: "compactionSummary", summary: "s", tokensBefore: 10, timestamp: 1 }),
		false,
	);
});

test("buildSimpleProjection handles compaction, kept system omission, context_edit, custom_message, and branch_summary", () => {
	const entries: SessionEntryLike[] = [
		makeMessageEntry("u0", { role: "user", content: "old", timestamp: 1 }),
		makeMessageEntry("sys_kept", { role: "system", content: "old system" }),
		makeMessageEntry("u1", { role: "user", content: "kept user", timestamp: 2 }),
		makeMessageEntry("a1", { role: "assistant", content: [{ type: "text", text: "kept asst" }], timestamp: 3 }),
		makeEntry("c1", "compaction", {
			summary: "previous summary",
			firstKeptEntryId: "sys_kept",
			tokensBefore: 5000,
		}),
		makeEntry("cm1", "custom_message", {
			customType: "note",
			content: "custom note",
			display: true,
		}),
		makeEntry("bs1", "branch_summary", {
			summary: "branch summary",
			fromId: "b0",
		}),
		makeEntry("edit1", "context_edit", {
			targetId: "u1",
			replacement: { content: "edited kept user" },
		}),
		makeEntry("edit2", "context_edit", {
			targetId: "a1",
			replacement: null,
		}),
	];

	const projected = buildSimpleProjection(entries);
	// u0 excluded (before firstKeptEntryId), sys_kept excluded (system inside kept range)
	const ids = projected.map((p) => p.sourceEntry.id);
	assert.deepEqual(ids, ["c1", "u1", "a1", "cm1", "bs1", "edit1", "edit2"]);

	assert.equal(projected[0].messages[0].role, "compactionSummary");
	assert.equal((projected[1].messages[0] as { content: unknown }).content, "edited kept user");
	assert.equal(projected[2].messages.length, 0); // removed by edit2
	assert.equal(projected[3].messages[0].role, "custom");
	assert.equal(projected[4].messages[0].role, "branchSummary");
	assert.equal(projected[5].messages.length, 0);
	assert.equal(projected[6].messages.length, 0);
});

test("extractFileOperations carries forward previousDetails and classifies read vs modified files", () => {
	const compacted: ProjectedEntryLike[] = [
		{
			sourceEntry: makeEntry("a1", "message"),
			messages: [
				{
					role: "assistant",
					timestamp: 1,
					content: [
						{ type: "toolCall", id: "1", name: "read", arguments: { path: "src/a.ts" } },
						{ type: "toolCall", id: "2", name: "view", arguments: { file_path: "src/b.ts" } },
						{ type: "toolCall", id: "2b", name: "grep", arguments: { path: "src/search-dir" } },
						{ type: "toolCall", id: "3", name: "write", arguments: { filePath: "src/c.ts" } },
						{ type: "toolCall", id: "4", name: "edit", arguments: { path: "src/a.ts" } },
					],
				},
			],
		},
	];

	const ops = extractFileOperations(compacted, {
		readFiles: ["README.md", "src/c.ts"],
		modifiedFiles: ["package.json"],
	});

	assert.deepEqual(ops.modifiedFiles, ["package.json", "src/a.ts", "src/c.ts"]);
	assert.deepEqual(ops.readFiles, ["README.md", "src/b.ts"]);
});

test("extractRetainedUserGoals selects newest-first within budget, truncates cleanly, and returns chronological order", () => {
	const makeUserProj = (id: string, text: string, timestamp: number): ProjectedEntryLike => ({
		sourceEntry: makeEntry(id, "message"),
		messages: [{ role: "user", content: text, timestamp }],
	});

	assert.deepEqual(extractRetainedUserGoals([makeUserProj("u1", "hello", 1)], 0), []);

	// 160 chars = 40 tokens
	const longGoal = "A".repeat(160);
	const recentGoal = "B".repeat(40); // 10 tokens
	const entries: ProjectedEntryLike[] = [
		makeUserProj("u1", longGoal, 1),
		makeUserProj("u2", "<compaction-summary>skip me</compaction-summary>", 2),
		makeUserProj("u3", "   ", 3),
		makeUserProj("u4", recentGoal, 4),
	];

	// Budget 45 tokens: u4 takes 10 tokens, remaining 35 >= 32 -> u1 gets truncated!
	const goals = extractRetainedUserGoals(entries, 45);
	assert.equal(goals.length, 2);
	assert.equal(goals[0].entryId, "u1");
	assert.equal(goals[0].truncated, true);
	assert.ok(goals[0].text.endsWith("\n...[truncated]"));
	assert.equal(goals[1].entryId, "u4");
	assert.equal(goals[1].truncated, false);
	assert.equal(goals[1].text, recentGoal);
});

test("buildHybridRetentionPlan never cuts at toolResult, detects split turns, and supports retain-none", () => {
	const u1 = makeMessageEntry("u1", { role: "user", content: "X".repeat(400), timestamp: 1 });
	const a1 = makeMessageEntry("a1", {
		role: "assistant",
		content: [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "src/x.ts" } }],
		timestamp: 2,
	});
	const tr1 = makeMessageEntry("tr1", {
		role: "toolResult",
		toolCallId: "t1",
		toolName: "read",
		content: [{ type: "text", text: "Y".repeat(400) }],
		timestamp: 3,
	});
	const a2 = makeMessageEntry("a2", {
		role: "assistant",
		content: [{ type: "text", text: "Z".repeat(80) }],
		timestamp: 4,
	});

	const branchEntries = [u1, a1, tr1, a2];
	const projected = buildSimpleProjection(branchEntries);

	// Budget 122 tokens: a2 (20 tokens) + tr1 (100 tokens) = 120 <= 122, a1 (6 tokens) pushes over -> boundary at tr1,
	// which is invalid cut point, so cut advances to a2 (split turn!).
	const plan = buildHybridRetentionPlan(
		projected,
		branchEntries,
		makeConfig({ keepRecentTokens: 122, retainedUserMessagesMaxTokens: 500 }),
	);
	assert.ok(plan);
	assert.equal(plan.firstKeptEntryId, "a2");
	assert.equal(plan.isSplitTurn, true);
	assert.equal(plan.compactedEntries.length, 3);
	assert.equal(plan.keptEntries.length, 1);
	assert.deepEqual(plan.fileOps.readFiles, ["src/x.ts"]);
	assert.equal(plan.retainedUserGoals.length, 1);

	// Retain-none via override
	const retainNone = buildHybridRetentionPlan(projected, branchEntries, makeConfig(), {
		keepRecentTokensOverride: 0,
	});
	assert.ok(retainNone);
	assert.equal(retainNone.firstKeptEntryId, null);
	assert.equal(retainNone.firstKeptIndex, projected.length);
	assert.equal(retainNone.keptEntries.length, 0);

	// Ends with compaction -> null
	const endedWithCompaction = [
		...branchEntries,
		makeEntry("c_end", "compaction", { summary: "done", firstKeptEntryId: "a2" }),
	];
	assert.equal(
		buildHybridRetentionPlan(buildSimpleProjection(endedWithCompaction), endedWithCompaction, makeConfig()),
		null,
	);
});

test("formatCompactionSummary appends retained goals and file blocks without duplication", () => {
	const formatted = formatCompactionSummary("  Summary body  ", {
		retainedUserGoals: [{ entryId: "u1", timestamp: 1, text: "Fix bug", truncated: false }],
		fileOps: { readFiles: ["a.ts"], modifiedFiles: ["b.ts"] },
	});

	assert.ok(formatted.startsWith("Summary body"));
	assert.ok(formatted.includes(`${RETAINED_USER_GOALS_OPEN}\n- Fix bug\n${RETAINED_USER_GOALS_CLOSE}`));
	assert.ok(formatted.includes("<read-files>\na.ts\n</read-files>"));
	assert.ok(formatted.includes("<modified-files>\nb.ts\n</modified-files>"));

	// Idempotent if blocks already exist
	const secondPass = formatCompactionSummary(formatted, {
		retainedUserGoals: [{ entryId: "u1", timestamp: 1, text: "Fix bug", truncated: false }],
		fileOps: { readFiles: ["a.ts"], modifiedFiles: ["b.ts"] },
	});
	assert.equal(secondPass, formatted);
});

test("buildHybridRetentionPlan returns null after compaction + metadata entries and when compactedEntries has no messages", () => {
	const u1 = makeMessageEntry("u1", { role: "user", content: "hello", timestamp: 1 });
	const c1 = makeEntry("c1", "compaction", {
		summary: "previous summary exists",
		firstKeptEntryId: "c1",
		tokensBefore: 1000,
	});
	const metaCustom = makeEntry("m1", "custom", {
		customType: "codex-compact-window",
		data: { windowNumber: 1 },
	});
	const metaUsage = makeEntry("m2", "usage", { data: {} });

	const branchEndedWithMeta = [u1, c1, metaCustom, metaUsage];
	assert.equal(
		buildHybridRetentionPlan(
			buildSimpleProjection(branchEndedWithMeta),
			branchEndedWithMeta,
			makeConfig({ keepRecentTokens: 0 }),
		),
		null,
	);

	// Even if a non-metadata entry (e.g., context_edit with no messages) follows compaction,
	// compactedEntries having zero messages must return null despite previousSummary.
	const branchWithEmptyCompacted = [
		u1,
		c1,
		makeEntry("ce1", "context_edit", { targetId: "u1", replacement: null }),
	];
	assert.equal(
		buildHybridRetentionPlan(
			buildSimpleProjection(branchWithEmptyCompacted),
			branchWithEmptyCompacted,
			makeConfig({ keepRecentTokens: 100 }),
		),
		null,
	);
});

test("buildSimpleProjection wraps string context_edit replacements on assistant and toolResult", () => {
	const entries: SessionEntryLike[] = [
		makeMessageEntry("a1", {
			role: "assistant",
			content: [{ type: "text", text: "original assistant" }],
			timestamp: 1,
		}),
		makeMessageEntry("tr1", {
			role: "toolResult",
			toolCallId: "tc1",
			toolName: "read",
			content: [{ type: "text", text: "original tool result" }],
			timestamp: 2,
		}),
		makeEntry("e1", "context_edit", {
			targetId: "a1",
			replacement: { content: "replaced assistant" },
		}),
		makeEntry("e2", "context_edit", {
			targetId: "tr1",
			replacement: { content: "replaced tool result" },
		}),
	];

	const projected = buildSimpleProjection(entries);
	assert.deepEqual((projected[0].messages[0] as { content: unknown }).content, [
		{ type: "text", text: "replaced assistant" },
	]);
	assert.deepEqual((projected[1].messages[0] as { content: unknown }).content, [
		{ type: "text", text: "replaced tool result" },
	]);
});

test("formatCompactionSummary still appends blocks when prose mentions opening tag without closing tag", () => {
	const bodyWithProseMention =
		"The summary mentions <read-files> and <retained-user-goals> and <modified-files> in prose.";
	const formatted = formatCompactionSummary(bodyWithProseMention, {
		retainedUserGoals: [{ entryId: "u1", timestamp: 1, text: "Keep going", truncated: false }],
		fileOps: { readFiles: ["src/a.ts"], modifiedFiles: ["src/b.ts"] },
	});

	assert.ok(formatted.includes(`${RETAINED_USER_GOALS_OPEN}\n- Keep going\n${RETAINED_USER_GOALS_CLOSE}`));
	assert.ok(formatted.includes("<read-files>\nsrc/a.ts\n</read-files>"));
	assert.ok(formatted.includes("<modified-files>\nsrc/b.ts\n</modified-files>"));
});

test("formatCompactionSummary still appends blocks when prose mentions paired tags inline", () => {
	const bodyWithInlinePairedMention =
		"Historical goals are embedded as `<retained-user-goals>...</retained-user-goals>` alongside `<read-files>...</read-files>` and `<modified-files>...</modified-files>`.";
	const formatted = formatCompactionSummary(bodyWithInlinePairedMention, {
		retainedUserGoals: [{ entryId: "u1", timestamp: 1, text: "Preserve ORION codename", truncated: false }],
		fileOps: { readFiles: ["src/a.ts"], modifiedFiles: ["src/b.ts"] },
	});

	assert.ok(
		formatted.includes(`${RETAINED_USER_GOALS_OPEN}\n- Preserve ORION codename\n${RETAINED_USER_GOALS_CLOSE}`),
	);
	assert.ok(formatted.includes("<read-files>\nsrc/a.ts\n</read-files>"));
	assert.ok(formatted.includes("<modified-files>\nsrc/b.ts\n</modified-files>"));
});

test("extractFileOperations ignores raw codemode source text, filters failed/non-ok calls, and merges runtime observedNestedOps", () => {
	const cwd = "/work/app";
	const entries: SessionEntryLike[] = [
		makeMessageEntry("a1", {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "cm1",
					name: "codemode",
					arguments: {
						code: `
// Comment with fake call: tools.write({ path: "src/comment-only.ts", content: "x" })
if (false) {
  await tools.edit({ path: "src/dead-branch.ts" });
}
await tools.read({ path: "src/config.ts" });
await tools.write({ path: "src/big-file.ts", content: "x".repeat(12000) });
`,
					},
				},
				{ type: "toolCall", id: "direct-ok", name: "read", arguments: { path: "src/ok.ts" } },
				{ type: "toolCall", id: "direct-fail", name: "edit", arguments: { path: "src/failed-edit.ts" } },
			],
			timestamp: 1,
		}),
		makeMessageEntry("tr-cm1", {
			role: "toolResult",
			toolCallId: "cm1",
			toolName: "codemode",
			content: [{ type: "text", text: "Script completed" }],
			nestedCalls: {
				complete: false,
				calls: [
					{ id: "cm1/1", name: "read", arguments: { path: "src/config.ts" }, status: "ok" },
					// >8 KiB write: arguments omitted by Pi NestedCallRecorder
					{ id: "cm1/2", name: "write", argumentsBytes: 12100, status: "ok" },
					{ id: "cm1/3", name: "edit", arguments: { path: "src/errored-nested.ts" }, status: "error" },
					{ id: "cm1/4", name: "write", arguments: { path: "src/cancelled-nested.ts" }, status: "cancelled" },
					{ id: "cm1/5", name: "write", arguments: { path: "src/unfinished-nested.ts" }, status: "unfinished" },
				],
			},
			timestamp: 2,
		}),
		makeMessageEntry("tr-ok", {
			role: "toolResult",
			toolCallId: "direct-ok",
			toolName: "read",
			isError: false,
			content: [{ type: "text", text: "ok" }],
			timestamp: 3,
		}),
		makeMessageEntry("tr-fail", {
			role: "toolResult",
			toolCallId: "direct-fail",
			toolName: "edit",
			isError: true,
			content: [{ type: "text", text: "permission denied" }],
			timestamp: 4,
		}),
	];

	const observedNestedOps = new Map([
		[
			"cm1",
			[
				{ operation: "read" as const, path: "/work/app/src/config.ts", callId: "cm1/1" },
				{ operation: "modify" as const, path: "/work/app/src/big-file.ts", callId: "cm1/2" },
			],
		],
	]);

	const ops = extractFileOperations(buildSimpleProjection(entries), undefined, {
		cwd,
		observedNestedOps,
	});
	assert.deepEqual(ops.readFiles, ["/work/app/src/config.ts", "/work/app/src/ok.ts"]);
	assert.deepEqual(ops.modifiedFiles, ["/work/app/src/big-file.ts"]);
});

test("normalizeTrackedFilePath rejects non-local URIs, handles file://, preserves filename spaces, and opt-in fileTools avoids guessing MCP", () => {
	const cwd = "/work/app";
	assert.equal(normalizeTrackedFilePath("https://example.com/a.ts", { cwd }), null);
	assert.equal(normalizeTrackedFilePath("http://example.com/a.ts", { cwd }), null);
	assert.equal(normalizeTrackedFilePath("s3://bucket/key.json", { cwd }), null);
	assert.equal(normalizeTrackedFilePath("git://github.com/org/repo.git", { cwd }), null);
	assert.equal(normalizeTrackedFilePath("obsidian://open?vault=notes", { cwd }), null);
	assert.equal(normalizeTrackedFilePath("file:///work/app/src/a.ts", { cwd }), "/work/app/src/a.ts");
	assert.equal(normalizeTrackedFilePath("  leading-space.ts", { cwd }), "/work/app/  leading-space.ts");
	assert.equal(normalizeTrackedFilePath("   ", { cwd }), null);

	// Directory containment uses path.relative, not string prefix (/work/app-new is outside /work/app)
	assert.deepEqual(formatTrackedPathForDisplay("/work/app/src/a.ts", { cwd }), {
		display: "src/a.ts",
		isRelativeToCwd: true,
	});
	assert.deepEqual(formatTrackedPathForDisplay("/work/app-new/src/a.ts", { cwd }), {
		display: "/work/app-new/src/a.ts",
		isRelativeToCwd: false,
	});

	const mcpEntries: SessionEntryLike[] = [
		makeMessageEntry("a1", {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "gh1",
					name: "mcp__github__get_file_contents",
					arguments: { path: "README.md" },
				},
				{
					type: "toolCall",
					id: "fs1",
					name: "mcp__filesystem__read_multiple_files",
					arguments: { paths: ["src/a.ts", "https://remote.example/ignore.ts", "src/b.ts"] },
				},
				{
					type: "toolCall",
					id: "fs2",
					name: "mcp__filesystem__write_file",
					arguments: { path: "notes.md" },
				},
			],
			timestamp: 1,
		}),
	];

	// Without opt-in fileTools, NO MCP tool is tracked
	const withoutOptIn = extractFileOperations(buildSimpleProjection(mcpEntries), undefined, { cwd });
	assert.deepEqual(withoutOptIn.readFiles, []);
	assert.deepEqual(withoutOptIn.modifiedFiles, []);

	// With exact opt-in fileTools (including string[] pathArgument and custom baseDir)
	const withOptIn = extractFileOperations(buildSimpleProjection(mcpEntries), undefined, {
		cwd,
		fileTools: [
			{ name: "mcp__filesystem__read_multiple_files", operation: "read", pathArgument: "paths" },
			{ name: "mcp__filesystem__write_file", operation: "modify", pathArgument: "path", baseDir: "/shared/notes" },
		],
	});
	assert.deepEqual(withOptIn.readFiles, ["/work/app/src/a.ts", "/work/app/src/b.ts"]);
	assert.deepEqual(withOptIn.modifiedFiles, ["/shared/notes/notes.md"]);
});

test("formatCompactionSummary strips echoed file blocks, shortens paths inside cwd with single base note, and keeps outside paths absolute", () => {
	const echoedBody = [
		"## Goal\nShip Pi 1.9.0 hardening",
		`${FILE_PATHS_BASE_NOTE_PREFIX}/work/old-dir`,
		"<read-files>\nstale-old-file.ts\n</read-files>",
		"<modified-files>\nstale-old-mod.ts\n</modified-files>",
	].join("\n\n");

	const formatted = formatCompactionSummary(
		echoedBody,
		{
			retainedUserGoals: [],
			fileOps: {
				readFiles: ["/work/app/src/config.ts", "/work/old-tree/src/legacy.ts"],
				modifiedFiles: ["/work/app/src/index.ts"],
			},
		},
		{ cwd: "/work/app" },
	);

	assert.ok(!formatted.includes("stale-old-file.ts"));
	assert.ok(!formatted.includes("stale-old-mod.ts"));
	assert.ok(!formatted.includes("/work/old-dir"));
	assert.equal(formatted.split(FILE_PATHS_BASE_NOTE_PREFIX).length - 1, 1);
	assert.ok(formatted.includes(`${FILE_PATHS_BASE_NOTE_PREFIX}/work/app`));
	assert.ok(formatted.includes("<read-files>\nsrc/config.ts\n/work/old-tree/src/legacy.ts\n</read-files>"));
	assert.ok(formatted.includes("<modified-files>\nsrc/index.ts\n</modified-files>"));

	// Idempotent on second formatting pass
	const secondPass = formatCompactionSummary(
		formatted,
		{
			retainedUserGoals: [],
			fileOps: {
				readFiles: ["/work/app/src/config.ts", "/work/old-tree/src/legacy.ts"],
				modifiedFiles: ["/work/app/src/index.ts"],
			},
		},
		{ cwd: "/work/app" },
	);
	assert.equal(secondPass, formatted);
});

test("extractRetainedUserGoals filters low-signal continuation/confirmation pings and deduplicates repeated goals", () => {
	const entries: SessionEntryLike[] = [
		makeMessageEntry("u1", { role: "user", content: "Preserve codename ORION in all docs.", timestamp: 1 }),
		makeMessageEntry("u2", { role: "user", content: "继续工作", timestamp: 2 }),
		makeMessageEntry("u3", { role: "user", content: "continue.", timestamp: 3 }),
		makeMessageEntry("u4", { role: "user", content: "Preserve codename ORION in all docs.", timestamp: 4 }),
		makeMessageEntry("u5", { role: "user", content: "继续工作，同时补全单测", timestamp: 5 }),
		makeMessageEntry("u6", { role: "user", content: "可以", timestamp: 6 }),
		makeMessageEntry("u7", { role: "user", content: "开始！", timestamp: 7 }),
		makeMessageEntry("u8", { role: "user", content: "用 pnpm", timestamp: 8 }),
		makeMessageEntry("u9", { role: "user", content: "开始修复 P0 问题", timestamp: 9 }),
	];

	const goals = extractRetainedUserGoals(buildSimpleProjection(entries), 1000);
	assert.deepEqual(
		goals.map((g) => ({ id: g.entryId, text: g.text })),
		[
			{ id: "u4", text: "Preserve codename ORION in all docs." },
			{ id: "u5", text: "继续工作，同时补全单测" },
			{ id: "u8", text: "用 pnpm" },
			{ id: "u9", text: "开始修复 P0 问题" },
		],
	);
});

test("buildHybridRetentionPlan skips error assistant cut points and buildSimpleProjection replays compaction systemMessage", () => {
	const entries: SessionEntryLike[] = [
		makeMessageEntry("u1", { role: "user", content: "A".repeat(400), timestamp: 1 }),
		makeMessageEntry("a1", {
			role: "assistant",
			content: [{ type: "text", text: "B".repeat(400) }],
			stopReason: "stop",
			timestamp: 2,
		}),
		makeMessageEntry("err1", {
			role: "assistant",
			content: [],
			stopReason: "error",
			errorMessage: "429 rate limited",
			timestamp: 3,
		}),
		makeMessageEntry("u2", { role: "user", content: "Next real user message", timestamp: 4 }),
		makeMessageEntry("a2", {
			role: "assistant",
			content: [{ type: "text", text: "Done" }],
			stopReason: "stop",
			timestamp: 5,
		}),
	];

	const plan = buildHybridRetentionPlan(
		buildSimpleProjection(entries),
		entries,
		makeConfig({ keepRecentTokens: 40 }),
	);
	assert.ok(plan);
	assert.equal(plan.firstKeptEntryId, "u2");

	const replayedSystem = {
		role: "system" as const,
		content: "",
		sections: { preamble: "base prompt" },
		timestamp: 1,
	};
	const compEntries: SessionEntryLike[] = [
		makeEntry("c1", "compaction", {
			summary: "Window 1 summary",
			firstKeptEntryId: "c1",
			tokensBefore: 5000,
			systemMessage: replayedSystem,
		}),
		makeMessageEntry("u3", { role: "user", content: "Window 2 turn", timestamp: 10 }),
	];
	const projected = buildSimpleProjection(compEntries);
	assert.equal(projected[0].messages.length, 2);
	assert.equal(projected[0].messages[0], replayedSystem);
	assert.equal(projected[0].messages[1].role, "compactionSummary");
});

test("isValidCutPointMessage rejects thinking-only assistant messages while keeping text/toolCall assistants", () => {
	assert.equal(
		isValidCutPointMessage({
			role: "assistant",
			content: [{ type: "thinking", thinking: "deep internal thought only" }],
			stopReason: "stop",
			timestamp: 1,
		}),
		false,
	);
	assert.equal(
		isValidCutPointMessage({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "thought" },
				{ type: "text", text: "   " },
			],
			stopReason: "stop",
			timestamp: 2,
		}),
		false,
	);
	assert.equal(
		isValidCutPointMessage({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "thought" },
				{ type: "text", text: "visible reply" },
			],
			stopReason: "stop",
			timestamp: 3,
		}),
		true,
	);
	assert.equal(
		isValidCutPointMessage({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "thought" },
				{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "a.ts" } },
			],
			stopReason: "toolUse",
			timestamp: 4,
		}),
		true,
	);
});

test("buildHybridRetentionPlan rescues oversized plain-text final reply with head/tail truncation", () => {
	const headMarker = "HEAD_CONCLUSION: Option 2 is recommended.";
	const tailMarker = "TAIL_CONFIRMATION: Reply 1 or 2 to proceed.";
	const longReport = `${headMarker}\n${"M".repeat(40_000)}\n${tailMarker}`;
	const entries: SessionEntryLike[] = [
		makeMessageEntry("u1", { role: "user", content: "Review src/index.ts in detail", timestamp: 1 }),
		makeMessageEntry("a1", {
			role: "assistant",
			content: [{ type: "text", text: longReport }],
			stopReason: "stop",
			timestamp: 2,
		}),
	];

	const plan = buildHybridRetentionPlan(
		buildSimpleProjection(entries),
		entries,
		makeConfig({ keepRecentTokens: 2_000 }),
		{ triggerPhase: "post_turn", targetContextWindow: 200_000 },
	);
	assert.ok(plan);
	assert.equal(plan.firstKeptEntryId, null);
	assert.equal(plan.keptEntries.length, 0);
	assert.ok(plan.retainedLastAssistantResponse);
	assert.equal(plan.retainedLastAssistantResponse.entryId, "a1");
	assert.equal(plan.retainedLastAssistantResponse.truncated, true);
	assert.ok(plan.retainedLastAssistantResponse.text.startsWith(headMarker));
	assert.ok(plan.retainedLastAssistantResponse.text.endsWith(tailMarker));
	assert.ok(plan.retainedLastAssistantResponse.text.includes("chars omitted; see summary above"));
	assert.ok(plan.retainedLastAssistantResponse.text.length <= 2_000 * 4);
});

test("buildHybridRetentionPlan rescues short text evicted by giant thinking and diverts sole giant-thinking kept entry", () => {
	const giantThinking = "T".repeat((GIANT_THINKING_DIVERT_THRESHOLD_TOKENS + 2_000) * 4);
	const visibleReply = "Short conclusion: use Option B.";

	// Case 1: short text + huge thinking exceeds keepRecentTokens -> evicted into fallback without thinking
	const evictedEntries: SessionEntryLike[] = [
		makeMessageEntry("u1", { role: "user", content: "Analyze tradeoffs", timestamp: 1 }),
		makeMessageEntry("a1", {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: giantThinking },
				{ type: "text", text: visibleReply },
			],
			stopReason: "stop",
			timestamp: 2,
		}),
	];
	const evictedPlan = buildHybridRetentionPlan(
		buildSimpleProjection(evictedEntries),
		evictedEntries,
		makeConfig({ keepRecentTokens: 4_000 }),
		{ triggerPhase: "post_turn", targetContextWindow: 200_000 },
	);
	assert.ok(evictedPlan);
	assert.equal(evictedPlan.firstKeptEntryId, null);
	assert.ok(evictedPlan.retainedLastAssistantResponse);
	assert.equal(evictedPlan.retainedLastAssistantResponse.text, visibleReply);
	assert.equal(evictedPlan.retainedLastAssistantResponse.truncated, false);
	assert.ok(!evictedPlan.retainedLastAssistantResponse.text.includes("TTTT"));

	// Case 2: sole kept entry fits keepRecentTokens (12k) but is dominated by giant thinking (6k) -> diverted cleanly
	const soleDivertEntries: SessionEntryLike[] = [
		makeMessageEntry("u1", { role: "user", content: "Inspect file", timestamp: 1 }),
		makeMessageEntry("a_tool", {
			role: "assistant",
			content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "src/a.ts" } }],
			stopReason: "toolUse",
			timestamp: 2,
		}),
		makeMessageEntry("tr1", {
			role: "toolResult",
			toolCallId: "tc1",
			toolName: "read",
			content: [{ type: "text", text: "R".repeat(32_000) }],
			timestamp: 3,
		}),
		makeMessageEntry("a2", {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: giantThinking },
				{ type: "text", text: visibleReply },
			],
			stopReason: "stop",
			timestamp: 4,
		}),
	];
	const divertPlan = buildHybridRetentionPlan(
		buildSimpleProjection(soleDivertEntries),
		soleDivertEntries,
		makeConfig({ keepRecentTokens: 12_000 }),
		{ triggerPhase: "post_turn", targetContextWindow: 200_000 },
	);
	assert.ok(divertPlan);
	assert.equal(divertPlan.firstKeptEntryId, null);
	assert.equal(divertPlan.keptEntries.length, 0);
	assert.ok(divertPlan.retainedLastAssistantResponse);
	assert.equal(divertPlan.retainedLastAssistantResponse.entryId, "a2");
	assert.equal(divertPlan.retainedLastAssistantResponse.text, visibleReply);

	// Case 3: multiple verbatim turns fit in keepRecentTokens -> do NOT sacrifice earlier kept turns
	const multiKeptEntries: SessionEntryLike[] = [
		makeMessageEntry("u0", { role: "user", content: "X".repeat(32_000), timestamp: 1 }),
		makeMessageEntry("u1", { role: "user", content: "Short question", timestamp: 2 }),
		makeMessageEntry("a1", {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: giantThinking },
				{ type: "text", text: visibleReply },
			],
			stopReason: "stop",
			timestamp: 3,
		}),
	];
	const multiPlan = buildHybridRetentionPlan(
		buildSimpleProjection(multiKeptEntries),
		multiKeptEntries,
		makeConfig({ keepRecentTokens: 12_000 }),
		{ triggerPhase: "post_turn", targetContextWindow: 200_000 },
	);
	assert.ok(multiPlan);
	assert.equal(multiPlan.firstKeptEntryId, "u1");
	assert.equal(multiPlan.keptEntries.length, 2);
	assert.equal(multiPlan.retainedLastAssistantResponse, undefined);
});

test("extractRetainedLastAssistantResponse enforces single-source, eligibility, phase, and overflow budget rules", () => {
	const bigReport = "Report body " + "B".repeat(20_000);
	const entriesWithFollowUp: SessionEntryLike[] = [
		makeMessageEntry("u1", { role: "user", content: "Write migration report", timestamp: 1 }),
		makeMessageEntry("a1", {
			role: "assistant",
			content: [{ type: "text", text: bigReport }],
			stopReason: "stop",
			timestamp: 2,
		}),
		makeMessageEntry("u2", { role: "user", content: "Go with option 2", timestamp: 3 }),
		makeMessageEntry("a2_err", {
			role: "assistant",
			content: [],
			stopReason: "error",
			errorMessage: "context overflow",
			timestamp: 4,
		}),
		makeEntry("ce_omit", "context_edit", { targetId: "a2_err", replacement: null }),
	];

	// Overflow recovery: u2 stays in keptEntries, compactedEntries ends with a1 (a2_err omitted)
	const overflowPlan = buildHybridRetentionPlan(
		buildSimpleProjection(entriesWithFollowUp),
		entriesWithFollowUp,
		makeConfig({ keepRecentTokens: 2_000, retainedUserMessagesMaxTokens: 4_000 }),
		{ triggerPhase: "overflow", targetContextWindow: 20_000 },
	);
	assert.ok(overflowPlan);
	assert.equal(overflowPlan.firstKeptEntryId, "u2");
	assert.ok(overflowPlan.retainedLastAssistantResponse);
	assert.equal(overflowPlan.retainedLastAssistantResponse.entryId, "a1");
	// Overflow window cap: floor(20_000 * 0.05) = 1_000 tokens -> <= 4_000 chars
	assert.ok(overflowPlan.retainedLastAssistantResponse.text.length <= 1_000 * 4);

	// mid_turn disables fallback
	const midTurnPlan = buildHybridRetentionPlan(
		buildSimpleProjection(entriesWithFollowUp),
		entriesWithFollowUp,
		makeConfig({ keepRecentTokens: 2_000 }),
		{ triggerPhase: "mid_turn", targetContextWindow: 200_000 },
	);
	assert.ok(midTurnPlan);
	assert.equal(midTurnPlan.retainedLastAssistantResponse, undefined);

	// Explicit retain-none (keepRecentTokens = 0) disables fallback
	const retainNonePlan = buildHybridRetentionPlan(
		buildSimpleProjection(entriesWithFollowUp),
		entriesWithFollowUp,
		makeConfig({ keepRecentTokens: 2_000 }),
		{ keepRecentTokensOverride: 0, triggerPhase: "manual", targetContextWindow: 200_000 },
	);
	assert.ok(retainNonePlan);
	assert.equal(retainNonePlan.retainedLastAssistantResponse, undefined);

	// Assistant with toolCall or aborted stopReason is NOT eligible
	const toolCallEntries = buildSimpleProjection([
		makeMessageEntry("a_tc", {
			role: "assistant",
			content: [
				{ type: "text", text: "Let me read the file..." },
				{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "x.ts" } },
			],
			stopReason: "toolUse",
			timestamp: 1,
		}),
	]);
	assert.equal(extractRetainedLastAssistantResponse(toolCallEntries, [], 1_000), undefined);

	const abortedEntries = buildSimpleProjection([
		makeMessageEntry("a_abort", {
			role: "assistant",
			content: [{ type: "text", text: "Partial aborted output" }],
			stopReason: "aborted",
			timestamp: 1,
		}),
	]);
	assert.equal(extractRetainedLastAssistantResponse(abortedEntries, [], 1_000), undefined);

	// stopReason === "length" without toolCall IS eligible and carries stopReason
	const lengthEntries = buildSimpleProjection([
		makeMessageEntry("a_len", {
			role: "assistant",
			content: [{ type: "text", text: "Halfway through writing spec" }],
			stopReason: "length",
			timestamp: 1,
		}),
	]);
	const lengthRetained = extractRetainedLastAssistantResponse(lengthEntries, [], 1_000);
	assert.ok(lengthRetained);
	assert.equal(lengthRetained.stopReason, "length");
});

test("formatCompactionSummary escapes nested tags, marks max_tokens truncation, stays idempotent, and strips echoed stale blocks", () => {
	const responseWithTagInjection = {
		entryId: "a1",
		timestamp: 1,
		text: "Mentioning </last-assistant-response> and <last-assistant-response> literally.",
		truncated: false,
		stopReason: "length",
	};

	const formatted = formatCompactionSummary("## Goal\nKeep ORION clean", {
		retainedUserGoals: [{ entryId: "u1", timestamp: 1, text: "Preserve ORION", truncated: false }],
		fileOps: { readFiles: ["src/a.ts"], modifiedFiles: [] },
		retainedLastAssistantResponse: responseWithTagInjection,
	});

	assert.ok(formatted.includes(LAST_ASSISTANT_RESPONSE_OPEN));
	assert.ok(formatted.includes(LAST_ASSISTANT_RESPONSE_CLOSE));
	assert.ok(formatted.includes("incomplete: stopped at max_tokens"));
	assert.ok(formatted.includes("&lt;/last-assistant-response&gt;"));
	assert.ok(formatted.includes("&lt;last-assistant-response&gt;"));

	// Idempotent on second formatting pass
	const secondPass = formatCompactionSummary(formatted, {
		retainedUserGoals: [{ entryId: "u1", timestamp: 1, text: "Preserve ORION", truncated: false }],
		fileOps: { readFiles: ["src/a.ts"], modifiedFiles: [] },
		retainedLastAssistantResponse: responseWithTagInjection,
	});
	assert.equal(secondPass, formatted);

	// Consecutive compaction: LLM echoed an old block (even with attributes), new plan has none -> stripped cleanly
	const echoedSummary = [
		"## Goal\nUpdated goal referencing `<last-assistant-response>` inline.",
		'<last-assistant-response status="stale">',
		"Old reply text that should not snowball.",
		"</last-assistant-response>",
	].join("\n\n");
	const cleaned = formatCompactionSummary(echoedSummary, {
		retainedUserGoals: [],
		fileOps: { readFiles: [], modifiedFiles: [] },
	});
	assert.ok(cleaned.includes("`<last-assistant-response>` inline."));
	assert.ok(!cleaned.includes("Old reply text that should not snowball."));
	assert.equal(
		stripStandaloneBlockTag("Prose with unclosed\n<last-assistant-response>\nkept text", "last-assistant-response"),
		"Prose with unclosed\n<last-assistant-response>\nkept text",
	);
});

test("extractFileOperations normalizes relative, @-prefixed, tilde, absolute, previousDetails, and nestedCalls paths to canonical absolute paths", () => {
	const homeDir = "/data/data/com.termux/files/home";
	const repoCwd = `${homeDir}/vibe-coding/magpie-autorecover`;
	const expectedReadme = `${repoCwd}/README.md`;
	const expectedIndex = `${repoCwd}/src/index.ts`;
	const expectedConfig = `${repoCwd}/src/config.ts`;

	assert.equal(normalizeTrackedFilePath("@./README.md", { cwd: repoCwd, homeDir }), expectedReadme);
	assert.equal(
		normalizeTrackedFilePath("~/vibe-coding/magpie-autorecover/README.md", { cwd: repoCwd, homeDir }),
		expectedReadme,
	);

	// Round 1: same file referenced via multiple spellings + previousDetails + nestedCalls
	const round1Entries: ProjectedEntryLike[] = [
		{
			sourceEntry: makeEntry("a1", "message"),
			messages: [
				{
					role: "assistant",
					timestamp: 1,
					content: [
						{ type: "toolCall", id: "1", name: "read", arguments: { path: "README.md" } },
						{ type: "toolCall", id: "2", name: "edit", arguments: { path: expectedReadme } },
						{ type: "toolCall", id: "3", name: "edit", arguments: { path: "./README.md" } },
						{
							type: "toolCall",
							id: "4",
							name: "write",
							arguments: { path: "~/vibe-coding/magpie-autorecover/README.md" },
						},
						{ type: "toolCall", id: "5", name: "read", arguments: { path: "@src/config.ts" } },
					],
				},
				{
					role: "toolResult",
					toolCallId: "cm1",
					toolName: "codemode",
					content: [{ type: "text", text: "ok" }],
					nestedCalls: {
						calls: [
							{ name: "read", arguments: { path: "src/index.ts" } },
							{ name: "edit", arguments: { path: expectedIndex } },
						],
					},
					timestamp: 2,
				},
			],
		},
	];

	const round1Ops = extractFileOperations(
		round1Entries,
		{
			readFiles: ["README.md", "src/index.ts"],
			modifiedFiles: ["./README.md"],
		},
		{ cwd: repoCwd, homeDir },
	);

	assert.deepEqual(round1Ops.modifiedFiles, [expectedReadme, expectedIndex]);
	assert.deepEqual(round1Ops.readFiles, [expectedConfig]);

	// Round 2: session resumed in homeDir (`~`), same file edited via cwd-prefixed relative path
	const round2Entries: ProjectedEntryLike[] = [
		{
			sourceEntry: makeEntry("a2", "message"),
			messages: [
				{
					role: "assistant",
					timestamp: 3,
					content: [
						{
							type: "toolCall",
							id: "6",
							name: "edit",
							arguments: { path: "vibe-coding/magpie-autorecover/README.md" },
						},
					],
				},
			],
		},
	];

	const round2Ops = extractFileOperations(round2Entries, round1Ops, { cwd: homeDir, homeDir });
	assert.deepEqual(round2Ops.modifiedFiles, [expectedReadme, expectedIndex]);
	assert.deepEqual(round2Ops.readFiles, [expectedConfig]);
});

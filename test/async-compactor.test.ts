import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AsyncCompactor, resolveAsyncInstall } from "../src/async-compactor.ts";
import type {
	AsyncCompactionCandidate,
	AsyncCompactionSnapshot,
	CodexCompactionDetails,
	HybridRetentionPlan,
	SessionEntryLike,
} from "../src/types.ts";

function makeMessageEntry(
	id: string,
	parentId: string | null,
	role: "user" | "assistant" | "toolResult",
	text = id,
): SessionEntryLike {
	if (role === "user") {
		return {
			type: "message",
			id,
			parentId,
			timestamp: "2026-01-01T00:00:00.000Z",
			message: { role: "user", content: text, timestamp: 1 },
		};
	}
	if (role === "assistant") {
		return {
			type: "message",
			id,
			parentId,
			timestamp: "2026-01-01T00:00:01.000Z",
			message: {
				role: "assistant",
				content: [{ type: "text", text }],
				timestamp: 2,
			},
		};
	}
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-01-01T00:00:02.000Z",
		message: {
			role: "toolResult",
			toolCallId: `call_${id}`,
			toolName: "read",
			content: [{ type: "text", text }],
			timestamp: 3,
		},
	};
}

function makePlan(firstKeptEntryId: string | null): HybridRetentionPlan {
	return {
		firstKeptEntryId,
		firstKeptIndex: 0,
		boundaryStartIndex: 0,
		compactedEntries: [],
		keptEntries: [],
		isSplitTurn: false,
		retainedUserGoals: [],
		fileOps: { readFiles: [], modifiedFiles: [] },
		tokensBefore: 100_000,
	};
}

function makeDetails(modelKey = "openai/gpt-5"): CodexCompactionDetails {
	return {
		version: 1,
		source: "pi-codex-compact",
		triggerPhase: "async",
		strategy: "same_prefix_cache_friendly",
		windowNumber: 1,
		modelKey,
		readFiles: [],
		modifiedFiles: [],
		retainedUserGoalCount: 0,
		preTrimmedToolResults: 0,
		droppedOldestGroups: 0,
		cacheReadTokens: 80_000,
	};
}

function makeSnapshot(
	entries: SessionEntryLike[],
	firstKeptEntryId: string | null,
	modelKey = "openai/gpt-5",
): AsyncCompactionSnapshot {
	return {
		snapshotLeafId: entries[entries.length - 1].id,
		branchEntryIds: entries.map((e) => e.id),
		modelKey,
		windowNumber: 0,
		plan: makePlan(firstKeptEntryId),
	};
}

function makeCandidate(
	entries: SessionEntryLike[],
	firstKeptEntryId: string | null,
	modelKey = "openai/gpt-5",
): AsyncCompactionCandidate {
	return {
		snapshot: makeSnapshot(entries, firstKeptEntryId, modelKey),
		formattedSummary: "## Goal\nShip compaction",
		details: makeDetails(modelKey),
		createdAt: 1000,
	};
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe("resolveAsyncInstall", () => {
	it("returns planned firstKeptEntryId when there is no live suffix", () => {
		const branch = [
			makeMessageEntry("e1", null, "user"),
			makeMessageEntry("e2", "e1", "assistant"),
			makeMessageEntry("e3", "e2", "user"),
			makeMessageEntry("e4", "e3", "assistant"),
		];
		const candidate = makeCandidate(branch, "e3");

		const res = resolveAsyncInstall(candidate, branch, "openai/gpt-5");
		assert.deepEqual(res, {
			valid: true,
			firstKeptEntryId: "e3",
			liveSuffixEntryCount: 0,
		});
	});

	it("anchors firstKeptEntryId to liveSuffix[0] when snapshot plan was retain-none", () => {
		const snapBranch = [
			makeMessageEntry("e1", null, "user"),
			makeMessageEntry("e2", "e1", "assistant"),
		];
		const candidate = makeCandidate(snapBranch, null);
		const currentBranch = [
			...snapBranch,
			makeMessageEntry("e3", "e2", "user"),
			makeMessageEntry("e4", "e3", "assistant"),
		];

		const res = resolveAsyncInstall(candidate, currentBranch, "openai/gpt-5");
		assert.deepEqual(res, {
			valid: true,
			firstKeptEntryId: "e3",
			liveSuffixEntryCount: 2,
		});
	});

	it("walks back before a leading toolResult in liveSuffix to avoid an invalid cut point", () => {
		const snapBranch = [
			makeMessageEntry("e1", null, "user"),
			{
				type: "message",
				id: "e2",
				parentId: "e1",
				timestamp: "2026-01-01T00:00:01.000Z",
				message: {
					role: "assistant" as const,
					content: [
						{ type: "toolCall" as const, id: "call_e3", name: "read", arguments: {} },
					],
					timestamp: 2,
				},
			},
		];
		const candidate = makeCandidate(snapBranch, null);
		const currentBranch = [
			...snapBranch,
			makeMessageEntry("e3", "e2", "toolResult"),
			makeMessageEntry("e4", "e3", "assistant"),
		];

		const res = resolveAsyncInstall(candidate, currentBranch, "openai/gpt-5");
		assert.equal(res.valid, true);
		assert.equal(res.firstKeptEntryId, "e2");
		assert.equal(res.liveSuffixEntryCount, 2);
	});

	it("invalidates when a live context_edit targets an entry inside the snapshot prefix", () => {
		const snapBranch = [
			makeMessageEntry("e1", null, "user"),
			makeMessageEntry("e2", "e1", "assistant"),
		];
		const candidate = makeCandidate(snapBranch, "e2");
		const currentBranch: SessionEntryLike[] = [
			...snapBranch,
			{
				type: "context_edit",
				id: "edit1",
				parentId: "e2",
				timestamp: "2026-01-01T00:01:00.000Z",
				targetId: "e1",
				replacement: { content: "edited" },
			},
		];

		const res = resolveAsyncInstall(candidate, currentBranch, "openai/gpt-5");
		assert.deepEqual(res, {
			valid: false,
			invalidReason: "snapshot_edited",
			firstKeptEntryId: null,
			liveSuffixEntryCount: 1,
		});
	});

	it("walks past metadata and toolResult to the matching assistant on retain-none", () => {
		const snapBranch = [
			makeMessageEntry("e1", null, "user"),
			{
				type: "message",
				id: "e2",
				parentId: "e1",
				timestamp: "2026-01-01T00:00:01.000Z",
				message: {
					role: "assistant" as const,
					content: [
						{ type: "toolCall" as const, id: "call_e4", name: "read", arguments: {} },
					],
					timestamp: 2,
				},
			},
		];
		const candidate = makeCandidate(snapBranch, null);
		const currentBranch: SessionEntryLike[] = [
			...snapBranch,
			{
				type: "custom",
				id: "meta1",
				parentId: "e2",
				timestamp: "2026-01-01T00:00:02.000Z",
				customType: "notice",
				data: {},
			},
			makeMessageEntry("e4", "meta1", "toolResult"),
		];

		const res = resolveAsyncInstall(candidate, currentBranch, "openai/gpt-5");
		assert.deepEqual(res, {
			valid: true,
			firstKeptEntryId: "e2",
			liveSuffixEntryCount: 2,
		});
	});

	it("invalidates retain-none live suffix with an orphan toolResult", () => {
		const snapBranch = [makeMessageEntry("e1", null, "user")];
		const candidate = makeCandidate(snapBranch, null);
		const currentBranch: SessionEntryLike[] = [
			...snapBranch,
			{
				type: "custom",
				id: "meta1",
				parentId: "e1",
				timestamp: "2026-01-01T00:00:02.000Z",
				customType: "notice",
				data: {},
			},
			makeMessageEntry("e4", "meta1", "toolResult"),
		];

		const res = resolveAsyncInstall(candidate, currentBranch, "openai/gpt-5");
		assert.deepEqual(res, {
			valid: false,
			invalidReason: "orphan_tool_result",
			firstKeptEntryId: null,
			liveSuffixEntryCount: 2,
		});
	});

	it("preserves planned firstKeptEntryId when live suffix grows after planned suffix", () => {
		const snapBranch = [
			makeMessageEntry("e1", null, "user"),
			makeMessageEntry("e2", "e1", "assistant"),
			makeMessageEntry("e3", "e2", "user"),
			makeMessageEntry("e4", "e3", "assistant"),
		];
		const candidate = makeCandidate(snapBranch, "e3");
		const currentBranch = [
			...snapBranch,
			makeMessageEntry("e5", "e4", "user"),
			makeMessageEntry("e6", "e5", "assistant"),
		];

		const res = resolveAsyncInstall(candidate, currentBranch, "openai/gpt-5");
		assert.deepEqual(res, {
			valid: true,
			firstKeptEntryId: "e3",
			liveSuffixEntryCount: 2,
		});
	});

	it("invalidates when model changes", () => {
		const branch = [makeMessageEntry("e1", null, "user")];
		const candidate = makeCandidate(branch, null, "openai/gpt-5");

		const res = resolveAsyncInstall(candidate, branch, "anthropic/claude-sonnet-4");
		assert.equal(res.valid, false);
		assert.equal(res.invalidReason, "model_changed");
	});

	it("invalidates when branch diverges and snapshotLeafId is missing", () => {
		const snapBranch = [
			makeMessageEntry("e1", null, "user"),
			makeMessageEntry("e2", "e1", "assistant"),
		];
		const candidate = makeCandidate(snapBranch, null);
		const divergedBranch = [
			makeMessageEntry("e1", null, "user"),
			makeMessageEntry("e99", "e1", "assistant"),
		];

		const res = resolveAsyncInstall(candidate, divergedBranch, "openai/gpt-5");
		assert.equal(res.valid, false);
		assert.equal(res.invalidReason, "branch_diverged");
	});

	it("invalidates when prefix history before snapshotLeafId was mutated", () => {
		const snapBranch = [
			makeMessageEntry("e1", null, "user"),
			makeMessageEntry("e2", "e1", "assistant"),
			makeMessageEntry("e3", "e2", "user"),
		];
		const candidate = makeCandidate(snapBranch, "e2");
		const mutatedBranch = [
			makeMessageEntry("e1", null, "user"),
			makeMessageEntry("e2_alt", "e1", "assistant"),
			makeMessageEntry("e3", "e2_alt", "user"),
		];

		const res = resolveAsyncInstall(candidate, mutatedBranch, "openai/gpt-5");
		assert.equal(res.valid, false);
		assert.equal(res.invalidReason, "history_mutated");
	});

	it("invalidates when an intervening compaction entry exists in live suffix", () => {
		const snapBranch = [
			makeMessageEntry("e1", null, "user"),
			makeMessageEntry("e2", "e1", "assistant"),
		];
		const candidate = makeCandidate(snapBranch, null);
		const currentBranch: SessionEntryLike[] = [
			...snapBranch,
			{
				type: "compaction",
				id: "c1",
				parentId: "e2",
				timestamp: "2026-01-01T00:01:00.000Z",
				summary: "already compacted",
				firstKeptEntryId: "e2",
			},
			makeMessageEntry("e3", "c1", "user"),
		];

		const res = resolveAsyncInstall(candidate, currentBranch, "openai/gpt-5");
		assert.equal(res.valid, false);
		assert.equal(res.invalidReason, "already_compacted");
	});
});

describe("AsyncCompactor", () => {
	it("deduplicates identical snapshots while running and while ready", async () => {
		const compactor = new AsyncCompactor();
		const branch = [makeMessageEntry("e1", null, "user"), makeMessageEntry("e2", "e1", "assistant")];
		const snapshot = makeSnapshot(branch, "e2");
		const gate = deferred<{ formattedSummary: string; details: CodexCompactionDetails }>();
		const states: string[] = [];
		let executeCalls = 0;

		const started1 = compactor.start({
			snapshot,
			now: () => 5000,
			onStateChange: (s) => states.push(s),
			execute: async () => {
				executeCalls++;
				return await gate.promise;
			},
		});
		assert.equal(started1, true);
		assert.equal(compactor.getVisualState(), "running");
		assert.equal(compactor.hasInFlight(), true);

		// Duplicate while in-flight should be ignored
		const started2 = compactor.start({
			snapshot,
			execute: async () => {
				executeCalls++;
				return { formattedSummary: "dup", details: makeDetails() };
			},
		});
		assert.equal(started2, false);
		assert.equal(executeCalls, 1);

		gate.resolve({ formattedSummary: "done summary", details: makeDetails() });
		const candidate = await compactor.waitForPending();
		assert.ok(candidate);
		assert.equal(candidate.formattedSummary, "done summary");
		assert.equal(candidate.createdAt, 5000);
		assert.equal(compactor.getVisualState(), "ready");
		assert.equal(compactor.hasReadyCandidate(), true);
		assert.equal(compactor.hasInFlight(), false);

		// Duplicate while ready should also be ignored
		const started3 = compactor.start({
			snapshot,
			execute: async () => {
				executeCalls++;
				return { formattedSummary: "dup2", details: makeDetails() };
			},
		});
		assert.equal(started3, false);
		assert.equal(executeCalls, 1);

		assert.deepEqual(states, ["running", "ready"]);

		// Peek does not consume; take consumes and transitions back to idle
		assert.equal(compactor.peekReadyCandidate()?.formattedSummary, "done summary");
		const taken = compactor.takeReadyCandidate();
		assert.equal(taken?.formattedSummary, "done summary");
		assert.equal(compactor.peekReadyCandidate(), null);
		assert.equal(compactor.getVisualState(), "idle");
	});

	it("cancels stale in-flight job when superseded by a newer snapshot", async () => {
		const compactor = new AsyncCompactor();
		const branch1 = [makeMessageEntry("e1", null, "user")];
		const branch2 = [...branch1, makeMessageEntry("e2", "e1", "assistant")];

		const gate1 = deferred<{ formattedSummary: string; details: CodexCompactionDetails }>();
		const gate2 = deferred<{ formattedSummary: string; details: CodexCompactionDetails }>();
		let firstAborted = false;

		compactor.start({
			snapshot: makeSnapshot(branch1, null),
			execute: async (signal) => {
				signal.addEventListener("abort", () => {
					firstAborted = true;
				});
				return await gate1.promise;
			},
		});

		const started2 = compactor.start({
			snapshot: makeSnapshot(branch2, "e2"),
			execute: async () => await gate2.promise,
		});

		assert.equal(started2, true);
		assert.equal(firstAborted, true);

		// Late resolution of job 1 must be ignored
		gate1.resolve({ formattedSummary: "stale", details: makeDetails() });
		await Promise.resolve();
		assert.equal(compactor.peekReadyCandidate(), null);
		assert.equal(compactor.getVisualState(), "running");

		// Job 2 resolves and becomes ready
		gate2.resolve({ formattedSummary: "fresh", details: makeDetails() });
		const ready = await compactor.waitForPending();
		assert.equal(ready?.formattedSummary, "fresh");
		assert.equal(compactor.getVisualState(), "ready");
	});

	it("aborts in-flight job and clears ready candidate on cancel/shutdown", async () => {
		const compactor = new AsyncCompactor();
		const branch = [makeMessageEntry("e1", null, "user")];
		const gate = deferred<{ formattedSummary: string; details: CodexCompactionDetails }>();
		const states: string[] = [];
		let aborted = false;

		compactor.start({
			snapshot: makeSnapshot(branch, null),
			onStateChange: (s) => states.push(s),
			execute: async (signal) => {
				signal.addEventListener("abort", () => {
					aborted = true;
				});
				return await gate.promise;
			},
		});

		compactor.cancel("shutdown");
		assert.equal(aborted, true);
		assert.equal(compactor.getVisualState(), "idle");
		assert.equal(compactor.hasInFlight(), false);
		assert.equal(compactor.hasReadyCandidate(), false);
		assert.deepEqual(states, ["running", "idle"]);

		// Resolving after cancel must not populate readyCandidate
		gate.resolve({ formattedSummary: "too late", details: makeDetails() });
		await Promise.resolve();
		assert.equal(compactor.peekReadyCandidate(), null);
	});

	it("swallows background errors gracefully without unhandled rejections", async () => {
		const compactor = new AsyncCompactor();
		const branch = [makeMessageEntry("e1", null, "user")];
		const states: string[] = [];

		compactor.start({
			snapshot: makeSnapshot(branch, null),
			onStateChange: (s) => states.push(s),
			execute: async () => {
				throw new Error("Transient provider 503");
			},
		});

		const result = await compactor.waitForPending();
		assert.equal(result, null);
		assert.equal(compactor.getVisualState(), "idle");
		assert.equal(compactor.hasInFlight(), false);
		assert.equal(compactor.hasReadyCandidate(), false);
		assert.deepEqual(states, ["running", "idle"]);
	});

	it("waitForPending respects timeout and returns ready candidate once complete", async () => {
		const compactor = new AsyncCompactor();
		const branch = [makeMessageEntry("e1", null, "user")];
		const gate = deferred<{ formattedSummary: string; details: CodexCompactionDetails }>();

		compactor.start({
			snapshot: makeSnapshot(branch, null),
			execute: async () => await gate.promise,
		});

		// Times out cleanly before gate resolves
		const timedOut = await compactor.waitForPending(15);
		assert.equal(timedOut, null);
		assert.equal(compactor.hasInFlight(), true);

		// Once resolved, waitForPending returns the candidate immediately
		gate.resolve({ formattedSummary: "eventually ready", details: makeDetails() });
		const resolved = await compactor.waitForPending(100);
		assert.equal(resolved?.formattedSummary, "eventually ready");

		// Calling waitForPending again returns the already-ready candidate immediately
		const immediate = await compactor.waitForPending(1);
		assert.equal(immediate?.formattedSummary, "eventually ready");
	});

	it("invokes onDiscard for cancelled or superseded completed summaries but not for taken ones", async () => {
		const compactor = new AsyncCompactor();
		const branch1 = [makeMessageEntry("e1", null, "user")];
		const branch2 = [...branch1, makeMessageEntry("e2", "e1", "assistant")];
		const discarded: Array<{ reason: string; totalTokens?: number }> = [];
		const usage1 = { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120 };
		const usage2 = { input: 200, output: 30, cacheRead: 0, cacheWrite: 0, totalTokens: 230 };

		// 1. Ready candidate cancelled -> triggers onDiscard
		compactor.start({
			snapshot: makeSnapshot(branch1, null),
			execute: async () => ({ formattedSummary: "s1", usage: usage1, details: makeDetails() }),
			onDiscard: (d) => discarded.push({ reason: d.reason, totalTokens: d.usage?.totalTokens }),
		});
		await compactor.waitForPending();
		compactor.cancel("model_select");
		assert.deepEqual([...discarded], [{ reason: "model_select", totalTokens: 120 }]);

		// 2. Ready candidate taken -> must NOT trigger onDiscard
		compactor.start({
			snapshot: makeSnapshot(branch1, null),
			execute: async () => ({ formattedSummary: "s2", usage: usage2, details: makeDetails() }),
			onDiscard: (d) => discarded.push({ reason: d.reason, totalTokens: d.usage?.totalTokens }),
		});
		await compactor.waitForPending();
		assert.ok(compactor.takeReadyCandidate());
		compactor.cancel("after_take");
		assert.equal(discarded.length, 1);

		// 3. In-flight job resolves after being superseded -> triggers onDiscard
		const gate = deferred<{
			formattedSummary: string;
			usage?: typeof usage1;
			details: CodexCompactionDetails;
		}>();
		compactor.start({
			snapshot: makeSnapshot(branch1, null),
			execute: async () => await gate.promise,
			onDiscard: (d) => discarded.push({ reason: d.reason, totalTokens: d.usage?.totalTokens }),
		});
		compactor.start({
			snapshot: makeSnapshot(branch2, null),
			execute: async () => ({ formattedSummary: "s3", details: makeDetails() }),
		});
		gate.resolve({ formattedSummary: "late", usage: usage1, details: makeDetails() });
		await new Promise((r) => setTimeout(r, 10));
		assert.deepEqual(discarded.at(-1), { reason: "superseded", totalTokens: 120 });
	});
});

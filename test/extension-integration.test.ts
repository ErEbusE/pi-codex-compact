import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildSimpleProjection } from "../src/history-retention.ts";
import { createCodexCompactExtension } from "../src/index.ts";
import { WINDOW_STATE_CUSTOM_TYPE } from "../src/token-window.ts";
import type {
	AgentLikeMessage,
	AssistantLikeMessage,
	CodexCompactConfig,
	CodexCompactionDetails,
	ModelLike,
	SessionEntryLike,
	TokenUsage,
	ToolLike,
	WindowState,
} from "../src/types.ts";
import {
	CUSTOM_FOOTER_EVENTS,
	CUSTOM_FOOTER_ITEM_ID,
	CUSTOM_FOOTER_SOURCE,
	STATUS_KEY,
} from "../src/ui-status.ts";

interface RecordedStreamCall {
	model: ModelLike;
	context: {
		systemPrompt?: string;
		messages: unknown[];
		tools?: ToolLike[];
	};
	options: {
		toolChoice?: string;
		sessionId?: string;
		cacheRetention?: string;
		reasoning?: string;
		signal?: AbortSignal;
		onResponse?: (response: unknown) => void;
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

function makeUsage(input: number, output = 200, cacheRead = 0): TokenUsage {
	return {
		input,
		output,
		cacheRead,
		cacheWrite: 0,
		totalTokens: input + output + cacheRead,
	};
}

interface MockEventBus {
	on(event: string, cb: (payload: unknown) => void): () => void;
	emit(event: string, payload?: unknown): void;
	emitted: Array<{ event: string; payload: unknown }>;
}

function createMockEventBus(): MockEventBus {
	const listeners = new Map<string, Set<(payload: unknown) => void>>();
	const emitted: Array<{ event: string; payload: unknown }> = [];
	return {
		emitted,
		on(event: string, cb: (payload: unknown) => void) {
			let set = listeners.get(event);
			if (!set) {
				set = new Set();
				listeners.set(event, set);
			}
			set.add(cb);
			return () => {
				set?.delete(cb);
			};
		},
		emit(event: string, payload?: unknown) {
			emitted.push({ event, payload });
			const set = listeners.get(event);
			if (!set) return;
			for (const cb of [...set]) {
				cb(payload);
			}
		},
	};
}

function createMockPiHarness(options: {
	model?: ModelLike;
	configOverride?: Partial<CodexCompactConfig>;
	systemPrompt?: string;
	tools?: ToolLike[];
	events?: MockEventBus;
	nativeAutoCompact?: boolean;
	projectTrusted?: boolean;
	onStreamSimple?: (call: RecordedStreamCall) => Promise<AssistantLikeMessage>;
} = {}) {
	const tempDir = mkdtempSync(join(tmpdir(), "pi-codex-compact-int-"));
	const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
	const commands = new Map<
		string,
		{
			description?: string;
			getArgumentCompletions?: (prefix: string) => unknown;
			handler: (args: string, ctx: any) => Promise<void>;
		}
	>();
	const branchEntries: SessionEntryLike[] = [];
	const appendedUsages: Array<any> = [];
	const streamCalls: RecordedStreamCall[] = [];
	const notifications: Array<{ message: string; level: string }> = [];
	const statusByKey = new Map<string, string | undefined>();
	const compactCalls: Array<{ customInstructions?: string } | undefined> = [];
	let idSeq = 0;
	let idle = true;
	let shutdownEmitted = false;
	let nativeAutoCompact = options.nativeAutoCompact ?? true;
	let currentModel: ModelLike | undefined = options.model ?? {
		provider: "openai",
		id: "gpt-5",
		contextWindow: 100_000,
	};
	const tools: ToolLike[] = options.tools ?? [
		{ name: "read", description: "Read a file", parameters: { type: "object" } },
		{ name: "edit", description: "Edit a file", parameters: { type: "object" } },
	];

	let fakeNow = 1_700_000_000_000;
	const pendingCompactions: Promise<void>[] = [];
	let nextCompactError: Error | null = null;

	function nextId(prefix = "e"): string {
		idSeq++;
		return `${prefix}${idSeq}`;
	}

	function lastEntryId(): string | null {
		return branchEntries.length > 0 ? branchEntries[branchEntries.length - 1].id : null;
	}

	function appendMessage(message: AgentLikeMessage, explicitId?: string): SessionEntryLike {
		const entry: SessionEntryLike = {
			type: "message",
			id: explicitId ?? nextId("m"),
			parentId: lastEntryId(),
			timestamp: new Date(fakeNow++).toISOString(),
			message,
		};
		branchEntries.push(entry);
		return entry;
	}

	function appendCustomEntry(customType: string, data: unknown): SessionEntryLike {
		const entry: SessionEntryLike = {
			type: "custom",
			id: nextId("x"),
			parentId: lastEntryId(),
			timestamp: new Date(fakeNow++).toISOString(),
			customType,
			data,
		};
		branchEntries.push(entry);
		return entry;
	}

	function applyBoundaryDrafts(drafts: any[] | undefined): SessionEntryLike[] {
		if (!Array.isArray(drafts) || drafts.length === 0) {
			return [];
		}
		const appended: SessionEntryLike[] = [];
		for (const draft of drafts) {
			if (draft.type === "compaction") {
				const entry: SessionEntryLike = {
					type: "compaction",
					id: nextId("c"),
					parentId: lastEntryId(),
					timestamp: new Date(fakeNow++).toISOString(),
					summary: draft.summary,
					firstKeptEntryId: draft.firstKeptEntryId,
					details: draft.details,
					usage: draft.usage,
					fromHook: true,
				};
				branchEntries.push(entry);
				appended.push(entry);
			} else if (draft.type === "custom") {
				appended.push(appendCustomEntry(draft.customType, draft.data));
			}
		}
		return appended;
	}

	async function emit(eventName: string, event: any): Promise<any> {
		const list = handlers.get(eventName) ?? [];
		let lastResult: any = undefined;
		for (const handler of list) {
			const result = await handler(event, ctx);
			if (result !== undefined) {
				lastResult = result;
			}
		}
		return lastResult;
	}

	const defaultStreamHandler = async (call: RecordedStreamCall): Promise<AssistantLikeMessage> => ({
		role: "assistant",
		content: [
			{
				type: "text",
				text: `## Goal\nSummary by ${call.model.provider}/${call.model.id}\n\n## Next Steps\n1. Continue`,
			},
		],
		stopReason: "stop",
		usage: makeUsage(1500, 300, 1200),
		timestamp: fakeNow++,
	});

	const ctx: any = {
		cwd: tempDir,
		hasUI: true,
		mode: "tui",
		thinkingLevel: "high",
		signal: undefined,
		get model() {
			return currentModel;
		},
		set model(value: ModelLike | undefined) {
			currentModel = value;
		},
		ui: {
			setStatus(key: string, value: string | undefined) {
				statusByKey.set(key, value);
			},
			notify(message: string, level = "info") {
				notifications.push({ message, level });
			},
		},
		isIdle() {
			return idle;
		},
		isProjectTrusted() {
			return options.projectTrusted ?? true;
		},
		getSystemPrompt() {
			return options.systemPrompt ?? "You are Pi, a coding assistant.";
		},
		getContextUsage() {
			return undefined;
		},
		sessionManager: {
			getCwd() {
				return ctx.cwd;
			},
			getBranch() {
				return [...branchEntries];
			},
			getSessionId() {
				return "session-test-001";
			},
		},
		modelRegistry: {
			streamSimple(model: ModelLike, context: any, callOptions: any) {
				const recorded: RecordedStreamCall = { model, context, options: callOptions ?? {} };
				streamCalls.push(recorded);
				const handler = options.onStreamSimple ?? defaultStreamHandler;
				return {
					result: () => handler(recorded),
				};
			},
		},
		compact(compactOptions?: {
			customInstructions?: string;
			onError?: (error: unknown) => void;
		}) {
			compactCalls.push(compactOptions);
			if (nextCompactError) {
				const error = nextCompactError;
				nextCompactError = null;
				compactOptions?.onError?.(error);
				return;
			}
			const job = (async () => {
				const controller = new AbortController();
				const beforeResult = await emit("session_before_compact", {
					type: "session_before_compact",
					preparation: {},
					branchEntries: [...branchEntries],
					customInstructions: compactOptions?.customInstructions,
					reason: "manual",
					willRetry: false,
					signal: controller.signal,
				});
				if (beforeResult?.compaction) {
					const compactionEntry: SessionEntryLike = {
						type: "compaction",
						id: nextId("c"),
						parentId: lastEntryId(),
						timestamp: new Date(fakeNow++).toISOString(),
						summary: beforeResult.compaction.summary,
						firstKeptEntryId: beforeResult.compaction.firstKeptEntryId,
						tokensBefore: beforeResult.compaction.tokensBefore,
						details: beforeResult.compaction.details,
						usage: beforeResult.compaction.usage,
						fromHook: true,
					};
					branchEntries.push(compactionEntry);
					await emit("session_compact", {
						type: "session_compact",
						compactionEntry,
						fromExtension: true,
						reason: "manual",
						willRetry: false,
					});
				}
			})();
			pendingCompactions.push(job);
		},
	};

	const pi = {
		...(options.events ? { events: options.events } : {}),
		on(eventName: string, handler: (event: any, ctx: any) => any) {
			const existing = handlers.get(eventName) ?? [];
			existing.push(handler);
			handlers.set(eventName, existing);
			return () => {
				const list = handlers.get(eventName) ?? [];
				handlers.set(
					eventName,
					list.filter((h) => h !== handler),
				);
			};
		},
		registerCommand(
			name: string,
			cmd: {
				description?: string;
				getArgumentCompletions?: (prefix: string) => unknown;
				handler: (args: string, ctx: any) => Promise<void>;
			},
		) {
			commands.set(name, cmd);
		},
		appendEntry(customType: string, data: unknown) {
			appendCustomEntry(customType, data);
		},
		appendUsage(record: unknown) {
			appendedUsages.push(record);
		},
		getActiveTools() {
			return tools.map((t) => t.name);
		},
		getAllTools() {
			return tools;
		},
		getSettings() {
			return {
				compaction: {
					enabled: nativeAutoCompact,
				},
			};
		},
	};

	const extension = createCodexCompactExtension({
		configOverride: options.configOverride,
		agentDir: tempDir,
		now: () => fakeNow++,
	});
	extension(pi);

	return {
		ctx,
		pi,
		tempDir,
		commands,
		branchEntries,
		appendedUsages,
		streamCalls,
		notifications,
		statusByKey,
		compactCalls,
		appendMessage,
		appendCustomEntry,
		emit,
		setIdle(value: boolean) {
			idle = value;
		},
		setNativeAutoCompact(value: boolean, writeSettingsFile = false) {
			nativeAutoCompact = value;
			if (writeSettingsFile) {
				writeFileSync(
					join(tempDir, "settings.json"),
					JSON.stringify({ compaction: { enabled: value } }),
					"utf8",
				);
			}
		},
		failNextCompact(error: Error) {
			nextCompactError = error;
		},
		async flushCompactions() {
			while (pendingCompactions.length > 0) {
				const job = pendingCompactions.shift()!;
				await job;
			}
		},
		async emitSessionStart() {
			return await emit("session_start", { type: "session_start", reason: "startup" });
		},
		async emitSessionBeforeCompact(args: {
			reason?: "manual" | "threshold" | "overflow";
			customInstructions?: string;
			signal?: AbortSignal;
		} = {}) {
			return await emit("session_before_compact", {
				type: "session_before_compact",
				preparation: {},
				branchEntries: [...branchEntries],
				customInstructions: args.customInstructions,
				reason: args.reason ?? "manual",
				willRetry: false,
				signal: args.signal ?? new AbortController().signal,
			});
		},
		async emitSessionCompact(compactionEntry: SessionEntryLike, reason: "manual" | "threshold" | "overflow" = "manual") {
			return await emit("session_compact", {
				type: "session_compact",
				compactionEntry,
				fromExtension: true,
				reason,
				willRetry: false,
			});
		},
		async emitTurnEnd(args: {
			message: AssistantLikeMessage;
			toolResults?: unknown[];
			outcome?: "completed" | "aborted" | "error";
			canContinue?: boolean;
			pendingMessages?: unknown[];
		}) {
			const result = await emit("turn_end", {
				type: "turn_end",
				turnIndex: 1,
				message: args.message,
				toolResults: args.toolResults ?? [],
				messageEntryId: lastEntryId() ?? "m0",
				toolResultEntryIds: [],
				entries: [],
				continue: false,
				outcome: args.outcome ?? "completed",
				context: {
					contextEntries: buildSimpleProjection(branchEntries),
					contextMessages: [],
					llmMessages: [],
					pendingMessages: args.pendingMessages ?? [],
					canContinue: args.canContinue ?? false,
				},
			});
			if (result?.entries) {
				applyBoundaryDrafts(result.entries);
			}
			return result;
		},
		async emitAgentBeforeSettle(args: {
			outcome?: "completed" | "aborted" | "error";
			pendingMessages?: unknown[];
		} = {}) {
			const result = await emit("agent_before_settle", {
				type: "agent_before_settle",
				entries: [],
				continue: false,
				outcome: args.outcome ?? "completed",
				context: {
					contextEntries: buildSimpleProjection(branchEntries),
					contextMessages: [],
					llmMessages: [],
					pendingMessages: args.pendingMessages ?? [],
					canContinue: false,
				},
			});
			if (result?.entries) {
				applyBoundaryDrafts(result.entries);
			}
			return result;
		},
		async emitModelSelect(nextModel: ModelLike, source: "set" | "cycle" | "restore" = "set") {
			const previousModel = currentModel;
			currentModel = nextModel;
			return await emit("model_select", {
				type: "model_select",
				model: nextModel,
				previousModel,
				source,
			});
		},
		async emitSessionTree(newEntries: SessionEntryLike[]) {
			branchEntries.length = 0;
			branchEntries.push(...newEntries);
			return await emit("session_tree", {
				type: "session_tree",
				newLeafId: lastEntryId(),
				oldLeafId: null,
			});
		},
		async emitSessionShutdown() {
			shutdownEmitted = true;
			return await emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
		},
		async runCommand(name: string, args = "") {
			const cmd = commands.get(name);
			assert.ok(cmd, `Command ${name} not registered`);
			await cmd.handler(args, ctx);
		},
		cleanup() {
			if (!shutdownEmitted) {
				shutdownEmitted = true;
				for (const handler of handlers.get("session_shutdown") ?? []) {
					handler({ type: "session_shutdown", reason: "quit" }, ctx);
				}
			}
			rmSync(tempDir, { recursive: true, force: true });
		},
	};
}

describe("pi-codex-compact extension integration", () => {
	it("1. session_before_compact produces cache-friendly hybrid compaction with user goals and tracked files", async () => {
		const h = createMockPiHarness({
			configOverride: {
				keepRecentTokens: 100,
				retainedUserMessagesMaxTokens: 2000,
				cacheFriendlyPrefix: true,
			},
		});
		try {
			await h.emitSessionStart();

			h.appendMessage({
				role: "user",
				content: "Please inspect src/config.ts and update src/index.ts to fix retries.",
				timestamp: 1,
			});
			h.appendMessage({
				role: "assistant",
				content: [
					{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "src/config.ts" } },
					{ type: "toolCall", id: "tc2", name: "edit", arguments: { path: "src/index.ts" } },
				],
				stopReason: "toolUse",
				usage: makeUsage(4000, 300),
				timestamp: 2,
			});
			h.appendMessage({
				role: "toolResult",
				toolCallId: "tc1",
				toolName: "read",
				content: [{ type: "text", text: "config contents ".repeat(60) }],
				timestamp: 3,
			});
			h.appendMessage({
				role: "toolResult",
				toolCallId: "tc2",
				toolName: "edit",
				content: [{ type: "text", text: "edited ok ".repeat(60) }],
				timestamp: 4,
			});
			const recentUser = h.appendMessage({
				role: "user",
				content: "Now run tests.",
				timestamp: 5,
			});
			h.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "Running tests." }],
				stopReason: "stop",
				usage: makeUsage(5000, 100),
				timestamp: 6,
			});

			const result = await h.emitSessionBeforeCompact({ reason: "manual" });
			assert.ok(result?.compaction);
			assert.equal(h.streamCalls.length, 1);

			const call = h.streamCalls[0];
			assert.equal(call.options.toolChoice, undefined);
			assert.equal("toolChoice" in call.options, false);
			assert.equal(call.options.sessionId, "session-test-001");
			assert.equal(call.context.systemPrompt, "You are Pi, a coding assistant.");
			assert.equal(call.context.tools?.length, 2);

			const expectedConfigPath = join(h.tempDir, "src/config.ts");
			const expectedIndexPath = join(h.tempDir, "src/index.ts");
			const summary: string = result.compaction.summary;
			assert.match(summary, /<retained-user-goals>/);
			assert.match(summary, /Please inspect src\/config\.ts and update src\/index\.ts/);
			assert.ok(summary.includes(`Relative paths below are relative to ${h.tempDir}`));
			assert.ok(summary.includes("<read-files>\nsrc/config.ts\n</read-files>"));
			assert.ok(summary.includes("<modified-files>\nsrc/index.ts\n</modified-files>"));
			assert.equal(result.compaction.firstKeptEntryId, recentUser.id);

			const details = result.compaction.details as CodexCompactionDetails;
			assert.equal(details.source, "pi-codex-compact");
			assert.equal(details.strategy, "same_prefix_cache_friendly");
			assert.equal(details.triggerPhase, "manual");
			assert.deepEqual(details.readFiles, [expectedConfigPath]);
			assert.deepEqual(details.modifiedFiles, [expectedIndexPath]);
			assert.equal(details.retainedUserGoalCount, 1);
		} finally {
			h.cleanup();
		}
	});

	it("2. turn_end mid-turn threshold triggers sync compaction via BoundaryResult and advances WindowState", async () => {
		const h = createMockPiHarness({
			model: { provider: "openai", id: "gpt-5", contextWindow: 100_000 },
			configOverride: {
				autoCompactPercent: 90,
				hardWindowPercent: 95,
				keepRecentTokens: 100,
				asyncEnabled: false,
			},
		});
		try {
			await h.emitSessionStart();

			h.appendMessage({ role: "user", content: "Initial big goal " + "x".repeat(1200), timestamp: 1 });
			const assistantMsg: AssistantLikeMessage = {
				role: "assistant",
				content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "README.md" } }],
				stopReason: "toolUse",
				usage: makeUsage(91_000, 500),
				timestamp: 2,
			};
			h.appendMessage(assistantMsg);
			const toolResMsg = {
				role: "toolResult" as const,
				toolCallId: "tc1",
				toolName: "read",
				content: [{ type: "text" as const, text: "readme" }],
				timestamp: 3,
			};
			h.appendMessage(toolResMsg);

			const boundary = await h.emitTurnEnd({
				message: assistantMsg,
				toolResults: [toolResMsg],
			});

			assert.ok(boundary?.entries?.length === 2);
			assert.equal(boundary.entries[0].type, "compaction");
			assert.equal(boundary.entries[1].type, "custom");
			assert.equal(boundary.entries[1].customType, WINDOW_STATE_CUSTOM_TYPE);

			const persistedWindow = boundary.entries[1].data as WindowState;
			assert.equal(persistedWindow.windowNumber, 1);
			assert.equal(persistedWindow.prefillBaselineTokens, null);

			const compactionEntry = h.branchEntries.find((e) => e.type === "compaction");
			assert.ok(compactionEntry);
			const details = compactionEntry.details as CodexCompactionDetails;
			assert.equal(details.triggerPhase, "mid_turn");
			assert.equal(details.windowNumber, 1);
		} finally {
			h.cleanup();
		}
	});

	it("3. BodyAfterPrefix avoids thrashing after large baseline prefix while hardWindowPercent enforces ceiling", async () => {
		const h = createMockPiHarness({
			model: { provider: "openai", id: "gpt-5", contextWindow: 100_000 },
			configOverride: {
				scope: "body_after_prefix",
				autoCompactPercent: 90,
				bodyAfterPrefixTokenLimit: 20_000,
				hardWindowPercent: 95,
				asyncEnabled: false,
				keepRecentTokens: 100,
			},
		});
		try {
			await h.emitSessionStart();

			// Turn 1 locks server prefill baseline at 85,000 tokens
			h.appendMessage({ role: "user", content: "Large prompt " + "a".repeat(1000), timestamp: 1 });
			const turn1Msg: AssistantLikeMessage = {
				role: "assistant",
				content: [{ type: "text", text: "Turn 1 reply" }],
				stopReason: "stop",
				usage: makeUsage(85_000, 400),
				timestamp: 2,
			};
			h.appendMessage(turn1Msg);
			const b1 = await h.emitTurnEnd({ message: turn1Msg, canContinue: true });
			assert.equal(b1, undefined);
			assert.equal(h.streamCalls.length, 0);

			// Turn 2: 92,000 tokens (> 90% total, but only +7,000 net growth < 20,000 and < 95,000 hard limit)
			h.appendMessage({ role: "user", content: "Follow up " + "b".repeat(800), timestamp: 3 });
			const turn2Msg: AssistantLikeMessage = {
				role: "assistant",
				content: [{ type: "text", text: "Turn 2 reply" }],
				stopReason: "stop",
				usage: makeUsage(91_600, 400),
				timestamp: 4,
			};
			h.appendMessage(turn2Msg);
			const b2 = await h.emitTurnEnd({ message: turn2Msg, canContinue: true });
			assert.equal(b2, undefined, "BodyAfterPrefix should not thrash at 92k when net growth is only 7k");
			assert.equal(h.streamCalls.length, 0);

			// Turn 3: 96,000 tokens (>= 95% hardWindowPercent ceiling) -> MUST compact!
			h.appendMessage({ role: "user", content: "Another step " + "c".repeat(800), timestamp: 5 });
			const turn3Msg: AssistantLikeMessage = {
				role: "assistant",
				content: [{ type: "text", text: "Turn 3 reply" }],
				stopReason: "stop",
				usage: makeUsage(95_600, 400),
				timestamp: 6,
			};
			h.appendMessage(turn3Msg);
			const b3 = await h.emitTurnEnd({ message: turn3Msg, canContinue: true });
			assert.ok(b3?.entries?.some((d: any) => d.type === "compaction"), "Hard ceiling must force compaction");
			assert.equal(h.streamCalls.length, 1);
		} finally {
			h.cleanup();
		}
	});

	it("4. Speculative async compaction starts at 75%, runs concurrently, and installs preserving live suffix", async () => {
		const asyncGate = deferred<AssistantLikeMessage>();
		const h = createMockPiHarness({
			model: { provider: "openai", id: "gpt-5", contextWindow: 100_000 },
			configOverride: {
				autoCompactPercent: 90,
				hardWindowPercent: 95,
				asyncEnabled: true,
				asyncThresholdPercent: 75,
				keepRecentTokens: 0, // retain-none at snapshot time so live suffix anchor is crystal clear
			},
			onStreamSimple: async () => await asyncGate.promise,
		});
		try {
			await h.emitSessionStart();

			h.appendMessage({ role: "user", content: "Original task", timestamp: 1 });
			const turn1Msg: AssistantLikeMessage = {
				role: "assistant",
				content: [{ type: "text", text: "Working on original task" }],
				stopReason: "stop",
				usage: makeUsage(77_000, 400),
				timestamp: 2,
			};
			h.appendMessage(turn1Msg);

			// Turn 1 hits 77.4% (>= 75%, < 90%) -> launches background compaction without blocking
			const b1 = await h.emitTurnEnd({ message: turn1Msg, canContinue: true });
			assert.equal(b1, undefined);
			assert.equal(h.streamCalls.length, 1);
			assert.equal(h.statusByKey.get(STATUS_KEY), "77.4%/100k (auto 0 ⟳)");

			// While background compaction is running, a new turn arrives (live suffix!)
			const liveUser = h.appendMessage({ role: "user", content: "Concurrent live turn", timestamp: 3 });
			const liveAssistantMsg: AssistantLikeMessage = {
				role: "assistant",
				content: [{ type: "text", text: "Live reply during background compaction" }],
				stopReason: "stop",
				usage: makeUsage(80_000, 400),
				timestamp: 4,
			};
			h.appendMessage(liveAssistantMsg);

			// Background compaction completes now
			asyncGate.resolve({
				role: "assistant",
				content: [{ type: "text", text: "## Goal\nAsync background summary" }],
				stopReason: "stop",
				usage: makeUsage(2000, 200, 1800),
				timestamp: 5,
			});
			// Allow async promise continuation to settle
			await new Promise((resolve) => setTimeout(resolve, 10));
			assert.equal(h.statusByKey.get(STATUS_KEY), "80.4%/100k (auto 0 ✓)");

			// Next turn_end installs the ready candidate atomically with live suffix preserved!
			const early = await h.emitTurnEnd({ message: liveAssistantMsg, canContinue: true });
			assert.equal(early, undefined, "ready is not a mid-turn trigger at 80%");
			const b2 = await h.emitAgentBeforeSettle();
			assert.ok(b2?.entries?.length === 2);
			const compactionDraft = b2.entries[0];
			assert.equal(compactionDraft.type, "compaction");
			assert.equal(compactionDraft.firstKeptEntryId, liveUser.id);
			assert.equal((compactionDraft.details as CodexCompactionDetails).asyncInstalled, true);
			assert.equal(h.streamCalls.length, 1, "Must reuse background summary without a second LLM call");
		} finally {
			h.cleanup();
		}
	});

	it("5. agent_before_settle runs post_turn compaction when idle and above postTurnPercent", async () => {
		const h = createMockPiHarness({
			model: { provider: "openai", id: "gpt-5", contextWindow: 100_000 },
			configOverride: {
				autoCompactPercent: 90,
				postTurnPercent: 80,
				asyncEnabled: false,
				keepRecentTokens: 100,
			},
		});
		try {
			await h.emitSessionStart();

			h.appendMessage({ role: "user", content: "Long conversation " + "z".repeat(1200), timestamp: 1 });
			const assistantMsg: AssistantLikeMessage = {
				role: "assistant",
				content: [{ type: "text", text: "All done!" }],
				stopReason: "stop",
				usage: makeUsage(82_000, 500),
				timestamp: 2,
			};
			h.appendMessage(assistantMsg);

			// Pending messages present -> agent_before_settle must skip
			const skipped = await h.emitAgentBeforeSettle({ pendingMessages: [{ role: "user", content: "wait" }] });
			assert.equal(skipped, undefined);
			assert.equal(h.streamCalls.length, 0);

			// Idle settlement -> post_turn compaction runs!
			const settled = await h.emitAgentBeforeSettle();
			assert.ok(settled?.entries?.length === 2);
			assert.equal(settled.entries[0].type, "compaction");
			const details = settled.entries[0].details as CodexCompactionDetails;
			assert.equal(details.triggerPhase, "post_turn");
			assert.equal(h.streamCalls.length, 1);
		} finally {
			h.cleanup();
		}
	});

	it("6. model_select downshift from 1M model to 128k model compacts using the previous 1M model", async () => {
		const model1M: ModelLike = {
			provider: "openai",
			id: "gpt-5-1m",
			contextWindow: 1_000_000,
		};
		const model128k: ModelLike = {
			provider: "openai",
			id: "gpt-5-mini-128k",
			contextWindow: 128_000,
		};

		const h = createMockPiHarness({
			model: model1M,
			configOverride: {
				autoCompactPercent: 90,
				modelDownshiftEnabled: true,
				keepRecentTokens: 100,
			},
		});
		try {
			await h.emitSessionStart();

			h.appendMessage({ role: "user", content: "Huge codebase analysis " + "k".repeat(1200), timestamp: 1 });
			h.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "Analyzed 180k tokens of context." }],
				stopReason: "stop",
				usage: makeUsage(180_000, 800),
				timestamp: 2,
			});

			// Switch from 1M model to 128k model while idle
			await h.emitModelSelect(model128k, "set");
			await h.flushCompactions();

			assert.equal(h.compactCalls.length, 1, "model_select downshift should trigger ctx.compact() when idle");
			assert.equal(h.streamCalls.length, 1);
			assert.equal(
				h.streamCalls[0].model.id,
				"gpt-5-1m",
				"Downshift compaction must execute on the larger previous model",
			);

			const compactionEntry = h.branchEntries.find((e) => e.type === "compaction");
			assert.ok(compactionEntry);
			const details = compactionEntry.details as CodexCompactionDetails;
			assert.equal(details.modelKey, "openai/gpt-5-1m");
		} finally {
			h.cleanup();
		}
	});

	it("7. /codex-compact slash command separates extension toggle, session auto-compact switch, status, reset-window, help, and completions", async () => {
		const h = createMockPiHarness({
			model: { provider: "openai", id: "gpt-5", contextWindow: 100_000 },
			configOverride: {
				scope: "body_after_prefix",
				autoCompactPercent: 90,
				asyncEnabled: false,
				keepRecentTokens: 100,
			},
		});
		try {
			await h.emitSessionStart();

			// Argument completions are registered
			const cmdDef = h.commands.get("codex-compact");
			assert.ok(typeof cmdDef?.getArgumentCompletions === "function");
			const rootCompletions = cmdDef!.getArgumentCompletions!("") as Array<{ value: string }>;
			assert.deepEqual(
				rootCompletions.map((i) => i.value),
				["auto", "status", "reset-window", "help"],
			);
			const autoCompletions = cmdDef!.getArgumentCompletions!("auto ") as Array<{ value: string }>;
			assert.deepEqual(
				autoCompletions.map((i) => i.value),
				["auto on", "auto off"],
			);

			// Record baseline via turn_end
			h.appendMessage({ role: "user", content: "Hello " + "x".repeat(1200), timestamp: 1 });
			const msg: AssistantLikeMessage = {
				role: "assistant",
				content: [{ type: "text", text: "Hi" }],
				stopReason: "stop",
				usage: makeUsage(25_000, 200),
				timestamp: 2,
			};
			h.appendMessage(msg);
			await h.emitTurnEnd({ message: msg });

			// status includes extension/auto-compact state and config sources
			await h.runCommand("codex-compact", "status");
			const statusMsg = h.notifications[h.notifications.length - 1].message;
			assert.match(statusMsg, /Codex Compact status/);
			assert.match(statusMsg, /Extension: enabled/);
			assert.match(statusMsg, /Auto-compact: on \(Pi \/settings\)/);
			assert.match(statusMsg, /baseline 25000/);
			assert.match(statusMsg, /Config sources:/);

			// auto off: extension stays enabled (handles manual /compact), status omits `auto`, native threshold is cancelled
			await h.runCommand("codex-compact", "auto off");
			assert.equal(h.statusByKey.get(STATUS_KEY), "25.2%/100k (0)");
			const cancelledThreshold = await h.emitSessionBeforeCompact({ reason: "threshold" });
			assert.deepEqual(cancelledThreshold, { cancel: true });
			const manualWhileAutoOff = await h.emitSessionBeforeCompact({ reason: "manual" });
			assert.ok(manualWhileAutoOff?.compaction, "Manual /compact still handled by Codex Compact when auto is off");

			// auto (no arg) toggles back on; auto on explicitly enables
			await h.runCommand("codex-compact", "auto");
			assert.equal(h.statusByKey.get(STATUS_KEY), "25.2%/100k (auto 0)");
			await h.runCommand("codex-compact", "auto on");
			assert.equal(h.statusByKey.get(STATUS_KEY), "25.2%/100k (auto 0)");

			// Bare /codex-compact toggles extension off -> hands display and compaction back to Pi built-in
			await h.runCommand("codex-compact", "");
			assert.equal(h.statusByKey.get(STATUS_KEY), undefined);
			assert.match(h.notifications[h.notifications.length - 1].message, /disabled.*Pi built-in/i);
			const bypassed = await h.emitSessionBeforeCompact({ reason: "manual" });
			assert.equal(bypassed, undefined);

			// Bare /codex-compact toggles extension back on
			await h.runCommand("codex-compact", "");
			assert.equal(h.statusByKey.get(STATUS_KEY), "25.2%/100k (auto 0)");

			// reset-window clears baseline and persists window custom entry
			await h.runCommand("codex-compact", "reset-window");
			const windowCustomEntries = h.branchEntries.filter(
				(e) => e.type === "custom" && e.customType === WINDOW_STATE_CUSTOM_TYPE,
			);
			assert.ok(windowCustomEntries.length >= 1);
			const latestWindow = windowCustomEntries[windowCustomEntries.length - 1].data as WindowState;
			assert.equal(latestWindow.prefillBaselineTokens, null);

			// help (and removed subcommands)
			await h.runCommand("codex-compact", "help");
			assert.match(h.notifications[h.notifications.length - 1].message, /Usage: \/codex-compact/);
			await h.runCommand("codex-compact", "now");
			assert.match(h.notifications[h.notifications.length - 1].message, /Usage: \/codex-compact/);

			// session_tree and session_shutdown execute cleanly
			await h.emitSessionTree(h.branchEntries.slice(0, 2));
			await h.emitSessionShutdown();
		} finally {
			h.cleanup();
		}
	});

	it("8. model_select downshift compact failure resets pending state so manual compaction uses the current model", async () => {
		const model1M: ModelLike = {
			provider: "openai",
			id: "gpt-5-1m",
			contextWindow: 1_000_000,
		};
		const model128k: ModelLike = {
			provider: "openai",
			id: "gpt-5-mini-128k",
			contextWindow: 128_000,
		};
		const h = createMockPiHarness({
			model: model1M,
			configOverride: {
				autoCompactPercent: 90,
				modelDownshiftEnabled: true,
				keepRecentTokens: 100,
			},
		});
		try {
			await h.emitSessionStart();
			h.appendMessage({ role: "user", content: "Huge task " + "k".repeat(1200), timestamp: 1 });
			h.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "Large context loaded." }],
				stopReason: "stop",
				usage: makeUsage(180_000, 800),
				timestamp: 2,
			});

			h.failNextCompact(new Error("compact failed"));
			await h.emitModelSelect(model128k, "set");
			assert.equal(h.compactCalls.length, 1);
			assert.equal(h.streamCalls.length, 0);
			assert.equal(h.branchEntries.some((e) => e.type === "compaction"), false);

			// Pending downshift flag was reset by onError, so a manual /compact uses the
			// current (small) model instead of the stale larger downshift model.
			h.ctx.compact();
			assert.equal(h.compactCalls.length, 2);
			await h.flushCompactions();
			assert.equal(h.streamCalls.length, 1);
			assert.equal(h.streamCalls[0].model.id, model128k.id);
		} finally {
			h.cleanup();
		}
	});

	it("9. model_select downshift summarizes with the old model while respecting the new model retention budget", async () => {
		const model1M: ModelLike = {
			provider: "openai",
			id: "gpt-5-1m",
			contextWindow: 1_000_000,
		};
		const model128k: ModelLike = {
			provider: "openai",
			id: "gpt-5-mini-128k",
			contextWindow: 128_000,
		};
		const h = createMockPiHarness({
			model: model1M,
			configOverride: {
				autoCompactPercent: 90,
				modelDownshiftEnabled: true,
				// Larger than 40% of the 128k target window (51,200 tokens).
				keepRecentTokens: 60_000,
			},
		});
		try {
			await h.emitSessionStart();
			h.appendMessage({ role: "user", content: "Initial goal", timestamp: 1 });
			const bigUsers: SessionEntryLike[] = [];
			for (let i = 0; i < 4; i++) {
				bigUsers.push(
					h.appendMessage({
						role: "user",
						content: `Step ${i} ` + "x".repeat(75_000),
						timestamp: 2 + i,
					}),
				);
			}
			h.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "Final analysis " + "y".repeat(1000) }],
				stopReason: "stop",
				usage: makeUsage(180_000, 800),
				timestamp: 6,
			});

			await h.emitModelSelect(model128k, "set");
			await h.flushCompactions();

			assert.equal(h.streamCalls.length, 1);
			assert.equal(
				h.streamCalls[0].model.id,
				model1M.id,
				"Summary generation must use the larger previous model",
			);
			const compactionEntry = h.branchEntries.find((e) => e.type === "compaction");
			assert.ok(compactionEntry);
			assert.equal(
				compactionEntry.firstKeptEntryId,
				bigUsers[2].id,
				"Retention must be clamped to 40% of the smaller target window",
			);
		} finally {
			h.cleanup();
		}
	});

	it("10. agent_before_settle discards a stale in-flight async result when session_tree fires mid-wait", async () => {
		const asyncGate = deferred<AssistantLikeMessage>();
		const h = createMockPiHarness({
			model: { provider: "openai", id: "gpt-5", contextWindow: 100_000 },
			configOverride: {
				autoCompactPercent: 90,
				hardWindowPercent: 95,
				postTurnPercent: 75,
				asyncEnabled: true,
				asyncThresholdPercent: 75,
				keepRecentTokens: 0,
			},
			onStreamSimple: async () => await asyncGate.promise,
		});
		try {
			await h.emitSessionStart();
			h.appendMessage({ role: "user", content: "Original long task", timestamp: 1 });
			const turnMsg: AssistantLikeMessage = {
				role: "assistant",
				content: [{ type: "text", text: "Working on original task" }],
				stopReason: "stop",
				usage: makeUsage(77_000, 400),
				timestamp: 2,
			};
			h.appendMessage(turnMsg);

			const b1 = await h.emitTurnEnd({ message: turnMsg, canContinue: true });
			assert.equal(b1, undefined);
			assert.equal(h.streamCalls.length, 1);

			const settlePromise = h.emitAgentBeforeSettle();
			await Promise.resolve();

			const newBranch: SessionEntryLike[] = [
				{
					type: "message",
					id: "new1",
					parentId: null,
					timestamp: "2026-01-01T00:10:00.000Z",
					message: { role: "user", content: "New branch", timestamp: 10 },
				},
			];
			await h.emitSessionTree(newBranch);

			asyncGate.resolve({
				role: "assistant",
				content: [{ type: "text", text: "## Goal\nStale async summary" }],
				stopReason: "stop",
				usage: makeUsage(1000, 100),
				timestamp: 11,
			});
			const settled = await settlePromise;
			assert.equal(settled, undefined);
			assert.equal(
				h.branchEntries.some((e) => e.type === "compaction"),
				false,
				"Stale compaction must never be installed onto the new branch",
			);
		} finally {
			h.cleanup();
		}
	});

	it("11. normalizes thinkingLevel off and omits toolChoice for tool-less requests", async () => {
		const h = createMockPiHarness({
			model: { provider: "openai", id: "gpt-5", contextWindow: 100_000 },
			configOverride: {
				cacheFriendlyPrefix: false,
				keepRecentTokens: 0,
			},
		});
		try {
			await h.emitSessionStart();
			h.ctx.thinkingLevel = "off";
			h.appendMessage({ role: "user", content: "Task " + "z".repeat(1200), timestamp: 1 });
			h.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "Done" }],
				stopReason: "stop",
				usage: makeUsage(50_000, 100),
				timestamp: 2,
			});

			const result = await h.emitSessionBeforeCompact({ reason: "manual" });
			assert.ok(result?.compaction);
			assert.equal(h.streamCalls.length, 1);
			const call = h.streamCalls[0];
			assert.equal(call.options.reasoning, undefined);
			assert.equal(call.context.tools, undefined);
			assert.equal("toolChoice" in call.options, false);
		} finally {
			h.cleanup();
		}
	});

	it("12. integrates with pi-custom-footer (loaded before or after) with replaces: context and threshold color sync", async () => {
		// Scenario A: pi-custom-footer already active when pi-codex-compact loads
		const busA = createMockEventBus();
		busA.on(CUSTOM_FOOTER_EVENTS.discover, () => {
			busA.emit(CUSTOM_FOOTER_EVENTS.ready, { version: 1 });
		});

		const hA = createMockPiHarness({
			model: { provider: "openai", id: "gpt-5-1m", contextWindow: 1_000_000 },
			configOverride: {
				autoCompactPercent: 70,
				hardWindowPercent: 85,
				asyncThresholdPercent: 55,
				postTurnPercent: 60,
				asyncEnabled: false,
			},
			events: busA,
		});
		try {
			const initialRegister = busA.emitted.find((e) => e.event === CUSTOM_FOOTER_EVENTS.register);
			assert.ok(initialRegister, "Should register immediately via discover -> ready handshake");
			assert.deepEqual(initialRegister.payload, {
				id: CUSTOM_FOOTER_ITEM_ID,
				statusKey: STATUS_KEY,
				replaces: "context",
				color: "dim",
				source: CUSTOM_FOOTER_SOURCE,
			});

			await hA.emitSessionStart();
			assert.equal(hA.statusByKey.get(STATUS_KEY), "0.0%/1.0M (auto 0)");

			// Cross postTurnPercent (60%) -> color updates to warning
			hA.appendMessage({ role: "user", content: "Build feature", timestamp: 1 });
			const warnMsg: AssistantLikeMessage = {
				role: "assistant",
				content: [{ type: "text", text: "Working" }],
				stopReason: "stop",
				usage: makeUsage(619_800, 200),
				timestamp: 2,
			};
			hA.appendMessage(warnMsg);
			await hA.emitTurnEnd({ message: warnMsg, canContinue: true });
			assert.equal(hA.statusByKey.get(STATUS_KEY), "62.0%/1.0M (auto 0)");

			const updatesAfterWarn = busA.emitted.filter((e) => e.event === CUSTOM_FOOTER_EVENTS.update);
			assert.equal(updatesAfterWarn.length, 1);
			assert.deepEqual(updatesAfterWarn[0].payload, {
				id: CUSTOM_FOOTER_ITEM_ID,
				color: "warning",
			});

			// Turn off auto-compact at 62% -> falls back to native dim color and shows (0) while staying registered
			await hA.runCommand("codex-compact", "auto off");
			assert.equal(hA.statusByKey.get(STATUS_KEY), "62.0%/1.0M (0)");
			const updatesAfterAutoOff = busA.emitted.filter((e) => e.event === CUSTOM_FOOTER_EVENTS.update);
			assert.equal(updatesAfterAutoOff.length, 2);
			assert.deepEqual(updatesAfterAutoOff[1].payload, {
				id: CUSTOM_FOOTER_ITEM_ID,
				color: "dim",
			});

			// Toggle extension off -> unregisters from pi-custom-footer (restores native context) and clears status
			await hA.runCommand("codex-compact", "");
			assert.equal(hA.statusByKey.get(STATUS_KEY), undefined);
			const unregistersAfterDisable = busA.emitted.filter((e) => e.event === CUSTOM_FOOTER_EVENTS.unregister);
			assert.equal(unregistersAfterDisable.length, 1);
			assert.deepEqual(unregistersAfterDisable[0].payload, { id: CUSTOM_FOOTER_ITEM_ID });

			// Toggle extension back on -> re-registers with pi-custom-footer
			await hA.runCommand("codex-compact", "");
			assert.equal(hA.statusByKey.get(STATUS_KEY), "62.0%/1.0M (0)");
			const registersAfterReenable = busA.emitted.filter((e) => e.event === CUSTOM_FOOTER_EVENTS.register);
			assert.equal(registersAfterReenable.length, 2);

			// Shutdown unregisters the footer item cleanly
			await hA.emitSessionShutdown();
			const unregistersAfterShutdown = busA.emitted.filter((e) => e.event === CUSTOM_FOOTER_EVENTS.unregister);
			assert.equal(unregistersAfterShutdown.length, 2);
			assert.deepEqual(unregistersAfterShutdown[1].payload, { id: CUSTOM_FOOTER_ITEM_ID });
		} finally {
			hA.cleanup();
		}

		// Scenario B: pi-custom-footer loads AFTER pi-codex-compact and emits ready later
		const busB = createMockEventBus();
		const hB = createMockPiHarness({
			model: { provider: "openai", id: "gpt-5-1m", contextWindow: 1_000_000 },
			configOverride: {
				autoCompactPercent: 70,
				hardWindowPercent: 85,
				asyncEnabled: false,
			},
			events: busB,
		});
		try {
			await hB.emitSessionStart();
			// No pi-custom-footer yet -> no register/update spam, native setStatus works
			assert.equal(
				busB.emitted.some((e) => e.event === CUSTOM_FOOTER_EVENTS.register),
				false,
			);
			assert.equal(hB.statusByKey.get(STATUS_KEY), "0.0%/1.0M (auto 0)");

			// Push context to 76% (above autoCompactPercent: 70%) before footer arrives
			hB.appendMessage({ role: "user", content: "Heavy prompt", timestamp: 1 });
			hB.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "Reply" }],
				stopReason: "stop",
				usage: makeUsage(759_800, 200),
				timestamp: 2,
			});
			await hB.runCommand("codex-compact", "status");
			assert.equal(hB.statusByKey.get(STATUS_KEY), "76.0%/1.0M (auto 0 !)");

			// pi-custom-footer arrives late and broadcasts ready -> registers with latest error color
			busB.emit(CUSTOM_FOOTER_EVENTS.ready, { version: 1 });
			const lateRegister = busB.emitted.find((e) => e.event === CUSTOM_FOOTER_EVENTS.register);
			assert.deepEqual(lateRegister?.payload, {
				id: CUSTOM_FOOTER_ITEM_ID,
				statusKey: STATUS_KEY,
				replaces: "context",
				color: "error",
				source: CUSTOM_FOOTER_SOURCE,
			});
		} finally {
			hB.cleanup();
		}
	});

	it("13. shows ?/<window> and dim color after compaction until the next valid LLM response", async () => {
		const bus = createMockEventBus();
		bus.on(CUSTOM_FOOTER_EVENTS.discover, () => {
			bus.emit(CUSTOM_FOOTER_EVENTS.ready, { version: 1 });
		});

		const h = createMockPiHarness({
			model: { provider: "openai", id: "gpt-5", contextWindow: 100_000 },
			configOverride: {
				postTurnPercent: 80,
				autoCompactPercent: 90,
				hardWindowPercent: 95,
				asyncEnabled: false,
				keepRecentTokens: 1_000,
			},
			events: bus,
		});
		try {
			await h.emitSessionStart();
			assert.equal(h.statusByKey.get(STATUS_KEY), "0.0%/100k (auto 0)");

			// Reach 85% (warning) before post-turn compaction
			h.appendMessage({ role: "user", content: "Old task " + "x".repeat(4_000), timestamp: 1 });
			const preMsg: AssistantLikeMessage = {
				role: "assistant",
				content: [{ type: "text", text: "Pre-compaction reply" }],
				stopReason: "stop",
				usage: makeUsage(84_800, 200),
				timestamp: 2,
			};
			h.appendMessage(preMsg);
			await h.emitTurnEnd({ message: preMsg, canContinue: false });
			assert.equal(h.statusByKey.get(STATUS_KEY), "85.0%/100k (auto 0)");
			const lastColorBeforeCompact = bus.emitted
				.filter((e) => e.event === CUSTOM_FOOTER_EVENTS.update)
				.at(-1)?.payload as { color?: string } | undefined;
			assert.equal(lastColorBeforeCompact?.color, "warning");

			// Boundary compaction in agent_before_settle immediately displays ?/100k (auto 1) and resets color to dim
			const settled = await h.emitAgentBeforeSettle();
			assert.ok(settled?.entries?.length === 2);
			assert.equal(h.statusByKey.get(STATUS_KEY), "?/100k (auto 1)");
			const lastColorAfterCompact = bus.emitted
				.filter((e) => e.event === CUSTOM_FOOTER_EVENTS.update)
				.at(-1)?.payload as { color?: string } | undefined;
			assert.equal(lastColorAfterCompact?.color, "dim");

			// Toggling auto off/on, disabling/re-enabling extension, or resuming still keeps ?/100k until a valid assistant responds
			await h.runCommand("codex-compact", "auto off");
			assert.equal(h.statusByKey.get(STATUS_KEY), "?/100k (1)");
			await h.runCommand("codex-compact", "auto on");
			assert.equal(h.statusByKey.get(STATUS_KEY), "?/100k (auto 1)");
			await h.runCommand("codex-compact", "");
			assert.equal(h.statusByKey.get(STATUS_KEY), undefined);
			await h.runCommand("codex-compact", "");
			assert.equal(h.statusByKey.get(STATUS_KEY), "?/100k (auto 1)");
			await h.emitSessionStart();
			assert.equal(h.statusByKey.get(STATUS_KEY), "?/100k (auto 1)");

			// An aborted assistant response after compaction does NOT confirm usage
			h.appendMessage({ role: "user", content: "Next prompt", timestamp: 3 });
			const abortedMsg: AssistantLikeMessage = {
				role: "assistant",
				content: [{ type: "text", text: "Interrupted" }],
				stopReason: "aborted",
				usage: makeUsage(10_000, 100),
				timestamp: 4,
			};
			h.appendMessage(abortedMsg);
			await h.emitTurnEnd({ message: abortedMsg, outcome: "aborted", canContinue: false });
			assert.equal(h.statusByKey.get(STATUS_KEY), "?/100k (auto 1)");

			// Next valid assistant response confirms post-compaction usage
			const postMsg: AssistantLikeMessage = {
				role: "assistant",
				content: [{ type: "text", text: "Confirmed post-compaction reply" }],
				stopReason: "stop",
				usage: makeUsage(12_100, 200),
				timestamp: 5,
			};
			h.appendMessage(postMsg);
			await h.emitTurnEnd({ message: postMsg, canContinue: false });
			assert.equal(h.statusByKey.get(STATUS_KEY), "12.3%/100k (auto 1)");

			// Standard session_compact path also transitions cleanly to ?/100k (auto 2)
			const manualCompEntry: SessionEntryLike = {
				type: "compaction",
				id: "c-manual-2",
				parentId: h.branchEntries.at(-1)?.id ?? null,
				timestamp: "2026-01-01T00:06:00.000Z",
				summary: "Manual summary",
				firstKeptEntryId: "c-manual-2",
			};
			h.branchEntries.push(manualCompEntry);
			await h.emitSessionCompact(manualCompEntry, "manual");
			assert.equal(h.statusByKey.get(STATUS_KEY), "?/100k (auto 2)");
		} finally {
			h.cleanup();
		}
	});

	it("14. post_turn compaction rescues short reply evicted by giant thinking and strips echoed block on next compaction", async () => {
		let callCount = 0;
		const h = createMockPiHarness({
			model: { provider: "openai", id: "gpt-5", contextWindow: 100_000 },
			configOverride: {
				autoCompactPercent: 90,
				postTurnPercent: 80,
				asyncEnabled: false,
				keepRecentTokens: 4_000,
				retainedUserMessagesMaxTokens: 2_000,
			},
			onStreamSimple: async () => {
				callCount++;
				if (callCount === 1) {
					return {
						role: "assistant",
						content: [{ type: "text", text: "## Goal\nCompare caching designs." }],
						stopReason: "stop",
						usage: makeUsage(8_000, 120),
						timestamp: Date.now(),
					};
				}
				// Compaction #2: simulate an LLM that echoes the previous <last-assistant-response> block
				return {
					role: "assistant",
					content: [
						{
							type: "text",
							text: [
								"## Goal\nDesign 2 implemented.",
								"<last-assistant-response>",
								"Stale echoed reply from window 1.",
								"</last-assistant-response>",
							].join("\n\n"),
						},
					],
					stopReason: "stop",
					usage: makeUsage(10_000, 150),
					timestamp: Date.now(),
				};
			},
		});
		try {
			await h.emitSessionStart();

			h.appendMessage({ role: "user", content: "Compare caching designs and pick one.", timestamp: 1 });
			const giantThinkingMsg: AssistantLikeMessage = {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "SECRET_REASONING_".repeat(2_000) },
					{ type: "text", text: "Final recommendation: adopt Design 2 with bounded fallback." },
				],
				stopReason: "stop",
				usage: makeUsage(82_000, 400),
				timestamp: 2,
			};
			h.appendMessage(giantThinkingMsg);

			// Compaction #1: post_turn rescues clean plain text into <last-assistant-response>
			const settled1 = await h.emitAgentBeforeSettle();
			assert.ok(settled1?.entries?.length === 2);
			const comp1 = settled1.entries[0];
			assert.equal(comp1.type, "compaction");
			assert.equal(comp1.firstKeptEntryId, null);
			const details1 = comp1.details as CodexCompactionDetails;
			assert.equal(details1.retainedLastAssistantResponse, true);
			assert.match(comp1.summary, /<last-assistant-response>/);
			assert.match(comp1.summary, /Final recommendation: adopt Design 2 with bounded fallback\./);
			assert.doesNotMatch(comp1.summary, /SECRET_REASONING_/);

			// Turn 2: large user message + short assistant reply (short reply fits in keptEntries)
			h.appendMessage({ role: "user", content: "Implement Design 2 " + "x".repeat(20_000), timestamp: 3 });
			const shortReply: AssistantLikeMessage = {
				role: "assistant",
				content: [{ type: "text", text: "Implemented Design 2 cleanly." }],
				stopReason: "stop",
				usage: makeUsage(83_000, 100),
				timestamp: 4,
			};
			h.appendMessage(shortReply);

			const settled2 = await h.emitAgentBeforeSettle();
			assert.ok(settled2?.entries?.length === 2);
			const comp2 = settled2.entries[0];
			const details2 = comp2.details as CodexCompactionDetails;
			assert.equal(details2.retainedLastAssistantResponse, undefined);
			assert.doesNotMatch(comp2.summary, /<last-assistant-response>/);
			assert.doesNotMatch(comp2.summary, /Stale echoed reply from window 1\./);

			// Previous checkpoint stays in the cacheable transcript, not duplicated in the instruction.
			const messages = JSON.stringify(h.streamCalls[1].context.messages);
			assert.equal(messages.match(/Final recommendation: adopt Design 2/g)?.length, 1);
		} finally {
			h.cleanup();
		}
	});

	it("15. overflow recovery preserves compacted report excerpt before kept user follow-up, while mid_turn omits fallback", async () => {
		const h = createMockPiHarness({
			model: { provider: "openai", id: "gpt-5", contextWindow: 100_000 },
			configOverride: {
				autoCompactPercent: 90,
				asyncEnabled: false,
				keepRecentTokens: 2_000,
			},
		});
		try {
			await h.emitSessionStart();

			h.appendMessage({ role: "user", content: "Produce full audit report", timestamp: 1 });
			h.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "AUDIT_START\n" + "D".repeat(24_000) + "\nAUDIT_END_OPTIONS" }],
				stopReason: "stop",
				usage: makeUsage(60_000, 6_000),
				timestamp: 2,
			});
			const followUpUser = h.appendMessage({
				role: "user",
				content: "Proceed with option 2 from the audit",
				timestamp: 3,
			});

			const overflowResult = await h.emitSessionBeforeCompact({ reason: "overflow" });
			assert.ok(overflowResult?.compaction);
			assert.equal(overflowResult.compaction.firstKeptEntryId, followUpUser.id);
			const overflowDetails = overflowResult.compaction.details as CodexCompactionDetails;
			assert.equal(overflowDetails.triggerPhase, "overflow");
			assert.equal(overflowDetails.retainedLastAssistantResponse, true);
			assert.match(overflowResult.compaction.summary, /<last-assistant-response>/);
			assert.match(overflowResult.compaction.summary, /AUDIT_START/);
			assert.match(overflowResult.compaction.summary, /AUDIT_END_OPTIONS/);

			// Verify mid_turn does NOT emit <last-assistant-response> even when last message is oversized plain text
			const hMid = createMockPiHarness({
				model: { provider: "openai", id: "gpt-5", contextWindow: 100_000 },
				configOverride: {
					autoCompactPercent: 85,
					asyncEnabled: false,
					keepRecentTokens: 1_000,
				},
			});
			try {
				await hMid.emitSessionStart();
				hMid.appendMessage({ role: "user", content: "Run checks", timestamp: 1 });
				const bigMidAssistant: AssistantLikeMessage = {
					role: "assistant",
					content: [{ type: "text", text: "MID_BIG_" + "Z".repeat(12_000) }],
					stopReason: "stop",
					usage: makeUsage(90_000, 3_000),
					timestamp: 2,
				};
				hMid.appendMessage(bigMidAssistant);
				const midBoundary = await hMid.emitTurnEnd({
					message: bigMidAssistant,
					outcome: "completed",
					canContinue: true,
				});
				assert.ok(midBoundary?.entries?.length === 2);
				const midComp = midBoundary.entries[0];
				const midDetails = midComp.details as CodexCompactionDetails;
				assert.equal(midDetails.triggerPhase, "mid_turn");
				assert.equal(midDetails.retainedLastAssistantResponse, undefined);
				assert.doesNotMatch(midComp.summary, /<last-assistant-response>/);
			} finally {
				hMid.cleanup();
			}
		} finally {
			h.cleanup();
		}
	});

	it("16. follows Pi native Auto-compact setting and syncs status bar via fs.watch when settings.json changes", async () => {
		const bus = createMockEventBus();
		bus.on(CUSTOM_FOOTER_EVENTS.discover, () => {
			bus.emit(CUSTOM_FOOTER_EVENTS.ready, { version: 1 });
		});

		const h = createMockPiHarness({
			model: { provider: "openai", id: "gpt-5", contextWindow: 100_000 },
			nativeAutoCompact: false,
			configOverride: {
				postTurnPercent: 60,
				autoCompactPercent: 80,
				hardWindowPercent: 95,
				asyncEnabled: false,
				keepRecentTokens: 500,
			},
			events: bus,
		});
		try {
			await h.emitSessionStart();
			// Follows Pi native Auto-compact = false immediately at startup
			assert.equal(h.statusByKey.get(STATUS_KEY), "0.0%/100k (0)");

			// Context reaches 65% (above postTurnPercent=60%, below native 70%) -> no auto-compaction fires
			h.appendMessage({ role: "user", content: "Heavy task " + "w".repeat(4_000), timestamp: 1 });
			const msg: AssistantLikeMessage = {
				role: "assistant",
				content: [{ type: "text", text: "Completed step" }],
				stopReason: "stop",
				usage: makeUsage(64_800, 200),
				timestamp: 2,
			};
			h.appendMessage(msg);
			await h.emitTurnEnd({ message: msg, canContinue: false });
			assert.equal(h.statusByKey.get(STATUS_KEY), "65.0%/100k (0)");

			const settledWhileOff = await h.emitAgentBeforeSettle();
			assert.equal(settledWhileOff, undefined);
			assert.equal(h.streamCalls.length, 0);

			// Session override `/codex-compact auto on` enables auto-compact for this session without touching Pi settings
			await h.runCommand("codex-compact", "auto on");
			assert.equal(h.statusByKey.get(STATUS_KEY), "65.0%/100k (auto 0)");

			// Simulate user toggling Pi /settings Auto-compact -> true (writes settings.json in agentDir)
			// First switch back via session override to off, then change native to true to verify fs.watch clears override and updates status/color!
			await h.runCommand("codex-compact", "auto off");
			assert.equal(h.statusByKey.get(STATUS_KEY), "65.0%/100k (0)");

			h.setNativeAutoCompact(true, true);
			// Wait for debounced OS fs.watch event (50ms debounce)
			const deadline = Date.now() + 2_000;
			while (
				h.statusByKey.get(STATUS_KEY) !== "65.0%/100k (auto 0)" &&
				Date.now() < deadline
			) {
				await new Promise((r) => setTimeout(r, 25));
			}
			assert.equal(
				h.statusByKey.get(STATUS_KEY),
				"65.0%/100k (auto 0)",
				"fs.watch on settings.json should sync Pi /settings change and clear prior session override",
			);

			const lastColorUpdate = bus.emitted
				.filter((e) => e.event === CUSTOM_FOOTER_EVENTS.update)
				.at(-1)?.payload as { color?: string } | undefined;
			assert.equal(lastColorUpdate?.color, "warning");

			// Now post_turn auto-compaction fires cleanly
			const settledAfterSync = await h.emitAgentBeforeSettle();
			assert.ok(settledAfterSync?.entries?.length === 2);
			assert.equal(h.streamCalls.length, 1);
		} finally {
			h.cleanup();
		}
	});

	it("canonicalizes multi-form modifiedFiles/readFiles to single absolute paths and records discarded async usage via pi.appendUsage", async () => {
		const h = createMockPiHarness({
			model: { provider: "openrouter", id: "anthropic/claude-sonnet-4-5", contextWindow: 100_000 },
			configOverride: {
				asyncEnabled: true,
				asyncThresholdPercent: 70,
				autoCompactPercent: 90,
				hardWindowPercent: 95,
				postTurnPercent: 0,
				keepRecentTokens: 100,
			},
		});
		try {
			await h.emitSessionStart();

			const absReadme = join(h.tempDir, "README.md");
			h.appendMessage({ role: "user", content: "Update README " + "x".repeat(1200), timestamp: 1 });
			h.appendMessage({
				role: "assistant",
				content: [
					{ type: "toolCall", id: "t1", name: "read", arguments: { path: "README.md" } },
					{ type: "toolCall", id: "t2", name: "edit", arguments: { path: "./README.md" } },
					{ type: "toolCall", id: "t3", name: "edit", arguments: { path: absReadme } },
				],
				stopReason: "toolUse",
				usage: makeUsage(75_000, 300),
				timestamp: 2,
			});
			h.appendMessage({
				role: "toolResult",
				toolCallId: "t1",
				toolName: "read",
				content: [{ type: "text", text: "readme contents ".repeat(60) }],
				timestamp: 3,
			});
			h.appendMessage({
				role: "toolResult",
				toolCallId: "t2",
				toolName: "edit",
				content: [{ type: "text", text: "edited ok ".repeat(60) }],
				timestamp: 4,
			});
			h.appendMessage({
				role: "toolResult",
				toolCallId: "t3",
				toolName: "edit",
				content: [{ type: "text", text: "edited ok ".repeat(60) }],
				timestamp: 5,
			});
			h.appendMessage({
				role: "user",
				content: "Thanks, next step.",
				timestamp: 6,
			});
			const recentMsg: AssistantLikeMessage = {
				role: "assistant",
				content: [{ type: "text", text: "Done updating README." }],
				stopReason: "stop",
				usage: makeUsage(76_000, 200),
				timestamp: 7,
			};
			h.appendMessage(recentMsg);

			// Trigger background async compaction at 76% (>= 70%)
			await h.emitTurnEnd({ message: recentMsg, canContinue: false });
			// Wait for background summary to complete
			const deadline = Date.now() + 2_000;
			while (
				!String(h.statusByKey.get(STATUS_KEY) ?? "").includes("✓") &&
				Date.now() < deadline
			) {
				await new Promise((r) => setTimeout(r, 15));
			}
			assert.ok(String(h.statusByKey.get(STATUS_KEY) ?? "").includes("✓"));
			assert.equal(h.appendedUsages.length, 0);

			// Switching model discards the completed async candidate -> records usage via pi.appendUsage()
			const nextModel: ModelLike = { provider: "openai", id: "gpt-5", contextWindow: 100_000 };
			await h.emitModelSelect(nextModel);

			assert.equal(h.appendedUsages.length, 1);
			assert.equal(h.appendedUsages[0].kind, "codex_compact_async");
			assert.equal(h.appendedUsages[0].provider, "openrouter");
			assert.equal(h.appendedUsages[0].model, "anthropic/claude-sonnet-4-5");
			assert.equal(h.appendedUsages[0].note, "discarded (model_select)");
			assert.equal(h.appendedUsages[0].usage.totalTokens, 3000);
			assert.deepEqual(h.appendedUsages[0].usage.cost, {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				total: 0,
			});

			// Now run manual compaction and verify deduplicated canonical absolute path in details
			// and shortened cwd-relative display path with base note in summary
			const compactRes = await h.emitSessionBeforeCompact({ reason: "manual" });
			const details = compactRes?.compaction?.details as CodexCompactionDetails;
			assert.deepEqual(details.modifiedFiles, [absReadme]);
			assert.deepEqual(details.readFiles, []);
			assert.ok(
				compactRes.compaction.summary.includes(`Relative paths below are relative to ${h.tempDir}`),
			);
			assert.ok(compactRes.compaction.summary.includes("<modified-files>\nREADME.md\n</modified-files>"));
			assert.ok(!compactRes.compaction.summary.includes("<read-files>"));
		} finally {
			h.cleanup();
		}
	});

	it("captures >8 KiB codemode nested write via runtime tool_result/tool_execution_end, skips failed nested calls, and fast-fails 401/429 via onResponse", async () => {
		const h = createMockPiHarness({
			configOverride: {
				keepRecentTokens: 0,
				fallbackToSerializedTranscript: true,
				fileTools: [
					{ name: "mcp__fs__read_file", operation: "read", pathArgument: "path" },
				],
			},
			onStreamSimple: async (call) => {
				if (h.streamCalls.length === 1) {
					call.options.onResponse?.({ status: 401 });
					return {
						role: "assistant",
						content: [],
						stopReason: "error",
						errorMessage: "401 Unauthorized",
						timestamp: Date.now(),
					};
				}
				return {
					role: "assistant",
					content: [{ type: "text", text: "## Goal\nCompacted summary with runtime nested write." }],
					stopReason: "stop",
					usage: makeUsage(1200, 120, 0),
					timestamp: Date.now(),
				};
			},
		});

		try {
			await h.emitSessionStart();
			h.appendMessage({
				role: "user",
				content: [{ type: "text", text: "Run codemode to write a large file" }],
				timestamp: Date.now(),
			});
			h.appendMessage({
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "cm-root",
						name: "codemode",
						arguments: { code: 'await tools.write({ path: "src/huge.ts", content: "..." })' },
					},
				],
				stopReason: "toolUse",
				timestamp: Date.now(),
			});

			// Simulate Pi emitting nested tool_execution_start, tool_result, tool_execution_end
			await h.emit("tool_execution_start", {
				type: "tool_execution_start",
				toolCallId: "cm-root/1",
				toolName: "write",
				args: { path: "src/huge.ts", content: "x".repeat(12_000) },
				parentToolCallId: "cm-root",
			});
			await h.emit("tool_result", {
				type: "tool_result",
				toolCallId: "cm-root/1",
				parentToolCallId: "cm-root",
				toolName: "write",
				input: { path: "src/huge.ts", content: "x".repeat(12_000) },
				content: [{ type: "text", text: "wrote file" }],
				isError: false,
			});
			await h.emit("tool_execution_end", {
				type: "tool_execution_end",
				toolCallId: "cm-root/1",
				parentToolCallId: "cm-root",
				toolName: "write",
				result: {},
				isError: false,
			});

			// Opt-in MCP tool succeeded via nested call
			await h.emit("tool_result", {
				type: "tool_result",
				toolCallId: "cm-root/2",
				parentToolCallId: "cm-root",
				toolName: "mcp__fs__read_file",
				input: { path: "docs/spec.md" },
				content: [{ type: "text", text: "spec" }],
				isError: false,
			});
			await h.emit("tool_execution_end", {
				type: "tool_execution_end",
				toolCallId: "cm-root/2",
				parentToolCallId: "cm-root",
				toolName: "mcp__fs__read_file",
				result: {},
				isError: false,
			});

			// Failed nested edit must NOT appear in modifiedFiles
			await h.emit("tool_result", {
				type: "tool_result",
				toolCallId: "cm-root/3",
				parentToolCallId: "cm-root",
				toolName: "edit",
				input: { path: "src/failed.ts" },
				content: [{ type: "text", text: "err" }],
				isError: false,
			});
			await h.emit("tool_execution_end", {
				type: "tool_execution_end",
				toolCallId: "cm-root/3",
				parentToolCallId: "cm-root",
				toolName: "edit",
				result: {},
				isError: true,
			});

			// Persist the codemode toolResult where Pi dropped >8 KiB arguments (`complete: false`)
			h.appendMessage({
				role: "toolResult",
				toolCallId: "cm-root",
				toolName: "codemode",
				content: [{ type: "text", text: "Script completed" }],
				nestedCalls: {
					complete: false,
					calls: [
						{ id: "cm-root/1", name: "write", argumentsBytes: 12100, status: "ok" },
						{ id: "cm-root/2", name: "mcp__fs__read_file", argumentsBytes: 9000, status: "ok" },
						{ id: "cm-root/3", name: "edit", arguments: { path: "src/failed.ts" }, status: "error" },
					],
				},
				timestamp: Date.now(),
			});

			// A completed response consumes the tool result. Pending observations must stay verbatim.
			h.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "Finished writing the file." }],
				stopReason: "stop",
				usage: makeUsage(8_000, 100),
				timestamp: Date.now(),
			});

			// First compaction hits 401 -> must fast-fail with only 1 streamSimple call (no serialized_fallback)
			const firstRes = await h.emitSessionBeforeCompact({ reason: "manual" });
			assert.equal(firstRes, undefined);
			assert.equal(h.streamCalls.length, 1);

			// Second compaction succeeds -> details has canonical absolute paths, summary has short relative paths
			const secondRes = await h.emitSessionBeforeCompact({ reason: "manual" });
			const details = secondRes?.compaction?.details as CodexCompactionDetails;
			assert.deepEqual(details.modifiedFiles, [join(h.tempDir, "src/huge.ts")]);
			assert.deepEqual(details.readFiles, [join(h.tempDir, "docs/spec.md")]);
			assert.ok(secondRes.compaction.summary.includes(`Relative paths below are relative to ${h.tempDir}`));
			assert.ok(secondRes.compaction.summary.includes("<read-files>\ndocs/spec.md\n</read-files>"));
			assert.ok(secondRes.compaction.summary.includes("<modified-files>\nsrc/huge.ts\n</modified-files>"));
		} finally {
			h.cleanup();
		}
	});
});

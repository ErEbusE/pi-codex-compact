/**
 * Speculative background compaction manager with live-suffix preservation.
 *
 * Keeps at most one in-flight compaction job and at most one ready candidate,
 * deduplicates identical snapshots, swallows background errors safely, and
 * validates snapshot consistency before atomic installation.
 */

import type {
	AsyncCompactionCandidate,
	AsyncCompactionSnapshot,
	AsyncInstallResolution,
	CodexCompactionDetails,
	SessionEntryLike,
	TokenUsage,
} from "./types.ts";

export type AsyncCompactorVisualState = "idle" | "running" | "ready";

export interface DiscardedAsyncCompaction {
	snapshot: AsyncCompactionSnapshot;
	usage?: TokenUsage;
	details: CodexCompactionDetails;
	reason: string;
}

export interface AsyncCompactionRunArgs {
	snapshot: AsyncCompactionSnapshot;
	execute: (signal: AbortSignal) => Promise<{
		formattedSummary: string;
		usage?: TokenUsage;
		details: CodexCompactionDetails;
	}>;
	now?: () => number;
	onStateChange?: (state: AsyncCompactorVisualState) => void;
	onDiscard?: (discarded: DiscardedAsyncCompaction) => void;
}

interface InFlightJob {
	snapshotKey: string;
	generation: number;
	controller: AbortController;
	promise: Promise<AsyncCompactionCandidate | null>;
	onStateChange?: (state: AsyncCompactorVisualState) => void;
}

function makeSnapshotKey(snapshot: Pick<AsyncCompactionSnapshot, "snapshotLeafId" | "modelKey">): string {
	return `${snapshot.modelKey}\0${snapshot.snapshotLeafId}`;
}

function isToolResultEntry(entry: SessionEntryLike | undefined): boolean {
	return entry?.type === "message" && entry.message?.role === "toolResult";
}

const NON_CONTEXT_ENTRY_TYPES = new Set([
	"custom",
	"model_change",
	"thinking_level_change",
	"label",
	"session_info",
	"usage",
	"context_edit",
]);

function isContextProducingEntry(entry: SessionEntryLike | undefined): boolean {
	return entry !== undefined && !NON_CONTEXT_ENTRY_TYPES.has(entry.type);
}

function assistantHasMatchingToolCall(
	entry: SessionEntryLike | undefined,
	toolCallIds: ReadonlySet<string>,
): boolean {
	if (entry?.type !== "message" || entry.message?.role !== "assistant") {
		return false;
	}
	const content = entry.message.content;
	if (!Array.isArray(content)) {
		return false;
	}
	for (const part of content) {
		if (
			part &&
			typeof part === "object" &&
			(part as { type?: unknown }).type === "toolCall" &&
			typeof (part as { id?: unknown }).id === "string" &&
			toolCallIds.has((part as { id: string }).id)
		) {
			return true;
		}
	}
	return false;
}

/**
 * Validate that a ready background compaction candidate still applies cleanly
 * to the current branch and model, and compute the safe `firstKeptEntryId`
 * that preserves both any planned recent suffix and the entire live suffix
 * produced concurrently while compaction ran.
 */
export function resolveAsyncInstall(
	candidate: AsyncCompactionCandidate,
	currentBranchEntries: readonly SessionEntryLike[],
	currentModelKey: string,
): AsyncInstallResolution {
	const { snapshot } = candidate;

	// 1. Model must still match the snapshot model.
	if (snapshot.modelKey !== currentModelKey) {
		return {
			valid: false,
			invalidReason: "model_changed",
			firstKeptEntryId: null,
			liveSuffixEntryCount: 0,
		};
	}

	// 2. Branch must still contain the snapshot leaf entry.
	const snapIdx = currentBranchEntries.findIndex((entry) => entry.id === snapshot.snapshotLeafId);
	if (snapIdx < 0) {
		return {
			valid: false,
			invalidReason: "branch_diverged",
			firstKeptEntryId: null,
			liveSuffixEntryCount: 0,
		};
	}

	// 3. The prefix up to snapshotLeafId must match snapshot.branchEntryIds exactly.
	if (snapIdx + 1 !== snapshot.branchEntryIds.length) {
		return {
			valid: false,
			invalidReason: "history_mutated",
			firstKeptEntryId: null,
			liveSuffixEntryCount: 0,
		};
	}
	for (let i = 0; i <= snapIdx; i++) {
		if (currentBranchEntries[i].id !== snapshot.branchEntryIds[i]) {
			return {
				valid: false,
				invalidReason: "history_mutated",
				firstKeptEntryId: null,
				liveSuffixEntryCount: 0,
			};
		}
	}

	// 4. No compaction entry may have been appended after the snapshot leaf, and
	// no live context_edit may target an entry inside the summarized snapshot prefix.
	const liveSuffix = currentBranchEntries.slice(snapIdx + 1);
	const liveSuffixEntryCount = liveSuffix.length;
	if (liveSuffix.some((entry) => entry.type === "compaction")) {
		return {
			valid: false,
			invalidReason: "already_compacted",
			firstKeptEntryId: null,
			liveSuffixEntryCount,
		};
	}
	const snapshotIdSet = new Set(snapshot.branchEntryIds);
	if (
		liveSuffix.some(
			(entry) =>
				entry.type === "context_edit" &&
				typeof entry.targetId === "string" &&
				snapshotIdSet.has(entry.targetId),
		)
	) {
		return {
			valid: false,
			invalidReason: "snapshot_edited",
			firstKeptEntryId: null,
			liveSuffixEntryCount,
		};
	}

	// 5. Compute firstKeptEntryId preserving planned suffix + all live suffix entries.
	const plannedFirstKeptId = snapshot.plan.firstKeptEntryId;
	if (liveSuffixEntryCount === 0) {
		return {
			valid: true,
			firstKeptEntryId: plannedFirstKeptId,
			liveSuffixEntryCount: 0,
		};
	}

	// If the snapshot plan already keeps a suffix inside [0..snapIdx], keeping
	// plannedFirstKeptId automatically keeps both that suffix and the entire liveSuffix.
	if (plannedFirstKeptId !== null) {
		for (let i = 0; i <= snapIdx; i++) {
			if (currentBranchEntries[i].id === plannedFirstKeptId) {
				return {
					valid: true,
					firstKeptEntryId: plannedFirstKeptId,
					liveSuffixEntryCount,
				};
			}
		}
	}

	// Otherwise (retain-none at snapshot time), anchor firstKeptEntryId at the
	// start of liveSuffix, walking back if needed to avoid cutting inside a toolResult.
	let cutIdx = snapIdx + 1;

	if (plannedFirstKeptId === null) {
		const firstContextOffset = liveSuffix.findIndex((entry) =>
			isContextProducingEntry(entry),
		);
		if (firstContextOffset >= 0 && isToolResultEntry(liveSuffix[firstContextOffset])) {
			const toolCallIds = new Set<string>();
			let cursor = snapIdx + 1 + firstContextOffset;
			let foundAssistant = false;

			while (cursor >= 0) {
				const entry = currentBranchEntries[cursor];
				if (entry.type === "compaction") {
					break;
				}
				if (isToolResultEntry(entry)) {
					const toolCallId = (entry.message as { toolCallId?: unknown } | undefined)?.toolCallId;
					if (typeof toolCallId === "string") {
						toolCallIds.add(toolCallId);
					}
					cursor--;
					continue;
				}
				if (!isContextProducingEntry(entry)) {
					cursor--;
					continue;
				}
				foundAssistant =
					entry.type === "message" &&
					entry.message?.role === "assistant" &&
					assistantHasMatchingToolCall(entry, toolCallIds);
				break;
			}

			if (!foundAssistant) {
				return {
					valid: false,
					invalidReason: "orphan_tool_result",
					firstKeptEntryId: null,
					liveSuffixEntryCount,
				};
			}
			cutIdx = cursor;
		}
	}

	while (
		cutIdx > 0 &&
		isToolResultEntry(currentBranchEntries[cutIdx]) &&
		currentBranchEntries[cutIdx - 1].type !== "compaction"
	) {
		cutIdx--;
	}

	return {
		valid: true,
		firstKeptEntryId: currentBranchEntries[cutIdx].id,
		liveSuffixEntryCount,
	};
}

/**
 * Single-flight speculative background compaction controller.
 */
export class AsyncCompactor {
	private generation: number;
	private inFlight: InFlightJob | null;
	private readyCandidate: AsyncCompactionCandidate | null;
	private readyOnDiscard: ((discarded: DiscardedAsyncCompaction) => void) | undefined;
	private lastOnStateChange: ((state: AsyncCompactorVisualState) => void) | undefined;

	constructor() {
		this.generation = 0;
		this.inFlight = null;
		this.readyCandidate = null;
		this.readyOnDiscard = undefined;
		this.lastOnStateChange = undefined;
	}

	getVisualState(): AsyncCompactorVisualState {
		if (this.inFlight !== null) {
			return "running";
		}
		if (this.readyCandidate !== null) {
			return "ready";
		}
		return "idle";
	}

	hasInFlight(): boolean {
		return this.inFlight !== null;
	}

	hasReadyCandidate(): boolean {
		return this.readyCandidate !== null;
	}

	peekReadyCandidate(): AsyncCompactionCandidate | null {
		return this.readyCandidate;
	}

	takeReadyCandidate(): AsyncCompactionCandidate | null {
		const candidate = this.readyCandidate;
		this.readyCandidate = null;
		this.readyOnDiscard = undefined;
		if (candidate !== null && this.inFlight === null) {
			this.lastOnStateChange?.("idle");
		}
		return candidate;
	}

	private notifyDiscard(
		callback: ((discarded: DiscardedAsyncCompaction) => void) | undefined,
		discarded: DiscardedAsyncCompaction,
	): void {
		if (!callback) return;
		try {
			callback(discarded);
		} catch {
			// Discard accounting must never interfere with compaction control flow.
		}
	}

	start(args: AsyncCompactionRunArgs): boolean {
		const snapshotKey = makeSnapshotKey(args.snapshot);

		// Dedupe against currently running job or already-ready candidate for same snapshot.
		if (this.inFlight !== null && this.inFlight.snapshotKey === snapshotKey) {
			return false;
		}
		if (
			this.readyCandidate !== null &&
			makeSnapshotKey(this.readyCandidate.snapshot) === snapshotKey
		) {
			return false;
		}

		// Cancel any stale in-flight job for a different snapshot.
		if (this.inFlight !== null) {
			const previousController = this.inFlight.controller;
			this.inFlight = null;
			previousController.abort("superseded");
		}
		if (this.readyCandidate !== null) {
			const superseded = this.readyCandidate;
			const discardCb = this.readyOnDiscard;
			this.readyCandidate = null;
			this.readyOnDiscard = undefined;
			this.notifyDiscard(discardCb, {
				snapshot: superseded.snapshot,
				usage: superseded.usage,
				details: superseded.details,
				reason: "superseded",
			});
		}

		const runGeneration = ++this.generation;
		const controller = new AbortController();
		this.lastOnStateChange = args.onStateChange;

		const promise: Promise<AsyncCompactionCandidate | null> = (async () => {
			try {
				const result = await args.execute(controller.signal);
				if (controller.signal.aborted || this.generation !== runGeneration) {
					this.notifyDiscard(args.onDiscard, {
						snapshot: args.snapshot,
						usage: result.usage,
						details: result.details,
						reason:
							typeof controller.signal.reason === "string" && controller.signal.reason.length > 0
								? controller.signal.reason
								: "superseded",
					});
					return null;
				}
				const candidate: AsyncCompactionCandidate = {
					snapshot: args.snapshot,
					formattedSummary: result.formattedSummary,
					usage: result.usage,
					details: result.details,
					createdAt: (args.now ?? Date.now)(),
				};
				if (this.inFlight?.generation === runGeneration) {
					this.inFlight = null;
				}
				this.readyCandidate = candidate;
				this.readyOnDiscard = args.onDiscard;
				args.onStateChange?.("ready");
				return candidate;
			} catch {
				// Background failures must never crash the host or trigger unhandled rejections.
				if (this.generation === runGeneration) {
					if (this.inFlight?.generation === runGeneration) {
						this.inFlight = null;
					}
					args.onStateChange?.("idle");
				}
				return null;
			}
		})();

		this.inFlight = {
			snapshotKey,
			generation: runGeneration,
			controller,
			promise,
			onStateChange: args.onStateChange,
		};

		args.onStateChange?.("running");
		return true;
	}

	async waitForPending(timeoutMs?: number): Promise<AsyncCompactionCandidate | null> {
		if (this.readyCandidate !== null) {
			return this.readyCandidate;
		}
		if (this.inFlight === null) {
			return null;
		}

		const pendingPromise = this.inFlight.promise;
		if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
			return await pendingPromise;
		}

		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const timeoutPromise = new Promise<null>((resolve) => {
				timer = setTimeout(() => resolve(null), timeoutMs);
				if (typeof timer === "object" && timer !== null && "unref" in timer) {
					(timer as { unref?: () => void }).unref?.();
				}
			});
			return await Promise.race([pendingPromise, timeoutPromise]);
		} finally {
			if (timer !== undefined) {
				clearTimeout(timer);
			}
		}
	}

	cancel(reason?: string): void {
		const callback = this.inFlight?.onStateChange ?? this.lastOnStateChange;
		const discardedCandidate = this.readyCandidate;
		const discardCb = this.readyOnDiscard;
		this.generation++;

		if (this.inFlight !== null) {
			const controller = this.inFlight.controller;
			this.inFlight = null;
			controller.abort(reason);
		}
		this.readyCandidate = null;
		this.readyOnDiscard = undefined;
		if (discardedCandidate !== null) {
			this.notifyDiscard(discardCb, {
				snapshot: discardedCandidate.snapshot,
				usage: discardedCandidate.usage,
				details: discardedCandidate.details,
				reason: reason ?? "cancelled",
			});
		}
		callback?.("idle");
		this.lastOnStateChange = undefined;
	}
}

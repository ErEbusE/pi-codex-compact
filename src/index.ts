/**
 * Pi Extension entry point for pi-codex-compact.
 *
 * Bridges Pi's runtime lifecycle hooks and commands to the host-independent
 * core modules. Intentionally avoids runtime imports from @earendil-works/*
 * so unit and integration tests can execute directly under Node's test runner.
 */

import { watch as watchFs, type FSWatcher } from "node:fs";
import {
	AsyncCompactor,
	resolveAsyncInstall,
	type DiscardedAsyncCompaction,
} from "./async-compactor.ts";
import {
	DEFAULT_CODEX_COMPACT_CONFIG,
	loadCodexCompactConfig,
	resolveCodexCompactAgentDir,
	resolveModelCompactConfig,
	validateConfig,
} from "./config.ts";
import {
	buildHybridRetentionPlan,
	buildSimpleProjection,
	extractFileOpsFromToolInvocation,
	formatCompactionSummary,
} from "./history-retention.ts";
import { summarizeForCompaction } from "./summarizer.ts";
import {
	WINDOW_STATE_CUSTOM_TYPE,
	advanceWindowState,
	computeContextWindowStatus,
	createInitialWindowState,
	estimateActiveContextTokens,
	evaluateCompactionTrigger,
	formatModelKey,
	hasUnconfirmedPostCompactionUsage,
	recordServerUsageBaseline,
	restoreWindowStateFromEntries,
} from "./token-window.ts";
import type {
	AgentLikeMessage,
	AssistantLikeMessage,
	AsyncCompactionCandidate,
	AsyncCompactionSnapshot,
	CodexCompactConfig,
	CodexCompactionDetails,
	ContextWindowStatus,
	HybridRetentionPlan,
	ModelLike,
	ModelSnapshot,
	ObservedFileOperation,
	ProjectedEntryLike,
	ResolvedModelCompactConfig,
	SessionEntryLike,
	SummaryErrorClassifiers,
	SummaryModelRequest,
	SummaryModelRunner,
	SummaryModelRunnerOutput,
	TokenUsage,
	ToolLike,
	WindowState,
} from "./types.ts";
import {
	CUSTOM_FOOTER_EVENTS,
	CUSTOM_FOOTER_ITEM_ID,
	CUSTOM_FOOTER_SOURCE,
	STATUS_KEY,
	formatCommandHelp,
	formatDetailedStatusReport,
	formatStatusBarText,
	getCodexCompactArgumentCompletions,
	parseCodexCompactCommandArgs,
	resolveStatusBarColor,
} from "./ui-status.ts";
import type { StatusBarColor } from "./ui-status.ts";

export interface CodexCompactExtensionDeps {
	configOverride?: Partial<CodexCompactConfig>;
	agentDir?: string;
	now?: () => number;
	summarize?: typeof summarizeForCompaction;
	errorClassifiers?: SummaryErrorClassifiers;
}

const MAX_TRACKED_NESTED_PARENTS = 2048;
const MAX_OBSERVED_NESTED_ROOTS = 512;
const MAX_OBSERVED_OPS_PER_ROOT = 256;
const MAX_PARENT_CHAIN_DEPTH = 16;

let cachedHostClassifiersPromise: Promise<SummaryErrorClassifiers> | null = null;

/**
 * Lazily load upstream overflow and retry classifiers from Pi's mapped
 * `@earendil-works/pi-ai` root package. Never imports unmapped subpaths.
 */
function loadHostErrorClassifiers(): Promise<SummaryErrorClassifiers> {
	if (cachedHostClassifiersPromise === null) {
		cachedHostClassifiersPromise = import("@earendil-works/pi-ai")
			.then((mod: any) => ({
				...(typeof mod?.isContextOverflow === "function"
					? { isContextOverflow: mod.isContextOverflow }
					: {}),
				...(typeof mod?.isRetryableAssistantError === "function"
					? { isRetryableAssistantError: mod.isRetryableAssistantError }
					: {}),
			}))
			.catch(() => ({}));
	}
	return cachedHostClassifiersPromise;
}

interface CompactionRunOutput {
	summary: string;
	firstKeptEntryId: string | null;
	tokensBefore: number;
	usage?: TokenUsage;
	details: CodexCompactionDetails;
}

function isAbortError(error: unknown): boolean {
	if (!(error instanceof Error)) {
		return false;
	}
	return error.name === "AbortError" || /\babort(?:ed)?\b/i.test(error.message);
}

function toModelSnapshot(model: ModelLike | ModelSnapshot | undefined | null): ModelSnapshot | null {
	if (!model) {
		return null;
	}
	return {
		provider: model.provider,
		id: model.id,
		contextWindow: model.contextWindow,
	};
}

function getActiveToolDefinitions(pi: any): ToolLike[] | undefined {
	if (typeof pi?.getActiveTools !== "function" || typeof pi?.getAllTools !== "function") {
		return undefined;
	}
	const activeNames = pi.getActiveTools();
	const allTools = pi.getAllTools();
	if (!Array.isArray(activeNames) || !Array.isArray(allTools) || activeNames.length === 0) {
		return undefined;
	}
	const activeSet = new Set<string>(activeNames.filter((name: unknown) => typeof name === "string"));
	const tools: ToolLike[] = [];
	for (const tool of allTools) {
		if (!tool || typeof tool.name !== "string" || !activeSet.has(tool.name)) {
			continue;
		}
		tools.push({
			name: tool.name,
			description: typeof tool.description === "string" ? tool.description : "",
			parameters:
				tool.parameters && typeof tool.parameters === "object"
					? (tool.parameters as Record<string, unknown>)
					: { type: "object", properties: {} },
		});
	}
	return tools.length > 0 ? tools : undefined;
}

function flattenProjectedMessages(entries: readonly ProjectedEntryLike[]): AgentLikeMessage[] {
	const messages: AgentLikeMessage[] = [];
	for (const entry of entries) {
		for (const message of entry.messages) {
			messages.push(message);
		}
	}
	return messages;
}

export function createCodexCompactExtension(deps?: CodexCompactExtensionDeps): (pi: any) => void {
	const now = deps?.now ?? Date.now;
	const summarize = deps?.summarize ?? summarizeForCompaction;

	return function codexCompactExtension(pi: any): void {
		const initialValidation = validateConfig(deps?.configOverride);
		let rawConfig: CodexCompactConfig = deps?.configOverride
			? initialValidation.config
			: { ...DEFAULT_CODEX_COMPACT_CONFIG, fileTools: [], modelOverrides: {} };
		let configWarnings: string[] = [...initialValidation.warnings];
		let configSources: string[] = deps?.configOverride ? ["override"] : [];
		let windowState: WindowState = createInitialWindowState(null);
		const asyncCompactor = new AsyncCompactor();
		let pendingDownshiftModel: ModelLike | null = null;
		let downshiftCompactionPending = false;
		let runtimeEnabledOverride: boolean | null = null;
		let runtimeAutoCompactOverride: boolean | null = null;
		let lastObservedNativeAutoCompact: boolean | undefined = undefined;
		let nativeAutoCompactInitialized = false;
		let lastSettingsSyncCtx: any = null;
		let settingsWatcher: FSWatcher | null = null;
		let settingsWatchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
		let lastStatus: ContextWindowStatus | undefined = undefined;
		let activeCompactionToken: symbol | null = null;
		let sessionEpoch = 0;

		// Bounded per-session runtime tracking for nested tool calls (e.g. codemode >8 KiB writes).
		const nestedParentMap = new Map<string, string>();
		const pendingNestedOps = new Map<string, { rootCallId: string; ops: ObservedFileOperation[] }>();
		const observedNestedOpsByRoot = new Map<string, ObservedFileOperation[]>();

		function recordNestedParentLink(toolCallId: string, parentToolCallId: string): void {
			if (!nestedParentMap.has(toolCallId) && nestedParentMap.size >= MAX_TRACKED_NESTED_PARENTS) {
				const oldestKey = nestedParentMap.keys().next().value;
				if (oldestKey !== undefined) nestedParentMap.delete(oldestKey);
			}
			nestedParentMap.set(toolCallId, parentToolCallId);
		}

		function resolveRootToolCallId(parentId: string): string {
			let current = parentId;
			for (let depth = 0; depth < MAX_PARENT_CHAIN_DEPTH; depth++) {
				const next = nestedParentMap.get(current);
				if (!next || next === current) break;
				current = next;
			}
			return current;
		}

		function clearObservedNestedOps(): void {
			nestedParentMap.clear();
			pendingNestedOps.clear();
			observedNestedOpsByRoot.clear();
		}

		function pruneObservedNestedOpsToBranch(branchEntries: readonly SessionEntryLike[]): void {
			pendingNestedOps.clear();
			if (observedNestedOpsByRoot.size === 0) return;
			const activeToolCallIds = new Set<string>();
			for (const entry of branchEntries) {
				if (
					entry.type === "message" &&
					entry.message?.role === "toolResult" &&
					typeof entry.message.toolCallId === "string"
				) {
					activeToolCallIds.add(entry.message.toolCallId);
				}
			}
			for (const rootId of Array.from(observedNestedOpsByRoot.keys())) {
				if (!activeToolCallIds.has(rootId)) {
					observedNestedOpsByRoot.delete(rootId);
				}
			}
		}

		function snapshotObservedNestedOps(): Map<string, ObservedFileOperation[]> {
			const snapshot = new Map<string, ObservedFileOperation[]>();
			for (const [rootId, ops] of observedNestedOpsByRoot.entries()) {
				snapshot.set(
					rootId,
					ops.map((op) => ({ ...op })),
				);
			}
			return snapshot;
		}

		let customFooterDetected = false;
		let customFooterRegistered = false;
		let customFooterReadyUnsub: (() => void) | null = null;
		let lastFooterColor: StatusBarColor = "dim";
		let lastPushedFooterColor: StatusBarColor | null = null;

		function resolveAgentDir(): string {
			return resolveCodexCompactAgentDir({ agentDir: deps?.agentDir });
		}

		function resolveSessionCwd(ctx: any): string | undefined {
			if (typeof ctx?.sessionManager?.getCwd === "function") {
				const sessionCwd = ctx.sessionManager.getCwd();
				if (typeof sessionCwd === "string" && sessionCwd.trim().length > 0) {
					return sessionCwd;
				}
			}
			return typeof ctx?.cwd === "string" && ctx.cwd.trim().length > 0 ? ctx.cwd : undefined;
		}

		function recordDiscardedAsyncUsage(discarded: DiscardedAsyncCompaction): void {
			if (
				typeof pi?.appendUsage !== "function" ||
				!discarded.usage ||
				discarded.reason === "session_start"
			) {
				return;
			}
			const modelKey = discarded.snapshot.modelKey;
			const slashIdx = modelKey.indexOf("/");
			if (slashIdx <= 0 || slashIdx === modelKey.length - 1) {
				return;
			}
			const provider = modelKey.slice(0, slashIdx);
			const model = modelKey.slice(slashIdx + 1);
			const rawUsage = discarded.usage;
			const normalizedUsage = {
				...rawUsage,
				cost: rawUsage.cost ?? {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					total: 0,
				},
			};
			try {
				pi.appendUsage({
					kind: "codex_compact_async",
					provider,
					model,
					usage: normalizedUsage,
					note: `discarded (${discarded.reason})`,
				});
			} catch {
				// Never let optional usage accounting fail teardown or compaction transitions.
			}
		}

		function readNativeAutoCompactEnabled(): boolean | undefined {
			if (typeof pi?.getSettings !== "function") {
				return undefined;
			}
			try {
				const settings = pi.getSettings();
				const enabled = settings?.compaction?.enabled;
				return typeof enabled === "boolean" ? enabled : undefined;
			} catch {
				return undefined;
			}
		}

		function syncNativeAutoCompactSetting(): boolean {
			const current = readNativeAutoCompactEnabled();
			if (!nativeAutoCompactInitialized) {
				lastObservedNativeAutoCompact = current;
				nativeAutoCompactInitialized = true;
				return false;
			}
			if (current === lastObservedNativeAutoCompact) {
				return false;
			}
			lastObservedNativeAutoCompact = current;
			// Explicit Pi /settings change supersedes any prior session-level auto override.
			runtimeAutoCompactOverride = null;
			if (current === false) {
				asyncCompactor.cancel("native_auto_compact_disabled");
				pendingDownshiftModel = null;
				downshiftCompactionPending = false;
			}
			return true;
		}

		function getAutoCompactState(): {
			enabled: boolean;
			source: string;
			nativeEnabled?: boolean;
		} {
			syncNativeAutoCompactSetting();
			if (runtimeAutoCompactOverride !== null) {
				return {
					enabled: runtimeAutoCompactOverride,
					source: "session override",
					...(lastObservedNativeAutoCompact !== undefined
						? { nativeEnabled: lastObservedNativeAutoCompact }
						: {}),
				};
			}
			if (typeof lastObservedNativeAutoCompact === "boolean") {
				return {
					enabled: lastObservedNativeAutoCompact,
					source: "Pi /settings",
					nativeEnabled: lastObservedNativeAutoCompact,
				};
			}
			return { enabled: true, source: "default" };
		}

		function stopSettingsWatcher(): void {
			if (settingsWatchDebounceTimer !== null) {
				clearTimeout(settingsWatchDebounceTimer);
				settingsWatchDebounceTimer = null;
			}
			if (settingsWatcher !== null) {
				try {
					settingsWatcher.close();
				} catch {
					// Ignore close errors during teardown.
				}
				settingsWatcher = null;
			}
		}

		// Workaround: Pi does not currently emit a settings_change event to extensions
		// when the user toggles Auto-compact in /settings. Watch the agent settings
		// directory via OS fs events (zero polling) so the status bar reflects changes
		// immediately. Migrate to a native Pi event if/when Pi exposes one.
		function startSettingsWatcher(ctx: any): void {
			stopSettingsWatcher();
			if (!ctx?.hasUI || typeof pi?.getSettings !== "function") {
				return;
			}
			try {
				const agentDir = resolveAgentDir();
				const watcher = watchFs(agentDir, (_eventType, filename) => {
					if (filename != null && String(filename) !== "settings.json") {
						return;
					}
					if (settingsWatchDebounceTimer !== null) {
						clearTimeout(settingsWatchDebounceTimer);
					}
					settingsWatchDebounceTimer = setTimeout(() => {
						settingsWatchDebounceTimer = null;
						if (syncNativeAutoCompactSetting() && lastSettingsSyncCtx) {
							refreshStatus(lastSettingsSyncCtx);
						}
					}, 50);
					settingsWatchDebounceTimer.unref?.();
				});
				watcher.on("error", () => {
					stopSettingsWatcher();
				});
				watcher.unref?.();
				settingsWatcher = watcher;
			} catch {
				// Directory missing or unwatchable: degrade silently to on-demand reads.
			}
		}

		function emitCustomFooterEvent(eventName: string, payload?: unknown): void {
			if (typeof pi?.events?.emit !== "function") {
				return;
			}
			try {
				pi.events.emit(eventName, payload);
			} catch {
				// Never let optional footer bus errors interfere with compaction.
			}
		}

		function registerWithCustomFooter(): void {
			// Omit explicit `slot` so pi-custom-footer follows `context` across slots & order overrides.
			emitCustomFooterEvent(CUSTOM_FOOTER_EVENTS.register, {
				id: CUSTOM_FOOTER_ITEM_ID,
				statusKey: STATUS_KEY,
				replaces: "context",
				color: lastFooterColor,
				source: CUSTOM_FOOTER_SOURCE,
			});
			customFooterRegistered = true;
			lastPushedFooterColor = lastFooterColor;
		}

		function unregisterFromCustomFooter(): void {
			if (!customFooterRegistered) {
				return;
			}
			emitCustomFooterEvent(CUSTOM_FOOTER_EVENTS.unregister, {
				id: CUSTOM_FOOTER_ITEM_ID,
			});
			customFooterRegistered = false;
			lastPushedFooterColor = null;
		}

		function syncCustomFooterRegistration(shouldShow: boolean, footerColor: StatusBarColor): void {
			if (!customFooterDetected) {
				return;
			}
			if (shouldShow) {
				if (!customFooterRegistered) {
					registerWithCustomFooter();
				} else if (lastPushedFooterColor !== footerColor) {
					emitCustomFooterEvent(CUSTOM_FOOTER_EVENTS.update, {
						id: CUSTOM_FOOTER_ITEM_ID,
						color: footerColor,
					});
					lastPushedFooterColor = footerColor;
				}
			} else {
				unregisterFromCustomFooter();
			}
		}

		function ensureCustomFooterBridge(): void {
			if (customFooterReadyUnsub !== null || typeof pi?.events?.on !== "function") {
				return;
			}
			try {
				const maybeUnsub = pi.events.on(CUSTOM_FOOTER_EVENTS.ready, () => {
					customFooterDetected = true;
					const effective = getEffectiveConfig(lastSettingsSyncCtx?.model);
					if (effective.enabled && effective.showStatus) {
						registerWithCustomFooter();
					}
				});
				customFooterReadyUnsub =
					typeof maybeUnsub === "function" ? (maybeUnsub as () => void) : () => {};
			} catch {
				// Ignore if host event bus is unavailable or rejects subscription.
			}
		}

		ensureCustomFooterBridge();
		emitCustomFooterEvent(CUSTOM_FOOTER_EVENTS.discover);

		function getEffectiveConfig(model?: ModelLike | ModelSnapshot | null): ResolvedModelCompactConfig {
			const resolved = resolveModelCompactConfig(rawConfig, model);
			if (runtimeEnabledOverride !== null) {
				return {
					...resolved,
					enabled: runtimeEnabledOverride,
				};
			}
			return resolved;
		}

		function getEffectiveAutoTriggerConfig(
			model?: ModelLike | ModelSnapshot | null,
		): ResolvedModelCompactConfig {
			const resolved = getEffectiveConfig(model);
			const autoState = getAutoCompactState();
			return {
				...resolved,
				enabled: resolved.enabled && autoState.enabled,
			};
		}

		function notify(ctx: any, message: string, level: "info" | "warning" | "error" = "info"): void {
			if (ctx?.hasUI && typeof ctx?.ui?.notify === "function") {
				ctx.ui.notify(message, level);
			}
		}

		function getBranchEntries(ctx: any): SessionEntryLike[] {
			if (typeof ctx?.sessionManager?.getBranch === "function") {
				const entries = ctx.sessionManager.getBranch();
				if (Array.isArray(entries)) {
					return entries as SessionEntryLike[];
				}
			}
			return [];
		}

		function refreshStatus(
			ctx: any,
			overrideActiveTokens?: number,
			options?: { usageUnknown?: boolean },
		): ContextWindowStatus | undefined {
			if (ctx) {
				lastSettingsSyncCtx = ctx;
			}
			const currentModel = ctx?.model as ModelLike | undefined;
			const resolved = getEffectiveConfig(currentModel);
			const autoState = getAutoCompactState();
			let cachedContextUsage:
				| { tokens?: number | null; contextWindow?: number; percent?: number | null }
				| undefined;
			let contextUsageLoaded = false;
			const readContextUsage = () => {
				if (!contextUsageLoaded) {
					contextUsageLoaded = true;
					cachedContextUsage =
						typeof ctx?.getContextUsage === "function" ? ctx.getContextUsage() : undefined;
				}
				return cachedContextUsage;
			};

			let usageUnknown = options?.usageUnknown === true;

			if (currentModel) {
				let activeTokens = overrideActiveTokens;
				if (activeTokens === undefined) {
					const branchEntries = getBranchEntries(ctx);
					if (branchEntries.length > 0) {
						const projection = buildSimpleProjection(branchEntries);
						activeTokens = estimateActiveContextTokens(projection, branchEntries);
						if (!usageUnknown && hasUnconfirmedPostCompactionUsage(projection, branchEntries)) {
							usageUnknown = true;
						}
					} else {
						const contextUsage = readContextUsage();
						if (typeof contextUsage?.tokens === "number") {
							activeTokens = contextUsage.tokens;
						} else {
							activeTokens = 0;
						}
					}
				}
				if (!usageUnknown) {
					const contextUsage = readContextUsage();
					if (contextUsage && (contextUsage.percent === null || contextUsage.tokens === null)) {
						usageUnknown = true;
					}
				}
				lastStatus = computeContextWindowStatus(
					activeTokens,
					currentModel.contextWindow,
					windowState,
					resolved,
				);
			} else {
				lastStatus = undefined;
			}

			const contextWindow =
				typeof currentModel?.contextWindow === "number" && currentModel.contextWindow > 0
					? currentModel.contextWindow
					: readContextUsage()?.contextWindow;

			const statusText = formatStatusBarText({
				enabled: resolved.enabled,
				autoCompactEnabled: autoState.enabled,
				status: lastStatus,
				usageUnknown,
				contextWindow,
				windowState,
				asyncState: asyncCompactor.getVisualState(),
				config: resolved,
			});

			const footerColor = resolveStatusBarColor({
				enabled: resolved.enabled,
				autoCompactEnabled: autoState.enabled,
				status: lastStatus,
				usageUnknown,
			});
			lastFooterColor = footerColor;

			if (typeof ctx?.ui?.setStatus === "function") {
				ctx.ui.setStatus(STATUS_KEY, statusText);
			}

			syncCustomFooterRegistration(resolved.enabled && resolved.showStatus, footerColor);

			return lastStatus;
		}

		function buildSummaryRunner(ctx: any): SummaryModelRunner {
			return async (req: SummaryModelRequest): Promise<SummaryModelRunnerOutput> => {
				const observedHttpStatuses: number[] = [];
				try {
					const stream = ctx.modelRegistry.streamSimple(
						req.model,
						{
							...(req.systemPrompt !== undefined ? { systemPrompt: req.systemPrompt } : {}),
							messages: req.messages,
							...(req.tools !== undefined ? { tools: req.tools } : {}),
						},
						{
							...(req.toolChoice !== undefined ? { toolChoice: req.toolChoice } : {}),
							sessionId: req.sessionId,
							cacheRetention: req.cacheRetention,
							reasoning: req.reasoning,
							signal: req.signal,
							onResponse: (res: any) => {
								if (typeof res?.status === "number" && Number.isFinite(res.status)) {
									observedHttpStatuses.push(res.status);
								}
							},
						},
					);
					const result =
						stream && typeof stream.result === "function" ? await stream.result() : await stream;
					const message = result as AssistantLikeMessage;
					if (observedHttpStatuses.length > 0) {
						return {
							message,
							metadata: { observedHttpStatuses },
						};
					}
					return message;
				} catch (err) {
					if (observedHttpStatuses.length > 0 && err instanceof Error) {
						(err as Error & { observedHttpStatuses?: number[] }).observedHttpStatuses =
							observedHttpStatuses;
					}
					throw err;
				}
			};
		}

		async function runCompactionWithModel(args: {
			ctx: any;
			branchEntries: readonly SessionEntryLike[];
			targetModel: ModelLike;
			/** Model whose context window/config governs recent-suffix retention. */
			retentionModel?: ModelLike;
			triggerPhase: CodexCompactionDetails["triggerPhase"];
			customInstructions?: string;
			signal?: AbortSignal;
			precomputedProjection?: ProjectedEntryLike[];
			precomputedPlan?: HybridRetentionPlan;
		}): Promise<CompactionRunOutput | null> {
			const resolved = getEffectiveConfig(args.targetModel);
			const retentionModel = args.retentionModel ?? args.targetModel;
			const retentionResolved =
				args.retentionModel !== undefined
					? getEffectiveConfig(retentionModel)
					: resolved;
			const projection = args.precomputedProjection ?? buildSimpleProjection(args.branchEntries);
			let keepRecentTokensOverride: number | undefined;
			if (args.retentionModel !== undefined) {
				const cap = Math.max(0, Math.floor(retentionModel.contextWindow * 0.4));
				keepRecentTokensOverride = Math.min(retentionResolved.keepRecentTokens, cap);
			}
			const sessionCwd = resolveSessionCwd(args.ctx);
			const plan =
				args.precomputedPlan ??
				buildHybridRetentionPlan(projection, args.branchEntries, retentionResolved, {
					...(keepRecentTokensOverride !== undefined ? { keepRecentTokensOverride } : {}),
					triggerPhase: args.triggerPhase,
					targetContextWindow: retentionModel.contextWindow,
					cwd: sessionCwd,
					fileTools: retentionResolved.fileTools,
					observedNestedOps: snapshotObservedNestedOps(),
				});

			if (!plan) {
				return null;
			}

			const activeMessages = flattenProjectedMessages(projection);
			const messagesToSummarize = flattenProjectedMessages(plan.compactedEntries);
			const tools = getActiveToolDefinitions(pi);
			const systemPrompt =
				typeof args.ctx?.getSystemPrompt === "function"
					? args.ctx.getSystemPrompt()
					: undefined;
			const sessionId =
				typeof args.ctx?.sessionManager?.getSessionId === "function"
					? args.ctx.sessionManager.getSessionId()
					: undefined;
			const errorClassifiers = deps?.errorClassifiers ?? (await loadHostErrorClassifiers());

			const result = await summarize({
				model: args.targetModel,
				systemPrompt,
				tools,
				activeMessages,
				messagesToSummarize,
				previousSummary: plan.previousSummary,
				customInstructions: args.customInstructions,
				sessionId,
				thinkingLevel:
					args.ctx?.thinkingLevel === "off" ? undefined : args.ctx?.thinkingLevel,
				config: resolved,
				signal: args.signal,
				runModel: buildSummaryRunner(args.ctx),
				errorClassifiers,
			});

			const summary = formatCompactionSummary(result.summary, plan, { cwd: sessionCwd });
			const modelKey = formatModelKey(args.targetModel);
			const details: CodexCompactionDetails = {
				version: 1,
				source: "pi-codex-compact",
				triggerPhase: args.triggerPhase,
				strategy: result.strategy,
				windowNumber: windowState.windowNumber + 1,
				modelKey,
				readFiles: plan.fileOps.readFiles,
				modifiedFiles: plan.fileOps.modifiedFiles,
				retainedUserGoalCount: plan.retainedUserGoals.length,
				...(plan.retainedLastAssistantResponse ? { retainedLastAssistantResponse: true } : {}),
				preTrimmedToolResults: result.preTrimmedToolResults,
				droppedOldestGroups: result.droppedOldestGroups,
				cacheReadTokens: result.cacheReadTokens,
			};

			return {
				summary,
				firstKeptEntryId: plan.firstKeptEntryId,
				tokensBefore: plan.tokensBefore,
				usage: result.usage,
				details,
			};
		}

		function buildBoundaryCompactionResult(
			existingEntries: readonly unknown[] | undefined,
			compaction: {
				summary: string;
				firstKeptEntryId: string | null;
				usage?: TokenUsage;
				details: CodexCompactionDetails;
			},
			ctx: any,
		): { entries: unknown[] } {
			windowState = advanceWindowState(windowState, null, now());
			pendingDownshiftModel = null;
			downshiftCompactionPending = false;

			const compactionDraft = {
				type: "compaction" as const,
				summary: compaction.summary,
				firstKeptEntryId: compaction.firstKeptEntryId,
				details: compaction.details,
				...(compaction.usage !== undefined ? { usage: compaction.usage } : {}),
			};
			const windowDraft = {
				type: "custom" as const,
				customType: WINDOW_STATE_CUSTOM_TYPE,
				data: windowState,
			};

			refreshStatus(ctx, undefined, { usageUnknown: true });

			return {
				entries: [...(existingEntries ?? []), compactionDraft, windowDraft],
			};
		}

		function tryBuildReadyAsyncBoundaryResult(
			ctx: any,
			branchEntries: readonly SessionEntryLike[],
			modelKey: string,
			existingEntries: readonly unknown[] | undefined,
		): { entries: unknown[] } | null {
			const candidate = asyncCompactor.peekReadyCandidate();
			if (!candidate) {
				return null;
			}
			const resolution = resolveAsyncInstall(candidate, branchEntries, modelKey);
			if (!resolution.valid) {
				asyncCompactor.cancel(resolution.invalidReason ?? "invalid_candidate");
				return null;
			}
			asyncCompactor.takeReadyCandidate();
			return buildBoundaryCompactionResult(
				existingEntries,
				{
					summary: candidate.formattedSummary,
					firstKeptEntryId: resolution.firstKeptEntryId,
					usage: candidate.usage,
					details: {
						...candidate.details,
						asyncInstalled: true,
					},
				},
				ctx,
			);
		}

		function startBackgroundCompaction(
			ctx: any,
			branchEntries: readonly SessionEntryLike[],
			projection: readonly ProjectedEntryLike[],
			currentModel: ModelLike,
			resolved: ResolvedModelCompactConfig,
		): boolean {
			if (branchEntries.length === 0) {
				return false;
			}
			const sessionCwd = resolveSessionCwd(ctx);
			const plan = buildHybridRetentionPlan(projection, branchEntries, resolved, {
				triggerPhase: "async",
				targetContextWindow: currentModel.contextWindow,
				cwd: sessionCwd,
				fileTools: resolved.fileTools,
				observedNestedOps: snapshotObservedNestedOps(),
			});
			if (!plan) {
				return false;
			}

			const modelKey = formatModelKey(currentModel);
			const snapshot: AsyncCompactionSnapshot = {
				snapshotLeafId: branchEntries[branchEntries.length - 1].id,
				branchEntryIds: branchEntries.map((entry) => entry.id),
				modelKey,
				windowNumber: windowState.windowNumber,
				plan,
			};

			const activeMessages = flattenProjectedMessages(projection);
			const messagesToSummarize = flattenProjectedMessages(plan.compactedEntries);
			const tools = getActiveToolDefinitions(pi);
			const systemPrompt =
				typeof ctx?.getSystemPrompt === "function" ? ctx.getSystemPrompt() : undefined;
			const sessionId =
				typeof ctx?.sessionManager?.getSessionId === "function"
					? ctx.sessionManager.getSessionId()
					: undefined;
			const thinkingLevel =
				ctx?.thinkingLevel === "off" ? undefined : ctx?.thinkingLevel;
			const runModel = buildSummaryRunner(ctx);
			const targetWindowNumber = windowState.windowNumber + 1;

			return asyncCompactor.start({
				snapshot,
				now,
				onStateChange: () => {
					refreshStatus(ctx);
				},
				onDiscard: recordDiscardedAsyncUsage,
				execute: async (signal: AbortSignal) => {
					const errorClassifiers = deps?.errorClassifiers ?? (await loadHostErrorClassifiers());
					const result = await summarize({
						model: currentModel,
						systemPrompt,
						tools,
						activeMessages,
						messagesToSummarize,
						previousSummary: plan.previousSummary,
						sessionId,
						thinkingLevel,
						config: resolved,
						signal,
						runModel,
						errorClassifiers,
					});

					const formattedSummary = formatCompactionSummary(result.summary, plan, {
						cwd: sessionCwd,
					});
					const details: CodexCompactionDetails = {
						version: 1,
						source: "pi-codex-compact",
						triggerPhase: "async",
						strategy: result.strategy,
						windowNumber: targetWindowNumber,
						modelKey,
						readFiles: plan.fileOps.readFiles,
						modifiedFiles: plan.fileOps.modifiedFiles,
						retainedUserGoalCount: plan.retainedUserGoals.length,
						...(plan.retainedLastAssistantResponse ? { retainedLastAssistantResponse: true } : {}),
						preTrimmedToolResults: result.preTrimmedToolResults,
						droppedOldestGroups: result.droppedOldestGroups,
						cacheReadTokens: result.cacheReadTokens,
					};

					return {
						formattedSummary,
						usage: result.usage,
						details,
					};
				},
			});
		}

		// =========================================================================
		// Lifecycle Event Handlers
		// =========================================================================

		pi.on("session_start", (_event: any, ctx: any) => {
			sessionEpoch++;
			lastSettingsSyncCtx = ctx;
			const loaded = loadCodexCompactConfig({
				cwd: ctx?.cwd,
				agentDir: deps?.agentDir,
				projectTrusted:
					typeof ctx?.isProjectTrusted === "function" ? ctx.isProjectTrusted() : true,
				override: deps?.configOverride,
			});
			rawConfig = loaded.config;
			configWarnings = loaded.warnings;
			configSources = loaded.sources;

			nativeAutoCompactInitialized = false;
			syncNativeAutoCompactSetting();

			asyncCompactor.cancel("session_start");
			clearObservedNestedOps();
			pendingDownshiftModel = null;
			downshiftCompactionPending = false;
			activeCompactionToken = null;

			const branchEntries = getBranchEntries(ctx);
			windowState = restoreWindowStateFromEntries(branchEntries, toModelSnapshot(ctx?.model));

			if (configWarnings.length > 0) {
				notify(
					ctx,
					`Codex Compact config warnings (${configWarnings.length}): ${configWarnings[0]}`,
					"warning",
				);
			}

			ensureCustomFooterBridge();
			refreshStatus(ctx);
			if (!customFooterDetected) {
				emitCustomFooterEvent(CUSTOM_FOOTER_EVENTS.discover);
			}
			startSettingsWatcher(ctx);
		});

		pi.on("session_tree", (_event: any, ctx: any) => {
			sessionEpoch++;
			asyncCompactor.cancel("session_tree");
			pendingDownshiftModel = null;
			downshiftCompactionPending = false;

			const branchEntries = getBranchEntries(ctx);
			pruneObservedNestedOpsToBranch(branchEntries);
			windowState = restoreWindowStateFromEntries(branchEntries, toModelSnapshot(ctx?.model));
			refreshStatus(ctx);
		});

		pi.on("tool_execution_start", (event: any) => {
			if (
				typeof event?.toolCallId === "string" &&
				event.toolCallId.length > 0 &&
				typeof event?.parentToolCallId === "string" &&
				event.parentToolCallId.length > 0
			) {
				recordNestedParentLink(event.toolCallId, event.parentToolCallId);
			}
		});

		pi.on("tool_result", (event: any, ctx: any) => {
			if (
				typeof event?.toolCallId !== "string" ||
				event.toolCallId.length === 0 ||
				typeof event?.parentToolCallId !== "string" ||
				event.parentToolCallId.length === 0
			) {
				return;
			}
			recordNestedParentLink(event.toolCallId, event.parentToolCallId);
			if (event.isError === true) {
				pendingNestedOps.delete(event.toolCallId);
				return;
			}
			const ops = extractFileOpsFromToolInvocation(event.toolName, event.input, {
				cwd: resolveSessionCwd(ctx),
				fileTools: rawConfig.fileTools,
			});
			if (ops.length === 0) {
				return;
			}
			const rootCallId = resolveRootToolCallId(event.parentToolCallId);
			pendingNestedOps.set(event.toolCallId, {
				rootCallId,
				ops: ops.map((op) => ({ ...op, callId: event.toolCallId })),
			});
		});

		pi.on("tool_execution_end", (event: any) => {
			if (
				typeof event?.toolCallId !== "string" ||
				event.toolCallId.length === 0 ||
				typeof event?.parentToolCallId !== "string" ||
				event.parentToolCallId.length === 0
			) {
				return;
			}
			const pending = pendingNestedOps.get(event.toolCallId);
			pendingNestedOps.delete(event.toolCallId);
			if (!pending || event.isError === true) {
				return;
			}
			let list = observedNestedOpsByRoot.get(pending.rootCallId);
			if (!list) {
				if (observedNestedOpsByRoot.size >= MAX_OBSERVED_NESTED_ROOTS) {
					const oldestRoot = observedNestedOpsByRoot.keys().next().value;
					if (oldestRoot !== undefined) observedNestedOpsByRoot.delete(oldestRoot);
				}
				list = [];
				observedNestedOpsByRoot.set(pending.rootCallId, list);
			}
			for (const op of pending.ops) {
				if (list.length >= MAX_OBSERVED_OPS_PER_ROOT) break;
				list.push(op);
			}
		});

		pi.on("model_select", (event: any, ctx: any) => {
			asyncCompactor.cancel("model_select");

			const prevModel = event?.previousModel as ModelLike | undefined;
			const nextModel = (event?.model ?? ctx?.model) as ModelLike | undefined;

			if (prevModel && nextModel) {
				const branchEntries = getBranchEntries(ctx);
				const projection = buildSimpleProjection(branchEntries);
				const activeTokens = estimateActiveContextTokens(projection, branchEntries);
				const resolved = getEffectiveAutoTriggerConfig(nextModel);

				const decision = evaluateCompactionTrigger({
					phase: "pre_turn",
					activeContextTokens: activeTokens,
					currentModel: toModelSnapshot(nextModel)!,
					previousModel: toModelSnapshot(prevModel),
					windowState,
					config: resolved,
					hasPendingAsyncCandidate: false,
					hasInFlightAsync: false,
					hasFollowUpWork: false,
				});

				windowState = {
					...windowState,
					lastModel: toModelSnapshot(nextModel),
				};

				if (decision.action === "model_downshift") {
					pendingDownshiftModel = prevModel;
					refreshStatus(ctx, activeTokens, {
						usageUnknown: hasUnconfirmedPostCompactionUsage(projection, branchEntries),
					});

					if (typeof ctx?.isIdle === "function" && ctx.isIdle() && typeof ctx?.compact === "function") {
						downshiftCompactionPending = true;
						notify(
							ctx,
							`Model downshift detected (${formatModelKey(prevModel)} -> ${formatModelKey(nextModel)}); compacting with previous model.`,
							"info",
						);
						ctx.compact({
							onError: () => {
								downshiftCompactionPending = false;
							},
						});
					}
					return;
				}
			} else if (nextModel) {
				windowState = {
					...windowState,
					lastModel: toModelSnapshot(nextModel),
				};
			}

			pendingDownshiftModel = null;
			downshiftCompactionPending = false;
			refreshStatus(ctx);
		});

		pi.on("before_agent_start", (_event: any, ctx: any) => {
			const currentModel = ctx?.model as ModelLike | undefined;
			if (!currentModel) {
				refreshStatus(ctx);
				return;
			}

			const resolved = getEffectiveAutoTriggerConfig(currentModel);
			if (pendingDownshiftModel && resolved.enabled) {
				const branchEntries = getBranchEntries(ctx);
				const projection = buildSimpleProjection(branchEntries);
				const activeTokens = estimateActiveContextTokens(projection, branchEntries);

				const decision = evaluateCompactionTrigger({
					phase: "pre_turn",
					activeContextTokens: activeTokens,
					currentModel: toModelSnapshot(currentModel)!,
					previousModel: toModelSnapshot(pendingDownshiftModel),
					windowState,
					config: resolved,
					hasPendingAsyncCandidate: asyncCompactor.hasReadyCandidate(),
					hasInFlightAsync: asyncCompactor.hasInFlight(),
					hasFollowUpWork: false,
				});

				if (decision.action === "model_downshift") {
					notify(
						ctx,
						`Context exceeds ${formatModelKey(currentModel)} limit; downshift compaction will use ${formatModelKey(pendingDownshiftModel)}.`,
						"info",
					);
				} else {
					pendingDownshiftModel = null;
					downshiftCompactionPending = false;
				}
				refreshStatus(ctx, activeTokens, {
					usageUnknown: hasUnconfirmedPostCompactionUsage(projection, branchEntries),
				});
				return;
			}

			refreshStatus(ctx);
		});

		pi.on("session_before_compact", async (event: any, ctx: any) => {
			lastSettingsSyncCtx = ctx;
			const currentModel = ctx?.model as ModelLike | undefined;
			const resolved = getEffectiveConfig(currentModel);
			if (!resolved.enabled || !currentModel) {
				return undefined;
			}

			const autoState = getAutoCompactState();
			if (!autoState.enabled && event?.reason === "threshold") {
				asyncCompactor.cancel("auto_compact_disabled");
				return { cancel: true };
			}

			const branchEntries = (event?.branchEntries ?? getBranchEntries(ctx)) as SessionEntryLike[];
			const modelKey = formatModelKey(currentModel);

			// Zero-latency install of ready async candidate when no custom instructions override it.
			if (!event?.customInstructions && !downshiftCompactionPending) {
				const candidate = asyncCompactor.peekReadyCandidate();
				if (candidate) {
					const resolution = resolveAsyncInstall(candidate, branchEntries, modelKey);
					if (resolution.valid) {
						asyncCompactor.takeReadyCandidate();
						pendingDownshiftModel = null;
						downshiftCompactionPending = false;
						refreshStatus(ctx, undefined, { usageUnknown: true });
						return {
							compaction: {
								summary: candidate.formattedSummary,
								firstKeptEntryId: resolution.firstKeptEntryId ?? (null as unknown as string),
								tokensBefore: candidate.snapshot.plan.tokensBefore,
								usage: candidate.usage,
								details: {
									...candidate.details,
									asyncInstalled: true,
								},
							},
						};
					}
					asyncCompactor.cancel(resolution.invalidReason ?? "invalid_candidate");
				}
			}

			asyncCompactor.cancel("session_before_compact");

			const useDownshiftModel =
				pendingDownshiftModel !== null &&
				(downshiftCompactionPending || event?.reason !== "manual");
			const compactionModel = useDownshiftModel ? pendingDownshiftModel! : currentModel;

			downshiftCompactionPending = false;
			if (useDownshiftModel) {
				pendingDownshiftModel = null;
			}

			const triggerPhase: CodexCompactionDetails["triggerPhase"] = useDownshiftModel
				? "pre_turn"
				: event?.reason === "manual"
					? "manual"
					: event?.reason === "overflow"
						? "overflow"
						: "pre_turn";

			const myToken = Symbol("compaction");
			activeCompactionToken = myToken;
			try {
				const result = await runCompactionWithModel({
					ctx,
					branchEntries,
					targetModel: compactionModel,
					retentionModel: useDownshiftModel ? currentModel : undefined,
					triggerPhase,
					customInstructions: event?.customInstructions,
					signal: event?.signal,
				});

				if (!result) {
					return undefined;
				}

				return {
					compaction: {
						summary: result.summary,
						firstKeptEntryId: result.firstKeptEntryId ?? (null as unknown as string),
						tokensBefore: result.tokensBefore,
						usage: result.usage,
						details: result.details,
					},
				};
			} catch (error) {
				if (event?.signal?.aborted || isAbortError(error)) {
					return { cancel: true };
				}
				const message = error instanceof Error ? error.message : String(error);
				notify(
					ctx,
					`Codex Compact failed (${message}); falling back to Pi built-in compaction.`,
					"warning",
				);
				return undefined;
			} finally {
				if (activeCompactionToken === myToken) {
					activeCompactionToken = null;
				}
			}
		});

		pi.on("session_compact", (event: any, ctx: any) => {
			sessionEpoch++;
			windowState = advanceWindowState(
				windowState,
				event?.compactionEntry?.id ?? null,
				now(),
			);
			pendingDownshiftModel = null;
			downshiftCompactionPending = false;
			asyncCompactor.cancel("session_compact");

			if (typeof pi?.appendEntry === "function") {
				pi.appendEntry(WINDOW_STATE_CUSTOM_TYPE, windowState);
			}
			refreshStatus(ctx, undefined, { usageUnknown: true });
		});

		pi.on("turn_end", async (event: any, ctx: any) => {
			const startEpoch = sessionEpoch;
			const currentModel = ctx?.model as ModelLike | undefined;
			const resolved = getEffectiveConfig(currentModel);

			if (!resolved.enabled || event?.outcome !== "completed" || !currentModel) {
				refreshStatus(ctx);
				return undefined;
			}

			// Avoid appending a duplicate compaction draft if another handler already added one.
			if (Array.isArray(event?.entries) && event.entries.some((d: any) => d?.type === "compaction")) {
				refreshStatus(ctx, undefined, { usageUnknown: true });
				return undefined;
			}

			// Lock the window's server usage prefill baseline on the first observed assistant turn.
			if (event?.message?.role === "assistant" && event.message.usage) {
				windowState = recordServerUsageBaseline(windowState, event.message.usage);
			}

			const autoState = getAutoCompactState();
			if (!autoState.enabled) {
				refreshStatus(ctx);
				return undefined;
			}

			const branchEntries = getBranchEntries(ctx);
			const projection = buildSimpleProjection(branchEntries);
			const activeTokens = estimateActiveContextTokens(projection, branchEntries);
			const usageUnknown = hasUnconfirmedPostCompactionUsage(projection, branchEntries);
			const modelKey = formatModelKey(currentModel);

			// 1. Install a ready background candidate immediately if still valid.
			const readyResult = tryBuildReadyAsyncBoundaryResult(
				ctx,
				branchEntries,
				modelKey,
				event?.entries,
			);
			if (readyResult) {
				return readyResult;
			}

			// 2. Evaluate mid-turn trigger policy.
			const hasFollowUpWork =
				(event?.toolResults?.length ?? 0) > 0 ||
				(event?.context?.pendingMessages?.length ?? 0) > 0 ||
				Boolean(event?.context?.canContinue);

			const decision = evaluateCompactionTrigger({
				phase: "mid_turn",
				activeContextTokens: activeTokens,
				currentModel: toModelSnapshot(currentModel)!,
				previousModel: toModelSnapshot(pendingDownshiftModel),
				windowState,
				config: resolved,
				hasPendingAsyncCandidate: asyncCompactor.hasReadyCandidate(),
				hasInFlightAsync: asyncCompactor.hasInFlight(),
				hasFollowUpWork,
			});

			lastStatus = decision.status;

			if (decision.action === "sync_compact" || decision.action === "model_downshift") {
				if (activeCompactionToken !== null) {
					refreshStatus(ctx, activeTokens, { usageUnknown });
					return undefined;
				}
				asyncCompactor.cancel(decision.reason);

				const useDownshiftModel =
					decision.action === "model_downshift" && pendingDownshiftModel !== null;
				const targetModel = useDownshiftModel ? pendingDownshiftModel! : currentModel;

				const myToken = Symbol("compaction");
				activeCompactionToken = myToken;
				try {
					const result = await runCompactionWithModel({
						ctx,
						branchEntries,
						targetModel,
						retentionModel: useDownshiftModel ? currentModel : undefined,
						triggerPhase: "mid_turn",
						signal: ctx?.signal,
						precomputedProjection: projection,
					});

					if (!result) {
						refreshStatus(ctx, activeTokens, { usageUnknown });
						return undefined;
					}
					if (sessionEpoch !== startEpoch) {
						refreshStatus(ctx);
						return undefined;
					}

					return buildBoundaryCompactionResult(event?.entries, result, ctx);
				} catch (error) {
					if (!isAbortError(error)) {
						const message = error instanceof Error ? error.message : String(error);
						notify(ctx, `Mid-turn compaction failed: ${message}`, "warning");
					}
					refreshStatus(ctx, activeTokens, { usageUnknown });
					return undefined;
				} finally {
					if (activeCompactionToken === myToken) {
						activeCompactionToken = null;
					}
				}
			}

			if (decision.action === "start_async") {
				startBackgroundCompaction(ctx, branchEntries, projection, currentModel, resolved);
				refreshStatus(ctx, activeTokens, { usageUnknown });
				return undefined;
			}

			refreshStatus(ctx, activeTokens, { usageUnknown });
			return undefined;
		});

		pi.on("agent_before_settle", async (event: any, ctx: any) => {
			const startEpoch = sessionEpoch;
			let currentModel = ctx?.model as ModelLike | undefined;
			let resolved = getEffectiveAutoTriggerConfig(currentModel);

			if (
				!resolved.enabled ||
				event?.outcome !== "completed" ||
				!currentModel ||
				(event?.context?.pendingMessages?.length ?? 0) > 0
			) {
				refreshStatus(ctx);
				return undefined;
			}

			if (Array.isArray(event?.entries) && event.entries.some((d: any) => d?.type === "compaction")) {
				refreshStatus(ctx, undefined, { usageUnknown: true });
				return undefined;
			}

			let branchEntries = getBranchEntries(ctx);
			let projection = buildSimpleProjection(branchEntries);
			let activeTokens = estimateActiveContextTokens(projection, branchEntries);
			let usageUnknown = hasUnconfirmedPostCompactionUsage(projection, branchEntries);
			let modelKey = formatModelKey(currentModel);

			// 1. Install ready background candidate immediately if valid.
			const readyResult = tryBuildReadyAsyncBoundaryResult(
				ctx,
				branchEntries,
				modelKey,
				event?.entries,
			);
			if (readyResult) {
				return readyResult;
			}

			// 2. Evaluate post-turn idle trigger policy.
			let decision = evaluateCompactionTrigger({
				phase: "post_turn",
				activeContextTokens: activeTokens,
				currentModel: toModelSnapshot(currentModel)!,
				previousModel: toModelSnapshot(pendingDownshiftModel),
				windowState,
				config: resolved,
				hasPendingAsyncCandidate: asyncCompactor.hasReadyCandidate(),
				hasInFlightAsync: asyncCompactor.hasInFlight(),
				hasFollowUpWork: false,
			});

			lastStatus = decision.status;

			if (
				decision.action === "post_turn_compact" ||
				decision.action === "sync_compact" ||
				decision.action === "model_downshift"
			) {
				if (activeCompactionToken !== null) {
					refreshStatus(ctx, activeTokens, { usageUnknown });
					return undefined;
				}

				// If a background compaction is already in flight, await and validate it before
				// falling back to a fresh synchronous compaction call.
				if (decision.action !== "model_downshift" && asyncCompactor.hasInFlight()) {
					const awaited: AsyncCompactionCandidate | null = await asyncCompactor.waitForPending(
						15_000,
					);
					if (sessionEpoch !== startEpoch) {
						refreshStatus(ctx);
						return undefined;
					}
					if (awaited) {
						const latestModel = ctx?.model as ModelLike | undefined;
						if (latestModel) {
							const latestBranch = getBranchEntries(ctx);
							const latestModelKey = formatModelKey(latestModel);
							const resolution = resolveAsyncInstall(awaited, latestBranch, latestModelKey);
							if (resolution.valid) {
								asyncCompactor.takeReadyCandidate();
								return buildBoundaryCompactionResult(
									event?.entries,
									{
										summary: awaited.formattedSummary,
										firstKeptEntryId: resolution.firstKeptEntryId,
										usage: awaited.usage,
										details: {
											...awaited.details,
											asyncInstalled: true,
										},
									},
									ctx,
								);
							}
							asyncCompactor.cancel(resolution.invalidReason ?? "invalid_candidate");
						}
					}

					// The wait may have timed out or the candidate may have become stale. Re-read
					// all live state and re-evaluate before launching a synchronous compaction.
					const latestModel = ctx?.model as ModelLike | undefined;
					if (!latestModel) {
						refreshStatus(ctx);
						return undefined;
					}
					currentModel = latestModel;
					resolved = getEffectiveAutoTriggerConfig(currentModel);
					if (!resolved.enabled) {
						refreshStatus(ctx);
						return undefined;
					}
					branchEntries = getBranchEntries(ctx);
					projection = buildSimpleProjection(branchEntries);
					activeTokens = estimateActiveContextTokens(projection, branchEntries);
					usageUnknown = hasUnconfirmedPostCompactionUsage(projection, branchEntries);
					modelKey = formatModelKey(currentModel);
					decision = evaluateCompactionTrigger({
						phase: "post_turn",
						activeContextTokens: activeTokens,
						currentModel: toModelSnapshot(currentModel)!,
						previousModel: toModelSnapshot(pendingDownshiftModel),
						windowState,
						config: resolved,
						hasPendingAsyncCandidate: asyncCompactor.hasReadyCandidate(),
						hasInFlightAsync: asyncCompactor.hasInFlight(),
						hasFollowUpWork: false,
					});
					lastStatus = decision.status;

					if (
						decision.action !== "post_turn_compact" &&
						decision.action !== "sync_compact" &&
						decision.action !== "model_downshift"
					) {
						refreshStatus(ctx, activeTokens, { usageUnknown });
						return undefined;
					}
				}

				asyncCompactor.cancel(decision.reason);

				const useDownshiftModel =
					decision.action === "model_downshift" && pendingDownshiftModel !== null;
				const targetModel = useDownshiftModel ? pendingDownshiftModel! : currentModel;

				const myToken = Symbol("compaction");
				activeCompactionToken = myToken;
				try {
					const result = await runCompactionWithModel({
						ctx,
						branchEntries,
						targetModel,
						retentionModel: useDownshiftModel ? currentModel : undefined,
						triggerPhase: "post_turn",
						signal: ctx?.signal,
						precomputedProjection: projection,
					});

					if (!result) {
						refreshStatus(ctx, activeTokens, { usageUnknown });
						return undefined;
					}
					if (sessionEpoch !== startEpoch) {
						refreshStatus(ctx);
						return undefined;
					}

					return buildBoundaryCompactionResult(event?.entries, result, ctx);
				} catch (error) {
					if (!isAbortError(error)) {
						const message = error instanceof Error ? error.message : String(error);
						notify(ctx, `Post-turn compaction failed: ${message}`, "warning");
					}
					refreshStatus(ctx, activeTokens, { usageUnknown });
					return undefined;
				} finally {
					if (activeCompactionToken === myToken) {
						activeCompactionToken = null;
					}
				}
			}

			if (decision.action === "start_async") {
				startBackgroundCompaction(ctx, branchEntries, projection, currentModel, resolved);
				refreshStatus(ctx, activeTokens, { usageUnknown });
				return undefined;
			}

			refreshStatus(ctx, activeTokens, { usageUnknown });
			return undefined;
		});

		pi.on("session_shutdown", () => {
			sessionEpoch++;
			stopSettingsWatcher();
			lastSettingsSyncCtx = null;
			asyncCompactor.cancel("shutdown");
			clearObservedNestedOps();
			unregisterFromCustomFooter();
			customFooterDetected = false;
			if (customFooterReadyUnsub) {
				customFooterReadyUnsub();
				customFooterReadyUnsub = null;
			}
		});

		// =========================================================================
		// Slash Command: /codex-compact
		// =========================================================================

		if (typeof pi?.registerCommand === "function") {
			pi.registerCommand("codex-compact", {
				description:
					"Toggle Codex Compact extension (subcommands: auto, status, reset-window, help)",
				getArgumentCompletions: (prefix: string) =>
					getCodexCompactArgumentCompletions(prefix),
				handler: async (args: string, ctx: any) => {
					const { subcommand, rest } = parseCodexCompactCommandArgs(args ?? "");
					const currentModel = ctx?.model as ModelLike | undefined;
					const resolved = getEffectiveConfig(currentModel);
					const autoState = getAutoCompactState();

					switch (subcommand) {
						case "toggle": {
							const nextEnabled = !resolved.enabled;
							runtimeEnabledOverride = nextEnabled;
							if (!nextEnabled) {
								asyncCompactor.cancel("disabled");
								pendingDownshiftModel = null;
								downshiftCompactionPending = false;
							}
							refreshStatus(ctx);
							notify(
								ctx,
								nextEnabled
									? "Codex Compact extension enabled."
									: "Codex Compact extension disabled (using Pi built-in compaction).",
								"info",
							);
							break;
						}
						case "auto": {
							const arg = rest.trim().toLowerCase();
							let nextAuto: boolean;
							if (arg === "") {
								nextAuto = !autoState.enabled;
							} else if (arg === "on") {
								nextAuto = true;
							} else if (arg === "off") {
								nextAuto = false;
							} else {
								notify(ctx, "Usage: /codex-compact auto [on|off]", "warning");
								break;
							}

							runtimeAutoCompactOverride = nextAuto;
							if (!nextAuto) {
								asyncCompactor.cancel("auto_compact_disabled");
								pendingDownshiftModel = null;
								downshiftCompactionPending = false;
							}
							refreshStatus(ctx);
							notify(
								ctx,
								`Codex Compact auto-compaction ${nextAuto ? "enabled" : "disabled"} for this session${
									!resolved.enabled ? " (extension is currently disabled)" : ""
								}.`,
								"info",
							);
							break;
						}
						case "status": {
							const status = refreshStatus(ctx);
							const latestAutoState = getAutoCompactState();
							const report = formatDetailedStatusReport({
								config: resolved,
								rawConfig,
								autoCompactEnabled: latestAutoState.enabled,
								autoCompactSource: latestAutoState.source,
								nativeAutoCompactEnabled: latestAutoState.nativeEnabled,
								configSources,
								status,
								windowState,
								asyncState: asyncCompactor.getVisualState(),
								modelKey: currentModel ? formatModelKey(currentModel) : undefined,
								pendingDownshiftFrom: pendingDownshiftModel
									? formatModelKey(pendingDownshiftModel)
									: null,
								warnings: configWarnings,
							});
							notify(ctx, report, "info");
							break;
						}
						case "reset-window": {
							windowState = {
								...windowState,
								prefillBaselineTokens: null,
								prefillBaselineSource: null,
							};
							if (typeof pi?.appendEntry === "function") {
								pi.appendEntry(WINDOW_STATE_CUSTOM_TYPE, windowState);
							}
							asyncCompactor.cancel("reset-window");
							refreshStatus(ctx);
							notify(
								ctx,
								`Window #${windowState.windowNumber} baseline reset.`,
								"info",
							);
							break;
						}
						case "help":
						default: {
							notify(ctx, formatCommandHelp(), "info");
							break;
						}
					}
				},
			});
		}
	};
}

export default createCodexCompactExtension();

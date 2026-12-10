/**
 * Shared structural contracts for pi-codex-compact.
 *
 * All core modules import types from this file rather than runtime-importing
 * host-provided @earendil-works/pi-* packages so that unit and integration
 * tests run directly under Node's built-in test runner without host bundling.
 */

// ============================================================================
// Minimal Pi-compatible structural message & session types
// ============================================================================

export interface TextContentPart {
	type: "text";
	text: string;
}

export interface ImageContentPart {
	type: "image";
	data?: string;
	mimeType?: string;
	[key: string]: unknown;
}

export interface ToolCallContentPart {
	type: "toolCall";
	id: string;
	name: string;
	arguments: Record<string, unknown>;
}

export interface ThinkingContentPart {
	type: "thinking";
	thinking: string;
	thinkingSignature?: string;
	[key: string]: unknown;
}

export type ContentPart =
	| TextContentPart
	| ImageContentPart
	| ToolCallContentPart
	| ThinkingContentPart
	| { type: string; [key: string]: unknown };

export interface TokenUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost?: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
}

export interface SystemLikeMessage {
	role: "system";
	content: string | ContentPart[];
	timestamp?: number;
	[key: string]: unknown;
}

export interface UserLikeMessage {
	role: "user";
	content: string | ContentPart[];
	timestamp: number;
	[key: string]: unknown;
}

export interface AssistantLikeMessage {
	role: "assistant";
	content: ContentPart[];
	api?: string;
	provider?: string;
	model?: string;
	usage?: TokenUsage;
	stopReason?: "stop" | "length" | "toolUse" | "error" | "aborted" | "pending" | string;
	errorMessage?: string;
	timestamp: number;
	[key: string]: unknown;
}

export interface ToolResultLikeMessage {
	role: "toolResult";
	toolCallId: string;
	toolName: string;
	content: ContentPart[];
	isError?: boolean;
	timestamp: number;
	[key: string]: unknown;
}

export interface BashExecutionLikeMessage {
	role: "bashExecution";
	command: string;
	output: string;
	exitCode?: number;
	cancelled?: boolean;
	truncated?: boolean;
	fullOutputPath?: string;
	/** Why the full output could not be saved, when it was truncated. */
	fullOutputError?: string;
	excludeFromContext?: boolean;
	timestamp: number;
}

export interface CustomLikeMessage {
	role: "custom";
	customType: string;
	content: string | ContentPart[];
	display: boolean;
	details?: unknown;
	timestamp: number;
}

export interface BranchSummaryLikeMessage {
	role: "branchSummary";
	summary: string;
	fromId: string | null;
	timestamp: number;
}

export interface CompactionSummaryLikeMessage {
	role: "compactionSummary";
	summary: string;
	tokensBefore: number;
	timestamp: number;
}

export type AgentLikeMessage =
	| SystemLikeMessage
	| UserLikeMessage
	| AssistantLikeMessage
	| ToolResultLikeMessage
	| BashExecutionLikeMessage
	| CustomLikeMessage
	| BranchSummaryLikeMessage
	| CompactionSummaryLikeMessage;

export type LlmLikeMessage =
	| SystemLikeMessage
	| UserLikeMessage
	| AssistantLikeMessage
	| ToolResultLikeMessage;

export interface SessionEntryLike {
	type: string;
	id: string;
	parentId: string | null;
	timestamp: string;
	message?: AgentLikeMessage;
	summary?: string;
	firstKeptEntryId?: string;
	tokensBefore?: number;
	systemMessage?: SystemLikeMessage;
	details?: unknown;
	fromHook?: boolean;
	usage?: TokenUsage;
	customType?: string;
	data?: unknown;
	content?: string | ContentPart[];
	display?: boolean;
	targetId?: string;
	replacement?: { content: unknown } | null;
	[key: string]: unknown;
}

export interface ProjectedEntryLike {
	sourceEntry: SessionEntryLike;
	messages: AgentLikeMessage[];
}

export interface ModelLike {
	provider: string;
	id: string;
	api?: string;
	contextWindow: number;
	maxTokens?: number;
	reasoning?: boolean;
	[key: string]: unknown;
}

export interface ToolLike {
	name: string;
	description: string;
	parameters: Record<string, unknown>;
}

// ============================================================================
// Plugin Configuration
// ============================================================================

export type AutoCompactScope = "total" | "body_after_prefix";

export interface ModelCompactOverride {
	autoCompactPercent?: number;
	autoCompactTokenLimit?: number;
	bodyAfterPrefixTokenLimit?: number;
	hardWindowPercent?: number;
	postTurnPercent?: number;
	asyncThresholdPercent?: number;
	keepRecentTokens?: number;
	retainedUserMessagesMaxTokens?: number;
}

export interface TrackedFileToolConfig {
	/** Exact tool name to track (no wildcards or suffix matching). */
	name: string;
	operation: "read" | "modify";
	/** Top-level argument property name holding a path string or string[]. */
	pathArgument: string;
	/** Optional base directory for relative paths from this tool; defaults to execution cwd. */
	baseDir?: string;
}

export interface CodexCompactConfig {
	/** Master switch for the extension's automatic compaction logic. */
	enabled: boolean;
	/** Scope for threshold checks: full active context or net growth after window baseline. */
	scope: AutoCompactScope;
	/** Default auto-compaction percentage of model context window (Codex default: 90). */
	autoCompactPercent: number;
	/** Optional absolute token cap for auto-compaction (min with percentage limit). */
	autoCompactTokenLimit?: number;
	/** Optional net growth token cap used when scope === "body_after_prefix". */
	bodyAfterPrefixTokenLimit?: number;
	/** Hard ceiling percentage of model context window that always forces compaction. */
	hardWindowPercent: number;
	/** Idle post-turn threshold percentage (0 disables post-turn compaction). */
	postTurnPercent: number;
	/** Enable speculative background compaction ahead of the hard threshold. */
	asyncEnabled: boolean;
	/** Context window percentage at which background compaction starts. */
	asyncThresholdPercent: number;
	/** Enable pre-switch compaction using the previous model when downshifting context window. */
	modelDownshiftEnabled: boolean;
	/** Recent verbatim conversation suffix budget in tokens (Pi-style continuity). */
	keepRecentTokens: number;
	/** Budget for historical verbatim user goal anchors embedded in the summary (Codex-style). */
	retainedUserMessagesMaxTokens: number;
	/** Prefer same-prefix conversation summarization to maximize prompt-cache hits. */
	cacheFriendlyPrefix: boolean;
	/** Maximum tool result length (chars) before pre-trimming when approaching context limit. */
	preTrimToolResultMaxChars: number;
	/** Max number of oldest-group drop retries if summarization itself hits context overflow. */
	maxOverflowDropRetries: number;
	/** Fallback to serialized transcript summarization if same-prefix request is rejected. */
	fallbackToSerializedTranscript: boolean;
	/** Output token headroom reserved for summary generation. */
	summaryOutputReserveTokens: number;
	/** Show compact window status in the Pi TUI status line. */
	showStatus: boolean;
	/** Opt-in local custom/MCP file tools to include in read/modified file tracking. */
	fileTools: TrackedFileToolConfig[];
	/** Per-model overrides keyed by exact "provider/modelId". */
	modelOverrides: Record<string, ModelCompactOverride>;
}

export interface ResolvedModelCompactConfig extends Omit<CodexCompactConfig, "modelOverrides"> {
	modelKey?: string;
}

// ============================================================================
// Window State & Trigger Decisions
// ============================================================================

export type PrefillBaselineSource = "server" | "estimated";

export interface ModelSnapshot {
	provider: string;
	id: string;
	contextWindow: number;
}

export interface WindowState {
	windowNumber: number;
	prefillBaselineTokens: number | null;
	prefillBaselineSource: PrefillBaselineSource | null;
	lastModel: ModelSnapshot | null;
	lastCompactionLeafId: string | null;
	lastCompactionAt: number | null;
}

export type TriggerPhase = "pre_turn" | "mid_turn" | "post_turn";

export type CompactionTriggerPhase = TriggerPhase | "manual" | "overflow" | "async";

export type TriggerAction =
	| "none"
	| "model_downshift"
	| "sync_compact"
	| "post_turn_compact"
	| "start_async";

export interface ContextWindowStatus {
	activeContextTokens: number;
	scopeTokens: number;
	autoCompactLimit: number;
	hardWindowLimit: number;
	postTurnLimit: number | null;
	asyncThresholdLimit: number | null;
	prefillBaselineTokens: number | null;
	usagePercent: number;
	tokenLimitReached: boolean;
	hardLimitReached: boolean;
	postTurnReached: boolean;
	asyncThresholdReached: boolean;
}

export interface TriggerEvaluationInput {
	phase: TriggerPhase;
	activeContextTokens: number;
	currentModel: ModelSnapshot;
	previousModel?: ModelSnapshot | null;
	windowState: WindowState;
	config: ResolvedModelCompactConfig;
	hasPendingAsyncCandidate: boolean;
	hasInFlightAsync: boolean;
	hasFollowUpWork: boolean;
}

export interface TriggerDecision {
	action: TriggerAction;
	reason: string;
	status: ContextWindowStatus;
	/** For model_downshift, indicates which model should perform the compaction. */
	compactionModel?: ModelSnapshot;
}

// ============================================================================
// Hybrid Retention & File Tracking
// ============================================================================

export interface TrackedFileOperations {
	readFiles: string[];
	modifiedFiles: string[];
}

export interface ObservedFileOperation {
	operation: "read" | "modify";
	/** Canonical lexical absolute path resolved against execution-time cwd. */
	path: string;
	/** Optional nested call id (`<parentId>/<n>`) for deduplicating against persisted `nestedCalls`. */
	callId?: string;
}

export interface RetainedUserGoal {
	entryId: string;
	timestamp: number;
	text: string;
	truncated: boolean;
}

export interface RetainedAssistantResponse {
	entryId: string;
	timestamp: number;
	text: string;
	truncated: boolean;
	stopReason?: string;
}

export interface HybridRetentionPlan {
	/** Entry ID of the first kept entry in the recent verbatim suffix (null => retain-none). */
	firstKeptEntryId: string | null;
	/** Index inside projectedEntries corresponding to firstKeptEntryId, or projectedEntries.length if retain-none. */
	firstKeptIndex: number;
	/** Index inside projectedEntries where the summarized span begins (after previous compaction). */
	boundaryStartIndex: number;
	/** Previous compaction summary if present in active projection. */
	previousSummary?: string;
	/** Previous compaction details if present. */
	previousDetails?: unknown;
	/** Projected entries being compacted away (boundaryStartIndex .. firstKeptIndex). */
	compactedEntries: ProjectedEntryLike[];
	/** Projected entries retained verbatim (firstKeptIndex .. end). */
	keptEntries: ProjectedEntryLike[];
	/** Whether the cut fell inside a single user-message span. */
	isSplitTurn: boolean;
	/** Historical verbatim user goals extracted from compactedEntries within budget. */
	retainedUserGoals: RetainedUserGoal[];
	/**
	 * Bounded plain-text excerpt of the last final assistant response when it fell
	 * into compactedEntries instead of keptEntries (e.g. oversized report, giant
	 * thinking block, or tight downshift budget).
	 */
	retainedLastAssistantResponse?: RetainedAssistantResponse;
	/** Cumulative read/modified files across previous compaction + compactedEntries. */
	fileOps: TrackedFileOperations;
	/** Estimated context tokens before compaction. */
	tokensBefore: number;
}

// ============================================================================
// Summarizer
// ============================================================================

export type SummarizationStrategy = "same_prefix_cache_friendly" | "serialized_fallback";

export interface SummaryModelRequest {
	model: ModelLike;
	systemPrompt?: string;
	tools?: ToolLike[];
	messages: LlmLikeMessage[];
	/** Only set when tools are non-empty to avoid HTTP 400 on strict providers. */
	toolChoice?: "none";
	sessionId?: string;
	cacheRetention?: "none" | "short" | "long";
	reasoning?: string;
	signal?: AbortSignal;
}

export interface SummaryRunnerResponseMetadata {
	/** HTTP status codes observed from `onResponse` across retries in chronological order. */
	observedHttpStatuses?: number[];
	/** Structured HTTP status directly attached to a thrown error, if available. */
	errorHttpStatus?: number;
}

export type SummaryModelRunnerOutput =
	| AssistantLikeMessage
	| {
			message: AssistantLikeMessage;
			metadata?: SummaryRunnerResponseMetadata;
	  };

export type SummaryModelRunner = (request: SummaryModelRequest) => Promise<SummaryModelRunnerOutput>;

export interface SummaryErrorClassifiers {
	isContextOverflow?: (message: AssistantLikeMessage, contextWindow?: number) => boolean;
	isRetryableAssistantError?: (message: AssistantLikeMessage) => boolean;
}

export interface SummarizeInput {
	model: ModelLike;
	systemPrompt?: string;
	tools?: ToolLike[];
	/** Full active projected messages up to snapshot cutoff (for same-prefix cache hit). */
	activeMessages: AgentLikeMessage[];
	/** Messages specifically being summarized (used for serialized fallback or split context). */
	messagesToSummarize: AgentLikeMessage[];
	previousSummary?: string;
	customInstructions?: string;
	sessionId?: string;
	thinkingLevel?: string;
	config: ResolvedModelCompactConfig;
	signal?: AbortSignal;
	runModel: SummaryModelRunner;
	errorClassifiers?: SummaryErrorClassifiers;
}

export interface SummarizeResult {
	summary: string;
	strategy: SummarizationStrategy;
	usage?: TokenUsage;
	preTrimmedToolResults: number;
	droppedOldestGroups: number;
	cacheReadTokens: number;
}

// ============================================================================
// Persisted Compaction Details & Async Compaction
// ============================================================================

export interface CodexCompactionDetails {
	version: 1;
	source: "pi-codex-compact";
	triggerPhase: CompactionTriggerPhase;
	strategy: SummarizationStrategy;
	windowNumber: number;
	modelKey: string;
	readFiles: string[];
	modifiedFiles: string[];
	retainedUserGoalCount: number;
	retainedLastAssistantResponse?: boolean;
	preTrimmedToolResults: number;
	droppedOldestGroups: number;
	cacheReadTokens: number;
	asyncInstalled?: boolean;
}

export interface AsyncCompactionSnapshot {
	snapshotLeafId: string;
	branchEntryIds: string[];
	modelKey: string;
	windowNumber: number;
	plan: HybridRetentionPlan;
}

export interface AsyncCompactionCandidate {
	snapshot: AsyncCompactionSnapshot;
	formattedSummary: string;
	usage?: TokenUsage;
	details: CodexCompactionDetails;
	createdAt: number;
}

export interface AsyncInstallResolution {
	valid: boolean;
	invalidReason?: string;
	firstKeptEntryId: string | null;
	liveSuffixEntryCount: number;
}

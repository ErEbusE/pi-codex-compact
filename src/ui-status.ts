/**
 * TUI status-line formatting and `/codex-compact` command parsing helpers.
 *
 * Kept host-independent so the same formatting can be unit tested under plain
 * Node and reused by the extension entry point.
 */

import type {
	CodexCompactConfig,
	ContextWindowStatus,
	ResolvedModelCompactConfig,
	WindowState,
} from "./types.ts";

export const STATUS_KEY = "codex-compact";

export const CUSTOM_FOOTER_ITEM_ID = "pi-codex-compact:context";
export const CUSTOM_FOOTER_SOURCE = "pi-codex-compact";
export const CUSTOM_FOOTER_EVENTS = {
	register: "custom-footer:register",
	update: "custom-footer:update",
	unregister: "custom-footer:unregister",
	ready: "custom-footer:ready",
	discover: "custom-footer:discover",
} as const;

export type AsyncVisualState = "idle" | "running" | "ready";
export type StatusBarColor = "dim" | "warning" | "error";

function formatWindowNumber(windowState: WindowState): string {
	const number = windowState.windowNumber;
	return Number.isFinite(number) ? String(Math.trunc(number)) : "?";
}

function formatPercent(value: number | null | undefined): string {
	if (typeof value !== "number" || !Number.isFinite(value)) return "n/a";
	return `${Math.round(value)}%`;
}

function formatStatusPercent(value: number | null | undefined): string {
	if (typeof value !== "number" || !Number.isFinite(value)) return "?";
	return `${value.toFixed(1)}%`;
}

/**
 * Format a context window token count in compact Pi / pi-custom-footer notation
 * (e.g. `1.0M`, `200k`, `128k`, `8.2k`, `512`, or `?` when unavailable).
 */
export function formatCompactTokens(count: number | null | undefined): string {
	if (typeof count !== "number" || !Number.isFinite(count) || count <= 0) return "?";
	if (count < 1000) return String(Math.round(count));
	if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
	if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
	return `${Math.round(count / 1_000_000)}M`;
}

function formatTokenCount(value: number | null | undefined): string {
	if (typeof value !== "number" || !Number.isFinite(value)) return "n/a";
	return String(Math.round(value));
}

/**
 * Resolve the footer theme color for the context status item based on the
 * plugin's effective compaction thresholds (falling back to native Pi bands
 * when the extension or auto-compaction is disabled).
 */
export function resolveStatusBarColor(input: {
	enabled: boolean;
	autoCompactEnabled?: boolean;
	status?: ContextWindowStatus;
	usageUnknown?: boolean;
}): StatusBarColor {
	const { enabled, autoCompactEnabled = true, status, usageUnknown } = input;
	if (usageUnknown || !status || !Number.isFinite(status.usagePercent)) return "dim";

	if (!enabled || !autoCompactEnabled) {
		if (status.usagePercent > 90) return "error";
		if (status.usagePercent > 70) return "warning";
		return "dim";
	}

	if (status.hardLimitReached || status.tokenLimitReached) {
		return "error";
	}
	if (status.asyncThresholdReached || status.postTurnReached) {
		return "warning";
	}
	if (status.asyncThresholdLimit === null && status.postTurnLimit === null && status.usagePercent > 70) {
		return "warning";
	}
	return "dim";
}

/**
 * Build the compact status shown in Pi's status bar (or in-place inside
 * `pi-custom-footer` replacing the built-in `context` item):
 * - Extension on + auto-compact on:  `7.6%/1.0M (auto 0)`, `76.2%/1.0M (auto 0 ⟳)`
 * - Extension on + auto-compact off: `7.6%/1.0M (0)` (mirrors Pi native omitting `auto`)
 * - Extension off (or showStatus false): `undefined` (hands display back to Pi native)
 */
export function formatStatusBarText(input: {
	enabled: boolean;
	autoCompactEnabled?: boolean;
	status?: ContextWindowStatus;
	usageUnknown?: boolean;
	contextWindow?: number;
	windowState: WindowState;
	asyncState: AsyncVisualState;
	config: ResolvedModelCompactConfig;
}): string | undefined {
	const {
		enabled,
		autoCompactEnabled = true,
		status,
		usageUnknown,
		contextWindow,
		windowState,
		asyncState,
		config,
	} = input;
	if (!enabled || !config.showStatus) return undefined;

	const effectiveWindow =
		typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0
			? contextWindow
			: windowState.lastModel?.contextWindow;
	const percentText = usageUnknown ? "?" : formatStatusPercent(status?.usagePercent);
	const windowText = formatCompactTokens(effectiveWindow);
	const roundsText = formatWindowNumber(windowState);

	const metaParts = autoCompactEnabled ? ["auto", roundsText] : [roundsText];
	if (autoCompactEnabled) {
		const due =
			!usageUnknown && status !== undefined && (status.tokenLimitReached || status.hardLimitReached);
		if (asyncState === "running") {
			metaParts.push("⟳");
		} else if (due) {
			metaParts.push("!");
		} else if (asyncState === "ready") {
			metaParts.push("✓");
		}
	}

	return `${percentText}/${windowText} (${metaParts.join(" ")})`;
}

/**
 * Build a multi-line human-readable report for `/codex-compact status`.
 */
export function formatDetailedStatusReport(input: {
	config: ResolvedModelCompactConfig;
	rawConfig: CodexCompactConfig;
	autoCompactEnabled?: boolean;
	autoCompactSource?: string;
	nativeAutoCompactEnabled?: boolean;
	configSources?: readonly string[];
	status?: ContextWindowStatus;
	windowState: WindowState;
	asyncState: AsyncVisualState;
	modelKey?: string;
	pendingDownshiftFrom?: string | null;
	warnings?: string[];
}): string {
	const {
		config,
		rawConfig,
		autoCompactEnabled = config.enabled,
		autoCompactSource,
		nativeAutoCompactEnabled,
		configSources,
		status,
		windowState,
		asyncState,
		modelKey,
		pendingDownshiftFrom,
		warnings,
	} = input;

	const effectiveModelKey = modelKey ?? config.modelKey;
	const baseline =
		status?.prefillBaselineTokens !== undefined && status?.prefillBaselineTokens !== null
			? formatTokenCount(status.prefillBaselineTokens)
			: "unset";
	const activeTokens = status ? formatTokenCount(status.activeContextTokens) : "n/a";
	const usage = status ? formatPercent(status.usagePercent) : "n/a";
	const autoLimit = status ? formatTokenCount(status.autoCompactLimit) : "n/a";
	const hardLimit = status ? formatTokenCount(status.hardWindowLimit) : "n/a";
	const postTurnLimit = status ? formatTokenCount(status.postTurnLimit) : "n/a";
	const asyncLimit = status ? formatTokenCount(status.asyncThresholdLimit) : "n/a";
	const modelOverrideCount = Object.keys(rawConfig.modelOverrides).length;
	const overrideStatus = effectiveModelKey && rawConfig.modelOverrides[effectiveModelKey]
		? "matched"
		: "none";

	const autoCompactMetaParts: string[] = [];
	if (autoCompactSource) {
		autoCompactMetaParts.push(autoCompactSource);
	}
	if (typeof nativeAutoCompactEnabled === "boolean" && autoCompactSource === "session override") {
		autoCompactMetaParts.push(`Pi /settings: ${nativeAutoCompactEnabled ? "on" : "off"}`);
	}
	const autoCompactLine =
		autoCompactMetaParts.length > 0
			? `Auto-compact: ${autoCompactEnabled ? "on" : "off"} (${autoCompactMetaParts.join(" · ")})`
			: `Auto-compact: ${autoCompactEnabled ? "on" : "off"}`;

	const lines: string[] = [
		`Codex Compact status`,
		`Extension: ${config.enabled ? "enabled" : "disabled (fallback to Pi built-in)"}`,
		autoCompactLine,
		`Model: ${effectiveModelKey ?? "unknown"}`,
		`Window: #${formatWindowNumber(windowState)}`,
		`Context: ${activeTokens} active tokens (${usage} of window)`,
		`Scope: ${config.scope} · baseline ${baseline}`,
		`Auto limit: ${autoLimit} tokens (${config.autoCompactPercent}%)`,
		`Hard limit: ${hardLimit} tokens (${config.hardWindowPercent}%)`,
		`Post-turn: ${
			config.postTurnPercent === 0
				? "disabled"
				: `${postTurnLimit} tokens (${config.postTurnPercent}%)`
		}`,
		`Async: ${
			config.asyncEnabled
				? `${asyncState} · threshold ${asyncLimit} tokens (${config.asyncThresholdPercent}%)`
				: "disabled"
		}`,
		`Retention: keep recent ${formatTokenCount(config.keepRecentTokens)} tokens · user goals ${formatTokenCount(
			config.retainedUserMessagesMaxTokens,
		)} tokens`,
		`Pre-trim tool results over ${formatTokenCount(config.preTrimToolResultMaxChars)} chars · summary reserve ${formatTokenCount(
			config.summaryOutputReserveTokens,
		)} tokens`,
		`Overflow retries: ${formatTokenCount(config.maxOverflowDropRetries)} · cache-friendly prefix: ${
			config.cacheFriendlyPrefix ? "on" : "off"
		} · serialized fallback: ${config.fallbackToSerializedTranscript ? "on" : "off"}`,
		`Model overrides: ${modelOverrideCount} configured · current model: ${overrideStatus}`,
		...(rawConfig.fileTools.length > 0
			? [`Custom file tools: ${rawConfig.fileTools.length} configured`]
			: []),
		`Pending downshift: ${pendingDownshiftFrom ? pendingDownshiftFrom : "none"}`,
		`Config sources: ${configSources && configSources.length > 0 ? configSources.join(", ") : "defaults"}`,
	];

	if (warnings && warnings.length > 0) {
		lines.push("Config warnings:");
		for (const warning of warnings) {
			lines.push(`  - ${warning}`);
		}
	} else {
		lines.push("Config warnings: none");
	}

	return lines.join("\n");
}

export type CodexCompactSubcommand =
	| "toggle"
	| "auto"
	| "status"
	| "reset-window"
	| "help";

export interface CommandAutocompleteItem {
	value: string;
	label: string;
	description?: string;
}

const EXPLICIT_SUBCOMMANDS: readonly Exclude<CodexCompactSubcommand, "toggle">[] = [
	"auto",
	"status",
	"reset-window",
	"help",
];

const SUBCOMMAND_COMPLETIONS: readonly CommandAutocompleteItem[] = [
	{ value: "auto", label: "auto", description: "Toggle or set session auto-compaction [on|off]" },
	{ value: "status", label: "status", description: "Show extension status, effective config, and warnings" },
	{ value: "reset-window", label: "reset-window", description: "Reset the current window baseline" },
	{ value: "help", label: "help", description: "Show command usage and examples" },
];

const AUTO_ARG_COMPLETIONS: readonly CommandAutocompleteItem[] = [
	{ value: "auto on", label: "auto on", description: "Enable auto-compaction for this session" },
	{ value: "auto off", label: "auto off", description: "Disable auto-compaction for this session (manual /compact still uses Codex Compact)" },
];

function splitFirstToken(input: string): { token: string; rest: string } {
	const trimmed = input.trim();
	if (trimmed === "") return { token: "", rest: "" };
	const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
	return {
		token: match?.[1] ?? "",
		rest: (match?.[2] ?? "").trim(),
	};
}

function asExplicitSubcommand(token: string): Exclude<CodexCompactSubcommand, "toggle"> | undefined {
	const normalized = token.toLowerCase();
	for (const subcommand of EXPLICIT_SUBCOMMANDS) {
		if (subcommand === normalized) return subcommand;
	}
	return undefined;
}

/**
 * Parse the argument string passed to `/codex-compact`.
 *
 * Empty input toggles the extension on/off. Unknown subcommands fall back to
 * `help`, while trailing arguments (e.g. `on` / `off` for `auto`) are preserved
 * in `rest`.
 */
export function parseCodexCompactCommandArgs(args: string): {
	subcommand: CodexCompactSubcommand;
	rest: string;
} {
	const { token, rest } = splitFirstToken(args);
	if (token === "") return { subcommand: "toggle", rest: "" };

	const normalized = token.toLowerCase();
	if (normalized === "/codex-compact" || normalized === "codex-compact") {
		const next = splitFirstToken(rest);
		if (next.token === "") return { subcommand: "toggle", rest: "" };
		const subcommand = asExplicitSubcommand(next.token);
		return subcommand
			? { subcommand, rest: next.rest }
			: { subcommand: "help", rest: next.rest };
	}

	const subcommand = asExplicitSubcommand(token);
	return subcommand ? { subcommand, rest } : { subcommand: "help", rest };
}

/**
 * Provide argument completions for `/codex-compact` in Pi's slash-command palette.
 */
export function getCodexCompactArgumentCompletions(
	argumentPrefix: string,
): CommandAutocompleteItem[] | null {
	const trimmedStart = argumentPrefix.trimStart();
	const lower = trimmedStart.toLowerCase();

	if (lower.startsWith("auto ")) {
		const subArgPrefix = lower.slice("auto ".length).trimStart();
		const matches = AUTO_ARG_COMPLETIONS.filter((item) =>
			item.value.slice("auto ".length).startsWith(subArgPrefix),
		);
		return matches.length > 0 ? [...matches] : null;
	}

	if (trimmedStart.includes(" ")) {
		return null;
	}

	const matches = SUBCOMMAND_COMPLETIONS.filter((item) => item.value.startsWith(lower));
	return matches.length > 0 ? [...matches] : null;
}

export function formatCommandHelp(): string {
	return [
		"Usage: /codex-compact [auto [on|off] | status | reset-window | help]",
		"",
		"Commands:",
		"  (no args)        Toggle the Codex Compact extension on/off (off falls back to Pi built-in).",
		"  auto [on|off]    Toggle or set auto-compaction for this session (follows Pi /settings by default).",
		"  status           Show extension status, auto-compact state, effective config, sources, and warnings.",
		"  reset-window     Reset the current window baseline.",
		"  help             Show this help text.",
		"",
		"Manual compaction:",
		"  Use Pi's built-in /compact [instructions] (handled by Codex Compact whenever the extension is enabled).",
		"",
		"Examples:",
		"  /codex-compact",
		"  /codex-compact auto off",
		"  /codex-compact status",
	].join("\n");
}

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
 * when auto-compaction is disabled).
 */
export function resolveStatusBarColor(input: {
	enabled: boolean;
	status?: ContextWindowStatus;
	usageUnknown?: boolean;
}): StatusBarColor {
	const { enabled, status, usageUnknown } = input;
	if (usageUnknown || !status || !Number.isFinite(status.usagePercent)) return "dim";

	if (!enabled) {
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
 * `7.6%/1.0M (auto 0)`, `7.6%/1.0M (off 0)`, `76.2%/1.0M (auto 0 ⟳)`, etc.
 * Returns `undefined` when status display is disabled in config.
 */
export function formatStatusBarText(input: {
	enabled: boolean;
	status?: ContextWindowStatus;
	usageUnknown?: boolean;
	contextWindow?: number;
	windowState: WindowState;
	asyncState: AsyncVisualState;
	config: ResolvedModelCompactConfig;
}): string | undefined {
	const { enabled, status, usageUnknown, contextWindow, windowState, asyncState, config } = input;
	if (!config.showStatus) return undefined;

	const effectiveWindow =
		typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0
			? contextWindow
			: windowState.lastModel?.contextWindow;
	const percentText = usageUnknown ? "?" : formatStatusPercent(status?.usagePercent);
	const windowText = formatCompactTokens(effectiveWindow);
	const modeText = enabled ? "auto" : "off";
	const roundsText = formatWindowNumber(windowState);

	const metaParts = [modeText, roundsText];
	if (enabled) {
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
 * Build a multi-line human-readable report for `/codex-compact status` and
 * `/codex-compact config`.
 */
export function formatDetailedStatusReport(input: {
	config: ResolvedModelCompactConfig;
	rawConfig: CodexCompactConfig;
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

	const lines: string[] = [
		`Codex Compact status`,
		`Enabled: ${config.enabled ? "yes" : "no"}`,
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
		`Pending downshift: ${pendingDownshiftFrom ? pendingDownshiftFrom : "none"}`,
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
	| "status"
	| "now"
	| "toggle"
	| "on"
	| "off"
	| "config"
	| "reset-window"
	| "help";

const SUBCOMMANDS: readonly CodexCompactSubcommand[] = [
	"status",
	"now",
	"toggle",
	"on",
	"off",
	"config",
	"reset-window",
	"help",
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

function asSubcommand(token: string): CodexCompactSubcommand | undefined {
	const normalized = token.toLowerCase();
	for (const subcommand of SUBCOMMANDS) {
		if (subcommand === normalized) return subcommand;
	}
	return undefined;
}

/**
 * Parse the argument string passed to `/codex-compact`.
 *
 * Empty input means `status`. Unknown subcommands fall back to `help`, while
 * any trailing text is preserved in `rest` for commands such as
 * `/codex-compact now <custom instructions>`.
 */
export function parseCodexCompactCommandArgs(args: string): {
	subcommand: CodexCompactSubcommand;
	rest: string;
} {
	const { token, rest } = splitFirstToken(args);
	if (token === "") return { subcommand: "status", rest: "" };

	const normalized = token.toLowerCase();
	if (normalized === "/codex-compact" || normalized === "codex-compact") {
		const next = splitFirstToken(rest);
		if (next.token === "") return { subcommand: "status", rest: "" };
		const subcommand = asSubcommand(next.token);
		return subcommand
			? { subcommand, rest: next.rest }
			: { subcommand: "help", rest: next.rest };
	}

	const subcommand = asSubcommand(token);
	return subcommand ? { subcommand, rest } : { subcommand: "help", rest };
}

export function formatCommandHelp(): string {
	return [
		"Usage: /codex-compact [status|now [instructions]|toggle|on|off|config|reset-window|help]",
		"",
		"Subcommands:",
		"  status         Show window, token usage, limits, and config warnings.",
		"  now [text]     Compact immediately, optionally with custom instructions.",
		"  toggle         Toggle automatic compaction on/off.",
		"  on             Enable automatic compaction.",
		"  off            Disable automatic compaction.",
		"  config         Show effective configuration and source information.",
		"  reset-window   Reset the current window baseline.",
		"  help           Show this help text.",
		"",
		"Examples:",
		"  /codex-compact status",
		"  /codex-compact now focus on API and test changes",
		"  /codex-compact off",
	].join("\n");
}

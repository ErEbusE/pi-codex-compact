/**
 * TUI status-line formatting and `/orion` command parsing helpers.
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

export const STATUS_KEY = "orion";

export const CUSTOM_FOOTER_ITEM_ID = "pi-orion:context";
export const CUSTOM_FOOTER_SOURCE = "pi-orion";
export const CUSTOM_FOOTER_EVENTS = {
	register: "custom-footer:register",
	update: "custom-footer:update",
	unregister: "custom-footer:unregister",
	ready: "custom-footer:ready",
	discover: "custom-footer:discover",
} as const;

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
	if (status.postTurnReached) {
		return "warning";
	}
	if (status.postTurnLimit === null && status.usagePercent > 70) {
		return "warning";
	}
	return "dim";
}

/**
 * Build the compact status shown in Pi's status bar (or in-place inside
 * `pi-custom-footer` replacing the built-in `context` item):
 * - Extension on + auto-compact on:  `7.6%/1.0M (auto 0)`, `91.2%/1.0M (auto 0 !)`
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
	config: ResolvedModelCompactConfig;
}): string | undefined {
	const {
		enabled,
		autoCompactEnabled = true,
		status,
		usageUnknown,
		contextWindow,
		windowState,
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
		if (due) metaParts.push("!");
	}

	return `${percentText}/${windowText} (${metaParts.join(" ")})`;
}

/**
 * Build a multi-line human-readable report for `/orion status`.
 */
export function formatDetailedStatusReport(input: {
	config: ResolvedModelCompactConfig;
	rawConfig: CodexCompactConfig & { memoryMode?: string; foldPercent?: number };
	autoCompactEnabled?: boolean;
	autoCompactSource?: string;
	nativeAutoCompactEnabled?: boolean;
	configSources?: readonly string[];
	status?: ContextWindowStatus;
	windowState: WindowState;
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
		`ORION status`,
		`Extension: ${config.enabled ? "enabled" : "disabled (fallback to Pi built-in)"}`,
		autoCompactLine,
		`Model: ${effectiveModelKey ?? "unknown"}`,
		`Window: #${formatWindowNumber(windowState)}`,
		`Context: ${activeTokens} active tokens (${usage} of window)`,
		...(rawConfig.memoryMode === "collaborative"
			? [`Early fold: ${rawConfig.foldPercent ? rawConfig.foldPercent + "%" : "off"} (consumed tool results only)`]
			: []),
		`Scope: ${config.scope} · baseline ${baseline}`,
		`Auto limit: ${autoLimit} tokens (${config.autoCompactPercent}%)`,
		`Hard limit: ${hardLimit} tokens (${config.hardWindowPercent}%)`,
		`Post-turn: ${
			config.postTurnPercent === 0
				? "disabled"
				: `${postTurnLimit} tokens (${config.postTurnPercent}%)`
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

export type OrionSubcommand = "activity" | "on" | "off" | "auto" | "status" | "reset-window" | "help";

export interface CommandAutocompleteItem {
	value: string;
	label: string;
	description?: string;
}

const SUBCOMMAND_COMPLETIONS = [
	{ value: "on", label: "on", description: "Enable ORION" },
	{ value: "off", label: "off", description: "Disable ORION and return control to Pi" },
	{ value: "auto", label: "auto", description: "Show or set session auto-compaction [on|off]" },
	{ value: "status", label: "status", description: "Show effective settings, sources, and warnings" },
	{ value: "reset-window", label: "reset-window", description: "Reset the current window baseline" },
	{ value: "help", label: "help", description: "Show command usage" },
] as const satisfies readonly (CommandAutocompleteItem & { value: Exclude<OrionSubcommand, "activity"> })[];

const AUTO_ARG_COMPLETIONS: readonly CommandAutocompleteItem[] = [
	{ value: "auto on", label: "auto on", description: "Enable auto-compaction for this session" },
	{ value: "auto off", label: "auto off", description: "Disable auto-compaction for this session (manual /compact still uses ORION)" },
];

/** Pi strips the command name. Viewing activity or mistyping an option never toggles a switch. */
export function parseOrionCommandArgs(args: string): { subcommand: OrionSubcommand; rest: string } {
	const [token, ...argsLeft] = args.trim().toLowerCase().split(/\s+/);
	if (!token) return { subcommand: "activity", rest: "" };
	const item = SUBCOMMAND_COMPLETIONS.find(option => option.value === token);
	if (!item || (argsLeft.length && token !== "auto")) return { subcommand: "help", rest: "" };
	return { subcommand: item.value, rest: argsLeft.join(" ") };
}

/**
 * Provide argument completions for `/orion` in Pi's slash-command palette.
 */
export function getOrionArgumentCompletions(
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
		"Usage: /orion [on | off | auto [on|off] | status | reset-window | help]",
		"  (no args)        Show recent activity without changing settings.",
		"  on / off         Enable ORION or return control to Pi.",
		"  auto [on|off]    Show or set session auto-compaction (defaults to Pi /settings).",
		"  status           Show effective settings, sources, and warnings.",
		"  reset-window     Reset the current window baseline.",
		"  help             Show this help.",
		"Manual compaction: /compact [instructions] (handled by ORION when enabled).",
	].join("\n");
}

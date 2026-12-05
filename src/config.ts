/**
 * Configuration loading, validation, and per-model resolution for pi-codex-compact.
 *
 * This module intentionally depends only on Node built-ins and the shared type
 * contracts in ./types.ts so it can run under Node's native TypeScript support
 * without the Pi host runtime.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
	AutoCompactScope,
	CodexCompactConfig,
	ModelCompactOverride,
	ModelSnapshot,
	ResolvedModelCompactConfig,
} from "./types.ts";

export const DEFAULT_CODEX_COMPACT_CONFIG: CodexCompactConfig = {
	enabled: true,
	scope: "total",
	autoCompactPercent: 90,
	hardWindowPercent: 95,
	postTurnPercent: 80,
	asyncEnabled: true,
	asyncThresholdPercent: 75,
	modelDownshiftEnabled: true,
	keepRecentTokens: 12_000,
	retainedUserMessagesMaxTokens: 4_000,
	cacheFriendlyPrefix: true,
	preTrimToolResultMaxChars: 8_000,
	maxOverflowDropRetries: 8,
	fallbackToSerializedTranscript: true,
	summaryOutputReserveTokens: 8_192,
	showStatus: true,
	modelOverrides: {},
};

type ConfigRecord = Record<string, unknown>;

function isRecord(value: unknown): value is ConfigRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(source: ConfigRecord, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(source, key);
}

function isReservedKey(key: string): boolean {
	return key === "__proto__" || key === "constructor" || key === "prototype";
}

function describeValue(value: unknown): string {
	if (typeof value === "string") return JSON.stringify(value);
	if (typeof value === "number" || typeof value === "boolean" || value === null) {
		return String(value);
	}
	if (value === undefined) return "undefined";
	try {
		return JSON.stringify(value);
	} catch {
		return Object.prototype.toString.call(value);
	}
}

function cloneDefaultConfig(): CodexCompactConfig {
	return {
		...DEFAULT_CODEX_COMPACT_CONFIG,
		modelOverrides: {},
	};
}

function readBoolean(
	value: unknown,
	label: string,
	fallback: boolean,
	warnings: string[],
): boolean {
	if (typeof value === "boolean") return value;
	warnings.push(
		`Invalid ${label}: expected a boolean, got ${describeValue(value)}. Using default ${String(fallback)}.`,
	);
	return fallback;
}

function readPercentage(
	value: unknown,
	label: string,
	fallback: number,
	min: number,
	max: number,
	warnings: string[],
): number {
	if (typeof value === "number" && Number.isFinite(value) && value >= min && value <= max) {
		return value;
	}
	warnings.push(
		`Invalid ${label}: expected a number between ${min} and ${max}, got ${describeValue(value)}. Using default ${fallback}.`,
	);
	return fallback;
}

function readOptionalPercentage(
	value: unknown,
	label: string,
	min: number,
	max: number,
	warnings: string[],
): number | undefined {
	if (typeof value === "number" && Number.isFinite(value) && value >= min && value <= max) {
		return value;
	}
	warnings.push(
		`Invalid ${label}: expected a number between ${min} and ${max}, got ${describeValue(value)}. Ignoring this value.`,
	);
	return undefined;
}

function readNonNegativeInt(
	value: unknown,
	label: string,
	fallback: number,
	warnings: string[],
): number {
	if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
		return value;
	}
	warnings.push(
		`Invalid ${label}: expected a non-negative safe integer, got ${describeValue(value)}. Using default ${fallback}.`,
	);
	return fallback;
}

function readOptionalNonNegativeInt(
	value: unknown,
	label: string,
	warnings: string[],
): number | undefined {
	if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
		return value;
	}
	warnings.push(
		`Invalid ${label}: expected a non-negative safe integer, got ${describeValue(value)}. Ignoring this value.`,
	);
	return undefined;
}

function readScope(value: unknown, warnings: string[]): AutoCompactScope {
	if (value === "total" || value === "body_after_prefix") return value;
	warnings.push(
		`Invalid scope: expected "total" or "body_after_prefix", got ${describeValue(value)}. Using default "total".`,
	);
	return "total";
}

function validateModelOverrides(value: unknown, warnings: string[]): Record<string, ModelCompactOverride> {
	if (value === undefined) return {};
	if (!isRecord(value)) {
		warnings.push(
			`Invalid modelOverrides: expected an object keyed by "provider/modelId", got ${describeValue(value)}. Using {}.`,
		);
		return {};
	}

	const overrides: Record<string, ModelCompactOverride> = {};
	for (const [modelKey, rawOverride] of Object.entries(value)) {
		if (modelKey === "__proto__" || modelKey === "constructor" || modelKey === "prototype") {
			warnings.push(`Invalid modelOverrides key ${describeValue(modelKey)}: reserved object key. Ignoring this entry.`);
			continue;
		}
		if (!isRecord(rawOverride)) {
			warnings.push(
				`Invalid modelOverrides[${describeValue(modelKey)}]: expected an object, got ${describeValue(rawOverride)}. Ignoring this entry.`,
			);
			continue;
		}

		const labelPrefix = `modelOverrides[${describeValue(modelKey)}]`;
		const override: ModelCompactOverride = {};

		if (hasOwn(rawOverride, "autoCompactPercent")) {
			const parsed = readOptionalPercentage(
				rawOverride.autoCompactPercent,
				`${labelPrefix}.autoCompactPercent`,
				1,
				100,
				warnings,
			);
			if (parsed !== undefined) override.autoCompactPercent = parsed;
		}
		if (hasOwn(rawOverride, "autoCompactTokenLimit")) {
			const parsed = readOptionalNonNegativeInt(
				rawOverride.autoCompactTokenLimit,
				`${labelPrefix}.autoCompactTokenLimit`,
				warnings,
			);
			if (parsed !== undefined) override.autoCompactTokenLimit = parsed;
		}
		if (hasOwn(rawOverride, "bodyAfterPrefixTokenLimit")) {
			const parsed = readOptionalNonNegativeInt(
				rawOverride.bodyAfterPrefixTokenLimit,
				`${labelPrefix}.bodyAfterPrefixTokenLimit`,
				warnings,
			);
			if (parsed !== undefined) override.bodyAfterPrefixTokenLimit = parsed;
		}
		if (hasOwn(rawOverride, "hardWindowPercent")) {
			const parsed = readOptionalPercentage(
				rawOverride.hardWindowPercent,
				`${labelPrefix}.hardWindowPercent`,
				1,
				100,
				warnings,
			);
			if (parsed !== undefined) override.hardWindowPercent = parsed;
		}
		if (hasOwn(rawOverride, "postTurnPercent")) {
			const parsed = readOptionalPercentage(
				rawOverride.postTurnPercent,
				`${labelPrefix}.postTurnPercent`,
				0,
				100,
				warnings,
			);
			if (parsed !== undefined) override.postTurnPercent = parsed;
		}
		if (hasOwn(rawOverride, "asyncThresholdPercent")) {
			const parsed = readOptionalPercentage(
				rawOverride.asyncThresholdPercent,
				`${labelPrefix}.asyncThresholdPercent`,
				0,
				100,
				warnings,
			);
			if (parsed !== undefined) override.asyncThresholdPercent = parsed;
		}
		if (hasOwn(rawOverride, "keepRecentTokens")) {
			const parsed = readOptionalNonNegativeInt(
				rawOverride.keepRecentTokens,
				`${labelPrefix}.keepRecentTokens`,
				warnings,
			);
			if (parsed !== undefined) override.keepRecentTokens = parsed;
		}
		if (hasOwn(rawOverride, "retainedUserMessagesMaxTokens")) {
			const parsed = readOptionalNonNegativeInt(
				rawOverride.retainedUserMessagesMaxTokens,
				`${labelPrefix}.retainedUserMessagesMaxTokens`,
				warnings,
			);
			if (parsed !== undefined) override.retainedUserMessagesMaxTokens = parsed;
		}

		overrides[modelKey] = override;
	}

	return overrides;
}

/**
 * Safely merge a raw configuration object onto the defaults.
 *
 * Invalid fields fall back to their default value, and every correction is
 * reported as a human-readable warning. This function never throws.
 */
export function validateConfig(raw: unknown): { config: CodexCompactConfig; warnings: string[] } {
	const warnings: string[] = [];
	const config = cloneDefaultConfig();

	if (raw === undefined || raw === null) {
		return { config, warnings };
	}
	if (!isRecord(raw)) {
		warnings.push(
			`Invalid configuration: expected a JSON object, got ${describeValue(raw)}. Using defaults.`,
		);
		return { config, warnings };
	}

	if (hasOwn(raw, "enabled")) {
		config.enabled = readBoolean(raw.enabled, "enabled", DEFAULT_CODEX_COMPACT_CONFIG.enabled, warnings);
	}
	if (hasOwn(raw, "scope")) {
		config.scope = readScope(raw.scope, warnings);
	}
	if (hasOwn(raw, "autoCompactPercent")) {
		config.autoCompactPercent = readPercentage(
			raw.autoCompactPercent,
			"autoCompactPercent",
			DEFAULT_CODEX_COMPACT_CONFIG.autoCompactPercent,
			1,
			100,
			warnings,
		);
	}
	if (hasOwn(raw, "autoCompactTokenLimit")) {
		const parsed = readOptionalNonNegativeInt(raw.autoCompactTokenLimit, "autoCompactTokenLimit", warnings);
		if (parsed !== undefined) config.autoCompactTokenLimit = parsed;
	}
	if (hasOwn(raw, "bodyAfterPrefixTokenLimit")) {
		const parsed = readOptionalNonNegativeInt(
			raw.bodyAfterPrefixTokenLimit,
			"bodyAfterPrefixTokenLimit",
			warnings,
		);
		if (parsed !== undefined) config.bodyAfterPrefixTokenLimit = parsed;
	}
	if (hasOwn(raw, "hardWindowPercent")) {
		config.hardWindowPercent = readPercentage(
			raw.hardWindowPercent,
			"hardWindowPercent",
			DEFAULT_CODEX_COMPACT_CONFIG.hardWindowPercent,
			1,
			100,
			warnings,
		);
	}
	if (hasOwn(raw, "postTurnPercent")) {
		config.postTurnPercent = readPercentage(
			raw.postTurnPercent,
			"postTurnPercent",
			DEFAULT_CODEX_COMPACT_CONFIG.postTurnPercent,
			0,
			100,
			warnings,
		);
	}
	if (hasOwn(raw, "asyncEnabled")) {
		config.asyncEnabled = readBoolean(
			raw.asyncEnabled,
			"asyncEnabled",
			DEFAULT_CODEX_COMPACT_CONFIG.asyncEnabled,
			warnings,
		);
	}
	if (hasOwn(raw, "asyncThresholdPercent")) {
		config.asyncThresholdPercent = readPercentage(
			raw.asyncThresholdPercent,
			"asyncThresholdPercent",
			DEFAULT_CODEX_COMPACT_CONFIG.asyncThresholdPercent,
			0,
			100,
			warnings,
		);
	}
	if (hasOwn(raw, "modelDownshiftEnabled")) {
		config.modelDownshiftEnabled = readBoolean(
			raw.modelDownshiftEnabled,
			"modelDownshiftEnabled",
			DEFAULT_CODEX_COMPACT_CONFIG.modelDownshiftEnabled,
			warnings,
		);
	}
	if (hasOwn(raw, "keepRecentTokens")) {
		config.keepRecentTokens = readNonNegativeInt(
			raw.keepRecentTokens,
			"keepRecentTokens",
			DEFAULT_CODEX_COMPACT_CONFIG.keepRecentTokens,
			warnings,
		);
	}
	if (hasOwn(raw, "retainedUserMessagesMaxTokens")) {
		config.retainedUserMessagesMaxTokens = readNonNegativeInt(
			raw.retainedUserMessagesMaxTokens,
			"retainedUserMessagesMaxTokens",
			DEFAULT_CODEX_COMPACT_CONFIG.retainedUserMessagesMaxTokens,
			warnings,
		);
	}
	if (hasOwn(raw, "cacheFriendlyPrefix")) {
		config.cacheFriendlyPrefix = readBoolean(
			raw.cacheFriendlyPrefix,
			"cacheFriendlyPrefix",
			DEFAULT_CODEX_COMPACT_CONFIG.cacheFriendlyPrefix,
			warnings,
		);
	}
	if (hasOwn(raw, "preTrimToolResultMaxChars")) {
		config.preTrimToolResultMaxChars = readNonNegativeInt(
			raw.preTrimToolResultMaxChars,
			"preTrimToolResultMaxChars",
			DEFAULT_CODEX_COMPACT_CONFIG.preTrimToolResultMaxChars,
			warnings,
		);
	}
	if (hasOwn(raw, "maxOverflowDropRetries")) {
		config.maxOverflowDropRetries = readNonNegativeInt(
			raw.maxOverflowDropRetries,
			"maxOverflowDropRetries",
			DEFAULT_CODEX_COMPACT_CONFIG.maxOverflowDropRetries,
			warnings,
		);
	}
	if (hasOwn(raw, "fallbackToSerializedTranscript")) {
		config.fallbackToSerializedTranscript = readBoolean(
			raw.fallbackToSerializedTranscript,
			"fallbackToSerializedTranscript",
			DEFAULT_CODEX_COMPACT_CONFIG.fallbackToSerializedTranscript,
			warnings,
		);
	}
	if (hasOwn(raw, "summaryOutputReserveTokens")) {
		config.summaryOutputReserveTokens = readNonNegativeInt(
			raw.summaryOutputReserveTokens,
			"summaryOutputReserveTokens",
			DEFAULT_CODEX_COMPACT_CONFIG.summaryOutputReserveTokens,
			warnings,
		);
	}
	if (hasOwn(raw, "showStatus")) {
		config.showStatus = readBoolean(
			raw.showStatus,
			"showStatus",
			DEFAULT_CODEX_COMPACT_CONFIG.showStatus,
			warnings,
		);
	}
	if (hasOwn(raw, "modelOverrides")) {
		config.modelOverrides = validateModelOverrides(raw.modelOverrides, warnings);
	}

	if (config.hardWindowPercent < config.autoCompactPercent) {
		const clamped = config.autoCompactPercent;
		warnings.push(
			`hardWindowPercent (${config.hardWindowPercent}) is below autoCompactPercent (${config.autoCompactPercent}); clamping hardWindowPercent to ${clamped}.`,
		);
		config.hardWindowPercent = clamped;
	}

	return { config, warnings };
}

function mergeModelOverrides(base: unknown, layer: ConfigRecord): ConfigRecord {
	const merged: ConfigRecord = {};
	if (isRecord(base)) {
		for (const [modelKey, rawOverride] of Object.entries(base)) {
			if (isReservedKey(modelKey) || !isRecord(rawOverride)) continue;
			const fields: ConfigRecord = {};
			for (const [field, fieldValue] of Object.entries(rawOverride)) {
				if (isReservedKey(field)) continue;
				fields[field] = fieldValue;
			}
			merged[modelKey] = fields;
		}
	}
	for (const [modelKey, rawOverride] of Object.entries(layer)) {
		if (isReservedKey(modelKey)) continue;
		if (!isRecord(rawOverride)) {
			merged[modelKey] = rawOverride;
			continue;
		}
		const previous = isRecord(merged[modelKey]) ? merged[modelKey] : {};
		const fields: ConfigRecord = { ...previous };
		for (const [field, fieldValue] of Object.entries(rawOverride)) {
			if (isReservedKey(field) || fieldValue === undefined) continue;
			fields[field] = fieldValue;
		}
		merged[modelKey] = fields;
	}
	return merged;
}

function mergeConfigLayers(base: ConfigRecord, layer: ConfigRecord): ConfigRecord {
	const merged: ConfigRecord = { ...base };
	for (const [key, value] of Object.entries(layer)) {
		if (value === undefined || isReservedKey(key)) continue;
		if (key === "modelOverrides") {
			if (isRecord(value)) {
				const previous = hasOwn(merged, "modelOverrides") ? merged.modelOverrides : undefined;
				merged.modelOverrides = mergeModelOverrides(previous, value);
			} else {
				merged.modelOverrides = value;
			}
			continue;
		}
		merged[key] = value;
	}
	return merged;
}

function readConfigFile(path: string, warnings: string[]): ConfigRecord | undefined {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return undefined;
		const message = error instanceof Error ? error.message : String(error);
		warnings.push(`Could not read config file ${path}: ${message}. Ignoring this file.`);
		return undefined;
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(text) as unknown;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		warnings.push(`Malformed JSON config at ${path}: ${message}. Ignoring this file.`);
		return undefined;
	}

	if (!isRecord(parsed)) {
		warnings.push(`Invalid config file ${path}: expected a JSON object. Ignoring this file.`);
		return undefined;
	}
	return parsed;
}

function readEnvBoolean(
	env: Record<string, string | undefined>,
	name: string,
	warnings: string[],
): boolean | undefined {
	const raw = env[name];
	if (raw === undefined) return undefined;
	const normalized = raw.trim().toLowerCase();
	if (normalized === "1" || normalized === "true") return true;
	if (normalized === "0" || normalized === "false") return false;
	warnings.push(
		`Invalid boolean environment variable ${name}=${JSON.stringify(raw)}; expected 0/1/true/false. Ignoring it.`,
	);
	return undefined;
}

function readEnvNumber(
	env: Record<string, string | undefined>,
	name: string,
	warnings: string[],
): number | undefined {
	const raw = env[name];
	if (raw === undefined) return undefined;
	const normalized = raw.trim();
	const value = Number(normalized);
	if (normalized === "" || !Number.isFinite(value)) {
		warnings.push(
			`Invalid numeric environment variable ${name}=${JSON.stringify(raw)}; expected a number. Ignoring it.`,
		);
		return undefined;
	}
	return value;
}

function expandTildeDir(dirPath: string, homeDir?: string): string {
	const trimmed = dirPath.trim();
	const home = homeDir ?? homedir();
	if (trimmed === "~") return home;
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		return join(home, trimmed.slice(2));
	}
	return trimmed;
}

/**
 * Resolve the Pi agent directory, respecting explicit overrides,
 * `PI_CODING_AGENT_DIR` (also set by Pi's `--agent-dir`), and leading `~`.
 */
export function resolveCodexCompactAgentDir(
	options: {
		agentDir?: string;
		env?: Record<string, string | undefined>;
		homeDir?: string;
	} = {},
): string {
	const env = options.env ?? process.env;
	if (options.agentDir && options.agentDir.trim().length > 0) {
		return expandTildeDir(options.agentDir, options.homeDir);
	}
	const envAgentDir = env.PI_CODING_AGENT_DIR?.trim();
	if (envAgentDir && envAgentDir.length > 0) {
		return expandTildeDir(envAgentDir, options.homeDir);
	}
	return join(options.homeDir ?? homedir(), ".pi", "agent");
}

/**
 * Load config from the global file, project file, environment variables, and
 * an optional programmatic override (in that order).
 */
export function loadCodexCompactConfig(
	options: {
		cwd?: string;
		agentDir?: string;
		homeDir?: string;
		projectTrusted?: boolean;
		env?: Record<string, string | undefined>;
		override?: Partial<CodexCompactConfig>;
	} = {},
): { config: CodexCompactConfig; warnings: string[]; sources: string[] } {
	const warnings: string[] = [];
	const sources: string[] = [];
	const env = options.env ?? process.env;

	const agentDir = resolveCodexCompactAgentDir({
		agentDir: options.agentDir,
		env,
		homeDir: options.homeDir,
	});

	let merged: ConfigRecord = {};

	const globalPath = join(agentDir, "codex-compact.json");
	const globalLayer = readConfigFile(globalPath, warnings);
	if (globalLayer !== undefined) {
		merged = mergeConfigLayers(merged, globalLayer);
		sources.push(globalPath);
	}

	if (options.cwd && options.projectTrusted !== false) {
		const projectPath = join(options.cwd, ".pi", "codex-compact.json");
		const projectLayer = readConfigFile(projectPath, warnings);
		if (projectLayer !== undefined) {
			merged = mergeConfigLayers(merged, projectLayer);
			sources.push(projectPath);
		}
	}

	const envLayer: ConfigRecord = {};
	let envApplied = false;

	const envEnabled = readEnvBoolean(env, "PI_CODEX_COMPACT_ENABLED", warnings);
	if (envEnabled !== undefined) {
		envLayer.enabled = envEnabled;
		envApplied = true;
	}

	const rawScope = env.PI_CODEX_COMPACT_SCOPE;
	if (rawScope !== undefined) {
		const scope = rawScope.trim();
		if (scope === "total" || scope === "body_after_prefix") {
			envLayer.scope = scope;
			envApplied = true;
		} else {
			warnings.push(
				`Invalid PI_CODEX_COMPACT_SCOPE=${JSON.stringify(rawScope)}; expected total or body_after_prefix. Ignoring it.`,
			);
		}
	}

	const envPercent = readEnvNumber(env, "PI_CODEX_COMPACT_PERCENT", warnings);
	if (envPercent !== undefined) {
		envLayer.autoCompactPercent = envPercent;
		envApplied = true;
	}

	const envTokenLimit = readEnvNumber(env, "PI_CODEX_COMPACT_TOKEN_LIMIT", warnings);
	if (envTokenLimit !== undefined) {
		envLayer.autoCompactTokenLimit = envTokenLimit;
		envApplied = true;
	}

	const envPostTurnPercent = readEnvNumber(env, "PI_CODEX_COMPACT_POST_TURN_PERCENT", warnings);
	if (envPostTurnPercent !== undefined) {
		envLayer.postTurnPercent = envPostTurnPercent;
		envApplied = true;
	}

	const envAsync = readEnvBoolean(env, "PI_CODEX_COMPACT_ASYNC", warnings);
	if (envAsync !== undefined) {
		envLayer.asyncEnabled = envAsync;
		envApplied = true;
	}

	const envAsyncPercent = readEnvNumber(env, "PI_CODEX_COMPACT_ASYNC_PERCENT", warnings);
	if (envAsyncPercent !== undefined) {
		envLayer.asyncThresholdPercent = envAsyncPercent;
		envApplied = true;
	}

	const envKeepRecentTokens = readEnvNumber(env, "PI_CODEX_COMPACT_KEEP_RECENT_TOKENS", warnings);
	if (envKeepRecentTokens !== undefined) {
		envLayer.keepRecentTokens = envKeepRecentTokens;
		envApplied = true;
	}

	const envUserGoalsTokens = readEnvNumber(env, "PI_CODEX_COMPACT_USER_GOALS_TOKENS", warnings);
	if (envUserGoalsTokens !== undefined) {
		envLayer.retainedUserMessagesMaxTokens = envUserGoalsTokens;
		envApplied = true;
	}

	const envCacheFriendly = readEnvBoolean(env, "PI_CODEX_COMPACT_CACHE_FRIENDLY", warnings);
	if (envCacheFriendly !== undefined) {
		envLayer.cacheFriendlyPrefix = envCacheFriendly;
		envApplied = true;
	}

	if (envApplied) {
		merged = mergeConfigLayers(merged, envLayer);
		sources.push("env");
	}

	if (options.override !== undefined) {
		const overrideLayer: ConfigRecord = {};
		for (const [key, value] of Object.entries(options.override)) {
			if (value !== undefined) overrideLayer[key] = value;
		}
		merged = mergeConfigLayers(merged, overrideLayer);
		sources.push("override");
	}

	const validation = validateConfig(merged);
	warnings.push(...validation.warnings);

	return {
		config: validation.config,
		warnings,
		sources,
	};
}

/**
 * Resolve the effective config for a specific model, applying a matching
 * "provider/modelId" override when present.
 */
export function resolveModelCompactConfig(
	config: CodexCompactConfig,
	model?: Pick<ModelSnapshot, "provider" | "id"> | null,
): ResolvedModelCompactConfig {
	const modelKey = model ? `${model.provider}/${model.id}` : undefined;
	const { modelOverrides, ...base } = config;
	const resolved: ResolvedModelCompactConfig = { ...base, modelKey };

	if (modelKey && hasOwn(modelOverrides, modelKey)) {
		const override = modelOverrides[modelKey];
		for (const [key, value] of Object.entries(override)) {
			if (value !== undefined && !isReservedKey(key)) {
				(resolved as unknown as Record<string, unknown>)[key] = value;
			}
		}
	}

	resolved.hardWindowPercent = Math.max(resolved.hardWindowPercent, resolved.autoCompactPercent);
	resolved.asyncThresholdPercent = Math.min(resolved.asyncThresholdPercent, resolved.autoCompactPercent);
	if (resolved.postTurnPercent > 0 && resolved.postTurnPercent > resolved.hardWindowPercent) {
		resolved.postTurnPercent = resolved.hardWindowPercent;
	}

	return resolved;
}

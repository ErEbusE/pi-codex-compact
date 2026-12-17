import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	DEFAULT_ORION_CONFIG,
	loadOrionConfig,
	resolveOrionAgentDir,
	resolveModelCompactConfig,
	validateConfig,
} from "../src/config.ts";
import {
	CUSTOM_FOOTER_EVENTS,
	CUSTOM_FOOTER_ITEM_ID,
	CUSTOM_FOOTER_SOURCE,
	STATUS_KEY,
	formatCommandHelp,
	formatCompactTokens,
	formatDetailedStatusReport,
	formatStatusBarText,
	getOrionArgumentCompletions,
	parseOrionCommandArgs,
	resolveStatusBarColor,
} from "../src/ui-status.ts";
import type {
	CodexCompactConfig,
	ContextWindowStatus,
	ResolvedModelCompactConfig,
	WindowState,
} from "../src/types.ts";

function makeStatus(overrides: Partial<ContextWindowStatus> = {}): ContextWindowStatus {
	return {
		activeContextTokens: 62_000,
		scopeTokens: 62_000,
		autoCompactLimit: 90_000,
		hardWindowLimit: 95_000,
		postTurnLimit: 80_000,
		asyncThresholdLimit: null,
		prefillBaselineTokens: null,
		usagePercent: 62,
		tokenLimitReached: false,
		hardLimitReached: false,
		postTurnReached: false,
		asyncThresholdReached: false,
		...overrides,
	};
}

function makeWindowState(overrides: Partial<WindowState> = {}): WindowState {
	return {
		windowNumber: 1,
		prefillBaselineTokens: null,
		prefillBaselineSource: null,
		lastModel: null,
		lastCompactionLeafId: null,
		lastCompactionAt: null,
		...overrides,
	};
}

function makeResolvedConfig(overrides: Partial<ResolvedModelCompactConfig> = {}): ResolvedModelCompactConfig {
	const { config } = validateConfig(undefined);
	return { ...resolveModelCompactConfig(config), ...overrides };
}

function withTempDir(run: (root: string) => void): void {
	const root = mkdtempSync(join(tmpdir(), "pi-orion-config-"));
	try {
		run(root);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

test("DEFAULT_ORION_CONFIG matches the documented contract", () => {
	assert.deepEqual(DEFAULT_ORION_CONFIG, {
		memoryMode: "automatic",
		enabled: true,
		scope: "total",
		autoCompactPercent: 90,
		hardWindowPercent: 95,
		postTurnPercent: 80,
		foldPercent: 75,
		asyncEnabled: false,
		asyncThresholdPercent: 0,
		modelDownshiftEnabled: true,
		keepRecentTokens: 12_000,
		retainedUserMessagesMaxTokens: 4_000,
		cacheFriendlyPrefix: true,
		preTrimToolResultMaxChars: 8_000,
		maxOverflowDropRetries: 8,
		fallbackToSerializedTranscript: true,
		summaryOutputReserveTokens: 8_192,
		showStatus: true,
		fileTools: [],
		modelOverrides: {},
	});
});

test("validateConfig uses defaults for absent or null input", () => {
	for (const raw of [undefined, null]) {
		const { config, warnings } = validateConfig(raw);
		assert.deepEqual(config, DEFAULT_ORION_CONFIG);
		assert.deepEqual(warnings, []);
	}
});

test("validateConfig falls back field-by-field and reports warnings", () => {
	const raw = {
		enabled: "yes",
		scope: "sideways",
		autoCompactPercent: 0,
		hardWindowPercent: 101,
		postTurnPercent: -1,
		foldPercent: 200,
		modelDownshiftEnabled: "nope",
		keepRecentTokens: -12,
		retainedUserMessagesMaxTokens: 1.5,
		cacheFriendlyPrefix: null,
		preTrimToolResultMaxChars: "8000",
		maxOverflowDropRetries: 2.5,
		fallbackToSerializedTranscript: "true",
		summaryOutputReserveTokens: -1,
		showStatus: 0,
		modelOverrides: [],
	};

	const { config, warnings } = validateConfig(raw);

	assert.deepEqual(config, DEFAULT_ORION_CONFIG);
	for (const key of [
		"enabled",
		"scope",
		"autoCompactPercent",
		"hardWindowPercent",
		"postTurnPercent",
		"foldPercent",
		"modelDownshiftEnabled",
		"keepRecentTokens",
		"retainedUserMessagesMaxTokens",
		"cacheFriendlyPrefix",
		"preTrimToolResultMaxChars",
		"maxOverflowDropRetries",
		"fallbackToSerializedTranscript",
		"summaryOutputReserveTokens",
		"showStatus",
		"modelOverrides",
	]) {
		assert.ok(
			warnings.some((warning) => warning.includes(key)),
			`expected a warning mentioning ${key}`,
		);
	}
});

test("validateConfig handles non-object input without throwing", () => {
	for (const raw of [42, "bad", [], true]) {
		const { config, warnings } = validateConfig(raw);
		assert.deepEqual(config, DEFAULT_ORION_CONFIG);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0] ?? "", /expected a JSON object/);
	}
});

test("validateConfig accepts valid optional token limits and model overrides", () => {
	const { config, warnings } = validateConfig({
		autoCompactTokenLimit: 123_456,
		bodyAfterPrefixTokenLimit: 0,
		modelOverrides: {
			"provider/model-a": {
				autoCompactPercent: 80,
				autoCompactTokenLimit: 40_000,
				bodyAfterPrefixTokenLimit: 12_000,
				hardWindowPercent: 96,
				postTurnPercent: 60,
				keepRecentTokens: 9_000,
				retainedUserMessagesMaxTokens: 3_000,
			},
		},
	});

	assert.deepEqual(warnings, []);
	assert.equal(config.autoCompactTokenLimit, 123_456);
	assert.equal(config.bodyAfterPrefixTokenLimit, 0);
	assert.deepEqual(config.modelOverrides["provider/model-a"], {
		autoCompactPercent: 80,
		autoCompactTokenLimit: 40_000,
		bodyAfterPrefixTokenLimit: 12_000,
		hardWindowPercent: 96,
		postTurnPercent: 60,
		keepRecentTokens: 9_000,
		retainedUserMessagesMaxTokens: 3_000,
	});
});

test("validateConfig keeps valid model override fields and warns about invalid ones", () => {
	const { config, warnings } = validateConfig({
		modelOverrides: {
			"provider/model-a": {
				keepRecentTokens: -1,
				autoCompactPercent: 120,
				postTurnPercent: 60,
				retainedUserMessagesMaxTokens: 3_000,
			},
			"provider/bad": 42,
			"provider/empty": {},
		},
	});

	assert.deepEqual(config.modelOverrides["provider/model-a"], {
		postTurnPercent: 60,
		retainedUserMessagesMaxTokens: 3_000,
	});
	assert.equal(config.modelOverrides["provider/bad"], undefined);
	assert.deepEqual(config.modelOverrides["provider/empty"], {});
	assert.ok(
		warnings.some(
			(warning) => warning.includes("provider/model-a") && warning.includes("keepRecentTokens"),
		),
	);
	assert.ok(
		warnings.some(
			(warning) => warning.includes("provider/model-a") && warning.includes("autoCompactPercent"),
		),
	);
	assert.ok(warnings.some((warning) => warning.includes("provider/bad")));
});

test("validateConfig clamps hardWindowPercent to autoCompactPercent", () => {
	const { config, warnings } = validateConfig({
		autoCompactPercent: 97,
		hardWindowPercent: 90,
	});

	assert.equal(config.autoCompactPercent, 97);
	assert.equal(config.hardWindowPercent, 97);
	assert.ok(warnings.some((warning) => warning.includes("hardWindowPercent")));
	assert.ok(warnings.some((warning) => warning.includes("clamping")));
});

test("validateConfig never mutates the exported defaults", () => {
	const before = JSON.parse(JSON.stringify(DEFAULT_ORION_CONFIG)) as unknown;
	validateConfig({
		enabled: false,
		modelOverrides: { "provider/model": { keepRecentTokens: 1 } },
	});
	const after = JSON.parse(JSON.stringify(DEFAULT_ORION_CONFIG)) as unknown;
	assert.deepEqual(after, before);
});

test("loadOrionConfig merges global, project, env, and override layers", () => {
	withTempDir((root) => {
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(cwd, ".pi"), { recursive: true });

		const globalPath = join(agentDir, "orion.json");
		const projectPath = join(cwd, ".pi", "orion.json");

		writeFileSync(
			globalPath,
			JSON.stringify({
				enabled: false,
				autoCompactPercent: 85,
				modelOverrides: {
					"provider/model-a": { keepRecentTokens: 9_000, autoCompactPercent: 80 },
					"provider/shared": { keepRecentTokens: 1_111 },
				},
			}),
			"utf8",
		);
		writeFileSync(
			projectPath,
			JSON.stringify({
				postTurnPercent: 70,
				autoCompactPercent: 88,
				modelOverrides: {
					"provider/shared": {
						keepRecentTokens: 2_222,
						retainedUserMessagesMaxTokens: 2_500,
					},
					"provider/model-b": { autoCompactPercent: 70 },
				},
			}),
			"utf8",
		);

		const result = loadOrionConfig({
			cwd,
			agentDir,
			env: {
				PI_ORION_ENABLED: "1",
				PI_ORION_SCOPE: "body_after_prefix",
				PI_ORION_AUTO_COMPACT_PERCENT: "86",
				PI_ORION_KEEP_RECENT_TOKENS: "13000",
			},
			override: {
				foldPercent: 0,
				autoCompactPercent: 87,
			},
		});

		assert.deepEqual(result.warnings, []);
		assert.deepEqual(result.sources, [globalPath, projectPath, "env", "override"]);
		assert.equal(result.config.enabled, true);
		assert.equal(result.config.scope, "body_after_prefix");
		assert.equal(result.config.autoCompactPercent, 87);
		assert.equal(result.config.postTurnPercent, 70);
		assert.equal(result.config.foldPercent, 0);
		assert.equal(result.config.keepRecentTokens, 13_000);
		assert.deepEqual(result.config.modelOverrides["provider/model-a"], {
			keepRecentTokens: 9_000,
			autoCompactPercent: 80,
		});
		assert.deepEqual(result.config.modelOverrides["provider/shared"], {
			keepRecentTokens: 2_222,
			retainedUserMessagesMaxTokens: 2_500,
		});
		assert.deepEqual(result.config.modelOverrides["provider/model-b"], {
			autoCompactPercent: 70,
		});
	});
});

test("loadOrionConfig rejects two-stage __proto__ config pollution", () => {
	withTempDir((root) => {
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(cwd, ".pi"), { recursive: true });

		const poisoned = JSON.parse(
			'{"__proto__":{"modelOverrides":{"a/b":{"autoCompactPercent":1}}}}',
		) as unknown;
		assert.deepEqual(Object.keys(poisoned as object), ["__proto__"]);
		writeFileSync(join(agentDir, "orion.json"), JSON.stringify(poisoned), "utf8");
		writeFileSync(
			join(cwd, ".pi", "orion.json"),
			JSON.stringify({ modelOverrides: { "x/y": { keepRecentTokens: 5_000 } } }),
			"utf8",
		);

		const result = loadOrionConfig({ cwd, agentDir, env: {} });

		assert.equal(({} as Record<string, unknown>).modelOverrides, undefined);
		assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, "modelOverrides"), false);
		assert.equal(Object.prototype.hasOwnProperty.call(result.config.modelOverrides, "a/b"), false);
		assert.deepEqual(result.config.modelOverrides, {
			"x/y": { keepRecentTokens: 5_000 },
		});
	});
});

test("loadOrionConfig merges model overrides per model and per field", () => {
	withTempDir((root) => {
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(cwd, ".pi"), { recursive: true });

		writeFileSync(
			join(agentDir, "orion.json"),
			JSON.stringify({
				modelOverrides: {
					"openai/gpt-5": { autoCompactPercent: 85, keepRecentTokens: 16_000 },
				},
			}),
			"utf8",
		);
		writeFileSync(
			join(cwd, ".pi", "orion.json"),
			JSON.stringify({
				modelOverrides: {
					"openai/gpt-5": { autoCompactPercent: 80 },
				},
			}),
			"utf8",
		);

		const result = loadOrionConfig({ cwd, agentDir, env: {} });

		assert.deepEqual(result.warnings, []);
		assert.deepEqual(result.config.modelOverrides["openai/gpt-5"], {
			autoCompactPercent: 80,
			keepRecentTokens: 16_000,
		});
	});
});

test("loadOrionConfig ignores missing files and warns on malformed JSON", () => {
	withTempDir((root) => {
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(cwd, ".pi"), { recursive: true });

		const missing = loadOrionConfig({ cwd, agentDir, env: {} });
		assert.deepEqual(missing.warnings, []);
		assert.deepEqual(missing.sources, []);
		assert.deepEqual(missing.config, DEFAULT_ORION_CONFIG);

		writeFileSync(join(agentDir, "orion.json"), "{ not json", "utf8");
		writeFileSync(join(cwd, ".pi", "orion.json"), "[]", "utf8");

		const malformed = loadOrionConfig({ cwd, agentDir, env: {} });
		assert.ok(malformed.warnings.some((warning) => warning.includes("Malformed JSON")));
		assert.ok(malformed.warnings.some((warning) => warning.includes("expected a JSON object")));
		assert.deepEqual(malformed.sources, []);
		assert.deepEqual(malformed.config, DEFAULT_ORION_CONFIG);
	});
});

test("loadOrionConfig honors PI_CODING_AGENT_DIR for the global file", () => {
	withTempDir((root) => {
		const agentDir = join(root, "custom-agent");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "orion.json"), JSON.stringify({ postTurnPercent: 55 }), "utf8");

		const result = loadOrionConfig({
			env: { PI_CODING_AGENT_DIR: agentDir },
		});

		assert.equal(result.config.postTurnPercent, 55);
		assert.deepEqual(result.sources, [join(agentDir, "orion.json")]);
		assert.deepEqual(result.warnings, []);
	});
});

test("loadOrionConfig applies valid environment overrides and warns on invalid ones", () => {
	withTempDir((root) => {
		const result = loadOrionConfig({
			agentDir: join(root, "missing-agent"),
			env: {
				PI_ORION_ENABLED: "maybe",
				PI_ORION_FOLD_PERCENT: "64",
				PI_ORION_AUTO_COMPACT_PERCENT: "abc",
				PI_ORION_SCOPE: "bad-scope",
				PI_ORION_CACHE_FRIENDLY: "false",
				PI_ORION_KEEP_RECENT_TOKENS: "20000",
				PI_ORION_USER_GOALS_TOKENS: "2500",
				PI_ORION_AUTO_COMPACT_TOKEN_LIMIT: "64000",
			},
		});

		assert.equal(result.config.enabled, true);
		assert.equal(result.config.foldPercent, 64);
		assert.equal(result.config.cacheFriendlyPrefix, false);
		assert.equal(result.config.keepRecentTokens, 20_000);
		assert.equal(result.config.retainedUserMessagesMaxTokens, 2_500);
		assert.equal(result.config.autoCompactTokenLimit, 64_000);
		assert.deepEqual(result.sources, ["env"]);
		assert.ok(result.warnings.some((warning) => warning.includes("PI_ORION_ENABLED")));
		assert.ok(result.warnings.some((warning) => warning.includes("PI_ORION_AUTO_COMPACT_PERCENT")));
		assert.ok(result.warnings.some((warning) => warning.includes("PI_ORION_SCOPE")));
	});
});

test("resolveModelCompactConfig applies exact per-model overrides", () => {
	const config: CodexCompactConfig = {
		...DEFAULT_ORION_CONFIG,
		modelOverrides: {
			"provider/model-a": {
				autoCompactPercent: 77,
				hardWindowPercent: 85,
				keepRecentTokens: 5_000,
			},
			"provider/model-b": {
				postTurnPercent: 50,
			},
		},
	};

	const matched = resolveModelCompactConfig(config, { provider: "provider", id: "model-a" });
	assert.equal(matched.modelKey, "provider/model-a");
	assert.equal(matched.autoCompactPercent, 77);
	assert.equal(matched.hardWindowPercent, 85);
	assert.equal(matched.keepRecentTokens, 5_000);
	assert.equal(matched.postTurnPercent, 80);
	assert.equal("modelOverrides" in matched, false);

	const unmatched = resolveModelCompactConfig(config, { provider: "provider", id: "other" });
	assert.equal(unmatched.modelKey, "provider/other");
	assert.equal(unmatched.autoCompactPercent, 90);
	assert.equal(unmatched.keepRecentTokens, 12_000);

	const noModel = resolveModelCompactConfig(config);
	assert.equal(noModel.modelKey, undefined);
	assert.equal(noModel.autoCompactPercent, 90);
	assert.equal("modelOverrides" in noModel, false);
});

test("resolveModelCompactConfig re-enforces percentage invariants after overrides", () => {
	const config: CodexCompactConfig = {
		...DEFAULT_ORION_CONFIG,
		autoCompactPercent: 90,
		hardWindowPercent: 95,
		postTurnPercent: 80,
		modelOverrides: {
			"openai/gpt-5": { autoCompactPercent: 98 },
		},
	};

	const raised = resolveModelCompactConfig(config, { provider: "openai", id: "gpt-5" });
	assert.equal(raised.autoCompactPercent, 98);
	assert.equal(raised.hardWindowPercent, 98);
	assert.equal(raised.postTurnPercent, 80);

	const clamped = resolveModelCompactConfig(
		{
			...config,
			modelOverrides: {
				"openai/gpt-5": { autoCompactPercent: 70, hardWindowPercent: 99 },
			},
		},
		{ provider: "openai", id: "gpt-5" },
	);
	assert.equal(clamped.autoCompactPercent, 70);
	assert.equal(clamped.hardWindowPercent, 99);
	assert.equal(clamped.postTurnPercent, 80);
});

test("STATUS_KEY and custom-footer constants are stable", () => {
	assert.equal(STATUS_KEY, "orion");
	assert.equal(CUSTOM_FOOTER_ITEM_ID, "pi-orion:context");
	assert.equal(CUSTOM_FOOTER_SOURCE, "pi-orion");
	assert.equal(CUSTOM_FOOTER_EVENTS.register, "custom-footer:register");
	assert.equal(CUSTOM_FOOTER_EVENTS.update, "custom-footer:update");
	assert.equal(CUSTOM_FOOTER_EVENTS.unregister, "custom-footer:unregister");
	assert.equal(CUSTOM_FOOTER_EVENTS.ready, "custom-footer:ready");
	assert.equal(CUSTOM_FOOTER_EVENTS.discover, "custom-footer:discover");
});

test("formatCompactTokens matches Pi / pi-custom-footer compact notation", () => {
	assert.equal(formatCompactTokens(undefined), "?");
	assert.equal(formatCompactTokens(0), "?");
	assert.equal(formatCompactTokens(-10), "?");
	assert.equal(formatCompactTokens(512), "512");
	assert.equal(formatCompactTokens(8_192), "8.2k");
	assert.equal(formatCompactTokens(128_000), "128k");
	assert.equal(formatCompactTokens(200_000), "200k");
	assert.equal(formatCompactTokens(1_000_000), "1.0M");
	assert.equal(formatCompactTokens(1_048_576), "1.0M");
	assert.equal(formatCompactTokens(12_000_000), "12M");
});

test("formatStatusBarText mirrors Pi native auto/manual display and hides when extension disabled", () => {
	const config = makeResolvedConfig();
	const windowState = makeWindowState({ windowNumber: 0 });

	assert.equal(
		formatStatusBarText({
			enabled: true,
			autoCompactEnabled: true,
			status: makeStatus({ usagePercent: 7.6 }),
			contextWindow: 1_000_000,
			windowState,
			config,
		}),
		"7.6%/1.0M (auto 0)",
	);
	// Extension enabled + auto-compact off: mirrors Pi native omitting `auto`, keeping round count
	assert.equal(
		formatStatusBarText({
			enabled: true,
			autoCompactEnabled: false,
			status: makeStatus({ usagePercent: 7.6, tokenLimitReached: true }),
			contextWindow: 1_000_000,
			windowState,
			config,
		}),
		"7.6%/1.0M (0)",
	);
	// Extension disabled: returns undefined so Pi native context display takes over
	assert.equal(
		formatStatusBarText({
			enabled: false,
			autoCompactEnabled: true,
			status: makeStatus({ usagePercent: 7.6, tokenLimitReached: true }),
			contextWindow: 1_000_000,
			windowState,
			config,
		}),
		undefined,
	);
	assert.equal(
		formatStatusBarText({
			enabled: true,
			status: makeStatus({ usagePercent: 77.2 }),
			contextWindow: 1_000_000,
			windowState: makeWindowState({ windowNumber: 1 }),
			config,
		}),
		"77.2%/1.0M (auto 1)",
	);
	assert.equal(
		formatStatusBarText({
			enabled: true,
			status: makeStatus({ usagePercent: 79 }),
			contextWindow: 200_000,
			windowState: makeWindowState({ windowNumber: 1 }),
			config,
		}),
		"79.0%/200k (auto 1)",
	);
	assert.equal(
		formatStatusBarText({
			enabled: true,
			status: makeStatus({ usagePercent: 91.2, tokenLimitReached: true }),
			contextWindow: 200_000,
			windowState: makeWindowState({ windowNumber: 1 }),
			config,
		}),
		"91.2%/200k (auto 1 !)",
	);
	assert.equal(
		formatStatusBarText({
			enabled: true,
			status: makeStatus({ usagePercent: 96, hardLimitReached: true }),
			contextWindow: 128_000,
			windowState: makeWindowState({ windowNumber: 3 }),
			config,
		}),
		"96.0%/128k (auto 3 !)",
	);
});

test("formatStatusBarText hides output when showStatus is false and handles missing status/window", () => {
	assert.equal(
		formatStatusBarText({
			enabled: true,
			status: makeStatus(),
			contextWindow: 1_000_000,
			windowState: makeWindowState(),
			config: makeResolvedConfig({ showStatus: false }),
		}),
		undefined,
	);
	assert.equal(
		formatStatusBarText({
			enabled: true,
			windowState: makeWindowState({
				windowNumber: 2,
				lastModel: { provider: "openai", id: "gpt-5", contextWindow: 200_000 },
			}),
			config: makeResolvedConfig(),
		}),
		"?/200k (auto 2)",
	);
	assert.equal(
		formatStatusBarText({
			enabled: true,
			windowState: makeWindowState({ windowNumber: 2 }),
			config: makeResolvedConfig(),
		}),
		"?/? (auto 2)",
	);
	assert.equal(
		formatStatusBarText({
			enabled: true,
			status: makeStatus({ usagePercent: 92, tokenLimitReached: true, hardLimitReached: true }),
			usageUnknown: true,
			contextWindow: 1_000_000,
			windowState: makeWindowState({ windowNumber: 1 }),
			config: makeResolvedConfig(),
		}),
		"?/1.0M (auto 1)",
	);
	assert.equal(
		formatStatusBarText({
			enabled: true,
			autoCompactEnabled: false,
			status: makeStatus({ usagePercent: 92 }),
			usageUnknown: true,
			contextWindow: 1_000_000,
			windowState: makeWindowState({ windowNumber: 1 }),
			config: makeResolvedConfig(),
		}),
		"?/1.0M (1)",
	);
	assert.equal(
		formatStatusBarText({
			enabled: false,
			status: makeStatus({ usagePercent: 92 }),
			usageUnknown: true,
			contextWindow: 1_000_000,
			windowState: makeWindowState({ windowNumber: 1 }),
			config: makeResolvedConfig(),
		}),
		undefined,
	);
});

test("resolveStatusBarColor tracks plugin effective thresholds and native fallback when off", () => {
	assert.equal(resolveStatusBarColor({ enabled: true }), "dim");
	assert.equal(
		resolveStatusBarColor({
			enabled: true,
			status: makeStatus({ usagePercent: 95, tokenLimitReached: true, hardLimitReached: true }),
			usageUnknown: true,
		}),
		"dim",
	);
	assert.equal(
		resolveStatusBarColor({
			enabled: false,
			status: makeStatus({ usagePercent: 95 }),
			usageUnknown: true,
		}),
		"dim",
	);
	assert.equal(
		resolveStatusBarColor({
			enabled: true,
			status: makeStatus({ usagePercent: 60 }),
		}),
		"dim",
	);
	assert.equal(
		resolveStatusBarColor({
			enabled: true,
			status: makeStatus({ usagePercent: 65, postTurnReached: true }),
		}),
		"warning",
	);
	assert.equal(
		resolveStatusBarColor({
			enabled: true,
			status: makeStatus({ usagePercent: 72, postTurnLimit: 88_000 }),
		}),
		"dim",
	);
	assert.equal(
		resolveStatusBarColor({
			enabled: true,
			status: makeStatus({ usagePercent: 72, asyncThresholdLimit: null, postTurnLimit: null }),
		}),
		"warning",
	);
	assert.equal(
		resolveStatusBarColor({
			enabled: true,
			status: makeStatus({ usagePercent: 70, tokenLimitReached: true }),
		}),
		"error",
	);
	assert.equal(
		resolveStatusBarColor({
			enabled: true,
			status: makeStatus({ usagePercent: 95, hardLimitReached: true }),
		}),
		"error",
	);
	// Auto-compact off (or extension off) falls back to native Pi >70% warning / >90% error bands
	assert.equal(
		resolveStatusBarColor({
			enabled: true,
			autoCompactEnabled: false,
			status: makeStatus({ usagePercent: 60, tokenLimitReached: true }),
		}),
		"dim",
	);
	assert.equal(
		resolveStatusBarColor({
			enabled: true,
			autoCompactEnabled: false,
			status: makeStatus({ usagePercent: 75 }),
		}),
		"warning",
	);
	assert.equal(
		resolveStatusBarColor({
			enabled: false,
			status: makeStatus({ usagePercent: 91 }),
		}),
		"error",
	);
});

test("formatDetailedStatusReport includes extension/auto-compact state, config sources, and warnings", () => {
	const { config: rawConfig } = validateConfig({ autoCompactPercent: 88 });
	const report = formatDetailedStatusReport({
		config: makeResolvedConfig({ showStatus: true }),
		rawConfig,
		autoCompactEnabled: false,
		autoCompactSource: "session override",
		nativeAutoCompactEnabled: true,
		configSources: ["~/.pi/agent/orion.json", "env"],
		status: makeStatus({
			activeContextTokens: 62_000,
			usagePercent: 62,
			prefillBaselineTokens: 10_000,
		}),
		windowState: makeWindowState({ windowNumber: 3, prefillBaselineTokens: 10_000 }),
		modelKey: "provider/model-a",
		pendingDownshiftFrom: "big/model",
		warnings: ["bad field value"],
	});

	for (const expected of [
		"Extension: enabled",
		"Auto-compact: off (session override · Pi /settings: on)",
		"Model: provider/model-a",
		"Window: #3",
		"Context: 62000 active tokens (62% of window)",
		"Scope: total · baseline 10000",
		"Auto limit: 90000 tokens (90%)",
		"Hard limit: 95000 tokens (95%)",
		"Retention: keep recent 12000 tokens · user goals 4000 tokens",
		"Pending downshift: big/model",
		"Config sources: ~/.pi/agent/orion.json, env",
		"Config warnings:",
		"bad field value",
	]) {
		assert.ok(report.includes(expected), `expected report to include ${JSON.stringify(expected)}`);
	}
});

test("formatDetailedStatusReport reports defaults and none when optional details are absent", () => {
	const { config: rawConfig } = validateConfig(undefined);
	const report = formatDetailedStatusReport({
		config: makeResolvedConfig({ enabled: false }),
		rawConfig,
		autoCompactEnabled: true,
		autoCompactSource: "Pi /settings",
		nativeAutoCompactEnabled: true,
		windowState: makeWindowState(),
		warnings: [],
	});

	assert.ok(report.includes("Extension: disabled (fallback to Pi built-in)"));
	assert.ok(report.includes("Auto-compact: on (Pi /settings)"));
	assert.ok(report.includes("Config sources: defaults"));
	assert.ok(report.includes("Config warnings: none"));
	assert.ok(report.includes("Pending downshift: none"));
	assert.ok(report.includes("Model: unknown"));
});

test("only explicit /orion changes affect settings", () => {
	for (const args of ["", "   "]) {
		assert.deepEqual(parseOrionCommandArgs(args), { subcommand: "activity", rest: "" });
	}
	for (const subcommand of ["on", "off", "auto", "status", "reset-window", "help"]) {
		assert.deepEqual(parseOrionCommandArgs(subcommand), { subcommand, rest: "" });
	}
	assert.deepEqual(parseOrionCommandArgs("AUTO  ON "), { subcommand: "auto", rest: "on" });
	assert.deepEqual(parseOrionCommandArgs("auto off"), { subcommand: "auto", rest: "off" });
	for (const invalid of ["toggle", "off extra", "reset-window now", "bogus"]) {
		assert.equal(parseOrionCommandArgs(invalid).subcommand, "help");
	}
});

test("legacy files and environment names do not affect ORION", () => {
	withTempDir((agentDir) => {
		writeFileSync(join(agentDir, "codex-compact.json"), '{"enabled":false}', "utf8");
		const result = loadOrionConfig({ agentDir, env: { PI_CODEX_COMPACT_MEMORY_MODE: "collaborative" } });
		assert.deepEqual(result.sources, []);
		assert.equal(result.config.enabled, true);
		assert.equal(result.config.memoryMode, "automatic");
	});
});

test("getOrionArgumentCompletions suggests subcommands and auto on/off", () => {
	const all = getOrionArgumentCompletions("");
	assert.deepEqual(
		all?.map((i) => i.value),
		["on", "off", "auto", "status", "reset-window", "help"],
	);
	assert.deepEqual(
		getOrionArgumentCompletions("st")?.map((i) => i.value),
		["status"],
	);
	assert.deepEqual(
		getOrionArgumentCompletions("auto ")?.map((i) => i.value),
		["auto on", "auto off"],
	);
	assert.deepEqual(
		getOrionArgumentCompletions("auto of")?.map((i) => i.value),
		["auto off"],
	);
	assert.equal(getOrionArgumentCompletions("status "), null);
	assert.equal(getOrionArgumentCompletions("zzz"), null);
});

test("formatCommandHelp lists usage and streamlined subcommands", () => {
	const help = formatCommandHelp();
	assert.ok(help.includes("/orion"));
	assert.ok(help.includes("/compact"));
	for (const subcommand of ["on / off", "auto [on|off]", "status", "reset-window", "help"]) {
		assert.ok(help.includes(subcommand), `expected help to mention ${subcommand}`);
	}
});

test("resolveOrionAgentDir expands tilde and loadOrionConfig honors projectTrusted", () => {
	withTempDir((root) => {
		assert.equal(
			resolveOrionAgentDir({ agentDir: "~/pi-profile", homeDir: root }),
			join(root, "pi-profile"),
		);
		assert.equal(
			resolveOrionAgentDir({ env: { PI_CODING_AGENT_DIR: "~/env-profile" }, homeDir: root }),
			join(root, "env-profile"),
		);

		const agentDir = join(root, "agent");
		const projectDir = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(projectDir, ".pi"), { recursive: true });
		writeFileSync(
			join(projectDir, ".pi", "orion.json"),
			JSON.stringify({ autoCompactPercent: 55 }),
			"utf8",
		);

		const untrusted = loadOrionConfig({
			cwd: projectDir,
			agentDir,
			projectTrusted: false,
			env: {},
		});
		assert.equal(untrusted.config.autoCompactPercent, DEFAULT_ORION_CONFIG.autoCompactPercent);
		assert.deepEqual(untrusted.sources, []);
	});
});

test("validateConfig and loadOrionConfig validate, deduplicate, merge, and trust-gate opt-in fileTools", () => {
	const { config, warnings } = validateConfig({
		fileTools: [
			{ name: "mcp__filesystem__read_file", operation: "read", pathArgument: "path" },
			{ name: "mcp__filesystem__write_file", operation: "modify", pathArgument: "path", baseDir: "/work/app" },
			{ name: "mcp__filesystem__*", operation: "read", pathArgument: "path" },
			{ name: "bad_op", operation: "delete", pathArgument: "path" },
			{ name: "bad_base", operation: "read", pathArgument: "path", baseDir: "   " },
			{ name: "mcp__filesystem__read_file", operation: "read", pathArgument: "paths" },
		],
	});

	assert.deepEqual(config.fileTools, [
		{ name: "mcp__filesystem__write_file", operation: "modify", pathArgument: "path", baseDir: "/work/app" },
		{ name: "mcp__filesystem__read_file", operation: "read", pathArgument: "paths" },
	]);
	assert.equal(warnings.length, 3);
	assert.ok(warnings.some((w) => w.includes("wildcards are not supported")));
	assert.ok(warnings.some((w) => w.includes("operation")));
	assert.ok(warnings.some((w) => w.includes("baseDir")));

	withTempDir((root) => {
		const agentDir = join(root, "agent");
		const projectDir = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(projectDir, ".pi"), { recursive: true });
		writeFileSync(
			join(agentDir, "orion.json"),
			JSON.stringify({
				fileTools: [
					{ name: "mcp__fs__read", operation: "read", pathArgument: "path" },
					{ name: "mcp__fs__write", operation: "modify", pathArgument: "path" },
				],
			}),
			"utf8",
		);
		writeFileSync(
			join(projectDir, ".pi", "orion.json"),
			JSON.stringify({
				fileTools: [
					{ name: "mcp__fs__read", operation: "read", pathArgument: "paths" },
					{ name: "mcp__fs__edit", operation: "modify", pathArgument: "file_path" },
				],
			}),
			"utf8",
		);

		const trusted = loadOrionConfig({
			cwd: projectDir,
			agentDir,
			projectTrusted: true,
			env: {},
		});
		assert.deepEqual(trusted.config.fileTools, [
			{ name: "mcp__fs__read", operation: "read", pathArgument: "paths" },
			{ name: "mcp__fs__write", operation: "modify", pathArgument: "path" },
			{ name: "mcp__fs__edit", operation: "modify", pathArgument: "file_path" },
		]);

		const untrusted = loadOrionConfig({
			cwd: projectDir,
			agentDir,
			projectTrusted: false,
			env: {},
		});
		assert.deepEqual(untrusted.config.fileTools, [
			{ name: "mcp__fs__read", operation: "read", pathArgument: "path" },
			{ name: "mcp__fs__write", operation: "modify", pathArgument: "path" },
		]);
	});
});

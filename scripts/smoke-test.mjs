#!/usr/bin/env node
/**
 * End-to-end smoke test in a real Pi CLI process:
 *   1. Verifies ./src/index.ts loads cleanly with zero extension/runtime errors.
 *   2. Verifies real post-turn auto-compaction executes inside Pi, calls
 *      ctx.modelRegistry.streamSimple() with same-prefix prompt, and atomically
 *      persists both a CompactionEntry (source: "pi-codex-compact") and a
 *      codex-compact-window custom entry into the session JSONL file.
 *
 * Model selection (optional; defaults to the current Pi CLI default model):
 *   CLI: --provider <name> --model <id-or-pattern> --thinking <level> --timeout <sec>
 *   Env: PI_SMOKE_PROVIDER, PI_SMOKE_MODEL, PI_SMOKE_THINKING, PI_SMOKE_TIMEOUT_SEC
 */

import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const extPath = resolve("src/index.ts");

function parseArgs(argv) {
	const args = {
		provider: process.env.PI_SMOKE_PROVIDER ?? "",
		model: process.env.PI_SMOKE_MODEL ?? "",
		thinking: process.env.PI_SMOKE_THINKING ?? "",
		timeoutSec: Number(process.env.PI_SMOKE_TIMEOUT_SEC ?? "90") || 90,
	};
	for (let i = 0; i < argv.length; i++) {
		const key = argv[i];
		const val = argv[i + 1];
		switch (key) {
			case "--provider":
				args.provider = val ?? "";
				i++;
				break;
			case "--model":
				args.model = val ?? "";
				i++;
				break;
			case "--thinking":
				args.thinking = val ?? "";
				i++;
				break;
			case "--timeout":
				args.timeoutSec = Number(val ?? "90") || 90;
				i++;
				break;
			default:
				throw new Error(`Unknown argument: ${key}`);
		}
	}
	if (args.provider && !args.model) {
		throw new Error("--provider requires --model (or PI_SMOKE_MODEL).");
	}
	return args;
}

function buildModelArgs(options) {
	const args = [];
	if (options.provider) {
		args.push("--provider", options.provider);
	}
	if (options.model) {
		args.push("--model", options.model);
	}
	if (options.thinking) {
		args.push("--thinking", options.thinking);
	}
	return args;
}

function runPi(args, extraEnv = {}, timeoutSec = 90) {
	return new Promise((resolveRun) => {
		const child = spawn("pi", args, {
			cwd: process.cwd(),
			env: { ...process.env, ...extraEnv },
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => (stdout += d.toString()));
		child.stderr.on("data", (d) => (stderr += d.toString()));
		const timer = setTimeout(() => {
			child.kill("SIGTERM");
			resolveRun({ code: 124, stdout, stderr: stderr + "\nTimed out" });
		}, timeoutSec * 1000);
		child.stdin.end();
		child.on("close", (code) => {
			clearTimeout(timer);
			resolveRun({ code: code ?? 1, stdout, stderr });
		});
	});
}

function assertCleanRun(label, res) {
	const combined = `${res.stdout}\n${res.stderr}`;
	if (res.code !== 0) {
		console.error(`[smoke] ${label} FAILED: non-zero exit code ${res.code}`);
		console.error(combined);
		process.exit(1);
	}
	if (/extension.*error|failed to load extension|SyntaxError|ReferenceError|TypeError/i.test(combined)) {
		console.error(`[smoke] ${label} FAILED: detected extension/runtime error`);
		console.error(combined);
		process.exit(1);
	}
}

async function main() {
	const options = parseArgs(process.argv.slice(2));
	const modelArgs = buildModelArgs(options);
	const modelDesc = options.model
		? `${options.provider ? `${options.provider}/` : ""}${options.model}${options.thinking ? `:${options.thinking}` : ""}`
		: `<pi default>${options.thinking ? `:${options.thinking}` : ""}`;

	// Check 1: Clean load & normal turn
	console.log(`[smoke] 1/2 Testing clean load in real pi (${modelDesc}): ${extPath}`);
	const loadRes = await runPi(
		[
			"-p",
			"--no-session",
			"--no-extensions",
			"--no-skills",
			"--no-prompt-templates",
			"--no-mcp",
			"--no-themes",
			"--no-tools",
			"-e",
			extPath,
			...modelArgs,
			"Reply with exactly: SMOKE_OK",
		],
		{},
		options.timeoutSec,
	);
	assertCleanRun("load", loadRes);
	if (!loadRes.stdout.includes("SMOKE_OK")) {
		console.error("[smoke] 1/2 FAILED: unexpected output", loadRes.stdout);
		process.exit(1);
	}
	console.log("[smoke] 1/2 PASSED: extension loaded cleanly.");

	// Check 2: Real post-turn compaction persisted to a real Pi JSONL session
	const sessionDir = mkdtempSync(join(tmpdir(), "pi-codex-compact-smoke-"));
	try {
		console.log("[smoke] 2/2 Testing real post-turn compaction end-to-end in Pi...");
		const compactRes = await runPi(
			[
				"-p",
				"--session-dir",
				sessionDir,
				"--no-extensions",
				"--no-skills",
				"--no-prompt-templates",
				"--no-mcp",
				"--no-themes",
				"--no-tools",
				"-e",
				extPath,
				...modelArgs,
				// A tiny ACK alone is cheaper than a checkpoint. Include expendable context so
				// the smoke test exercises a legitimate positive-gain compaction.
				"Remember this goal: build a fast Rust CSV parser with zero-copy slicing. " +
					"Reply with ACK. The following synthetic passing checks can be discarded:\n" +
					Array.from({ length: 360 }, (_, i) => `check ${i}: pass`).join("\n"),
			],
			{
				// Force post-turn compaction to fire on a tiny absolute token limit for real E2E verification
				PI_CODEX_COMPACT_TOKEN_LIMIT: "100",
				PI_CODEX_COMPACT_ASYNC: "false",
				PI_CODEX_COMPACT_KEEP_RECENT_TOKENS: "0",
				PI_CODEX_COMPACT_USER_GOALS_TOKENS: "96",
			},
			options.timeoutSec,
		);
		assertCleanRun("e2e-compact", compactRes);

		const files = readdirSync(sessionDir).filter((f) => f.endsWith(".jsonl"));
		if (files.length === 0) {
			console.error("[smoke] 2/2 FAILED: no session JSONL created in", sessionDir);
			process.exit(1);
		}
		const lines = readFileSync(join(sessionDir, files[0]), "utf8")
			.split(/\r?\n/)
			.filter(Boolean)
			.map((line) => JSON.parse(line));

		const compaction = lines.find(
			(e) => e.type === "compaction" && e.details?.source === "pi-codex-compact",
		);
		const windowEntry = lines.find(
			(e) => e.type === "custom" && e.customType === "codex-compact-window",
		);

		if (!compaction) {
			console.error("[smoke] 2/2 FAILED: no pi-codex-compact compaction entry found in session JSONL");
			console.error("Entry types:", lines.map((l) => l.type));
			process.exit(1);
		}
		if (!windowEntry) {
			console.error("[smoke] 2/2 FAILED: no codex-compact-window custom entry found in session JSONL");
			process.exit(1);
		}
		if (!String(compaction.summary || "").includes("<retained-user-goals>")) {
			console.error("[smoke] 2/2 FAILED: compaction summary missing <retained-user-goals>");
			console.error(compaction.summary);
			process.exit(1);
		}
		console.log(
			`[smoke] 2/2 PASSED: real compaction persisted (strategy=${compaction.details.strategy}, window=${windowEntry.data?.windowNumber}, goals=${compaction.details.retainedUserGoalCount}).`,
		);
	} finally {
		rmSync(sessionDir, { recursive: true, force: true });
	}
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});

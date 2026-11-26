#!/usr/bin/env node
/**
 * Standardized Pi sub-worker dispatcher for pi-codex-compact.
 *
 * Usage:
 *   node scripts/dispatch-worker.mjs --worker <neon|hydrogen|hydrogen-agy|flash> [--thinking <medium|high>] --task-file <path> [--name <label>] [--timeout <sec>]
 *   node scripts/dispatch-worker.mjs --worker <neon|hydrogen|hydrogen-agy|flash> --prompt "<text>" [--name <label>]
 */

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const WORKER_PRESETS = {
	neon: {
		provider: "magpie",
		model: "google/models/gemini-4-neon",
		defaultThinking: "high",
	},
	hydrogen: {
		provider: "magpie",
		model: "google/models/gemini-4-hydrogen",
		defaultThinking: "high",
	},
	"hydrogen-agy": {
		provider: "magpie",
		model: "agy-cli/gemini-4-hydrogen",
		defaultThinking: "high",
	},
	flash: {
		provider: "magpie",
		model: "opencode-go/deepseek-v4.1-flash",
		defaultThinking: "high",
	},
};

function parseArgs(argv) {
	const args = {
		worker: "",
		thinking: "",
		taskFile: "",
		prompt: "",
		name: "worker",
		timeoutSec: 420,
		tools: "read,write,edit,bash,grep,find,ls",
	};
	for (let i = 0; i < argv.length; i++) {
		const key = argv[i];
		const val = argv[i + 1];
		switch (key) {
			case "--worker":
				args.worker = val ?? "";
				i++;
				break;
			case "--thinking":
				args.thinking = val ?? "";
				i++;
				break;
			case "--task-file":
				args.taskFile = val ?? "";
				i++;
				break;
			case "--prompt":
				args.prompt = val ?? "";
				i++;
				break;
			case "--name":
				args.name = val ?? "worker";
				i++;
				break;
			case "--timeout":
				args.timeoutSec = Number(val ?? "420") || 420;
				i++;
				break;
			case "--tools":
				args.tools = val ?? args.tools;
				i++;
				break;
			default:
				throw new Error(`Unknown argument: ${key}`);
		}
	}
	return args;
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const preset = WORKER_PRESETS[args.worker];
	if (!preset) {
		console.error(`Invalid --worker "${args.worker}". Expected one of: ${Object.keys(WORKER_PRESETS).join(", ")}`);
		process.exit(2);
	}
	const thinking = args.thinking || preset.defaultThinking;
	const promptText = args.taskFile ? readFileSync(resolve(args.taskFile), "utf8") : args.prompt;
	if (!promptText.trim()) {
		console.error("Either --task-file or --prompt must be provided and non-empty.");
		process.exit(2);
	}

	const logDir = resolve(".worker-logs");
	mkdirSync(logDir, { recursive: true });
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const logPath = resolve(logDir, `${args.name}-${args.worker}-${stamp}.log`);

	const piArgs = [
		"-p",
		"--no-session",
		"--no-extensions",
		"--no-skills",
		"--no-prompt-templates",
		"--no-mcp",
		"--no-themes",
		"--provider",
		preset.provider,
		"--model",
		preset.model,
		"--thinking",
		thinking,
		"--tools",
		args.tools,
	];

	const startedAt = Date.now();
	console.log(`[dispatch] name=${args.name} worker=${args.worker} model=${preset.provider}/${preset.model}:${thinking}`);
	console.log(`[dispatch] log=${logPath}`);

	const child = spawn("pi", piArgs, {
		cwd: process.cwd(),
		stdio: ["pipe", "pipe", "pipe"],
	});

	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => {
		const text = chunk.toString();
		stdout += text;
	});
	child.stderr.on("data", (chunk) => {
		const text = chunk.toString();
		stderr += text;
	});

	const timer = setTimeout(() => {
		stderr += `\n[dispatch] Timed out after ${args.timeoutSec}s, terminating worker.\n`;
		child.kill("SIGTERM");
		setTimeout(() => child.kill("SIGKILL"), 5000).unref();
	}, args.timeoutSec * 1000);

	child.stdin.write(promptText);
	child.stdin.end();

	const exitCode = await new Promise((resolveExit) => {
		child.on("close", (code) => resolveExit(code ?? 1));
		child.on("error", (err) => {
			stderr += `\n[dispatch] Spawn error: ${err.message}\n`;
			resolveExit(1);
		});
	});

	clearTimeout(timer);
	const durationSec = ((Date.now() - startedAt) / 1000).toFixed(1);
	const fullLog = [
		`# Worker Run: ${args.name}`,
		`worker: ${args.worker} (${preset.provider}/${preset.model}:${thinking})`,
		`exitCode: ${exitCode}`,
		`durationSec: ${durationSec}`,
		"",
		"## STDOUT",
		stdout,
		"",
		"## STDERR",
		stderr,
	].join("\n");
	writeFileSync(logPath, fullLog, "utf8");

	console.log(`[dispatch] finished name=${args.name} exit=${exitCode} duration=${durationSec}s`);
	if (stdout.trim()) {
		const tail = stdout.trim().slice(-3000);
		console.log("--- WORKER OUTPUT (tail) ---");
		console.log(tail);
	}
	if (stderr.trim()) {
		console.error("--- WORKER STDERR (tail) ---");
		console.error(stderr.trim().slice(-1500));
	}
	process.exit(exitCode);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});

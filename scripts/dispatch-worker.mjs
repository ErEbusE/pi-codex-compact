#!/usr/bin/env node
/**
 * Model-agnostic Pi sub-worker dispatcher for pi-codex-compact.
 *
 * Usage:
 *   node scripts/dispatch-worker.mjs [--provider <provider>] [--model <id-or-pattern>] [--thinking <level>] --task-file <path> [--name <label>] [--timeout <sec>] [--tools <list>]
 *   node scripts/dispatch-worker.mjs [--model <id-or-pattern>] --prompt "<text>" [--name <label>]
 *   node scripts/dispatch-worker.mjs --presets-file <path> --worker <presetName> --task-file <path> [--name <label>]
 *
 * Defaults & Environment Overrides:
 *   - PI_WORKER_PROVIDER, PI_WORKER_MODEL, PI_WORKER_THINKING
 *   - PI_WORKER_PRESETS_FILE (optional JSON map: { "<name>": { "provider"?: "...", "model": "...", "defaultThinking"?: "..." } })
 *   - When neither --model nor --worker is provided, falls back to the current Pi CLI default model.
 */

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

function parseArgs(argv) {
	const args = {
		worker: "",
		presetsFile: process.env.PI_WORKER_PRESETS_FILE ?? "",
		provider: process.env.PI_WORKER_PROVIDER ?? "",
		model: process.env.PI_WORKER_MODEL ?? "",
		thinking: process.env.PI_WORKER_THINKING ?? "",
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
			case "--presets-file":
				args.presetsFile = val ?? "";
				i++;
				break;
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

function loadPreset(presetsFile, workerName) {
	if (!presetsFile) {
		throw new Error(
			`--worker "${workerName}" requires --presets-file <path> or PI_WORKER_PRESETS_FILE (or pass --model directly).`,
		);
	}
	const raw = JSON.parse(readFileSync(resolve(presetsFile), "utf8"));
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error(`Invalid presets file "${presetsFile}": expected a JSON object.`);
	}
	const preset = raw[workerName];
	if (!preset || typeof preset !== "object") {
		const available = Object.keys(raw);
		throw new Error(
			`Unknown --worker "${workerName}" in "${presetsFile}".${available.length ? ` Available: ${available.join(", ")}` : ""}`,
		);
	}
	return preset;
}

function sanitizeLabel(value) {
	const cleaned = String(value || "default")
		.replace(/[^a-zA-Z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return cleaned.slice(0, 48) || "default";
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	let provider = args.provider;
	let model = args.model;
	let thinking = args.thinking;

	if (args.worker) {
		const preset = loadPreset(args.presetsFile, args.worker);
		provider = provider || preset.provider || "";
		model = model || preset.model || "";
		thinking = thinking || preset.defaultThinking || preset.thinking || "";
	}

	if (provider && !model) {
		console.error("--provider requires --model (or a preset defining model).");
		process.exit(2);
	}

	const promptText = args.taskFile ? readFileSync(resolve(args.taskFile), "utf8") : args.prompt;
	if (!promptText.trim()) {
		console.error("Either --task-file or --prompt must be provided and non-empty.");
		process.exit(2);
	}

	const workerLabel = args.worker || model || "default";
	const modelDesc = model
		? `${provider ? `${provider}/` : ""}${model}${thinking ? `:${thinking}` : ""}`
		: `<pi default>${thinking ? `:${thinking}` : ""}`;

	const logDir = resolve(".worker-logs");
	mkdirSync(logDir, { recursive: true });
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const logPath = resolve(logDir, `${sanitizeLabel(args.name)}-${sanitizeLabel(workerLabel)}-${stamp}.log`);

	const piArgs = [
		"-p",
		"--no-session",
		"--no-extensions",
		"--no-skills",
		"--no-prompt-templates",
		"--no-mcp",
		"--no-themes",
	];
	if (provider) {
		piArgs.push("--provider", provider);
	}
	if (model) {
		piArgs.push("--model", model);
	}
	if (thinking) {
		piArgs.push("--thinking", thinking);
	}
	piArgs.push("--tools", args.tools);

	const startedAt = Date.now();
	console.log(`[dispatch] name=${args.name} worker=${workerLabel} model=${modelDesc}`);
	console.log(`[dispatch] log=${logPath}`);

	const child = spawn("pi", piArgs, {
		cwd: process.cwd(),
		stdio: ["pipe", "pipe", "pipe"],
	});

	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => {
		stdout += chunk.toString();
	});
	child.stderr.on("data", (chunk) => {
		stderr += chunk.toString();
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
		`worker: ${workerLabel} (${modelDesc})`,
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

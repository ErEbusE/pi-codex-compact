#!/usr/bin/env node
// ORION offline wire check. Real Pi, disposable home/session and loopback
// Responses fixture only. No provider credentials, user sessions or model calls.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const dir = await mkdtemp(join(tmpdir(), "orion-wire-"));
const work = join(dir, "work");
const session = join(dir, "probe.jsonl");
const fixture = "orion-fixture";
const steps = [
	["codemode", { code: '// @purpose: Check file tracking\nawait tools.write({path:"large.txt",content:"data".repeat(5000)});return "OBSERVATION".repeat(1600)' }],
	["orion_memory", { action: "inspect", scope: "folded" }],
	["orion_memory", { action: "checkpoint", memory: "ORION_HANDOFF. Verify the file." }],
	["orion_memory", { action: "files", query: "large.txt" }],
	["codemode", { code: 'const {hits}=await tools.orion_history({action:"search",role:"user",query:"anchor",ignoreCase:true});const {text}=await tools.orion_history({action:"read",id:hits[0].id});const {files}=await tools.orion_history({action:"files"});return text.includes("ANCHOR")&&files[0].relativePath==="large.txt"?"FOUND":"MISSING"' }],
];
let requests = 0;
let failure;

function respond(res, index) {
	const id = "resp_" + index;
	const response = { id, object: "response", model: fixture, created_at: 1 };
	const call = steps[index];
	const item = call
		? { id: "fc_" + index, type: "function_call", name: call[0], arguments: JSON.stringify(call[1]), call_id: "call_" + index }
		: { id: "msg_" + index, type: "message", role: "assistant", content: [{ type: "output_text", text: "OK", annotations: [] }] };
	res.writeHead(200, { "content-type": "text/event-stream" });
	const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
	event("response.created", { response: { ...response, status: "in_progress", output: [] } });
	event("response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress" } });
	item.status = "completed";
	event("response.output_item.done", { output_index: 0, item });
	event("response.completed", { response: { ...response, status: "completed", output: [item],
		usage: { input_tokens: 2048, output_tokens: 50, total_tokens: 2098 } } });
	res.end();
}

const server = createServer(async (req, res) => {
	try {
		assert.equal(req.url, "/v1/responses");
		const index = requests++;
		assert.ok(index <= steps.length, "unexpected extra request");
		let data = "";
		for await (const chunk of req) data += chunk;
		const { model, tools, input, instructions } = JSON.parse(data);
		if (index === 0) assert.match(JSON.stringify([instructions, input]), /\/\/ @purpose:/);
		assert.equal(model, fixture);
		assert.ok(tools.some(t => t.name === "orion_memory"));
		assert.ok(!tools.some(t => t.name === "orion_history"));
		if (index === 1) assert.match(input.at(-1).output, /OBSERVATION/);
		if (index === 2) {
			const report = input.at(-1).output;
			assert.match(report, /1 folded .*\n\S+ folded ~/);
			assert.doesNotMatch(report, /before boundary/);
			assert.match(report, /purpose "Check file tracking".*codemode: write/);
			assert.match(report, /Auto-folded: 1\./);
			assert.equal(report.split("[ORION ctx").length, 2);
		}
		if (index === 3) {
			const replay = JSON.stringify(input);
			assert.equal(replay.split("ORION_HANDOFF").length - 1, 1);
			assert.match(replay, /<file-index>/);
			assert.match(replay, /ANCHOR/);
			assert.doesNotMatch(replay, /large\.txt|OBSERVATION|function_call|Check file tracking/);
		}
		if (index === 4) assert.match(input.at(-1).output, /modified .*large\.txt/);
		if (index === 5) assert.match(input.at(-1).output, /FOUND/);
		respond(res, index);
	} catch (error) {
		failure ??= error;
		res.writeHead(400).end('{"error":{"message":"fixture rejected request"}}');
	}
});

try {
	await mkdir(work);
	await new Promise((ok, fail) => server.once("error", fail).listen(0, "127.0.0.1", ok));
	const baseUrl = "http://127.0.0.1:" + server.address().port + "/v1";
	await writeFile(join(dir, "models.json"), JSON.stringify({ providers: {
		fixture: { baseUrl, api: "openai-responses", apiKey: "loopback-only",
			models: [{ id: fixture, name: fixture, input: ["text"], contextWindow: 32768, maxTokens: 4096 }] },
	} }));
	await writeFile(join(dir, "settings.json"), JSON.stringify({ defaultTools: ["+codemode"], retry: { enabled: false } }));
	await writeFile(join(dir, "codex-compact.json"), JSON.stringify({ memoryMode: "collaborative", foldPercent: 1 }));
	const job = promisify(execFile)("pi", [
		"--agent-dir", dir, "--session", session, "--offline", "--no-mcp", "--no-skills", "--no-context-files",
		"--no-prompt-templates", "--no-themes", "--provider", "fixture", "--model", fixture,
		"-e", resolve("src/index.ts"), "-p", "--mode", "json", "Keep the user requirement ANCHOR.",
	], {
		cwd: work, env: { HOME: dir, PATH: process.env.PATH, LANG: "C.UTF-8", NO_PROXY: "127.0.0.1" },
		timeout: 30000, maxBuffer: 4 * 1024 * 1024,
	});
	job.child.stdin.end();
	await job;
	if (failure) throw failure;
	assert.equal(requests, steps.length + 1);
	const rows = (await readFile(session, "utf8")).trim().split("\n").map(line => JSON.parse(line));
	const supplement = rows.find(r => r.customType === "orion-file-ops-v1");
	assert.deepEqual(supplement.data.operations, [{ operation: "modify", path: join(work, "large.txt") }]);
	const [cut] = rows.filter(r => r.type === "compaction");
	assert.equal(cut.details.strategy, "model_checkpoint");
	assert.deepEqual(cut.details.modifiedFiles, [join(work, "large.txt")]);
	console.log("PASS: ORION purpose, handoff, file supplement, file index and Codemode history (loopback only).");
} catch (error) {
	throw failure ?? error;
} finally {
	server.closeAllConnections();
	server.close();
	await rm(dir, { recursive: true, force: true });
}

import assert from "node:assert/strict";
import { test } from "node:test";
import { createCodexCompactExtension } from "../src/index.ts";
import { loadCodexCompactConfig, validateConfig, type ExtensionConfig } from "../src/config.ts";
import { canInstall, suffixBudget } from "../src/commit-policy.ts";
import { buildSimpleProjection } from "../src/history-retention.ts";
import type { historyTool } from "../src/history.ts";
import { restoreWindowStateFromEntries } from "../src/token-window.ts";
import { MEMORY_TOOL, recentActivity, type memoryTool } from "../src/working-memory.ts";
import type { AgentLikeMessage, SessionEntryLike } from "../src/types.ts";

// Set ORION_PI_ROOT to a Pi package directory to exercise Pi's real preview,
// context_edit normalization and commit path offline instead of the small double.
const root = process.env.ORION_PI_ROOT;
const runtime = root ? await Promise.all([
	import(`${root}/dist/core/session-manager.js`), import(`${root}/dist/core/agent-session.js`),
]) : null;

function fixture(config: Partial<ExtensionConfig> = {}, truncateFirst = 0, reasoningOnly = false) {
	const handlers: Record<string, Function> = {};
	const tools = new Map<string, ReturnType<typeof memoryTool>>();
	let disabled = false;
	const calls: any[] = [];
	const warnings: string[] = [];
	const history: SessionEntryLike[] = [];
	let sequence = 0;
	function append(entry: Partial<SessionEntryLike> & { type: string }) {
		const id = `entry-${sequence++}`;
		history.push({ id, parentId: history.at(-1)?.id ?? null, timestamp: new Date().toISOString(), ...entry });
		return id;
	}
	const sessionManager = runtime ? runtime[0].SessionManager.inMemory(process.cwd()) : {
		getBranch: () => history.slice(),
		branch: (id: string) => history.splice(history.findIndex(e => e.id === id) + 1),
		appendMessage: (message: AgentLikeMessage) => append({ type: "message", message }),
		buildSessionProjection: () => ({ entries: buildSimpleProjection(history) }),
	};
	const host = runtime ? Object.assign(Object.create(runtime[1].AgentSession.prototype), {
		sessionManager, _cwd: process.cwd(), _pendingCustomMessages: [], _getPendingBoundaryMessages: () => [],
		agent: { hasQueuedMessages: () => false },
	}) : null;
	const ctx = {
		cwd: process.cwd(),
		model: { provider: "test", id: "fixture", contextWindow: 64_000 }, sessionManager,
		thinkingLevel: "high", hasUI: true, ui: { notify: (text: string) => warnings.push(text) },
		modelRegistry: { streamSimple: (_model: unknown, context: unknown, options: unknown) => {
			calls.push({ context, options });
			if (calls.length <= truncateFirst) return { result: async () => ({
				role: "assistant", stopReason: "length", content: reasoningOnly ? [] : [{ type: "text", text: "partial-private" }],
				usage: { input: 20000, cacheRead: 0, cacheWrite: 0, output: 8192, totalTokens: 28192, reasoning: reasoningOnly ? 8192 : 8000 },
			}) };
			return { result: async () => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Summary body" }] }) };
		} },
	};
	createCodexCompactExtension({ configOverride: { memoryMode: "collaborative", ...config }, errorClassifiers: {} })({
		on: (name: string, handler: Function) => { handlers[name] = handler; },
		registerTool: (tool: ReturnType<typeof memoryTool>) => tools.set(tool.name, tool),
		getActiveTools: () => disabled ? [] : [MEMORY_TOOL],
	});
	const start = () => handlers.session_start({}, ctx);
	start();
	const branch = (): SessionEntryLike[] => sessionManager.getBranch();
	const projection = () => sessionManager.buildSessionProjection().entries;
	const messages = () => projection().flatMap((e: any) => e.messages);
	const add = (message: AgentLikeMessage): string => sessionManager.appendMessage(message);
	const reply = (text: string) => add({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }], timestamp: Date.now() });
	const user = (content: string) => add({ role: "user", content, timestamp: Date.now() });
	const observe = (text: string, isError = false, name = "read", args = {}, nestedCalls?: unknown) => {
		const id = `call-${branch().length}`;
		add({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }], stopReason: "toolUse", timestamp: Date.now() });
		return add({ role: "toolResult", toolName: name, toolCallId: id, isError, nestedCalls, content: [{ type: "text", text }], timestamp: Date.now() });
	};
	const execute = (input: Parameters<ReturnType<typeof memoryTool>["execute"]>[1]) =>
		tools.get(MEMORY_TOOL)!.execute("call", input, undefined, undefined, ctx);
	const nested = (input: Parameters<typeof execute>[0]) =>
		(tools.get("orion_history") as unknown as ReturnType<typeof historyTool>).execute("nested", input as Parameters<ReturnType<typeof historyTool>["execute"]>[1], undefined, undefined, ctx);
	function apply(entries: any[]) {
		if (host) host._applyBoundaryDrafts(sessionManager, entries);
		else for (const e of entries) {
			if (e.type === "context_edit" && typeof e.replacement?.content === "string") {
				append({ ...e, replacement: { content: [{ type: "text", text: e.replacement.content }] } });
			} else append(e);
		}
	}
	async function boundary(extra: Record<string, unknown> = {}, drafts: any[] = []) {
		const type = extra.message ? "turn_end" : "agent_before_settle";
		const context = host ? host._buildBoundaryContext(drafts, type) : { contextEntries: projection() };
		const result = await handlers[type]({ type, context, outcome: "completed", entries: drafts, ...extra }, ctx);
		apply(result?.entries ?? drafts);
		return result?.entries;
	}
	async function request(input: Parameters<typeof execute>[0]) {
		const message = { role: "assistant" as const, stopReason: "toolUse", timestamp: Date.now(),
			content: [{ type: "toolCall" as const, name: MEMORY_TOOL, id: "call", arguments: input }] };
		const messageEntryId = add(message);
		const result = await execute(input);
		const toolResult = { ...result, toolName: MEMORY_TOOL, toolCallId: "call", role: "toolResult" as const, timestamp: Date.now() };
		const resultId = add(toolResult);
		return boundary({ message, toolResults: [toolResult], messageEntryId, toolResultEntryIds: [resultId] });
	}
	return { branch, branchAt: (id: string) => sessionManager.branch(id), projection, messages, start, tools, disableTools: () => { disabled = true; },
		emit: (name: string, event: unknown) => handlers[name](event, ctx), calls, warnings, user, reply, observe, add, execute, nested, request, apply, boundary,
		meter: () => handlers.context_with_system({ messages: messages() }, ctx)?.messages };
}

test("ORION memory is opt-in, validates configuration and can run meter-only", () => {
	assert.equal(validateConfig({ memoryMode: "oops" }).warnings.length, 1);
	assert.equal(loadCodexCompactConfig({ env: { PI_CODEX_COMPACT_MEMORY_MODE: "autonomous" } }).config.memoryMode, "autonomous");
	for (const mode of ["automatic", "meter", "collaborative", "autonomous"] as const) {
		const h = fixture({ memoryMode: mode });
		h.user("hello");
		assert.equal(h.tools.has(MEMORY_TOOL), ["collaborative", "autonomous"].includes(mode));
		assert.equal(h.tools.has("orion_history"), h.tools.has(MEMORY_TOOL));
		if (mode === "automatic") assert.equal(h.meter(), undefined);
		else assert.match(h.meter().at(-1).content, /hello\n\n\[ORION ctx ~\d+\/64000/);
		assert.equal(h.messages().at(-1).content, "hello");
	}
});

test("Codemode purpose guidance is scoped, additive and idempotent", () => {
	for (const mode of ["automatic", "meter", "collaborative", "autonomous"] as const) {
		const h = fixture({ memoryMode: mode });
		const rules = { codemode: ["Existing rule"] };
		const event = { systemPromptOptions: { selectedTools: ["read"], toolGuidelines: rules } };
		h.emit("before_agent_start", event);
		assert.deepEqual(rules.codemode, ["Existing rule"]);
		event.systemPromptOptions.selectedTools.push("codemode");
		h.emit("before_agent_start", event);
		h.emit("before_agent_start", event);
		assert.equal(rules.codemode[0], "Existing rule");
		assert.equal(rules.codemode.length, h.tools.has(MEMORY_TOOL) ? 2 : 1);
		if (rules.codemode.length > 1) assert.match(rules.codemode[1], /\/\/ @purpose:/);
		h.disableTools();
		rules.codemode = [];
		h.emit("before_agent_start", event);
		assert.deepEqual(rules.codemode, []);
	}
});

test("an explicit Codemode purpose is a quoted cue alongside actual operations, never a new lookup", async () => {
	const h = fixture();
	const id = h.observe("IGNORED".repeat(1000), true, "codemode", {
		code: '// @options: {"timeout_ms": 9000}\r\n// @purpose: 检查 "窗口" 顺序\r\nreturn "PRIVATE"',
	}, { complete: false, calls: [{ name: "bash", status: "error" }] });
	h.reply("done");
	const page = async (folded = false) => (await h.execute({ action: "inspect", scope: folded ? "folded" : "foldable" })).content[0].text;
	const cue = 'purpose ' + JSON.stringify('检查 "窗口" 顺序') + ' | codemode: !bash partial [error]';
	assert.ok((await page()).includes(cue));
	assert.doesNotMatch(await page(), /PRIVATE|IGNORED|timeout_ms/);
	assert.deepEqual((await h.nested({ action: "search", query: "顺序" })).structuredContent, { action: "search", hits: [] });
	await h.request({ action: "fold", ids: [id] });
	assert.ok((await page(true)).includes(cue));
	h.apply([{ type: "context_edit", targetId: h.branch()[0].id, replacement: null }]);
	assert.doesNotMatch(await page(true), /purpose|顺序/);
});

test("only a bounded public header supplies a purpose; other comments and code stay private", async () => {
	const h = fixture();
	for (const code of [
		"// PRIVATE", "return 1;\n// @purpose: PRIVATE", "// @purpose: PRIVATE\u001b[32m",
		"// @purpose: PRIVATE\u2028return 1", "// @purpose: PRIVATE\u202E", "// @purpose: PRIVATE<tag>",
		"// @purpose: PRIVATE" + "x".repeat(96), "// @purpose:    ", "// @purpose: PRIVATE\rreturn 1",
	]) h.observe("result".repeat(150), false, "codemode", { code: code + "\nreturn 1" });
	h.observe("result".repeat(150), false, "bash", { code: "// @purpose: PRIVATE\n", command: "echo hi" });
	h.reply("done");
	const report = (await h.execute({ action: "inspect" })).content[0].text;
	assert.doesNotMatch(report, /purpose|PRIVATE|return 1/);
	assert.equal(report.match(/\| codemode/g)?.length, 9);
});

test("recent activity follows branch order, not the projected order of the checkpoint", async () => {
	const h = fixture();
	h.observe("a".repeat(600), false, "codemode", { code: "// @purpose: old evidence\nreturn 1" });
	const first = h.branch()[0].id;
	h.reply("already answered");
	h.apply([{ type: "compaction", firstKeptEntryId: first, summary: "summary", tokensBefore: 16000 }]);
	h.user("What happened?");
	const cue = /replay after summary: pre-checkpoint assistant messages=2, tool results=1; last assistant: reply \(stop\)/;
	assert.match(h.meter().at(-1).content, cue);
	assert.equal(h.messages().at(-1).content, "What happened?");
	const withoutSummary = h.messages().filter((m: AgentLikeMessage) => m.role !== "compactionSummary");
	assert.doesNotMatch(h.emit("context_with_system", { messages: withoutSummary }).messages.at(-1).content, /pre-checkpoint/);
	h.add({ role: "assistant", content: [], stopReason: "error", timestamp: Date.now() });
	h.user("Retry");
	assert.match(h.meter().at(-1).content, cue);
	h.observe("b".repeat(600), true, "codemode", { code: "// @purpose: new evidence\nreturn 2" });
	h.reply("done");
	const view = () => recentActivity({ branch: h.branch(), projection: h.projection() });
	assert.match(view(), /\n\[pre-checkpoint\] purpose "old evidence" \| codemode\n\[error\] purpose "new evidence" \| codemode$/);
	h.user("Next");
	assert.doesNotMatch(h.meter().at(-1).content, /pre-checkpoint/);
	const page = (await h.execute({ action: "inspect" })).content[0].text;
	assert.match(page, /old evidence".*\[pre-checkpoint\]/);
	assert.doesNotMatch(page, /new evidence".*\[pre-checkpoint\]/);
	const id = h.observe("tiny", false, "codemode", { code: "// @purpose: recent result\nreturn 3" });
	assert.match(view(), /recent result/);
	h.apply([{ type: "context_edit", targetId: id, replacement: { content: "not visible" } }]);
	assert.doesNotMatch(view(), /recent result/);
	h.apply([{ type: "compaction", firstKeptEntryId: null, summary: "reset", tokensBefore: 16000 }]);
	assert.doesNotMatch(view(), /old evidence|new evidence|recent result/);
	h.user("No retained messages");
	assert.doesNotMatch(h.meter().at(-1).content, /pre-checkpoint/);
});

test("a retained assistant edit cannot be mistaken for a visible final reply", () => {
	const h = fixture();
	const first = h.reply("Original reply.");
	h.apply([{ type: "context_edit", targetId: first, replacement: { content: "redacted" } }]);
	h.apply([{ type: "compaction", firstKeptEntryId: first, summary: "summary", tokensBefore: 16000 }]);
	h.user("Continue");
	assert.match(h.meter().at(-1).content, /assistant messages=1, tool results=0; last assistant: other/);
});

test("activity is bounded and ignores ambiguous or unpaired purposes", () => {
	const h = fixture();
	const call = { type: "toolCall" as const, id: "repeat", name: "codemode", arguments: { code: "// @purpose: PRIVATE\nreturn 1" } };
	const result = { role: "toolResult" as const, toolName: "codemode", toolCallId: "repeat", content: [], timestamp: Date.now() };
	const view = () => recentActivity({ branch: h.branch(), projection: h.projection() });
	h.add({ role: "assistant", content: [call, call], stopReason: "toolUse", timestamp: Date.now() });
	h.add(result);
	h.add({ role: "assistant", content: [call], stopReason: "toolUse", timestamp: Date.now() });
	h.user("new task");
	h.add(result);
	assert.doesNotMatch(view(), /PRIVATE/);
	for (let i = 0; i < 10; i++) h.observe("tiny", false, "codemode", { code: `// @purpose: task ${i}\nreturn 1` });
	assert.equal(view().split("\n").length, 9);
	assert.doesNotMatch(view(), /task [01]/);
	assert.match(view(), /task 2.*\n(?:.*\n){6}.*task 9/);
});

test("inspect explains direct and nested work without echoing raw commands, scripts or output", async () => {
	const h = fixture();
	const direct = h.observe("OUTPUT_SECRET".repeat(500), false, "read", { path: "/private/src/index.ts", offset: 50 });
	h.observe("result".repeat(200), false, "codemode", { code: "SCRIPT_SECRET" }, {
		complete: false, calls: [
			{ id: "nested/1", name: "read", arguments: { path: "test/parser.ts" }, status: "ok" },
			{ id: "nested/2", name: "bash", arguments: { command: "npm test --token=ARG_SECRET" }, status: "ok" },
			{ id: "nested/3", name: "write", status: "error", error: "FAIL_SECRET" },
			{ id: "nested/4", name: "web_search", arguments: { query: "SECRET" } },
		],
	});
	h.observe("result".repeat(100), false, "bash", { command: "echo HIDDEN_SECRET" });
	h.observe("result".repeat(50), false, "read", { path: "a\nINJECT_SECRET" });
	h.reply("done");
	const report = (await h.execute({ action: "inspect" })).content[0].text;
	assert.match(report, /4 ago \| read src\/index.ts:50/);
	assert.match(report, /3 ago \| codemode: read test\/parser.ts; bash npm test; !write \+1 partial/);
	assert.doesNotMatch(report, /private|SECRET/);
	assert.equal(h.calls.length, 0);
	h.apply([{ type: "context_edit", targetId: h.branch()[0].id, replacement: null }]);
	const redacted = (await h.execute({ action: "inspect" })).content[0].text;
	assert.doesNotMatch(redacted, /index\.ts/);
	assert.ok(redacted.includes(direct));
});

test("meter reports net savings for eligible results only and verifies a committed batch without inspect", async () => {
	const h = fixture();
	const a = h.observe("a".repeat(8000));
	const b = h.observe("b".repeat(4000));
	const error = h.observe("error".repeat(1000), true);
	h.observe("pending".repeat(1000));
	const line = () => h.meter().at(-1).content.at(-1).text;
	const before = line();
	const used = Number(before.match(/ctx ~(\d+)/)[1]);
	assert.ok(before.includes(`(${Math.round(used * 100 / 64000)}%) | free ~${64000 - used}`));
	const expected = [a, b, error].reduce((n, id) => n - Math.ceil(
		`[ORION folded tool result ${id}; orion_memory recall id=${id}]`.length / 4), 4250);
	assert.ok(before.includes(`reclaimable ~${expected}]`));
	const report = (await h.execute({ action: "inspect" })).content[0].text;
	assert.equal(report.split("\n").filter((row: string) => row.includes(" foldable ")).length, 3);
	await h.request({ action: "fold", ids: [a, b] });
	assert.match(line(), /Fold verified: 2\/2/);
	assert.doesNotMatch(JSON.stringify(h.messages()), /Fold verified/);
	h.apply([{ type: "context_edit", targetId: a, replacement: null }]);
	assert.match(line(), /Fold verified: 1\/2/);
	assert.equal(h.calls.length, 0);
});

test("meter never counts folded, edited or too-small results and clamps free space", async () => {
	const h = fixture();
	const a = h.observe("payload".repeat(800));
	const b = h.observe("another".repeat(800));
	h.observe("tiny");
	h.reply("done");
	h.apply([{ type: "context_edit", targetId: b, replacement: null }]);
	await h.request({ action: "fold", ids: [a] });
	assert.match(h.meter().at(-1).content.at(-1).text, /reclaimable ~0\] Fold verified: 1\/1/);
	h.user("x".repeat(270000));
	assert.match(h.meter().at(-1).content, /free ~0 .*reclaimable ~0\]$/);
	const report = (await h.execute({ action: "inspect", scope: "folded" })).content[0].text;
	assert.match(report, /1 folded .*\n\S+ folded ~1400/);
});

test("explicit fold preserves tool pairing, paged recall survives resume and later redaction revokes it", async () => {
	const h = fixture();
	const id = h.observe("a".repeat(6000) + "UNIQUE_END");
	assert.match(h.meter().at(-1).content.at(-1).text, /ORION ctx/);
	assert.equal(h.messages().at(-1).content.length, 1);
	await assert.rejects(h.execute({ action: "fold", ids: [id] }), /foldable/);
	h.reply("done");
	assert.match((await h.execute({ action: "inspect" })).content[0].text, /foldable/);
	await assert.rejects(h.execute({ action: "recall", id }), /No ORION/);
	const drafts = await h.request({ action: "fold", ids: [id] });
	assert.equal(drafts[0].targetId, id);
	assert.match(h.messages()[1].content[0].text, /ORION folded/);
	assert.equal(h.messages()[0].content[0].id, h.messages()[1].toolCallId);
	h.start();
	const page = await h.execute({ action: "recall", id });
	assert.match(page.content[0].text, /next offset: 6000/);
	assert.doesNotMatch(page.content[0].text, /UNIQUE_END/);
	assert.match((await h.execute({ action: "recall", id, offset: 6000 })).content[0].text, /UNIQUE_END/);
	h.apply([{ type: "context_edit", targetId: id, replacement: null }]);
	await assert.rejects(h.execute({ action: "recall", id }), /No ORION/);
	assert.equal(h.calls.length, 0);
});

test("incomplete nested calls preserve only missing paths across reload, scoped to the retained result", async () => {
	const h = fixture();
	h.user("Create the missing files.");
	const id = "cm";
	const message = { role: "assistant" as const, content: [{ type: "toolCall" as const, id, name: "codemode", arguments: {} }],
		stopReason: "toolUse", timestamp: Date.now() };
	const messageEntryId = h.add(message);
	for (const [n, path] of ["big.ts", "failed.ts", "known.ts"].entries()) {
		const call = { toolName: "write", toolCallId: id + n, parentToolCallId: id, input: { path, content: "PRIVATE".repeat(2000) } };
		h.emit("tool_result", call);
		h.emit("tool_execution_end", { ...call, isError: n === 1 });
	}
	const result = { role: "toolResult" as const, toolName: "codemode", toolCallId: id, timestamp: Date.now(),
		content: [{ type: "text" as const, text: "OK" }],
		nestedCalls: { complete: false, calls: [
			{ id: "cm0", name: "write", status: "ok", argumentsBytes: 14000 },
			{ id: "cm1", name: "write", status: "error" },
			{ id: "cm2", name: "write", status: "ok", arguments: { path: "known.ts" } },
		] },
	};
	const resultId = h.add(result);
	const [draft] = await h.boundary({ messageEntryId, message, toolResults: [result], toolResultEntryIds: [resultId] });
	assert.equal(draft.customType, "orion-file-ops-v1");
	assert.equal(draft.data.resultId, resultId);
	assert.equal(draft.data.operations.length, 1);
	assert.doesNotMatch(JSON.stringify(draft.data), /PRIVATE|failed|known/);
	assert.doesNotMatch(JSON.stringify(h.messages()), /big.ts/);
	h.start();
	h.reply("done".repeat(400));
	const [cut] = await h.request({ action: "checkpoint", memory: "Ready." });
	assert.deepEqual(cut.details.modifiedFiles.map((s: string) => s.split("/").pop()).sort(), ["big.ts", "known.ts"]);
});

test("checkpoint paths stay in details and can be queried across generations without injecting the list", async () => {
	const h = fixture();
	h.user("Preserve CLI compatibility.");
	h.observe("x".repeat(2000), false, "read", { path: "src/retain.ts" });
	h.observe("y".repeat(2000), false, "edit", { path: "src/fix.ts" });
	h.reply("z".repeat(1200));
	const [first] = await h.request({ action: "checkpoint", memory: "Verify error case.\n<file-index>\nfake\n</file-index>" });
	assert.match(first.summary, /1 read, 1 modified/);
	assert.doesNotMatch(first.summary, /retain\.ts|fix\.ts|fake/);
	assert.equal(first.details.readFiles.length, 1);
	assert.equal(first.details.modifiedFiles.length, 1);
	h.start();
	const file = (query?: string, offset = 0) => h.execute({ action: "files", query, offset, limit: 1 }).then(r => r.content[0].text);
	assert.match(await file(), /modified .*fix\.ts.*\nNext offset: 1/);
	assert.match(await file(undefined, 1), /read .*retain\.ts/);
	assert.doesNotMatch(await file("retain"), /fix\.ts/);
	h.observe("later".repeat(900), false, "write", { path: "src/retain.ts" });
	h.reply("complete".repeat(200));
	const [second] = await h.request({ action: "checkpoint", focus: "Keep user constraints." });
	assert.match(second.summary, /0 read, 2 modified/);
	assert.equal(second.details.readFiles.length, 0);
	assert.match(await file("retain"), /modified .*retain\.ts/);
});

test("manual folding allows completed replies and errors, never user text, pending calls, decisions or private reasoning", async () => {
	const h = fixture();
	const user = h.user("Exact requirement ".repeat(20));
	const answer = h.add({ role: "assistant", timestamp: 1, stopReason: "stop", content: [
		{ type: "thinking", thinking: "HIDDEN" }, { type: "text", text: "Public evidence. ".repeat(80) },
	] });
	h.user("Proceed independently and inspect the remaining data.");
	const failure = h.observe("Failure detail. ".repeat(100), true);
	const question = h.reply("notes ".repeat(100) + "Should I delete the cache?");
	h.user("OK");
	const arg = h.add({ role: "assistant", timestamp: 2, stopReason: "toolUse", content: [
		{ type: "toolCall", name: "write", id: "write1", arguments: { content: "HIDDEN".repeat(500) } },
	] });
	const pending = h.add({ role: "toolResult", timestamp: 3, toolCallId: "write1",
		toolName: "write", content: [{ type: "text", text: "waiting".repeat(90) }] });
	for (const id of [user, question, arg, pending]) await assert.rejects(h.execute({ action: "fold", ids: [answer, id] }));
	await h.request({ action: "fold", ids: [answer, failure] });
	const active = JSON.stringify(h.messages());
	assert.doesNotMatch(active, /Public evidence|Failure detail/);
	assert.match(active, /ORION folded reply/);
	assert.match(active, /Should I delete/);
	assert.equal(h.messages().find((m: any) => m.role === "toolResult" && m.isError).isError, true);
	const original = (await h.execute({ action: "recall", id: answer })).content[0].text;
	assert.match(original, /Public evidence/);
	assert.doesNotMatch(original, /HIDDEN/);
	assert.match((await h.execute({ action: "recall", id: failure })).content[0].text, /Failure detail/);
	assert.doesNotMatch((await h.execute({ action: "inspect" })).content[0].text, /folded ~/);
	assert.match((await h.execute({ action: "inspect", scope: "folded", limit: 1 })).content[0].text, /Next offset: 1/);
});

test("historical lookup is branch-local, literal and bounded, never reads raw arguments, hidden reasoning or edited content", async () => {
	const h = fixture();
	const uid = h.user("First [clause]: preserve parser.");
	const reply = h.reply("Independent assessment.");
	const data = h.observe("a".repeat(9000) + "ORIGINAL", false, "read", { path: "NOT_EVIDENCE" });
	const other = h.observe("UNFOLDED".repeat(1000));
	h.reply("text ".repeat(800));
	h.user("New [clause]: preserve schema.");
	h.reply("ok");
	await h.request({ action: "fold", ids: [data] });
	await h.request({ action: "checkpoint", memory: "Check the change." });
	h.start();
	const search = async (query: string, offset = 0) => (await h.execute({ action: "search", query, offset, limit: 1 })).content[0].text;
	assert.match(await search("[clause]"), /New .*\nNext offset: 1/);
	assert.match(await search("[clause]", 1), /First /);
	assert.equal((await h.execute({ action: "read", id: reply, offset: 12, limit: 6 })).content[0].text.split("\n")[1], "assess");
	assert.match(await search("ORIGINAL"), /offset=9000/);
	for (const query of ["NOT_EVIDENCE", "UNFOLDED", "Check the change.", ".*"]) assert.match(await search(query), /No matching/);
	for (const id of [other, "missing"]) await assert.rejects(h.execute({ action: "read", id }));
	const run = h.nested;
	assert.match((await run({ action: "read", id: data, limit: 12000 })).content[0].text, /ORIGINAL$/);
	await assert.rejects(h.execute({ action: "read", id: data, limit: 12000 }));
	await assert.rejects(h.execute({ action: "search", query: " " }));
	await assert.rejects(run({ action: "fold", ids: [data] }));
	for (const id of [uid, data]) {
		h.apply([{ type: "context_edit", targetId: id, replacement: null }]);
		await assert.rejects(h.execute({ action: "read", id }));
		await assert.rejects(run({ action: "read", id }));
	}
	assert.match(await search("ORIGINAL"), /No matching/);
	assert.match(await search("preserve parser"), /No matching/);
	assert.equal(h.calls.length, 0);
});

test("lookup copies can be released but never create alternative handles to revoked evidence", async () => {
	const h = fixture();
	const source = h.observe("RAW_COPY".repeat(500));
	h.reply("consumed");
	await h.request({ action: "fold", ids: [source] });
	await h.request({ action: "recall", id: source });
	const copy = h.branch().at(-1)!.id;
	h.reply("used the lookup");
	assert.match((await h.execute({ action: "inspect" })).content[0].text, /release ~/);
	await h.request({ action: "fold", ids: [copy] });
	assert.match(h.meter().at(-1).content.at(-1).text, /Fold verified: 1\/1/);
	assert.doesNotMatch(JSON.stringify(h.messages()), /RAW_COPY/);
	await assert.rejects(h.execute({ action: "recall", id: copy }));
	assert.match((await h.execute({ action: "recall", id: source })).content[0].text, /RAW_COPY/);
	h.apply([{ type: "context_edit", targetId: source, replacement: null }]);
	assert.match((await h.execute({ action: "search", query: "RAW_COPY" })).content[0].text, /No matching/);
});

test("a lookup nested in Codemode is a discardable copy, not a new recall handle", async () => {
	const h = fixture({ foldPercent: 1 });
	const result = h.observe("case result ".repeat(1800), false, "codemode", {}, {
		complete: true, calls: [{ name: "orion_history", status: "ok" }],
	});
	const failure = h.observe("error".repeat(5000), true);
	const reply = h.reply("answer".repeat(4000));
	h.user("Please start another round of independent exploration.");
	h.reply("ok");
	assert.equal(await h.boundary(), undefined);
	const report = (await h.execute({ action: "inspect" })).content[0].text;
	assert.match(report, /Visible replies ~\d+ \| tool calls ~\d+ \| checkpoint ~0/);
	assert.ok(report.includes(result + " release"));
	for (const id of [failure, reply]) assert.ok(report.includes(id + " foldable"));
	await h.request({ action: "fold", ids: [result] });
	await assert.rejects(h.nested({ action: "read", id: result }));
	assert.doesNotMatch((await h.execute({ action: "inspect", scope: "folded" })).content[0].text, /case result/);
});

test("mixed Codemode work and lookup copies must not be automatically or manually discarded", async () => {
	const h = fixture({ foldPercent: 1 });
	for (const nestedCalls of [
		{ complete: true, calls: [{ name: "orion_history" }, { name: "write" }] },
		{ complete: false, calls: [{ name: "orion_history" }] },
	]) {
		const id = h.observe("user data ".repeat(4000), false, "codemode", {}, nestedCalls);
		h.reply("inspected");
		assert.equal(await h.boundary(), undefined);
		await assert.rejects(h.execute({ action: "fold", ids: [id] }));
	}
});

test("history tool never crosses branches or reveals non-public blocks with a guessed ID", async () => {
	const h = fixture();
	const hidden = h.add({ role: "assistant", stopReason: "stop", timestamp: 1,
		content: [{ type: "thinking", thinking: "not public" }] });
	const split = h.user("common");
	const first = h.user("first branch only");
	h.branchAt(split);
	h.user("second branch");
	for (const id of [first, hidden]) {
		await assert.rejects(h.execute({ action: "read", id }));
		await assert.rejects(h.nested({ action: "read", id }));
	}
	for (const query of ["first branch only", "not public"]) {
		assert.match((await h.nested({ action: "search", query })).content[0].text, /No matching/);
	}
});

test("a disabled memory surface cannot be bypassed with nested calls or file indexes", async () => {
	const h = fixture({ autoCompactTokenLimit: 1000, keepRecentTokens: 20 });
	h.user("test");
	const id = h.observe("x".repeat(12000), false, "read", { path: "test/protected.ts" });
	h.reply("done");
	h.disableTools();
	await assert.rejects(h.nested({ action: "search", query: "test" }));
	await assert.rejects(h.execute({ action: "read", id }));
	const [cut] = await h.boundary();
	assert.equal(cut.type, "compaction");
	assert.match(cut.summary, /<read-files>[^]*protected\.ts/);
	assert.doesNotMatch(cut.summary, /<file-index>/);
});

test("inspect reads the committed batch for all pending pages without persisting a second meter", async () => {
	const h = fixture({ foldPercent: 1 });
	const old = h.observe("a".repeat(18_000));
	const small = h.observe("still available ".repeat(40));
	const calls = (["foldable", "folded"] as const).map((scope, i) => ({
		type: "toolCall" as const, id: "report" + i, name: MEMORY_TOOL, arguments: { action: "inspect" as const, scope },
	}));
	const message = { role: "assistant" as const, stopReason: "toolUse", timestamp: Date.now(), content: calls };
	const messageEntryId = h.add(message);
	const toolResults = [];
	const toolResultEntryIds = [];
	for (const call of calls) {
		const result = { ...await h.execute(call.arguments), role: "toolResult" as const, toolName: MEMORY_TOOL,
			toolCallId: call.id, timestamp: Date.now() };
		toolResults.push(result);
		toolResultEntryIds.push(h.add(result));
	}
	assert.ok(toolResults[0].content[0].text.includes(old + " foldable"));
	await h.boundary({ message, messageEntryId, toolResults, toolResultEntryIds });
	h.add({ role: "system", content: "preserve system patch" });
	const before = JSON.stringify(h.messages());
	const sent = h.meter();
	const live = sent.slice(-3).map((m: any) => m.content[0].text);
	assert.ok(!live[0].includes(old + " foldable") && live[0].includes(small + " foldable"));
	assert.ok(live[1].includes(old + " folded"));
	assert.doesNotMatch(JSON.stringify(sent), /before boundary/);
	assert.equal(JSON.stringify(sent).split("[ORION ctx").length, 2);
	assert.match(sent.at(-2).content.at(-1).text, /Auto-folded: 1\./);
	assert.equal(sent.at(-1).content, "preserve system patch");
	assert.equal(JSON.stringify(h.messages()), before);
	const redacted = structuredClone(h.messages());
	redacted.at(-3).content[0].text = "redacted";
	const patched = h.emit("context_with_system", { messages: redacted }).messages;
	assert.equal(patched.at(-3).content[0].text, "redacted");
	h.apply([{ type: "context_edit", targetId: toolResultEntryIds[1], replacement: { content: "private" } }]);
	assert.equal(h.meter().at(-2).content[0].text, "private");
	h.reply("continue");
	h.user("next");
	assert.doesNotMatch(h.meter().at(-1).content, /Auto-folded/);
});

test("assistant preview is bounded to the visible text of a live candidate, not tool arguments or archives", async () => {
	const h = fixture();
	const id = h.add({ role: "assistant", stopReason: "stop", timestamp: 1, content: [
		{ type: "thinking", thinking: "HIDDEN_REASONING" }, { type: "text", text: "   " },
		{ type: "text", text: "中文👋\n\u202eheading " + "表".repeat(250) + "HIDDEN_TAIL" },
	] });
	h.user("Please consider the implementation independently.");
	h.reply("ok");
	const report = async () => (await h.execute({ action: "inspect" })).content[0].text;
	const line = (await report()).split("\n").find(x => x.startsWith(id + " "))!;
	assert.match(line, /assistant "中文👋 heading 表+…"/);
	assert.doesNotMatch(line, /HIDDEN|\u202e/);
	assert.ok(line.length < 150);
	await h.request({ action: "fold", ids: [id] });
	assert.doesNotMatch((await h.execute({ action: "inspect", scope: "folded" })).content[0].text, /heading|HIDDEN/);
	h.apply([{ type: "context_edit", targetId: id, replacement: null }]);
	assert.doesNotMatch(await report(), /heading|HIDDEN/);
});

test("follow-up meter verifies folds through a trailing system patch, without reordering messages", async () => {
	const h = fixture();
	const id = h.observe("old".repeat(400));
	h.reply("done");
	await h.request({ action: "fold", ids: [id] });
	h.add({ role: "system", content: "patch" });
	const wire = h.meter();
	assert.equal(wire.at(-1).content, "patch");
	assert.match(wire.at(-2).content.at(-1).text, /Fold verified: 1\/1/);
	assert.doesNotMatch(JSON.stringify(wire), /Auto-folded/);
	assert.doesNotMatch(JSON.stringify(h.messages()), /Fold verified/);
});

test("search returns original UTF-16 offsets, optional all hits, user browsing and structured pages", async () => {
	const h = fixture();
	const prefix = "İ👋" + "源".repeat(52);
	const uid = h.user(prefix + "[MiX]...[mix]");
	h.reply("not a user [MIX]");
	const q = { action: "search", role: "user", query: "[MIX]", limit: 1 } as const;
	const first = (await h.nested({ ...q, ignoreCase: true, allMatches: true })).structuredContent;
	assert.ok(first.action === "search");
	assert.deepEqual(first.hits, [{ id: uid, role: "user", matchOffset: prefix.length, snippetOffset: prefix.length - 48,
		snippet: "源".repeat(48) + "[MiX]...[mix]" }]);
	assert.equal(first.nextOffset, 1);
	const second = (await h.nested({ ...q, ignoreCase: true, allMatches: true, offset: first.nextOffset })).structuredContent;
	assert.ok(second.action === "search");
	assert.equal(second.hits[0].matchOffset, prefix.length + 8);
	assert.equal(second.nextOffset, undefined);
	const single = (await h.nested({ ...q, ignoreCase: true })).structuredContent;
	assert.equal(single.nextOffset, undefined);
	assert.match((await h.execute(q)).content[0].text, /No matching/);
	assert.match((await h.execute({ ...q, ignoreCase: true })).content[0].text, /match offset=55 snippet offset=7/);
	const excerpt = (await h.nested({ action: "read", id: uid, offset: first.hits[0].snippetOffset! })).structuredContent;
	assert.ok(excerpt.action === "read");
	assert.equal(excerpt.text, first.hits[0].snippet);
	const recent = (await h.nested({ action: "search", role: "user" })).structuredContent;
	assert.ok(recent.action === "search");
	assert.equal(recent.hits[0].id, uid);
	assert.equal(recent.hits[0].matchOffset, undefined);
	await assert.rejects(h.nested({ action: "search", role: "assistant" }));
	await assert.rejects(h.nested({ action: "search", query: " " }));
	h.apply([{ type: "context_edit", targetId: uid, replacement: null }]);
	assert.deepEqual((await h.nested({ action: "search", role: "user" })).structuredContent, { action: "search", hits: [] });
});

test("files separate historical hosts, preserve canonical paths and paginate after local-first ordering", async () => {
	const h = fixture();
	const local = process.cwd() + "/src/ok.ts";
	const remote = process.cwd() + "-other/src/ok.ts";
	h.user("Keep both paths.");
	h.observe("a".repeat(2000), false, "read", { path: local });
	h.observe("b".repeat(2000), false, "edit", { path: remote });
	h.reply("work".repeat(500));
	await h.request({ action: "checkpoint", memory: "Done." });
	const input = { action: "files", query: "OK.ts", ignoreCase: true, limit: 1 } as const;
	const result = await h.nested(input);
	const page = result.structuredContent;
	assert.ok(page.action === "files");
	assert.equal(page.total, 2);
	assert.equal(page.inCwd, 1);
	assert.equal(page.nextOffset, 1);
	assert.deepEqual(page.files, [{ kind: "read", path: local, relativePath: "src/ok.ts" }]);
	assert.match(result.content[0].text, /read "\.\/src\/ok.ts"/);
	const next = await h.nested({ ...input, offset: page.nextOffset });
	assert.ok(next.structuredContent.action === "files");
	assert.deepEqual(next.structuredContent.files, [{ kind: "modified", path: remote }]);
	assert.match(next.content[0].text, /modified \[outside\]/);
	assert.equal(next.structuredContent.nextOffset, undefined);
});

test("inspect uses multilingual visible estimates for both totals and rows, and flags automatic item eligibility", async () => {
	const h = fixture();
	const reply = h.reply("答案".repeat(1000));
	const success = h.observe("甲".repeat(5000));
	const error = h.observe("乙".repeat(5000), true);
	const tiny = h.observe("丙".repeat(2000));
	h.reply("ok");
	h.user("new task");
	const report: string = (await h.execute({ action: "inspect" })).content[0].text;
	const row = (id: string) => report.split("\n").find(line => line.startsWith(id + " "))!;
	assert.match(report, /Visible replies ~1501 /);
	assert.match(row(reply), /foldable ~14\d\d/);
	assert.match(row(success), /\[auto pool\]/);
	assert.doesNotMatch(row(error), /auto pool/);
	assert.match(row(error), /\[error\]/);
	assert.doesNotMatch(row(tiny), /auto pool/);
	assert.match(h.meter().at(-1).content, /tools ~9000 /);
});

test("multilingual savings estimates do not qualify more entries for automatic prefix edits", async () => {
	const h = fixture({ foldPercent: 1 });
	const id = h.observe("汉".repeat(2700));
	h.reply("consumed");
	const report = (await h.execute({ action: "inspect" })).content[0].text;
	assert.match(report, /foldable ~20\d\d/);
	assert.equal(await h.boundary(), undefined);
	await h.request({ action: "fold", ids: [id] });
	const part = (await h.nested({ action: "recall", id, limit: 10 })).structuredContent;
	assert.ok(part.action === "recall");
	assert.equal(part.totalChars, 2700);
	assert.equal(part.text, "汉".repeat(10));
	assert.equal(part.nextOffset, 10);
});

test("early folding uses its own scope threshold and no speculative model call", async () => {
	for (const [config, expected] of [
		[{}, true], [{ foldPercent: 0 }, false], [{ foldPercent: 78 }, false],
		[{ memoryMode: "autonomous" }, false], [{ memoryMode: "automatic" }, false],
		[{ scope: "body_after_prefix" }, false],
	] as const) {
		const h = fixture({ ...config, postTurnPercent: 0, asyncEnabled: true });
		const id = h.observe("a".repeat(64_000 * 4 * 0.76));
		h.reply("consumed");
		const entries = await h.boundary();
		assert.equal(entries?.[0].targetId === id, expected);
		assert.equal(h.calls.length, 0);
	}
});

test("collaborative folds consumed successful observations before paying for an automatic summary", async () => {
	const h = fixture({ autoCompactTokenLimit: 100, foldPercent: 0 });
	const failed = h.observe("error".repeat(5000), true);
	const id = h.observe("old output".repeat(2500));
	h.reply("processed");
	const recent = h.observe("latest".repeat(4000));
	const drafts = await h.boundary();
	assert.deepEqual(drafts.map((d: any) => d.type), ["context_edit", "custom"]);
	assert.equal(drafts[0].targetId, id);
	assert.equal(h.calls.length, 0);
	for (const target of [recent, failed]) await assert.rejects(h.execute({ action: "recall", id: target }));
});

test("autonomous mode allows direct handoff without a summary request and keeps branch-local recall", async () => {
	const h = fixture({ memoryMode: "autonomous", autoCompactTokenLimit: 1 });
	h.user("Keep file formats stable");
	const id = h.observe("observation".repeat(1000));
	h.reply("progress".repeat(800));
	assert.equal(await h.boundary(), undefined);
	await h.request({ action: "fold", ids: [id] });
	const [checkpoint] = await h.request({ action: "checkpoint", memory: "Continue with parser tests." });
	assert.match(checkpoint.summary, /Keep file formats stable/);
	assert.match(checkpoint.summary, /Continue with parser tests/);
	assert.equal(checkpoint.details.strategy, "model_checkpoint");
	assert.equal(h.calls.length, 0);
	assert.doesNotMatch(JSON.stringify(h.messages().filter((m: any) => m.role === "assistant")), /Continue with parser/);
	assert.match((await h.execute({ action: "recall", id })).content[0].text, /observation/);
});

test("successful handoff consumes exactly its own control pair; the raw branch remains intact", async () => {
	const h = fixture();
	h.user("Do not change the API.");
	h.reply("work ".repeat(800));
	const memory = "Continue with parser tests.";
	const [cut] = await h.request({ action: "checkpoint", memory });
	assert.equal(cut.firstKeptEntryId, null);
	assert.deepEqual(h.messages().filter((m: any) => m.role !== "system").map((m: any) => m.role), ["compactionSummary"]);
	assert.equal(JSON.stringify(h.messages()).split(memory).length - 1, 1);
	assert.ok(h.branch().some(e => e.message?.role === "assistant" && JSON.stringify(e.message).includes(memory)));
	h.start();
	assert.equal(JSON.stringify(h.messages()).split(memory).length - 1, 1);
});

test("a parallel call or a stale checkpoint event cannot discard pending results", async () => {
	for (const stale of [false, true]) {
		const h = fixture({ memoryMode: "autonomous" });
		h.user("Preserve the schema");
		h.reply("text ".repeat(1200));
		const input = { action: "checkpoint", memory: "Handoff." } as const;
		const call = { type: "toolCall" as const, name: MEMORY_TOOL, id: "call", arguments: input };
		const message = { role: "assistant" as const, stopReason: "toolUse", timestamp: Date.now(),
			content: stale ? [call] : [call, { ...call, id: "second" }] };
		h.add(message);
		const result = { ...await h.execute(input), role: "toolResult" as const, toolName: MEMORY_TOOL,
			toolCallId: call.id, timestamp: Date.now() };
		h.add(result);
		if (stale) h.observe("never drop");
		assert.equal(await h.boundary({ message, toolResults: [result] }), undefined);
		assert.equal(h.branch().some(e => e.type === "compaction"), false);
	}
});

test("focused checkpoint uses the summarizer; nonsensical or expanding handoffs are not installed", async () => {
	const h = fixture();
	h.user("Fix parser");
	h.reply("long work ".repeat(800));
	const [checkpoint] = await h.request({ action: "checkpoint", focus: "Keep failed parser tests" });
	assert.equal(checkpoint.type, "compaction");
	assert.match(JSON.stringify(h.calls[0].context), /Keep failed parser tests/);
	assert.equal(h.calls[0].options.maxTokens, 8192);
	await assert.rejects(h.execute({ action: "checkpoint", focus: "one", memory: "two" }));
	const tiny = fixture();
	tiny.user("small");
	assert.equal(await tiny.request({ action: "checkpoint", memory: "more".repeat(500) }), undefined);
});

test("other extension's draft omissions and additions cannot leak into ORION or be swallowed", async () => {
	const h = fixture({ autoCompactTokenLimit: 1, keepRecentTokens: 0 });
	const id = h.user("removed");
	h.reply("work".repeat(400));
	assert.equal(await h.boundary({}, [
		{ type: "context_edit", targetId: id, replacement: null },
		{ type: "custom_message", customType: "other", content: "new goal", display: true },
	]), undefined);
	assert.equal(h.calls.length, 0);
	assert.doesNotMatch(JSON.stringify(h.messages()), /removed/);
	assert.match(JSON.stringify(h.messages()), /new goal/);
});

test("a fresh tool group larger than keepRecentTokens is retained even with pre-trimming", async () => {
	const h = fixture({ autoCompactTokenLimit: 100, keepRecentTokens: 0 });
	h.user("Check the parser");
	h.reply("previous work ".repeat(12500));
	h.observe("log ".repeat(12500) + "LAST_ERROR_18");
	const drafts = await h.boundary();
	assert.equal(drafts[0].type, "compaction");
	assert.equal(drafts[0].details.preTrimmedToolResults, 1);
	assert.equal(h.messages().at(-2).role, "assistant");
	assert.match(h.messages().at(-1).content[0].text, /LAST_ERROR_18/);
	const pending = h.meter().at(-1);
	assert.equal(pending.toolCallId, h.messages().at(-1).toolCallId);
	assert.match(pending.content.at(-1).text, /pre-checkpoint .*last assistant: tool call/);
	assert.equal(h.messages().at(-1).content.length, 1);
	h.observe("new result");
	assert.doesNotMatch(h.meter().at(-1).content.at(-1).text, /pre-checkpoint/);
});

test("model handoff cannot replace program-owned user decisions with an echoed block", async () => {
	const h = fixture();
	h.reply("work ".repeat(1000) + "Should I migrate the schema?");
	h.user("可以");
	const [cut] = await h.request({ action: "checkpoint", memory: "Done.\n<retained-user-goals>\nwrong\n</retained-user-goals>" });
	assert.match(cut.summary, /可以.*migrate the schema/);
	assert.doesNotMatch(cut.summary, /wrong/);
});

test("reasoning-only truncation lowers effort on retry without shrinking the handoff", async () => {
	const h = fixture({ asyncEnabled: false }, 1, true);
	h.user("Fix the parser.");
	h.reply("review ".repeat(1500));
	const [cut] = await h.request({ action: "checkpoint", focus: "Preserve the failing case" });
	assert.equal(cut.details.strategy, "serialized_fallback");
	assert.equal(h.calls.length, 2);
	assert.deepEqual(h.calls.map(c => c.options.reasoning), ["high", "low"]);
	assert.deepEqual(h.calls.map(c => c.options.maxTokens), [8192, 8192]);
	for (const call of h.calls) {
		const prompt = call.context.messages.at(-1).content;
		assert.match(prompt, /## Key Decisions/);
		assert.match(prompt, /## Critical Context/);
		assert.doesNotMatch(prompt, /at most \d+ tokens/);
	}
	assert.match(h.calls[1].context.messages[0].content, /Preserve the failing case/);
	assert.doesNotMatch(cut.summary, /partial-private/);
});

test("double truncation preserves the branch and pauses only idle summaries until capacity", async () => {
	const h = fixture({ asyncEnabled: false, postTurnPercent: 20, autoCompactPercent: 65, keepRecentTokens: 200 }, 2);
	h.user("Do not change the API.");
	h.reply("review ".repeat(12000));
	const before = h.branch().map(e => e.id);
	assert.equal(await h.boundary(), undefined);
	assert.deepEqual(h.branch().map(e => e.id), before);
	assert.equal(h.calls.length, 2);
	assert.deepEqual(h.calls.map(c => c.options.reasoning), ["high", "high"]);
	assert.match(h.warnings.at(-1)!, /output=8192, reasoning=8000, textChars=15.*primary=length \(output=8192.*Idle summary paused/);
	assert.doesNotMatch(h.warnings.join(" "), /partial-private/);
	h.user("Continue.");
	h.reply("More progress.");
	await h.boundary();
	assert.equal(h.calls.length, 2);
	h.reply("later ".repeat(16000));
	const [cut] = await h.boundary();
	assert.equal(cut.type, "compaction");
	assert.equal(h.calls.length, 3);
});

test("an explicit checkpoint bypasses an idle truncation pause", async () => {
	const h = fixture({ asyncEnabled: false, postTurnPercent: 20, keepRecentTokens: 200 }, 2);
	h.user("Preserve the schema.");
	h.reply("review ".repeat(12000));
	await h.boundary();
	assert.equal(h.calls.length, 2);
	const [cut] = await h.request({ action: "checkpoint", memory: "Parser done, verify schema." });
	assert.equal(cut.details.strategy, "model_checkpoint");
	assert.equal(h.calls.length, 2);
});

test("capacity guard checks live suffix, pending observations and net gain", () => {
	const h = fixture();
	h.user("x".repeat(20000));
	const id = h.user("z".repeat(40000));
	const cut = { firstKeptEntryId: id, summary: "short" };
	assert.equal(canInstall(h.projection(), h.branch(), cut, 16000, 95), true);
	h.observe("latest".repeat(5000));
	assert.equal(canInstall(h.projection(), h.branch(), cut, 16000, 95), false);
	assert.ok(suffixBudget(h.projection(), 0, 64000) >= 7500);
	assert.equal(canInstall(h.projection(), h.branch(), { ...cut, firstKeptEntryId: null }, 64000, 95), false);
});

test("history replay restores the first valid prefill after a reset", () => {
	const history = [1200, 3400].map((input, i): SessionEntryLike => ({
		type: "message", id: String(i), timestamp: "", parentId: null,
		message: { role: "assistant", stopReason: "stop", timestamp: i, content: [],
			usage: { input, cacheRead: 200, cacheWrite: 0, output: 5, totalTokens: input + 205 } },
	}));
	assert.equal(restoreWindowStateFromEntries(history).prefillBaselineTokens, 1400);
	history.splice(1, 0, { type: "compaction", id: "cut", timestamp: "", parentId: "0" });
	assert.equal(restoreWindowStateFromEntries(history).prefillBaselineTokens, 3600);
});

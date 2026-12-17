import type { ProjectedEntryLike, ToolResultLikeMessage } from "./types.ts";

function record(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function toolName(name: unknown): string {
	return typeof name === "string" && /^[\w.:-]{1,40}$/.test(name) ? name : "tool";
}

// Describe the operation, never replay shell arguments, search terms, JS, or result content.
function detail(name: string, args: unknown): string {
	if (!record(args)) return "";
	if (["read", "write", "edit", "grep", "find", "ls"].includes(name) && typeof args.path === "string") {
		const path = args.path;
		if (!path || path.length > 1024 || !/^[\p{L}\p{N}_.~/@+ -]+$/u.test(path)) return "";
		const suffix = path.split("/").filter(Boolean).slice(-2).join("/");
		const line = name === "read" && Number.isSafeInteger(args.offset) ? ":" + args.offset : "";
		return (suffix.length > 40 ? "…" + suffix.slice(-39) : suffix) + line;
	}
	if (name === "bash" && typeof args.command === "string") {
		const command = args.command.trimStart();
		const task = /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|build|lint|typecheck)|node\s+--test|git\s+(?:diff|status|log|show)|cargo\s+(?:test|check|build)|go\s+test|pytest|tsc|rg)(?=$|[\s;&|>])/.exec(command);
		return task?.[0].replace(/\s+/g, " ") ?? "";
	}
	return "";
}

// Public, model-authored intent, not an observation. Only read a bounded
// header, never a comment found inside a script, string, argument or result.
function purpose(args: unknown): string | undefined {
	if (!record(args) || typeof args.code !== "string") return;
	const match = /^(?:\/\/ @options: [^\r\n\u2028\u2029]{1,512}\r?\n)?\/\/ @purpose: ([^\r\n]{1,192})\r?\n/.exec(args.code.slice(0, 768));
	const value = match?.[1];
	if (!value || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}<>]/u.test(value)) return;
	const text = value.trim();
	return text && Array.from(text).length <= 96 ? JSON.stringify(text) : undefined;
}

function label(message: ToolResultLikeMessage, args: unknown): string {
	const name = toolName(message.toolName);
	const nested = message.nestedCalls;
	if (name !== "codemode" || !record(nested) || !Array.isArray(nested.calls)) {
		return [name, detail(name, args)].filter(Boolean).join(" ");
	}
	const parts: string[] = [];
	for (const call of nested.calls.slice(0, 3)) {
		if (!record(call)) continue;
		const tool = toolName(call.name);
		const status = call.status && call.status !== "ok" ? "!" : "";
		parts.push(status + [tool, detail(tool, call.arguments)].filter(Boolean).join(" "));
	}
	const more = nested.calls.length - parts.length;
	const tail = (more ? " +" + more : "") + (nested.complete === false ? " partial" : "");
	const body = parts.join("; ");
	return name + (body ? ": " + (body.length > 84 ? body.slice(0, 83) + "…" : body) : "") + tail;
}

// Only a visible, unedited, completed reply may supply a preview. Use a
// quoted single line so the preview cannot forge another candidate row.
function replyLabel(text: string): string {
	const clean = text.slice(0, 512).replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
	const chars = Array.from(clean);
	const head = chars.slice(0, 56).join("");
	return head ? "assistant " + JSON.stringify(head + (chars.length > 56 || text.length > 512 ? "…" : "")) : "assistant";
}

/** Only join projected calls with their own results, not arbitrary branch history.
 * Archived folds remain recallable but lose labels when the source leaves the projection. */
export function observationLabels(projection: readonly ProjectedEntryLike[], ids: ReadonlySet<string>) {
	const labels = new Map<string, string>();
	const calls = new Map<string, { name: string; args: unknown } | null>();
	for (const { sourceEntry, messages } of projection) {
		// Even a removed turn breaks the pairing. Never label from rewritten calls.
		if (sourceEntry.message?.role === "assistant" || sourceEntry.message?.role === "user" ||
			sourceEntry.type === "compaction") calls.clear();
		for (const message of messages) {
			if (message.role === "assistant") {
				if (message !== sourceEntry.message || !Array.isArray(message.content)) continue;
				if (ids.has(sourceEntry.id) && message.stopReason === "stop") {
					const first = message.content.find(p => p.type === "text" && typeof p.text === "string" && p.text.trim());
					if (first?.type === "text" && typeof first.text === "string") labels.set(sourceEntry.id, replyLabel(first.text));
				}
				for (const p of message.content) {
					if (p.type === "toolCall" && typeof p.id === "string" && typeof p.name === "string") {
						// A duplicate id inside a parallel group is ambiguous.
						calls.set(p.id, calls.has(p.id) ? null : { name: p.name, args: p.arguments });
					}
				}
			} else if (message.role === "toolResult") {
				const call = calls.get(message.toolCallId);
				calls.delete(message.toolCallId);
				if (!ids.has(sourceEntry.id)) continue;
				const args = call?.name === message.toolName ? call.args : undefined;
				const intent = message.toolName === "codemode" ? purpose(args) : undefined;
				const action = label(message, args);
				labels.set(sourceEntry.id, intent ? `purpose ${intent} | ${action}` : action);
			}
		}
	}
	return labels;
}

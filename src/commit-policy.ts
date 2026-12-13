import { estimateActiveContextTokens, estimateMessagesTokens, estimateMessageTokens } from "./token-window.ts";
import type { ProjectedEntryLike, SessionEntryLike } from "./types.ts";

/** A response waiting on tools must see their results verbatim, not an account of them. */
export function pendingToolStart(projection: readonly ProjectedEntryLike[]): number | undefined {
	let pending = false;
	for (let i = projection.length - 1; i >= 0; i--) {
		for (const msg of projection[i].messages) {
			if (msg.role === "toolResult") pending = true;
			if (msg.role === "assistant" && msg.stopReason !== "aborted" && msg.stopReason !== "error") {
				return pending ? i : undefined;
			}
		}
	}
	return pending ? 0 : undefined;
}

/** Estimate the installed projection, not the summarizer request. Count system patches
 * conservatively, including those Pi will fold into the next system head. */
export function canInstall(
	projection: readonly ProjectedEntryLike[],
	branch: readonly SessionEntryLike[],
	result: { summary: string; firstKeptEntryId: string | null },
	window: number,
	hardPercent: number,
): boolean {
	const cut = result.firstKeptEntryId === null ? projection.length
		: projection.findIndex(e => e.sourceEntry.id === result.firstKeptEntryId);
	if (cut < 0 || !result.summary.trim() || !(window > 0)) return false;
	const pending = pendingToolStart(projection);
	if (pending !== undefined && cut > pending) return false;
	let after = Math.ceil(result.summary.length / 4) + 32; // Pi summary wrapper
	for (let i = 0; i < projection.length; i++) {
		for (const msg of projection[i].messages) {
			if (msg.role === "system" || i >= cut) after += estimateMessageTokens(msg) + 4;
		}
	}
	const before = estimateActiveContextTokens(projection, branch);
	return after < before && after < Math.floor(window * Math.min(hardPercent, 95) / 100);
}

export function suffixBudget(projection: readonly ProjectedEntryLike[], requested: number, window: number): number {
	const pending = pendingToolStart(projection);
	let minimum = 0;
	if (pending !== undefined) {
		for (let i = pending; i < projection.length; i++) minimum += estimateMessagesTokens(projection[i].messages);
	}
	return Math.max(minimum, Math.min(requested, Math.floor(window * 0.4)));
}

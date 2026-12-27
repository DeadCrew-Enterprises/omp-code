import { formatBytes, formatTokens, plural } from "./format";
import type { ContextStats } from "./hookProtocol";
import type { Action } from "./maintenance";
import type { SessionState } from "./tracker";
import type { SessionStats } from "./trimProtocol";
import { sessionWarnings, type WarnLimits } from "./warnings";

/** Everything the details view knows about a session. What is still being read is absent. */
export interface SessionFacts {
	/** `here`: in one of this window's terminals. `elsewhere`: another omp has it, or may have. */
	place: "here" | "elsewhere" | "closed";
	state?: SessionState | "launching";
	/** Started by hand in a shell terminal, which a restart would end too. */
	byHand?: boolean;
	/** A cleanup is running on it. */
	working?: boolean;
	size: number;
	stats?: SessionStats;
	statsError?: string;
	memory?: number;
	/** Subagent transcripts and saved tool output. */
	side?: number;
	backups: { count: number; bytes: number };
	context?: ContextStats;
	/** Its omp runs a hook that takes no requests. */
	hookSilent?: boolean;
	limits: WarnLimits;
}

export interface DetailAction {
	id: Action | "delete-backups";
	label: string;
	/** Why it cannot run now. */
	blocked?: string;
}

export interface DetailRow {
	key: "memory" | "file" | "context" | "side" | "backups";
	label: string;
	value: string;
	/** What the action would leave. */
	after?: string;
	note?: string;
	/** Over its limit: why the row carries the warning icon. */
	warn?: string;
	action?: DetailAction;
}

const MB = 1024 * 1024;
/**
 * What omp takes right after resuming a session: measured at 250 to 300 MB with a small file, and
 * 740 MB with a 1 GB one.
 */
const RESUMED_BYTES = 300 * MB;
const RESUMED_PER_FILE_BYTE = 0.45;
/** Savings below this share are noise. */
const WORTHWHILE = 0.1;

function resumedMemory(fileBytes: number): number {
	return RESUMED_BYTES + RESUMED_PER_FILE_BYTE * fileBytes;
}

function saves(from: number | undefined, to: number | undefined): boolean {
	return from !== undefined && to !== undefined && to < from * (1 - WORTHWHILE);
}

/** Why `action` cannot run now, or undefined. */
export function blockedReason(f: SessionFacts, action: Action): string | undefined {
	if (f.working) return "A cleanup is running";
	if (f.place === "elsewhere") return "An omp outside this window may be running this session; exit it there first";
	if (f.place === "closed") {
		if (action === "trim") return f.stats?.needsCompact ? "It needs a compaction first: open the session, then trim it" : undefined;
		return "Open the session first";
	}
	if (f.state === "launching") return "omp is still starting";
	if (f.state !== "idle") return "Waiting for the agent to be idle";
	if (action !== "restart" && f.hookSilent && (action !== "trim" || f.stats?.needsCompact)) return "Restart the session once first: its omp was started by an older OMP Code";
	if (action !== "compact" && f.byHand) return "This omp was started by hand in a shell; exit it there, then trim it";
	return undefined;
}

function action(f: SessionFacts, id: Action, label: string): DetailAction {
	const blocked = blockedReason(f, id);
	return blocked ? { id, label, blocked } : { id, label };
}

function memoryRow(f: SessionFacts): DetailRow {
	const row: DetailRow = { key: "memory", label: "Memory", value: f.memory !== undefined ? formatBytes(f.memory) : f.place === "closed" ? "Not running" : f.place === "here" ? "Measuring…" : "Unknown" };
	if (f.memory === undefined) return row;
	if (sessionWarnings({ size: 0, memory: f.memory }, f.limits).length) row.warn = `Over the ${formatBytes(f.limits.memory)} limit`;
	if (f.place !== "here") return row;
	row.action = action(f, "restart", "Restart");
	const restarted = resumedMemory(f.size);
	const trimmed = f.stats?.keptBytes === undefined ? undefined : resumedMemory(f.stats.keptBytes);
	if (saves(f.memory, restarted)) row.after = `about ${formatBytes(restarted)}`;
	if (saves(f.memory, trimmed) && saves(restarted, trimmed)) row.note = `Trimming the session file first gets it to about ${formatBytes(trimmed!)}.`;
	else if (!row.after) row.note = "A restart would not free much now.";
	return row;
}

function fileRow(f: SessionFacts): DetailRow {
	const row: DetailRow = { key: "file", label: "Session file", value: formatBytes(f.size) };
	if (sessionWarnings({ size: f.size }, f.limits).length) row.warn = `Over the ${formatBytes(f.limits.file)} limit`;
	if (f.statsError) return { ...row, note: f.statsError };
	if (!f.stats) return { ...row, note: "Reading the session…" };
	const here = f.place === "here";
	if (f.stats.needsCompact) {
		row.note = f.stats.compactions
			? "Only OpenAI models can read this session's compactions, so a trim needs a new one first."
			: "It was never compacted, so nothing in it is redundant yet. A trim needs a compaction first.";
		row.action = here ? action(f, "clean", "Compact, trim & restart") : action(f, "trim", "Trim");
		return row;
	}
	const kept = f.stats.keptBytes;
	if (!saves(f.size, kept)) return { ...row, note: "Nothing worth trimming." };
	row.after = formatBytes(kept!);
	row.note = "Removes history that the last compaction already summarized. The original is kept as a backup until you delete it.";
	if (f.stats.olderKept) row.note += " Compacting first would free more: the newest compaction only works on OpenAI models, so older history has to stay.";
	row.action = action(f, "trim", here ? "Trim & restart" : "Trim");
	return row;
}

function contextRow(f: SessionFacts): DetailRow {
	const row: DetailRow = { key: "context", label: "Context", value: "Unknown" };
	if (f.place !== "here") return { ...row, value: f.place === "closed" ? "Not running" : "Unknown", note: "Shown for sessions open in this window." };
	row.action = action(f, "compact", "Compact");
	if (f.hookSilent) return { ...row, note: "This session's omp was started by an older OMP Code. Restart it once to see and compact its context." };
	const { tokens, window } = f.context ?? {};
	if (tokens === undefined) return { ...row, value: f.context ? "Known after the next reply" : "Asking omp…" };
	row.value = window ? `${formatTokens(tokens)} of ${formatTokens(window)} tokens (${Math.round((tokens / window) * 100)}%)` : `${formatTokens(tokens)} tokens`;
	const past = f.stats?.compactedTo ?? [];
	const usual = past.length ? past.reduce((a, b) => a + b, 0) / past.length : undefined;
	if (saves(tokens, usual)) row.after = `about ${formatTokens(usual!)}`;
	else if (usual === undefined && f.stats) row.note = "No estimate yet: this session has no earlier compaction to go by.";
	else if (usual !== undefined) row.note = "Compacting now would not free much.";
	return row;
}

/** The rows with a size, and the action that would shrink each. */
export function detailRows(f: SessionFacts): DetailRow[] {
	const { count, bytes } = f.backups;
	const backups: DetailRow = { key: "backups", label: "Trim backups", value: count ? `${formatBytes(bytes)} in ${plural(count, "file")}` : "None" };
	if (count) backups.action = { id: "delete-backups", label: count === 1 ? "Delete backup…" : "Delete backups…", ...(f.working ? { blocked: "A cleanup is running" } : {}) };
	return [memoryRow(f), fileRow(f), contextRow(f), { key: "side", label: "Subagents and tool output", value: f.side === undefined ? "Measuring…" : f.side ? formatBytes(f.side) : "None" }, backups];
}

/** Why no action can run, when one reason holds for all of them: said once, not on every row. */
export function sharedBlock(rows: readonly DetailRow[]): string | undefined {
	const reasons = rows.flatMap((r) => (r.action && r.action.id !== "delete-backups" ? [r.action.blocked] : []));
	return reasons.length > 1 && reasons.every((r) => r === reasons[0]) ? reasons[0] : undefined;
}

/** The one button that does it all, offered when compacting or trimming has something to free. */
export function cleanAction(f: SessionFacts): (DetailAction & { summary: string }) | undefined {
	if (f.place !== "here" || !f.stats) return undefined;
	// The file's own button does the same then.
	if (f.stats.needsCompact || !saves(f.size, f.stats.keptBytes)) return undefined;
	return { ...action(f, "clean", "Clean up everything"), summary: "Compacts the context, trims the session file, then restarts omp and resumes the session." };
}

/** `trimmed`: a backup shows that earlier history is no longer in the file, and so not counted. */
export function lengthText(stats: SessionStats | undefined, trimmed: boolean): string {
	if (!stats) return "…";
	const counts = [plural(stats.prompts, "prompt"), plural(stats.replies, "reply", "replies"), plural(stats.toolCalls, "tool call"), plural(stats.compactions, "compaction")].join(" · ");
	return trimmed ? `${counts}, not counting what was trimmed` : counts;
}

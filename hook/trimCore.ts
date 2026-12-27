// Finds what a compacted omp session file still needs, and writes a copy without the rest. omp only
// ever appends to a session file: a compaction adds a summary but keeps all it summarized, on disk
// and, once resumed, partly in memory.
import * as fs from "node:fs";
import type { SessionStats } from "../src/trimProtocol";

type Json = Record<string, any>;

/** The file cannot be trimmed safely; the message is for the user. */
export class Refusal extends Error {}

/** One entry line: where it is, and only what the plan needs from it. */
export interface EntryMeta {
	off: number;
	len: number;
	id: string;
	parentId: string | null;
	type: string;
	role?: string;
	customType?: string;
	activeLeafId?: string | null;
	firstKept?: string;
	replayThrough?: string;
	/** A compaction any model can read, rather than one only its own provider can replay. */
	portable?: boolean;
	tokensAfter?: number;
	todo?: boolean;
	userWritten?: boolean;
	toolCalls?: number;
	labelTarget?: string;
}

interface Line {
	off: number;
	len: number;
}

export interface ScannedSession {
	header: Json;
	/** The title slot and the header, copied as they are. */
	preamble: Line[];
	entries: EntryMeta[];
	bytes: number;
}

export interface TrimPlan {
	keep: EntryMeta[];
	/** Off the kept path, but still in effect. */
	sampling?: EntryMeta;
	/** History before the newest compaction had to stay; see {@link SessionStats.olderKept}. */
	olderKept: boolean;
}

/** Bookkeeping for calls that are over. Every other small entry is kept, so no setting is lost. */
const DROP_CUSTOM: ReadonlySet<string> = new Set(["job_result", "tool_execution_start"]);
const SESSION_VERSION = 3;
const CHUNK_BYTES = 8 << 20;

function describe(d: Json, off: number, len: number): EntryMeta {
	const m = d.message;
	const e: EntryMeta = { off, len, id: d.id, parentId: d.parentId ?? null, type: d.type, role: m?.role, customType: d.customType ?? m?.customType };
	if (d.activeLeafId !== undefined) e.activeLeafId = d.activeLeafId;
	if (d.type === "compaction") {
		e.firstKept = d.firstKeptEntryId;
		e.replayThrough = d.providerReplayThroughEntryId;
		e.portable = !Object.keys(d.preserveData ?? {}).some((k) => /^openai/i.test(k)) && typeof d.summary === "string" && d.summary.length > 0;
		if (typeof d.tokensAfter === "number") e.tokensAfter = d.tokensAfter;
	}
	if (d.type === "label") e.labelTarget = d.targetId;
	if (m?.role === "assistant" && Array.isArray(m.content)) e.toolCalls = m.content.filter((c: Json) => c?.type === "toolCall").length;
	e.userWritten = m?.role === "user" || (m ?? d).attribution === "user";
	e.todo = m?.role === "toolResult" && m.toolName === "todo" && !m.isError && m.details?.op !== "view" && Array.isArray(m.details?.phases);
	return e;
}

/**
 * Reads the file once, a chunk at a time. `live`: omp may be writing it, so a last line without its
 * newline is left out instead of refused.
 */
export async function scanSession(file: string, opts: { live?: boolean; onProgress?: (fraction: number) => void } = {}): Promise<ScannedSession> {
	const total = fs.statSync(file).size;
	const entries: EntryMeta[] = [];
	const preamble: Line[] = [];
	let header: Json | undefined;
	let rest: Buffer = Buffer.alloc(0);
	let base = 0;
	const line = (buf: Buffer, off: number, partial = false): void => {
		const text = buf.toString("utf8");
		if (!text.trim()) return;
		let d: Json;
		try {
			d = JSON.parse(text);
		} catch {
			if (partial && opts.live) return;
			throw new Refusal("The session file has a damaged line. Open and close the session in omp once, which repairs it, then try again.");
		}
		if (!header) {
			preamble.push({ off, len: buf.length });
			if (d.type === "session") header = d;
			else if (d.type !== "title") throw new Refusal("This is not an omp session file.");
			return;
		}
		if (typeof d.id !== "string") throw new Refusal("The session file has an entry without an id.");
		entries.push(describe(d, off, buf.length));
	};
	for await (const chunk of fs.createReadStream(file, { highWaterMark: CHUNK_BYTES })) {
		const buf: Buffer = rest.length ? Buffer.concat([rest, chunk as Buffer]) : (chunk as Buffer);
		let start = 0;
		for (let nl = buf.indexOf(10); nl !== -1; nl = buf.indexOf(10, start)) {
			line(buf.subarray(start, nl), base + start);
			start = nl + 1;
		}
		rest = Buffer.from(buf.subarray(start));
		base += start;
		opts.onProgress?.(total ? Math.min(1, base / total) : 1);
	}
	if (rest.length) line(rest, base, true);
	if (!header) throw new Refusal("This is not an omp session file.");
	if (header.version !== SESSION_VERSION) throw new Refusal(`This omp session format (version ${header.version}) is not supported.`);
	return { header, preamble, entries, bytes: total };
}

/** The entries from the root to the active leaf, as omp resolves them on resume. */
function activeBranch(entries: readonly EntryMeta[]): EntryMeta[] {
	const last = entries.at(-1);
	if (!last) return [];
	const byId = new Map(entries.map((e) => [e.id, e]));
	let leaf = last.activeLeafId !== undefined ? last.activeLeafId : last.id;
	if (leaf !== null && !byId.has(leaf)) leaf = entries.findLast((e) => e.activeLeafId === undefined)?.id ?? null;
	const branch: EntryMeta[] = [];
	const seen = new Set<string>();
	for (let e = leaf ? byId.get(leaf) : undefined; e && !seen.has(e.id); e = e.parentId ? byId.get(e.parentId) : undefined) {
		seen.add(e.id);
		branch.push(e);
	}
	return branch.reverse();
}

/** What to keep, or undefined when no compaction every model can read marks where to cut. */
export function planTrim(entries: readonly EntryMeta[]): TrimPlan | undefined {
	const branch = activeBranch(entries);
	const at = new Map(branch.map((e, i) => [e.id, i]));
	const compaction = branch.findLastIndex((e) => e.type === "compaction" && e.portable);
	const reset = branch.findLastIndex((e) => e.type === "reset_boundary");
	const boundary = Math.max(compaction, reset);
	if (boundary < 0) return undefined;
	// From the oldest entry that the boundary, or a later provider-only compaction, still points at.
	let start = boundary;
	for (let i = boundary; i < branch.length; i++) {
		if (branch[i].type !== "compaction") continue;
		for (const ref of [branch[i].firstKept, branch[i].replayThrough]) {
			const target = ref ? at.get(ref) : undefined;
			if (target !== undefined && target > reset) start = Math.min(start, target);
		}
	}
	const lastTodo = branch.findLastIndex((e) => e.todo);
	const lastMode = branch.findLastIndex((e) => e.type === "mode_change");
	const kept = branch.filter((e, i) => {
		if (i >= start || i === lastTodo) return true;
		// omp rebuilds a snapcompact summary with the user's own prompts from before it.
		if (e.type === "message" || e.type === "custom_message") return e.userWritten;
		if (e.type === "compaction" || e.type === "branch_summary" || e.type === "model_usage") return false;
		if (e.type === "mode_change") return i === lastMode;
		return !(e.type === "custom" && DROP_CUSTOM.has(e.customType ?? ""));
	});
	const ids = new Set(kept.map((e) => e.id));
	const keep = kept.filter((e) => e.type !== "label" || ids.has(e.labelTarget ?? ""));
	const sampling = entries.findLast((e) => e.type === "sampling_change");
	return {
		keep,
		...(sampling && !ids.has(sampling.id) ? { sampling } : {}),
		olderKept: branch.slice(boundary + 1).some((e) => e.type === "compaction"),
	};
}

/** Counts for the details view, over the whole file. */
export function sessionStats(session: ScannedSession, plan: TrimPlan | undefined): SessionStats {
	const compactions = session.entries.filter((e) => e.type === "compaction");
	const messages = session.entries.filter((e) => e.type === "message");
	const stats: SessionStats = {
		bytes: session.bytes,
		prompts: messages.filter((e) => e.role === "user").length,
		replies: messages.filter((e) => e.role === "assistant").length,
		toolCalls: messages.reduce((n, e) => n + (e.toolCalls ?? 0), 0),
		compactions: compactions.length,
		compactedTo: compactions.flatMap((e) => (e.tokensAfter === undefined ? [] : [e.tokensAfter])).slice(-3),
	};
	if (!plan) return { ...stats, needsCompact: true };
	const kept = [...session.preamble, ...plan.keep, ...(plan.sampling ? [plan.sampling] : [])];
	stats.keptBytes = Math.min(session.bytes, kept.reduce((n, l) => n + l.len + 1, 0));
	if (plan.olderKept) stats.olderKept = true;
	return stats;
}

/** Writes the kept entries to `out`, a new file, linked into one chain. Untouched lines are copied byte for byte. */
export function writeTrimmed(file: string, out: string, session: ScannedSession, plan: TrimPlan): void {
	const from = fs.openSync(file, "r");
	try {
		const to = fs.openSync(out, "wx", 0o600);
		try {
			const read = ({ off, len }: Line): Buffer => {
				const buf = Buffer.allocUnsafe(len);
				if (fs.readSync(from, buf, 0, len, off) !== len) throw new Error("short read");
				return buf;
			};
			const put = (bytes: Buffer | string): void => {
				const buf = Buffer.concat([Buffer.from(bytes), Buffer.from("\n")]);
				for (let done = 0; done < buf.length; ) done += fs.writeSync(to, buf, done);
			};
			for (const l of session.preamble) put(read(l));
			let parent: string | null = null;
			for (const e of plan.keep) {
				let bytes: Buffer | string = read(e);
				if (e.parentId !== parent || e.activeLeafId !== undefined) {
					const d = JSON.parse(bytes.toString("utf8"));
					d.parentId = parent;
					delete d.activeLeafId;
					bytes = JSON.stringify(d);
				}
				put(bytes);
				parent = e.id;
			}
			if (plan.sampling) put(JSON.stringify({ ...JSON.parse(read(plan.sampling).toString("utf8")), parentId: parent, activeLeafId: parent }));
			fs.fsyncSync(to);
		} finally {
			fs.closeSync(to);
		}
	} finally {
		fs.closeSync(from);
	}
}

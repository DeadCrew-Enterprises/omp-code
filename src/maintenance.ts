import * as fs from "node:fs";
import * as vscode from "vscode";
import { normPath } from "./config";
import { formatBytes, formatTokens } from "./format";
import type { HookClient } from "./hookClient";
import type { CompactMethod } from "./hookProtocol";
import { type OpenSession, pidAlive } from "./tracker";
import { Cancelled, type Trimmer } from "./trimmer";

/** `clean`: compact, trim and restart. A trim of an open session always restarts it. */
export type Action = "compact" | "restart" | "trim" | "clean";

export interface Task {
	action: Action;
	label: string;
	/** Absent while nothing tells how far along it is, as during a model's reply. */
	fraction?: number;
	startedAt: number;
	cancellable: boolean;
	cancelling?: boolean;
}

export interface Outcome {
	kind: "done" | "cancelled" | "failed";
	text: string;
}

export interface MaintainedSession {
	id: string;
	file: string;
}

/** The parts of the terminal tracker used here. */
export interface SessionTerminals {
	openSessions(): Map<string, OpenSession>;
	restart(sessionFile: string, work?: () => Promise<void>, onReopen?: () => void): Promise<void>;
	withLock<T>(sessionFile: string, work: () => Promise<T>): Promise<T>;
}

const METHOD_LABEL: Record<CompactMethod, string> = {
	handoff: "Writing a handoff summary",
	snapcompact: "The handoff failed; archiving the history as images instead",
	soft: "Writing a plain summary instead",
};
const METHOD_DONE: Record<CompactMethod, string> = { handoff: "a handoff", snapcompact: "archived images", soft: "a summary" };

interface Running {
	task: Task;
	abort: AbortController;
}

/** Compacts, trims and restarts sessions, one job per session. Jobs outlive the details view that started them. */
export class SessionMaintenance implements vscode.Disposable {
	private readonly jobs = new Map<string, Running>();
	private readonly outcomes = new Map<string, Outcome>();
	private readonly changed = new vscode.EventEmitter<string>();
	/** Fires with the session id on every step. */
	readonly onDidChange = this.changed.event;

	constructor(
		private readonly terminals: SessionTerminals,
		private readonly hook: Pick<HookClient, "compact">,
		private readonly trimmer: Pick<Trimmer, "trim">,
		/** Whether for certain no omp owns the session. */
		private readonly isFree: (id: string) => Promise<boolean>,
	) {}

	task(id: string): Task | undefined {
		return this.jobs.get(id)?.task;
	}

	outcome(id: string): Outcome | undefined {
		return this.outcomes.get(id);
	}

	cancel(id: string): void {
		const job = this.jobs.get(id);
		if (!job?.task.cancellable || job.task.cancelling) return;
		job.task.cancelling = true;
		job.abort.abort();
		this.changed.fire(id);
	}

	/** Runs `action`, compacting first when `compactFirst` is set. Never rejects: see {@link outcome}. */
	async run(session: MaintainedSession, action: Action, compactFirst = action === "clean"): Promise<void> {
		const { id } = session;
		if (this.jobs.has(id)) return;
		const abort = new AbortController();
		const task: Task = { action, label: "Starting", startedAt: Date.now(), cancellable: true };
		this.jobs.set(id, { task, abort });
		this.outcomes.delete(id);
		const step = (label: string, fraction?: number, cancellable = true): void => {
			Object.assign(task, { label, fraction, cancellable });
			this.changed.fire(id);
		};
		this.changed.fire(id);
		const did: string[] = [];
		let outcome: Outcome;
		try {
			if (action === "compact" || compactFirst) did.push(await this.compact(session, abort.signal, step));
			if (action !== "compact") {
				if (abort.signal.aborted) throw new Cancelled();
				const trim = action === "restart" ? undefined : async () => void did.push(await this.trim(session, abort.signal, step));
				const open = this.open(session);
				if (open) {
					// A handoff runs beside the conversation, so a prompt may have come in meanwhile.
					if (open.state !== "idle") throw new Error("The agent is working again, so it was not restarted.");
					step("Closing the session", 0, false);
					await this.terminals.restart(session.file, trim, () => step("Reopening the session", 1, false));
					did.push("Restarted the session.");
				} else if (trim) {
					if (!(await this.isFree(id))) throw new Error("Another omp may be running this session, so it was not trimmed. Exit it there first.");
					await this.terminals.withLock(session.file, trim);
				}
			}
			outcome = { kind: "done", text: did.join(" ") };
		} catch (err) {
			const kept = did.length ? `${did.join(" ")} ` : "";
			outcome = err instanceof Cancelled ? { kind: "cancelled", text: `${kept}Cancelled${did.length ? " the rest" : "; the session is unchanged"}.` } : { kind: "failed", text: `${kept}${err instanceof Error ? err.message : String(err)}` };
		}
		this.jobs.delete(id);
		this.outcomes.set(id, outcome);
		this.changed.fire(id);
	}

	private open(session: MaintainedSession): OpenSession | undefined {
		return this.terminals.openSessions().get(normPath(session.file));
	}

	private async compact(session: MaintainedSession, signal: AbortSignal, step: (label: string) => void): Promise<string> {
		const open = this.open(session);
		if (!open) throw new Error("Only a running omp can compact a session. Open it first.");
		const { pid } = open;
		const reply = await this.hook.compact(open.key, {
			signal,
			alive: () => pid === undefined || pidAlive(pid),
			onReply: (r) => step(METHOD_LABEL[r.method ?? "handoff"]),
		});
		if (reply.status === "cancelled") throw new Cancelled();
		if (reply.status === "nothing") return "The context was already compact.";
		if (reply.status !== "done") throw new Error(reply.error ?? "omp could not compact the session.");
		const tokens = reply.stats?.tokens;
		return `Compacted the context${tokens === undefined ? "" : ` to ${formatTokens(tokens)} tokens`} with ${METHOD_DONE[reply.method ?? "handoff"]}.${reply.error ? ` Other ways failed first (${reply.error}).` : ""}`;
	}

	private async trim(session: MaintainedSession, signal: AbortSignal, step: (label: string, fraction?: number, cancellable?: boolean) => void): Promise<string> {
		// Cancellable from the start: closing the session was not.
		step("Reading the session", 0);
		// A linked session file is trimmed where it really is.
		const file = fs.realpathSync(session.file);
		const free = async () => {
			step("Replacing the session file", 1, false);
			return this.isFree(session.id);
		};
		const { bytes, keptBytes } = await this.trimmer.trim(file, session.id, free, { signal, onProgress: (label, fraction) => step(label, fraction) });
		return `Trimmed the session file from ${formatBytes(bytes)} to ${formatBytes(keptBytes ?? bytes)}.`;
	}

	dispose(): void {
		for (const { abort } of this.jobs.values()) abort.abort();
		this.changed.dispose();
	}
}

// Answers OMP Code's requests about the session this omp runs: how full its context is, and
// compacting it. The extension writes a file, and the hook's timer finds it on its next tick.
import * as fs from "node:fs";
import { CANCEL_SUFFIX, type CompactMethod, type ContextStats, type HookReply, type HookRequest, REPLY_SUFFIX, REQUEST_SUFFIX } from "../src/hookProtocol";

/** The parts of omp's extension context and API used here; older omp versions lack some. */
export interface RequestContext {
	cwd?: string;
	getContextUsage?(): { tokens?: number | null; contextWindow?: number } | undefined;
	getAsyncJobSnapshot?(): { running?: unknown[] } | null | undefined;
	compact?(options: { mode: CompactMethod; signal: AbortSignal; suppressContinuation: boolean; onError(err: unknown): void }): Promise<void>;
	sessionManager?: {
		getBranch?(): { type?: string; configured?: unknown }[];
		getSessionId?(): string;
		getSessionFile?(): string | undefined;
		getCwd?(): string;
	};
}
export interface RequestApi {
	getThinkingLevel?(): string | undefined;
	setThinkingLevel?(level: string): void;
}

/**
 * omp caps a handoff at 16,384 output tokens, thinking included, and fails it when it runs out
 * (can1357/oh-my-pi#23916). At `max` thinking there is little left for the document.
 */
const HANDOFF_THINKING = "low";
const LOW_THINKING: ReadonlySet<string> = new Set(["off", "minimal", "low"]);
/** A handoff keeps the most. The others make no use of that cap: archived images, then a plain summary. */
const METHODS: readonly CompactMethod[] = ["handoff", "snapcompact", "soft"];

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export class RequestServer {
	private running: { id: string; abort: AbortController } | undefined;

	constructor(
		private readonly api: RequestApi,
		private readonly context: () => RequestContext | undefined,
		/** Whether the agent waits for a prompt, with no turn to cut off. */
		private readonly idle: () => boolean,
	) {}

	/** Takes a waiting request or cancellation. `base` is the terminal's record path without `.json`. */
	poll(base: string): void {
		if (this.running && take(`${base}${CANCEL_SUFFIX}`) === this.running.id) this.running.abort.abort();
		const text = take(`${base}${REQUEST_SUFFIX}`);
		if (!text) return;
		let request: HookRequest;
		try {
			request = JSON.parse(text);
		} catch {
			return;
		}
		if (typeof request?.id !== "string") return;
		const reply = (r: Omit<HookReply, "id">) => writeReply(base, { id: request.id, ...r });
		if (request.op === "stats") reply({ status: "done", stats: this.stats() });
		else if (request.op !== "compact") reply({ status: "failed", error: "This omp session does not know that request." });
		else if (this.running) reply({ status: "failed", error: "A compaction is already running." });
		else if (!this.idle()) reply({ status: "failed", error: "The agent is working. Compact it once it is idle." });
		else {
			const abort = new AbortController();
			this.running = { id: request.id, abort };
			void this.compact(abort.signal, reply)
				.catch((err) => reply({ status: "failed", error: errorText(err) }))
				.finally(() => {
					this.running = undefined;
				});
		}
	}

	private stats(): ContextStats {
		const ctx = this.context();
		const stats: ContextStats = {};
		try {
			const usage = ctx?.getContextUsage?.();
			if (typeof usage?.tokens === "number") stats.tokens = usage.tokens;
			if (typeof usage?.contextWindow === "number") stats.window = usage.contextWindow;
			const jobs = ctx?.getAsyncJobSnapshot?.()?.running?.length;
			if (jobs !== undefined) stats.jobs = jobs;
		} catch {
			// Whatever omp could not tell stays out.
		}
		return stats;
	}

	private async compact(signal: AbortSignal, reply: (r: Omit<HookReply, "id">) => void): Promise<void> {
		const ctx = this.context();
		if (!ctx?.compact) {
			reply({ status: "failed", error: "This omp version cannot compact from an extension. Update omp and restart the session." });
			return;
		}
		const errors: string[] = [];
		const failed = () => (errors.length ? { error: errors.join(" · ") } : {});
		for (const method of METHODS) {
			reply({ status: "running", method, ...failed() });
			const failure = await this.attempt(ctx, method, signal);
			if (signal.aborted) {
				// A cancel that came too late to stop the last step still leaves a compacted session.
				reply(failure === undefined ? { status: "done", method, stats: this.stats(), ...failed() } : { status: "cancelled" });
				return;
			}
			if (failure === undefined) {
				reply({ status: "done", method, stats: this.stats(), ...failed() });
				return;
			}
			if (/nothing to compact|already compacted/i.test(failure)) {
				reply({ status: "nothing", stats: this.stats() });
				return;
			}
			errors.push(`${method}: ${failure}`);
		}
		reply({ status: "failed", ...failed() });
	}

	/** Runs one compaction mode; returns why it failed, or undefined. */
	private async attempt(ctx: RequestContext, method: CompactMethod, signal: AbortSignal): Promise<string | undefined> {
		const restore = method === "handoff" ? this.lowerThinking(ctx) : undefined;
		let failure: string | undefined;
		try {
			// omp hands failures to onError, and rejects as well on some paths.
			await ctx.compact?.({
				mode: method,
				signal,
				suppressContinuation: true,
				onError: (err) => {
					failure = errorText(err);
				},
			});
		} catch (err) {
			failure ??= errorText(err);
		} finally {
			restore?.();
		}
		return failure;
	}

	/** Lowers this session's thinking level, and returns what puts it back. */
	private lowerThinking(ctx: RequestContext): (() => void) | undefined {
		const level = this.api.getThinkingLevel?.();
		if (!level || !this.api.setThinkingLevel || LOW_THINKING.has(level)) return undefined;
		// `auto` reports the level it currently resolves to; the session records what was chosen.
		const chosen = ctx.sessionManager?.getBranch?.().findLast((e) => e.type === "thinking_level_change")?.configured;
		this.api.setThinkingLevel(HANDOFF_THINKING);
		return () => this.api.setThinkingLevel?.(chosen === "auto" ? chosen : level);
	}
}

/** Reads and deletes a file; undefined when there is none. */
function take(file: string): string | undefined {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
	fs.rmSync(file, { force: true });
	return text;
}

function writeReply(base: string, reply: HookReply): void {
	const file = `${base}${REPLY_SUFFIX}`;
	const tmp = `${file}.${process.pid}.tmp`;
	try {
		fs.writeFileSync(tmp, JSON.stringify(reply));
		fs.renameSync(tmp, file);
	} catch {
		// Windows refuses to replace a file the extension is reading.
		fs.rmSync(tmp, { force: true });
		fs.writeFileSync(file, JSON.stringify(reply));
	}
}

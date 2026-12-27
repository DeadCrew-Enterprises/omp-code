import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { CANCEL_SUFFIX, type ContextStats, type HookReply, type HookRequest, REPLY_SUFFIX, REQUEST_SUFFIX } from "./hookProtocol";

/** The hook looks for requests a few times a second; a busy omp can take a little longer. */
const ANSWER_MS = 3000;
const POLL_MS = 150;

/** An omp started before this version of the extension runs a hook that takes no requests. */
export class HookSilent extends Error {
	constructor() {
		super("This session's omp does not answer. It was probably started by an older OMP Code: restart it once, then try again.");
	}
}

interface CompactOptions {
	signal: AbortSignal;
	/** Whether the omp still runs. */
	alive: () => boolean;
	/** Called with each compaction mode omp starts on. */
	onReply?: (reply: HookReply) => void;
}

/** Asks the hook inside one omp terminal; `key` names the terminal's files in `dir`. */
export class HookClient {
	/** The last exchange per terminal: they share one request and one reply file, so they take turns. */
	private readonly last = new Map<string, Promise<unknown>>();

	constructor(
		private readonly dir: () => string,
		private readonly answerMs = ANSWER_MS,
	) {}

	private exclusive<T>(key: string, exchange: () => Promise<T>): Promise<T> {
		const next = (this.last.get(key) ?? Promise.resolve()).then(exchange);
		this.last.set(key, next.catch(() => undefined));
		return next;
	}

	/** Context usage and running background jobs, or undefined when the hook does not answer. */
	stats(key: string): Promise<ContextStats | undefined> {
		return this.exclusive(key, () => this.askStats(key));
	}

	private async askStats(key: string): Promise<ContextStats | undefined> {
		const id = this.send(key, "stats");
		const reply = await this.wait(key, id, Date.now() + this.answerMs);
		if (!reply) this.withdraw(key);
		return reply?.stats;
	}

	/**
	 * Compacts the session in place and resolves with the final reply. Aborting the signal asks the
	 * hook to stop; its reply then says whether it did.
	 */
	compact(key: string, opts: CompactOptions): Promise<HookReply> {
		return this.exclusive(key, () => this.askCompact(key, opts));
	}

	private async askCompact(key: string, opts: CompactOptions): Promise<HookReply> {
		const id = this.send(key, "compact");
		let reply = await this.wait(key, id, Date.now() + this.answerMs);
		if (!reply) {
			this.withdraw(key);
			throw new HookSilent();
		}
		let cancelled = false;
		let method: string | undefined;
		while (reply.status === "running") {
			if (reply.method !== method) {
				method = reply.method;
				opts.onReply?.(reply);
			}
			if (opts.signal.aborted && !cancelled) {
				cancelled = true;
				fs.writeFileSync(this.file(key, CANCEL_SUFFIX), id);
			}
			if (!opts.alive()) throw new Error("omp ended before the compaction finished.");
			await sleep(POLL_MS);
			reply = this.read(key, id) ?? reply;
		}
		fs.rmSync(this.file(key, CANCEL_SUFFIX), { force: true });
		return reply;
	}

	private file(key: string, suffix: string): string {
		return path.join(this.dir(), `${key}${suffix}`);
	}

	private send(key: string, op: HookRequest["op"]): string {
		const request: HookRequest = { id: crypto.randomUUID(), op };
		const file = this.file(key, REQUEST_SUFFIX);
		// Moved into place, so the hook never takes a half-written request.
		const tmp = `${file}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify(request));
		fs.renameSync(tmp, file);
		return request.id;
	}

	/** Takes back a request nobody answered, so that a hook does not act on it much later. */
	private withdraw(key: string): void {
		fs.rmSync(this.file(key, REQUEST_SUFFIX), { force: true });
	}

	private async wait(key: string, id: string, deadline: number): Promise<HookReply | undefined> {
		for (;;) {
			const reply = this.read(key, id);
			if (reply || Date.now() >= deadline) return reply;
			await sleep(POLL_MS);
		}
	}

	private read(key: string, id: string): HookReply | undefined {
		try {
			const reply: HookReply = JSON.parse(fs.readFileSync(this.file(key, REPLY_SUFFIX), "utf8"));
			return reply?.id === id ? reply : undefined;
		} catch {
			return undefined;
		}
	}
}

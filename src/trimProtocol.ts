// What OMP Code and the trim worker say to each other. The worker (`hook/session-trim.ts`) runs
// inside a short-lived omp process. No `vscode` import: the worker bundles this.

/** Env var holding the {@link TrimRequest} as JSON. */
export const TRIM_REQUEST_ENV = "OMP_CODE_TRIM_REQUEST";
/** Starts each line the worker prints for the extension; omp prints lines of its own beside them. */
export const WORKER_PREFIX = "\u001eOMP-CODE ";

export interface TrimRequest {
	/** `inspect` only reads. `trim` also writes the trimmed copy to `out` and checks it. */
	mode: "inspect" | "trim";
	file: string;
	out?: string;
}

/** What a session file holds, and what trimming it would leave. */
export interface SessionStats {
	bytes: number;
	prompts: number;
	replies: number;
	toolCalls: number;
	compactions: number;
	/** Context tokens the latest compactions left, newest last. */
	compactedTo: number[];
	/** Size after a trim; absent when nothing can be trimmed. */
	keptBytes?: number;
	/** Why it cannot be trimmed as it is: it has no compaction every model can read. */
	needsCompact?: boolean;
	/** Its newest compaction works on OpenAI models only, so a trim keeps the history before it. */
	olderKept?: boolean;
}

export type WorkerMessage =
	| { type: "progress"; label: string; fraction: number }
	| { type: "done"; stats: SessionStats }
	/** The file cannot be handled safely; nothing was changed. */
	| { type: "refused"; reason: string };

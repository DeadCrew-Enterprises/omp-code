// What OMP Code and its omp-side hook say to each other about one terminal, as files beside the
// terminal's record in `<agentDir>/vscode-terminals`. No `vscode` import: the hook bundles this.

/** The extension writes `<key>.request`; the hook takes it (deletes it) and answers in `<key>.reply`. */
export const REQUEST_SUFFIX = ".request";
/** Holds the id of a running request to stop. */
export const CANCEL_SUFFIX = ".cancel";
export const REPLY_SUFFIX = ".reply";

export interface HookRequest {
	id: string;
	/** `stats`: context usage and background jobs. `compact`: shrink the context in place. */
	op: "stats" | "compact";
}

/** omp's compaction modes the hook uses, in the order it tries them. */
export type CompactMethod = "handoff" | "snapcompact" | "soft";

export interface ContextStats {
	/** Context tokens in use, and the model's window. */
	tokens?: number;
	window?: number;
	/** Background jobs still running, which a restart would end. */
	jobs?: number;
}

export interface HookReply {
	id: string;
	/** `nothing`: omp found nothing to compact. */
	status: "running" | "done" | "nothing" | "cancelled" | "failed";
	/** The compaction mode running, or the one that finished. */
	method?: CompactMethod;
	/** Why it failed; with any other status, why the modes tried before this one did. */
	error?: string;
	stats?: ContextStats;
}

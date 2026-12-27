import * as vscode from "vscode";

/** What about a session has grown past its limit. */
export type SessionWarning = "memory" | "file";

export interface WarnLimits {
	/** Bytes; Infinity when the warning is off. */
	memory: number;
	file: number;
}

/** An empty omp already takes about 220 MB, and a fresh one with a compacted session about 300 MB. */
const DEFAULT_MEMORY_MB = 700;
const DEFAULT_FILE_MB = 250;

export function warnLimits(): WarnLimits {
	const config = vscode.workspace.getConfiguration("omp");
	const bytes = (key: string, fallback: number) => {
		const mb = config.get<number>(key, fallback);
		return mb > 0 ? mb * 1024 * 1024 : Number.POSITIVE_INFINITY;
	};
	return { memory: bytes("sessions.warnMemoryMB", DEFAULT_MEMORY_MB), file: bytes("sessions.warnFileMB", DEFAULT_FILE_MB) };
}

export function sessionWarnings(session: { size: number; memory?: number }, limits: WarnLimits): SessionWarning[] {
	const out: SessionWarning[] = [];
	if ((session.memory ?? 0) > limits.memory) out.push("memory");
	if (session.size > limits.file) out.push("file");
	return out;
}

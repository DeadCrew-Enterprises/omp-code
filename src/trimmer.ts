import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { swapIn } from "./backups";
import { ompExecutable } from "./config";
import { type SessionStats, TRIM_REQUEST_ENV, type TrimRequest, WORKER_PREFIX, type WorkerMessage } from "./trimProtocol";

export class Cancelled extends Error {
	constructor() {
		super("Cancelled");
	}
}

export interface WorkOptions {
	signal?: AbortSignal;
	onProgress?: (label: string, fraction: number) => void;
}

/** Runs the trim worker inside an omp process of its own; see `hook/session-trim.ts`. */
export class Trimmer {
	constructor(
		private readonly workerPath: string,
		private readonly executable: () => string = ompExecutable,
	) {}

	/** Reads what the session file holds. Safe while omp is running the session. */
	inspect(file: string, opts: WorkOptions = {}): Promise<SessionStats> {
		return this.work({ mode: "inspect", file }, opts);
	}

	/**
	 * Replaces a session file with a checked copy that lacks the history its last compaction made
	 * redundant. No omp may run the session; `free` is asked once more right before the swap. Until
	 * then, a failure or cancellation leaves the session untouched.
	 */
	async trim(file: string, id: string, free: () => Promise<boolean>, opts: WorkOptions = {}): Promise<SessionStats & { backup: string }> {
		const before = fs.statSync(file);
		const out = path.join(path.dirname(file), `.omp-trim-${id}.tmp`);
		// Left by a window that closed in the middle of a trim.
		fs.rmSync(out, { force: true });
		try {
			const stats = await this.work({ mode: "trim", file, out }, opts);
			if (!(await free())) throw new Error("The session was opened in omp meanwhile, so it was left as it is.");
			if (opts.signal?.aborted) throw new Cancelled();
			return { ...stats, backup: swapIn(file, out, before) };
		} finally {
			fs.rmSync(out, { force: true });
		}
	}

	private async work(request: TrimRequest, opts: WorkOptions): Promise<SessionStats> {
		if (opts.signal?.aborted) throw new Cancelled();
		// An empty agent directory: no settings, MCP servers or accounts, so omp starts fast and has no model to call.
		const home = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-code-trim-"));
		try {
			return await new Promise<SessionStats>((resolve, reject) => {
				const child = spawn(this.executable(), ["--mode", "rpc", "--offline", "--no-session", "--no-extensions", "--no-context-files", "-e", this.workerPath], {
					cwd: home,
					env: { ...process.env, PI_CODING_AGENT_DIR: home, [TRIM_REQUEST_ENV]: JSON.stringify(request) },
					// RPC mode waits for commands on stdin and none are sent.
					stdio: ["pipe", "pipe", "pipe"],
					windowsHide: true,
				});
				const cancel = () => child.kill("SIGKILL");
				opts.signal?.addEventListener("abort", cancel, { once: true });
				let result: WorkerMessage | undefined;
				let pending = "";
				let noise = "";
				child.stdin.on("error", () => {});
				child.stderr.on("data", (chunk) => (noise = (noise + chunk).slice(-2000)));
				child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
					const lines = (pending + chunk).split("\n");
					pending = lines.pop() ?? "";
					for (const line of lines) {
						if (!line.startsWith(WORKER_PREFIX)) {
							noise = `${noise}${line}\n`.slice(-2000);
							continue;
						}
						const message: WorkerMessage = JSON.parse(line.slice(WORKER_PREFIX.length));
						if (message.type === "progress") opts.onProgress?.(message.label, message.fraction);
						else {
							result = message;
							// The worker ends itself; this covers an omp that would go on starting up.
							child.kill("SIGKILL");
						}
					}
				});
				child.on("error", (err) => reject(new Error(`Could not start omp: ${err.message}`)));
				child.on("close", () => {
					opts.signal?.removeEventListener("abort", cancel);
					if (opts.signal?.aborted) reject(new Cancelled());
					else if (result?.type === "done") resolve(result.stats);
					else if (result?.type === "refused") reject(new Error(result.reason));
					else reject(new Error(`omp could not read the session. ${noise.trim().split("\n").at(-1) ?? ""}`.trim()));
				});
			});
		} finally {
			await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
		}
	}
}

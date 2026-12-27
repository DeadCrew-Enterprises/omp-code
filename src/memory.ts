import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as vscode from "vscode";
import { normPath } from "./config";

const PROBE_TIMEOUT_MS = 10_000;

function run(command: string, args: string[]): Promise<string> {
	// A failing exit still prints the processes it found: one of them may have ended meanwhile.
	return new Promise((resolve) => execFile(command, args, { timeout: PROBE_TIMEOUT_MS, windowsHide: true, maxBuffer: 1 << 24 }, (_err, stdout) => resolve(stdout ?? "")));
}

/** Bytes by pid from `footprint --noCategories -f bytes`. */
export function parseFootprint(stdout: string): Map<number, number> {
	const found = new Map<number, number>();
	for (const m of stdout.matchAll(/\[(\d+)\]:[^\n]*?Footprint: (\d+) B/g)) found.set(Number(m[1]), Number(m[2]));
	return found;
}

/** Bytes by pid from lines of `<pid> <kilobytes>`. */
export function parseKilobytes(stdout: string): Map<number, number> {
	const found = new Map<number, number>();
	for (const m of stdout.matchAll(/^\s*(\d+)\s+(\d+)\s*$/gm)) found.set(Number(m[1]), Number(m[2]) * 1024);
	return found;
}

/** What a process alone uses, from `/proc/<pid>/smaps_rollup`: its share of shared pages, plus swap. */
export function parseSmaps(text: string): number | undefined {
	const kb = (name: string) => Number(new RegExp(`^${name}:\\s+(\\d+) kB`, "m").exec(text)?.[1] ?? 0);
	const total = kb("Pss") + kb("SwapPss");
	return total ? total * 1024 : undefined;
}

/**
 * The memory each process holds, as the system's own monitor shows it. Resident size (`ps`) is
 * only the fallback: it counts pages omp has given up that the system has not taken back yet,
 * which can double the figure.
 */
export async function processMemory(pids: readonly number[]): Promise<Map<number, number>> {
	if (!pids.length) return new Map();
	if (process.platform === "darwin") {
		const found = parseFootprint(await run("/usr/bin/footprint", ["--noCategories", "-f", "bytes", ...pids.flatMap((p) => ["-p", String(p)])]));
		if (found.size) return found;
	} else if (process.platform === "linux") {
		const found = new Map<number, number>();
		for (const pid of pids) {
			try {
				const bytes = parseSmaps(await fs.promises.readFile(`/proc/${pid}/smaps_rollup`, "utf8"));
				if (bytes) found.set(pid, bytes);
			} catch {
				// Ended, or not ours to read.
			}
		}
		if (found.size) return found;
	} else if (process.platform === "win32") {
		const script = `Get-Process -Id ${pids.join(",")} -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id) $([math]::Round($_.PrivateMemorySize64 / 1KB))" }`;
		return parseKilobytes(await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]));
	}
	return parseKilobytes(await run("ps", ["-o", "pid=,rss=", "-p", pids.join(",")]));
}

/** The process that has `file` open, for a session running outside this window. */
export async function processHolding(file: string): Promise<number | undefined> {
	if (process.platform === "win32") return undefined;
	const pid = Number((await run("lsof", ["-t", "--", file])).split("\n")[0]);
	return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

const POLL_MS = 30_000;

/** Memory of the omp processes in this window's terminals, measured while something shows it. */
export class MemoryMonitor implements vscode.Disposable {
	private byFile = new Map<string, number>();
	private readonly timer: NodeJS.Timeout;
	private measuring: Promise<void> | undefined;
	private readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChange = this.changed.event;

	constructor(
		private readonly open: () => Map<string, { pid?: number }>,
		private readonly needed: () => boolean,
		private readonly probe = processMemory,
	) {
		this.timer = setInterval(() => {
			if (this.needed()) void this.refresh();
		}, POLL_MS);
	}

	/** Bytes the session's omp holds; undefined when it is not open here or not measured yet. */
	of(sessionFile: string): number | undefined {
		return this.byFile.get(normPath(sessionFile));
	}

	/** Measures now. Calls made while a measurement runs share it. */
	refresh(): Promise<void> {
		this.measuring ??= this.measure().finally(() => {
			this.measuring = undefined;
		});
		return this.measuring;
	}

	private async measure(): Promise<void> {
		const pids = new Map<string, number>();
		for (const [file, { pid }] of this.open()) if (pid !== undefined) pids.set(file, pid);
		const bytes = await this.probe([...pids.values()]);
		const next = new Map<string, number>();
		for (const [file, pid] of pids) {
			const n = bytes.get(pid);
			if (n !== undefined) next.set(file, n);
		}
		this.byFile = next;
		this.changed.fire();
	}

	dispose(): void {
		clearInterval(this.timer);
		this.changed.dispose();
	}
}

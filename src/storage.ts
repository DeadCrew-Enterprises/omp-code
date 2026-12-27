import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { agentDir, ompEnv, ompExecutable } from "./config";

/** Bytes in a session's side directory: its subagents' transcripts and saved tool output. */
export async function directorySize(dir: string): Promise<number> {
	let entries: fs.Dirent[];
	try {
		entries = await fs.promises.readdir(dir, { withFileTypes: true });
	} catch {
		return 0;
	}
	const sizes = await Promise.all(
		entries.map(async (e) => {
			const file = path.join(dir, e.name);
			if (e.isDirectory()) return directorySize(file);
			// Deleted meanwhile counts as nothing.
			return e.isFile() ? (await fs.promises.stat(file).catch(() => undefined))?.size ?? 0 : 0;
		}),
	);
	return sizes.reduce((a, b) => a + b, 0);
}

export interface UnusedImages {
	files: number;
	bytes: number;
}

/** What `omp gc --json --blobs` found, or deleted. */
export function parseBlobGc(stdout: string): UnusedImages {
	const blobs = JSON.parse(stdout)?.blobs;
	if (typeof blobs?.bytes !== "number") throw new Error("omp did not report its unused images.");
	return { files: blobs.deleted || blobs.wouldDelete || 0, bytes: blobs.bytes };
}

/**
 * Images and attachments that no omp session refers to any more. omp decides which: it reads every
 * session, spares recent files, and allows one collection at a time.
 */
export function unusedImages(apply: boolean): Promise<UnusedImages> {
	return new Promise((resolve, reject) => {
		const args = ["gc", "--json", "--blobs", "--agent-dir", agentDir(), ...(apply ? ["--apply"] : [])];
		execFile(ompExecutable(), args, { timeout: 10 * 60_000, windowsHide: true, maxBuffer: 1 << 26, env: ompEnv() }, (err, stdout, stderr) => {
			try {
				resolve(parseBlobGc(stdout));
			} catch (parseError) {
				reject(err ? new Error(stderr.trim().split("\n").at(-1) || err.message) : parseError);
			}
		});
	});
}

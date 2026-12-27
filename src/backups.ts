import * as fs from "node:fs";
import * as path from "node:path";
import { agentDir } from "./config";

/** Where a trim keeps the originals. Outside `sessions`, so omp does not list them as sessions. */
export function backupsDir(): string {
	return path.join(agentDir(), "session-backups");
}

export interface Backup {
	file: string;
	bytes: number;
}

/** Trim backups: of one session file, or every one. */
export function listBackups(sessionFile?: string, root = backupsDir()): Backup[] {
	const found: Backup[] = [];
	const bucket = sessionFile && path.basename(path.dirname(sessionFile));
	const prefix = sessionFile ? `${path.basename(sessionFile)}.` : "";
	let buckets: string[];
	try {
		buckets = bucket ? [bucket] : fs.readdirSync(root, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? [d.name] : []));
	} catch {
		return found;
	}
	for (const name of buckets) {
		let files: string[];
		try {
			files = fs.readdirSync(path.join(root, name));
		} catch {
			continue;
		}
		for (const f of files) {
			if (!f.includes(".jsonl.") || !f.startsWith(prefix)) continue;
			const file = path.join(root, name, f);
			try {
				found.push({ file, bytes: fs.statSync(file).size });
			} catch {
				// Deleted meanwhile.
			}
		}
	}
	return found;
}

export function deleteBackups(backups: readonly Backup[]): void {
	for (const b of backups) {
		fs.rmSync(b.file, { force: true });
		try {
			fs.rmdirSync(path.dirname(b.file));
		} catch {
			// Other backups are left in it.
		}
	}
}

/** The file changed since it was read, so the trimmed copy no longer matches it. */
export class SessionChanged extends Error {
	constructor() {
		super("The session was written to meanwhile, so it was left as it is.");
	}
}

/**
 * Puts `trimmed` in the place of `file` and keeps the original as a backup, whose path it returns.
 * The original stays at its own path until the final rename replaces it in one step.
 */
export function swapIn(file: string, trimmed: string, before: fs.Stats, root = backupsDir(), now = new Date()): string {
	const current = fs.statSync(file);
	if (current.size !== before.size || current.mtimeMs !== before.mtimeMs) throw new SessionChanged();
	const backup = path.join(root, path.basename(path.dirname(file)), `${path.basename(file)}.${now.toISOString().replace(/[:.]/g, "-")}`);
	fs.mkdirSync(path.dirname(backup), { recursive: true, mode: 0o700 });
	try {
		fs.linkSync(file, backup);
	} catch {
		// No hard links on this file system.
		fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
	}
	try {
		// Keeps the session's place in lists sorted by time.
		fs.utimesSync(trimmed, before.atime, before.mtime);
		fs.renameSync(trimmed, file);
	} catch (err) {
		fs.rmSync(backup, { force: true });
		throw err;
	}
	return backup;
}

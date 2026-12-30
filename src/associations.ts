import * as vscode from "vscode";
import { normPath } from "./config";

/** Workspace state key: session ids this workspace has shown or opened. */
export const ASSOCIATIONS_KEY = "omp.workspaceSessions";
/** Global state key: where each associated session's workspace was, so it survives a storage change. */
export const REMEMBERED_KEY = "omp.associationsBySession";

interface Remembered {
	/** The saved `.code-workspace` file, when the workspace had one. */
	workspaceFile?: string;
	/** The workspace's folders when it was last associated. */
	folders: string[];
}

function workspaceNow(): { file?: string; folders: string[] } {
	const file = vscode.workspace.workspaceFile;
	return {
		file: file && file.scheme === "file" ? normPath(file.fsPath) : undefined,
		folders: (vscode.workspace.workspaceFolders ?? []).map((f) => normPath(f.uri.fsPath)),
	};
}

/** Whether a saved association belongs to the workspace open now. */
function matches(entry: Remembered | undefined, now: { file?: string; folders: string[] }): boolean {
	if (!entry) return false;
	if (now.file && entry.workspaceFile) return normPath(entry.workspaceFile) === now.file;
	// An untitled workspace saved to a file gets new storage; match its folders.
	return entry.folders.map(normPath).some((folder) => now.folders.includes(folder));
}

/**
 * Sessions the workspace is associated with, by session id, so a session stays in this
 * workspace's sidebar when omp moves it to a home directory outside the workspace folders
 * (`/move`) or the folder is removed from the workspace, including across a workspace save
 * that gives it new storage. The id survives the move even though the session file moves buckets.
 */
export class SessionAssociations {
	private ids: Set<string> | undefined;
	private remembered: Record<string, Remembered> | undefined;

	constructor(private readonly ctx: vscode.ExtensionContext) {}

	private loadRemembered(): Record<string, Remembered> {
		if (!this.remembered) {
			const stored = this.ctx.globalState.get<unknown>(REMEMBERED_KEY);
			const out: Record<string, Remembered> = {};
			if (stored && typeof stored === "object" && !Array.isArray(stored)) {
				for (const [id, value] of Object.entries(stored)) {
					if (!value || typeof value !== "object") continue;
					const workspaceFile = "workspaceFile" in value && typeof value.workspaceFile === "string" ? value.workspaceFile : undefined;
					const folders = "folders" in value && Array.isArray(value.folders) ? value.folders.filter((f: unknown): f is string => typeof f === "string") : [];
					out[id] = workspaceFile ? { workspaceFile, folders } : { folders };
				}
			}
			this.remembered = out;
		}
		return this.remembered;
	}

	private load(): Set<string> {
		if (!this.ids) {
			const stored = this.ctx.workspaceState.get<unknown>(ASSOCIATIONS_KEY);
			const list = Array.isArray(stored) ? stored : [];
			this.ids = new Set(list.filter((id): id is string => typeof id === "string" && id.length > 0));
			const now = workspaceNow();
			const remembered = this.loadRemembered();
			for (const [id, entry] of Object.entries(remembered)) {
				if (matches(entry, now)) this.ids.add(id);
			}
		}
		return this.ids;
	}

	all(): ReadonlySet<string> {
		return this.load();
	}

	has(id: string | undefined): boolean {
		return !!id && this.load().has(id);
	}

	/** Remembers any session ids not already associated with this workspace. */
	track(ids: Iterable<string | undefined>): boolean {
		const set = this.load();
		const added: string[] = [];
		for (const id of ids) {
			if (!id || set.has(id)) continue;
			set.add(id);
			added.push(id);
		}
		if (!added.length) return false;
		void this.ctx.workspaceState.update(ASSOCIATIONS_KEY, [...set]);
		const remembered = this.loadRemembered();
		const now = workspaceNow();
		for (const id of added) remembered[id] = { ...(now.file ? { workspaceFile: now.file } : {}), folders: now.folders };
		void this.ctx.globalState.update(REMEMBERED_KEY, remembered);
		return true;
	}

	/** Updates the remembered workspace of every associated session, e.g. after folders change. */
	remember(): void {
		const set = this.load();
		if (!set.size) return;
		const remembered = this.loadRemembered();
		const now = workspaceNow();
		for (const id of set) remembered[id] = { ...(now.file ? { workspaceFile: now.file } : {}), folders: now.folders };
		void this.ctx.globalState.update(REMEMBERED_KEY, remembered);
	}

	/** Drops a deleted session from this workspace's associations. */
	forget(id: string): void {
		const set = this.load();
		const remembered = this.loadRemembered();
		const hadRemembered = id in remembered;
		if (hadRemembered) delete remembered[id];
		const changed = set.delete(id);
		if (changed) void this.ctx.workspaceState.update(ASSOCIATIONS_KEY, [...set]);
		if (hadRemembered) void this.ctx.globalState.update(REMEMBERED_KEY, remembered);
	}
}

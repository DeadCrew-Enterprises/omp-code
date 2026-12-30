import assert = require("node:assert/strict");
import { test } from "node:test";
import * as vscode from "vscode";
import { ASSOCIATIONS_KEY, SessionAssociations } from "../src/associations";

function makeAssociations(globalStore = new Map<string, unknown>(), initial?: unknown) {
	const store = new Map<string, unknown>();
	if (initial !== undefined) store.set(ASSOCIATIONS_KEY, initial);
	const ctx = {
		globalState: { get: (key: string) => globalStore.get(key), update: async (key: string, value: unknown) => void globalStore.set(key, value) },
		workspaceState: {
			get: (key: string) => store.get(key),
			update: async (key: string, value: unknown) => void store.set(key, value),
		},
	} as unknown as vscode.ExtensionContext;
	return { store, globalStore, associations: new SessionAssociations(ctx) };
}

const root = (fsPath: string, index: number) => ({ uri: vscode.Uri.file(fsPath), name: fsPath, index });

test("tracks session ids across reads and drops deleted sessions", () => {
	const { store, associations } = makeAssociations();
	assert.equal(associations.has("a"), false);
	assert.equal(associations.track(["a", undefined, "b", "a"]), true);
	assert.equal(associations.track(["a"]), false, "unchanged ids do not rewrite workspace state");
	assert.deepEqual(store.get(ASSOCIATIONS_KEY), ["a", "b"]);
	assert.equal(associations.has("b"), true);
	associations.forget("a");
	assert.deepEqual(store.get(ASSOCIATIONS_KEY), ["b"]);
});

test("ignores malformed stored values", () => {
	const { associations } = makeAssociations(undefined, ["ok", 7, "", null]);
	assert.equal(associations.has("ok"), true);
	assert.equal(associations.has("7"), false);
	assert.equal(associations.track(["new"]), true);
});

test("survives a workspace save to new storage, and follows a removed folder", () => {
	const workspace = vscode.workspace as unknown as { workspaceFolders: unknown[] | undefined; workspaceFile: unknown };
	const saved = { folders: workspace.workspaceFolders, file: workspace.workspaceFile };
	try {
		const globalStore = new Map<string, unknown>();
		workspace.workspaceFolders = [root("/w/api", 0), root("/w/other", 1)];
		workspace.workspaceFile = vscode.Uri.file("/w/untitled-placeholder");
		// An untitled workspace has no file path to rely on.
		workspace.workspaceFile = { scheme: "untitled", fsPath: "Untitled-1" };
		const before = makeAssociations(globalStore).associations;
		before.track(["s1"]);
		// A folder is removed before the workspace is saved to a new file and gets new storage.
		workspace.workspaceFolders = [root("/w/other", 0)];
		before.remember();
		workspace.workspaceFile = vscode.Uri.file("/w/proj.code-workspace");
		const afterSave = makeAssociations(globalStore).associations;
		assert.equal(afterSave.has("s1"), true);
		afterSave.remember();
		// Another saved workspace that happens to share /w/other does not inherit it.
		workspace.workspaceFile = vscode.Uri.file("/w/other.code-workspace");
		const sibling = makeAssociations(globalStore).associations;
		assert.equal(sibling.has("s1"), false);
	} finally {
		workspace.workspaceFolders = saved.folders;
		workspace.workspaceFile = saved.file;
	}
});

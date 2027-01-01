import assert = require("node:assert/strict");
import * as path from "node:path";
import { afterEach, test } from "node:test";
import { setImmediate as immediate } from "node:timers/promises";
import * as vscode from "vscode";
import { SessionAssociations } from "../src/associations";
import type { SessionIndex } from "../src/sessions";
import { SessionGroups } from "../src/sessionGroups";
import type { StartingSession, TerminalTracker } from "../src/tracker";
import type { UsageService } from "../src/usage";
import { OmpViewProvider, workspaceSessions } from "../src/views";

const testing = (vscode as unknown as { __testing: { reset: () => void; values: Map<string, unknown> } }).__testing;
afterEach(() => testing.reset());

/** No session's memory is known. */
const noMemory = { of: () => undefined, refresh: async () => {}, onDidChange: new vscode.EventEmitter<void>().event };

/** The page of the last provider asked for its items. */
let html = "";

/** The session list a provider posts for `sessions`, with `archived` session ids archived. */
async function postedItems(
	sessions: { id: string; cwd: string; size?: number }[],
	archived: string[] = [],
	options: { starts?: StartingSession[]; queued?: { cwd: string; sessionFile: string }[]; history?: Promise<void>; send?: (receive: (m: unknown) => void) => void; cancel?: (key: string) => void; focus?: (key: string) => void; store?: Map<string, unknown> } = {},
) {
	const list = sessions.map((s) => ({ ...s, file: path.join(s.cwd, `${s.id}.jsonl`), title: s.id, empty: false, created: 1, modified: 1 }));
	const index = { ensure: async () => options.history, ready: async () => options.history, list: () => list, find: (file: string) => list.find((s) => s.file === file), onDidChange: new vscode.EventEmitter<void>().event } as unknown as SessionIndex;
	const starts = options.starts ?? [];
	const tracker = {
		openSessions: () => new Map(starts.flatMap((s) => s.sessionFile ? [[s.sessionFile, { ...s, launching: true }]] : [])),
		queuedSessions: () => new Map(options.queued?.map((s) => [s.sessionFile, s])),
		startingSessions: () => starts,
		cancelLaunch: options.cancel,
		focusLaunch: options.focus,
		onDidChange: new vscode.EventEmitter<void>().event,
	} as unknown as TerminalTracker;
	const usage = { current: undefined, refresh: async () => {}, onDidChange: new vscode.EventEmitter<never>().event } as unknown as UsageService;
	const store = options.store ?? new Map<string, unknown>();
	const ctx = {
		globalState: { get: () => undefined, update: async () => {} },
		workspaceState: { get: (key: string) => store.get(key), update: async (key: string, value: unknown) => void store.set(key, value) },
	} as unknown as vscode.ExtensionContext;
	const groups = new SessionGroups(ctx);
	const associations = new SessionAssociations(ctx);
	for (const id of archived) groups.archive(id);
	const provider = new OmpViewProvider(index, tracker, usage, groups, associations, () => {}, () => {}, noMemory, () => {});
	const posted: { type?: string; items?: { id?: string; detail: string; state?: string; archived?: boolean; launch?: Pick<StartingSession, "key" | "startedAt"> }[] }[] = [];
	let receive: ((m: unknown) => void) | undefined;
	const view = {
		visible: true,
		webview: {
			options: {},
			html: "",
			postMessage: async (m: (typeof posted)[number]) => void posted.push(m),
			onDidReceiveMessage: (handler: (m: unknown) => void) => {
				receive = handler;
				return { dispose() {} };
			},
		},
		onDidChangeVisibility: () => ({ dispose() {} }),
		onDidDispose: () => ({ dispose() {} }),
	} as unknown as vscode.WebviewView;
	try {
		provider.resolveWebviewView(view);
		receive?.({ type: "ready" });
		await immediate();
		html = view.webview.html;
		if (receive) options.send?.(receive);
		return posted.findLast((m) => m.type === "sessions")?.items ?? [];
	} finally {
		provider.dispose();
	}
}

test("the webview script parses", async () => {
	await postedItems([{ id: "a", cwd: path.join(path.sep, "w") }]);
	const script = /<script[^>]*>([\s\S]*)<\/script>/.exec(html)?.[1];
	assert.ok(script, "webview has a script");
	assert.doesNotThrow(() => new Function(script));
});

test("a row warns about a large session file without its size, which changes all the time", async () => {
	const items = (await postedItems([{ id: "a", cwd: "/w", size: 251 * 1024 * 1024 }, { id: "b", cwd: "/w", size: 5 }])) as { id: string; warn?: string[] }[];
	assert.deepEqual(items.map((s) => [s.id, s.warn]), [["a", ["file"]], ["b", undefined]]);
	assert.ok(!JSON.stringify(items).includes(String(251 * 1024 * 1024)));
});

test("the sidebar receives startup times for saved and new sessions and targets the launch key", async () => {
	const cwd = path.resolve("worktree");
	const starts = [
		{ key: "resume", startedAt: 100, cwd, sessionFile: path.join(cwd, "saved.jsonl") },
		{ key: "fresh", startedAt: 200, cwd },
	];
	const actions: string[] = [];
	const items = await postedItems([{ id: "saved", cwd }], [], {
		starts,
		focus: (key) => actions.push(`focus ${key}`),
		cancel: (key) => actions.push(`cancel ${key}`),
		send: (receive) => {
			receive({ type: "focus-launch", key: "fresh" });
			receive({ type: "cancel-launch", key: "resume" });
			receive({ type: "cancel-launch", key: 100 });
		},
	});
	assert.deepEqual(items.map((s) => [s.id, s.launch]), [
		["saved", { key: "resume", startedAt: 100 }],
		[undefined, { key: "fresh", startedAt: 200 }],
	]);
	assert.deepEqual(actions, ["focus fresh", "cancel resume"]);
});

test("queued and starting sessions reach the sidebar before the history scan finishes", async () => {
	const cwd = path.resolve("worktree");
	const items = await postedItems([{ id: "queued", cwd }, { id: "starting", cwd }, { id: "closed", cwd }], [], {
		queued: [{ cwd, sessionFile: path.join(cwd, "queued.jsonl") }],
		starts: [{ key: "terminal", startedAt: 100, cwd, sessionFile: path.join(cwd, "starting.jsonl") }],
		history: new Promise(() => {}),
	});
	assert.deepEqual(items.map((s) => [s.id, s.state]), [["queued", "queued"], ["starting", "launching"]]);
});

const root = (fsPath: string, index: number) => ({ uri: vscode.Uri.file(fsPath), name: path.basename(fsPath), index });

test("hovering, focusing or selecting a session row changes its colours only, so nothing in it moves", async () => {
	await postedItems([{ id: "a", cwd: "/w" }]);
	const css = html.slice(html.indexOf("<style>"), html.indexOf("</style>")).replace(/\/\*[\s\S]*?\*\//g, "");
	const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, selector]) => /\.(item|session-row)[\w.-]*:(hover|focus|active)/.test(selector));
	assert.ok(rules.length >= 2, "the page has such rules");
	const changed = rules.flatMap(([, , body]) => body.split(";").map((d) => d.split(":")[0].trim()).filter(Boolean));
	assert.deepEqual([...new Set(changed)].sort(), ["background", "outline", "outline-offset"]);
});

test("with several root folders a row names its root, so sessions at two roots do not look alike", async () => {
	const api = path.join(path.sep, "w", "api");
	const web = path.join(path.sep, "w", "web");
	(vscode.workspace as unknown as { workspaceFolders: unknown[] }).workspaceFolders = [root(api, 0), root(web, 1)];
	const items = await postedItems([{ id: "a", cwd: api }, { id: "b", cwd: web }, { id: "c", cwd: path.join(web, "tools") }], ["b"]);
	assert.deepEqual(
		items.map((s) => [s.id, s.detail, !!s.archived]),
		[["a", "api", false], ["b", "web", true], ["c", path.join("web", "tools"), false]],
	);
});

test("a session created in a workspace folder stays listed after that folder is removed and the window reopens", async () => {
	const folder = path.join(path.sep, "w", "api");
	const other = path.join(path.sep, "w", "other");
	const store = new Map<string, unknown>();
	(vscode.workspace as unknown as { workspaceFolders: unknown[] }).workspaceFolders = [root(folder, 0)];
	const before = await postedItems([{ id: "s1", cwd: path.join(folder, "pkg") }], [], { store });
	assert.deepEqual(before.map((s) => s.id), ["s1"]);
	// The folder is removed from the workspace; the session's home is no longer in it.
	(vscode.workspace as unknown as { workspaceFolders: unknown[] }).workspaceFolders = [root(other, 0)];
	const after = await postedItems([{ id: "s1", cwd: path.join(folder, "pkg") }], [], { store });
	assert.deepEqual(after.map((s) => s.id), ["s1"]);
	// Saving and reopening the workspace uses the same persisted workspace state.
	const reopened = await postedItems([{ id: "s1", cwd: path.join(folder, "pkg") }], [], { store });
	assert.deepEqual(reopened.map((s) => s.id), ["s1"]);
});

test("hidePrompts drops closed sessions whose first prompt matches, but never an open one", () => {
	const folder = vscode.Uri.file(path.join(path.sep, "w"));
	(vscode.workspace as unknown as { workspaceFolders: unknown[] }).workspaceFolders = [{ uri: folder, name: "w", index: 0 }];
	const shown = { id: "shown", file: path.join(folder.fsPath, "shown.jsonl"), cwd: folder.fsPath, title: "Shown", prompt: "fix login", empty: false, created: 1, modified: 2, size: 1 };
	const hidden = { id: "hidden", file: path.join(folder.fsPath, "hidden.jsonl"), cwd: folder.fsPath, title: "Relay", prompt: "RELAY CONTEXT: task", empty: false, created: 1, modified: 1, size: 1 };
	const index = { list: () => [shown, hidden], predecessors: () => [] } as unknown as SessionIndex;
	testing.values.set("omp.sessions.hidePrompts", ["^RELAY CONTEXT: ", "not a regex ("]);
	try {
		assert.deepEqual(workspaceSessions(index).map((s) => s.id), ["shown"]);
		assert.deepEqual(
			workspaceSessions(index, new Set(), new Map([[hidden.file, {}]])).map((s) => s.id),
			["shown", "hidden"],
			"an open session stays visible",
		);
	} finally {
		testing.values.delete("omp.sessions.hidePrompts");
	}
});

test("a session this workspace opened stays listed after omp moves it outside every folder", () => {
	const api = path.join(path.sep, "w", "api");
	(vscode.workspace as unknown as { workspaceFolders: unknown[] }).workspaceFolders = [root(api, 0)];
	const list = [
		{ id: "moved", file: path.join(path.sep, "elsewhere", "moved.jsonl"), cwd: path.join(path.sep, "elsewhere"), title: "Moved", empty: false, created: 1, modified: 2, size: 1 },
		{ id: "other", file: path.join(path.sep, "elsewhere", "other.jsonl"), cwd: path.join(path.sep, "elsewhere"), title: "Other", empty: false, created: 1, modified: 1, size: 1 },
	];
	const index = { list: () => list, predecessors: () => [] } as unknown as SessionIndex;
	assert.deepEqual(
		workspaceSessions(index, new Set(["moved"])).map((s) => s.id),
		["moved"],
	);
});

test("with one root folder a row shows only the path under it", async () => {
	const api = path.join(path.sep, "w", "api");
	(vscode.workspace as unknown as { workspaceFolders: unknown[] }).workspaceFolders = [root(api, 0)];
	const items = await postedItems([{ id: "a", cwd: api }, { id: "c", cwd: path.join(api, "tools") }]);
	assert.deepEqual(items.map((s) => [s.id, s.detail]), [["a", ""], ["c", "tools"]]);
});

test("a reloaded webview gets the session list again even when no session changed", async () => {
	const session = { id: "s1", file: "/w/a.jsonl", cwd: "/w", title: "A", empty: false, created: 1, modified: 1 };
	const index = { ensure: async () => {}, ready: async () => {}, list: () => [session], onDidChange: new vscode.EventEmitter<void>().event } as unknown as SessionIndex;
	const tracker = { openSessions: () => new Map(), queuedSessions: () => new Map(), startingSessions: () => [], onDidChange: new vscode.EventEmitter<void>().event } as unknown as TerminalTracker;
	const usage = { current: undefined, refresh: async () => {}, onDidChange: new vscode.EventEmitter<never>().event } as unknown as UsageService;
	const store = new Map<string, unknown>();
	const ctx = {
		globalState: { get: () => undefined, update: async () => {} },
		workspaceState: {
			get: (key: string) => store.get(key),
			update: async (key: string, value: unknown) => void (value === undefined ? store.delete(key) : store.set(key, value)),
		},
	} as unknown as vscode.ExtensionContext;
	const groups = new SessionGroups(ctx);
	const associations = new SessionAssociations(ctx);
	const provider = new OmpViewProvider(index, tracker, usage, groups, associations, () => {}, () => {}, noMemory, () => {});
	const posted: { type?: string }[] = [];
	let receive: ((m: unknown) => void) | undefined;
	let visibility: (() => void) | undefined;
	const view = {
		visible: true,
		webview: {
			options: {},
			html: "",
			postMessage: async (m: { type?: string }) => void posted.push(m),
			onDidReceiveMessage: (handler: (m: unknown) => void) => {
				receive = handler;
				return { dispose() {} };
			},
		},
		onDidChangeVisibility: (handler: () => void) => {
			visibility = handler;
			return { dispose() {} };
		},
		onDidDispose: () => ({ dispose() {} }),
	} as unknown as vscode.WebviewView;
	const sessions = () => posted.filter((m) => m.type === "sessions").length;
	try {
		provider.resolveWebviewView(view);
		receive?.({ type: "ready" });
		await immediate();
		assert.equal(sessions(), 1);
		// Switching sidebar views reloads the webview, which starts over at "Loading...".
		receive?.({ type: "ready" });
		await immediate();
		assert.equal(sessions(), 2, "the reloaded webview is posted the list again");
		visibility?.();
		await immediate();
		assert.equal(sessions(), 3, "revealing the view posts again");
	} finally {
		provider.dispose();
	}
});

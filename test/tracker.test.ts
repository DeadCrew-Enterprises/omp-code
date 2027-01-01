import assert = require("node:assert/strict");
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import * as vscode from "vscode";
import { normPath } from "../src/config";
import { anyHeld, leaseHeld, readLease } from "../src/lease";
import { SessionIndex, type SessionInfo } from "../src/sessions";
import { SessionGroups } from "../src/sessionGroups";
import { type LaunchOptions, orphanedOmp, TerminalTracker, TERMINAL_ENV } from "../src/tracker";
import type { FakeTerminal } from "./editorArea";
import type { EditorArea } from "./editorArea";

/** State and controls the VS Code stub in `setup.ts` exposes. */
interface StubTesting {
	values: Map<string, unknown>;
	updates: { key: string; value: unknown; target: number | undefined }[];
	commands: string[];
	area: EditorArea;
	terminals: unknown[];
	created: unknown[];
	configurationChanged: (section: string) => void;
	failUpdates: (err: Error | undefined) => void;
	reset: () => void;
}
const stubModule = vscode as unknown as { __testing: StubTesting };
const testing = stubModule.__testing;
const workspace = vscode.workspace as unknown as { workspaceFile?: unknown; workspaceFolders?: unknown[] };
const TITLE_KEY = "terminal.integrated.tabs.title";
const SAVED_TITLE_KEY = "omp.terminalSessionTitle.previousWorkspaceTitle";
const SAVED_DESCRIPTION_KEY = "omp.terminalTabDescription.previousWorkspaceDescription";
const DESCRIPTION_KEY = "terminal.integrated.tabs.description";
const SEQUENCE = "${sequence}";
const PROCESS_TITLE = "${process}${separator}${sequence}";

/**
 * A tracker over a memento that records its writes, and its private title sync.
 * Unless `workspace` is false, it runs with a folder open, since an empty window skips the template.
 */
function titleTracker(opts: { workspace?: boolean } = {}) {
	if (opts.workspace !== false) workspace.workspaceFolders = [{ uri: vscode.Uri.file(path.join("/work")), name: "work", index: 0 }];
	const memento = new Map<string, unknown>();
	const mementoUpdates: { key: string; value: unknown }[] = [];
	const ctx = {
		workspaceState: {
			get: (key: string) => memento.get(key),
			update: async (key: string, value: unknown) => {
				mementoUpdates.push({ key, value });
				if (value === undefined) memento.delete(key);
				else memento.set(key, value);
			},
		},
		asAbsolutePath: (p: string) => path.join("/ext", ...p.split("/")),
	} as unknown as vscode.ExtensionContext;
	const t = new TerminalTracker(ctx, "hook.ts", index);
	const sync = () => (t as unknown as { syncTemplates(): Promise<void> }).syncTemplates();
	return { t, ctx, memento, mementoUpdates, sync };
}

const OLD = "C:\\s\\old.jsonl";
const NEW = "C:\\s\\new.jsonl";
const session = (file: string, id: string) => ({ file, id }) as SessionInfo;
// `old.jsonl` went on in `new.jsonl`, which `--resume old.jsonl` opens on omp 18.13.2+.
const index = {
	find: (file: string) => (file === OLD ? session(OLD, "old-id") : file === NEW ? session(NEW, "new-id") : undefined),
	continuations: (file: string) => (file === OLD ? [session(NEW, "new-id")] : []),
	predecessors: (file: string) => (file === NEW ? ["old-id"] : []),
} as unknown as SessionIndex;

const prompts: unknown[][] = [];
let answer: string | undefined;
Object.assign(vscode.window, {
	showWarningMessage: async (...args: unknown[]) => {
		prompts.push(args);
		return answer;
	},
});
afterEach(() => {
	prompts.length = 0;
	answer = undefined;
	testing.reset();
});

/** A tracker whose lease check is `isLeased` and whose launches are recorded instead of run. */
function tracker(isLeased: (ids: readonly string[]) => Promise<boolean>) {
	const asked: (readonly string[])[] = [];
	const launched: LaunchOptions[] = [];
	const ctx = { workspaceState: { get: () => undefined, update: async () => {} } } as unknown as vscode.ExtensionContext;
	const t = new TerminalTracker(ctx, "hook.ts", index, async (ids) => {
		asked.push(ids);
		return new Set(await isLeased(ids) ? ids : []);
	});
	Object.assign(t, { launch: (opts: LaunchOptions) => launched.push(opts) });
	return { t, asked, launched };
}

test("resuming a session another omp holds asks first, and Cancel launches nothing", async () => {
	const { t, asked, launched } = tracker(async () => true);
	await t.open({ sessionFile: OLD, cwd: "C:\\work" });
	assert.deepEqual(asked, [["old-id", "new-id"]], "asks about the file and the copies it went on in");
	assert.equal(prompts.length, 1);
	assert.equal(prompts[0][0], "This session is open in another omp process.");
	const options = prompts[0][1];
	assert.ok(options && typeof options === "object" && "modal" in options && options.modal === true, "modal");
	assert.deepEqual(prompts[0].slice(2), ["Open a fork"], "Cancel is the modal's own close button");
	assert.deepEqual(launched, []);
});

test("Open a fork resumes a held session as before", async () => {
	const { t, launched } = tracker(async () => true);
	answer = "Open a fork";
	await t.open({ sessionFile: NEW, cwd: "C:\\work", location: "panel" });
	assert.deepEqual(launched, [{ sessionFile: NEW, cwd: "C:\\work", location: "panel" }]);
});

test("a session no other omp holds, or whose lease check failed, resumes without a prompt", async () => {
	const { t, launched } = tracker(async () => false);
	await t.open({ sessionFile: OLD });
	assert.equal(prompts.length, 0);
	assert.deepEqual(launched, [{ sessionFile: OLD }]);
});

test("a session missing from the index and a new session launch without a lease check", async () => {
	const { t, asked, launched } = tracker(async () => true);
	await t.open({ sessionFile: "C:\\s\\unlisted.jsonl" });
	await t.open({ cwd: "C:\\work" });
	assert.deepEqual(asked, []);
	assert.equal(prompts.length, 0);
	assert.equal(launched.length, 2);
});

test("a second click during the lease check launches once", async () => {
	// lib is ES2022, which has no Promise.withResolvers.
	let release!: (held: boolean) => void;
	const lease = new Promise<boolean>((resolve) => (release = resolve));
	const { t, launched } = tracker(() => lease);
	const first = t.open({ sessionFile: OLD });
	await t.open({ sessionFile: OLD });
	release(false);
	await first;
	assert.equal(launched.length, 1);
});

test("anyHeld reads omp 18.16.0 lease output and rejects anything else", () => {
	const out = '{"held":["01a1a08a-9539-7185-8d1d-27be486a41d9"],"unknown":[]}\n';
	assert.equal(anyHeld(out, ["other", "01a1a08a-9539-7185-8d1d-27be486a41d9"]), true);
	assert.equal(anyHeld(out, ["other"]), false);
	assert.equal(anyHeld('{"held":[],"unknown":[]}', ["other"]), false);
	assert.throws(() => anyHeld("error: Unknown action lease", ["x"]), "an omp without the lease action");
	assert.throws(() => anyHeld("{}", ["x"]));
});

test("leaseHeld answers false when omp cannot run", async () => {
	const pathVar = process.env.PATH;
	process.env.PATH = "";
	try {
		assert.equal(await leaseHeld(["x"]), false);
	} finally {
		process.env.PATH = pathVar;
	}
});

test("terminalOf finds an open omp terminal by the session id or the omp pid its hook reported", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-tracker-"));
	try {
		const ctx = { workspaceState: { get: () => [], update: async () => {} } } as unknown as vscode.ExtensionContext;
		const t = new TerminalTracker(ctx, "hook.ts", index);
		const inner = t as unknown as { track(terminal: vscode.Terminal, key: string, cwd: string): unknown; applyMapFile(file: string): void };
		const [a, b, unreported] = ["a", "b", "unreported"].map((name) => ({ name }) as vscode.Terminal);
		for (const [key, terminal] of [["key-a", a], ["key-b", b], ["key-u", unreported]] as const) inner.track(terminal, key, "C:\\work");
		// What the hook writes. A record whose pid is not alive counts as stale, so a is this process.
		const report = (key: string, fields: Record<string, unknown>) => {
			const file = path.join(dir, `${key}.json`);
			fs.writeFileSync(file, JSON.stringify({ sessionFile: OLD, cwd: "C:\\work", state: "idle", ...fields }));
			inner.applyMapFile(file);
		};
		report("key-a", { pid: process.pid, sessionId: "id-a" });
		report("key-b", { sessionId: "id-b" });

		assert.equal(t.terminalOf("id-a", 1), a, "by session id");
		assert.equal(t.terminalOf("other", process.pid), a, "by omp pid");
		assert.equal(t.terminalOf("id-b", 1), b, "a record without a pid still names its session");
		assert.equal(t.terminalOf("other", 1), undefined, "neither");

		// The session in a terminal changes: /new, /resume, a fork. The record keeps its key and gets a new file.
		report("key-a", { pid: process.pid, sessionId: "id-a2", sessionFile: NEW });
		assert.equal(t.terminalOf("id-a", 1), undefined, "the old session is gone from it");
		assert.equal(t.terminalOf("id-a2", 1), a);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("an older hook reporting the old file after /move is followed by session id", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-tracker-"));
	try {
		const id = "01a25e79-863d-71f2-a29a-7049f80e7a10";
		const oldFile = "C:\\s\\booty\\booty-arch-common.jsonl";
		const newFile = "C:\\s\\booty-worktrees\\booty-arch-common.jsonl";
		const oldInfo = { file: oldFile, id, cwd: "C:\\booty", modified: 1000 } as SessionInfo;
		const newInfo = { file: newFile, id, cwd: "C:\\booty-worktrees", modified: 2000 } as SessionInfo;
		let moved = false;
		const movedIndex = {
			find: (file: string) => (!moved && file === oldFile ? oldInfo : moved && file === newFile ? newInfo : undefined),
			findById: (sessionId: string) => (sessionId === id ? (moved ? newInfo : oldInfo) : undefined),
			continuations: () => [],
			predecessors: () => [],
		} as unknown as SessionIndex;
		const updates: unknown[] = [];
		const ctx = {
			workspaceState: {
				get: () => [],
				update: async (_key: string, value: unknown) => void updates.push(value),
			},
		} as unknown as vscode.ExtensionContext;
		const t = new TerminalTracker(ctx, "hook.ts", movedIndex);
		const inner = t as unknown as { track(terminal: vscode.Terminal, key: string, cwd: string): void; applyMapFile(file: string): void };
		let shown = 0;
		const terminal = { name: "booty-arch-common", show: () => shown++ } as unknown as vscode.Terminal;
		inner.track(terminal, "old-hook", "C:\\booty");
		const mapFile = path.join(dir, "old-hook.json");
		fs.writeFileSync(mapFile, JSON.stringify({ pid: process.pid, sessionFile: oldFile, cwd: "C:\\booty", sessionId: id, state: "idle" }));
		inner.applyMapFile(mapFile);

		moved = true;
		const open = t.openSessions();
		assert.equal(open.has(normPath(oldFile)), false, "the old file is no longer the open session");
		assert.equal(open.get(normPath(newFile))?.sessionId, id);
		assert.equal(open.get(normPath(newFile))?.cwd, "C:\\booty-worktrees");

		await t.open({ sessionFile: newFile, cwd: "C:\\booty-worktrees" });
		assert.equal(shown, 1, "the live terminal is focused");
		assert.equal(prompts.length, 0, "no lease prompt for a session this window already owns");
		assert.equal(testing.terminals.length, 0, "nothing was launched");
		assert.ok(updates.some((u) => Array.isArray(u) && u.some((s) => (s as { sessionFile?: string }).sessionFile === newFile)), "the moved file is saved as open");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("orphanedOmp finds sessions whose window stopped beating, not fresh, hand-started, or dead ones", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-orphans-"));
	const now = Date.now();
	const record = (key: string, pid: number) => fs.writeFileSync(path.join(dir, `${key}.json`), JSON.stringify({ pid, sessionFile: OLD }));
	const alive = (key: string, mtimeMs: number) => {
		const file = path.join(dir, `${key}.alive`);
		fs.writeFileSync(file, "");
		fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
	};
	try {
		record("fresh", process.pid);
		alive("fresh", now - 1000);
		record("stale", process.pid);
		alive("stale", now - 60_000);
		record("no-heartbeat", process.pid);
		record("dead", 4_000_000);
		alive("dead", now - 60_000);
		record("pid-123", process.pid);
		alive("pid-123", now - 60_000);
		assert.deepEqual(
			orphanedOmp(dir, now).map((o) => o.key),
			["stale"],
		);
		assert.deepEqual(orphanedOmp(dir, now, now - 1000), [], "after a wake, other windows get time to beat first");
		assert.deepEqual(
			orphanedOmp(dir, now, now - 20_000).map((o) => o.key),
			["stale"],
			"one that has not beaten since is gone",
		);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("restore launches a free session and leaves a held one for the next start", async () => {
	const { t, asked, launched } = tracker(async () => true);
	const inner = t as unknown as {
		restore(sessions: { sessionFile: string; cwd?: string }[]): Promise<void>;
		held: unknown[];
	};
	await inner.restore([{ sessionFile: OLD, cwd: "C:\\work" }]);
	assert.deepEqual(asked, [["old-id", "new-id"]], "asks about the file and the copies it went on in");
	assert.deepEqual(launched, [], "no second omp on a conversation another one runs");
	assert.deepEqual(inner.held, [{ sessionFile: OLD, cwd: "C:\\work" }], "kept for a retry and the next start");

	const free = tracker(async () => false);
	Object.assign(free.t, { launch: async (opts: LaunchOptions) => (free.launched.push(opts), { processId: Promise.resolve(1) }) });
	await (free.t as unknown as { restore(sessions: { sessionFile: string; cwd?: string }[]): Promise<void> }).restore([{ sessionFile: OLD, cwd: "C:\\work" }]);
	assert.deepEqual(free.launched, [{ cwd: "C:\\work", sessionFile: OLD }]);
});

/** Saved sessions with separate worktree directories and no running agents. */
function savedWindow(count: number) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-restore-"));
	testing.values.set("omp.agentDir", dir);
	testing.values.set("omp.terminalLocation", "panel");
	testing.values.set("omp.restoreContinuesTurns", true);
	const { t, memento } = titleTracker();
	const sessions = Array.from({ length: count }, (_, i) => {
		const cwd = fs.mkdtempSync(path.join(dir, "worktree-"));
		const sessionFile = path.join(dir, `session-${i}.jsonl`);
		fs.writeFileSync(sessionFile, "");
		return { cwd, sessionFile };
	});
	memento.set("omp.openSessions", sessions);
	const started = t.start();
	const terminals = testing.created as FakeTerminal[];
	const report = (i: number) => {
		const env = terminals[i].creationOptions.env as Record<string, string>;
		const file = path.join(dir, "vscode-terminals", `${env[TERMINAL_ENV]}.json`);
		fs.writeFileSync(file, JSON.stringify({ ...sessions[i], state: "idle" }));
		(t as unknown as { applyMapFile(file: string): void }).applyMapFile(file);
	};
	const cleanup = async () => {
		t.dispose();
		await started;
		fs.rmSync(dir, { recursive: true, force: true });
	};
	return { t, memento, sessions, started, terminals, report, cleanup };
}

test("startup restore opens every terminal while earlier PTYs and agents are still starting", async (context) => {
	context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
	let resolvePty!: (pid: number) => void;
	const pty = new Promise<number>((resolve) => { resolvePty = resolve; });
	const create = testing.area.createTerminal.bind(testing.area);
	context.mock.method(testing.area, "createTerminal", (options: Record<string, unknown>) => {
		const terminal = create(options);
		terminal.processId = pty;
		return terminal;
	});
	const { t, sessions, started, terminals, report, cleanup } = savedWindow(15);
	try {
		await nextTurn();
		assert.equal(terminals.length, sessions.length, "all terminals opened without waiting for any PID or hook report");
		const launch = t.startingSessions()[0];
		resolvePty(1);
		await started;
		assert.deepEqual(
			terminals.map(({ creationOptions: { cwd, shellArgs } }) => [cwd, ...(shellArgs as string[]).slice(-2)]),
			sessions.map(({ cwd, sessionFile }) => [cwd, "--restore", sessionFile]),
		);
		context.mock.timers.tick(60_000);
		assert.equal(prompts.length, 0);
		assert.deepEqual(t.startingSessions()[0], launch, "the start time stays available for the elapsed timer");
		assert.equal(t.openSessions().get(normPath(sessions[0].sessionFile))?.launching, true);
		report(0);
		assert.equal(t.openSessions().get(normPath(sessions[0].sessionFile))?.state, "idle");
		assert.ok(t.startingSessions().every((s) => s.key !== launch.key));
		t.cancelLaunch(launch.key);
		assert.equal(terminals[0].exitStatus, undefined, "a stale cancel action leaves a reported agent running");
	} finally {
		resolvePty(1);
		await cleanup();
	}
});

test("cancelling a startup closes its terminal and keeps the other sessions saved through shutdown", async (context) => {
	context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
	const shown = testing.area.createTerminal.bind(testing.area);
	let resolvePty!: (pid: number) => void;
	const pty = new Promise<number>((resolve) => { resolvePty = resolve; });
	context.mock.method(testing.area, "createTerminal", (options: Record<string, unknown>) => {
		const terminal = shown(options);
		terminal.processId = pty;
		return terminal;
	});
	const { t, memento, sessions, started, terminals, cleanup } = savedWindow(4);
	try {
		await nextTurn();
		const [starting] = t.startingSessions();
		t.cancelLaunch(starting.key);
		assert.ok(terminals[0].exitStatus);
		assert.ok(fs.existsSync(sessions[0].sessionFile), "the conversation can still be opened manually");
		assert.equal(t.openSessions().has(normPath(sessions[0].sessionFile)), false);
		assert.equal(terminals.length, 4);
		terminals[1].dispose("shutdown");
		resolvePty(1);
		await started;
		assert.deepEqual(memento.get("omp.openSessions"), sessions.slice(1));
	} finally {
		resolvePty(1);
		await cleanup();
	}
});

test("an omp whose window died after this one started is ended, and the session it held is restored", { skip: process.platform === "win32" }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-reap-"));
	// Stands in for omp blocked writing to a pty nobody reads: it ignores SIGTERM. Its command line
	// names the hook, which is how the reaper tells it from a process that reused the pid.
	const child = spawn(
		process.execPath,
		["-e", "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000)", "vscode-session-restore.js"],
		{ stdio: ["ignore", "pipe", "ignore"] },
	);
	try {
		testing.values.set("omp.agentDir", dir);
		const mapDir = path.join(dir, "vscode-terminals");
		fs.mkdirSync(mapDir, { recursive: true });
		// Its SIGTERM handler is in place once it says so.
		await once(child.stdout, "data");
		fs.writeFileSync(path.join(mapDir, "dead-window.json"), JSON.stringify({ pid: child.pid, sessionFile: OLD, sessionId: "old-id" }));
		const aliveFile = path.join(mapDir, "dead-window.alive");
		fs.writeFileSync(aliveFile, "");
		const stale = (Date.now() - 60_000) / 1000;
		fs.utimesSync(aliveFile, stale, stale);

		const { t, launched } = tracker(async () => child.exitCode === null && child.signalCode === null);
		Object.assign(t, { launch: async (opts: LaunchOptions) => (launched.push(opts), { processId: Promise.resolve(1) }) });
		const inner = t as unknown as { held: unknown[]; reapAndRestore(): Promise<void> };
		inner.held = [{ sessionFile: OLD, cwd: "C:\\work" }];
		await inner.reapAndRestore();
		assert.notEqual(child.signalCode, null, "SIGKILL ends an omp that ignores SIGTERM");
		assert.equal(fs.existsSync(path.join(mapDir, "dead-window.json")), false, "its record is gone");
		assert.deepEqual(launched, [{ cwd: "C:\\work", sessionFile: OLD }], "the freed session is resumed, not forked");
		assert.deepEqual(inner.held, []);
	} finally {
		child.kill("SIGKILL");
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a terminal re-adopted in a workspace with fresh storage rejoins its group, and a moved conversation keeps it", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rejoin-"));
	const memento = () => {
		const store = new Map<string, unknown>();
		return { get: (key: string) => store.get(key), update: async (key: string, value: unknown) => void store.set(key, value) };
	};
	const globalState = memento();
	try {
		// The untitled workspace grouped the session; saving it to a file gave the window new workspace state.
		const before = new SessionGroups({ workspaceState: memento(), globalState } as unknown as vscode.ExtensionContext);
		before.assign("old-id", before.create("Agents")!.id);
		const ctx = { workspaceState: memento(), globalState } as unknown as vscode.ExtensionContext;
		const groups = new SessionGroups(ctx);
		const t = new TerminalTracker(ctx, "hook.ts", index, async () => new Set(), groups);
		const inner = t as unknown as { track(terminal: vscode.Terminal, key: string, cwd: string): unknown; applyMapFile(file: string): void };
		inner.track({ name: "a" } as vscode.Terminal, "key-a", "");
		const report = (sessionFile: string) => {
			const file = path.join(dir, "key-a.json");
			fs.writeFileSync(file, JSON.stringify({ sessionFile, cwd: "C:\\work", state: "idle" }));
			inner.applyMapFile(file);
		};
		report(OLD);
		assert.equal(groups.groupOf("old-id")?.name, "Agents", "back in its group");
		// omp moved the conversation to new.jsonl, which continues old-id.
		report(NEW);
		assert.equal(groups.groupOf("new-id")?.name, "Agents");
		assert.equal(groups.groupOf("old-id"), undefined);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

/** A tracker over grouped state whose launches go through the stubbed `createTerminal`. */
function groupedTracker() {
	const store = new Map<string, unknown>();
	const ctx = {
		globalState: { get: () => undefined, update: async () => {} },
		workspaceState: {
			get: (key: string) => store.get(key),
			update: async (key: string, value: unknown) => void store.set(key, value),
		},
		asAbsolutePath: (p: string) => path.join("/ext", p),
	} as unknown as vscode.ExtensionContext;
	const groups = new SessionGroups(ctx);
	const t = new TerminalTracker(ctx, "hook.ts", index, async () => new Set(), groups);
	const inner = t as unknown as { track(terminal: vscode.Terminal, key: string, cwd: string, sessionFile?: string): unknown };
	return { t, groups, inner };
}

test("opening an archived session takes it out of the archive", async () => {
	const { t, groups } = groupedTracker();
	groups.archive("old-id");
	await t.launch({ sessionFile: OLD });
	assert.equal(groups.isArchived("old-id"), false);
});

test("openAll opens the closed sessions in order and skips the open ones", async () => {
	const { t, inner } = groupedTracker();
	const [a, b, c] = ["a", "b", "c"].map((name) => `C:\\s\\${name}.jsonl`);
	inner.track({ name: "b" } as vscode.Terminal, "key-b", "", b);
	await t.openAll([{ sessionFile: a }, { sessionFile: b }, { sessionFile: c }]);
	const resumed = testing.terminals.map((o) => (o as { shellArgs: string[] }).shellArgs.at(-1));
	assert.deepEqual(resumed, [a, c]);
});

test("close ends the terminal running a session or the copy its conversation went on in", () => {
	const { t, inner } = groupedTracker();
	let disposed = 0;
	inner.track({ name: "new", dispose: () => disposed++ } as unknown as vscode.Terminal, "key-new", "", NEW);
	assert.equal(t.close("C:\\s\\unlisted.jsonl"), false);
	assert.equal(disposed, 0);
	// old.jsonl went on in new.jsonl, which is the one running.
	assert.equal(t.close(OLD), true);
	assert.equal(disposed, 1);
});

test("terminal title sync writes nothing while the setting is off", async () => {
	testing.values.set(TITLE_KEY, PROCESS_TITLE);
	const { sync, memento, mementoUpdates } = titleTracker();
	await sync();
	assert.deepEqual(testing.updates, [], "no configuration write");
	assert.deepEqual(mementoUpdates, [], "no ownership record");
	assert.equal(memento.size, 0);
	assert.equal(testing.values.get(TITLE_KEY), PROCESS_TITLE);
});

test("enabling sets the title template and disabling restores the workspace value it replaced", async () => {
	testing.values.set(TITLE_KEY, PROCESS_TITLE);
	testing.values.set("omp.terminalSessionTitle", true);
	const { sync, memento } = titleTracker();
	await sync();
	assert.deepEqual(memento.get(SAVED_TITLE_KEY), { value: PROCESS_TITLE }, "the replaced value is saved first");
	assert.deepEqual(testing.updates, [{ key: TITLE_KEY, value: SEQUENCE, target: vscode.ConfigurationTarget.Workspace }]);
	assert.equal(testing.values.get(TITLE_KEY), SEQUENCE, "the workspace now holds omp's template");

	await sync();
	assert.deepEqual(memento.get(SAVED_TITLE_KEY), { value: PROCESS_TITLE }, "a second sync keeps the original");
	assert.equal(testing.updates.length, 1, "and writes nothing");

	testing.values.set("omp.terminalSessionTitle", false);
	await sync();
	assert.deepEqual(testing.updates.at(-1), { key: TITLE_KEY, value: PROCESS_TITLE, target: vscode.ConfigurationTarget.Workspace });
	assert.equal(testing.values.get(TITLE_KEY), PROCESS_TITLE);
	assert.equal(memento.has(SAVED_TITLE_KEY), false, "ownership is dropped once restored");
});

test("enabling without a workspace override removes the override again instead of pinning the default", async () => {
	testing.values.set("omp.terminalSessionTitle", true);
	const { sync, memento } = titleTracker();
	await sync();
	assert.deepEqual(memento.get(SAVED_TITLE_KEY), { value: null });
	assert.equal(testing.values.get(TITLE_KEY), SEQUENCE);

	testing.values.set("omp.terminalSessionTitle", false);
	await sync();
	assert.equal(testing.updates.at(-1)?.value, undefined, "the workspace override is removed");
	assert.equal(testing.values.has(TITLE_KEY), false, "not materialized as ${process}");
	assert.equal(memento.has(SAVED_TITLE_KEY), false);
});

test("a title template the user set is neither claimed nor restored", async () => {
	testing.values.set(TITLE_KEY, SEQUENCE);
	testing.values.set("omp.terminalSessionTitle", true);
	const { sync, memento, mementoUpdates } = titleTracker();
	await sync();
	assert.deepEqual(testing.updates, [], "nothing to write");
	assert.deepEqual(mementoUpdates, [], "no ownership of a setting the user wrote");

	testing.values.set("omp.terminalSessionTitle", false);
	await sync();
	assert.equal(testing.values.get(TITLE_KEY), SEQUENCE);
	assert.deepEqual(testing.updates, []);
	assert.equal(memento.size, 0);
});

test("disabling leaves a workspace value the user picked over omp's template", async () => {
	testing.values.set(TITLE_KEY, PROCESS_TITLE);
	testing.values.set("omp.terminalSessionTitle", true);
	const { sync, memento } = titleTracker();
	await sync();
	// The user replaces the template while the setting is still on.
	testing.values.set(TITLE_KEY, "${process}");
	testing.values.set("omp.terminalSessionTitle", false);
	await sync();
	assert.equal(testing.values.get(TITLE_KEY), "${process}");
	assert.equal(testing.updates.length, 1, "the enable write only; nothing restored over it");
	assert.equal(memento.has(SAVED_TITLE_KEY), false, "ownership is dropped");
});

test("an empty window changes no configuration, global included", async () => {
	testing.values.set("omp.terminalSessionTitle", true);
	const { sync, memento } = titleTracker({ workspace: false });
	await sync();
	assert.deepEqual(testing.updates, [], "no workspace and no fallback to the global target");
	assert.equal(memento.size, 0);
});

test("a rejected first enable leaves no ownership record and does not fail activation", async () => {
	testing.values.set(TITLE_KEY, PROCESS_TITLE);
	testing.values.set("omp.terminalSessionTitle", true);
	const { sync, memento } = titleTracker();
	testing.failUpdates(new Error("read-only"));
	await sync();
	assert.equal(memento.has(SAVED_TITLE_KEY), false, "the record went with the failed write");
	assert.equal(testing.values.get(TITLE_KEY), PROCESS_TITLE);
});

test("a rejected disable keeps the record, and a user template found later is left alone", async () => {
	testing.values.set(TITLE_KEY, PROCESS_TITLE);
	testing.values.set("omp.terminalSessionTitle", true);
	const { sync, memento } = titleTracker();
	await sync();
	testing.values.set("omp.terminalSessionTitle", false);
	testing.failUpdates(new Error("read-only"));
	await sync();
	assert.deepEqual(memento.get(SAVED_TITLE_KEY), { value: PROCESS_TITLE }, "kept for the next sync");
	assert.equal(testing.values.get(TITLE_KEY), SEQUENCE, "still omp's template");

	testing.failUpdates(undefined);
	testing.values.set(TITLE_KEY, "${process}");
	const writes = testing.updates.length;
	await sync();
	assert.equal(testing.updates.length, writes, "no restore over the replacement");
	assert.equal(testing.values.get(TITLE_KEY), "${process}");
	assert.equal(memento.has(SAVED_TITLE_KEY), false, "ownership is dropped");
});

test("an enabled session title gives a new terminal the OMP image and no fixed name", async () => {
	testing.values.set("omp.terminalSessionTitle", true);
	testing.values.set("omp.terminalTitleCollapse", "initials");
	const { t } = titleTracker();
	await t.launch({});
	const options = testing.terminals.at(-1) as { iconPath: vscode.Uri; name?: string; env?: Record<string, string> };
	assert.ok(options.iconPath instanceof vscode.Uri);
	assert.equal(options.iconPath.scheme, "file");
	assert.ok(options.iconPath.path.endsWith(path.join("media", "icon.png")), options.iconPath.path);
	assert.equal("name" in options, false, "no fixed name, so the tab follows omp's title");
	assert.equal(options.env?.OMP_VSCODE_BARE_TITLE, "1", "the hook shows the title without the brand prefix");
	assert.equal(options.env?.OMP_VSCODE_TITLE_COLLAPSE, "initials", "and abbreviates it while unfocused");
});




test("omp launches without OSC 8 hyperlinks unless the setting allows them", async () => {
	const { t } = titleTracker();
	await t.launch({});
	const env = () => (testing.terminals.at(-1) as { env: Record<string, string> }).env;
	assert.equal(env().PI_NO_HYPERLINKS, "1", "each linked redraw would leave VS Code's terminal a marker");

	testing.values.set("omp.terminalHyperlinks", true);
	await t.launch({});
	assert.equal(env().PI_NO_HYPERLINKS, undefined, "omp decides for itself");
});

test("the configured codicon stays while the setting is off", async () => {
	testing.values.set("omp.terminalIcon", "terminal");
	const { t } = titleTracker();
	await t.launch({});
	const options = testing.terminals.at(-1) as { iconPath: vscode.ThemeIcon; env?: Record<string, string> };
	assert.ok(options.iconPath instanceof vscode.ThemeIcon);
	assert.equal(options.iconPath.id, "terminal");
	assert.equal(options.env?.OMP_VSCODE_BARE_TITLE, undefined, "omp keeps its own title");
	assert.equal(options.env?.OMP_VSCODE_TITLE_COLLAPSE, undefined, "and its full title");
});

test("hiding the tab subtitle clears the workspace template and turning it back on restores it", async () => {
	const custom = "${task}${separator}${cwdFolder}";
	testing.values.set(DESCRIPTION_KEY, custom);
	testing.values.set("omp.terminalTabDescription", false);
	const { sync, memento } = titleTracker();
	await sync();
	assert.equal(testing.values.get(DESCRIPTION_KEY), "", "an empty template renders no subtitle");
	assert.deepEqual(memento.get(SAVED_DESCRIPTION_KEY), { value: custom }, "the replaced template is saved");

	testing.values.set("omp.terminalTabDescription", true);
	await sync();
	assert.equal(testing.values.get(DESCRIPTION_KEY), custom);
	assert.equal(memento.has(SAVED_DESCRIPTION_KEY), false);
});

test("the title template and the subtitle template are managed separately", async () => {
	const { sync, memento } = titleTracker();
	await sync();
	assert.deepEqual(testing.updates, [], "both defaults leave the workspace alone");
	assert.equal(memento.size, 0);

	testing.values.set("omp.terminalTabDescription", false);
	await sync();
	assert.deepEqual(testing.updates, [{ key: DESCRIPTION_KEY, value: "", target: vscode.ConfigurationTarget.Workspace }], "only the subtitle changes");
	assert.equal(memento.has(SAVED_TITLE_KEY), false, "no title ownership");
});

test("tells the hook which omp terminal has the keyboard", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-focus-"));
	try {
		testing.values.set("omp.agentDir", dir);
		const { t } = titleTracker();
		const inner = t as unknown as { noteFocused(terminal: vscode.Terminal | undefined): void };
		const file = path.join(dir, "vscode-terminals", "focused.json");
		const terminal = { creationOptions: { env: { OMP_VSCODE_TERMINAL: "key-a" } } } as unknown as vscode.Terminal;
		inner.noteFocused(terminal);
		assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { key: "key-a" });
		inner.noteFocused(undefined);
		assert.equal(fs.existsSync(file), false, "a shell terminal or no terminal clears it");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a new session gets its own locked editor group by default", async () => {
	const { t } = titleTracker();
	await t.launch({});
	assert.deepEqual(testing.commands, ["workbench.action.newGroupRight", "workbench.action.lockEditorGroup"]);
});

test("the last group mode reuses the group of the previous session", async () => {
	testing.values.set("omp.terminalTabGroup", "last");
	const { t } = titleTracker();
	await t.launch({});
	assert.deepEqual(testing.commands, ["workbench.action.newGroupRight", "workbench.action.lockEditorGroup"], "the first session gets a new group");
	testing.commands.length = 0;
	await t.launch({});
	assert.deepEqual(testing.commands, ["workbench.action.lockEditorGroup"], "no second group is opened");
	const options = testing.terminals.at(-1) as { location: { viewColumn: number } };
	assert.equal(options.location.viewColumn, 2);
	assert.deepEqual(testing.area.picture(), ["", "L omp *omp"]);
});

test("the last group mode opens a new locked group when the previous one is gone", async () => {
	testing.values.set("omp.terminalTabGroup", "last");
	const { t } = titleTracker();
	await t.launch({});
	testing.commands.length = 0;
	(testing.created.at(-1) as vscode.Terminal).dispose();
	assert.equal(testing.area.groups.length, 1, "it closed with its only tab");
	await t.launch({});
	assert.deepEqual(testing.commands, ["workbench.action.newGroupRight", "workbench.action.lockEditorGroup"]);
});

test("the none group mode uses the active group unlocked", async () => {
	testing.values.set("omp.terminalTabGroup", "none");
	const { t } = titleTracker();
	await t.launch({});
	assert.deepEqual(testing.commands, ["workbench.action.unlockEditorGroup"]);
	const options = testing.terminals.at(-1) as { location: { viewColumn: number } };
	assert.equal(options.location.viewColumn, vscode.ViewColumn.Active);
});

test("the collapse mode reaches omp only when a shortening is chosen", async () => {
	testing.values.set("omp.terminalSessionTitle", true);
	const { t } = titleTracker();
	const envOf = () => (testing.terminals.at(-1) as { env?: Record<string, string> }).env?.OMP_VSCODE_TITLE_COLLAPSE;
	await t.launch({});
	assert.equal(envOf(), undefined, "none by default");
	testing.values.set("omp.terminalTitleCollapse", "ellipsis");
	await t.launch({});
	assert.equal(envOf(), "ellipsis");
});

test("a session moved to another editor group becomes the last one", async () => {
	testing.values.set("omp.terminalTabGroup", "last");
	const { t } = titleTracker();
	await t.launch({});
	const terminal = testing.created.at(-1) as vscode.Terminal;

	// The user drags it to group 3, which then holds the keyboard, and goes on in a file in group 1.
	const { area } = testing;
	const target = area.addGroup();
	const tab = area.tabOf(terminal)!;
	area.openTab(target, tab.input, () => tab.label, true, { terminal: tab.terminal });
	area.closeTab(tab);
	area.active = area.groups[0];
	area.openTab(area.groups[0], undefined, () => "file", true);
	(t as unknown as { noteFocusedGroup(): void }).noteFocusedGroup();

	testing.commands.length = 0;
	await t.launch({});
	const options = testing.terminals.at(-1) as { location: { viewColumn: number } };
	assert.equal(options.location.viewColumn, 2, "the next session follows the moved one, whose old group closed");
	assert.deepEqual(area.picture(), ["*file", "L omp *omp"]);
});

test("keeps a heartbeat for launched sessions and clears it on a clean shutdown", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-heartbeat-"));
	try {
		testing.values.set("omp.agentDir", dir);
		const { t } = titleTracker();
		const inner = t as unknown as {
			track(terminal: vscode.Terminal, key: string, cwd: string): unknown;
			beat(): void;
			dispose(): void;
		};
		const terminal = { creationOptions: { env: {} } } as unknown as vscode.Terminal;
		inner.track(terminal, "key-a", "");
		inner.beat();
		const file = path.join(dir, "vscode-terminals", "key-a.alive");
		assert.ok(fs.existsSync(file), "the hook sees a fresh heartbeat");

		inner.track(terminal, "pid-77", "");
		inner.beat();
		assert.equal(fs.existsSync(path.join(dir, "vscode-terminals", "pid-77.alive")), false, "a hand-started session is left alone");

		inner.dispose();
		assert.ok(fs.existsSync(file), "the stale heartbeat is what ends a session whose window never returns");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a configured agent directory is passed to omp so the hook writes where the extension looks", async () => {
	testing.values.set("omp.agentDir", path.join(os.tmpdir(), "omp-agent-dir"));
	const { t } = titleTracker();
	await t.launch({});
	const options = testing.terminals.at(-1) as { env?: Record<string, string> };
	assert.equal(options.env?.PI_CODING_AGENT_DIR, path.join(os.tmpdir(), "omp-agent-dir"));
});

test("sessions of one group share a locked editor group, and the group colour tints their tabs", async () => {
	const saved = new Map<string, unknown>();
	const ctx = {
		globalState: { get: () => undefined, update: async () => {} },
		workspaceState: {
			get: (key: string) => saved.get(key),
			update: async (key: string, value: unknown) => {
				if (value === undefined) saved.delete(key);
				else saved.set(key, value);
			},
		},
		asAbsolutePath: (p: string) => path.join("/ext", p),
	} as unknown as vscode.ExtensionContext;
	const groups = new SessionGroups(ctx);
	const group = groups.create("Frontend")!;
	groups.assign("old-id", group.id);
	groups.assign("new-id", group.id);

	testing.values.set("omp.terminalTabsPerGroup", true);
	const t = new TerminalTracker(ctx, "hook.ts", index, async () => new Set(), groups);
	// The first launch opens its own locked group.
	await t.launch({ sessionFile: OLD });
	assert.deepEqual(testing.commands, ["workbench.action.newGroupRight", "workbench.action.lockEditorGroup"]);
	const color = (testing.terminals.at(-1) as { color?: vscode.ThemeColor }).color;
	assert.ok(color instanceof vscode.ThemeColor);
	assert.equal(color.id, group.color, "the tab takes the group colour");

	testing.commands.length = 0;
	await t.launch({ sessionFile: NEW });
	assert.deepEqual(testing.commands, ["workbench.action.lockEditorGroup"], "the second session reuses the group");
	assert.equal((testing.terminals.at(-1) as { location: { viewColumn: number } }).location.viewColumn, 2, "the column the first session landed in");
});

/** A tracker with one open session, run by a real process that exits when its terminal closes. */
async function openSession(key = "key-r") {
	const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20_000)"], { stdio: "ignore" });
	await once(child, "spawn");
	const { t, memento } = titleTracker();
	const launched: LaunchOptions[] = [];
	/** The sessions a restarted window would restore, as last saved. */
	const saved = () => JSON.stringify([...memento.values()]);
	const inner = t as unknown as { track(terminal: vscode.Terminal, key: string, cwd: string): { sessionFile?: string; pid?: number; reported?: boolean }; launchNow: unknown; openSessions: typeof t.openSessions };
	inner.launchNow = async (opts: LaunchOptions) => {
		launched.push(opts);
		return { processId: Promise.resolve(1) };
	};
	const terminal = { name: "r", show() {}, dispose: () => child.kill("SIGKILL") } as unknown as vscode.Terminal;
	Object.assign(inner.track(terminal, key, "/work"), { sessionFile: NEW, pid: child.pid, reported: true });
	return { t, child, launched, saved };
}

test("a restart waits for omp to exit, does its work while nothing can open the session, then resumes it", async () => {
	const { t, child, launched, saved } = await openSession();
	let seen: unknown;
	let restorable = false;
	await t.restart(NEW, async () => {
		seen = { exited: child.exitCode !== null || child.signalCode !== null, locked: t.isLocked(NEW), open: t.openSessions().size, launched: launched.length };
		restorable = saved().includes(JSON.stringify(NEW));
		await t.open({ sessionFile: NEW });
	});
	assert.ok(restorable, "a window that dies during the work restores the session next time");
	assert.deepEqual(seen, { exited: true, locked: true, open: 0, launched: 0 });
	assert.deepEqual(launched.map((l) => [l.sessionFile, l.cwd]), [[NEW, "/work"]], "opening it meanwhile launched nothing");
	assert.equal(t.isLocked(NEW), false);
	t.dispose();
});

test("a restart whose work fails still resumes the session", async () => {
	const { t, launched } = await openSession();
	await assert.rejects(t.restart(NEW, async () => Promise.reject(new Error("no space"))), /no space/);
	assert.equal(launched.length, 1);
	t.dispose();
});

test("an omp started by hand in a shell is not restarted", async () => {
	const { t, child, launched } = await openSession("pid-77");
	await assert.rejects(t.restart(NEW), /by hand/);
	assert.equal(child.exitCode, null);
	assert.equal(launched.length, 0);
	child.kill("SIGKILL");
	t.dispose();
});

test("restore finds a saved session that /move moved by its unchanged file name", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-tracker-moved-"));
	const sessions = new SessionIndex({ root });
	const name = "2026-12-15T04-11-38-977Z_01a277e6-1c61-745f-b11c-fcd424f53d96.jsonl";
	const write = (bucket: string, file: string, id: string, cwd: string) => {
		fs.mkdirSync(path.join(root, bucket), { recursive: true });
		const header = [JSON.stringify({ type: "title", v: 1, title: "t" }), JSON.stringify({ type: "session", id, cwd, timestamp: "2026-12-15T04:11:38.977Z" })];
		fs.writeFileSync(path.join(root, bucket, file), `${header.join("\n")}\n`);
		return path.join(root, bucket, file);
	};
	try {
		const moved = write("-new", name, "01a277e6-1c61-745f-b11c-fcd424f53d96", "C:\\work\\new");
		const kept = write("-old", "2026-12-14T00-00-00-000Z_kept.jsonl", "kept", "C:\\work\\old");
		const t = new TerminalTracker({} as vscode.ExtensionContext, "hook.ts", sessions);
		const { locate } = t as unknown as { locate(saved: { sessionFile: string; cwd: string }[]): Promise<{ sessionFile: string; cwd: string }[]> };
		const found = await locate.call(t, [
			{ sessionFile: path.join(root, "-old", name), cwd: "C:\\work\\old" },
			{ sessionFile: kept, cwd: "C:\\work\\old" },
			{ sessionFile: path.join(root, "-old", "2026-12-13T00-00-00-000Z_deleted.jsonl"), cwd: "C:\\work\\old" },
		]);
		assert.deepEqual(found, [
			{ sessionFile: moved, cwd: "C:\\work\\new" },
			{ sessionFile: kept, cwd: "C:\\work\\old" },
		]);
		sessions.dispose();
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("reports from an omp started inside this session do not take over its row", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-tracker-nested-"));
	testing.values.set("omp.agentDir", dir);
	const ctx = { workspaceState: { get: () => [], update: async () => {} } } as unknown as vscode.ExtensionContext;
	const t = new TerminalTracker(ctx, "hook.ts", index);
	const inner = t as unknown as {
		track(terminal: vscode.Terminal, key: string, cwd: string, sessionFile?: string): { pid?: number; foreignPid?: number; sessionFile?: string; state?: string; reported: boolean };
		applyMapFile(file: string): void;
	};
	try {
		const terminal = { name: "t" } as unknown as vscode.Terminal;
		const entry = inner.track(terminal, "key-nested", "C:\\work", OLD);
		entry.pid = process.pid;
		entry.reported = true;
		const file = path.join(dir, "vscode-terminals", "key-nested.json");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, JSON.stringify({ pid: process.ppid, ppid: process.pid, sessionFile: NEW, state: "waiting" }));
		inner.applyMapFile(file);
		assert.equal(entry.sessionFile, OLD);
		assert.equal(entry.state, undefined);
		assert.equal(entry.foreignPid, process.ppid);
	} finally {
		t.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a launched omp that exits with an error fires a crash notice and counts as closed", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-tracker-crash-"));
	testing.values.set("omp.agentDir", dir);
	const ctx = { workspaceState: { get: () => [], update: async () => {} } } as unknown as vscode.ExtensionContext;
	const t = new TerminalTracker(ctx, "hook.ts", index);
	const crashes: { code: number; sessionFile?: string; cwd: string }[] = [];
	t.onDidCrash((c) => crashes.push(c));
	const inner = t as unknown as {
		track(terminal: vscode.Terminal, key: string, cwd: string, sessionFile?: string): { reported: boolean; ended?: boolean };
		onClose(terminal: vscode.Terminal): void;
	};
	try {
		const terminal = { name: "t", exitStatus: { code: 3, reason: "user" }, dispose() {} } as unknown as vscode.Terminal;
		const entry = inner.track(terminal, "key-crash", "C:\\work", OLD);
		entry.reported = true;
		inner.onClose(terminal);
		assert.equal(entry.ended, true);
		assert.deepEqual(crashes, [{ code: 3, terminal, sessionFile: OLD, cwd: "C:\\work" }]);
		assert.equal(t.openSessions().has(normPath(OLD)), false);
	} finally {
		t.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a killed omp in an adopted shell is forgotten, and a dead launched omp ends after the launcher grace period", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-tracker-alive-"));
	testing.values.set("omp.agentDir", dir);
	const ctx = { workspaceState: { get: () => [], update: async () => {} } } as unknown as vscode.ExtensionContext;
	const t = new TerminalTracker(ctx, "hook.ts", index);
	const inner = t as unknown as {
		track(terminal: vscode.Terminal, key: string, cwd: string, sessionFile?: string): { key: string; pid?: number; reported: boolean; ended?: boolean; state?: string; deadSince?: number };
		checkAlive(): void;
		pids: Map<vscode.Terminal, number>;
	};
	try {
		const deadPid = 2_147_483_647;
		const adoptedTerminal = { name: "shell" } as unknown as vscode.Terminal;
		const adopted = inner.track(adoptedTerminal, "pid-123", "C:\\work", OLD);
		adopted.pid = deadPid;
		adopted.reported = true;
		adopted.state = "working";
		inner.checkAlive();
		assert.equal(t.openSessions().has(normPath(OLD)), false, "the shell stays open but omp is gone");

		const launchedTerminal = { name: "omp" } as unknown as vscode.Terminal;
		inner.pids.set(launchedTerminal, process.pid);
		const launched = inner.track(launchedTerminal, "key-dead", "C:\\work", NEW);
		launched.pid = deadPid;
		launched.reported = true;
		launched.state = "working";
		inner.checkAlive();
		assert.equal(launched.ended, undefined, "the launcher may start a new omp for a restart");
		assert.equal(launched.state, undefined);
		launched.deadSince = Date.now() - 61_000;
		inner.checkAlive();
		assert.equal(launched.ended, true);
		assert.equal(t.openSessions().has(normPath(NEW)), false);
	} finally {
		t.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("readLease distinguishes held, ignored, unknown, and free sessions", () => {
	assert.equal(readLease(JSON.stringify({ held: ["a"], unknown: ["b"] }), ["a"]), "held");
	assert.equal(readLease(JSON.stringify({ held: ["a"], unknown: ["b"] }), ["b"]), "unknown");
	assert.equal(readLease(JSON.stringify({ held: ["a"], unknown: ["b"] }), ["c"]), "free");
	assert.equal(readLease(JSON.stringify({ held: [] }), ["c"]), "free");
});

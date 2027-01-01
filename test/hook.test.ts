import assert = require("node:assert/strict");
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, beforeEach, test } from "node:test";
import type { SessionStateV1 } from "../packages/omp-session-core/src/index";
import { emit, pi, publish, publishedEarlier, setContext, setSessionName } from "./fake-core";
import hook, { abbreviateTitle, awakeClock, BARE_TITLE_ENV, ellipsisTitle, heartbeatExpired, TITLE_COLLAPSE_ENV } from "../hook/vscode-session-restore";

const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-hook-"));
const sessionFile = path.join(agentDir, "sessions", "-work-proj", "s.jsonl");
const mapDir = path.join(agentDir, "vscode-terminals");
const mapFile = path.join(mapDir, "test-terminal.json");
after(() => fs.rmSync(agentDir, { recursive: true, force: true }));

hook(pi);

const terminal = { pid: 4242, ppid: 4241, vscodeTerminal: "test-terminal" };

/** A main session in a VS Code terminal, as the core publishes it. */
function session(fields: Partial<Omit<SessionStateV1, "v" | "at">> = {}): Omit<SessionStateV1, "v" | "at"> {
	return { sessionId: "sid", sessionFile, cwd: "C:\\work\\proj", subagent: false, status: "idle", terminal, ...fields };
}

function record(file = mapFile): Record<string, unknown> | undefined {
	return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined;
}

function exitWith(file: string, data: unknown): void {
	fs.writeFileSync(file, `${JSON.stringify({ type: "custom", customType: "session_exit", data })}\n`);
}

beforeEach(() => {
	fs.rmSync(mapDir, { recursive: true, force: true });
	fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
	fs.writeFileSync(sessionFile, "");
});

test("reports session, cwd, and terminal under the terminal key", () => {
	publish(session());
	const rec = record();
	assert.equal(rec?.sessionFile, sessionFile);
	assert.equal(rec?.sessionId, "sid");
	assert.equal(rec?.cwd, "C:\\work\\proj");
	assert.equal(rec?.pid, 4242);
	assert.equal(rec?.ppid, 4241);
	assert.equal(rec?.terminalId, "test-terminal");
	assert.equal(rec?.state, "idle");
});

test("reports the parent of omp's restart launcher on Windows", () => {
	publish(session({ terminal: { ...terminal, launcherPpid: 4200 } }));
	assert.equal(record()?.launcherPpid, 4200);
});

test("reports busy as working, and any wait on the user as waiting", () => {
	publish(session({ status: "busy" }));
	assert.equal(record()?.state, "working");
	publish(session({ status: "busy", waitingOn: "ask" }));
	assert.equal(record()?.state, "waiting");
	publish(session({ status: "busy", waitingOn: "approval" }));
	assert.equal(record()?.state, "waiting");
	// omp ends the turn before it opens a plan review.
	publish(session({ status: "idle", waitingOn: "plan-review" }));
	assert.equal(record()?.state, "waiting");
	publish(session({ status: "idle" }));
	assert.equal(record()?.state, "idle");
});

test("reports a running task tool as waiting on subagents", () => {
	publish(session({ status: "busy" }));
	assert.equal(record()?.state, "working");
	emit("tool_call", { toolName: "task", toolCallId: "t1" });
	assert.equal(record()?.state, "subagents");
	emit("tool_call", { toolName: "bash", toolCallId: "t2" });
	assert.equal(record()?.state, "subagents", "another tool does not clear it");
	emit("tool_result", { toolCallId: "t1" });
	assert.equal(record()?.state, "working");
	// A wait on the operator outranks the subagent wait.
	emit("tool_call", { toolName: "task", toolCallId: "t3" });
	publish(session({ status: "busy", waitingOn: "ask" }));
	assert.equal(record()?.state, "waiting");
	emit("tool_result", { toolCallId: "t3" });
	assert.equal(record()?.state, "waiting");
	// The end of the run drops whatever the tool results did not.
	emit("tool_call", { toolName: "task", toolCallId: "t4" });
	emit("agent_end");
	publish(session({ status: "busy" }));
	assert.equal(record()?.state, "working", "the next turn starts clean");
});

test("writes the first state at session start when another copy of the core published it before the hook subscribed", () => {
	publishedEarlier(session());
	assert.equal(record(), undefined);
	emit("session_start");
	assert.equal(record()?.state, "idle");
	assert.equal(record()?.sessionId, "sid");
});

test("keys omp started by hand in a shell terminal by its pid", () => {
	publish(session({ terminal: { pid: 4242, ppid: 4241 } }));
	const rec = record(path.join(mapDir, "pid-4242.json"));
	assert.equal(rec?.sessionId, "sid");
	assert.equal(rec?.terminalId, undefined);
});

test("ignores sessions without a terminal or a session file", () => {
	publish(session({ subagent: true, terminal: undefined }));
	publish(session({ sessionFile: undefined }));
	publish(session({ terminal: { ...terminal, vscodeTerminal: "../escape" } }));
	assert.equal(fs.existsSync(mapDir), false);
});

test("removes the record on a deliberate exit and keeps it when VS Code closes or omp crashes", () => {
	publish(session());
	exitWith(sessionFile, { kind: "signal", reason: "sighup" });
	emit("session_shutdown");
	assert.ok(record(), "SIGHUP from a closing VS Code keeps the record for restore");

	exitWith(sessionFile, { kind: "fatal" });
	emit("session_shutdown");
	assert.ok(record(), "a crash keeps the record for restore");

	exitWith(sessionFile, { kind: "exit" });
	emit("session_shutdown");
	assert.equal(record(), undefined);
});

test("removes the record on exit when the session file is already gone", () => {
	publish(session({ sessionFile: path.join(agentDir, "sessions", "-work-proj", "missing.jsonl") }));
	emit("session_shutdown");
	assert.equal(record(), undefined, "nothing to restore, so the record is dropped");
});

test("follows a /move that keeps the session id and changes its file and cwd", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const moved = path.join(agentDir, "sessions", "-work-moved", "s.jsonl");
	fs.mkdirSync(path.dirname(moved), { recursive: true });
	let file = sessionFile;
	let cwd = "C:\\work\\proj";
	try {
		setContext({
			sessionManager: {
				getSessionId: () => "sid",
				getSessionFile: () => file,
				getCwd: () => cwd,
			},
		});
		publish(session());
		emit("session_start");
		assert.equal(record()?.sessionFile, sessionFile);
		file = moved;
		cwd = "C:\\work\\moved";
		t.mock.timers.tick(300);
		assert.equal(record()?.sessionFile, moved);
		assert.equal(record()?.cwd, cwd);
		assert.equal(record()?.sessionId, "sid");
	} finally {
		emit("session_shutdown");
		setContext({});
	}
});

test("reads the exit from the file the session moved to", () => {
	const moved = path.join(path.dirname(sessionFile), "moved.jsonl");
	publish(session());
	publish(session({ sessionId: "sid-2", sessionFile: moved, movedFrom: "sid", status: "busy" }));
	assert.equal(record()?.sessionFile, moved);
	exitWith(moved, { kind: "exit" });
	emit("session_shutdown");
	assert.equal(record(), undefined);
});

test("never throws into omp, even when the record cannot be written", () => {
	// A directory where the map file should go makes the rename fail.
	fs.mkdirSync(mapFile, { recursive: true });
	assert.doesNotThrow(() => publish(session({ status: "busy", waitingOn: "ask" })));
});

/** What the hook told omp to put in the tab title. */
const titled: string[] = [];
const titleUi = { ui: { setTitle: (title: string) => titled.push(title) } };

/** Runs `fn` with the launch's title request set, and the fake omp title state it needs. */
function withTitleEnv<T>(env: { bare?: boolean; collapse?: "initials" | "ellipsis" }, fn: () => T): T {
	const beforeBare = process.env[BARE_TITLE_ENV];
	const beforeCollapse = process.env[TITLE_COLLAPSE_ENV];
	if (env.bare) process.env[BARE_TITLE_ENV] = "1";
	else delete process.env[BARE_TITLE_ENV];
	if (env.collapse) process.env[TITLE_COLLAPSE_ENV] = env.collapse;
	else delete process.env[TITLE_COLLAPSE_ENV];
	try {
		titled.length = 0;
		setContext(titleUi);
		return fn();
	} finally {
		emit("session_shutdown");
		setSessionName(undefined);
		setContext({});
		if (beforeBare === undefined) delete process.env[BARE_TITLE_ENV];
		else process.env[BARE_TITLE_ENV] = beforeBare;
		if (beforeCollapse === undefined) delete process.env[TITLE_COLLAPSE_ENV];
		else process.env[TITLE_COLLAPSE_ENV] = beforeCollapse;
	}
}

test("a launch that asked for it shows the bare session title, without omp's brand prefix", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	withTitleEnv({ bare: true }, () => {
		setSessionName("Test Session");
		publish(session());
		emit("session_start");
		assert.equal(titled.at(-1), "Test Session");
		const calls = titled.length;
		// omp sets its own title again on a rename, resume, or focus swap.
		t.mock.timers.tick(300);
		assert.equal(titled.length, calls + 1, "re-asserts the bare title");
		assert.equal(titled.at(-1), "Test Session");
	});
});

test("an unnamed session is labeled with its folder", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	withTitleEnv({ bare: true }, () => {
		publish(session({ cwd: "C:\\work\\proj" }));
		emit("session_start");
		assert.equal(titled.at(-1), "proj");
	});
});

test("without the launch request the tab keeps omp's own title", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	withTitleEnv({}, () => {
		setSessionName("Test Session");
		publish(session());
		emit("session_start");
		t.mock.timers.tick(300);
		assert.deepEqual(titled, []);
	});
});

test("stops asserting the title once the session ends", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	withTitleEnv({ bare: true }, () => {
		setSessionName("Test Session");
		publish(session());
		emit("session_start");
		emit("session_shutdown");
		const calls = titled.length;
		t.mock.timers.tick(300);
		assert.equal(titled.length, calls, "the interval is cleared with the session");
	});
});

/** The extension's report of which omp terminal has the keyboard. */
function focusFile(key: string | undefined): void {
	const file = path.join(mapDir, "focused.json");
	fs.mkdirSync(mapDir, { recursive: true });
	if (key === undefined) fs.rmSync(file, { force: true });
	else fs.writeFileSync(file, JSON.stringify({ key }));
}

test("abbreviates a tab that does not have the keyboard", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	withTitleEnv({ bare: true, collapse: "initials" }, () => {
		setSessionName("Test Session");
		publish(session());
		focusFile("another-terminal");
		emit("session_start");
		assert.equal(titled.at(-1), "TS");
		focusFile("test-terminal");
		t.mock.timers.tick(300);
		assert.equal(titled.at(-1), "Test Session", "the focused tab shows the full title");
		focusFile(undefined);
		t.mock.timers.tick(300);
		assert.equal(titled.at(-1), "Test Session", "an unknown focus keeps it full");
	});
});

test("cuts an unfocused tab title short for the ellipsis mode", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	withTitleEnv({ bare: true, collapse: "ellipsis" }, () => {
		setSessionName("Fix the user-auth bug");
		publish(session());
		focusFile("another-terminal");
		emit("session_start");
		assert.equal(titled.at(-1), "Fix the user-auth…");
		focusFile("test-terminal");
		t.mock.timers.tick(300);
		assert.equal(titled.at(-1), "Fix the user-auth bug");
	});
});

test("keeps titles full without the collapse request", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	withTitleEnv({ bare: true }, () => {
		setSessionName("Test Session");
		publish(session());
		focusFile("another-terminal");
		emit("session_start");
		t.mock.timers.tick(300);
		assert.equal(titled.at(-1), "Test Session");
	});
});

test("ellipsisTitle cuts only titles longer than the limit", () => {
	assert.equal(ellipsisTitle("Fix the user-auth bug"), "Fix the user-auth…");
	assert.equal(ellipsisTitle("Test Session"), "Test Session");
	assert.equal(ellipsisTitle("a".repeat(30), 5), "aaaaa…");
});

test("abbreviateTitle keeps the first character of every part", () => {
	assert.equal(abbreviateTitle("Test Session"), "TS");
	assert.equal(abbreviateTitle("fix the user-auth bug"), "ftuab");
	assert.equal(abbreviateTitle("ÜberStraße 2"), "Ü2");
	assert.equal(abbreviateTitle("---"), "");
});

test("heartbeatExpired leaves room for an extension host restart", () => {
	assert.equal(heartbeatExpired(1_000, 9_000), false, "a reload can take several seconds");
	assert.equal(heartbeatExpired(1_000, 12_000), true, "a window that never comes back ends the session");
});

test("heartbeatExpired does not count time from before a wake", () => {
	assert.equal(heartbeatExpired(1_000, 601_000, 600_500), false, "the window has had half a second since the wake");
	assert.equal(heartbeatExpired(1_000, 611_000, 600_500), true, "and it still has not beaten ten seconds later");
});

test("awakeClock moves to the first tick after a gap, and stays there while ticks keep coming", () => {
	let now = 1_000;
	const clock = awakeClock(() => now);
	now += 300;
	assert.equal(clock(), 1_000, "regular ticks keep the start");
	now += 600_000;
	const woke = now;
	assert.equal(clock(), woke, "a tick ten minutes late is a wake");
	now += 300;
	assert.equal(clock(), woke);
});

test("a wake from sleep does not end the session, and a window that stays gone still does", (t) => {
	t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_700_000_000_000 });
	const exit = t.mock.method(process, "exit", (() => undefined) as unknown as typeof process.exit);
	const alive = path.join(mapDir, "test-terminal.alive");
	const touch = () => {
		fs.mkdirSync(mapDir, { recursive: true });
		fs.writeFileSync(alive, "");
		const seconds = Date.now() / 1000;
		fs.utimesSync(alive, seconds, seconds);
	};
	// tick() moves Date to its end before it runs the timers, so a long one would look like a sleep.
	const run = (ms: number) => {
		for (let i = 0; i < ms / 300; i++) t.mock.timers.tick(300);
	};
	withTitleEnv({}, () => {
		publish(session());
		touch();
		emit("session_start");
		t.mock.timers.tick(300);
		assert.equal(exit.mock.callCount(), 0);
		// The lid closes for ten minutes: timers stop, the wall clock does not.
		t.mock.timers.setTime(Date.now() + 600_000);
		t.mock.timers.tick(300);
		assert.equal(exit.mock.callCount(), 0, "the window has not had a chance to beat since the wake");
		run(9_600);
		assert.equal(exit.mock.callCount(), 0, "still inside the ten seconds the window gets");
		run(600);
		assert.ok(exit.mock.callCount() > 0, "a window that never beats again ends the session");
	});
});

import assert = require("node:assert/strict");
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "node:test";
import { setImmediate as nextTurn, setTimeout as sleep } from "node:timers/promises";
import * as vscode from "vscode";
import { TerminalPlaces } from "../src/places";
import { SessionGroups } from "../src/sessionGroups";
import type { SessionIndex, SessionInfo } from "../src/sessions";
import { TerminalTracker } from "../src/tracker";
import { type EditorArea, type FakeTerminal, TabInputText } from "./editorArea";

const testing = (vscode as unknown as { __testing: { area: EditorArea; values: Map<string, unknown>; created: FakeTerminal[]; reset(): void } }).__testing;
const { area } = testing;
const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const c of cleanups.splice(0)) c();
	testing.reset();
});

const index = { find: (file: string) => ({ file, id: path.basename(file, ".jsonl") }) as SessionInfo, continuations: () => [], predecessors: () => [] } as unknown as SessionIndex;

/** A window: its storage outlives a reload, which `reload` starts a new tracker for. */
function openWindow(memento = new Map<string, unknown>(), leased: (ids: readonly string[]) => Promise<ReadonlySet<string>> = async () => new Set()) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-places-"));
	testing.values.set("omp.agentDir", dir);
	testing.values.set("omp.terminalTabGroup", "last");
	const ctx = {
		globalState: { get: () => undefined, update: async () => {} },
		workspaceState: { get: (key: string) => structuredClone(memento.get(key)), update: async (key: string, value: unknown) => void memento.set(key, structuredClone(value)) },
		asAbsolutePath: (p: string) => path.join("/ext", p),
	} as unknown as vscode.ExtensionContext;
	const groups = new SessionGroups(ctx);
	const t = new TerminalTracker(ctx, "hook.ts", index, leased, groups);
	const inner = t as unknown as { tracked: { terminal: vscode.Terminal; sessionFile?: string; pid?: number; reported: boolean }[]; notePlaces(): void };
	cleanups.push(() => {
		t.dispose();
		groups.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	const file = (name: string) => {
		const f = path.join(dir, `${name}.jsonl`);
		fs.writeFileSync(f, "");
		return f;
	};
	/** Opens a session whose tab is named after it, or like all others. */
	const open = async (sessionFile: string, named = true, location?: "panel") => {
		const terminal = (await t.launch({ sessionFile, cwd: "/", ...(location ? { location } : {}) })) as unknown as FakeTerminal;
		if (named) terminal.name = path.basename(sessionFile, ".jsonl");
		return terminal;
	};
	/** Restarts it. A real process stands in for omp, which exits as its terminal closes. */
	const restart = async (sessionFile: string, work?: () => Promise<void>) => {
		const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20_000)"], { stdio: "ignore" });
		await once(child, "spawn");
		const entry = inner.tracked.find((e) => e.sessionFile === sessionFile)!;
		Object.assign(entry, { pid: child.pid, reported: true });
		const old = entry.terminal as unknown as FakeTerminal;
		const dispose = old.dispose;
		old.dispose = () => {
			dispose();
			child.kill("SIGKILL");
		};
		await t.restart(sessionFile, work);
		const now = inner.tracked.find((e) => e.sessionFile === sessionFile)!.terminal as unknown as FakeTerminal;
		assert.notEqual(now, old);
		if (old.name !== "omp") now.name = old.name;
		return now;
	};
	const saved = () => memento.get("omp.openSessions") as { sessionFile: string; place?: object }[];
	return { t, inner, groups, memento, file, open, restart, saved };
}

/** Two locked groups beside the files: `alone`, and `a b c` of one session group. */
async function threeGroups(named = true) {
	const w = openWindow();
	area.openTab(area.groups[0], new TabInputText("file:/notes"), () => "notes", true);
	const [alone, a, b, c] = ["alone", "a", "b", "c"].map(w.file);
	const team = w.groups.create("Team")!;
	for (const f of [a, b, c]) w.groups.assign(path.basename(f, ".jsonl"), team.id);
	for (const f of [alone, a, b, c]) await w.open(f, named);
	area.run("workbench.action.focusFirstEditorGroup", []);
	area.reshaped = 0;
	return { ...w, alone, a, b, c };
}

for (const replacesObjects of [false, true]) {
	const on = replacesObjects ? " (VS Code before stable tab objects)" : "";

	test(`a session alone in its locked group restarts there, and no group opens or closes${on}`, async () => {
		const { alone, restart } = await threeGroups();
		area.replacesObjects = replacesObjects;
		const before = area.picture();
		assert.deepEqual(before, ["*notes", "L *alone", "L a b *c"]);
		let meanwhile: string[] = [];
		await restart(alone, async () => void (meanwhile = area.picture()));
		assert.deepEqual(meanwhile, ["*notes", "L *alone", "L a b *c"], "a tab of the same name holds its place");
		assert.equal(area.tabOf(testing.created.at(-1)), area.groups[1].tabs[0]);
		assert.deepEqual(area.picture(), before);
		assert.equal(area.reshaped, 0);
		assert.equal(area.active, area.groups[0], "files still open where they did");
	});

	test(`after a group closed, a session group's next session still joins its own group${on}`, async () => {
		const { alone, t, file, groups, open, inner } = await threeGroups();
		area.replacesObjects = replacesObjects;
		groups.assign("d", groups.groups()[0].id);
		assert.ok(t.close(alone));
		assert.deepEqual(area.picture(), ["*notes", "L a b *c"]);
		assert.equal(inner.tracked.length, 4, "forgotten a moment later");
		await open(file("d"));
		assert.deepEqual(area.picture(), ["*notes", "L a b c *d"]);
	});
}

test("a session behind another tab restarts at its position, behind that tab", async () => {
	const { a, b, restart } = await threeGroups();
	const before = area.picture();
	await restart(a);
	await restart(b);
	assert.deepEqual(area.picture(), before);
	assert.equal(area.reshaped, 0);
	assert.equal(area.active, area.groups[0]);
});

test("sessions restarted at the same time each find their own place", async () => {
	const { alone, a, b, c, restart, inner } = await threeGroups();
	const before = area.picture();
	const order = inner.tracked.map((e) => e.sessionFile);
	const terminals = await Promise.all([c, alone, a, b].map((f) => restart(f)));
	for (const t of terminals) assert.equal(area.tabOf(t)?.label, t.name);
	assert.deepEqual(area.picture(), before);
	assert.equal(area.reshaped, 0);
	assert.deepEqual(inner.tracked.map((e) => e.sessionFile).sort(), [...order].sort());
});

test("a session whose tab is named like all others still restarts in its own place", async () => {
	const { a, b, restart, inner } = await threeGroups(false);
	const order = () => area.groups[2].tabs.map((t) => inner.tracked.find((e) => (e.terminal as unknown) === t.terminal)?.sessionFile);
	const before = order();
	await restart(b);
	await restart(a);
	assert.deepEqual(order(), before);
	assert.deepEqual(area.picture(), ["*notes", "L *omp", "L omp omp *omp"]);
});

test("a tab that cannot be told from others is found, also in the background, and what showed before shows again", async () => {
	const { b } = await threeGroups(false);
	Object.assign(vscode.window, { state: { focused: false } });
	cleanups.push(() => Object.assign(vscode.window, { state: { focused: true } }));
	// As after an extension host restart: nothing is known from launching them.
	const places = new TerminalPlaces(() => vscode.Uri.file("/icon"));
	cleanups.push(() => places.dispose());
	const { terminal } = area.groups[2].tabs[1];
	assert.equal(places.placeOf(terminal as unknown as vscode.Terminal), undefined);
	const berth = await places.hold(terminal as unknown as vscode.Terminal);
	assert.ok(berth && "home" in berth);
	assert.deepEqual([berth.home.ref?.column, berth.index, berth.holder], [3, 1, undefined], b);
	assert.deepEqual(area.picture().map((g) => g.replaceAll("\u200b", "")), ["*notes", "L *omp", "L omp omp *omp"]);
	assert.equal(area.active, area.groups[0]);
	// Showing one after another does not mix them up either.
	for (const i of [0, 2]) {
		const next = await places.hold(area.groups[2].tabs[i].terminal as unknown as vscode.Terminal);
		assert.ok(next && "home" in next);
		assert.deepEqual([next.home.ref?.column, next.index], [3, i]);
		places.release(next);
	}
});

test("a restart that cannot keep the place never leaves two of the session open", async () => {
	const { a, inner, restart } = await threeGroups();
	Object.assign((inner as unknown as { places: object }).places, { hold: async () => Promise.reject(new Error("no")) });
	await restart(a);
	assert.equal(inner.tracked.filter((e) => e.sessionFile === a).length, 1);
	assert.equal(area.terminals.length, 4);
	assert.deepEqual(area.picture().map((g) => g.replaceAll("*", "")), ["notes", "L alone", "L b c a"], "it joins its session group's tabs");
});

test("a pinned session comes back pinned, and the keyboard returns to the session beside it", async () => {
	const { a, b, restart, inner } = await threeGroups();
	const terminal = (f: string) => inner.tracked.find((e) => e.sessionFile === f)!.terminal as unknown as FakeTerminal;
	terminal(a).show();
	area.run("workbench.action.pinEditor", []);
	terminal(b).show();
	terminal(b).shown.length = 0;
	await restart(a);
	assert.deepEqual(area.picture(), ["*notes", "L *alone", "L a^ *b c"]);
	assert.deepEqual(terminal(b).shown, [false], "not shown with preserveFocus: the new tab took its place and its keyboard");
	assert.equal(area.active, area.groups[2]);
});

test("a session in the panel restarts between the same neighbours", async () => {
	const { file, open, restart } = openWindow();
	const files = ["a", "b", "c"].map(file);
	for (const f of files) await open(f, true, "panel");
	const b = await restart(files[1]);
	assert.deepEqual(area.panel.map((t) => t.name), ["a", "b", "c"]);
	assert.deepEqual(b.shown, [], "the panel does not come up");
});

test("a reload puts the sessions back into the groups VS Code kept, with their order and what was showing", async () => {
	const { memento, inner, b, saved } = await threeGroups();
	(inner.tracked[2].terminal as unknown as FakeTerminal).show();
	inner.notePlaces();
	const names = () => saved().map((s) => path.basename(s.sessionFile, ".jsonl"));
	assert.deepEqual(names(), ["alone", "a", "b", "c"]);
	assert.ok(b);
	const before = area.picture();
	// VS Code closes with the window: the sessions' tabs go, their groups stay, empty and locked.
	const kept = area.groups;
	for (const e of [...inner.tracked]) (e.terminal as unknown as FakeTerminal).dispose("shutdown");
	const after = area.groups.length;
	assert.equal(after, 1, "the model closes them, as VS Code does while a window lives");
	inner.notePlaces();
	assert.ok(saved().every((s) => s.place), "the places are not overwritten by a window being taken apart");
	area.groups = [kept[0], ...[1, 2].map(() => area.addGroup())];
	for (const g of area.groups.slice(1)) g.locked = true;
	area.reshaped = 0;

	const next = openWindow(memento);
	await next.t.start();
	const order = saved().map((s) => s.sessionFile);
	assert.deepEqual(order.map((f) => path.basename(f, ".jsonl")), ["alone", "a", "b", "c"]);
	for (const e of next.inner.tracked) (e.terminal as unknown as FakeTerminal).name = path.basename(e.sessionFile!, ".jsonl");
	assert.deepEqual(area.picture(), before);
	assert.equal(area.reshaped, 0, "no group opened");
});

test("sessions whose groups are gone get new ones, together as before", async () => {
	const { memento, inner } = await threeGroups();
	inner.notePlaces();
	for (const e of [...inner.tracked]) (e.terminal as unknown as FakeTerminal).dispose("shutdown");
	assert.deepEqual(area.picture(), ["*notes"]);
	const next = openWindow(memento);
	await next.t.start();
	for (const e of next.inner.tracked) (e.terminal as unknown as FakeTerminal).name = path.basename(e.sessionFile!, ".jsonl");
	assert.deepEqual(area.picture(), ["*notes", "L *alone", "L a b *c"]);
});

test("a session another omp held at startup goes to its group later, wherever that has moved", async () => {
	const memento = new Map<string, unknown>();
	let held = true;
	const checks: (readonly string[])[] = [];
	const { t, file, inner, saved } = openWindow(memento, async (ids) => {
		checks.push(ids);
		return new Set(ids.filter((id) => held && id === "late"));
	});
	const [first, late] = ["first", "late"].map(file);
	area.openTab(area.groups[0], new TabInputText("file:/notes"), () => "notes", true);
	for (const g of [area.addGroup(), area.addGroup()]) g.locked = true;
	memento.set("omp.openSessions", [first, late].map((sessionFile, i) => ({ sessionFile, cwd: "/", place: { column: i + 2, index: 0, shown: true } })));
	await t.start();
	assert.deepEqual(checks, [["first", "late"]], "one lease lookup covers the restore batch");
	assert.deepEqual(area.picture(), ["*notes", "L *omp", "L "]);
	(inner.tracked[0].terminal as unknown as FakeTerminal).dispose();
	assert.deepEqual(area.picture(), ["*notes", "L "], "its group is the second one now");

	held = false;
	const later = t as unknown as { heldFreed: boolean; reapAndRestore(): Promise<void> };
	later.heldFreed = true;
	area.reshaped = 0;
	await later.reapAndRestore();
	assert.deepEqual(area.picture(), ["*notes", "L *omp"]);
	assert.equal(area.reshaped, 0);
	assert.equal(area.active, area.groups[0]);
	assert.ok(saved().some((s) => s.sessionFile === late));
});

test("restored tabs in one editor group wait for the previous PTY, then start before its agent reports", async (context) => {
	const { t, memento, file } = openWindow();
	const [a, b] = ["a", "b"].map(file);
	memento.set("omp.openSessions", [a, b].map((sessionFile, index) => ({ sessionFile, cwd: "/", place: { column: 1, index } })));
	let resolvePty!: (pid: number) => void;
	const pty = new Promise<number>((resolve) => { resolvePty = resolve; });
	const create = area.createTerminal.bind(area);
	context.mock.method(area, "createTerminal", (options: Record<string, unknown>) => {
		const terminal = create(options);
		if (area.terminals.length === 1) terminal.processId = pty;
		return terminal;
	});
	const started = t.start();
	try {
		await nextTurn();
		assert.equal(area.terminals.length, 1, "the next tab would hide the first terminal before it can spawn");
		resolvePty(1);
		await started;
		assert.equal(area.terminals.length, 2);
		assert.equal(t.startingSessions().length, 2, "both agents are still initializing");
	} finally {
		resolvePty(1);
		await started;
	}
});

test("an extension host restart keeps the sessions still waiting to be restored", async () => {
	const memento = new Map<string, unknown>();
	const first = openWindow(memento);
	const [a, waiting] = ["a", "waiting"].map(first.file);
	const terminal = await first.open(a);
	memento.set("omp.openSessions", [{ sessionFile: a, cwd: "/", place: { column: 2, index: 0 } }, { sessionFile: waiting, cwd: "/" }]);
	// The terminal lives on, and its omp's record says which session it runs.
	const next = openWindow(memento);
	testing.values.set("omp.restoreOnStartup", "ask");
	const maps = path.join(testing.values.get("omp.agentDir") as string, "vscode-terminals");
	fs.mkdirSync(maps, { recursive: true });
	const key = (terminal.creationOptions.env as Record<string, string>).OMP_VSCODE_TERMINAL;
	fs.writeFileSync(path.join(maps, `${key}.json`), JSON.stringify({ sessionFile: a, cwd: "/", state: "idle", pid: process.pid }));
	await next.t.start();
	await sleep(20);
	assert.deepEqual(next.saved().map((s) => s.sessionFile), [a, waiting]);
	assert.ok(next.saved()[0].place);
});

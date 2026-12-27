import assert = require("node:assert/strict");
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { deleteBackups, listBackups, SessionChanged, swapIn } from "../src/backups";
import type { HookReply } from "../src/hookProtocol";
import { SessionMaintenance } from "../src/maintenance";
import { normPath } from "../src/config";
import type { OpenSession } from "../src/tracker";
import { Cancelled } from "../src/trimmer";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-maintenance-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const file = path.join(tmp, "sessions", "-w", "s.jsonl");
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, "original\n");
const session = { id: "s", file };

interface Fakes {
	open?: Partial<OpenSession> | false;
	reply?: HookReply | ((signal: AbortSignal) => Promise<HookReply>);
	trim?: (signal: AbortSignal | undefined) => Promise<void>;
	free?: boolean;
}

/** A service over fakes that record what ran, in order. */
function service({ open = {}, reply = { id: "r", status: "done", method: "handoff", stats: { tokens: 70_000 } }, trim = async () => {}, free = true }: Fakes = {}) {
	const ran: string[] = [];
	const live = open && ({ state: "idle", launching: false, key: "k", byHand: false, ...open } as OpenSession);
	const m = new SessionMaintenance(
		{
			openSessions: () => new Map(live ? [[normPath(file), live]] : []),
			restart: async (_file, work, onReopen) => {
				ran.push("close");
				try {
					await work?.();
				} finally {
					onReopen?.();
					ran.push("reopen");
				}
			},
			withLock: async (_file, work) => {
				ran.push("lock");
				return work();
			},
		},
		{
			compact: async (_key, o) => {
				ran.push("compact");
				return typeof reply === "function" ? reply(o.signal) : reply;
			},
		},
		{
			trim: async (_file, _id, isFree, o) => {
				ran.push("trim");
				await trim(o?.signal);
				await isFree();
				return { bytes: 839 * 1024 * 1024, keptBytes: 4 * 1024 * 1024, prompts: 1, replies: 1, toolCalls: 0, compactions: 1, compactedTo: [], backup: "b" };
			},
		},
		async () => free,
	);
	return { m, ran };
}

test("cleaning up compacts, closes, trims and reopens, in that order", async () => {
	const { m, ran } = service();
	await m.run(session, "clean");
	assert.deepEqual(ran, ["compact", "close", "trim", "reopen"]);
	assert.deepEqual(m.outcome("s"), { kind: "done", text: "Compacted the context to 70K tokens with a handoff. Trimmed the session file from 839 MB to 4.0 MB. Restarted the session." });
	assert.equal(m.task("s"), undefined);
});

test("each action does only its own part", async () => {
	for (const [action, want] of [["compact", ["compact"]], ["restart", ["close", "reopen"]], ["trim", ["close", "trim", "reopen"]]] as const) {
		const { m, ran } = service();
		await m.run(session, action);
		assert.deepEqual(ran, want, action);
	}
	const closed = service({ open: false });
	await closed.m.run(session, "trim");
	assert.deepEqual(closed.ran, ["lock", "trim"]);
});

test("a failed or cancelled trim still reopens the session", async () => {
	const failed = service({ trim: async () => Promise.reject(new Error("disk full")) });
	await failed.m.run(session, "trim");
	assert.deepEqual(failed.ran, ["close", "trim", "reopen"]);
	assert.deepEqual(failed.m.outcome("s"), { kind: "failed", text: "disk full" });

	const { m, ran } = service({ trim: (signal) => new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Cancelled()))) });
	const done = m.run(session, "clean");
	while (!ran.includes("trim")) await new Promise((r) => setImmediate(r));
	m.cancel("s");
	assert.equal(m.task("s")?.cancelling, true);
	await done;
	assert.deepEqual(ran, ["compact", "close", "trim", "reopen"]);
	assert.equal(m.outcome("s")?.kind, "cancelled");
	assert.match(m.outcome("s")?.text ?? "", /^Compacted the context.*Cancelled the rest\.$/);
});

test("a failed compaction leaves the session open and untrimmed", async () => {
	const { m, ran } = service({ reply: { id: "r", status: "failed", error: "handoff: offline" } });
	await m.run(session, "clean");
	assert.deepEqual(ran, ["compact"]);
	assert.deepEqual(m.outcome("s"), { kind: "failed", text: "handoff: offline" });
});

test("a session that is working, or that another omp may own, is not touched", async () => {
	const working = service({ open: { state: "working" } });
	await working.m.run(session, "restart");
	assert.deepEqual(working.ran, []);
	assert.equal(working.m.outcome("s")?.kind, "failed");
	const held = service({ open: false, free: false });
	await held.m.run(session, "trim");
	assert.deepEqual(held.ran, []);
	assert.match(held.m.outcome("s")?.text ?? "", /Another omp/);
});

test("one session runs one job at a time", async () => {
	const { m, ran } = service();
	await Promise.all([m.run(session, "restart"), m.run(session, "clean")]);
	assert.deepEqual(ran, ["close", "reopen"]);
});

test("the trimmed copy takes the session's place and time, and the original becomes a backup", () => {
	const root = path.join(tmp, "backups");
	const old = new Date("2026-01-02T03:04:05Z");
	fs.utimesSync(file, old, old);
	const copy = path.join(path.dirname(file), "copy.tmp");
	fs.writeFileSync(copy, "new\n");
	const backup = swapIn(file, copy, fs.statSync(file), root);
	assert.equal(fs.readFileSync(file, "utf8"), "new\n");
	assert.equal(fs.statSync(file).mtimeMs, old.getTime());
	assert.equal(fs.readFileSync(backup, "utf8"), "original\n");
	assert.equal(fs.existsSync(copy), false);
	assert.deepEqual(listBackups(file, root), [{ file: backup, bytes: 9 }]);
	assert.deepEqual(listBackups(path.join(path.dirname(file), "other.jsonl"), root), []);
	assert.equal(listBackups(undefined, root).length, 1);

	const before = fs.statSync(file);
	fs.appendFileSync(file, "a prompt\n");
	fs.writeFileSync(copy, "stale\n");
	assert.throws(() => swapIn(file, copy, before, root), SessionChanged);
	assert.equal(fs.readFileSync(file, "utf8"), "new\na prompt\n");
	assert.equal(listBackups(file, root).length, 1);

	deleteBackups(listBackups(file, root));
	assert.deepEqual(listBackups(undefined, root), []);
	assert.equal(fs.existsSync(path.dirname(backup)), false);
});

import assert = require("node:assert/strict");
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { planTrim, Refusal, scanSession, sessionStats, writeTrimmed } from "../hook/trimCore";

type Entry = Record<string, unknown> & { id: string };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-trim-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
let n = 0;

const HEADER = { type: "session", version: 3, id: "s1", timestamp: "2026-09-23T01:18:39.373Z", cwd: "/w" };

/** Writes a session whose entries follow each other, unless an entry names its own parent. */
function sessionFile(entries: Entry[], tail = "\n"): string {
	let parentId: string | null = null;
	const lines: unknown[] = [HEADER];
	for (const e of entries) {
		lines.push({ parentId, ...e });
		parentId = e.id;
	}
	const file = path.join(tmp, `${++n}.jsonl`);
	fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + tail);
	return file;
}

const user = (id: string, text = id): Entry => ({ type: "message", id, message: { role: "user", content: [{ type: "text", text }] } });
const reply = (id: string, calls = 0): Entry => ({ type: "message", id, message: { role: "assistant", content: [{ type: "text", text: "x".repeat(200) }, ...Array.from({ length: calls }, () => ({ type: "toolCall" }))] } });
const compaction = (id: string, fields: Record<string, unknown> = {}): Entry => ({ type: "compaction", id, summary: "so far", tokensAfter: 50_000, ...fields });

async function trimmed(entries: Entry[]) {
	const file = sessionFile(entries);
	const session = await scanSession(file);
	const plan = planTrim(session.entries);
	assert.ok(plan, "has something to cut at");
	const out = `${file}.out`;
	writeTrimmed(file, out, session, plan);
	const [header, ...kept] = fs.readFileSync(out, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l));
	return { header, kept, ids: kept.map((e) => e.id), stats: sessionStats(session, plan), size: fs.statSync(out).size };
}

test("a trim keeps the prompts, the last compaction and all after it, in one chain", async () => {
	const { header, kept, ids, stats, size } = await trimmed([user("u1"), reply("a1", 2), compaction("c1"), user("u2"), reply("a2"), compaction("c2", { firstKeptEntryId: "u2" }), reply("a3")]);
	assert.deepEqual(header, HEADER);
	assert.deepEqual(ids, ["u1", "u2", "a2", "c2", "a3"], "a1 and the older compaction are summarized by c2");
	assert.deepEqual(kept.map((e) => e.parentId), [null, "u1", "u2", "a2", "c2"]);
	assert.deepEqual([stats.prompts, stats.replies, stats.toolCalls, stats.compactions], [2, 3, 2, 2]);
	assert.deepEqual(stats.compactedTo, [50_000, 50_000]);
	assert.ok(Math.abs(stats.keptBytes! - size) < 50, "the size told beforehand matches the file");
});

test("settings, the last todo list and labels of kept entries survive; finished job records do not", async () => {
	const todo = (id: string): Entry => ({ type: "message", id, message: { role: "toolResult", toolName: "todo", details: { phases: [] } } });
	const { ids } = await trimmed([
		{ type: "model_change", id: "m1" },
		{ type: "mode_change", id: "mode1" },
		{ type: "mode_change", id: "mode2" },
		user("u1"),
		reply("a1"),
		todo("t1"),
		todo("t2"),
		{ type: "custom", id: "job", customType: "job_result" },
		{ type: "custom", id: "note", customType: "context_note" },
		{ type: "label", id: "l1", targetId: "u1" },
		{ type: "label", id: "l2", targetId: "a1" },
		compaction("c1"),
	]);
	assert.deepEqual(ids, ["m1", "mode2", "u1", "t2", "note", "l1", "c1"]);
});

test("history stays from the last compaction any model can read, not from one only OpenAI can replay", async () => {
	const native = compaction("c2", { preserveData: { openaiRemoteCompaction: {} }, firstKeptEntryId: "a1" });
	const { ids, stats } = await trimmed([user("u0"), reply("a0"), compaction("c1"), reply("a1"), native, reply("a2")]);
	assert.deepEqual(ids, ["u0", "c1", "a1", "c2", "a2"]);
	assert.equal(stats.olderKept, true);
	const session = await scanSession(sessionFile([user("u0"), reply("a0"), native]));
	assert.equal(planTrim(session.entries), undefined);
	assert.equal(sessionStats(session, undefined).needsCompact, true);
});

test("only the active branch is kept, and an entry that moved the leaf is resolved as omp does", async () => {
	const { ids, kept } = await trimmed([user("u1"), compaction("c1"), reply("left"), { ...reply("right"), parentId: "c1" }, { type: "label", id: "jump", targetId: "c1", parentId: "right", activeLeafId: "right" }]);
	assert.deepEqual(ids, ["u1", "c1", "right"]);
	assert.ok(kept.every((e) => !("activeLeafId" in e)));
});

test("a damaged or foreign file is refused, but a line omp is still writing is only left out", async () => {
	const partial = sessionFile([user("u1"), compaction("c1")], '\n{"type":"message","id":"a1","mess');
	assert.equal((await scanSession(partial, { live: true })).entries.length, 2);
	await assert.rejects(scanSession(partial), Refusal);
	const broken = sessionFile([user("u1")]);
	fs.appendFileSync(broken, `{"type":\n${JSON.stringify(user("u2"))}\n`);
	await assert.rejects(scanSession(broken, { live: true }), Refusal);
	const future = path.join(tmp, "future.jsonl");
	fs.writeFileSync(future, `${JSON.stringify({ ...HEADER, version: 4 })}\n`);
	await assert.rejects(scanSession(future), /version 4/);
	fs.writeFileSync(future, '{"hello":1}\n');
	await assert.rejects(scanSession(future), /not an omp session/);
});

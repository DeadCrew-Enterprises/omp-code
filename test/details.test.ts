import assert = require("node:assert/strict");
import { test } from "node:test";
import { blockedReason, cleanAction, detailRows, type SessionFacts, sharedBlock } from "../src/detailRows";
import { formatBytes, formatTokens } from "../src/format";
import { certainlyFree } from "../src/lease";
import { MemoryMonitor, parseFootprint, parseKilobytes, parseSmaps } from "../src/memory";
import { parseBlobGc } from "../src/storage";
import { sessionWarnings } from "../src/warnings";
import { normPath } from "../src/config";

const MB = 1024 * 1024;
const limits = { memory: 700 * MB, file: 250 * MB };

/** An open, idle session that has grown large in every way. */
function facts(fields: Partial<SessionFacts> = {}): SessionFacts {
	return {
		place: "here",
		state: "idle",
		size: 839 * MB,
		stats: { bytes: 839 * MB, prompts: 112, replies: 9000, toolCalls: 8000, compactions: 41, compactedTo: [60_000, 70_000, 80_000], keptBytes: 5 * MB },
		memory: 972 * MB,
		side: 200 * MB,
		backups: { count: 0, bytes: 0 },
		context: { tokens: 650_000, window: 1_000_000, jobs: 0 },
		limits,
		...fields,
	};
}
const row = (f: SessionFacts, key: string) => detailRows(f).find((r) => r.key === key)!;

test("a large session shows what each action would leave, and warns on the fields over their limit", () => {
	const f = facts();
	assert.deepEqual(detailRows(f).map((r) => [r.key, r.value, r.after, !!r.warn, r.action?.label]), [
		["memory", "972 MB", "about 678 MB", true, "Restart"],
		["file", "839 MB", "5.0 MB", true, "Trim & restart"],
		["context", "650K of 1M tokens (65%)", "about 70K", false, "Compact"],
		["side", "200 MB", undefined, false, undefined],
		["backups", "None", undefined, false, undefined],
	]);
	assert.match(row(f, "memory").note ?? "", /Trimming .* about 302 MB/);
	assert.equal(cleanAction(f)?.blocked, undefined);
});

test("no savings are promised where there are none", () => {
	const f = facts({ size: 4 * MB, memory: 310 * MB, stats: { ...facts().stats!, bytes: 4 * MB, keptBytes: 3.9 * MB }, context: { tokens: 71_000, window: 1_000_000 } });
	assert.equal(row(f, "memory").after, undefined);
	assert.equal(row(f, "file").action, undefined);
	assert.equal(row(f, "context").after, undefined);
	assert.equal(cleanAction(f), undefined);
	assert.ok(detailRows(f).every((r) => !r.warn));
});

test("a session without a readable compaction is compacted before it is trimmed", () => {
	const stats = { ...facts().stats!, keptBytes: undefined, needsCompact: true };
	assert.deepEqual(row(facts({ stats }), "file").action, { id: "clean", label: "Compact, trim & restart" });
	assert.match(row(facts({ stats, place: "closed", state: undefined }), "file").action?.blocked ?? "", /compaction first/);
});

test("actions wait for an idle agent in this window", () => {
	for (const state of ["working", "subagents", "waiting", "launching"] as const) assert.ok(blockedReason(facts({ state }), "restart"), state);
	assert.match(sharedBlock(detailRows(facts({ state: "working" }))) ?? "", /idle/, "said once for every row");
	assert.equal(sharedBlock(detailRows(facts())), undefined);
	assert.ok(blockedReason(facts({ place: "elsewhere" }), "trim"));
	assert.ok(blockedReason(facts({ working: true }), "compact"));
	assert.ok(blockedReason(facts({ byHand: true }), "restart"));
	assert.equal(blockedReason(facts({ byHand: true }), "compact"), undefined);
	assert.equal(blockedReason(facts({ place: "closed", state: undefined }), "trim"), undefined);
	assert.ok(blockedReason(facts({ hookSilent: true }), "compact"));
	assert.equal(blockedReason(facts({ hookSilent: true }), "trim"), undefined, "an older hook can still be restarted and trimmed");
});

test("memory output of each system is read, and unknown processes are skipped", () => {
	const footprint = "===\nomp [4402]: 64-bit    Footprint: 320226936 B (16384 bytes per page)\n===\nfootprint: Unable to find pid for process matching '9'\nomp (x) [77]: 64-bit    Footprint: 5 B (16384 bytes per page)\nSummary Footprint: 9 B\n";
	assert.deepEqual([...parseFootprint(footprint)], [[4402, 320226936], [77, 5]]);
	assert.deepEqual([...parseKilobytes("  12  2048\r\n 13 1\nerror\n")], [[12, 2048 * 1024], [13, 1024]]);
	assert.equal(parseSmaps("Rss:  900 kB\nPss:   500 kB\nPss_Anon: 1 kB\nSwapPss:  20 kB\n"), 520 * 1024);
	assert.equal(parseSmaps(""), undefined);
});

test("the monitor measures open sessions by file, once for calls made together", async () => {
	const asked: (readonly number[])[] = [];
	const monitor = new MemoryMonitor(
		() => new Map([[normPath("/s/a.jsonl"), { pid: 1 }], [normPath("/s/b.jsonl"), {}]]),
		() => true,
		async (pids) => {
			asked.push(pids);
			return new Map([[1, 42]]);
		},
	);
	await Promise.all([monitor.refresh(), monitor.refresh()]);
	assert.deepEqual(asked, [[1]]);
	assert.equal(monitor.of("/s/a.jsonl"), 42);
	assert.equal(monitor.of("/s/b.jsonl"), undefined);
	monitor.dispose();
});

test("a session counts as free only when omp says so for certain", () => {
	assert.equal(certainlyFree('{"held":[],"unknown":[]}', "a"), true);
	assert.equal(certainlyFree('{"held":["a"],"unknown":[]}', "a"), false);
	assert.equal(certainlyFree('{"held":[],"unknown":["a"]}', "a"), false);
	assert.equal(certainlyFree("{}", "a"), false);
	assert.throws(() => certainlyFree("not json", "a"));
});

test("warnings, sizes and omp gc output", () => {
	assert.deepEqual(sessionWarnings({ size: 251 * MB, memory: 701 * MB }, limits), ["memory", "file"]);
	assert.deepEqual(sessionWarnings({ size: 250 * MB }, limits), []);
	assert.deepEqual(sessionWarnings({ size: 9e15, memory: 9e15 }, { memory: Number.POSITIVE_INFINITY, file: Number.POSITIVE_INFINITY }), []);
	assert.deepEqual([900, 3 * MB, 839 * MB, 1153 * MB].map(formatBytes), ["1 KB", "3.0 MB", "839 MB", "1.13 GB"]);
	assert.deepEqual([820, 70_400, 999_900, 1_000_000, 1_250_000].map(formatTokens), ["820", "70K", "1M", "1M", "1.3M"]);
	assert.deepEqual(parseBlobGc('{"blobs":{"wouldDelete":13090,"deleted":0,"bytes":5}}'), { files: 13090, bytes: 5 });
	assert.throws(() => parseBlobGc("{}"));
});

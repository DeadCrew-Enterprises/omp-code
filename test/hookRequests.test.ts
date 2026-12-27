import assert = require("node:assert/strict");
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, test } from "node:test";
import { type RequestContext, RequestServer } from "../hook/requests";
import { HookClient, HookSilent } from "../src/hookClient";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-requests-"));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const servers: NodeJS.Timeout[] = [];
afterEach(() => {
	for (const s of servers.splice(0)) clearInterval(s);
	assert.deepEqual(fs.readdirSync(dir).filter((f) => !f.endsWith(".reply")), [], "no request or cancellation is left behind");
});

type CompactOptions = Parameters<NonNullable<RequestContext["compact"]>>[0];

/** A hook answering for terminal `key`, whose omp compacts with `compact`. */
function serve(key: string, compact: (o: CompactOptions) => Promise<void>, opts: { idle?: boolean; level?: string; chosen?: string } = {}) {
	const levels: string[] = [];
	let level = opts.level ?? "max";
	const api = {
		getThinkingLevel: () => level,
		setThinkingLevel: (l: string) => {
			level = l;
			levels.push(l);
		},
	};
	const ctx: RequestContext = {
		compact,
		getContextUsage: () => ({ tokens: 650_000, contextWindow: 1_000_000 }),
		getAsyncJobSnapshot: () => ({ running: [{}] }),
		sessionManager: { getBranch: () => [{ type: "thinking_level_change", configured: opts.chosen ?? level }] },
	};
	const server = new RequestServer(api, () => ctx, () => opts.idle ?? true);
	servers.push(setInterval(() => server.poll(path.join(dir, key)), 10));
	return levels;
}

const client = new HookClient(() => dir, 400);
const run = (key: string, signal = new AbortController().signal, methods: unknown[] = []) => client.compact(key, { signal, alive: () => true, onReply: (r) => methods.push(r.method) });

test("tells the context size and the running jobs", async () => {
	serve("a", async () => {});
	assert.deepEqual(await client.stats("a"), { tokens: 650_000, window: 1_000_000, jobs: 1 });
});

test("a handoff runs at low thinking, and the level the user chose comes back", async () => {
	const seen: string[] = [];
	const levels = serve("b", async (o) => void seen.push(o.mode));
	assert.equal((await run("b")).status, "done");
	assert.deepEqual(seen, ["handoff"]);
	assert.deepEqual(levels, ["low", "max"]);
	const auto = serve("b2", async () => {}, { level: "high", chosen: "auto" });
	await run("b2");
	assert.deepEqual(auto, ["low", "auto"], "not the level auto had resolved to");
	assert.deepEqual(await (async () => { const off = serve("b3", async () => {}, { level: "off" }); await run("b3"); return off; })(), []);
});

test("a handoff that runs out of output falls back to the other compactions", async () => {
	const methods: unknown[] = [];
	const levels = serve("c", async (o) => {
		// Long enough for the client, which looks a few times a second, to see each step.
		await new Promise((r) => setTimeout(r, 200));
		if (o.mode === "handoff") o.onError(new Error("model output ended incomplete (stopReason: length)"));
		if (o.mode === "snapcompact") throw new Error("needs a vision model");
	});
	const reply = await run("c", undefined, methods);
	assert.deepEqual([reply.status, reply.method], ["done", "soft"]);
	assert.match(reply.error ?? "", /^handoff: .*length.* · snapcompact: needs a vision model$/, "says why the better ones failed");
	assert.deepEqual(methods, ["handoff", "snapcompact", "soft"]);
	assert.deepEqual(levels, ["low", "max"]);
	serve("c2", async (o) => o.onError(new Error("offline")));
	const failed = await run("c2");
	assert.equal(failed.status, "failed");
	assert.match(failed.error ?? "", /handoff: offline.*snapcompact: offline.*soft: offline/);
});

test("cancelling stops the compaction and tries no other", async () => {
	const seen: string[] = [];
	const levels = serve("d", (o) => {
		seen.push(o.mode);
		return new Promise<void>((resolve) =>
			o.signal.addEventListener("abort", () => {
				o.onError(new Error("Compaction cancelled"));
				resolve();
			}),
		);
	});
	const abort = new AbortController();
	setTimeout(() => abort.abort(), 50);
	assert.equal((await run("d", abort.signal)).status, "cancelled");
	assert.deepEqual(seen, ["handoff"]);
	assert.deepEqual(levels, ["low", "max"]);
});

test("nothing to compact is not a failure, and a working agent is left alone", async () => {
	serve("e", async (o) => o.onError(new Error("Nothing to compact (session too small)")));
	assert.equal((await run("e")).status, "nothing");
	let compacted = false;
	serve("f", async () => void (compacted = true), { idle: false });
	const reply = await run("f");
	assert.equal(reply.status, "failed");
	assert.match(reply.error ?? "", /working/);
	assert.equal(compacted, false);
});

test("an omp without this hook is told apart, and no request is left for it to find later", async () => {
	assert.equal(await client.stats("silent"), undefined);
	await assert.rejects(run("silent"), HookSilent);
});

test("a compaction ends when its omp does", async () => {
	serve("g", () => new Promise(() => {}));
	await assert.rejects(client.compact("g", { signal: new AbortController().signal, alive: () => false }), /ended/);
});

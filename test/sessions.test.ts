import assert = require("node:assert/strict");
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { EventEmitter } from "node:events";
import { bucketMayHold, parseSession, SessionIndex } from "../src/sessions";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-sessions-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

let n = 0;
function sessionLines(opts: { title?: string; headerTitle?: string; prompt?: string; id?: string; continuationOf?: string }): string {
	const lines = [
		JSON.stringify({ type: "title", v: 1, title: opts.title ?? "", pad: " ".repeat(40) }),
		JSON.stringify({
			type: "session",
			id: opts.id ?? `id-${++n}`,
			cwd: "C:\\work\\proj",
			timestamp: "2026-09-23T01:18:39.373Z",
			...(opts.headerTitle ? { title: opts.headerTitle } : {}),
			...(opts.continuationOf ? { continuationOf: opts.continuationOf } : {}),
		}),
	];
	if (opts.prompt !== undefined) {
		lines.push(JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: opts.prompt }] } }));
	}
	return `${lines.join("\n")}\n`;
}

function writeFile(file: string, content: string): string {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
	return file;
}

function parse(content: string) {
	return parseSession(writeFile(path.join(tmp, "parse", `${++n}.jsonl`), content), 1000);
}

test("parseSession prefers the title line, then the header title, then the first prompt", () => {
	assert.equal(parse(sessionLines({ title: "Fix login", headerTitle: "Old", prompt: "hi" }))?.title, "Fix login");
	assert.equal(parse(sessionLines({ headerTitle: "From header", prompt: "hi" }))?.title, "From header");
	assert.equal(parse(sessionLines({ prompt: 'say "hi"\n  twice' }))?.title, 'say "hi" twice');
});

test("parseSession reads id, cwd, and creation time from the header", () => {
	const info = parse(sessionLines({ title: "t", id: "abc" }));
	assert.equal(info?.id, "abc");
	assert.equal(info?.cwd, "C:\\work\\proj");
	assert.equal(info?.created, Date.parse("2026-09-23T01:18:39.373Z"));
	assert.equal(info?.modified, 1000);
});

test("parseSession flags sessions with no prompt as empty and skips files that are not sessions", () => {
	const empty = parse(sessionLines({}));
	assert.equal(empty?.empty, true);
	assert.ok(empty?.title, "empty sessions still get a title to show");
	assert.equal(parse(sessionLines({ prompt: "hi" }))?.empty, false);
	assert.equal(parse('{"type":"something else"}\n'), null);
	assert.equal(parse(""), null);
});

test("SessionIndex.find reparses a file whose earlier read had no session header", async () => {
	const root = path.join(tmp, "retry");
	const bucket = path.join(root, "-work-proj");
	const file = writeFile(path.join(bucket, "moved.jsonl"), "not a session yet\n");
	const index = new SessionIndex({ root, debounceMs: 50 });
	try {
		await index.ensure();
		assert.equal(index.find(file), undefined);
		// The file is rewritten in place before any watcher event arrives.
		writeFile(file, sessionLines({ title: "Moved", id: "moved" }));
		assert.equal(index.find(file)?.title, "Moved");
		assert.deepEqual(index.list().map((s) => s.id), ["moved"]);
	} finally {
		index.dispose();
	}
});

test("SessionIndex.findById follows a session moved to a new bucket", async () => {
	const root = path.join(tmp, "moved");
	const oldFile = writeFile(path.join(root, "-code-booty", "talk.jsonl"), sessionLines({ title: "Moved", id: "moved-id", prompt: "hi" }));
	const newFile = writeFile(path.join(root, "-code-worktrees", "talk.jsonl"), sessionLines({ title: "Moved", id: "moved-id", prompt: "hi" }));
	fs.utimesSync(oldFile, new Date(1_000_000), new Date(1_000_000));
	fs.utimesSync(newFile, new Date(2_000_000), new Date(2_000_000));
	const index = new SessionIndex({ root, debounceMs: 50 });
	try {
		await index.ensure();
		assert.equal(index.findById("moved-id")?.file, newFile);
	} finally {
		index.dispose();
	}
});

test("parseSession finds a first prompt cut off by the head limit", () => {
	const long = "x".repeat(40 * 1024);
	assert.equal(parse(sessionLines({ prompt: `start ${long}` }))?.title.slice(0, 7), "start x");
});

function nextChange(index: SessionIndex): Promise<void> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("no change event within 5s")), 5000);
		const sub = index.onDidChange(() => {
			clearTimeout(timer);
			sub.dispose();
			resolve();
		});
	});
}

test("SessionIndex follows adds, edits, and deletes, ignoring subagent transcripts", async () => {
	const root = path.join(tmp, "index");
	const bucket = path.join(root, "-work-proj");
	const a = writeFile(path.join(bucket, "a.jsonl"), sessionLines({ title: "A" }));
	const index = new SessionIndex({ root, debounceMs: 50 });
	try {
		await index.ensure();
		assert.deepEqual(
			index.list().map((s) => s.title),
			["A"],
		);

		// A new session plus a subagent transcript in its sibling directory.
		let change = nextChange(index);
		writeFile(path.join(bucket, "a", "sub.jsonl"), sessionLines({ title: "Subagent" }));
		const b = writeFile(path.join(bucket, "b.jsonl"), sessionLines({ title: "B" }));
		fs.utimesSync(b, new Date(), new Date(Date.now() + 60_000));
		await change;
		assert.deepEqual(
			index.list().map((s) => s.title),
			["B", "A"],
		);

		// omp rewrites the title line when the auto title lands.
		change = nextChange(index);
		fs.writeFileSync(a, sessionLines({ title: "A renamed" }));
		fs.utimesSync(a, new Date(), new Date(Date.now() + 120_000));
		await change;
		assert.deepEqual(
			index.list().map((s) => s.title),
			["A renamed", "B"],
		);

		// A trim swaps in a smaller file that keeps its time.
		const { atime, mtime } = fs.statSync(a);
		change = nextChange(index);
		fs.writeFileSync(`${a}.tmp`, sessionLines({ title: "A cut" }));
		fs.utimesSync(`${a}.tmp`, atime, mtime);
		fs.renameSync(`${a}.tmp`, a);
		await change;
		assert.deepEqual([index.find(a)?.title, index.find(a)?.size], ["A cut", fs.statSync(a).size]);

		change = nextChange(index);
		fs.rmSync(b);
		await change;
		assert.deepEqual(
			index.list().map((s) => s.title),
			["A cut"],
		);
		assert.equal(index.find(b), undefined);
	} finally {
		index.dispose();
	}
});

test("SessionIndex.find parses a file it has not listed without adding it to the list", async () => {
	const root = path.join(tmp, "find");
	const listed = writeFile(path.join(root, "bucket", "listed.jsonl"), sessionLines({ title: "Listed" }));
	const index = new SessionIndex({ root, debounceMs: 50 });
	try {
		await index.ensure();
		assert.equal(index.list().length, 1);
		const outside = writeFile(path.join(tmp, "elsewhere", "x.jsonl"), sessionLines({ title: "Elsewhere" }));
		assert.equal(index.find(outside)?.title, "Elsewhere");
		assert.equal(index.find(listed)?.title, "Listed");
		assert.deepEqual(
			index.list().map((s) => s.title),
			["Listed"],
		);
	} finally {
		index.dispose();
	}
});

test("SessionIndex.continuations follows continuationOf links within the bucket, newest first", async () => {
	const root = path.join(tmp, "continuations");
	const at = (file: string, seconds: number) => {
		fs.utimesSync(file, seconds, seconds);
		return file;
	};
	const original = at(writeFile(path.join(root, "a", "1_orig.jsonl"), sessionLines({ id: "orig", title: "T" })), 1000);
	const moved = at(writeFile(path.join(root, "a", "2_moved.jsonl"), sessionLines({ id: "moved", title: "T", continuationOf: "orig" })), 2000);
	const movedAgain = at(writeFile(path.join(root, "a", "3_again.jsonl"), sessionLines({ id: "again", title: "T", continuationOf: "moved" })), 3000);
	// A fork is a new conversation, and a link in another bucket is another project's.
	writeFile(path.join(root, "a", "4_fork.jsonl"), sessionLines({ id: "fork", title: "T", prompt: "x" }));
	writeFile(path.join(root, "b", "5_other.jsonl"), sessionLines({ id: "other", title: "T", continuationOf: "orig" }));
	const index = new SessionIndex({ root, debounceMs: 50 });
	try {
		await index.ensure();
		assert.equal(index.find(moved)?.continuationOf, "orig");
		assert.equal(index.find(original)?.continuationOf, undefined);
		assert.deepEqual(
			index.continuations(original).map((s) => s.file),
			[movedAgain, moved],
		);
		assert.deepEqual(
			index.continuations(moved).map((s) => s.file),
			[movedAgain],
		);
		assert.deepEqual(index.continuations(movedAgain), []);
		assert.deepEqual(index.predecessors(movedAgain), ["moved", "orig"], "nearest first");
		assert.deepEqual(index.predecessors(original), []);
	} finally {
		index.dispose();
	}
});

test("SessionIndex lists the newest continuation instead of the files it superseded", async () => {
	const root = path.join(tmp, "superseded");
	const original = writeFile(path.join(root, "a", "1_orig.jsonl"), sessionLines({ id: "orig", title: "T", prompt: "hi" }));
	writeFile(path.join(root, "a", "2_moved.jsonl"), sessionLines({ id: "moved", title: "T", continuationOf: "orig" }));
	const index = new SessionIndex({ root, debounceMs: 50 });
	try {
		await index.ensure();
		assert.deepEqual(index.list().map((s) => s.id), ["moved"]);
		// A hidden file stays resolvable: resume follows it and delete/lease checks use its id.
		assert.equal(index.find(original)?.id, "orig");
		assert.deepEqual(index.continuations(original).map((s) => s.id), ["moved"]);
	} finally {
		index.dispose();
	}
});

/** A session as omp 19.8.6 starts it: a record of `bytes` with the system prompt comes before the first message. */
function withSystemPrompt(bytes: number, opts: { prompt?: string; id?: string; title?: string }): string {
	const lines = sessionLines(opts).split("\n");
	// The record quotes text that looks like a message, escaped as JSON does.
	const record = JSON.stringify({ type: "committed-head", system: `"role":"user","content":[{"type":"text","text":"no prompt ${"s".repeat(bytes)}` });
	lines.splice(2, 0, record);
	return lines.join("\n");
}

test("parseSession finds the first prompt behind the system prompt omp 19.8.6 writes first", () => {
	for (const kb of [77, 553]) {
		const info = parse(withSystemPrompt(kb * 1024, { prompt: "fix the build" }));
		assert.equal(info?.title, "fix the build", `${kb} KB in`);
		assert.equal(info?.empty, false);
	}
	assert.equal(parse(withSystemPrompt(77 * 1024, {}))?.empty, true, "no prompt yet");
	// A titled session keeps its prompt for hidePrompts.
	const titled = parse(withSystemPrompt(77 * 1024, { title: "Named", prompt: "fix the build" }));
	assert.equal(titled?.title, "Named");
	assert.equal(titled?.prompt, "fix the build");
});

test("a later change to a session keeps the prompt found far into the file", (t) => {
	const file = writeFile(path.join(tmp, "parse", `${++n}.jsonl`), withSystemPrompt(300 * 1024, { prompt: "fix the build", id: "far" }));
	const first = parseSession(file, 1000);
	const readSync = t.mock.method(fs, "readSync");
	assert.deepEqual(parseSession(file, 2000, 0, first), { ...first, modified: 2000 });
	assert.equal(readSync.mock.callCount(), 1);
	// Another session under the same name is not the known one.
	writeFile(file, withSystemPrompt(77 * 1024, { prompt: "something else", id: "other" }));
	assert.equal(parseSession(file, 3000, 0, first)?.prompt, "something else");
});

test("omp's bucket names tell which folders they can stand for", () => {
	const home = path.join(tmp, "home");
	const app = path.join(home, "Documents", "my.app");
	assert.equal(bucketMayHold("-Documents-my.app", app, home), true, "from the home folder on");
	assert.equal(bucketMayHold("-Documents-my.app-packages-core", app, home), true, "a folder in it");
	assert.equal(bucketMayHold("-Documents-other", app, home), false);
	assert.equal(bucketMayHold("-Documents", app, home), false, "its parent");
	const outside = process.platform === "win32" ? "D:\\work\\app" : "/work/app";
	assert.equal(bucketMayHold(process.platform === "win32" ? "--D--work-app--" : "--work-app--", outside, home), true);
	assert.equal(bucketMayHold("-anything", home, home), false, "the home folder puts nothing first");
});

test("SessionIndex rescans and notes a running session whose file event was lost", async (t) => {
	const root = path.join(tmp, "noted");
	writeFile(path.join(root, "b", "1.jsonl"), sessionLines({ title: "Old" }));
	t.mock.method(fs, "watch", () => Object.assign(new EventEmitter(), { close() {} }));
	const index = new SessionIndex({ root, debounceMs: 50 });
	try {
		await index.ensure();
		const first = writeFile(path.join(root, "b", "2.jsonl"), sessionLines({ title: "Running" }));
		await index.rescan();
		assert.deepEqual(index.list().map((s) => s.title).sort(), ["Old", "Running"]);
		index.note(first);
		assert.equal(index.find(first)?.title, "Running");
	} finally {
		index.dispose();
	}
});

test("the workspace's sessions are ready before the rest of the history is read", async () => {
	const root = path.join(tmp, "first");
	const folder = path.join(os.homedir(), "work", "mine");
	for (let i = 0; i < 50; i++) writeFile(path.join(root, `-aaa-${i}`, "1.jsonl"), sessionLines({ title: "Other" }));
	writeFile(path.join(root, "-work-mine", "1.jsonl"), sessionLines({ title: "Mine" }));
	const index = new SessionIndex({ root, first: () => [folder] });
	try {
		const rest = nextChange(index);
		await index.ready();
		assert.deepEqual(index.list().map((s) => s.title), ["Mine"]);
		await rest;
		assert.equal(index.list().length, 51);
	} finally {
		index.dispose();
	}
});

test("a window takes over what the last one read, and reads again only what changed", async () => {
	const root = path.join(tmp, "kept");
	const keep = { file: path.join(tmp, "kept-storage", "sessions.json"), version: "1" };
	const put = (name: string, title: string, minute: number) => {
		const file = writeFile(path.join(root, "-work", `${name}.jsonl`), sessionLines({ title }));
		const time = new Date(Date.UTC(2026, 11, 1, 0, minute));
		fs.utimesSync(file, time, time);
		return file;
	};
	const titles = async (version = keep.version) => {
		const index = new SessionIndex({ root, keep: { ...keep, version } });
		try {
			await index.ensure();
			return index.list().map((s) => s.title).sort();
		} finally {
			index.dispose();
		}
	};
	put("same", "same", 1);
	put("changed", "changed", 1);
	const deleted = put("deleted", "deleted", 1);
	assert.deepEqual(await titles(), ["changed", "deleted", "same"]);
	while (!fs.existsSync(keep.file)) await setImmediate();
	const kept = fs.readFileSync(keep.file, "utf8");
	// Same length as "same": a trimmed file keeps its time but changes size, so size is checked too.
	put("same", "SAME", 1);
	put("changed", "new title", 2);
	put("added", "added", 2);
	fs.rmSync(deleted);
	const from = async (content: string, version?: string) => {
		keep.file = writeFile(path.join(tmp, "kept-storage", `${++n}.json`), content);
		return titles(version);
	};
	assert.deepEqual(await from(kept), ["added", "new title", "same"], "the old time and size are trusted, so only the changed file was read");
	assert.deepEqual(await from(kept, "2"), ["SAME", "added", "new title"], "another version reads the same file again");
});

test("SessionIndex lists symlinked transcripts once and skips symlinked buckets", async (t) => {
	const root = path.join(tmp, "links");
	const elsewhere = writeFile(path.join(tmp, "links-target", "moved.jsonl"), sessionLines({ title: "Linked" }));
	const own = writeFile(path.join(root, "a", "own.jsonl"), sessionLines({ title: "Own" }));
	try {
		fs.symlinkSync(elsewhere, path.join(root, "a", "linked.jsonl"), "file");
	} catch (err) {
		// Windows needs Developer Mode or admin rights for symlinks.
		if ((err as NodeJS.ErrnoException).code === "EPERM") return t.skip("symlinks not permitted");
		throw err;
	}
	fs.mkdirSync(path.join(root, "b"));
	fs.symlinkSync(own, path.join(root, "b", "alias.jsonl"), "file");
	fs.symlinkSync(path.dirname(elsewhere), path.join(root, "linked-bucket"), "junction");
	fs.symlinkSync(path.join(tmp, "missing.jsonl"), path.join(root, "b", "broken.jsonl"), "file");
	const index = new SessionIndex({ root, debounceMs: 50 });
	try {
		await index.ensure();
		assert.deepEqual(index.list().map((s) => s.title).sort(), ["Linked", "Own"]);
	} finally {
		index.dispose();
	}
});

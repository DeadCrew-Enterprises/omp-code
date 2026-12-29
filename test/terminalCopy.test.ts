import assert = require("node:assert/strict");
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { originalTerminalSelection, restoreSelectionLineBreaks } from "../src/terminalCopy";

const command = "printf '%s\\n' 'omp-copy-check-one-two-three-four-five-six-seven-eight-nine-ten'";
const second = "printf '%s\\n' 'original second line'";
const selection = ["printf '%s\\n'", "'omp-copy-check-one-two-three-four-five-si", "x-seven-eight-nine-ten'", second].join("\n");

test("recovers both word and mid-token wraps while retaining the command's real line break", () => {
	assert.equal(restoreSelectionLineBreaks(selection, ["```sh\n" + command + "\n" + second + "\n```"]), command + "\n" + second);
});

test("a partial selection preserves original whitespace and indentation without expanding to the whole block", () => {
	const text = "    printf '%s\\n'  --long-option=value  \\\n      --another-option with-a-very-long-value\n    printf finished";
	const selected = "       printf '%s\\n'\r\n    --long-option=value  \\\r\n      --another-option with-a-very-\r\n   long-value";
	assert.equal(restoreSelectionLineBreaks(selected, [text]), text.slice(0, text.indexOf("\n    printf finished")));
});

test("leaves genuine line breaks, ambiguous matches and unknown selections alone", () => {
	const hard = "printf example\nsecond command";
	assert.equal(restoreSelectionLineBreaks(hard, [hard]), undefined);
	assert.equal(restoreSelectionLineBreaks(hard, [hard, "printf example second command"]), undefined);
	assert.equal(restoreSelectionLineBreaks(hard, ["printf example second command", "printf example  second command"]), undefined);
	assert.equal(restoreSelectionLineBreaks("first output\nsecond output", [command]), undefined);
});

test("the session reader corrects copied assistant text and ignores tool output and incomplete entries", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "omp-terminal-copy-"));
	try {
		const file = path.join(dir, "session.jsonl");
		const message = (role: string) => JSON.stringify({ type: "message", message: { role, content: [{ type: "text", text: command + "\n" + second }] } }) + "\n";
		await writeFile(file, message("toolResult"));
		assert.equal(await originalTerminalSelection(file, selection), undefined);
		await writeFile(file, message("assistant") + '{"type":"message"');
		assert.equal(await originalTerminalSelection(file, selection), command + "\n" + second);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("repairs visible thinking and Markdown bullets without putting inline backticks on the clipboard", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "omp-terminal-markdown-copy-"));
	try {
		const file = path.join(dir, "session.jsonl");
		const content = [
			{ type: "thinking", thinking: "Could check `sample status` before writing to `output.txt`, then stop." },
			{ type: "text", text: "Summary\n\n- Saved to `output.txt`.\n- Stopped `sample-worker` and its helper.\n- Next step: run `` sample `status` ``." },
		];
		await writeFile(file, JSON.stringify({ type: "message", message: { role: "assistant", content } }));
		assert.equal(
			await originalTerminalSelection(file, " Could check sample\n status before writing to\n output.txt, then stop."),
			"Could check sample status before writing to output.txt, then stop.",
		);
		assert.equal(
			await originalTerminalSelection(file, " - Saved to\n   output.txt.\n - Stopped sample-worker\n   and its helper.\n - Next step: run sample\n   `status`."),
			"- Saved to output.txt.\n- Stopped sample-worker and its helper.\n- Next step: run sample `status`.",
		);
		assert.equal(await originalTerminalSelection(file, "- Saved to output.txt.\n- Stopped sample-worker and its helper."), undefined, "already-correct bullet breaks stay intact");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("literal backticks in fenced commands are preserved", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "omp-terminal-fenced-copy-"));
	try {
		const file = path.join(dir, "session.jsonl");
		const text = "~~~sh\necho `sample status` --output report.txt\n~~~";
		await writeFile(file, JSON.stringify({ type: "message", message: { role: "assistant", content: text } }));
		assert.equal(await originalTerminalSelection(file, "echo `sample\n status` --output report.txt"), "echo `sample status` --output report.txt");
		assert.equal(await originalTerminalSelection(file, "echo sample\n status --output report.txt"), undefined);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

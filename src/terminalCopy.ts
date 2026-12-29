import { open } from "node:fs/promises";
import * as vscode from "vscode";
import type { TerminalTracker } from "./tracker";

const COPY_SELECTION = "workbench.action.terminal.copySelection";
const MAX_SELECTION = 16 * 1024;
// Sessions can contain gigabytes of tool output and attachments. The copy path reads only recent entries.
const TRANSCRIPT_TAIL = 4 * 1024 * 1024;

const horizontalSpace = (text: string): string => text.replace(/^[ \t]+|[ \t]+$/g, "");

/** Projects Markdown inline code as it appears in the terminal, keeping the text inside it. */
function renderInlineCode(line: string): string {
	const ticks = [...line.matchAll(/`+/g)];
	const next = new Map<number, number>();
	const closing: (number | undefined)[] = [];
	for (let i = ticks.length - 1; i >= 0; i--) {
		const size = ticks[i][0].length;
		closing[i] = next.get(size);
		next.set(size, i);
	}
	let text = "";
	let from = 0;
	for (let i = 0; i < ticks.length; i++) {
		const start = ticks[i].index;
		const close = closing[i];
		let escape = start;
		while (escape > from && line[escape - 1] === "\\") escape--;
		if (close === undefined || (start - escape) % 2) continue;
		const end = ticks[close].index;
		const code = line.slice(start + ticks[i][0].length, end);
		const padded = code.startsWith(" ") && code.endsWith(" ") && /[^ ]/.test(code);
		text += line.slice(from, start) + (padded ? code.slice(1, -1) : code);
		from = end + ticks[close][0].length;
		i = close;
	}
	return text + line.slice(from);
}

function* visibleText(text: string): Iterable<string> {
	yield text;
	if (!text.includes("`")) return;
	let fence: string | undefined;
	const rendered = text.split("\n").map((line) => {
		const delimiter = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
		if (fence) {
			if (delimiter && delimiter[1].startsWith(fence) && !delimiter[2].trim()) fence = undefined;
			return line;
		}
		if (delimiter && (delimiter[1][0] === "~" || !delimiter[2].includes("`"))) {
			fence = delimiter[1];
			return line;
		}
		return renderInlineCode(line);
	}).join("\n");
	if (rendered !== text) yield rendered;
}

/** Finds the original span for exact row fragments, preserving source whitespace between them. */
function matchRows(text: string, rows: readonly string[], start: number, firstIndent: number): { text: string; wrapped: boolean } | undefined {
	let end = start + rows[0].length;
	let wrapped = false;
	let blankRows = 0;
	for (let i = 1; i < rows.length; i++) {
		const row = rows[i];
		if (!row) {
			blankRows++;
			continue;
		}
		let lineBreaks = 0;
		while (end < text.length && /[ \t\r\n]/.test(text[end])) {
			if (text[end++] === "\n") lineBreaks++;
		}
		if ((blankRows ? lineBreaks !== blankRows + 1 : lineBreaks > 1) || !text.startsWith(row, end)) return undefined;
		wrapped ||= lineBreaks === 0;
		blankRows = 0;
		end += row.length;
	}
	// Retain original indentation if the selection includes it. OMP also paints padding on each row.
	const lineStart = start === 0 ? 0 : text.lastIndexOf("\n", start - 1) + 1;
	const indent = text.slice(lineStart, start);
	if (indent.length <= firstIndent && /^[ \t]*$/.test(indent)) start = lineStart;
	return { text: text.slice(start, end), wrapped };
}

/** Returns a correction only when the selection's physical rows agree on one source span. */
export function restoreSelectionLineBreaks(selection: string, messages: Iterable<string>): string | undefined {
	if (selection.length > MAX_SELECTION || !selection.includes("\n")) return undefined;
	const copied = selection.replace(/\r\n/g, "\n").split("\n");
	const fragments = copied.map(horizontalSpace);
	const first = fragments.findIndex(Boolean);
	if (first < 0) return undefined;
	let last = fragments.length - 1;
	while (last > first && !fragments[last]) last--;
	if (first === last) return undefined;
	const rows = fragments.slice(first, last + 1);
	const firstIndent = copied[first].search(/[^ \t]/);
	let result: ReturnType<typeof matchRows>;
	let attempts = 0;
	for (const text of messages) {
		for (let at = text.indexOf(rows[0]); at >= 0; at = text.indexOf(rows[0], at + 1)) {
			if (++attempts > 4096) return undefined;
			const match = matchRows(text, rows, at, firstIndent);
			if (!match) continue;
			if (result && result.text !== match.text) return undefined;
			result = match;
		}
	}
	return result?.wrapped ? result.text : undefined;
}

function* assistantText(transcript: string): Iterable<string> {
	for (const line of transcript.split("\n")) {
		let entry: { type?: string; message?: { role?: string; content?: unknown } };
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (entry?.type !== "message" || entry.message?.role !== "assistant") continue;
		const { content } = entry.message;
		if (typeof content === "string") yield* visibleText(content);
		if (!Array.isArray(content)) continue;
		for (const part of content) {
			if (part?.type === "text" && typeof part.text === "string") yield* visibleText(part.text);
			if (part?.type === "thinking" && typeof part.thinking === "string") yield* visibleText(part.thinking);
		}
	}
}

export async function originalTerminalSelection(file: string, selection: string): Promise<string | undefined> {
	if (!selection.includes("\n") || selection.length > MAX_SELECTION) return undefined;
	try {
		const handle = await open(file, "r");
		try {
			const { size } = await handle.stat();
			const start = Math.max(0, size - TRANSCRIPT_TAIL);
			const bytes = Buffer.alloc(size - start);
			const { bytesRead } = await handle.read(bytes, 0, bytes.length, start);
			const tail = bytes.toString("utf8", 0, bytesRead);
			const firstComplete = start === 0 ? 0 : tail.indexOf("\n") + 1;
			if (start !== 0 && firstComplete === 0) return undefined;
			return restoreSelectionLineBreaks(selection, assistantText(tail.slice(firstComplete)));
		} finally {
			await handle.close();
		}
	} catch {
		return undefined;
	}
}

export function registerTerminalCopy(tracker: Pick<TerminalTracker, "sessionFileOf" | "onDidChange">): vscode.Disposable {
	let generation = 0;
	let canCopy: boolean | undefined;
	const updateActive = () => {
		const terminal = vscode.window.activeTerminal;
		const active = !!terminal && !!tracker.sessionFileOf(terminal);
		if (active === canCopy) return;
		canCopy = active;
		void vscode.commands.executeCommand("setContext", "omp.terminalHasSession", active);
	};
	updateActive();
	return vscode.Disposable.from(
		vscode.window.onDidChangeActiveTerminal(updateActive),
		tracker.onDidChange(updateActive),
		vscode.commands.registerCommand("omp.copyTerminalSelection", async () => {
			const request = ++generation;
			const terminal = vscode.window.activeTerminal;
			const file = terminal && vscode.workspace.getConfiguration("omp").get("copyLogicalSelection", true) && tracker.sessionFileOf(terminal);
			// VS Code's public Terminal API does not expose the selection. The keybinding runs
			// only with a selection, so let native Copy put it on the clipboard first.
			await vscode.commands.executeCommand(COPY_SELECTION);
			if (!terminal || !file) return;
			const selection = await vscode.env.clipboard.readText();
			const original = await originalTerminalSelection(file, selection);
			if (original === undefined || request !== generation) return;
			// A second copy, including one from another app, takes precedence.
			const clipboard = await vscode.env.clipboard.readText();
			if (clipboard === selection && request === generation && terminal === vscode.window.activeTerminal && file === tracker.sessionFileOf(terminal)) {
				await vscode.env.clipboard.writeText(original);
			}
		}),
	);
}

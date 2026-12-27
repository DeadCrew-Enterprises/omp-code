import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as vscode from "vscode";
import { type Backup, deleteBackups, listBackups } from "./backups";
import { normPath } from "./config";
import { blockedReason, cleanAction, type DetailRow, detailRows, lengthText, type SessionFacts, sharedBlock } from "./detailRows";
import { formatBytes, plural } from "./format";
import type { HookClient } from "./hookClient";
import type { ContextStats } from "./hookProtocol";
import type { Action, Outcome, SessionMaintenance, Task } from "./maintenance";
import { type MemoryMonitor, processHolding, processMemory } from "./memory";
import type { SessionIndex } from "./sessions";
import { directorySize, type UnusedImages, unusedImages } from "./storage";
import type { OpenSession, TerminalTracker } from "./tracker";
import type { Trimmer } from "./trimmer";
import type { SessionStats } from "./trimProtocol";
import { warnLimits } from "./warnings";

export interface DetailsServices {
	index: SessionIndex;
	tracker: TerminalTracker;
	memory: MemoryMonitor;
	maintenance: SessionMaintenance;
	hook: HookClient;
	trimmer: Trimmer;
	/** Whether for certain no omp owns the session. */
	isFree: (id: string) => Promise<boolean>;
}

/** How often a visible view measures memory and asks omp for the context size. */
const LIVE_MS = 10_000;
/** A resumed omp's memory still climbs right after it reports. */
const SETTLE_MS = 4000;

const CSS = `
:root { color-scheme: light dark; }
body { margin: 0; padding: 20px 24px 32px; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); }
main { max-width: 820px; }
h1 { font-size: 1.5em; font-weight: 600; margin: 0 0 4px; overflow-wrap: anywhere; }
h2 { font-size: 1em; font-weight: 600; margin: 32px 0 4px; }
.muted, .note { color: var(--vscode-descriptionForeground); }
.note { font-size: .92em; margin-top: 2px; }
table { width: 100%; border-collapse: collapse; }
#rows, #blocked { margin-top: 16px; }
#blocked + #rows { margin-top: 8px; }
#blocked[hidden] + #rows { margin-top: 16px; }
#hint { margin-top: 16px; }
td, th { padding: 9px 8px 9px 0; text-align: left; vertical-align: top; font-weight: normal; border-bottom: 1px solid var(--vscode-widget-border, var(--vscode-panel-border, rgba(128,128,128,.25))); }
th { width: 190px; white-space: nowrap; }
td:last-child { text-align: right; padding-right: 0; white-space: nowrap; }
.value { font-variant-numeric: tabular-nums; }
.over .value { color: var(--vscode-editorWarning-foreground); font-weight: 600; }
.after { color: var(--vscode-descriptionForeground); }
/* The icon has its own lane, so labels line up with and without it. */
.lane { display: inline-block; width: 22px; vertical-align: -3px; color: var(--vscode-editorWarning-foreground); }
.lane svg { display: block; }
button { font: inherit; padding: 4px 11px; border: 1px solid var(--vscode-button-border, transparent); border-radius: 3px; cursor: pointer; color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
button:hover:enabled { background: var(--vscode-button-secondaryHoverBackground); }
button.primary { color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
button.primary:hover:enabled { background: var(--vscode-button-hoverBackground); }
button.link { padding: 0; border: 0; background: none; color: var(--vscode-textLink-foreground); }
button.link:hover:enabled { background: none; text-decoration: underline; }
button:disabled { opacity: .5; cursor: default; }
button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
#clean { display: flex; align-items: center; gap: 12px; margin-top: 16px; }
#clean .note { margin: 0; }
#clean button { flex: none; }
#task { display: grid; grid-template-columns: 1fr auto; gap: 6px 16px; align-items: center; margin-top: 16px; }
#label { font-variant-numeric: tabular-nums; }
#cancel { grid-column: 2; grid-row: 1 / span 2; }
.bar { position: relative; height: 4px; border-radius: 2px; overflow: hidden; background: var(--vscode-editorWidget-border, rgba(128,128,128,.25)); }
.fill { height: 100%; background: var(--vscode-progressBar-background); }
/* No measure of progress: a model is writing. */
.bar.unknown .fill { width: 30% !important; animation: slide 1.6s ease-in-out infinite; }
@keyframes slide { from { transform: translateX(-100%); } to { transform: translateX(340%); } }
@media (prefers-reduced-motion: reduce) { .bar.unknown .fill { animation: none; width: 100% !important; opacity: .5; } }
#outcome { margin-top: 16px; padding: 8px 12px; border-left: 3px solid var(--vscode-testing-iconPassed, #3fb950); background: var(--vscode-textBlockQuote-background); overflow-wrap: anywhere; }
#outcome.failed { border-color: var(--vscode-errorForeground); }
#outcome.cancelled { border-color: var(--vscode-descriptionForeground); }
[hidden] { display: none !important; }
`;

const WARN_SVG = `<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M7.56 1h.88l6.54 12.26-.44.74H1.44L1 13.26 7.56 1zM8 2.28 2.28 13H13.7L8 2.28zM8.62 12v-1H7.38v1h1.24zM7.38 10V6h1.24v4H7.38z"/></svg>`;

const BODY = `<main>
<h1 id="title"></h1>
<div class="muted" id="about"></div>
<div class="muted" id="length"></div>
<div class="muted" id="blocked" hidden></div>
<table id="rows" aria-label="Sizes and cleanup"></table>
<div id="clean" hidden></div>
<div id="task" hidden><div id="label" role="status"></div><div class="bar" role="progressbar" aria-labelledby="label" aria-valuemin="0" aria-valuemax="100"><div class="fill"></div></div><button id="cancel">Cancel</button></div>
<div id="outcome" role="status" hidden></div>
<p class="note" id="hint">The warning icon marks what is over its limit. <button class="link" id="limits">Change the limits</button></p>
<h2>All sessions</h2>
<table id="shared" aria-label="Storage shared by all sessions"></table>
</main>`;

const SCRIPT = `
const vscode = acquireVsCodeApi();
const WARN = ${JSON.stringify(WARN_SVG)};
const $ = id => document.getElementById(id);
const post = message => vscode.postMessage(message);
function el(tag, props, ...children) { const e = Object.assign(document.createElement(tag), props); e.append(...children.filter(Boolean)); return e; }
function button(a) {
	return el("button", { id: "do-" + a.id, textContent: a.label, disabled: !!a.blocked, title: a.blocked || "", onclick: () => post({ type: "run", action: a.id }) });
}
let blocked;
function row(r) {
	const lane = el("span", { className: "lane" });
	if (r.warn) { lane.innerHTML = WARN; lane.title = r.warn; }
	const value = el("div", {}, el("span", { className: "value", textContent: r.value }), r.after && el("span", { className: "after", textContent: "  →  " + r.after }));
	const notes = [r.warn && r.warn + ".", r.note, r.action && r.action.blocked && r.action.blocked !== blocked && r.action.blocked + "."].filter(Boolean);
	const head = el("th", { scope: "row" }, lane, r.label);
	return el("tr", { className: r.warn ? "over" : "" }, head, el("td", {}, value, notes.length && el("div", { className: "note", textContent: notes.join(" ") })), el("td", {}, r.action && button(r.action)));
}
// Parts are rebuilt only when they change, so a click or the focus is not lost to an update.
const shown = {};
function part(id, data, build) {
	const key = JSON.stringify(data === undefined ? null : data);
	if (shown[id] === key) return;
	shown[id] = key;
	const focused = document.activeElement && document.activeElement.id;
	$(id).replaceChildren(...build());
	if (focused && $(focused) && $(id).contains($(focused))) $(focused).focus();
}
let task;
function renderTask() {
	$("task").hidden = !task;
	if (!task) return;
	const seconds = Math.floor((Date.now() - task.startedAt) / 1000);
	const known = task.fraction !== undefined;
	const percent = known ? Math.round(task.fraction * 100) : 0;
	const label = (task.cancelling ? "Cancelling" : task.label) + "…";
	$("label").textContent = label + (known ? " " + percent + "%" : " " + Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0"));
	const bar = document.querySelector(".bar");
	bar.classList.toggle("unknown", !known);
	bar.firstElementChild.style.width = percent + "%";
	if (known) bar.setAttribute("aria-valuenow", percent); else bar.removeAttribute("aria-valuenow");
	$("cancel").disabled = !task.cancellable || !!task.cancelling;
	$("cancel").title = task.cancellable ? "" : "Too late to cancel: this step takes a moment";
}
window.addEventListener("message", ({ data: s }) => {
	if (s.type !== "state") return;
	$("title").textContent = s.title;
	$("about").textContent = s.about;
	$("length").textContent = s.length;
	blocked = s.blocked;
	$("blocked").hidden = !blocked || !!s.task;
	$("blocked").textContent = blocked ? "Cleanup is off for now: " + blocked[0].toLowerCase() + blocked.slice(1) + "." : "";
	part("rows", s.rows, () => s.rows.map(row));
	part("clean", s.clean, () => {
		if (!s.clean) return [];
		const b = button(s.clean);
		b.className = "primary";
		return [b, el("span", { className: "note", textContent: s.clean.blocked && s.clean.blocked !== blocked ? s.clean.blocked + "." : s.clean.summary })];
	});
	part("shared", s.shared, () => s.shared.map(row));
	task = s.task;
	$("clean").hidden = !s.clean || !!task;
	renderTask();
	$("outcome").hidden = !s.outcome || !!task;
	$("outcome").className = s.outcome ? s.outcome.kind : "";
	$("outcome").textContent = s.outcome ? s.outcome.text : "";
});
setInterval(renderTask, 1000);
$("cancel").onclick = () => post({ type: "cancel" });
$("limits").onclick = () => post({ type: "limits" });
post({ type: "ready" });
`;

type SharedAction = "delete-all-backups" | "check-images" | "delete-images";
type SharedRow = Omit<DetailRow, "key" | "action"> & { action?: { id: SharedAction; label: string; blocked?: string } };

/** Storage no single session owns: every trim backup, and images left by deleted or trimmed sessions. */
class SharedStorage {
	private images: UnusedImages | undefined;
	private busy: string | undefined;
	private error: string | undefined;

	constructor(private readonly changed: () => void) {}

	rows(): SharedRow[] {
		const backups = listBackups();
		const total: SharedRow = { label: "Trim backups", value: backups.length ? `${formatBytes(sum(backups))} in ${plural(backups.length, "file")}` : "None" };
		if (backups.length) total.action = { id: "delete-all-backups", label: "Delete all…" };
		const images: SharedRow = { label: "Unused images", value: this.busy ?? (this.images ? (this.images.files ? `${formatBytes(this.images.bytes)} in ${plural(this.images.files, "file")}` : "None") : "Not checked") };
		images.note = this.error ?? "Images and attachments no session refers to any more, as omp gc finds them.";
		const found = !!this.images?.files;
		images.action = { id: found ? "delete-images" : "check-images", label: found ? "Delete…" : "Check", ...(this.busy ? { blocked: "omp is reading every session" } : {}) };
		return [total, images];
	}

	async run(action: SharedAction): Promise<void> {
		if (action === "delete-all-backups") {
			const backups = listBackups();
			if (backups.length && (await confirmDelete(`Delete every trim backup (${plural(backups.length, "file")})?`, backups))) deleteBackups(backups);
		} else if (!this.busy) {
			const apply = action === "delete-images";
			if (apply && !(await this.confirmImages())) return;
			this.busy = apply ? "Deleting…" : "Checking…";
			this.error = undefined;
			this.changed();
			try {
				const found = await unusedImages(apply);
				this.images = apply ? { files: 0, bytes: 0 } : found;
			} catch (err) {
				this.error = `omp gc failed: ${err instanceof Error ? err.message : String(err)}`;
			}
			this.busy = undefined;
		}
		this.changed();
	}

	private async confirmImages(): Promise<boolean> {
		const backups = listBackups().length;
		const detail = `omp checks again and deletes what no session refers to. This cannot be undone.${backups ? `\n\nomp does not look into trim backups: some of these images may belong to history that only your ${plural(backups, "backup")} still ${backups === 1 ? "has" : "have"}.` : ""}`;
		return (await vscode.window.showWarningMessage(`Delete ${formatBytes(this.images?.bytes ?? 0)} of unused images?`, { modal: true, detail }, "Delete")) === "Delete";
	}
}

function sum(backups: readonly Backup[]): number {
	return backups.reduce((n, b) => n + b.bytes, 0);
}

async function confirmDelete(question: string, backups: readonly Backup[]): Promise<boolean> {
	const detail = `This frees ${formatBytes(sum(backups))}. The full history from before the trim is then gone for good; the sessions themselves are not touched.`;
	return (await vscode.window.showWarningMessage(question, { modal: true, detail }, "Delete")) === "Delete";
}

/** The Session Details views, one editor tab per session. */
export class SessionDetails implements vscode.Disposable {
	private readonly views = new Map<string, DetailsView>();
	private readonly shared = new SharedStorage(() => this.post());
	private readonly subs: vscode.Disposable[];

	constructor(private readonly services: DetailsServices) {
		const { index, tracker, memory, maintenance } = services;
		this.subs = [
			index.onDidChange(() => this.post()),
			tracker.onDidChange(() => this.each((v) => v.followTerminal())),
			memory.onDidChange(() => this.post()),
			maintenance.onDidChange((id) => this.views.get(id)?.followTask()),
			vscode.workspace.onDidChangeConfiguration((e) => {
				if (e.affectsConfiguration("omp.sessions")) this.post();
			}),
		];
	}

	/** Whether any view is on screen, and so needs memory figures. */
	get visible(): boolean {
		return [...this.views.values()].some((v) => v.panel.visible);
	}

	show(file: string): void {
		const info = this.services.index.find(file);
		if (!info) {
			void vscode.window.showWarningMessage("This session's file is gone or cannot be read.");
			return;
		}
		const open = this.views.get(info.id);
		if (open) {
			open.panel.reveal();
			return;
		}
		const panel = vscode.window.createWebviewPanel("omp.sessionDetails", `Details: ${info.title}`, vscode.ViewColumn.Active, {
			enableScripts: true,
			// A session restarted beside it hides this tab for a moment, which would load the page anew.
			retainContextWhenHidden: true,
		});
		const view = new DetailsView(panel, info.id, file, this.services, this.shared, () => this.post());
		this.views.set(info.id, view);
		panel.onDidDispose(() => {
			view.dispose();
			this.views.delete(info.id);
		});
	}

	private each(visit: (view: DetailsView) => void): void {
		for (const view of this.views.values()) visit(view);
	}

	private post(): void {
		this.each((v) => v.post());
	}

	dispose(): void {
		for (const s of this.subs) s.dispose();
		for (const view of [...this.views.values()]) view.panel.dispose();
	}
}

class DetailsView {
	private place: SessionFacts["place"] = "closed";
	private terminal: string | undefined;
	private stats: SessionStats | undefined;
	private statsError: string | undefined;
	private side: number | undefined;
	private context: ContextStats | undefined;
	private hookSilent = false;
	/** Memory of an omp outside this window. */
	private memoryElsewhere: number | undefined;
	private wasWorking = false;
	private readonly reading = new AbortController();
	private readonly timer: NodeJS.Timeout;
	private settle: NodeJS.Timeout | undefined;

	constructor(
		readonly panel: vscode.WebviewPanel,
		private readonly id: string,
		private readonly file: string,
		private readonly services: DetailsServices,
		private readonly shared: SharedStorage,
		/** Backups changed, which every view shows. */
		private readonly backupsChanged: () => void,
	) {
		panel.webview.onDidReceiveMessage((m) => void this.receive(m));
		panel.onDidChangeViewState(() => {
			if (panel.visible) void this.readLive();
		});
		const nonce = crypto.randomBytes(16).toString("base64");
		panel.webview.html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>${CSS}</style></head><body>${BODY}<script nonce="${nonce}">${SCRIPT}</script></body></html>`;
		this.timer = setInterval(() => {
			if (panel.visible) void this.readLive();
		}, LIVE_MS);
		this.followTerminal();
		void this.readFiles();
		void this.readLive();
	}

	private open(): OpenSession | undefined {
		return this.services.tracker.openSessions().get(normPath(this.file));
	}

	private facts(): SessionFacts {
		const open = this.open();
		const working = !!this.services.maintenance.task(this.id);
		const facts: SessionFacts = {
			// A restart closes the terminal for a moment; the session is still this window's.
			place: open || (working && this.place === "here") ? "here" : this.place === "here" ? "closed" : this.place,
			working,
			size: this.services.index.find(this.file)?.size ?? 0,
			backups: { count: 0, bytes: 0 },
			hookSilent: this.hookSilent,
			limits: warnLimits(),
		};
		const backups = listBackups(this.file);
		facts.backups = { count: backups.length, bytes: sum(backups) };
		if (open) Object.assign(facts, { state: open.launching ? "launching" : (open.state ?? "idle"), byHand: open.byHand });
		const memory = open ? this.services.memory.of(this.file) : facts.place === "elsewhere" ? this.memoryElsewhere : undefined;
		if (memory !== undefined) facts.memory = memory;
		if (this.stats) facts.stats = this.stats;
		if (this.statsError) facts.statsError = this.statsError;
		if (this.side !== undefined) facts.side = this.side;
		if (this.context) facts.context = this.context;
		return facts;
	}

	post(): void {
		const info = this.services.index.find(this.file);
		if (!info) return;
		const facts = this.facts();
		const rows = detailRows(facts);
		const { maintenance } = this.services;
		const where = { here: facts.state === "idle" ? "open, idle" : `open, ${facts.state === "waiting" ? "needs input" : facts.state === "subagents" ? "on subagents" : (facts.state ?? "restarting")}`, elsewhere: "open outside this window", closed: "closed" }[facts.place];
		const message: { type: "state"; task?: Task; outcome?: Outcome; [key: string]: unknown } = {
			type: "state",
			title: info.title,
			about: `Created ${new Date(info.created).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })} · ${where} · ${info.cwd}`,
			length: lengthText(facts.stats, facts.backups.count > 0),
			rows,
			blocked: sharedBlock(rows),
			clean: cleanAction(facts),
			shared: this.shared.rows(),
			task: maintenance.task(this.id),
			outcome: maintenance.outcome(this.id),
		};
		void this.panel.webview.postMessage(message);
	}

	/** Reacts to the session opening, closing, or getting a new omp. */
	followTerminal(): void {
		const open = this.open();
		const terminal = open && `${open.key} ${open.pid} ${open.launching}`;
		if (terminal !== this.terminal) {
			this.terminal = terminal;
			this.context = undefined;
			this.hookSilent = false;
			void this.readLive();
			clearTimeout(this.settle);
			if (open?.pid !== undefined) this.settle = setTimeout(() => void this.readLive(), SETTLE_MS);
		}
		this.post();
	}

	followTask(): void {
		const working = !!this.services.maintenance.task(this.id);
		if (this.wasWorking && !working) {
			void this.readFiles();
			void this.readLive();
			this.backupsChanged();
		}
		this.wasWorking = working;
		this.post();
	}

	/** Reads what only the files tell; again after each cleanup. */
	private async readFiles(): Promise<void> {
		const side = directorySize(this.file.replace(/\.jsonl$/, "")).then((bytes) => {
			this.side = bytes;
			this.post();
		});
		try {
			this.stats = await this.services.trimmer.inspect(fs.realpathSync(this.file), { signal: this.reading.signal });
			this.statsError = undefined;
		} catch (err) {
			this.stats = undefined;
			this.statsError = err instanceof Error ? err.message : String(err);
		}
		await side;
		if (!this.reading.signal.aborted) this.post();
	}

	/** Reads what a running omp changes: who runs the session, its memory, and its context. */
	private async readLive(): Promise<void> {
		// A cleanup talks to the same hook, and the figures are about to change.
		if (this.services.maintenance.task(this.id)) return;
		const open = this.open();
		if (open) {
			this.place = "here";
			const context = open.launching ? undefined : this.services.hook.stats(open.key).then((stats) => {
				this.hookSilent = !stats;
				this.context = stats;
			});
			await Promise.all([this.services.memory.refresh(), context]);
		} else if (await this.services.isFree(this.id)) this.place = "closed";
		else {
			this.place = "elsewhere";
			const pid = await processHolding(this.file);
			this.memoryElsewhere = pid === undefined ? undefined : (await processMemory([pid])).get(pid);
		}
		if (!this.reading.signal.aborted) this.post();
	}

	private async receive(m: { type?: unknown; action?: unknown } | undefined): Promise<void> {
		if (m?.type === "ready") this.post();
		else if (m?.type === "cancel") this.services.maintenance.cancel(this.id);
		else if (m?.type === "limits") void vscode.commands.executeCommand("workbench.action.openSettings", "omp.sessions.warn");
		else if (m?.type === "run") {
			const { action } = m;
			if (action === "delete-all-backups" || action === "check-images" || action === "delete-images") await this.shared.run(action);
			else if (action === "delete-backups") await this.deleteBackups();
			else if (action === "compact" || action === "restart" || action === "trim" || action === "clean") await this.run(action);
		}
	}

	private async run(action: Action): Promise<void> {
		const facts = this.facts();
		if (blockedReason(facts, action)) return;
		const jobs = facts.context?.jobs ?? 0;
		if (jobs && action !== "compact") {
			const go = "Restart Anyway";
			const detail = `Restarting omp ends ${jobs === 1 ? "it" : "them"}. The session itself is resumed.`;
			if ((await vscode.window.showWarningMessage(`This session still runs ${plural(jobs, "background job")}.`, { modal: true, detail }, go)) !== go) return;
		}
		await this.services.maintenance.run({ id: this.id, file: this.file }, action);
	}

	private async deleteBackups(): Promise<void> {
		const backups = listBackups(this.file);
		if (!backups.length || this.services.maintenance.task(this.id)) return;
		if (await confirmDelete(`Delete ${backups.length === 1 ? "the trim backup" : `all ${backups.length} trim backups`} of this session?`, backups)) deleteBackups(backups);
		this.backupsChanged();
	}

	dispose(): void {
		clearInterval(this.timer);
		clearTimeout(this.settle);
		this.reading.abort();
	}
}

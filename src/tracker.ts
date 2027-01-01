import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import * as vscode from "vscode";
import type { SessionAssociations } from "./associations";
import { agentDir, normPath, ompExecutable, terminalMapDir } from "./config";
import { CANCEL_SUFFIX, REPLY_SUFFIX, REQUEST_SUFFIX } from "./hookProtocol";
import type { SessionGroups } from "./sessionGroups";
import { leasedSessionIds } from "./lease";
import { type Berth, type GroupRef, isTerminalTab, type PanelBerth, type Place, TerminalPlaces } from "./places";
import type { SessionIndex } from "./sessions";
import { DirWatcher } from "./watch";

/** Env var the omp-side hook reads to tie a session to the terminal that runs it. */
export const TERMINAL_ENV = "OMP_VSCODE_TERMINAL";
/**
 * Env vars the omp-side hook reads: the tab carries the OMP icon, so it shows the bare
 * title, and abbreviates it while unfocused when asked. Must match the hook's constants.
 */
const BARE_TITLE_ENV = "OMP_VSCODE_BARE_TITLE";
const TITLE_COLLAPSE_ENV = "OMP_VSCODE_TITLE_COLLAPSE";
/** omp's own opt-out from OSC 8 hyperlinks; see `omp.terminalHyperlinks`. */
const NO_HYPERLINKS_ENV = "PI_NO_HYPERLINKS";
/** Which omp terminal has the keyboard, for collapsing the other tabs. Must match the hook. */
const FOCUS_FILE = "focused.json";
/**
 * Touched beside each session record while this window is alive. The hook exits when it goes
 * stale: a crashed window leaves its omp processes running under the pty host, and the next
 * window would fork their sessions instead of resuming them. Must match `ALIVE_SUFFIX` there.
 */
const ALIVE_SUFFIX = ".alive";
/** Well inside the hook's five-second patience, and cheap enough to run per open session. */
const HEARTBEAT_MS = 2000;
/**
 * A heartbeat tick this much later than due means the machine slept. Other windows have not
 * beaten since either, so their heartbeats prove nothing until they have had time to.
 */
const RESUME_GAP_MS = 2000;
/**
 * A window that has not beaten for this long is gone. Must match the hook's `ALIVE_TIMEOUT_MS`:
 * the hook exits by itself only while its event loop can run, and a pty nobody reads can block it.
 */
const HEARTBEAT_TIMEOUT_MS = 10_000;
/**
 * The window looks for orphans this often, in heartbeats. A window that died just before this
 * one started still had a fresh heartbeat at startup; this catches it once that goes stale.
 */
const REAP_EVERY_BEATS = 5;
/** How long an orphan gets to exit on SIGTERM, then on SIGKILL. */
const REAP_TERM_MS = 2000;
const REAP_KILL_MS = 3000;
/** How long an omp gets to save its session and exit once its terminal closes, then on SIGTERM. */
const RESTART_CLOSE_MS = 10_000;
const RESTART_TERM_MS = 5000;
/** Commands that give a session its own editor group, or let the last one be shared. */
const NEW_GROUP = "workbench.action.newGroupRight";
const LOCK_GROUP = "workbench.action.lockEditorGroup";
const UNLOCK_GROUP = "workbench.action.unlockEditorGroup";

const STATE_KEY = "omp.openSessions";

/** A `terminal.integrated` template this extension owns while a setting asks for it. */
interface WorkspaceTemplate {
	/** Key under `terminal.integrated`. */
	key: string;
	/** The value written while the extension owns it. */
	owned: string;
	/** Memento key holding the workspace value it replaced; absent means there was none. */
	stateKey: string;
}

// omp sets the terminal title to `π > <session title>`; VS Code shows it only for this template.
const TITLE_TEMPLATE: WorkspaceTemplate = {
	key: "tabs.title",
	owned: "${sequence}",
	stateKey: "omp.terminalSessionTitle.previousWorkspaceTitle",
};
// A template that renders nothing hides the subtitle without guessing the user's own one.
const DESCRIPTION_TEMPLATE: WorkspaceTemplate = {
	key: "tabs.description",
	owned: "",
	stateKey: "omp.terminalTabDescription.previousWorkspaceDescription",
};
interface SavedTemplate {
	value: string | null;
}
// Window close can surface as a non-shutdown exit before the extension host stops.
// Removal waits this long so a closing window never forgets its sessions.
const CLOSE_GRACE_MS = 1500;
/** Tabs settle this long before their places are saved: titles and tabs change often. */
const PLACES_SAVE_MS = 1000;
// A focused editor terminal normally spawns within a few hundred ms.
const SPAWN_WAIT_MS = 2000;
// Map files written for omp started by hand in a shell terminal, not by this extension.
const ADOPTED_PREFIX = "pid-";
// A killed omp changes no record, so the reported process ids are looked up this often.
const ALIVE_CHECK_MS = 15_000;
// omp reports its session a second or two after it starts, but an overloaded machine has
// taken over 15 seconds. Silence past this means the hook did not load or omp is stuck.
const REPORT_TIMEOUT_MS = 60_000;

/** What the omp in a terminal is doing, as reported by the hook. */
export type SessionState = "idle" | "working" | "subagents" | "waiting";
/** Both kinds of a running turn, for timings and notifications. */
const busy = (state: SessionState | undefined): boolean => state === "working" || state === "subagents";
const STATES: readonly string[] = ["idle", "working", "subagents", "waiting"] satisfies SessionState[];

/** Written by the omp hook to `<agentDir>/vscode-terminals/<key>.json`. */
interface MapRecord {
	terminalId?: string;
	pid?: number;
	ppid?: number;
	/** On Windows, the parent of omp's restart launcher, such as the shell that started it. */
	launcherPpid?: number;
	sessionFile?: string;
	sessionId?: string;
	cwd?: string;
	state?: string;
	updatedAt?: number;
}

interface SavedSession {
	sessionFile: string;
	cwd: string;
	/** Where its terminal was. Sessions saved by older versions have none. */
	place?: Place;
}

/** A session that opens again later, and the editor group to do it in, followed until then. */
interface Waiting extends SavedSession {
	home?: Berth["home"];
}

interface Tracked {
	key: string;
	terminal: vscode.Terminal;
	cwd: string;
	sessionFile?: string;
	/** The session id and omp process id the hook last reported for this terminal. */
	sessionId?: string;
	pid?: number;
	state?: SessionState;
	/** The hook has written a record for this terminal. */
	reported: boolean;
	/** When this window launched the terminal; timings in the log are relative to it. */
	launchedAt?: number;
	/** Timestamp when this terminal entered the working state. */
	workingSince?: number;
	/** Where it is, or was last known to be. */
	place?: Place;
	/** omp is gone while its terminal stays open; the session counts as closed until resumed. */
	ended?: boolean;
	/** An omp started inside this one, whose reports under this key are ignored. */
	foreignPid?: number;
	/** When the reported omp was first found dead while the process that started it lives on. */
	deadSince?: number;
}

export interface OpenSession {
	sessionFile: string;
	cwd: string;
	terminal: vscode.Terminal;
	state?: SessionState;
	/** Launched and not yet reported by omp, which can take several seconds to boot. */
	launching: boolean;
	/** Names the terminal's files in the map directory. */
	key: string;
	/** The session id the hook reported, or the resumed file's id. */
	sessionId?: string;
	/** The omp process, once it reported. */
	pid?: number;
	/** When this window launched the terminal, for listing an unparsed open session. */
	launchedAt?: number;
	/** Started by hand in a shell terminal: closing the terminal would end the shell too. */
	byHand: boolean;
}

/** A terminal launched in this window whose omp hook has yet to report. */
export interface StartingSession {
	key: string;
	cwd: string;
	sessionFile?: string;
	startedAt: number;
}

export interface StateChange {
	sessionFile: string;
	terminal: vscode.Terminal;
	previous?: SessionState;
	state: SessionState;
	/** How long the terminal was in the working state, when leaving working. */
	workedMs?: number;
}

export interface SessionClose {
	/** The session's `OMP_VSCODE_TERMINAL` value, or `pid-<pid>` for omp started by hand in a shell. */
	key: string;
	/** No omp session is left in this window. */
	last: boolean;
}

export interface SessionCrash {
	/** The exit code. 0 when omp stopped without its hook removing its record. */
	code: number;
	terminal: vscode.Terminal;
	sessionFile?: string;
	cwd: string;
}

export interface LaunchOptions {
	cwd?: string;
	sessionFile?: string;
	preserveFocus?: boolean;
	/** Overrides the `omp.terminalLocation` setting. */
	location?: "editor" | "panel";
	/** omp arguments in place of `omp.extraArgs`, for a launch request. */
	args?: readonly string[];
	/** Environment added over `omp.env`. */
	env?: Readonly<Record<string, string>>;
	/** The place to open it in, whatever the settings say about new sessions. */
	berth?: Berth | PanelBerth;
}

function fileExists(file: string): boolean {
	try {
		return fs.statSync(file).isFile();
	} catch {
		return false;
	}
}

/** Deletes a map record if Windows lets it; a delete can fail while another window holds it open. */
function removeRecord(file: string): void {
	try {
		fs.rmSync(file, { force: true });
	} catch {
		// Another window is deleting it or a process holds it open; the next activation retries.
	}
}

export function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		// EPERM: the process exists but belongs to someone else.
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

export interface OrphanedOmp {
	/** The map record, removed once the process is ended. */
	file: string;
	aliveFile: string;
	key: string;
	pid: number;
}

/**
 * omp processes whose window stopped beating. A crashed window leaves its ptys open in the
 * shared pty host; omp blocks writing to a pty nobody reads, so its own hook cannot exit.
 * Records written by hand-started omp (`pid-`) have no window to outlive and are skipped.
 * `awakeSince` is when this window last woke from sleep: no heartbeat counts as older than that.
 */
export function orphanedOmp(dir: string, now: number, awakeSince = Number.NEGATIVE_INFINITY): OrphanedOmp[] {
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return [];
	}
	const found: OrphanedOmp[] = [];
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const key = name.slice(0, -".json".length);
		if (key.startsWith(ADOPTED_PREFIX)) continue;
		const file = path.join(dir, name);
		let rec: MapRecord;
		try {
			rec = JSON.parse(fs.readFileSync(file, "utf8"));
		} catch {
			continue;
		}
		if (typeof rec.pid !== "number" || !pidAlive(rec.pid)) continue;
		const aliveFile = path.join(dir, `${key}${ALIVE_SUFFIX}`);
		let mtimeMs: number;
		try {
			mtimeMs = fs.statSync(aliveFile).mtimeMs;
		} catch {
			// No heartbeat to judge: a hand-installed hook, or a window that shut down on purpose.
			continue;
		}
		if (now - Math.max(mtimeMs, awakeSince) <= HEARTBEAT_TIMEOUT_MS) continue;
		found.push({ file, aliveFile, key, pid: rec.pid });
	}
	return found;
}

/** Whether `pid` runs this extension's hook: a stale record's pid may have been reused since. */
function isOmpHookProcess(pid: number): boolean {
	if (process.platform === "win32") return true; // no ps; the record's pid is the best evidence available
	try {
		const command = execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 2000, windowsHide: true });
		return command.includes("vscode-session-restore.js");
	} catch {
		return false;
	}
}

/** Resolves true once none of `pids` is alive, or false after `timeoutMs`. */
async function exited(pids: readonly number[], timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (pids.some(pidAlive)) {
		if (Date.now() >= deadline) return false;
		await sleep(100);
	}
	return true;
}

/** Sessions with a saved tab go first, left to right, so each lands after the ones before it. */
function byPlace<T extends SavedSession>(sessions: readonly T[]): T[] {
	const rank = ({ place }: T): [number, number] => (place && "column" in place ? [place.column, place.index] : [Number.MAX_SAFE_INTEGER, 0]);
	return [...sessions].sort((a, b) => rank(a)[0] - rank(b)[0] || rank(a)[1] - rank(b)[1]);
}

/** The launch options that open a waiting session where it was. */
function openAt({ place, home }: Waiting): Pick<LaunchOptions, "berth" | "location"> {
	if (!place) return {};
	if ("panel" in place) return { location: "panel" };
	return home ? { berth: { home, index: place.index, pinned: !!place.pinned } } : { location: "editor" };
}

function envKey(terminal: vscode.Terminal): string | undefined {
	const opts = terminal.creationOptions;
	const value = "env" in opts ? opts.env?.[TERMINAL_ENV] : undefined;
	return typeof value === "string" && value ? value : undefined;
}

/**
 * Tracks omp terminals in open order and persists them per workspace, so the
 * sessions open when VS Code closed come back in the same order on next start.
 */
export class TerminalTracker implements vscode.Disposable {
	private tracked: Tracked[] = [];
	private readonly pids = new Map<vscode.Terminal, number>();
	private readonly pendingClose = new Map<vscode.Terminal, NodeJS.Timeout>();
	/**
	 * Terminal instance ids in creation order, which VS Code uses in an editor terminal
	 * tab's resource URI (`vscode-terminal:/<workspace>/<id>`) and does not expose otherwise.
	 */
	private readonly terminalIds = new Map<vscode.Terminal, number>();
	private nextTerminalId = 1;
	private readonly disposables: vscode.Disposable[] = [];
	private watcher: DirWatcher | undefined;
	private aliveTimer: NodeJS.Timeout | undefined;
	/** Launch timings, for diagnosing slow session starts. */
	readonly log = vscode.window.createOutputChannel("OMP", { log: true });
	private initializing = false;
	private restoring = false;
	private readonly restoreQueue = new Map<string, Waiting>();
	/** Which tab shows which terminal, and where. */
	private readonly places: TerminalPlaces;
	private placesTimer: NodeJS.Timeout | undefined;
	/** Ends once no terminal is being opened or put in its place; see {@link inTurn}. */
	private turn: Promise<unknown> = Promise.resolve();
	/** Terminals being put back in their places: what gets active meanwhile is not the user's doing. */
	private placing = 0;
	/** The editor group of the last session launched or focused, for `omp.terminalTabGroup: last`. */
	private lastGroup: GroupRef | undefined;
	/** Editor group of each session group, so its sessions share a locked group. */
	private readonly groupHomes = new Map<string, GroupRef>();
	/** Session keys whose omp processes the hook ends when this window dies. */
	private readonly heartbeats = new Set<string>();
	private heartTimer: NodeJS.Timeout | undefined;
	/**
	 * Saved sessions awaiting an answer to the "ask" restore prompt. save() keeps them in
	 * the saved list, so neither a pending nor a dismissed prompt forgets them.
	 */
	private pendingRestore: Waiting[] = [];
	/**
	 * Saved sessions restore skipped because another omp process held them. When that omp
	 * belongs to a window that just died, the reaper ends it once its heartbeat goes stale and
	 * restores these. save() keeps them, so a held session is never forgotten.
	 */
	private held: Waiting[] = [];
	/**
	 * Sessions closed to be worked on, which open again afterwards. save() keeps them, so a window
	 * that dies in between still restores them.
	 */
	private restarting: Waiting[] = [];
	/** Session files (normalized) being worked on while closed: nothing may open them. */
	private readonly locked = new Set<string>();
	private disposed = false;
	/** VS Code is closing the terminals. */
	private closing = false;
	private reaping = false;
	/** A reap ended some omp since the held sessions were last tried. */
	private heldFreed = false;
	private beats = 0;
	/** When the heartbeat last ticked, and when it last came back from a sleep; see {@link RESUME_GAP_MS}. */
	private lastBeatAt = Date.now();
	private awakeSince = Number.NEGATIVE_INFINITY;
	/** Session files (normalized) whose lease check is in flight, so a double click launches once. */
	private readonly checking = new Set<string>();
	private readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChange = this.changed.event;
	private readonly stateChanged = new vscode.EventEmitter<StateChange>();
	readonly onDidChangeState = this.stateChanged.event;
	private readonly closed = new vscode.EventEmitter<SessionClose>();
	/** Fires for each omp session untracked after it closed. A VS Code shutdown does not fire it. */
	readonly onDidCloseSession = this.closed.event;
	private readonly crashed = new vscode.EventEmitter<SessionCrash>();
	/** Fires when an omp this extension launched crashes, is killed or exits with an error. */
	readonly onDidCrash = this.crashed.event;

	/**
	 * `hookPath`: the bundled omp extension that reports each terminal's session. `index`
	 * links a session to the copies its conversation went on in. `findLeased` identifies
	 * which of the given session ids another omp process holds.
	 */
	constructor(
		private readonly ctx: vscode.ExtensionContext,
		private readonly hookPath: string,
		private readonly index: SessionIndex,
		private readonly findLeased: (ids: readonly string[]) => Promise<ReadonlySet<string>> = leasedSessionIds,
		private readonly groups?: SessionGroups,
		private readonly associations?: SessionAssociations,
	) {
		this.places = new TerminalPlaces(() => vscode.Uri.file(ctx.asAbsolutePath("media/icon.png")));
	}

	async start(onReady?: () => void): Promise<boolean> {
		this.initializing = true;
		// The sidebar can open while initialization is in progress. Keep the saved snapshot
		// until the tracker has adopted existing terminals and taken ownership of the restore queue.
		let saved: Waiting[] = this.ctx.workspaceState.get<SavedSession[]>(STATE_KEY) ?? [];
		this.disposables.push(
			vscode.workspace.onDidChangeConfiguration((e) => {
				if (e.affectsConfiguration("omp.terminalSessionTitle") || e.affectsConfiguration("omp.terminalTabDescription")) void this.queueTemplateSync();
			}),
			vscode.window.onDidChangeActiveTerminal((terminal) => this.noteFocused(terminal)),
			// A session dragged to another group takes the `last` one along.
			this.places.onDidChange(() => {
				this.noteFocusedGroup();
				this.notePlacesSoon();
			}),
			// A text editor with the keyboard means no terminal has it.
			vscode.window.onDidChangeActiveTextEditor((editor) => {
				if (editor) this.noteFocused(undefined);
			}),
		);
		this.noteFocused(vscode.window.activeTerminal);
		await this.queueTemplateSync();

		const dir = terminalMapDir();
		fs.mkdirSync(dir, { recursive: true });
		await this.reapOrphans(dir);
		if (this.disposed || this.closing) return false;
		this.lastBeatAt = Date.now();
		this.heartTimer = setInterval(() => {
			const now = Date.now();
			if (now - this.lastBeatAt > HEARTBEAT_MS + RESUME_GAP_MS) {
				this.awakeSince = now;
				this.log.info(`Resumed after ${Math.round((now - this.lastBeatAt) / 1000)}s without a heartbeat; other windows get time to beat before any reap`);
			}
			this.lastBeatAt = now;
			this.beat();
			this.syncMovedSessions();
			// A window that died moments before this one started still had a fresh heartbeat.
			if (++this.beats % REAP_EVERY_BEATS === 0) void this.reapAndRestore();
		}, HEARTBEAT_MS);
		// Ids are handed out in creation order from 1, so the terminals already open take the first ones.
		for (const terminal of vscode.window.terminals) this.noteTerminalId(terminal);
		this.disposables.push(
			vscode.window.onDidOpenTerminal((t) => {
				this.noteTerminalId(t);
				void this.notePid(t);
			}),
			vscode.window.onDidCloseTerminal((t) => this.onClose(t)),
			vscode.window.onDidChangeWindowState((s) => {
				if (s.focused) this.checkAlive();
			}),
		);
		this.aliveTimer = setInterval(() => this.checkAlive(), ALIVE_CHECK_MS);
		const indexChanged = this.index.onDidChange?.(() => this.syncMovedSessions());
		if (indexChanged) this.disposables.push(indexChanged);
		this.watcher = new DirWatcher(
			dir,
			(name) => {
				if (name === null) this.applyMapDir(dir);
				else if (name.endsWith(".json")) this.applyMapFile(path.join(dir, name));
			},
			{ log: (m) => this.log.warn(m) },
		);

		// Terminals survive an extension host restart; re-adopt ours before restoring.
		await Promise.all(vscode.window.terminals.map((t) => this.notePid(t)));
		if (this.disposed || this.closing) return false;
		for (const terminal of vscode.window.terminals) {
			const key = envKey(terminal);
			if (key) this.track(terminal, key, "");
		}
		this.applyMapDir(dir);
		saved = await this.locate(saved);

		// VS Code brings the editor groups back, empty where only sessions were in them.
		const homes = new Map<number, Berth["home"]>();
		for (const s of saved) {
			if (!s.place || "panel" in s.place) continue;
			const { column } = s.place;
			if (!homes.has(column)) homes.set(column, { ref: this.places.groupAt(column) });
			s.home = homes.get(column);
		}
		for (const entry of this.tracked) entry.place ??= saved.find((s) => entry.sessionFile && normPath(s.sessionFile) === normPath(entry.sessionFile))?.place;
		// A workspace VS Code gave new storage (an untitled one saved to a file) has lost its groups.
		for (const s of saved) this.rejoinGroup(s.sessionFile);
		const open = this.openSessions();
		// Grouped sessions come back in their groups' order, so the tabs land in that order.
		const grouped = this.groups?.order(saved, (s) => this.index.find(s.sessionFile)?.id) ?? saved;
		const ordered = byPlace(grouped);
		const toRestore = ordered.filter((s) => fileExists(s.sessionFile) && !open.has(normPath(s.sessionFile)));
		const mode = vscode.workspace.getConfiguration("omp").get<string>("restoreOnStartup", "always");
		this.initializing = false;
		onReady?.();
		if (mode === "always") await this.restore(toRestore, true);
		else if (mode === "ask" && toRestore.length) this.askRestore(toRestore);
		if (this.disposed || this.closing) return false;
		this.save();
		this.notePlacesSoon();
		this.beat();
		this.changed.fire();
		return true;
	}

	/**
	 * The saved sessions whose files still exist. A file that is gone is looked up in the index by
	 * its name: `/move` and `omp mv` move a session to another project's bucket under the same
	 * `<time>_<id>.jsonl` name and rewrite its cwd. A move while VS Code was closed leaves the old
	 * path saved, and so did a live move before the hook followed it.
	 */
	private async locate(saved: readonly Waiting[]): Promise<Waiting[]> {
		const found: Waiting[] = [];
		for (const s of saved) {
			if (fileExists(s.sessionFile)) {
				found.push(s);
				continue;
			}
			await this.index.ensure();
			const name = path.basename(normPath(s.sessionFile));
			const moved = this.index.list().find((info) => path.basename(normPath(info.file)) === name);
			if (!moved) continue;
			this.log.info(`${s.sessionFile} is gone; restoring ${moved.file}, which has its name`);
			found.push({ ...s, sessionFile: moved.file, cwd: moved.cwd });
		}
		return found;
	}

	/**
	 * Ends omp left behind by a window that died, and resolves once they are gone. A dead
	 * window's ptys stay open in the shared pty host, which stops reading them: omp then blocks
	 * writing its output and its own heartbeat check never runs. Ending it frees the session to
	 * resume instead of being forked, and the pty host stops buffering output nobody will see.
	 * Returns the pids that were ended.
	 */
	private async reapOrphans(dir: string): Promise<number[]> {
		const ended: number[] = [];
		for (const orphan of orphanedOmp(dir, Date.now(), this.awakeSince)) {
			if (!isOmpHookProcess(orphan.pid)) {
				this.log.warn(`[${orphan.key.slice(0, 8)}] omp ${orphan.pid} outlived its window but is not this hook's; leaving it`);
				continue;
			}
			this.log.warn(`[${orphan.key.slice(0, 8)}] ending omp ${orphan.pid}: its window is gone`);
			try {
				process.kill(orphan.pid, "SIGTERM");
			} catch {
				// Gone already.
			}
			fs.rmSync(orphan.file, { force: true });
			fs.rmSync(orphan.aliveFile, { force: true });
			ended.push(orphan.pid);
		}
		if (!ended.length) return ended;
		// Blocked on a pty write, omp may never get to run its SIGTERM handling.
		if (!(await exited(ended, REAP_TERM_MS))) {
			for (const pid of ended) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {
					// Gone between the check and the kill.
				}
			}
			if (!(await exited(ended, REAP_KILL_MS))) this.log.warn(`omp ${ended.filter(pidAlive).join(", ")} did not exit; its session stays held`);
		}
		return ended;
	}

	/** Reaps orphans, then restores the saved sessions they held. */
	private async reapAndRestore(): Promise<void> {
		if (this.reaping) return;
		this.reaping = true;
		try {
			if ((await this.reapOrphans(terminalMapDir())).length) this.heldFreed = true;
			// A startup restore still running adds its held sessions when it ends; the next tick tries them.
			if (!this.heldFreed || !this.held.length || this.restoring) return;
			this.heldFreed = false;
			const retry = this.held;
			this.held = [];
			await this.restore(retry);
			this.save();
			this.changed.fire();
		} finally {
			this.reaping = false;
		}
	}

	/** Keeps the hook's window-alive file fresh for every session this window launched. */
	private beat(): void {
		if (!this.heartbeats.size) return;
		try {
			fs.mkdirSync(terminalMapDir(), { recursive: true });
		} catch {
			return;
		}
		for (const key of this.heartbeats) {
			try {
				fs.writeFileSync(path.join(terminalMapDir(), `${key}${ALIVE_SUFFIX}`), "");
			} catch {
				// The next beat retries; a missing file keeps the session alive rather than ending it.
			}
		}
	}

	private templateSync: Promise<unknown> = Promise.resolve();

	/** Serializes syncs, so activation and rapid setting changes cannot write out of order. */
	private queueTemplateSync(): Promise<void> {
		const next = this.templateSync.then(() => this.syncTemplates());
		this.templateSync = next.catch(() => undefined);
		return next;
	}

	/**
	 * Owns the workspace title and description templates the settings ask for, and puts back
	 * the values they replaced. Only workspace-level values are managed: a user or profile
	 * default is never copied in, and a template the user set is never claimed.
	 */
	private async syncTemplates(): Promise<void> {
		const cfg = vscode.workspace.getConfiguration("omp");
		const sessionTitle = cfg.get<boolean>("terminalSessionTitle", false);
		const tabDescription = cfg.get<boolean>("terminalTabDescription", true);
		if (!vscode.workspace.workspaceFile && !vscode.workspace.workspaceFolders?.length) {
			// An empty window has no workspace settings to manage; writing global ones would hit every window.
			if (sessionTitle || !tabDescription) this.log.warn("Terminal tab settings need an open workspace; terminal.integrated.tabs was not changed.");
			return;
		}
		await this.syncTemplate(TITLE_TEMPLATE, sessionTitle);
		await this.syncTemplate(DESCRIPTION_TEMPLATE, !tabDescription);
	}

	private async syncTemplate(template: WorkspaceTemplate, own: boolean): Promise<void> {
		const config = vscode.workspace.getConfiguration("terminal.integrated");
		const workspaceValue = config.inspect<string>(template.key)?.workspaceValue;
		const saved = this.ctx.workspaceState.get<SavedTemplate>(template.stateKey);
		if (own) {
			// Either the extension already set it or the user did; in both cases the value is right.
			if (workspaceValue === template.owned) return;
			const first = !saved;
			// Capture the value before overwriting it, so turning the setting off restores exactly this.
			if (first) await this.ctx.workspaceState.update(template.stateKey, { value: workspaceValue ?? null });
			try {
				await config.update(template.key, template.owned, vscode.ConfigurationTarget.Workspace);
			} catch (err) {
				// The write never landed: leave no ownership record for it. A prior record stays for the next sync.
				if (first) await this.ctx.workspaceState.update(template.stateKey, undefined);
				this.log.warn(`Could not set terminal.integrated.${template.key}: ${err instanceof Error ? err.message : String(err)}`);
			}
			return;
		}
		if (!saved) return;
		// The user replaced the extension's template: their value stays, and ownership ends.
		if (workspaceValue !== template.owned) {
			await this.ctx.workspaceState.update(template.stateKey, undefined);
			return;
		}
		try {
			await config.update(template.key, saved.value ?? undefined, vscode.ConfigurationTarget.Workspace);
			await this.ctx.workspaceState.update(template.stateKey, undefined);
		} catch (err) {
			// Keep the record: the next activation or setting change retries the restore.
			this.log.warn(`Could not restore terminal.integrated.${template.key}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	/** Records which omp terminal has the keyboard, so the hook can abbreviate the other tabs. */
	private noteFocused(terminal: vscode.Terminal | undefined): void {
		if (this.placing) return;
		const key = terminal ? envKey(terminal) : undefined;
		if (key) this.noteFocusedGroup(terminal);
		try {
			const file = path.join(terminalMapDir(), FOCUS_FILE);
			if (!key) fs.rmSync(file, { force: true });
			else {
				fs.mkdirSync(path.dirname(file), { recursive: true });
				fs.writeFileSync(file, JSON.stringify({ key }));
			}
		} catch {
			// The hook keeps full titles when it cannot read the file.
		}
	}

	/** Follows the active session's editor group, so a session moved elsewhere becomes the `last` one. */
	private noteFocusedGroup(terminal: vscode.Terminal | undefined = vscode.window.activeTerminal): void {
		if (this.placing || !terminal || !this.tracked.some((t) => t.terminal === terminal)) return;
		this.lastGroup = this.places.groupOf(terminal) ?? this.lastGroup;
	}

	private notePlacesSoon(): void {
		this.placesTimer ??= setTimeout(() => {
			this.placesTimer = undefined;
			this.notePlaces();
		}, PLACES_SAVE_MS);
	}

	/** Saves where each session's tab is. A closing window takes its tabs apart: that is not saved. */
	private notePlaces(): void {
		if (this.disposed || this.closing) return;
		if (this.placing || this.restoring || this.pendingClose.size) return this.notePlacesSoon();
		let moved = false;
		for (const entry of this.tracked) {
			const place = this.places.placeOf(entry.terminal);
			if (!place || JSON.stringify(place) === JSON.stringify(entry.place)) continue;
			entry.place = place;
			moved = true;
		}
		if (moved) this.save();
	}

	/** The session's live file and cwd, following a `/move` by id when an older hook reports the old path. */
	private currentSession(entry: Tracked): { file?: string; cwd: string } {
		const moved = entry.sessionId ? this.index.findById?.(entry.sessionId) : undefined;
		if (moved && (normPath(moved.file) !== normPath(entry.sessionFile ?? "") || moved.cwd !== entry.cwd)) return { file: moved.file, cwd: moved.cwd };
		return { file: entry.sessionFile, cwd: entry.cwd };
	}

	/** Updates terminals whose session file omp moved while their older hook still reports the old path. */
	private syncMovedSessions(): void {
		let changed = false;
		for (const entry of this.tracked) {
			if (!entry.sessionId) continue;
			const current = this.currentSession(entry);
			if (current.file === entry.sessionFile && current.cwd === entry.cwd) continue;
			this.log.info(`[${entry.key.slice(0, 8)}] session moved to ${current.file ?? "(none)"}`);
			entry.sessionFile = current.file;
			entry.cwd = current.cwd;
			if (current.file) this.rejoinGroup(current.file);
			changed = true;
		}
		if (!changed) return;
		this.save();
		this.changed.fire();
	}

	/** Session file (normalized) -> terminal and state, for every open omp terminal. */
	openSessions(): Map<string, OpenSession> {
		const out = new Map<string, OpenSession>();
		for (const t of this.tracked) {
			if (t.ended) continue;
			const current = this.currentSession(t);
			if (!current.file) continue;
			const session: OpenSession = { sessionFile: current.file, cwd: current.cwd, terminal: t.terminal, state: t.state, launching: !t.reported, key: t.key, byHand: t.key.startsWith(ADOPTED_PREFIX) };
			const sessionId = t.sessionId ?? this.index.find(current.file)?.id;
			if (sessionId) session.sessionId = sessionId;
			if (t.pid !== undefined) session.pid = t.pid;
			if (t.launchedAt !== undefined) session.launchedAt = t.launchedAt;
			out.set(normPath(current.file), session);
		}
		return out;
	}

	queuedSessions(): ReadonlyMap<string, SavedSession> {
		return this.restoreQueue;
	}

	startingSessions(): StartingSession[] {
		const out: StartingSession[] = [];
		for (const entry of this.tracked) {
			const { key, cwd, sessionFile, launchedAt } = entry;
			if (launchedAt !== undefined && !entry.reported && entry.terminal.exitStatus === undefined && !this.pendingClose.has(entry.terminal)) {
				out.push({ key, cwd, sessionFile, startedAt: launchedAt });
			}
		}
		return out;
	}

	focusLaunch(key: string): void {
		this.tracked.find((entry) => entry.key === key)?.terminal.show();
	}

	/** Closes the specific startup attempt, leaving its conversation available to reopen. */
	cancelLaunch(key: string): void {
		if (this.disposed || this.closing) return;
		const entry = this.tracked.find((t) => t.key === key);
		if (!entry || entry.launchedAt === undefined || entry.reported || entry.terminal.exitStatus || this.pendingClose.has(entry.terminal)) return;
		// A report may have reached disk while the sidebar still showed the cancel button.
		this.applyMapFile(path.join(terminalMapDir(), `${key}.json`));
		if (entry.reported) return;
		this.log.info(`[${key.slice(0, 8)}] startup cancelled ${this.since(entry)}`);
		if (this.restoring && entry.sessionFile) {
			// During restore the original snapshot also holds the sessions still in the queue.
			const file = normPath(entry.sessionFile);
			const saved = this.ctx.workspaceState.get<SavedSession[]>(STATE_KEY) ?? [];
			void this.ctx.workspaceState.update(STATE_KEY, saved.filter((session) => normPath(session.sessionFile) !== file));
		}
		this.untrack(entry);
		entry.terminal.dispose();
		if (!this.tracked.length && !this.restarting.length && !this.restoring) this.closed.fire({ key: entry.key, last: true });
	}

	/** The open omp terminal that runs session `sessionId` or the omp process `pid`, as the hook reported them. */
	terminalOf(sessionId: string, pid: number): vscode.Terminal | undefined {
		return this.tracked.find((t) => t.sessionId === sessionId || t.pid === pid)?.terminal;
	}

	/**
	 * Focuses the terminal already running `sessionFile`, or resumes it in a new one, asking
	 * first when another omp process holds it. With `location`, an open terminal also moves there.
	 */
	/** The open terminal VS Code numbered `instanceId` in its editor tab resource. */
	terminalById(instanceId: number): vscode.Terminal | undefined {
		for (const [terminal, id] of this.terminalIds) if (id === instanceId) return terminal;
		return undefined;
	}

	/** The session a tracked terminal runs, from the hook's report or the file it resumed. */
	sessionIdOf(terminal: vscode.Terminal): string | undefined {
		const entry = this.tracked.find((t) => t.terminal === terminal);
		if (!entry) return undefined;
		return entry.sessionId ?? (entry.sessionFile ? this.index.find(entry.sessionFile)?.id : undefined);
	}

	sessionFileOf(terminal: vscode.Terminal): string | undefined {
		return this.tracked.find((entry) => entry.terminal === terminal && entry.reported && !terminal.exitStatus)?.sessionFile;
	}

	/**
	 * Opens each session that is not open yet, in the order given. Each editor tab gets a chance
	 * to spawn its terminal before the next one opens. A held session asks first.
	 */
	async openAll(sessions: readonly { sessionFile: string; cwd?: string }[]): Promise<void> {
		this.syncMovedSessions();
		for (const s of sessions) {
			if (this.isLocked(s.sessionFile) || this.running(s.sessionFile) || !(await this.confirmResume(s.sessionFile))) continue;
			const terminal = await this.launch({ sessionFile: s.sessionFile, cwd: s.cwd });
			const spawned = await Promise.race([terminal.processId.then(() => true), sleep(SPAWN_WAIT_MS).then(() => false)]);
			if (!spawned) this.log.warn(`No process ${SPAWN_WAIT_MS}ms after opening ${s.sessionFile}; opening the next session`);
		}
	}

	/** Closes the terminal running `sessionFile` or a copy its conversation went on in. Returns whether one was open. */
	close(sessionFile: string): boolean {
		const open = this.running(sessionFile);
		open?.terminal.dispose();
		return !!open;
	}

	/** Whether the session is closed for a restart or a trim, and must not be opened or deleted. */
	isLocked(sessionFile: string): boolean {
		return this.locked.has(normPath(sessionFile));
	}

	/** Keeps the session from being opened here while `work` runs on its file. */
	async withLock<T>(sessionFile: string, work: () => Promise<T>): Promise<T> {
		const key = normPath(sessionFile);
		if (this.locked.has(key)) throw new Error("This session is already being worked on.");
		this.locked.add(key);
		try {
			return await work();
		} finally {
			this.locked.delete(key);
		}
	}

	/**
	 * Closes the terminal running `sessionFile`, does `work` once its omp has exited, and resumes the
	 * session where it was: also when `work` fails, whose error it then throws. Its tab keeps its place,
	 * and neither the other tabs and editor groups nor the keyboard notice.
	 */
	async restart(sessionFile: string, work?: () => Promise<void>, onReopen?: () => void): Promise<void> {
		const entry = this.tracked.find((t) => t.sessionFile && normPath(t.sessionFile) === normPath(sessionFile));
		if (!entry?.sessionFile) throw new Error("This session is not open in this window.");
		if (entry.key.startsWith(ADOPTED_PREFIX)) throw new Error("This omp was started by hand in a shell terminal. Exit it there first.");
		if (entry.pid === undefined) throw new Error("omp has not reported this session yet.");
		const { pid } = entry;
		const saved: Waiting = { sessionFile: entry.sessionFile, cwd: entry.cwd, place: this.places.placeOf(entry.terminal) ?? entry.place };
		const next = this.tracked[this.tracked.indexOf(entry) + 1];
		let berth: Berth | PanelBerth | undefined;
		let reopen = true;
		await this.withLock(saved.sessionFile, async () => {
			this.restarting.push(saved);
			this.save();
			// Without its place the session still restarts, as a new one would open.
			berth = await this.quietly(() => this.places.hold(entry.terminal)).catch((err) => {
				this.log.warn(`Could not keep the tab's place: ${err instanceof Error ? err.message : String(err)}`);
				return undefined;
			});
			if (berth && "home" in berth) saved.home = berth.home;
			entry.terminal.dispose();
			if (!(await exited([pid], RESTART_CLOSE_MS))) {
				this.log.warn(`[${entry.key.slice(0, 8)}] omp ${pid} did not exit with its terminal; ending it`);
				try {
					process.kill(pid, "SIGTERM");
				} catch {
					// Gone between the check and the kill.
				}
				if (!(await exited([pid], RESTART_TERM_MS))) {
					// Opening it now would fork the conversation. The saved list still has it.
					reopen = false;
					throw new Error("omp did not exit, so the session was not reopened. Open it from the list once it has.");
				}
			}
			clearTimeout(this.pendingClose.get(entry.terminal));
			this.pendingClose.delete(entry.terminal);
			if (this.tracked.includes(entry)) this.untrack(entry);
			await work?.();
		}).finally(async () => {
			// A closing window restores the session next time instead.
			if (this.disposed) return;
			if (!reopen) {
				this.places.release(berth);
				this.restarting = this.restarting.filter((s) => s !== saved);
				this.held.push(saved);
				this.save();
				return;
			}
			onReopen?.();
			try {
				await this.quietly(async () => {
					const before = this.places.showing();
					const terminal = await this.launchNow({ sessionFile: saved.sessionFile, cwd: saved.cwd, ...(berth ? { berth } : openAt(saved)) });
					this.moveBefore(terminal, next);
					// VS Code starts the process of an editor terminal once its tab was laid out.
					await Promise.race([terminal.processId, sleep(SPAWN_WAIT_MS)]);
					if (!saved.home?.ref) return;
					await this.places.showAgain(before, [saved.home.ref]);
					// The stand-in was the active tab: whoever was in it goes on in the session.
					if (before.activeGroup === saved.home.ref && saved.home.ref.group?.activeTab === this.places.tabOf(terminal)) terminal.show();
				});
			} finally {
				this.places.release(berth);
				this.restarting = this.restarting.filter((s) => s !== saved);
				this.save();
			}
		});
	}

	/** Puts a restarted session back in the order of the open ones, which is the order they are saved in. */
	private moveBefore(terminal: vscode.Terminal, next: Tracked | undefined): void {
		const entry = this.tracked.find((t) => t.terminal === terminal);
		if (!entry || !next || !this.tracked.includes(next)) return;
		const rest = this.tracked.filter((t) => t !== entry);
		rest.splice(rest.indexOf(next), 0, entry);
		this.tracked = rest;
	}

	/** Runs `work` after the ones before it: a new tab is told from the others by being new, and moved while it is active. */
	private inTurn<T>(work: () => Promise<T>): Promise<T> {
		const result = this.turn.then(work);
		this.turn = result.catch(() => undefined);
		return result;
	}

	/** Runs `work` in turn, which changes what is active for a moment, without taking that for the user's choice. */
	private quietly<T>(work: () => Promise<T>): Promise<T> {
		return this.inTurn(async () => {
			this.placing++;
			try {
				return await work();
			} finally {
				this.placing--;
				if (isTerminalTab(vscode.window.tabGroups.activeTabGroup?.activeTab)) this.noteFocused(vscode.window.activeTerminal);
				this.notePlacesSoon();
			}
		});
	}

	async open(opts: LaunchOptions): Promise<void> {
		this.syncMovedSessions();
		if (opts.sessionFile && this.isLocked(opts.sessionFile)) {
			void vscode.window.showInformationMessage("This session is being cleaned up. It can be opened once that is done.");
			return;
		}
		const existing = opts.sessionFile ? this.running(opts.sessionFile) : undefined;
		if (!existing) {
			if (!opts.sessionFile || (await this.confirmResume(opts.sessionFile))) {
				const file = opts.sessionFile ? normPath(opts.sessionFile) : undefined;
				const dead = this.tracked.filter((t) => t.ended && file !== undefined && t.sessionFile !== undefined && normPath(t.sessionFile) === file);
				await this.launch(opts);
				for (const t of dead) {
					clearTimeout(this.pendingClose.get(t.terminal));
					this.pendingClose.delete(t.terminal);
					this.untrack(t);
					t.terminal.dispose();
				}
			}
			return;
		}
		existing.terminal.show(opts.preserveFocus);
		// Both commands act on the active terminal, which show() just set.
		if (opts.location === "panel") await vscode.commands.executeCommand("workbench.action.terminal.moveToTerminalPanel");
		else if (opts.location === "editor") await vscode.commands.executeCommand("workbench.action.terminal.moveToEditor");
	}

	/**
	 * Whether to resume `sessionFile`. omp forks a session another omp process holds into a new
	 * file, so that takes the user's consent. The check covers the copies its conversation went on
	 * in, since `--resume` opens the newest. A failed check resumes without asking.
	 */
	private async confirmResume(sessionFile: string): Promise<boolean> {
		const info = this.index.find(sessionFile);
		if (!info) return true;
		const key = normPath(sessionFile);
		if (this.checking.has(key)) return false;
		this.checking.add(key);
		try {
			const ids = [info.id, ...this.index.continuations(sessionFile).map((c) => c.id)];
			if (!(await this.findLeased(ids)).size) return true;
			// The holder may be an orphan of a window that died: end it rather than fork its session.
			if ((await this.reapOrphans(terminalMapDir())).length && !(await this.findLeased(ids)).size) return true;
			const fork = "Open a fork";
			const answer = await vscode.window.showWarningMessage(
				"This session is open in another omp process.",
				{ modal: true, detail: "Opening it here makes omp fork the conversation into a new session file." },
				fork,
			);
			return answer === fork;
		} finally {
			this.checking.delete(key);
		}
	}

	/**
	 * The terminal running `sessionFile` or a copy its conversation went on in. omp 18.13.2+
	 * resumes the newest such copy instead of the file given, so launching another omp for an
	 * old copy whose continuation runs here would start a second process on that conversation.
	 */
	private running(sessionFile: string): OpenSession | undefined {
		const open = this.openSessions();
		const direct = open.get(normPath(sessionFile));
		if (direct) return direct;
		const id = this.index.find(sessionFile)?.id;
		if (id) {
			for (const found of open.values()) if (found.sessionId === id) return found;
		}
		for (const copy of this.index.continuations(sessionFile)) {
			const found = open.get(normPath(copy.file));
			if (found) return found;
		}
		return undefined;
	}

	/** `continueTurn`: open with `--restore`, which also goes on with a turn and subagents the last omp left unfinished. */
	launch(opts: LaunchOptions, continueTurn = false, restoringTabs?: Map<GroupRef, vscode.Terminal>): Promise<vscode.Terminal> {
		return this.inTurn(() => this.launchNow(opts, continueTurn, restoringTabs));
	}

	private async launchNow(opts: LaunchOptions, continueTurn = false, restoringTabs?: Map<GroupRef, vscode.Terminal>): Promise<vscode.Terminal> {
		const cfg = vscode.workspace.getConfiguration("omp");
		const key = crypto.randomUUID();
		const location = opts.location ?? cfg.get<string>("terminalLocation");
		const tabBerth = opts.berth && "home" in opts.berth ? opts.berth : undefined;
		const panelBerth = opts.berth && "holder" in opts.berth && !("home" in opts.berth) ? opts.berth : undefined;
		const inPanel = panelBerth ? true : tabBerth ? false : location === "panel";
		const sessionTitle = cfg.get<boolean>("terminalSessionTitle", false);
		const titleCollapse = cfg.get<string>("terminalTitleCollapse", "none");
		// Its group decides the tab's colour and editor group, so a resumed session rejoins it first.
		this.rejoinGroup(opts.sessionFile);
		const sessionId = opts.sessionFile ? this.index.find(opts.sessionFile)?.id : undefined;
		if (sessionId) this.associations?.track([sessionId]);
		const sessionGroup = sessionId ? this.groups?.groupOf(sessionId) : undefined;
		const groupMode = cfg.get<string>("terminalTabGroup", "new");
		const perGroup = cfg.get<boolean>("terminalTabsPerGroup", true);
		// The group a berth is in stays as it is; a berth whose group is gone gets a new one.
		const berthed = tabBerth?.home.ref?.group ? tabBerth.home.ref : undefined;
		const column = inPanel ? undefined : berthed ? berthed.column : tabBerth ? await this.newGroup() : await this.prepareGroup(groupMode, sessionGroup?.id, perGroup);
		const target = restoringTabs && !inPanel && (berthed ?? (column === undefined || column === vscode.ViewColumn.Active
			? this.places.follow(vscode.window.tabGroups.activeTabGroup)
			: this.places.groupAt(column)));
		const previous = target && restoringTabs?.get(target);
		// Hiding a tab before its editor has started the PTY can leave it blank. Only tabs
		// sharing this editor group need to wait, and a PID means the PTY can run in the background.
		if (previous && !previous.exitStatus) await Promise.race([previous.processId, sleep(SPAWN_WAIT_MS)]);
		if (restoringTabs && (this.closing || this.disposed)) throw new Error("Window closed during restore");

		// Apply extraArgs after the hook, before --resume or --restore. A launch request brings
		// its own arguments instead: a --model in extraArgs would override the one it asked for.
		const args = ["-e", this.hookPath];
		const extraArgs = opts.args ?? cfg.get<unknown[]>("extraArgs", []);
		for (const a of extraArgs) if (typeof a === "string") args.push(a);
		const reopen = continueTurn ? "--restore" : "--resume";
		if (opts.sessionFile) args.push(reopen, opts.sessionFile);

		// Merge custom env, then the request's env, but let OMP_VSCODE_TERMINAL always win
		const env: Record<string, string> = { [TERMINAL_ENV]: key };
		const customEnv = cfg.get<Record<string, unknown>>("env", {});
		for (const [k, v] of [...Object.entries(customEnv), ...Object.entries(opts.env ?? {})]) {
			if (typeof v === "string" && k !== TERMINAL_ENV) env[k] = v;
		}
		// The hook and this extension must agree on the agent directory; omp reads it from here.
		if (cfg.get<string>("agentDir")?.trim()) env.PI_CODING_AGENT_DIR = agentDir();
		// After the merge, so the launch's own title choice wins over a user's `omp.env` copy.
		if (sessionTitle) env[BARE_TITLE_ENV] = "1";
		// VS Code's xterm adds a marker each time an OSC 8 link without an `id` is drawn, and frees
		// it only when its row leaves the scrollback. omp redraws such links (its status line's pull
		// request, URLs in replies) every frame; every scrolled line then costs time in proportion to
		// the pile-up, and freeing it is quadratic, until the window hangs.
		if (!cfg.get<boolean>("terminalHyperlinks", false)) env[NO_HYPERLINKS_ENV] = "1";
		// Shortening needs the title in the tab, which the session title setting provides.
		if (sessionTitle && (titleCollapse === "initials" || titleCollapse === "ellipsis")) env[TITLE_COLLAPSE_ENV] = titleCollapse;

		const iconId = cfg.get<string>("terminalIcon")?.trim() || "sparkle";
		// The session's own or its group's colour wins over the global terminal colour.
		const colorId = (sessionId ? this.groups?.colorOf(sessionId) : undefined) ?? cfg.get<string>("terminalColor")?.trim();
		const color = colorId ? new vscode.ThemeColor(colorId) : undefined;
		// Icons are fixed at creation: an existing terminal keeps whichever it got.
		const iconPath = sessionTitle
			? vscode.Uri.file(this.ctx.asAbsolutePath("media/icon.png"))
			: new vscode.ThemeIcon(iconId, color);

		const before = this.places.showing();
		const launchedAt = Date.now();
		const terminal = vscode.window.createTerminal({
			// No `name`: a fixed name would pin the tab label. Without one, the tab follows
			// the title omp sets (`π > <session title>`) when `terminal.integrated.tabs.title`
			// includes `${sequence}`.
			shellPath: ompExecutable(),
			shellArgs: args,
			cwd: opts.cwd && fs.existsSync(opts.cwd) ? opts.cwd : undefined,
			env,
			iconPath,
			color,
			// VS Code must not revive these itself; this tracker restores them.
			isTransient: true,
			location: panelBerth
				? { parentTerminal: panelBerth.holder }
				: inPanel
					? vscode.TerminalLocation.Panel
					: { viewColumn: column ?? vscode.ViewColumn.Active, preserveFocus: berthed ? true : opts.preserveFocus },
		});
		if (target) restoringTabs?.set(target, terminal);
		if (inPanel && !panelBerth) terminal.show(opts.preserveFocus);
		const entry = this.track(terminal, key, opts.cwd ?? "", opts.sessionFile);
		entry.launchedAt = launchedAt;
		const what = opts.sessionFile ? `${reopen.slice(2)} ${opts.sessionFile}` : opts.args ? "launch request" : "new session";
		this.log.info(`[${key.slice(0, 8)}] ${what} in ${inPanel ? "panel" : "editor"}; terminal created ${this.since(entry)}`);
		void terminal.processId.then((pid) => this.log.info(`[${key.slice(0, 8)}] process ${pid ?? "(none)"} started ${this.since(entry)}`));
		this.save();
		this.changed.fire();
		if (panelBerth) {
			await Promise.race([terminal.processId, sleep(SPAWN_WAIT_MS)]);
			this.places.release(panelBerth);
		}
		if (inPanel) return terminal;
		const tab = await this.places.landed(terminal, before);
		if (!this.tracked.includes(entry) || terminal.exitStatus) return terminal;
		if (tabBerth && tab) await this.places.settle(tabBerth, tab);
		if (berthed) {
			if (!this.lastGroup?.group) this.lastGroup = berthed;
			if (perGroup && sessionGroup && !this.groupHomes.get(sessionGroup.id)?.group) this.groupHomes.set(sessionGroup.id, berthed);
			return terminal;
		}
		const landed = this.places.groupOf(terminal) ?? this.places.follow(vscode.window.tabGroups.activeTabGroup);
		if (tabBerth) tabBerth.home.ref = landed;
		await this.finishGroup(groupMode, opts.preserveFocus, landed, sessionGroup?.id, perGroup);
		return terminal;
	}

	/** Opens an editor group beside the active one, which is then the active one. */
	private async newGroup(): Promise<vscode.ViewColumn> {
		try {
			await vscode.commands.executeCommand(NEW_GROUP);
		} catch (err) {
			this.log.warn(`Could not open a new editor group: ${err instanceof Error ? err.message : String(err)}`);
		}
		return vscode.ViewColumn.Active;
	}

	/** The editor group a session opens in: its session group's, its own, the last session's, or the active one. */
	private async prepareGroup(mode: string, sessionGroup: string | undefined, perGroup: boolean): Promise<vscode.ViewColumn> {
		if (perGroup && sessionGroup) {
			const home = this.groupHome(sessionGroup);
			return home ? home.column : this.newGroup();
		}
		if (mode === "none") return vscode.ViewColumn.Active;
		if (mode === "last" && this.lastGroup?.group) return this.lastGroup.column;
		// `new`, and `last` before any session: a fresh group, never the one holding files.
		return this.newGroup();
	}

	/** The editor group a session group's sessions share, while it is open. */
	private groupHome(sessionGroup: string): GroupRef | undefined {
		const known = this.groupHomes.get(sessionGroup);
		if (known?.group) return known;
		// After an extension host restart only the open tabs tell.
		for (const { terminal } of this.tracked) {
			const id = this.sessionIdOf(terminal);
			const ref = this.places.groupOf(terminal);
			if (id && ref?.group && this.groups?.groupOf(id)?.id === sessionGroup) return ref;
		}
		return undefined;
	}

	/** Locks the group the session landed in (or unlocks it for `none`) and remembers it for the next one. */
	private async finishGroup(mode: string, preserveFocus: boolean | undefined, landed: GroupRef | undefined, sessionGroup?: string, perGroup?: boolean): Promise<void> {
		if (landed) this.lastGroup = landed;
		if (perGroup && sessionGroup && landed) this.groupHomes.set(sessionGroup, landed);
		// The command acts on the active group, which a session that leaves the keyboard alone may not be in.
		if (preserveFocus) return;
		try {
			await vscode.commands.executeCommand(mode === "none" ? UNLOCK_GROUP : LOCK_GROUP);
		} catch (err) {
			this.log.warn(`Could not set the editor group lock: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	private since(entry: Tracked): string {
		return entry.launchedAt === undefined ? "" : `+${Date.now() - entry.launchedAt}ms`;
	}

	// Place editor tabs in order because their placement commands act on the active tab.
	// PTYs and agents start concurrently while VS Code opens the remaining tabs.
	private async restore(sessions: Waiting[], focus = false): Promise<void> {
		if (!sessions.length) return;
		this.restoring = true;
		for (const s of sessions) this.restoreQueue.set(normPath(s.sessionFile), s);
		this.changed.fire();
		const homes = new Set<GroupRef>();
		const restoringTabs = new Map<GroupRef, vscode.Terminal>();
		const pendingPtys = new Map<vscode.Terminal, string>();
		const spawning: PromiseLike<unknown>[] = [];
		// Sessions come back here after VS Code closed or crashed, which can cut a turn off mid-run.
		const cfg = vscode.workspace.getConfiguration("omp");
		const continueTurns = cfg.get<boolean>("restoreContinuesTurns", false);
		try {
			const candidates = [...this.restoreQueue].map(([key, s]) => {
				const info = this.index.find(s.sessionFile);
				const ids = info ? [info.id, ...this.index.continuations(s.sessionFile).map((c) => c.id)] : [];
				return { key, s, ids };
			});
			const held = await this.findLeased([...new Set(candidates.flatMap(({ ids }) => ids))]);
			const before = this.places.showing();
			for (const { key, s, ids } of candidates) {
				if (this.disposed || this.closing) return;
				// A session may have been opened by hand while the "ask" prompt waited.
				if (this.openSessions().has(key) || this.isLocked(s.sessionFile)) {
					this.restoreQueue.delete(key);
					continue;
				}
				if (ids.some((id) => held.has(id))) {
					this.held.push(s);
					this.log.warn(`Not restoring ${s.sessionFile}: another omp process is running it`);
					this.restoreQueue.delete(key);
					continue;
				}
				const at = openAt(s);
				const panel = !at.berth && (at.location ?? cfg.get<string>("terminalLocation")) === "panel";
				const terminal = await this.launch({ cwd: s.cwd, sessionFile: s.sessionFile, ...at, ...(panel ? { preserveFocus: true } : {}) }, continueTurns, restoringTabs);
				this.restoreQueue.delete(key);
				const entry = this.tracked.find((t) => t.terminal === terminal);
				if (entry) entry.place ??= s.place;
				pendingPtys.set(terminal, s.sessionFile);
				spawning.push(terminal.processId.then(() => pendingPtys.delete(terminal)));
				const home = s.home?.ref ?? this.places.groupOf(terminal);
				if (!home) continue;
				homes.add(home);
				const tab = this.places.tabOf(terminal);
				if (tab && s.place && "shown" in s.place) before.tabs.set(home, tab);
			}
			this.changed.fire();
			// A tab hidden before its editor laid it out may still need to be shown once to spawn.
			if (pendingPtys.size) await Promise.race([Promise.all(spawning), sleep(SPAWN_WAIT_MS)]);
			for (const [terminal, file] of pendingPtys) {
				if (this.disposed || this.closing) return;
				if (terminal.exitStatus || !this.tracked.some((entry) => entry.terminal === terminal)) continue;
				terminal.show(true);
				const pid = await Promise.race([terminal.processId, sleep(SPAWN_WAIT_MS)]);
				if (pid === undefined && !terminal.exitStatus) this.log.warn(`Still waiting for VS Code to start the terminal for ${file}`);
			}
			if (this.disposed || this.closing) return;
			if (homes.size) await this.inTurn(() => this.places.showAgain(before, homes));
			if (focus && homes.size && isTerminalTab(vscode.window.tabGroups.activeTabGroup?.activeTab)) vscode.window.activeTerminal?.show();
		} catch (err) {
			if (!this.disposed && !this.closing) throw err;
		} finally {
			this.restoreQueue.clear();
			this.restoring = false;
		}
	}

	/** Asks without blocking activation. Unanswered sessions stay saved for the next start. */
	private askRestore(sessions: Waiting[]): void {
		this.pendingRestore = sessions;
		const n = sessions.length;
		const msg = n === 1 ? "Restore 1 omp session?" : `Restore ${n} omp sessions?`;
		void vscode.window.showInformationMessage(msg, "Restore").then(async (choice) => {
			if (choice !== "Restore" || this.disposed || this.closing) return;
			this.pendingRestore = [];
			await this.restore(sessions);
			this.save();
			this.changed.fire();
		});
	}

	private track(terminal: vscode.Terminal, key: string, cwd: string, sessionFile?: string): Tracked {
		const existing = this.tracked.find((t) => t.terminal === terminal);
		if (existing) return existing;
		const entry: Tracked = { key, terminal, cwd, sessionFile, reported: false };
		this.tracked.push(entry);
		// A session omp started by hand stays out of it: no window launched it to end it.
		if (!key.startsWith(ADOPTED_PREFIX)) this.heartbeats.add(key);
		return entry;
	}

	private async notePid(terminal: vscode.Terminal): Promise<void> {
		const pid = await terminal.processId;
		if (pid !== undefined) this.pids.set(terminal, pid);
	}

	private applyMapDir(dir: string): void {
		let names: string[];
		try {
			names = fs.readdirSync(dir);
		} catch {
			// The folder is gone; the watcher waits for it to come back.
			return;
		}
		for (const name of names) if (name.endsWith(".json")) this.applyMapFile(path.join(dir, name));
	}

	private applyMapFile(file: string): void {
		const key = path.basename(file, ".json");
		let rec: MapRecord;
		try {
			rec = JSON.parse(fs.readFileSync(file, "utf8"));
		} catch (err) {
			// A deleted pid map means omp exited cleanly in a shell that stays open.
			const gone = (err as NodeJS.ErrnoException).code === "ENOENT";
			const adopted = this.tracked.find((t) => t.key === key && key.startsWith(ADOPTED_PREFIX));
			if (gone && adopted) this.untrack(adopted);
			return;
		}
		if (typeof rec.pid === "number" && !pidAlive(rec.pid)) {
			// omp is gone (VS Code closed or it crashed); the saved workspace state already has the session.
			removeRecord(file);
			return;
		}
		if (typeof rec.sessionFile !== "string") return;

		let entry = this.tracked.find((t) => t.key === key);
		if (!entry && key.startsWith(ADOPTED_PREFIX)) {
			// The shell's pid is omp's parent, or the launcher's parent under omp's Windows restart launcher.
			const terminal = vscode.window.terminals.find((t) => {
				const pid = this.pids.get(t);
				return pid !== undefined && (pid === rec.ppid || pid === rec.pid || pid === rec.launcherPpid);
			});
			const holder = terminal && this.tracked.find((t) => t.terminal === terminal);
			// A terminal that runs an omp already: this one was started by it, or beside it.
			if (holder && (!holder.key.startsWith(ADOPTED_PREFIX) || (holder.pid !== undefined && pidAlive(holder.pid)))) return;
			if (holder) this.untrack(holder);
			if (terminal) entry = this.track(terminal, key, "");
		}
		if (!entry) return;
		if (!this.belongs(entry, rec)) {
			if (entry.foreignPid !== rec.pid) this.log.info(`[${key.slice(0, 8)}] ignoring the reports of omp ${rec.pid}: it was started inside this session and inherited its key`);
			entry.foreignPid = rec.pid;
			return;
		}
		if (!entry.reported && entry.launchedAt !== undefined) this.log.info(`[${key.slice(0, 8)}] omp reported (${rec.state ?? "idle"}) ${this.since(entry)}`);
		entry.reported = true;
		entry.ended = false;
		entry.deadSince = undefined;
		entry.sessionId = typeof rec.sessionId === "string" && rec.sessionId ? rec.sessionId : undefined;
		if (entry.sessionId) this.associations?.track([entry.sessionId]);
		entry.pid = typeof rec.pid === "number" ? rec.pid : undefined;
		let sessionFile = rec.sessionFile;
		let cwd = typeof rec.cwd === "string" ? rec.cwd : entry.cwd;
		// Older hooks keep reporting the moved session's previous file: follow the live file by id.
		const indexed = entry.sessionId ? this.index.findById?.(entry.sessionId) : undefined;
		if (indexed) {
			const recorded = this.index.find(rec.sessionFile);
			if (!recorded || recorded.id !== entry.sessionId || indexed.modified >= recorded.modified) {
				sessionFile = indexed.file;
				cwd = indexed.cwd;
			}
		}
		// Hooks older than state reporting write no state; treat those sessions as idle.
		const state = (rec.state && STATES.includes(rec.state) ? rec.state : "idle") as SessionState;
		const previous = entry.state;
		const moved = entry.sessionFile !== sessionFile || entry.cwd !== cwd;
		if (!moved && previous === state) return;
		entry.sessionFile = sessionFile;
		entry.cwd = cwd;
		// A resumed session, or the new file omp moved a conversation to, takes its group back.
		if (moved) this.rejoinGroup(sessionFile);

		// Working time spans both busy states: processing, and waiting on subagents.
		let workedMs: number | undefined;
		if (busy(state) && !busy(previous)) {
			entry.workingSince = Date.now();
		} else if (!busy(state) && busy(previous) && entry.workingSince) {
			workedMs = Date.now() - entry.workingSince;
			entry.workingSince = undefined;
		}

		entry.state = state;
		if (moved) this.save();
		this.changed.fire();
		if (previous !== state) {
			const change: StateChange = { sessionFile, terminal: entry.terminal, previous, state };
			if (workedMs !== undefined) change.workedMs = workedMs;
			this.stateChanged.fire(change);
		}
	}

	/**
	 * Whether `rec`, found under `entry`'s key, is about the omp of that terminal. An omp started from
	 * inside a session inherits its `OMP_VSCODE_TERMINAL` and reports under the same key.
	 */
	private belongs(entry: Tracked, rec: MapRecord): boolean {
		const host = this.pids.get(entry.terminal);
		if (rec.pid === undefined || rec.pid === entry.pid || rec.pid === host) return true;
		// The terminal's own omp lives. A restarted one reports only after the old one is gone.
		if (entry.pid !== undefined && pidAlive(entry.pid)) return false;
		if (host === undefined) return true;
		// A terminal whose own process ended runs nothing; what still reports outlived it.
		if (entry.ended && !pidAlive(host)) return false;
		// omp's parent, or the parent of its Windows restart launcher. A wrapper script around omp can add
		// more processes between; then this window knows its own launch, since the first report after it is omp's.
		return rec.ppid === host || rec.launcherPpid === host || entry.launchedAt !== undefined;
	}

	/**
	 * `entry`'s omp is gone and its record is still there: the hook deletes it when omp exits as asked.
	 * Hooks before 0.12.0 also left it when omp quit before the first prompt, with no session file yet.
	 */
	private leftRecord(entry: Tracked): boolean {
		if (entry.pid === undefined || pidAlive(entry.pid) || !entry.sessionFile || !fileExists(entry.sessionFile)) return false;
		try {
			return JSON.parse(fs.readFileSync(path.join(terminalMapDir(), `${entry.key}.json`), "utf8")).pid === entry.pid;
		} catch {
			return false;
		}
	}

	/** Notices omps that died without a word: killed, crashed, or gone with their launcher. */
	private checkAlive(): void {
		for (const entry of [...this.tracked]) {
			if (entry.pid === undefined || entry.ended || this.pendingClose.has(entry.terminal) || pidAlive(entry.pid)) continue;
			// It may have restarted, with the event for its new record lost.
			this.applyMapFile(path.join(terminalMapDir(), `${entry.key}.json`));
			if (!this.tracked.includes(entry) || entry.pid === undefined || pidAlive(entry.pid)) continue;
			const id = entry.key.slice(0, 8);
			if (entry.key.startsWith(ADOPTED_PREFIX)) {
				this.log.info(`[${id}] omp ${entry.pid} is gone; its shell stays open`);
				this.untrack(entry);
				continue;
			}
			// omp's launcher starts a new omp for `/restart`, which takes seconds to report.
			const host = this.pids.get(entry.terminal);
			if (host !== undefined && pidAlive(host)) {
				entry.deadSince ??= Date.now();
				if (Date.now() - entry.deadSince < REPORT_TIMEOUT_MS) {
					if (!entry.reported) continue;
					entry.reported = false;
					entry.state = entry.workingSince = undefined;
					this.changed.fire();
					continue;
				}
			}
			this.log.info(`[${id}] omp ${entry.pid} is gone; its tab stays open`);
			this.end(entry);
		}
	}

	/** omp is gone and its terminal stays: the session counts as closed, and resuming it replaces the tab. */
	private end(entry: Tracked): void {
		entry.ended = true;
		entry.state = entry.workingSince = entry.pid = undefined;
		removeRecord(path.join(terminalMapDir(), `${entry.key}.json`));
		this.save();
		this.changed.fire();
	}

	/**
	 * For a session opening: takes it out of the archive, and puts it back in its group; see
	 * {@link SessionGroups.rejoin}.
	 */
	private rejoinGroup(sessionFile: string | undefined): void {
		if (!sessionFile) return;
		const id = this.index.find(sessionFile)?.id;
		if (!id) return;
		this.associations?.track([id]);
		if (!this.groups) return;
		this.groups.unarchive(id);
		this.groups.rejoin(id, this.index.predecessors(sessionFile));
	}

	private noteTerminalId(terminal: vscode.Terminal): void {
		if (!this.terminalIds.has(terminal)) this.terminalIds.set(terminal, this.nextTerminalId++);
	}

	private onClose(terminal: vscode.Terminal): void {
		this.pids.delete(terminal);
		this.terminalIds.delete(terminal);
		const entry = this.tracked.find((t) => t.terminal === terminal);
		if (!entry) return;
		if (terminal.exitStatus?.reason === vscode.TerminalExitReason.Shutdown) {
			this.closing = true;
			return;
		}
		const code = terminal.exitStatus?.code;
		this.log.info(`[${entry.key.slice(0, 8)}] closed (${terminal.exitStatus?.reason ?? "no exit status"}${code === undefined ? "" : `, code ${code}`}) ${entry.reported ? "" : this.since(entry)}`.trimEnd());
		// An executable that is missing or mid-upgrade (e.g. Homebrew replacing `omp`) closes
		// the terminal tab before omp can report or log anything. Surface that instead of a flash.
		if (!entry.reported && entry.launchedAt !== undefined && Date.now() - entry.launchedAt < 5000 && !this.closing) {
			const exe = ompExecutable();
			this.log.warn(`[${entry.key.slice(0, 8)}] omp closed before reporting a session; check that ${exe} exists and is executable`);
			void vscode.window
				.showWarningMessage(`OMP session did not start: ${exe} exited before reporting. Check that omp is installed and up to date.`, "Show Output")
				.then((choice) => {
					if (choice) this.log.show(true);
				});
		}
		// VS Code closes the tab whatever the exit code. A terminal the user closes has no
		// code: its process still ran. In an adopted shell the code is the shell's.
		if (code !== undefined && !entry.key.startsWith(ADOPTED_PREFIX)) {
			const crashed = code !== 0 || this.leftRecord(entry);
			if (crashed) {
				this.log.warn(`[${entry.key.slice(0, 8)}] omp ${code ? `exited with code ${code}` : "died"}`);
				entry.ended = true;
				this.changed.fire();
				this.crashed.fire({ code, terminal, sessionFile: entry.sessionFile, cwd: entry.cwd });
			}
		}
		this.pendingClose.set(
			terminal,
			setTimeout(() => {
				this.pendingClose.delete(terminal);
				this.untrack(entry);
				if (!this.tracked.length && !this.restarting.length) this.closed.fire({ key: entry.key, last: true });
			}, CLOSE_GRACE_MS),
		);
	}

	private untrack(entry: Tracked): void {
		this.tracked = this.tracked.filter((t) => t !== entry);
		this.heartbeats.delete(entry.key);
		fs.rmSync(path.join(terminalMapDir(), `${entry.key}${ALIVE_SUFFIX}`), { force: true });
		removeRecord(path.join(terminalMapDir(), `${entry.key}.json`));
		for (const suffix of [REQUEST_SUFFIX, CANCEL_SUFFIX, REPLY_SUFFIX]) fs.rmSync(path.join(terminalMapDir(), `${entry.key}${suffix}`), { force: true });
		this.save();
		this.changed.fire();
	}

	private save(): void {
		if (this.initializing || this.restoring || this.disposed || this.closing) return;
		const list: SavedSession[] = [];
		for (const { sessionFile, cwd, place } of this.tracked) if (sessionFile) list.push({ sessionFile, cwd, ...(place ? { place } : {}) });
		// Sessions awaiting the restore prompt, held by another omp, or restarting go after the open ones.
		const saved = new Set(list.map((s) => normPath(s.sessionFile)));
		for (const s of [...this.pendingRestore, ...this.held, ...this.restarting]) {
			if (saved.has(normPath(s.sessionFile))) continue;
			saved.add(normPath(s.sessionFile));
			const { sessionFile, cwd, place, home } = s;
			// Its group may have moved since.
			const now = place && "column" in place && home?.ref ? { ...place, column: home.ref.column } : place;
			list.push({ sessionFile, cwd, ...(now ? { place: now } : {}) });
		}
		void this.ctx.workspaceState.update(STATE_KEY, list);
	}

	dispose(): void {
		this.disposed = true;
		// Pending removals are dropped on purpose: disposal means the window is going away.
		if (this.heartTimer) clearInterval(this.heartTimer);
		if (this.aliveTimer) clearInterval(this.aliveTimer);
		clearTimeout(this.placesTimer);
		this.places.dispose();
		// The heartbeat is left to go stale: a window that comes back re-adopts the terminal and
		// resumes it, and one that does not lets the hook end the session instead of orphaning it.
		this.heartbeats.clear();
		for (const timer of this.pendingClose.values()) clearTimeout(timer);
		this.pendingClose.clear();
		this.watcher?.dispose();
		for (const d of this.disposables) d.dispose();
		this.changed.dispose();
		this.stateChanged.dispose();
		this.closed.dispose();
		this.crashed.dispose();
		this.log.dispose();
	}
}

import * as path from "node:path";
import * as vscode from "vscode";
import { SessionAssociations } from "./associations";
import { normPath, terminalMapDir } from "./config";
import { SESSION_BADGES, SessionDecorations } from "./decorations";
import { FocusRequestHandler } from "./focusRequests";
import { HookClient } from "./hookClient";
import { LaunchRequestHandler } from "./launchRequests";
import { leaseState, leasedSessionIds, sessionFree } from "./lease";
import { SessionMaintenance } from "./maintenance";
import { MemoryMonitor } from "./memory";
import { SessionDetails } from "./sessionDetails";
import { colorLabel, GROUP_COLORS, SESSION_COLORS, SessionGroups } from "./sessionGroups";
import { SessionIndex, type SessionInfo } from "./sessions";
import { systemNotify } from "./systemNotify";
import { registerTerminalCopy } from "./terminalCopy";
import { type SessionCrash, type SessionState, type StateChange, TerminalTracker } from "./tracker";
import { Trimmer } from "./trimmer";
import { UsageService } from "./usage";
import { UsageMonitor } from "./usageMonitor";
import { listedFolders, OmpViewProvider, workspaceMemberSessions, workspaceSessions } from "./views";

/** Names for the five session colours, matching their square badges. */
const SESSION_COLOR_LABEL: Record<string, string> = {
	"terminal.ansiRed": "Red",
	"terminal.ansiGreen": "Green",
	"terminal.ansiYellow": "Yellow",
	"terminal.ansiBlue": "Blue",
	"terminal.ansiMagenta": "Purple",
};

/** What `data-vscode-context` on a session row passes to its context menu commands. */
interface SessionContext {
	file?: unknown;
	id?: unknown;
	group?: unknown;
}

/** What a group header passes to its commands. */
interface GroupContext {
	group?: unknown;
	groupName?: unknown;
}

function sessionFileOf(arg: SessionContext | undefined): string | undefined {
	return typeof arg?.file === "string" ? arg.file : undefined;
}

function sessionIdOf(arg: SessionContext | undefined): string | undefined {
	return typeof arg?.id === "string" && arg.id ? arg.id : undefined;
}

function groupIdOf(arg: GroupContext | undefined): string | undefined {
	return typeof arg?.group === "string" && arg.group ? arg.group : undefined;
}

export function activate(context: vscode.ExtensionContext): void {
	const activatedAt = Date.now();
	let logWatchFailure: (message: string) => void = () => {};
	const index = new SessionIndex({
		first: listedFolders,
		keep: { file: path.join(context.globalStorageUri.fsPath, "sessions.json"), version: String(context.extension.packageJSON.version) },
		log: (message) => logWatchFailure(message),
	});
	const usage = new UsageService();
	const groups = new SessionGroups(context);
	const associations = new SessionAssociations(context);
	associations.track(groups.knownSessionIds());
	const tracker = new TerminalTracker(context, context.asAbsolutePath("out/hook/vscode-session-restore.js"), index, leasedSessionIds, groups, associations);
	logWatchFailure = (message) => tracker.log.warn(message);

	const newSession = async () => {
		const config = vscode.workspace.getConfiguration("omp");
		const mode = config.get<string>("newSessionCwd", "workspaceRoot");
		const folders = vscode.workspace.workspaceFolders ?? [];
		if (mode === "ask") {
			const picked = await vscode.window.showOpenDialog({
				canSelectFiles: false,
				canSelectFolders: true,
				defaultUri: folders[0]?.uri,
				openLabel: "Start omp here",
			});
			if (picked?.[0]) await tracker.open({ cwd: picked[0].fsPath });
			return;
		}
		const doc = vscode.window.activeTextEditor?.document;
		if (mode === "activeFileFolder" && doc?.uri.scheme === "file") {
			await tracker.open({ cwd: path.dirname(doc.uri.fsPath) });
			return;
		}
		if (folders.length <= 1) {
			await tracker.open({ cwd: folders[0]?.uri.fsPath });
			return;
		}
		const picked = await vscode.window.showWorkspaceFolderPick({ placeHolder: "Start omp in which folder?" });
		if (picked) await tracker.open({ cwd: picked.uri.fsPath });
	};

	const openIn = (location: "editor" | "panel") => (arg: SessionContext | undefined) => {
		const file = sessionFileOf(arg);
		if (file) return tracker.open({ sessionFile: file, cwd: index.find(file)?.cwd, location });
	};

	// A session that stops working in a terminal you are not looking at gets a notification.
	// `activeTerminal` outlives focus moving to a file, so a terminal tab must also be showing.
	// A panel terminal has no tab and counts as not looked at. A question also notifies from
	// idle: omp ends the turn before it opens a plan review.
	const notify = ({ sessionFile, terminal, previous, state, workedMs }: StateChange) => {
		if (previous === undefined || state === "working" || state === "subagents" || (state === "idle" && previous !== "working" && previous !== "subagents")) return;
		const config = vscode.workspace.getConfiguration("omp");
		if (state === "waiting" ? !config.get<boolean>("notify.onInput", true) : !config.get<boolean>("notify.onFinish", true)) return;
		// Questions always notify; a quick reply finishing does not.
		const minMs = Math.max(0, config.get<number>("notify.minWorkSeconds", 10)) * 1000;
		if (state === "idle" && workedMs !== undefined && workedMs < minMs) return;
		const focused = vscode.window.state.focused;
		const terminalTabShown = vscode.window.tabGroups.all.some((g) => g.activeTab?.input instanceof vscode.TabInputTerminal);
		if (focused && vscode.window.activeTerminal === terminal && terminalTabShown) return;

		const title = index.find(sessionFile)?.title ?? "omp session";
		const text = state === "waiting" ? `"${title}" needs input` : `"${title}" finished`;
		const showInVsCode = () =>
			void vscode.window.showInformationMessage(text, "Show").then((choice) => {
				if (choice) terminal.show();
			});
		const style = config.get<string>("notify.style", "vscode");
		// A system notification is for when VS Code is in the background; a focused window gets its own.
		if (style === "vscode" || focused) {
			showInVsCode();
			return;
		}
		if (style === "both") showInVsCode();
		void systemNotify(vscode.env.appName, state === "waiting" ? "omp needs input" : "omp finished", title).then((shown) => {
			if (!shown && style === "system") showInVsCode();
		});
	};

	// A launched omp that exits with an error or is killed reports here, with a way to resume it.
	const reportCrash = ({ code, sessionFile, cwd }: SessionCrash) => {
		const title = sessionFile ? index.find(sessionFile)?.title : undefined;
		const what = code ? `omp exited with code ${code}` : "omp stopped unexpectedly";
		const text = title ? `${what} in "${title}"` : what;
		void vscode.window.showErrorMessage(text, ...(sessionFile ? ["Resume"] : []), "Show Log").then((choice) => {
			if (choice === "Resume") void tracker.open({ sessionFile, cwd });
			else if (choice) tracker.log.show(true);
		});
	};

	// Cycles through waiting sessions in tab order, starting after the active terminal.
	const focusNextWaiting = () => {
		const open = [...tracker.openSessions().values()];
		const active = open.findIndex((s) => s.terminal === vscode.window.activeTerminal);
		const next = open.find((s, i) => i > active && s.state === "waiting") ?? open.find((s) => s.state === "waiting");
		if (next) next.terminal.show();
		else void vscode.window.showInformationMessage("No omp session needs input.");
	};

	const memory: MemoryMonitor = new MemoryMonitor(() => tracker.openSessions(), () => view.visible || details.visible);
	const hook = new HookClient(terminalMapDir);
	const trimmer = new Trimmer(context.asAbsolutePath("out/hook/session-trim.js"));
	const maintenance = new SessionMaintenance(tracker, hook, trimmer, sessionFree);
	const details = new SessionDetails({ index, tracker, memory, maintenance, hook, trimmer, isFree: sessionFree });
	const view = new OmpViewProvider(
		index,
		tracker,
		usage,
		groups,
		associations,
		(cwd) => void (cwd ? tracker.open({ cwd }) : newSession()),
		(id) => void groupActions(id),
		memory,
		(file) => details.show(file),
	);

	// Remember sessions that belong to the workspace folders now, so removing a folder (or
	// omp moving a session out of it) never drops them from this workspace's sidebar.
	const rememberWorkspaceSessions = () => {
		if (!vscode.workspace.workspaceFolders?.length) return;
		void index
			.ready()
			.then(() => {
				associations.track(workspaceMemberSessions(index).map((s) => s.id));
				associations.remember();
			})
			.catch((err: unknown) => tracker.log.warn(`Could not remember workspace sessions: ${err instanceof Error ? err.message : String(err)}`));
	};
	rememberWorkspaceSessions();

	/**
	 * The palette as quick pick items, preceded by a reset entry. The picked item comes back so
	 * the caller can tell "no colour" from a cancelled picker.
	 */
	const colorPick = async (
		placeHolder: string,
		current: string | undefined,
		reset: string,
		resetDescription?: string,
		palette: readonly string[] = GROUP_COLORS,
		label: (color: string) => string = (color) => "$(circle-filled) " + colorLabel(color),
	) => {
		const items: (vscode.QuickPickItem & { color?: string })[] = [{ label: reset, description: current ? resetDescription : "current" }];
		for (const color of palette) items.push({ label: label(color), description: color === current ? "current" : undefined, color });
		return vscode.window.showQuickPick(items, { placeHolder });
	};

	/** The session colour picker; from the context menu. */
	const chooseSessionColor = async (id: string | undefined) => {
		if (!id) return;
		const group = groups.groupOf(id);
		const picked = await colorPick(
			"Colour for this session's tab",
			groups.colorOf(id),
			"No colour",
			group ? "uses the group colour" : undefined,
			SESSION_COLORS,
			(color) => `${SESSION_BADGES[color]} ${SESSION_COLOR_LABEL[color] ?? colorLabel(color)}`,
		);
		if (picked) groups.setSessionColor(id, picked.color);
	};

	/** Rename, recolour, or delete a group; the header's actions button and the context menu share these. */
	const renameGroup = async (id: string | undefined) => {
		const group = id ? groups.group(id) : undefined;
		if (!group) return;
		const name = await vscode.window.showInputBox({ prompt: "Group name", value: group.name });
		if (name) groups.rename(group.id, name);
	};
	const colorGroup = async (id: string | undefined) => {
		const group = id ? groups.group(id) : undefined;
		if (!group) return;
		const picked = await colorPick(`Colour for "${group.name}"`, group.color, "No colour");
		if (picked) groups.setGroupColor(group.id, picked.color);
	};
	const deleteGroup = (id: string | undefined) => {
		// Deleting the group only ungroups its sessions; they keep their place in the tree.
		if (id) groups.remove(id);
	};

	/** A group's sessions as the sidebar lists them, in the group's manual order. */
	const groupSessions = async (id: string): Promise<SessionInfo[]> => {
		await index.ensure();
		return groups.order(
			workspaceSessions(index, associations.all(), tracker.openSessions()).filter((s) => groups.groupOf(s.id)?.id === id),
			(s) => s.id,
		);
	};
	/** Whether closing this open session would cut off a turn or a question. */
	const busy = (state: SessionState | undefined) => state === "working" || state === "subagents" || state === "waiting";
	const openGroup = async (id: string | undefined) => {
		const group = id ? groups.group(id) : undefined;
		if (!group) return;
		const open = tracker.openSessions();
		const closed = (await groupSessions(group.id)).filter((s) => !open.has(normPath(s.file)));
		if (!closed.length) {
			void vscode.window.showInformationMessage(`Every session in "${group.name}" is already open.`);
			return;
		}
		await tracker.openAll(closed.map((s) => ({ sessionFile: s.file, cwd: s.cwd })));
	};
	const closeGroup = async (id: string | undefined) => {
		const group = id ? groups.group(id) : undefined;
		if (!group) return;
		const open = tracker.openSessions();
		const live = (await groupSessions(group.id)).filter((s) => open.has(normPath(s.file)));
		if (!live.length) {
			void vscode.window.showInformationMessage(`No session in "${group.name}" is open.`);
			return;
		}
		const working = live.filter((s) => busy(open.get(normPath(s.file))?.state)).length;
		if (working) {
			const close = "Close All";
			const answer = await vscode.window.showWarningMessage(
				working === 1 ? `1 session in "${group.name}" is working or waiting for input.` : `${working} sessions in "${group.name}" are working or waiting for input.`,
				{ modal: true, detail: "Closing ends their omp processes. The sessions stay saved and can be opened again." },
				close,
			);
			if (answer !== close) return;
		}
		for (const s of live) tracker.close(s.file);
	};

	/** The header's actions picker: one list instead of separate context menu entries. */
	const groupActions = async (id: string) => {
		const picked = await vscode.window.showQuickPick(
			[
				{ label: "Open All Sessions", id: "open" },
				{ label: "Close All Sessions", id: "close" },
				{ label: "Rename Group...", id: "rename" },
				{ label: "Set Group Color...", id: "color" },
				{ label: "Delete Group", id: "delete" },
			],
			{ placeHolder: groups.group(id)?.name ?? "Group actions" },
		);
		if (!picked) return;
		if (picked.id === "open") await openGroup(id);
		else if (picked.id === "close") await closeGroup(id);
		else if (picked.id === "rename") await renameGroup(id);
		else if (picked.id === "color") await colorGroup(id);
		else deleteGroup(id);
	};

	/** Archives a session, closing its terminal; asks first when that would cut off a turn or a question. */
	const archiveSession = async (arg: SessionContext | undefined) => {
		const id = sessionIdOf(arg);
		const file = sessionFileOf(arg);
		if (!id || !file) return;
		if (busy(tracker.openSessions().get(normPath(file))?.state)) {
			const archive = "Archive";
			const answer = await vscode.window.showWarningMessage(
				`Archive "${index.find(file)?.title ?? "this session"}"?`,
				{ modal: true, detail: "It is working or waiting for input. Archiving closes its terminal, which ends its omp process." },
				archive,
			);
			if (answer !== archive) return;
		}
		groups.archive(id);
		tracker.close(file);
	};

	/** Asks for a session, then a group: an existing one, or a new one named now. */
	const assignToGroup = async (arg: SessionContext | undefined) => {
		const id = sessionIdOf(arg);
		if (!id) return;
		const known = groups.groups();
		const create = "$(add) New group…";
		const picked = await vscode.window.showQuickPick(
			[...known.map((g) => ({ label: g.name, description: groups.groupOf(id)?.id === g.id ? "current" : undefined, id: g.id })), { label: create, id: "" }],
			{ placeHolder: "Move this session to which group?" },
		);
		if (!picked) return;
		if (picked.id) {
			groups.assign(id, picked.id);
			return;
		}
		const name = await vscode.window.showInputBox({ prompt: "New group name", placeHolder: "e.g. Frontend" });
		const group = name ? groups.create(name) : undefined;
		if (group) groups.assign(id, group.id);
	};

	const decorations = new SessionDecorations(tracker, groups);

	context.subscriptions.push(
		index,
		usage,
		groups,
		// Before the tracker: a cleanup must stop before the terminals it waits for go.
		maintenance,
		tracker,
		memory,
		details,
		view,
		new UsageMonitor(usage, context.globalState),
		vscode.window.registerFileDecorationProvider(decorations),
		decorations,
		// A colour, group membership, or name change re-colours the open tabs at once.
		groups.onDidChange(() => decorations.refresh()),
		tracker.onDidChangeState(notify),
		tracker.onDidCrash(reportCrash),
		// A running session the watcher missed is listed all the same.
		tracker.onDidChange(() => {
			for (const { sessionFile } of tracker.openSessions().values()) index.note(sessionFile);
		}),
		vscode.workspace.onDidChangeWorkspaceFolders(() => rememberWorkspaceSessions()),
		vscode.commands.registerCommand("omp.focusNextWaiting", focusNextWaiting),
		vscode.window.registerWebviewViewProvider("omp.main", view),
		registerTerminalCopy(tracker),
		vscode.commands.registerCommand("omp.newSession", newSession),
		// The same command with the colored π icon, for the editor tab bar.
		vscode.commands.registerCommand("omp.newSessionFromEditorTitle", newSession),
		vscode.commands.registerCommand("omp.refresh", () => {
			void index.rescan().then(() => view.refreshSessions(true));
			return usage.refresh();
		}),
		vscode.commands.registerCommand("omp.resumeSession", async () => {
			const sortByCreated = vscode.workspace.getConfiguration("omp").get<string>("sessions.sortBy") === "created";
			// The picker opens at once and shows a busy bar until the first scan finishes.
			const picked = await vscode.window.showQuickPick<vscode.QuickPickItem & { session: SessionInfo }>(
				index.ensure().then(() =>
					workspaceSessions(index, associations.all(), tracker.openSessions()).map((s) => ({
						label: s.title,
						description: new Date(sortByCreated ? s.created : s.modified).toLocaleString(),
						detail: s.cwd,
						session: s,
					})),
				),
				{ placeHolder: "Resume an omp session", matchOnDetail: true },
			);
			if (picked) await tracker.open({ sessionFile: picked.session.file, cwd: picked.session.cwd });
		}),
		vscode.commands.registerCommand("omp.session.openInEditor", openIn("editor")),
		vscode.commands.registerCommand("omp.session.openInPanel", openIn("panel")),
		vscode.commands.registerCommand("omp.session.copyId", (arg?: SessionContext) => {
			if (typeof arg?.id === "string") return vscode.env.clipboard.writeText(arg.id);
		}),
		vscode.commands.registerCommand("omp.session.copyPath", (arg?: SessionContext) => {
			const file = sessionFileOf(arg);
			if (file) return vscode.env.clipboard.writeText(file);
		}),
		vscode.commands.registerCommand("omp.session.reveal", (arg?: SessionContext) => {
			const file = sessionFileOf(arg);
			if (file) return vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(file));
		}),
		vscode.commands.registerCommand("omp.session.details", (arg?: SessionContext) => {
			const file = sessionFileOf(arg);
			if (file) details.show(file);
		}),
		vscode.commands.registerCommand("omp.group.assign", assignToGroup),
		vscode.commands.registerCommand("omp.group.removeSession", (arg?: SessionContext) => {
			const id = sessionIdOf(arg);
			if (id) groups.unassign(id);
		}),
		vscode.commands.registerCommand("omp.session.color", (arg?: SessionContext) => chooseSessionColor(sessionIdOf(arg))),
		vscode.commands.registerCommand("omp.group.rename", (arg?: GroupContext) => renameGroup(groupIdOf(arg))),
		vscode.commands.registerCommand("omp.group.color", (arg?: GroupContext) => colorGroup(groupIdOf(arg))),
		vscode.commands.registerCommand("omp.group.delete", (arg?: GroupContext) => deleteGroup(groupIdOf(arg))),
		vscode.commands.registerCommand("omp.group.actions", (arg?: GroupContext) => {
			const id = groupIdOf(arg);
			if (id) return groupActions(id);
		}),
		vscode.commands.registerCommand("omp.group.openAll", (arg?: GroupContext) => openGroup(groupIdOf(arg))),
		vscode.commands.registerCommand("omp.group.closeAll", (arg?: GroupContext) => closeGroup(groupIdOf(arg))),
		vscode.commands.registerCommand("omp.session.archive", archiveSession),
		vscode.commands.registerCommand("omp.session.unarchive", (arg?: SessionContext) => {
			const id = sessionIdOf(arg);
			if (id) groups.unarchive(id);
		}),
		vscode.commands.registerCommand("omp.session.delete", async (arg?: SessionContext) => {
			const file = sessionFileOf(arg);
			if (!file) return;
			if (tracker.openSessions().has(normPath(file))) {
				void vscode.window.showWarningMessage("Close this session's terminal before deleting it.");
				return;
			}
			const info = index.find(file);
			if (tracker.isLocked(file) || (info && maintenance.task(info.id))) {
				void vscode.window.showWarningMessage("This session is being cleaned up. It can be deleted once that is done.");
				return;
			}
			const lease = info ? await leaseState([info.id]) : "unknown";
			if (lease === "held") {
				void vscode.window.showWarningMessage("An omp in another window or terminal is running this session. Close it before deleting the session.");
				return;
			}
			const title = info?.title ?? file;
			const what = "The session file and its subagent transcripts move to the trash.";
			const [detail, button] =
				lease === "free"
					? [what, "Delete"]
					: [`Could not check whether an omp in another window or terminal is running this session. Delete it only if none is.\n\n${what}`, "Delete Anyway"];
			const ok = await vscode.window.showWarningMessage(`Delete "${title}"?`, { modal: true, detail }, button);
			if (ok !== button) return;
			// Subagent transcripts live in a sibling directory named like the file without `.jsonl`.
			const dir = file.replace(/\.jsonl$/, "");
			if (info) {
				groups.unassign(info.id);
				groups.unarchive(info.id);
				associations.forget(info.id);
			}
			for (const target of [file, dir]) {
				try {
					await vscode.workspace.fs.delete(vscode.Uri.file(target), { recursive: true, useTrash: true });
				} catch (err) {
					if (!(err instanceof vscode.FileSystemError && err.code === "FileNotFound")) throw err;
				}
			}
		}),
	);

	// VS Code waits for activation before it resolves a webview that opened the extension.
	// Let the sidebar resolve while the tracker restores the workspace in the background.
	void tracker.start(() => {
		if (vscode.workspace.getConfiguration("omp").get<boolean>("focusOnStartup", false)) {
			void vscode.commands.executeCommand("workbench.view.extension.omp");
		}
	}).then(async (ready) => {
		// Remote windows (SSH, WSL, containers) neither announce a handler nor take launch or focus requests.
		if (!ready || vscode.env.remoteName !== undefined) return;
		// Focus requests first: the handler file that announces them is written by the launch handler.
		const focusRequests = new FocusRequestHandler(tracker);
		context.subscriptions.push(focusRequests);
		focusRequests.start();
		const launchRequests = new LaunchRequestHandler(tracker, context.extension, activatedAt);
		context.subscriptions.push(launchRequests);
		await launchRequests.start();
	}).catch((err: unknown) => tracker.log.error(`Could not finish OMP startup: ${err instanceof Error ? err.message : String(err)}`));
}

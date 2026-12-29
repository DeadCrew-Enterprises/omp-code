import { setTimeout as sleep } from "node:timers/promises";
import * as vscode from "vscode";

/** How long VS Code gets to show a tab it was asked for. It takes a few ms unless the window is busy. */
const TAB_WAIT_MS = 1000;
/** VS Code tells of the active terminal and of its tab apart, in either order. By then it has told both. */
const SETTLED_MS = 100;
/** How long a renamed terminal's tab gets to show the new name. */
const LABEL_WAIT_MS = 300;
/** The stand-in's view type, which VS Code puts a prefix before. */
const HOLDER_TYPE = "omp.restarting";
/** `workbench.action.focus<Nth>EditorGroup`; VS Code has no command for the ninth and later ones. */
const NTH = ["First", "Second", "Third", "Fourth", "Fifth", "Sixth", "Seventh", "Eighth"];

/** An editor group that stays the same one while others open, close and move around it. */
export interface GroupRef {
	/** Absent once the group has closed. */
	readonly group: vscode.TabGroup | undefined;
	/** Its column, or the last one it had. */
	readonly column: number;
}

/** Where a session's terminal is, as saved for the next start. */
export type Place = { panel: true } | { column: number; index: number; pinned?: true; shown?: true };

/** Where to open a terminal: the place one had before it closed. */
export interface Berth {
	/** Shared by the sessions that were in one editor group, so they meet again when it has to be made anew. */
	home: { ref: GroupRef | undefined };
	index: number;
	pinned: boolean;
	/** Keeps the place, and the group open, while no terminal is there. */
	holder?: { panel: vscode.WebviewPanel; tab: vscode.Tab };
}

/** A terminal's place in the terminal panel, kept by a terminal that runs nothing. */
export interface PanelBerth {
	holder: vscode.Terminal;
}

/** What was showing before a terminal opened, to show it again. */
export interface Showing {
	/** The group VS Code opens files in, and its tab. */
	active: vscode.Tab | undefined;
	activeGroup: GroupRef | undefined;
	/** Every group's shown tab. */
	tabs: Map<GroupRef, vscode.Tab>;
	/** All tabs, to tell a new one. */
	all: Set<vscode.Tab>;
}

export const isTerminalTab = (tab: vscode.Tab | undefined): tab is vscode.Tab => tab?.input instanceof vscode.TabInputTerminal;

async function until<T>(test: () => T | undefined | false, ms = TAB_WAIT_MS): Promise<T | undefined> {
	const deadline = Date.now() + ms;
	for (;;) {
		const found = test();
		if (found) return found;
		if (Date.now() >= deadline) return undefined;
		await sleep(5);
	}
}

/**
 * Tells which editor tab shows which terminal, which VS Code's API does not say, and puts
 * terminals back where another one was.
 */
export class TerminalPlaces implements vscode.Disposable {
	private refs: { group: vscode.TabGroup | undefined; column: number }[] = [];
	private readonly known = new Map<vscode.Terminal, { tab: vscode.Tab; ref: GroupRef; group: vscode.TabGroup; index: number }>();
	private readonly subs: vscode.Disposable[];
	private frontTimer: NodeJS.Timeout | undefined;
	private readonly changed = new vscode.EventEmitter<void>();
	/** Fires when a tab or an editor group opened, closed, moved, or got another name. */
	readonly onDidChange = this.changed.event;

	constructor(private readonly icon: () => vscode.Uri) {
		const update = () => {
			this.refresh();
			this.noteFrontSoon();
			this.changed.fire();
		};
		this.subs = [
			vscode.window.tabGroups.onDidChangeTabGroups((e) => {
				this.followGroups(e);
				update();
			}),
			vscode.window.tabGroups.onDidChangeTabs(update),
			vscode.window.onDidChangeActiveTerminal(() => this.noteFrontSoon()),
		];
		this.refresh();
		this.noteFrontSoon();
	}

	/** The group at `column`, if there is one. */
	groupAt(column: number): GroupRef | undefined {
		return this.follow(vscode.window.tabGroups.all.find((g) => g.viewColumn === column));
	}

	follow(group: vscode.TabGroup | undefined): GroupRef | undefined {
		if (!group) return undefined;
		let ref = this.refs.find((r) => r.group === group);
		if (!ref) this.refs.push((ref = { group, column: group.viewColumn }));
		return ref;
	}

	private followGroups({ opened, closed }: vscode.TabGroupChangeEvent): void {
		const { all } = vscode.window.tabGroups;
		for (const ref of this.refs) {
			if (!ref.group) continue;
			if (closed.includes(ref.group)) ref.group = undefined;
			else if (all.includes(ref.group)) ref.column = ref.group.viewColumn;
			else {
				// Older VS Code versions replace every group's object when one opens or closes: count along.
				let column = ref.column - closed.filter((g) => g.viewColumn < ref.column).length;
				for (const g of [...opened].sort((a, b) => a.viewColumn - b.viewColumn)) if (g.viewColumn <= column) column++;
				ref.column = column;
				ref.group = all.find((g) => g.viewColumn === column);
			}
		}
		this.refs = this.refs.filter((r) => r.group);
	}

	/** The editor tab showing `terminal`: none when it is in the panel, or when others look the same. */
	tabOf(terminal: vscode.Terminal): vscode.Tab | undefined {
		return this.find(terminal)?.tab;
	}

	groupOf(terminal: vscode.Terminal): GroupRef | undefined {
		return this.find(terminal)?.ref;
	}

	private find(terminal: vscode.Terminal) {
		// No event tells of the terminals and tabs there from the start.
		if (!this.known.has(terminal)) this.refresh();
		return this.known.get(terminal);
	}

	private set(terminal: vscode.Terminal, tab: vscode.Tab): void {
		const ref = this.follow(vscode.window.tabGroups.all.find((g) => g.tabs.includes(tab)));
		if (ref?.group) this.known.set(terminal, { tab, ref, group: ref.group, index: ref.group.tabs.indexOf(tab) });
	}

	private noteFrontSoon(): void {
		clearTimeout(this.frontTimer);
		this.frontTimer = setTimeout(() => this.noteFront(), SETTLED_MS);
	}

	/** Matches the active terminal with the active tab: that tells terminals of one name apart. */
	private noteFront(): void {
		const { activeTerminal } = vscode.window;
		const tab = vscode.window.tabGroups.activeTabGroup?.activeTab;
		// In a window in the background VS Code does not make a shown terminal's group the active one.
		if (!vscode.window.state.focused || !activeTerminal || !isTerminalTab(tab) || tab.label !== activeTerminal.name || this.find(activeTerminal)) return;
		if (![...this.known.values()].some((k) => k.tab === tab)) this.set(activeTerminal, tab);
	}

	/** Matches tabs with terminals: a tab carries its terminal's name, but several can share one. */
	private refresh(): void {
		const { all } = vscode.window.tabGroups;
		const open = vscode.window.terminals;
		for (const [terminal, was] of [...this.known]) {
			this.known.delete(terminal);
			if (!open.includes(terminal)) continue;
			if (all.some((g) => g.tabs.includes(was.tab))) this.set(terminal, was.tab);
			else if (!all.includes(was.group)) {
				// The older versions' new objects again: the same position in the same group.
				const again = was.ref.group?.tabs[was.index];
				if (isTerminalTab(again) && again.label === terminal.name) this.set(terminal, again);
			}
		}
		const taken = new Set([...this.known.values()].map((k) => k.tab));
		const free = all.flatMap((g) => g.tabs).filter((t) => isTerminalTab(t) && !taken.has(t));
		const unknown = open.filter((t) => !this.known.has(t));
		for (const tab of free) {
			const named = unknown.filter((t) => t.name === tab.label);
			if (named.length === 1 && free.filter((t) => t.label === tab.label).length === 1) this.set(named[0], tab);
		}
	}

	/** Where `terminal` is now, or undefined when that cannot be told without showing it. */
	placeOf(terminal: vscode.Terminal): Place | undefined {
		const at = this.find(terminal);
		const group = at?.ref.group;
		if (at && group) {
			return { column: group.viewColumn, index: group.tabs.indexOf(at.tab), ...(at.tab.isPinned ? { pinned: true } : {}), ...(group.activeTab === at.tab ? { shown: true } : {}) };
		}
		const alike = vscode.window.tabGroups.all.some((g) => g.tabs.some((t) => isTerminalTab(t) && t.label === terminal.name));
		return alike || !vscode.window.terminals.includes(terminal) ? undefined : { panel: true };
	}

	showing(): Showing {
		const { all, activeTabGroup } = vscode.window.tabGroups;
		const tabs = new Map<GroupRef, vscode.Tab>();
		for (const group of all) {
			const ref = this.follow(group);
			if (ref && group.activeTab) tabs.set(ref, group.activeTab);
		}
		return { active: activeTabGroup?.activeTab, activeGroup: this.follow(all.find((g) => g === activeTabGroup)), tabs, all: new Set(all.flatMap((g) => g.tabs)) };
	}

	/**
	 * Keeps the place of a terminal about to close. A tab that is showing gets a stand-in: VS Code
	 * closes a group with its last tab, and the others would move and resize to fill the gap.
	 * Undefined when the terminal's tab cannot be found.
	 */
	async hold(terminal: vscode.Terminal): Promise<Berth | PanelBerth | undefined> {
		const before = this.showing();
		let place = this.placeOf(terminal);
		if (!place) {
			// Several terminals have this one's name. One of its own that looks the same tells its tab, and
			// goes with the terminal. The command renames the active terminal, so this has to be it.
			terminal.show(true);
			if (!(await until(() => vscode.window.activeTerminal === terminal))) return undefined;
			const name = `${terminal.name}\u200b`;
			await vscode.commands.executeCommand("workbench.action.terminal.renameWithArg", { name });
			await until(() => terminal.name === name && this.find(terminal), LABEL_WAIT_MS);
			// With the new name on no tab, it is in the panel.
			place = this.placeOf(terminal);
		}
		if (!place) return undefined;
		if ("panel" in place) {
			const nothing = new vscode.EventEmitter<string>();
			const holder = vscode.window.createTerminal({
				name: terminal.name,
				pty: { onDidWrite: nothing.event, open() {}, close: () => nothing.dispose() },
				isTransient: true,
				location: { parentTerminal: terminal },
			});
			await Promise.race([holder.processId, sleep(TAB_WAIT_MS)]);
			return { holder };
		}
		const at = this.find(terminal);
		const group = at?.ref.group;
		if (!at || !group) return undefined;
		const berth: Berth = { home: { ref: at.ref }, index: place.index, pinned: !!place.pinned };
		const shown = before.tabs.get(at.ref);
		await this.showAgain(before, [at.ref]);
		// Another tab is showing, which keeps the group open.
		if (shown !== at.tab) return berth;
		const panel = vscode.window.createWebviewPanel(HOLDER_TYPE, terminal.name || "omp", { viewColumn: group.viewColumn, preserveFocus: true });
		panel.iconPath = this.icon();
		panel.webview.html = RESTARTING_HTML;
		panel.onDidDispose(() => {
			berth.holder = undefined;
		});
		// Closing the terminal before the stand-in is there would close the group after all.
		const tab = await until(() => at.ref.group?.tabs.find((t) => t.input instanceof vscode.TabInputWebview && t.input.viewType.endsWith(HOLDER_TYPE) && !before.all.has(t)));
		if (tab) berth.holder = { panel, tab };
		else panel.dispose();
		return berth;
	}

	/** Gives up a kept place. */
	release(berth: Berth | PanelBerth | undefined): void {
		if (!berth) return;
		if ("home" in berth) berth.holder?.panel.dispose();
		else berth.holder.dispose();
	}

	/** The tab a terminal just created opened in, told from the ones there `before`. */
	async landed(terminal: vscode.Terminal, before: Showing): Promise<vscode.Tab | undefined> {
		const tab = await until(() => vscode.window.tabGroups.all.flatMap((g) => g.tabs).find((t) => isTerminalTab(t) && !before.all.has(t)));
		if (tab) this.set(terminal, tab);
		return tab;
	}

	/** Moves the tab that just opened for a berth to its position, which works only on the active tab. */
	async settle(berth: Berth, tab: vscode.Tab): Promise<void> {
		const group = () => vscode.window.tabGroups.all.find((g) => g.tabs.includes(tab));
		const isFront = () => vscode.window.tabGroups.activeTabGroup === group() && group()?.activeTab === tab;
		const { holder } = berth;
		let index = berth.index;
		if (holder) {
			// The stand-in may have been moved. A pinned tab's own stand-in is not pinned, so it is no guide.
			if (!berth.pinned) index = Math.max(0, group()?.tabs.indexOf(holder.tab) ?? index);
			holder.panel.dispose();
			await until(() => !group()?.tabs.includes(holder.tab));
		}
		const needsMove = () => group()?.tabs.indexOf(tab) !== Math.min(index, (group()?.tabs.length ?? 1) - 1);
		if ((!berth.pinned || tab.isPinned) && !needsMove()) return;
		// VS Code tells of the tab before it tells that its group is the active one now.
		await until(isFront);
		if (berth.pinned && !tab.isPinned && isFront()) await vscode.commands.executeCommand("workbench.action.pinEditor");
		if (needsMove() && isFront()) {
			await vscode.commands.executeCommand("moveActiveEditor", { to: "position", by: "tab", value: index + 1 });
		}
	}

	/** Shows what was showing in the groups `refs`, and makes the group active that was: opening a terminal changes both. */
	async showAgain(before: Showing, refs: Iterable<GroupRef>): Promise<void> {
		const { active, activeGroup } = before;
		for (const ref of refs) {
			const shown = before.tabs.get(ref);
			// Hidden behind the new terminal, a tab lost the keyboard if it had it.
			if (shown && ref.group?.tabs.includes(shown) && ref.group.activeTab !== shown) await this.show(shown, ref, ref === activeGroup);
		}
		const group = activeGroup?.group;
		if (!group || vscode.window.tabGroups.activeTabGroup === group) return;
		if (active?.input instanceof vscode.TabInputText && group.activeTab === active) await this.show(active, activeGroup, false);
		else await this.focus(activeGroup);
	}

	/** Shows a tab in its group. `focus` gives it the keyboard; without, only tabs VS Code cannot show otherwise take it. */
	private async show(tab: vscode.Tab, ref: GroupRef, focus: boolean): Promise<void> {
		const options = { viewColumn: ref.column, preserveFocus: !focus, preview: tab.isPreview };
		const terminal = [...this.known].find(([, at]) => at.tab === tab)?.[0];
		try {
			if (terminal) terminal.show(!focus);
			else if (tab.input instanceof vscode.TabInputText) {
				// This also makes the group active. openWith keeps the tab a text editor whatever the
				// file's default editor is, but makes a preview permanent.
				if (tab.isPreview) await vscode.commands.executeCommand("vscode.open", tab.input.uri, options);
				else await vscode.commands.executeCommand("vscode.openWith", tab.input.uri, "default", options);
			} else {
				await this.focus(ref);
				await vscode.commands.executeCommand("workbench.action.openEditorAtIndex", ref.group?.tabs.indexOf(tab));
			}
		} catch {
			// The tab closed meanwhile.
		}
		await until(() => ref.group?.activeTab === tab);
	}

	/**
	 * Makes a group active by giving it the keyboard: VS Code has no other way for a terminal or a
	 * webview. Where the user was typing in that group, nothing changes for them.
	 */
	private async focus(ref: GroupRef): Promise<void> {
		const nth = NTH[ref.column - 1];
		if (nth) await vscode.commands.executeCommand(`workbench.action.focus${nth}EditorGroup`);
	}

	dispose(): void {
		clearTimeout(this.frontTimer);
		for (const s of this.subs) s.dispose();
		this.changed.dispose();
	}
}

const RESTARTING_HTML = `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<style>body { display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; color: var(--vscode-descriptionForeground); font-family: var(--vscode-font-family); }</style></head>
<body>Restarting this session. It comes back in this tab.</body></html>`;

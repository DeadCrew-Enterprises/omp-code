// A model of VS Code's editor groups and terminals, as far as the extension can see and change them.

export class TabInputTerminal {}
export class TabInputText {
	constructor(readonly uri: unknown) {}
}
export class TabInputWebview {
	constructor(readonly viewType: string) {}
}

class Emitter<T> {
	private listeners: Array<(e: T) => void> = [];
	readonly event = (listener: (e: T) => void) => {
		this.listeners.push(listener);
		return { dispose: () => void (this.listeners = this.listeners.filter((l) => l !== listener)) };
	};
	fire(e: T): void {
		for (const l of [...this.listeners]) l(e);
	}
	clear(): void {
		this.listeners = [];
	}
}

export interface FakeTerminal {
	name: string;
	creationOptions: Record<string, unknown>;
	processId: Promise<number>;
	exitStatus?: { reason: unknown };
	shown: boolean[];
	show(preserveFocus?: boolean): void;
	dispose(reason?: unknown): void;
}

interface Tab {
	input: unknown;
	isPinned: boolean;
	isPreview: boolean;
	readonly label: string;
	terminal?: FakeTerminal;
}

interface Group {
	tabs: Tab[];
	activeTab?: Tab;
	locked: boolean;
	api: { readonly viewColumn: number; readonly tabs: Tab[]; readonly activeTab: Tab | undefined; readonly isActive: boolean };
}

type GroupEvent = { opened: unknown[]; closed: unknown[]; changed: unknown[] };

export class EditorArea {
	groups: Group[] = [];
	active!: Group;
	/** Groups that opened or closed since the last reset, for "nothing moved". */
	reshaped = 0;
	/** VS Code before 1.13x: every group and tab object is replaced when a group opens or closes. */
	replacesObjects = false;
	terminals: FakeTerminal[] = [];
	panel: FakeTerminal[] = [];
	activeTerminal: FakeTerminal | undefined;
	private readonly tabsChanged = new Emitter<object>();
	private readonly groupsChanged = new Emitter<GroupEvent>();
	private readonly closed = new Emitter<FakeTerminal>();
	private readonly activeChanged = new Emitter<FakeTerminal | undefined>();
	readonly onDidCloseTerminal = this.closed.event;
	readonly onDidChangeActiveTerminal = this.activeChanged.event;
	readonly tabGroups: { readonly all: unknown[]; readonly activeTabGroup: unknown; onDidChangeTabs: unknown; onDidChangeTabGroups: unknown };

	constructor() {
		const area = this;
		this.tabGroups = {
			get all() {
				return area.groups.map((g) => g.api);
			},
			get activeTabGroup() {
				return area.active.api;
			},
			onDidChangeTabs: this.tabsChanged.event,
			onDidChangeTabGroups: this.groupsChanged.event,
		};
		this.reset();
	}

	reset(): void {
		for (const e of [this.tabsChanged, this.groupsChanged, this.closed, this.activeChanged]) e.clear();
		this.terminals = [];
		this.panel = [];
		this.activeTerminal = undefined;
		this.replacesObjects = false;
		this.groups = [];
		this.active = this.addGroup();
		this.reshaped = 0;
	}

	private apiOf(group: Omit<Group, "api">): Group["api"] {
		const area = this;
		// A closed group keeps the column it had.
		let column = 0;
		return {
			get viewColumn() {
				const at = area.groups.findIndex((g) => g.api === this);
				return at < 0 ? column : (column = at + 1);
			},
			get tabs() {
				return [...group.tabs];
			},
			get activeTab() {
				return group.activeTab;
			},
			get isActive() {
				return area.active === group;
			},
		};
	}

	private change(opened: Group[], closed: Group["api"][]): void {
		if (this.replacesObjects) {
			for (const g of this.groups) {
				if (opened.includes(g)) continue;
				const copy = new Map(g.tabs.map((t) => [t, Object.defineProperties({}, Object.getOwnPropertyDescriptors(t)) as Tab]));
				g.tabs = g.tabs.map((t) => copy.get(t) as Tab);
				g.activeTab = g.activeTab && copy.get(g.activeTab);
				g.api = this.apiOf(g);
			}
		}
		this.reshaped++;
		this.groupsChanged.fire({ opened: opened.map((g) => g.api), closed, changed: [] });
	}

	/** Opens a group at 0-based `at`, the end by default. */
	addGroup(at = this.groups.length): Group {
		for (const g of this.groups) void g.api.viewColumn;
		const group = { tabs: [], locked: false } as unknown as Group;
		group.api = this.apiOf(group);
		this.groups.splice(at, 0, group);
		if (this.active) this.change([group], []);
		return group;
	}

	private closeGroup(group: Group): void {
		for (const g of this.groups) void g.api.viewColumn;
		this.groups = this.groups.filter((g) => g !== group);
		if (this.active === group) this.active = this.groups[0];
		this.change([], [group.api]);
	}

	openTab(group: Group, input: unknown, name: () => string, activate: boolean, extra: Partial<Tab> = {}): Tab {
		const tab = { input, isPinned: false, isPreview: false, ...extra } as Tab;
		Object.defineProperty(tab, "label", { get: name, enumerable: true, configurable: true });
		group.tabs.splice(group.activeTab ? group.tabs.indexOf(group.activeTab) + 1 : group.tabs.length, 0, tab);
		this.showTab(group, tab, activate);
		return tab;
	}

	private showTab(group: Group, tab: Tab, activate: boolean): void {
		group.activeTab = tab;
		if (activate) this.active = group;
		// VS Code tells of the tab first; the active terminal is still the last one then.
		this.tabsChanged.fire({});
		if (tab.terminal) this.activate(tab.terminal);
	}

	private activate(terminal: FakeTerminal | undefined): void {
		if (this.activeTerminal === terminal) return;
		this.activeTerminal = terminal;
		this.activeChanged.fire(terminal);
	}

	closeTab(tab: Tab): void {
		const group = this.groups.find((g) => g.tabs.includes(tab));
		if (!group) return;
		const at = group.tabs.indexOf(tab);
		group.tabs = group.tabs.filter((t) => t !== tab);
		if (group.activeTab === tab) group.activeTab = group.tabs[at] ?? group.tabs[at - 1];
		this.tabsChanged.fire({});
		if (!group.tabs.length && this.groups.length > 1) this.closeGroup(group);
	}

	tabOf(terminal: unknown): Tab | undefined {
		return this.groups.flatMap((g) => g.tabs).find((t) => t.terminal === terminal);
	}

	createTerminal(options: Record<string, unknown>): FakeTerminal {
		const terminal: FakeTerminal = {
			name: typeof options.name === "string" ? options.name : "omp",
			creationOptions: options,
			processId: Promise.resolve(0),
			shown: [],
			show: (preserveFocus) => {
				terminal.shown.push(!!preserveFocus);
				const group = this.groups.find((g) => g.tabs.some((t) => t.terminal === terminal));
				const tab = this.tabOf(terminal);
				if (group && tab) this.showTab(group, tab, !preserveFocus);
				else this.activate(terminal);
			},
			dispose: (reason) => {
				if (!this.terminals.includes(terminal)) return;
				terminal.exitStatus = { reason };
				this.terminals = this.terminals.filter((t) => t !== terminal);
				this.panel = this.panel.filter((t) => t !== terminal);
				const tab = this.tabOf(terminal);
				if (tab) this.closeTab(tab);
				if (this.activeTerminal === terminal) this.activate(this.terminals.at(-1));
				this.closed.fire(terminal);
			},
		};
		this.terminals.push(terminal);
		const location = options.location as { viewColumn?: number; parentTerminal?: FakeTerminal } | number | undefined;
		if (location && typeof location === "object" && location.parentTerminal) this.panel.splice(this.panel.indexOf(location.parentTerminal) + 1, 0, terminal);
		else if (location && typeof location === "object") {
			const group = (location.viewColumn ?? -1) > 0 ? this.groups[(location.viewColumn as number) - 1] : this.active;
			// Even one that leaves the keyboard alone makes its group the active one.
			this.openTab(group ?? this.addGroup(), new TabInputTerminal(), () => terminal.name, true, { terminal });
		} else this.panel.push(terminal);
		return terminal;
	}

	createWebviewPanel(viewType: string, title: string, at: { viewColumn: number }) {
		const disposed = new Emitter<void>();
		const tab = this.openTab(this.groups[at.viewColumn - 1] ?? this.active, new TabInputWebview(viewType), () => title, false);
		return {
			webview: { html: "" },
			iconPath: undefined as unknown,
			onDidDispose: disposed.event,
			dispose: () => {
				this.closeTab(tab);
				disposed.fire();
			},
		};
	}

	/** The commands the extension uses. */
	run(command: string, args: unknown[]): void {
		const tab = this.active.activeTab;
		const nth = ["First", "Second", "Third", "Fourth"].findIndex((n) => command === `workbench.action.focus${n}EditorGroup`);
		if (nth >= 0 && this.groups[nth]) this.active = this.groups[nth];
		else if (command === "workbench.action.newGroupRight") this.active = this.addGroup(this.groups.indexOf(this.active) + 1);
		else if (command === "workbench.action.lockEditorGroup") this.active.locked = true;
		else if (command === "workbench.action.unlockEditorGroup") this.active.locked = false;
		else if (command === "workbench.action.terminal.renameWithArg" && this.activeTerminal) this.activeTerminal.name = (args[0] as { name: string }).name;
		else if (command === "workbench.action.openEditorAtIndex") this.showTab(this.active, this.active.tabs[args[0] as number], true);
		else if (command === "workbench.action.pinEditor" && tab) {
			const pins = this.active.tabs.filter((t) => t.isPinned);
			tab.isPinned = true;
			this.active.tabs = [...pins, tab, ...this.active.tabs.filter((t) => t !== tab && !pins.includes(t))];
		} else if (command === "moveActiveEditor" && tab) {
			const rest = this.active.tabs.filter((t) => t !== tab);
			rest.splice((args[0] as { value: number }).value - 1, 0, tab);
			this.active.tabs = rest;
		} else if (command === "vscode.open" || command === "vscode.openWith") {
			const { viewColumn } = args.at(-1) as { viewColumn: number };
			const group = this.groups[viewColumn - 1];
			const found = group.tabs.find((t) => t.input instanceof TabInputText && t.input.uri === args[0]);
			if (found) this.showTab(group, found, true);
		}
	}

	/** Every group's tabs, `*` before the shown one, `^` after a pinned one, `L` for a locked group. */
	picture(): string[] {
		return this.groups.map((g) => `${g.locked ? "L " : ""}${g.tabs.map((t) => (g.activeTab === t ? "*" : "") + t.label + (t.isPinned ? "^" : "")).join(" ")}`);
	}
}

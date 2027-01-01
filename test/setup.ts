// Loaded with `node --require` before the tests: stands in for the `vscode` module,
// which only exists inside the extension host. Covers what the tested modules touch.
import Module = require("node:module");
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EditorArea, TabInputTerminal, TabInputText, TabInputWebview } from "./editorArea";

// The tracker reads and ends omp processes recorded in the agent directory; tests never touch the real one.
process.env.PI_CODING_AGENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omp-test-agent-"));

class EventEmitter<T> {
	private listeners: Array<(e: T) => void> = [];
	readonly event = (listener: (e: T) => void) => {
		this.listeners.push(listener);
		return { dispose: () => (this.listeners = this.listeners.filter((l) => l !== listener)) };
	};
	fire(e: T): void {
		for (const l of this.listeners) l(e);
	}
	dispose(): void {
		this.listeners = [];
	}
}

class Uri {
	private constructor(
		readonly scheme: string,
		readonly path: string,
	) {}
	get fsPath(): string {
		return this.path;
	}
	static file(p: string): Uri {
		return new Uri("file", p);
	}
}

class ThemeIcon {
	constructor(
		readonly id: string,
		readonly color?: unknown,
	) {}
}

class ThemeColor {
	constructor(readonly id: string) {}
}

/** Configuration values by `<section>.<key>`: what `get` reads and what `inspect` reports as the workspace value. */
const values = new Map<string, unknown>();
/** Every `update` a test caused, in order. */
const updates: Array<{ key: string; value: unknown; target: number | undefined }> = [];
/** Every command a test asked VS Code to run, in order. */
const commands: string[] = [];
/** The editor groups and terminals the extension sees. */
const area = new EditorArea();
const configurationChanged = new EventEmitter<{ affectsConfiguration(section: string): boolean }>();
/** Options of every terminal the extended extension created. */
const terminals: unknown[] = [];
/** The terminal handles `createTerminal` returned, in order. */
const created: unknown[] = [];
/** When set, `update` rejects instead of writing, standing in for a read-only or otherwise failing configuration. */
let updateFailure: Error | undefined;

const configurationFor = (section: string) => ({
	get<V>(key: string, fallback?: V): V | undefined {
		const full = `${section}.${key}`;
		return (values.has(full) ? values.get(full) : fallback) as V | undefined;
	},
	inspect<V>(key: string): { key: string; workspaceValue: V | undefined } {
		const full = `${section}.${key}`;
		return { key: full, workspaceValue: values.get(full) as V | undefined };
	},
	async update(key: string, value: unknown, target?: number): Promise<void> {
		updates.push({ key: `${section}.${key}`, value, target });
		if (updateFailure) throw updateFailure;
		if (value === undefined) values.delete(`${section}.${key}`);
		else values.set(`${section}.${key}`, value);
	},
});

const stub = {
	EventEmitter,
	Uri,
	ThemeIcon,
	ThemeColor,
	ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
	StatusBarAlignment: { Left: 1, Right: 2 },
	TerminalLocation: { Panel: 1, Editor: 2 },
	ViewColumn: { Active: -1 },
	TerminalExitReason: { Shutdown: "shutdown" },
	TabInputTerminal,
	TabInputText,
	TabInputWebview,
	env: { language: "en", appName: "VS Code", clipboard: { writeText: async () => undefined } },
	commands: {
		executeCommand: async (command: string, ...args: unknown[]) => {
			commands.push(command);
			area.run(command, args);
			return undefined;
		},
	},
	workspace: {
		getConfiguration: configurationFor,
		onDidChangeConfiguration: configurationChanged.event,
		onDidChangeWorkspaceFolders: new EventEmitter<void>().event,
		workspaceFile: undefined as unknown,
		workspaceFolders: undefined as unknown[] | undefined,
	},
	// Tests replace showWarningMessage to answer prompts.
	window: {
		state: { focused: true },
		createOutputChannel: () => ({ info() {}, warn() {}, dispose() {} }),
		showWarningMessage: async (): Promise<string | undefined> => undefined,
		showInformationMessage: async (): Promise<string | undefined> => undefined,
		showErrorMessage: async (): Promise<string | undefined> => undefined,
		createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
		onDidChangeWindowState: new EventEmitter<{ focused: boolean }>().event,
		createTerminal: (options: Record<string, unknown>) => {
			const terminal = area.createTerminal(options);
			terminals.push(options);
			created.push(terminal);
			return terminal;
		},
		createWebviewPanel: (viewType: string, title: string, at: { viewColumn: number }) => area.createWebviewPanel(viewType, title, at),
		get terminals(): unknown[] {
			return area.terminals;
		},
		tabGroups: area.tabGroups,
		get activeTerminal(): unknown {
			return area.activeTerminal;
		},
		onDidOpenTerminal: () => ({ dispose() {} }),
		onDidCloseTerminal: area.onDidCloseTerminal,
		onDidChangeActiveTerminal: area.onDidChangeActiveTerminal,
		onDidChangeActiveTextEditor: () => ({ dispose() {} }),
	},
	/** Not part of the VS Code API: state and controls for the tests. */
	__testing: {
		values,
		updates,
		commands,
		area,
		terminals,
		created,
		/** Fires the configuration change listener for `section`. */
		configurationChanged: (section: string) =>
			configurationChanged.fire({
				affectsConfiguration: (s: string) => s === section || s.startsWith(`${section}.`) || section.startsWith(`${s}.`),
			}),
		failUpdates: (err: Error | undefined) => {
			updateFailure = err;
		},
		/** Clears the state one test leaves behind, workspace metadata included. */
		reset: () => {
			values.clear();
			updates.length = 0;
			commands.length = 0;
			area.reset();
			terminals.length = 0;
			created.length = 0;
			updateFailure = undefined;
			stub.workspace.workspaceFile = undefined;
			stub.workspace.workspaceFolders = undefined;
		},
	},
};

const loader = Module as unknown as { _load(request: string, ...rest: unknown[]): unknown };
const load = loader._load;
loader._load = function (request: string, ...rest: unknown[]) {
	return request === "vscode" ? stub : load.call(this, request, ...rest);
};

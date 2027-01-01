// @bun
var __require = import.meta.require;

// src/trace.ts
import fs from "fs";

// src/version.ts
var VERSION = "0.1.6";

// src/trace.ts
var TRACE_ENV = "OMP_SESSION_CORE_DEBUG";
function describe(detail) {
  const text = detail instanceof Error ? detail.stack ?? String(detail) : String(detail);
  return text.replaceAll(/\s*\r?\n\s*/g, " | ");
}
function trace(what, detail) {
  try {
    const file = process.env[TRACE_ENV];
    if (!file)
      return;
    const line = detail === undefined ? what : `${what}: ${describe(detail)}`;
    fs.appendFileSync(file, `${new Date().toISOString()} ${process.pid} core ${VERSION} ${line}
`);
  } catch {}
}

// src/desk-idle.ts
var unknownIdle = () => null;
var probe;
function windowsProbe() {
  const { FFIType, dlopen } = __require("bun:ffi");
  const user32 = dlopen("user32.dll", {
    GetLastInputInfo: { args: [FFIType.ptr], returns: FFIType.i32 }
  });
  const kernel32 = dlopen("kernel32.dll", {
    GetTickCount: { args: [], returns: FFIType.u32 }
  });
  const info = new Uint32Array([8, 0]);
  return () => {
    if (user32.symbols.GetLastInputInfo(info) === 0)
      return null;
    return kernel32.symbols.GetTickCount() - (info[1] ?? 0) >>> 0;
  };
}
function loadProbe() {
  if (process.platform !== "win32")
    return unknownIdle;
  try {
    return windowsProbe();
  } catch (error) {
    trace("loading the desk idle probe failed", error);
    return unknownIdle;
  }
}
function deskIdleMs() {
  probe ??= loadProbe();
  try {
    return probe();
  } catch (error) {
    trace("reading the desk idle time failed", error);
    return null;
  }
}

// src/guards.ts
function isRecord(value) {
  return typeof value === "object" && value !== null;
}

// src/protocol.ts
var SESSION_STATE_CHANNEL = "session-state";
var TERMINAL_FOCUS_CHANNEL = "terminal-focus";
function asSessionState(value) {
  if (!isRecord(value) || value.v !== 1)
    return;
  if (typeof value.sessionId !== "string" || typeof value.cwd !== "string")
    return;
  if (value.status !== "busy" && value.status !== "idle")
    return;
  if (typeof value.subagent !== "boolean" || !Number.isFinite(value.at))
    return;
  return value;
}
function asTerminalFocus(value) {
  if (!isRecord(value) || value.v !== 1)
    return;
  if (typeof value.sessionId !== "string" || typeof value.focused !== "boolean")
    return;
  if (!Number.isFinite(value.at))
    return;
  return value;
}

// src/identity.ts
import { dirname, resolve } from "path";

// src/launcher.ts
var PROCESS_QUERY_LIMITED_INFORMATION = 4096;
var PROCESS_BASIC_INFORMATION = 0;
var read;
function launcherPpid() {
  read ??= { ppid: readLauncherPpid() };
  return read.ppid;
}
function readLauncherPpid() {
  if (process.platform !== "win32" || process.connected !== true)
    return;
  try {
    return parentOf(process.ppid);
  } catch (error) {
    trace("reading the launcher's parent failed", error);
    return;
  }
}
function parentOf(pid) {
  const { FFIType, dlopen } = __require("bun:ffi");
  const kernel32 = dlopen("kernel32.dll", {
    OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
    CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 }
  });
  const ntdll = dlopen("ntdll.dll", {
    NtQueryInformationProcess: {
      args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr],
      returns: FFIType.i32
    }
  });
  try {
    const handle = kernel32.symbols.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if (!handle)
      return;
    try {
      const info = new BigUint64Array(6);
      const status = ntdll.symbols.NtQueryInformationProcess(handle, PROCESS_BASIC_INFORMATION, info, info.byteLength, null);
      if (status !== 0)
        return;
      const parent = Number(info[5]);
      return parent > 0 ? parent : undefined;
    } finally {
      kernel32.symbols.CloseHandle(handle);
    }
  } finally {
    kernel32.close();
    ntdll.close();
  }
}

// src/identity.ts
function agentOf(ctx) {
  const agent = ctx.agent;
  if (!isRecord(agent))
    return;
  const { kind, id, name, depth, parentId } = agent;
  if (kind !== "main" && kind !== "sub")
    return;
  if (typeof id !== "string" || typeof name !== "string" || typeof depth !== "number")
    return;
  return typeof parentId === "string" ? { kind, id, name, depth, parentId } : { kind, id, name, depth };
}
var SESSION_FILE_EXT = ".jsonl";
function isSubagent(ctx, agent) {
  if (agent)
    return agent.kind === "sub";
  if (ctx.hasUI)
    return false;
  const file = ctx.sessionManager.getSessionFile?.();
  const parent = ctx.sessionManager.getHeader?.()?.parentSession;
  if (!file || !parent?.endsWith(SESSION_FILE_EXT))
    return false;
  return resolve(dirname(file)) === resolve(parent.slice(0, -SESSION_FILE_EXT.length));
}
function hasTerminal(ctx) {
  return ctx.hasUI === true && process.stdout.isTTY === true;
}
function terminalIdentity() {
  const env = process.env;
  const terminal = { pid: process.pid, ppid: process.ppid };
  const launcher = launcherPpid();
  if (launcher !== undefined)
    terminal.launcherPpid = launcher;
  if (env.WT_SESSION)
    terminal.wtSession = env.WT_SESSION;
  if (env.TERM_PROGRAM)
    terminal.termProgram = env.TERM_PROGRAM;
  if (env.OMP_VSCODE_TERMINAL)
    terminal.vscodeTerminal = env.OMP_VSCODE_TERMINAL;
  return terminal;
}

// src/terminal.ts
import fs2 from "fs";
import tty from "tty";
function stdoutRedirected() {
  return process.platform !== "win32" && !tty.isatty(1);
}
function writeControllingTerminal(data) {
  const fd = fs2.openSync("/dev/tty", fs2.constants.O_WRONLY);
  try {
    fs2.writeSync(fd, data);
  } finally {
    fs2.closeSync(fd);
  }
}
function writeTerminal(data) {
  try {
    if (stdoutRedirected())
      writeControllingTerminal(data);
    else
      process.stdout.write(data);
  } catch (error) {
    trace("writing the terminal failed", error);
  }
}
function writeRunningTerminal(data, activeDriver) {
  if (!activeDriver) {
    if (process.stdin.readableFlowing !== false)
      writeTerminal(data);
    return;
  }
  const driver = activeDriver();
  if (!driver)
    return;
  if (typeof driver.writeRaw === "function")
    driver.writeRaw(data);
  else
    writeTerminal(data);
}
function onTerminalData(listener) {
  try {
    const stdin = process.stdin;
    if (stdin.isTTY !== true || stdin.readableFlowing === null)
      return;
    const onData = (chunk) => {
      try {
        listener(typeof chunk === "string" ? chunk : chunk.toString("latin1"));
      } catch (error) {
        trace("reading terminal input failed", error);
      }
    };
    stdin.on("data", onData);
    return () => {
      stdin.off("data", onData);
    };
  } catch (error) {
    trace("listening to stdin failed", error);
    return;
  }
}
var TUI_SESSION_MODULE = "@oh-my-pi/pi-tui/driver/session";
var OMP_ENTRY = /[\\/](?:pi-)?coding-agent[\\/]src[\\/]cli\.ts$/;
async function importTuiSession() {
  try {
    return await import(["omp-legacy-pi-bundled:@oh-my-pi", "pi-tui", "driver", "session"].join("/"));
  } catch {}
  const main = typeof Bun === "undefined" ? undefined : Bun.main;
  if (main === undefined || !OMP_ENTRY.test(main))
    return;
  return import(Bun.resolveSync(TUI_SESSION_MODULE, main));
}
var host = { tuiSession: importTuiSession };
async function hostTerminal() {
  try {
    const session = await host.tuiSession();
    if (!isRecord(session))
      return;
    const { activeTerminalDriver } = session;
    if (typeof activeTerminalDriver !== "function")
      return;
    return () => {
      const driver = activeTerminalDriver();
      if (!isRecord(driver) || typeof driver.onInput !== "function")
        return;
      return driver;
    };
  } catch (error) {
    trace("loading omp's pi-tui module failed", error);
    return;
  }
}

// src/terminal-focus.ts
var FOCUS_REPORTING_ON = "\x1B[?1004h";
var FOCUS_REPORTING_OFF = "\x1B[?1004l";
var FOCUS_IN = "\x1B[I";
var FOCUS_OUT = "\x1B[O";
var FOCUS_SETTLE_MS = 100;
var realSetTimer = (fn, ms) => {
  const handle = setTimeout(fn, ms);
  return () => clearTimeout(handle);
};
function stripFocusReports(data) {
  if (!data.includes(FOCUS_IN) && !data.includes(FOCUS_OUT))
    return;
  const rest = data.replaceAll(FOCUS_IN, "").replaceAll(FOCUS_OUT, "");
  return rest.length === 0 ? { consume: true } : { data: rest };
}

class TerminalFocus {
  #changed;
  #setTimer;
  #focused;
  #cancelSettle;
  constructor(changed, setTimer = realSetTimer) {
    this.#changed = changed;
    this.#setTimer = setTimer;
  }
  get focused() {
    return this.#focused;
  }
  input(data) {
    const lastIn = data.lastIndexOf(FOCUS_IN);
    const lastOut = data.lastIndexOf(FOCUS_OUT);
    if (lastIn < 0 && lastOut < 0)
      this.#typed(data);
    else
      this.#report(lastIn > lastOut);
  }
  decoded(event) {
    if (event.type === "focus" && typeof event.focused === "boolean")
      this.#report(event.focused);
    else if (event.type === "key" && typeof event.key?.raw === "string")
      this.#typed(event.key.raw);
  }
  stop() {
    this.#cancelSettle?.();
    this.#cancelSettle = undefined;
  }
  #typed(data) {
    if (this.#focused === undefined && !data.startsWith("\x1B"))
      this.#report(true);
  }
  #report(focused) {
    this.#cancelSettle?.();
    this.#cancelSettle = this.#setTimer(() => {
      this.#cancelSettle = undefined;
      if (this.#focused === focused)
        return;
      this.#focused = focused;
      this.#changed(focused);
    }, FOCUS_SETTLE_MS);
  }
}

// src/provider.ts
var WAIT_RANK = ["approval", "plan-review", "ask"];
var focusReportingUsed = false;
var exitHookInstalled = false;
function deepFreeze(value) {
  for (const field of Object.values(value)) {
    if (typeof field === "object" && field !== null)
      deepFreeze(field);
  }
  return Object.freeze(value);
}

class Provider {
  #bus;
  #active = false;
  #seen = new WeakSet;
  #identity;
  #status = "idle";
  #waits = new Map;
  #last = new Map;
  #lastStateKey;
  #focus = new TerminalFocus((focused) => {
    try {
      this.#publishFocus(focused);
    } catch (error) {
      trace("publishing the focus failed", error);
    }
  });
  #unlisten;
  #unlistenSource;
  #activeDriver;
  #stops = 0;
  #listening = false;
  #reporting = false;
  #noticed = new WeakSet;
  #unwatchMoves = [];
  #handlers = new Map([
    ["session_start", (_, ctx) => this.#reset(ctx)],
    ["session_switch", (_, ctx) => this.#reset(ctx)],
    ["session_branch", (_, ctx) => this.#reset(ctx)],
    [
      "session_clear",
      (_, ctx) => {
        this.#follow(ctx);
        this.#status = statusOf(ctx);
        for (const [key, wait] of this.#waits)
          if (wait.kind === "ask")
            this.#waits.delete(key);
        this.#publish();
      }
    ],
    ["agent_start", (_, ctx) => this.#busy(ctx)],
    ["turn_start", (_, ctx) => this.#busy(ctx)],
    ["before_agent_start", (_, ctx) => this.#follow(ctx)],
    ["message_start", (_, ctx) => this.#follow(ctx)],
    ["turn_end", (_, ctx) => this.#follow(ctx)],
    [
      "agent_end",
      (event, ctx) => {
        this.#follow(ctx);
        const continues = event.willContinue === true && event.awaitingAsyncWork !== true;
        this.#status = continues ? "busy" : "idle";
        if (!continues) {
          for (const [key, { endsWith }] of this.#waits) {
            const ended = endsWith === "loop" || endsWith === "run" && event.willContinue !== true;
            if (ended)
              this.#waits.delete(key);
          }
        }
        this.#publish();
        this.#renewFocusReporting();
      }
    ],
    [
      "tool_call",
      (event) => {
        if (event.toolName !== "ask")
          return;
        const endsWith = event.parentToolCallId === undefined ? "loop" : "run";
        this.#open(askKey(event), { kind: "ask", endsWith });
      }
    ],
    ["tool_result", (event) => this.#close(askKey(event))],
    ["tool_execution_end", (event) => this.#close(askKey(event))],
    ["tool_approval_requested", (event) => this.#open(approvalKey(event), approvalWait(event))],
    ["tool_approval_resolved", (event) => this.#close(approvalKey(event))],
    ["plan_review_requested", (event) => this.#open(planKey(event), PLAN_REVIEW_WAIT)],
    [
      "plan_review_resolved",
      (event, ctx) => {
        if (ctx.isIdle?.() === false)
          this.#status = "busy";
        this.#waits.delete(planKey(event));
        this.#publish();
      }
    ],
    [
      "session_shutdown",
      () => {
        this.#stopTerminal();
        for (const unwatch of this.#unwatchMoves.splice(0))
          unwatch();
        this.#noticed = new WeakSet;
      }
    ]
  ]);
  constructor(bus) {
    this.#bus = bus;
  }
  handle(type, event, ctx) {
    try {
      const run = this.#handlers.get(type);
      if (!run || typeof event !== "object" || event === null || this.#seen.has(event))
        return;
      this.#seen.add(event);
      if (type === "session_start")
        this.#active = true;
      else if (!this.#active)
        return;
      run(event, ctx);
    } catch (error) {
      trace(`handling ${type} failed`, error);
    }
  }
  current(channel) {
    return this.#last.get(channel);
  }
  #reset(ctx) {
    this.#identity = readIdentity(ctx, undefined);
    this.#status = statusOf(ctx);
    this.#waits.clear();
    const review = ctx.getPendingPlanReview?.();
    if (review)
      this.#waits.set(planKey(review), PLAN_REVIEW_WAIT);
    for (const approval of ctx.getPendingToolApprovals?.() ?? []) {
      this.#waits.set(approvalKey(approval), approvalWait(approval));
    }
    this.#publish();
    this.#watchMoves(ctx);
    this.#listen(ctx);
  }
  #watchMoves(ctx) {
    const sessions = ctx.sessionManager;
    if (this.#noticed.has(sessions))
      return;
    this.#noticed.add(sessions);
    const follow = () => {
      try {
        this.#follow(ctx);
      } catch (error) {
        trace("following a move failed", error);
      }
    };
    for (const watch of [sessions.onPersistenceNotice, sessions.onLocationChanged]) {
      if (typeof watch !== "function")
        continue;
      const unwatch = watch.call(sessions, follow);
      if (typeof unwatch === "function")
        this.#unwatchMoves.push(unwatch);
    }
  }
  #busy(ctx) {
    this.#follow(ctx);
    this.#status = "busy";
    this.#publish();
    this.#renewFocusReporting();
  }
  #follow(ctx) {
    const previous = this.#identity?.sessionId;
    if (ctx.sessionManager.getSessionId() === previous) {
      if (this.#identity)
        this.#relocate(ctx.sessionManager, this.#identity);
      return;
    }
    const header = ctx.sessionManager.getHeader?.();
    const from = header?.continuationOf ?? header?.parentSession;
    const movedFrom = previous !== undefined && from === previous ? previous : undefined;
    this.#identity = readIdentity(ctx, movedFrom);
    if (!movedFrom)
      this.#waits.clear();
    this.#publish();
    this.#republishFocus();
  }
  #relocate(sessions, identity) {
    const cwd = sessions.getCwd?.() ?? identity.cwd;
    const sessionFile = sessions.getSessionFile?.() || undefined;
    if (cwd === identity.cwd && sessionFile === identity.sessionFile)
      return;
    const { sessionFile: _, ...rest } = identity;
    this.#identity = sessionFile ? { ...rest, cwd, sessionFile } : { ...rest, cwd };
    this.#publish();
  }
  #open(key, wait) {
    this.#waits.set(key, wait);
    this.#publish();
    this.#renewFocusReporting();
  }
  #close(key) {
    if (this.#waits.delete(key))
      this.#publish();
  }
  #publish() {
    if (!this.#identity)
      return;
    const open = new Set(Array.from(this.#waits.values(), (wait) => wait.kind));
    const waitingOn = WAIT_RANK.find((kind) => open.has(kind));
    const state = { v: 1, ...this.#identity, status: this.#status };
    if (waitingOn)
      state.waitingOn = waitingOn;
    const key = JSON.stringify(state);
    if (key === this.#lastStateKey)
      return;
    this.#lastStateKey = key;
    this.#emit(SESSION_STATE_CHANNEL, { ...state, at: Date.now() });
  }
  #emit(channel, payload) {
    deepFreeze(payload);
    this.#last.set(channel, payload);
    try {
      this.#bus.emit(channel, payload);
    } catch (error) {
      trace(`a ${channel} listener failed`, error);
    }
  }
  #listen(ctx) {
    this.#stopListening();
    const onTerminalInput = ctx.ui?.onTerminalInput;
    if (!this.#identity?.terminal || typeof onTerminalInput !== "function")
      return;
    this.#unlisten = onTerminalInput.call(ctx.ui, (data) => {
      try {
        return stripFocusReports(data);
      } catch (error) {
        trace("stripping focus reports failed", error);
        return;
      }
    });
    const unlistenStdin = onTerminalData((data) => {
      this.#focus.input(data);
    });
    if (unlistenStdin)
      this.#readFrom("stdin", unlistenStdin);
    const stops = this.#stops;
    hostTerminal().then((activeDriver) => {
      if (stops !== this.#stops)
        return;
      try {
        const driver = activeDriver?.();
        const unlisten = driver?.onInput((event) => {
          try {
            this.#focus.decoded(event);
          } catch (error) {
            trace("reading a decoded input event failed", error);
          }
        });
        if (typeof unlisten === "function") {
          this.#activeDriver = activeDriver;
          this.#readFrom("omp's terminal driver", unlisten);
        } else if (!this.#listening) {
          trace("no focus source: the terminal's focus stays unknown");
        }
      } catch (error) {
        trace("listening to omp's terminal driver failed", error);
      }
    });
  }
  #readFrom(source, unlisten) {
    trace(`focus source: ${source}`);
    this.#unlistenSource?.();
    this.#unlistenSource = unlisten;
    if (this.#listening)
      return;
    this.#listening = true;
    if (!exitHookInstalled) {
      exitHookInstalled = true;
      process.once("exit", () => {
        if (focusReportingUsed)
          writeTerminal(FOCUS_REPORTING_OFF);
      });
    }
    focusReportingUsed = true;
    this.#reporting = true;
    writeTerminal(FOCUS_REPORTING_ON);
    this.#republishFocus();
  }
  #renewFocusReporting() {
    if (this.#reporting)
      writeRunningTerminal(FOCUS_REPORTING_ON, this.#activeDriver);
  }
  #stopListening() {
    this.#stops++;
    this.#unlisten?.();
    this.#unlisten = undefined;
    this.#unlistenSource?.();
    this.#unlistenSource = undefined;
    this.#activeDriver = undefined;
    this.#listening = false;
  }
  #stopTerminal() {
    this.#stopListening();
    this.#focus.stop();
    if (!this.#reporting)
      return;
    this.#reporting = false;
    writeTerminal(FOCUS_REPORTING_OFF);
  }
  #republishFocus() {
    const focused = this.#focus.focused;
    if (focused !== undefined)
      this.#publishFocus(focused);
  }
  #publishFocus(focused) {
    if (!this.#identity || !this.#listening)
      return;
    const focus = { v: 1, sessionId: this.#identity.sessionId, focused, at: Date.now() };
    this.#emit(TERMINAL_FOCUS_CHANNEL, focus);
  }
}
function statusOf(ctx) {
  return ctx.isIdle?.() === false ? "busy" : "idle";
}
function readIdentity(ctx, movedFrom) {
  const sessions = ctx.sessionManager;
  const agent = agentOf(ctx);
  const identity = {
    sessionId: sessions.getSessionId(),
    cwd: sessions.getCwd?.() ?? ctx.cwd ?? process.cwd(),
    subagent: isSubagent(ctx, agent)
  };
  const file = sessions.getSessionFile?.();
  if (file)
    identity.sessionFile = file;
  if (agent)
    identity.agent = agent;
  if (movedFrom)
    identity.movedFrom = movedFrom;
  if (!identity.subagent && hasTerminal(ctx))
    identity.terminal = terminalIdentity();
  return identity;
}
function approvalKey(event) {
  return `approval:${String(event.approvalId ?? event.toolCallId)}`;
}
function approvalWait(event) {
  return { kind: "approval", endsWith: event.approvalId === undefined ? "loop" : "close" };
}
function askKey(event) {
  return `ask:${String(event.toolCallId)}`;
}
var PLAN_REVIEW_WAIT = { kind: "plan-review", endsWith: "close" };
function planKey(event) {
  return `plan:${String(event.reviewId)}`;
}

// src/semver.ts
var SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
function parse(version) {
  const m = SEMVER.exec(version);
  if (!m)
    return;
  return {
    core: [Number(m[1]), Number(m[2]), Number(m[3])],
    pre: m[4] === undefined ? [] : m[4].split(".")
  };
}
function compareIdentifiers(a, b) {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum)
    return Number(a) - Number(b);
  if (aNum)
    return -1;
  if (bNum)
    return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}
function compareVersions(a, b) {
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb)
    return (pa ? 1 : 0) - (pb ? 1 : 0);
  for (let i = 0;i < 3; i++) {
    const d = pa.core[i] - pb.core[i];
    if (d !== 0)
      return d;
  }
  if (pa.pre.length === 0 || pb.pre.length === 0)
    return pb.pre.length - pa.pre.length;
  for (let i = 0;i < Math.min(pa.pre.length, pb.pre.length); i++) {
    const d = compareIdentifiers(pa.pre[i], pb.pre[i]);
    if (d !== 0)
      return d;
  }
  return pa.pre.length - pb.pre.length;
}

// src/registry.ts
var KEY = Symbol.for("omp-session-core");
function isRegistryV1(value) {
  return isRecord(value) && value.registry === 1 && value.buses instanceof WeakMap;
}
function registry() {
  const existing = Reflect.get(globalThis, KEY);
  if (existing !== undefined)
    return isRegistryV1(existing) ? existing : undefined;
  const made = Object.freeze({ registry: 1, buses: new WeakMap });
  Object.defineProperty(globalThis, KEY, { value: made, enumerable: false, writable: false, configurable: false });
  return made;
}
function busEntry(reg, bus) {
  let entry = reg.buses.get(bus);
  if (!entry) {
    entry = Object.seal({ candidates: [], provider: undefined });
    reg.buses.set(bus, entry);
  }
  return entry;
}
function elect(entry) {
  if (entry.provider)
    return entry.provider;
  let best;
  for (const candidate of entry.candidates) {
    if (!best || compareVersions(candidate.version, best.version) > 0)
      best = candidate;
  }
  entry.provider = best;
  trace(`elected ${best?.version} from ${entry.candidates.map((candidate) => candidate.version).join(", ")}`);
  return best;
}

// src/index.ts
var PASSED_ON_EVENTS = [
  "session_start",
  "session_switch",
  "session_branch",
  "session_clear",
  "session_tree",
  "session_compact",
  "session_shutdown",
  "before_agent_start",
  "agent_start",
  "agent_end",
  "turn_start",
  "turn_end",
  "message_start",
  "message_end",
  "tool_call",
  "tool_result",
  "tool_execution_start",
  "tool_execution_end",
  "tool_approval_requested",
  "tool_approval_resolved",
  "plan_review_requested",
  "plan_review_resolved",
  "auto_compaction_start",
  "auto_compaction_end",
  "auto_retry_start",
  "auto_retry_end",
  "mode_changed",
  "goal_updated"
];
function startSessionCore(pi) {
  try {
    const bus = pi.events;
    if (!bus || typeof bus.on !== "function" || typeof bus.emit !== "function") {
      trace("inactive: this omp has no extension event bus");
      return inertCore();
    }
    const reg = registry();
    if (!reg) {
      trace("inactive: something else holds the registry's key");
      return inertCore();
    }
    const entry = busEntry(reg, bus);
    const provider = new Provider(bus);
    const candidate = Object.freeze({
      version: VERSION,
      handle: (type, event, ctx) => provider.handle(type, event, ctx),
      current: (channel) => provider.current(channel),
      idleMs: deskIdleMs
    });
    entry.candidates.push(candidate);
    trace(entry.provider ? `joined after ${entry.provider.version} was elected` : "joined");
    for (const type of PASSED_ON_EVENTS) {
      pi.on(type, (event, ctx) => {
        try {
          const current = type === "session_start" ? elect(entry) : entry.provider;
          current?.handle(type, event, ctx);
        } catch (error) {
          trace(`passing on ${type} failed`, error);
        }
        return;
      });
    }
    return clientCore(bus, entry, candidate);
  } catch (error) {
    trace("inactive: starting failed", error);
    return inertCore();
  }
}
function subscribe(bus, channel, parse, current, listener) {
  const deliver = (value) => {
    try {
      listener(value);
    } catch (error) {
      trace(`an app's ${channel} listener failed`, error);
    }
  };
  let off;
  try {
    off = bus.on(channel, (data) => {
      const value = parse(data);
      if (value !== undefined)
        deliver(value);
    });
  } catch (error) {
    trace(`subscribing to ${channel} failed`, error);
    return () => {};
  }
  const now = current();
  if (now !== undefined)
    deliver(now);
  return () => {
    try {
      if (typeof off === "function")
        off();
    } catch (error) {
      trace(`unsubscribing from ${channel} failed`, error);
    }
  };
}
function fromProvider(entry, read, fallback) {
  try {
    const provider = entry.provider;
    return provider ? read(provider) : fallback;
  } catch (error) {
    trace("reading the provider failed", error);
    return fallback;
  }
}
function clientCore(bus, entry, candidate) {
  const state = () => fromProvider(entry, (p) => asSessionState(p.current(SESSION_STATE_CHANNEL)), undefined);
  const focus = () => fromProvider(entry, (p) => asTerminalFocus(p.current(TERMINAL_FOCUS_CHANNEL)), undefined);
  return {
    version: VERSION,
    isProvider: () => entry.provider === candidate,
    onState: (listener) => subscribe(bus, SESSION_STATE_CHANNEL, asSessionState, state, listener),
    onFocus: (listener) => subscribe(bus, TERMINAL_FOCUS_CHANNEL, asTerminalFocus, focus, listener),
    state,
    focus,
    idleMs: () => entry.provider ? fromProvider(entry, (p) => p.idleMs(), null) : deskIdleMs()
  };
}
function inertCore() {
  return {
    version: VERSION,
    isProvider: () => false,
    onState: () => () => {},
    onFocus: () => () => {},
    state: () => {
      return;
    },
    focus: () => {
      return;
    },
    idleMs: deskIdleMs
  };
}
export {
  SESSION_STATE_CHANNEL,
  TERMINAL_FOCUS_CHANNEL,
  asSessionState,
  asTerminalFocus,
  startSessionCore
};

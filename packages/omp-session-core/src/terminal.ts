/** The process's terminal, as the core reads and writes it besides omp's extension API. */

// Module objects, not named imports: the tests stand in for the terminal by patching them.
import * as fs from "node:fs";
import * as tty from "node:tty";
import { isRecord } from "./guards.js";
import type { DecodedInput } from "./terminal-focus.js";
import { trace } from "./trace.js";

/**
 * True when fd 1 no longer reaches the terminal: on Linux and macOS, omp
 * 19.4.3+ points fd 1 at its log while its TUI owns the terminal (pi-utils
 * `guardTerminalOutput`) and paints through a descriptor of its own, so a
 * `process.stdout` write lands in the log. Windows keeps fd 1 on the console.
 */
function stdoutRedirected(): boolean {
  return process.platform !== "win32" && !tty.isatty(1);
}

/** Writes the process's controlling terminal, the one omp paints. */
function writeControllingTerminal(data: string): void {
  const fd = fs.openSync("/dev/tty", fs.constants.O_WRONLY);
  try {
    fs.writeSync(fd, data);
  } finally {
    fs.closeSync(fd);
  }
}

/** Writes a control sequence to the terminal; never throws. */
export function writeTerminal(data: string): void {
  try {
    if (stdoutRedirected()) writeControllingTerminal(data);
    else process.stdout.write(data);
  } catch (error) {
    // A closed terminal reports nothing either way.
    trace("writing the terminal failed", error);
  }
}

/**
 * Writes a control sequence only while omp's TUI runs the terminal, not while
 * omp has handed it to another program. With omp's driver at hand, the write
 * takes the driver's ordered output, so it never lands inside a frame. On omp
 * without one, a TUI that let go of the terminal has paused `process.stdin`.
 */
export function writeRunningTerminal(data: string, activeDriver: ActiveTerminalDriver | undefined): void {
  if (!activeDriver) {
    if (process.stdin.readableFlowing !== false) writeTerminal(data);
    return;
  }
  const driver = activeDriver();
  if (!driver) return;
  if (typeof driver.writeRaw === "function") driver.writeRaw(data);
  else writeTerminal(data);
}

/**
 * Calls `listener` with each chunk of raw terminal input. omp before 19.4.6,
 * and omp on Linux and macOS, reads the terminal through `process.stdin`'s
 * `data` events, which reach every listener; since 19.2 it hands an
 * extension's `ctx.ui.onTerminalInput` keys and pastes only, and its input
 * decoder turns focus reports into events of its own.
 *
 * Listens only on a terminal that something already reads (omp's TUI starts
 * reading before the first `session_start`): a `data` listener on a stream
 * nobody reads would start reading it. Returns the unsubscribe, or
 * `undefined` when it does not listen. Never throws.
 */
export function onTerminalData(listener: (data: string) => void): (() => void) | undefined {
  try {
    const stdin = process.stdin;
    if (stdin.isTTY !== true || stdin.readableFlowing === null) return undefined;
    // omp 19.2+ reads Buffers; older omp set the encoding to utf8 and reads strings.
    const onData = (chunk: Buffer | string): void => {
      try {
        listener(typeof chunk === "string" ? chunk : chunk.toString("latin1"));
      } catch (error) {
        // A throw here would reach omp's input loop.
        trace("reading terminal input failed", error);
      }
    };
    stdin.on("data", onData);
    return () => {
      stdin.off("data", onData);
    };
  } catch (error) {
    trace("listening to stdin failed", error);
    return undefined;
  }
}

/** omp's terminal driver (pi-tui's `ProcessTerminalDriver`), as far as the core uses it. */
export interface HostTerminalDriver {
  /** Each input event the driver decodes, focus reports included; returns the unsubscribe. */
  onInput(listener: (event: DecodedInput) => void): unknown;
  /** Writes bytes in order with omp's frames. */
  writeRaw?(data: string): void;
}

/** The driver that runs the terminal now; `undefined` while omp has handed the terminal to another program. */
export type ActiveTerminalDriver = () => HostTerminalDriver | undefined;

const TUI_SESSION_MODULE = "@oh-my-pi/pi-tui/driver/session";
/** omp's entry when Bun runs it from its package or a checkout. */
const OMP_ENTRY = /[\\/](?:pi-)?coding-agent[\\/]src[\\/]cli\.ts$/;

/**
 * omp's own pi-tui `driver/session` module, whose `activeTerminalDriver()`
 * names the driver omp's TUI runs. Each specifier is built at run time, so an
 * app's bundler leaves the import to omp instead of bundling a copy of its own.
 */
async function importTuiSession(): Promise<unknown> {
  try {
    // A compiled omp serves its modules to extensions under this scheme.
    return await import(["omp-legacy-pi-bundled:@oh-my-pi", "pi-tui", "driver", "session"].join("/"));
  } catch {
    // Not a compiled omp.
  }
  // Bun runs omp from its package: resolved from omp's entry, the module is the copy omp loaded.
  // Anything else (an app's tests) would load a copy of its own, so it is left alone.
  const main = typeof Bun === "undefined" ? undefined : Bun.main;
  if (main === undefined || !OMP_ENTRY.test(main)) return undefined;
  return import(Bun.resolveSync(TUI_SESSION_MODULE, main));
}

/** Where the core finds omp's modules; the tests stand in for omp by patching it. */
export const host = { tuiSession: importTuiSession };

/**
 * Finds the terminal driver omp's TUI runs, or `undefined` when the core
 * cannot reach omp's drivers. omp 19.4.6+ on Windows reads the console on a
 * native thread, not through `process.stdin`, so its driver is the one place
 * that still sees the terminal's focus reports, decoded. Never rejects.
 */
export async function hostTerminal(): Promise<ActiveTerminalDriver | undefined> {
  try {
    const session = await host.tuiSession();
    if (!isRecord(session)) return undefined;
    const { activeTerminalDriver } = session;
    if (typeof activeTerminalDriver !== "function") return undefined;
    return () => {
      const driver: unknown = activeTerminalDriver();
      if (!isRecord(driver) || typeof driver.onInput !== "function") return undefined;
      return driver as unknown as HostTerminalDriver;
    };
  } catch (error) {
    trace("loading omp's pi-tui module failed", error);
    return undefined;
  }
}

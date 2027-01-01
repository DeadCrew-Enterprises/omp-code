import * as fs from "node:fs";
import { VERSION } from "./version.js";

/** Names the file every copy in the process appends its trace to; unset, nothing is written. */
const TRACE_ENV = "OMP_SESSION_CORE_DEBUG";

function describe(detail: unknown): string {
  const text = detail instanceof Error ? (detail.stack ?? String(detail)) : String(detail);
  return text.replaceAll(/\s*\r?\n\s*/g, " | ");
}

/**
 * Appends one line to the trace file: the time, the process, this copy's
 * version, and what happened. The core never throws into omp, so this is the
 * one place where a failure or a missing focus source shows. Never throws.
 */
export function trace(what: string, detail?: unknown): void {
  try {
    const file = process.env[TRACE_ENV];
    if (!file) return;
    const line = detail === undefined ? what : `${what}: ${describe(detail)}`;
    fs.appendFileSync(file, `${new Date().toISOString()} ${process.pid} core ${VERSION} ${line}\n`);
  } catch {
    // A trace that cannot be written must not break what it traces.
  }
}

import { execFile } from "node:child_process";
import { ompEnv, ompExecutable } from "./config";

/** Whether a running omp owns a session. `unknown`: omp could not tell, or could not be asked. */
export type LeaseState = "held" | "free" | "unknown";

/** What `omp session lease --json` output says about `ids` together. Throws on output that is not a lease report. */
export function readLease(stdout: string, ids: readonly string[]): LeaseState {
	const { held, unknown }: { held?: unknown; unknown?: unknown } = JSON.parse(stdout);
	if (!Array.isArray(held)) throw new Error("no held list");
	if (ids.some((id) => held.includes(id))) return "held";
	return Array.isArray(unknown) && ids.some((id) => unknown.includes(id)) ? "unknown" : "free";
}

/**
 * Whether a running omp anywhere owns any of sessions `ids`, asked without taking ownership
 * (`omp session lease`, omp 18.14.1+). Older ones cannot answer.
 */
export function leaseState(ids: readonly string[]): Promise<LeaseState> {
	if (!ids.length) return Promise.resolve("free");
	return new Promise((resolve) => {
		try {
			execFile(ompExecutable(), ["session", "lease", "--json", "--", ...ids], { timeout: 10_000, windowsHide: true, env: ompEnv() }, (err, stdout) => {
				try {
					if (err) throw err;
					resolve(readLease(stdout, ids));
				} catch {
					resolve("unknown");
				}
			});
		} catch {
			// Some spawn errors throw instead of calling back: Node refuses a .cmd or .bat file with EINVAL.
			resolve("unknown");
		}
	});
}

/**
 * Whether `omp session lease --json` output lists any of `ids` as held. Throws on output
 * that is not a lease report.
 */
export function anyHeld(stdout: string, ids: readonly string[]): boolean {
	const held = heldIds(stdout);
	return ids.some((id) => held.has(id));
}

function heldIds(stdout: string): Set<string> {
	const held: unknown = JSON.parse(stdout).held;
	if (!Array.isArray(held)) throw new Error("no held list");
	return new Set(held.filter((id): id is string => typeof id === "string"));
}

/**
 * Whether a running omp anywhere owns any of sessions `ids`, asked without taking ownership
 * (`omp session lease`, omp 18.14.1+). False when omp cannot answer, as older ones cannot.
 */
export function leaseHeld(ids: readonly string[]): Promise<boolean> {
	return leasedSessionIds(ids).then((held) => ids.some((id) => held.has(id)));
}

/** Checks a batch of sessions with one omp invocation. */
export function leasedSessionIds(ids: readonly string[]): Promise<ReadonlySet<string>> {
	if (!ids.length) return Promise.resolve(new Set());
	return leaseReport(ids).then(heldIds).catch(() => new Set<string>());
}

/**
 * Whether no running omp owns session `id`, for work that must not run beside one. Any doubt,
 * such as an omp that cannot answer, counts as owned.
 */
export async function sessionFree(id: string): Promise<boolean> {
	try {
		return certainlyFree(await leaseReport([id]), id);
	} catch {
		return false;
	}
}

/** Whether `omp session lease --json` output says for certain that nothing holds `id`. */
export function certainlyFree(stdout: string, id: string): boolean {
	const report: { held?: unknown; unknown?: unknown } = JSON.parse(stdout);
	return Array.isArray(report.held) && Array.isArray(report.unknown) && !report.held.includes(id) && !report.unknown.includes(id);
}

function leaseReport(ids: readonly string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		try {
			execFile(ompExecutable(), ["session", "lease", "--json", "--", ...ids], { timeout: 10_000, windowsHide: true, env: ompEnv() }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
		} catch (err) {
			// Node refuses a .cmd or .bat file with EINVAL instead of calling back.
			reject(err);
		}
	});
}

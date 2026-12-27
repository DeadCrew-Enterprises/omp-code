// The trim worker: an omp extension that OMP Code loads into a short-lived omp process of its own
// (`omp --mode rpc -e session-trim.js`, with an empty agent directory). It does its work while omp
// is still loading extensions and then ends the process, so that omp never starts a session or
// calls a model. Running inside omp gives it the installed version's own session code: a trimmed
// copy is accepted only if that code rebuilds the same state from it as from the original.
import * as fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { type SessionStats, TRIM_REQUEST_ENV, type TrimRequest, WORKER_PREFIX, type WorkerMessage } from "../src/trimProtocol";
import { planTrim, Refusal, scanSession, sessionStats, writeTrimmed } from "./trimCore";

type Json = Record<string, any>;

function say(message: WorkerMessage): void {
	// Synchronous: the process is killed right after the last message.
	fs.writeSync(1, `${WORKER_PREFIX}${JSON.stringify(message)}\n`);
}

async function loadOmp() {
	try {
		const [loader, context, todo, notes, mentions, schedule, exit] = await Promise.all([
			import("@oh-my-pi/pi-coding-agent/session/session-loader" as string),
			import("@oh-my-pi/pi-coding-agent/session/session-context" as string),
			import("@oh-my-pi/pi-coding-agent/tools/todo" as string),
			import("@oh-my-pi/pi-coding-agent/session/context-notes" as string),
			import("@oh-my-pi/pi-coding-agent/session/model-mentions" as string),
			import("@oh-my-pi/pi-coding-agent/session/scheduled-prompts" as string),
			import("@oh-my-pi/pi-coding-agent/session/exit-diagnostics" as string),
		]);
		return { loader, context, todo, notes, mentions, schedule, exit };
	} catch (err) {
		throw new Refusal(`This omp version cannot check a trimmed session (${err instanceof Error ? err.message : String(err)}). Update omp and try again.`);
	}
}
type Omp = Awaited<ReturnType<typeof loadOmp>>;

/** The models a session could be resumed with: each kind reads a different part of a compaction. */
const READERS: Record<string, [provider: string, api: string]> = {
	Anthropic: ["anthropic", "anthropic-messages"],
	OpenRouter: ["openrouter", "openai-completions"],
	OpenAI: ["openai", "openai-responses"],
	Codex: ["openai-codex", "openai-codex-responses"],
};
const SETTINGS = ["mode_change", "model_change", "model_preset", "thinking_level_change", "service_tier_change", "session_init", "sampling_change"];

/** What omp rebuilds from a session file when it resumes it. */
async function stateOf(omp: Omp, file: string): Promise<Json> {
	const [header, ...entries]: Json[] = await omp.loader.loadEntriesFromFile(file);
	const byId = new Map(entries.map((e) => [e.id, e]));
	const branch: Json[] = [];
	const seen = new Set<string>();
	const last = entries.at(-1);
	for (let e = last && byId.get(last.activeLeafId !== undefined ? last.activeLeafId : last.id); e && !seen.has(e.id); e = e.parentId ? byId.get(e.parentId) : undefined) {
		seen.add(e.id);
		branch.push(e);
	}
	branch.reverse();
	const contexts = Object.fromEntries(
		Object.entries(READERS).map(([name, [provider, api]]) => [
			`context (${name} model)`,
			omp.context.buildSessionContext(entries, undefined, undefined, {
				model: { provider, api, id: "any", name: "any", input: ["text", "image"], contextWindow: 200_000, maxTokens: 32_000 },
			}),
		]),
	);
	const phases = omp.todo.getLatestTodoPhasesFromEntries(branch);
	const pins = Object.fromEntries(branch.filter((e) => e.type === "credential_pin").map((e) => [e.provider, e.hash]));
	return {
		header,
		context: omp.context.buildSessionContext(entries),
		...contexts,
		"todo list": phases,
		"todo panel": omp.todo.getTodoHudVisibility(branch, phases),
		notes: omp.notes.getContextNotes(branch),
		"model mentions": omp.mentions.readModelMentions(branch),
		"scheduled prompts": omp.schedule.readScheduledPrompts(branch),
		"pending tool calls": omp.exit.collectPendingToolCalls(branch),
		"account pins": pins,
		settings: SETTINGS.map((type) => {
			const e = branch.findLast((x) => x.type === type);
			return e && { ...e, parentId: undefined, activeLeafId: undefined };
		}),
	};
}

async function trim(file: string, out: string): Promise<SessionStats> {
	const omp = await loadOmp();
	const step = (label: string, from: number, to: number) => (f: number) => say({ type: "progress", label, fraction: from + (to - from) * f });
	const session = await scanSession(file, { onProgress: step("Reading the session", 0, 0.4) });
	const plan = planTrim(session.entries);
	if (!plan) throw new Refusal("This session has no compaction every model can read. Compact it first, then trim it.");
	say({ type: "progress", label: "Writing the trimmed copy", fraction: 0.4 });
	writeTrimmed(file, out, session, plan);
	// One after the other: the original can take gigabytes to load.
	say({ type: "progress", label: "Checking the trimmed copy", fraction: 0.5 });
	const want = await stateOf(omp, file);
	say({ type: "progress", label: "Checking the trimmed copy", fraction: 0.9 });
	const got = await stateOf(omp, out);
	const differs = Object.keys(want).filter((k) => !isDeepStrictEqual(want[k], got[k]));
	if (differs.length) throw new Refusal(`omp would not rebuild the same ${differs[0]} from a trimmed copy, so the session was left as it is.`);
	return { ...sessionStats(session, plan), keptBytes: fs.statSync(out).size };
}

export default async function (): Promise<void> {
	try {
		const request: TrimRequest = JSON.parse(process.env[TRIM_REQUEST_ENV] ?? "");
		if (request.mode === "trim" && request.out) say({ type: "done", stats: await trim(request.file, request.out) });
		else {
			const session = await scanSession(request.file, { live: true, onProgress: (fraction) => say({ type: "progress", label: "Reading the session", fraction }) });
			say({ type: "done", stats: sessionStats(session, planTrim(session.entries)) });
		}
	} catch (err) {
		say({ type: "refused", reason: err instanceof Refusal ? err.message : `Trimming failed: ${err instanceof Error ? err.message : String(err)}` });
	}
	// omp refuses process.exit() while it loads extensions, and would go on starting up.
	process.kill(process.pid, "SIGKILL");
}

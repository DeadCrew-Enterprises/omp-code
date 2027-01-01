import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSessionCore } from "../src/index";
import { host } from "../src/terminal";
import { FakeSession, FakeTerminal, MAIN_AGENT } from "./fake-omp";
import { type CapturedStdin, captureStdin } from "./stdin";
import { type CapturedStdout, captureStdout } from "./stdout";

let dir: string;
let file: string;
let stdout: CapturedStdout;
let stdin: CapturedStdin;
const tuiSession = host.tuiSession;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omp-session-core-trace-"));
  file = join(dir, "trace.log");
  stdout = captureStdout();
  // omp reads the console on a native thread, and its driver is out of reach.
  stdin = captureStdin({ flowing: null });
  host.tuiSession = async () => undefined;
});
afterEach(() => {
  delete process.env.OMP_SESSION_CORE_DEBUG;
  host.tuiSession = tuiSession;
  stdin.restore();
  stdout.restore();
  rmSync(dir, { recursive: true, force: true });
});

async function runSession(): Promise<FakeSession> {
  const session = new FakeSession({ id: "s1", hasUI: true, agent: MAIN_AGENT, terminal: new FakeTerminal() });
  session.load(startSessionCore);
  await session.start();
  // The look for omp's terminal driver ends some microtasks later.
  await Bun.sleep(0);
  session.broken = true;
  await session.emit("agent_start");
  return session;
}

test("the trace file names the elected version, a missing focus source and a swallowed failure", async () => {
  process.env.OMP_SESSION_CORE_DEBUG = file;
  const session = await runSession();
  const lines = readFileSync(file, "utf8").trimEnd().split("\n");

  expect(lines).toContainEqual(expect.stringMatching(/ elected \d+\.\d+\.\d+ from \d+\.\d+\.\d+$/));
  expect(lines).toContainEqual(expect.stringContaining("no focus source"));
  expect(lines).toContainEqual(expect.stringContaining("handling agent_start failed: Error: session disposed"));
  expect(session.thrown).toEqual([]);
});

test("without the environment variable nothing is written", async () => {
  await runSession();

  expect(existsSync(file)).toBe(false);
});

test("a trace file that cannot be written never throws into omp", async () => {
  process.env.OMP_SESSION_CORE_DEBUG = join(dir, "missing", "trace.log");
  const session = await runSession();

  expect(session.thrown).toEqual([]);
});

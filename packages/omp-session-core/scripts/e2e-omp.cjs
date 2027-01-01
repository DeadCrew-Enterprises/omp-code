// Runs the core inside a real interactive omp, in a pseudoterminal, and checks what the fake omp of the
// tests cannot: that the core finds a source of focus reports in this omp version, and that focus
// survives an external editor that turns focus reporting off as it quits, as Vim does.
// Run it before a release and after an omp update. It makes no model call and takes about 30 seconds.
// Usage: node scripts/e2e-omp.cjs [path to omp]     (Node, not Bun: node-pty needs it on Windows)
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const pty = require("node-pty");

// omp's bash tool preloads a hook that wraps `fs.openSync`, and node-pty cannot open its pipes through it.
if (process.env.NODE_OPTIONS) {
  const { NODE_OPTIONS: _, ...env } = process.env;
  process.exit(spawnSync(process.execPath, process.argv.slice(1), { env, stdio: "inherit", windowsHide: true }).status ?? 1);
}

const FOCUS_IN = "\x1b[I";
const FOCUS_OUT = "\x1b[O";
const CTRL_C = "\x03";
/** omp's default key for the external editor. */
const CTRL_G = "\x07";
const windows = process.platform === "win32";

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function findOnPath(name) {
  const file = windows ? `${name}.exe` : name;
  const dir = (process.env.PATH ?? "").split(path.delimiter).find((d) => d && fs.existsSync(path.join(d, file)));
  if (!dir) throw new Error(`${file} is not on PATH`);
  return path.join(dir, file);
}

/** An extension as an app writes it. It logs what the core says, and runs a loop start on request. */
const probeSource = (core) => `
import { appendFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { startSessionCore } from ${JSON.stringify(core)};

const dir = process.env.CORE_E2E_DIR!;
const log = (entry: object) => appendFileSync(join(dir, "log.jsonl"), JSON.stringify(entry) + "\\n");

export default function (pi: any) {
  let onAgentStart: ((event: object, ctx: unknown) => void) | undefined;
  const core = startSessionCore({
    events: pi.events,
    on: (type, handler) => {
      if (type === "agent_start") onAgentStart = handler;
      pi.on(type, handler);
    },
  });
  core.onFocus((focus) => log({ focus: focus.focused }));
  pi.on("session_start", (_: unknown, ctx: unknown) => {
    log({ start: true, provider: core.isProvider(), terminal: core.state()?.terminal !== undefined });
    // A loop start without a model call: the core gets the event omp would send, with omp's own ctx.
    setInterval(() => {
      const request = join(dir, "loop");
      if (!existsSync(request)) return;
      rmSync(request);
      onAgentStart?.({ type: "agent_start" }, ctx);
      log({ loop: true });
    }, 100).unref();
  });
}
`;

/** An editor that logs what is typed into it and turns focus reporting off as it quits. */
const EDITOR_SOURCE = `
const fs = require("node:fs");
const path = require("node:path");
const dir = process.env.CORE_E2E_DIR;
const log = (entry) => fs.appendFileSync(path.join(dir, "log.jsonl"), JSON.stringify(entry) + "\\n");
process.stdin.setRawMode(true);
process.stdin.on("data", (data) => log({ typed: data.toString("latin1") }));
log({ editor: "open" });
setInterval(() => {
  if (!fs.existsSync(path.join(dir, "quit"))) return;
  process.stdout.write("\\x1b[?1004l", () => process.exit(0));
}, 100);
`;

function prepare(dir, screen) {
  fs.writeFileSync(path.join(dir, "probe.ts"), probeSource(path.resolve(__dirname, "..", "src", "index.ts")));
  // Through the shell: npm installs `bun` on Windows as a command script.
  const build = spawnSync("bun build probe.ts --target bun --outfile probe.js", { cwd: dir, shell: true, windowsHide: true });
  if (build.status !== 0) throw new Error(`bundling the probe failed: ${build.stderr}`);
  fs.writeFileSync(path.join(dir, "config.yml"), `collab:\n  autoStart: "off"\ntui:\n  screen: ${screen}\n`);
  fs.writeFileSync(path.join(dir, "editor.cjs"), EDITOR_SOURCE);
  const editor = path.join(dir, windows ? "editor.cmd" : "editor.sh");
  const run = `"${process.execPath}" "${path.join(dir, "editor.cjs")}"`;
  fs.writeFileSync(editor, windows ? `@${run}\r\n` : `#!/bin/sh\nexec ${run}\n`, { mode: 0o755 });
  return editor;
}

/** Removes omp's working directory, which Windows holds until its last process and console are gone. */
async function removeDir(dir) {
  for (let i = 0; i < 20; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      await sleep(500);
    }
  }
  console.log(`note: could not remove ${dir}`);
}

async function runScreen(omp, screen) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-session-core-e2e-"));
  const editor = prepare(dir, screen);
  const env = { ...process.env, CORE_E2E_DIR: dir, OMP_SESSION_CORE_DEBUG: path.join(dir, "trace.log"), EDITOR: editor, VISUAL: editor };
  // Bun's options would reach omp, and the rest would tie it to the terminal this script runs in.
  for (const key of Object.keys(env)) if (/^(BUN_OPTIONS|WT_SESSION|TERM_PROGRAM.*|TERN_.*)$/.test(key)) delete env[key];
  const args = ["--no-extensions", "--no-session", "--no-lsp", "--no-skills", "--config", path.join(dir, "config.yml"), "-e", path.join(dir, "probe.js")];
  // Windows' own console host swallows focus reports; the one node-pty ships passes them on.
  const term = pty.spawn(omp, args, { name: "xterm-256color", cols: 120, rows: 35, cwd: dir, env, useConptyDll: true });
  let output = "";
  let exited = false;
  term.onData((data) => {
    output += data;
  });
  term.onExit(() => {
    exited = true;
  });

  const logFile = path.join(dir, "log.jsonl");
  const entries = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
  let failures = 0;
  const check = (ok, what) => {
    if (!ok) failures++;
    console.log(`${ok ? "ok" : "FAILED"} (${screen}): ${what}`);
    return ok;
  };
  /** Runs `act`, then waits for a new log entry that `matches`; `undefined` when none comes. */
  const after = async (act, matches, ms = 5_000) => {
    const seen = entries().length;
    act();
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
      const found = entries().slice(seen).find(matches);
      if (found) return found;
    }
    return undefined;
  };
  const touch = (name) => fs.writeFileSync(path.join(dir, name), "");
  const loop = () => after(() => touch("loop"), (entry) => entry.loop);
  const reportsFocus = async (when) => {
    const out = await after(() => term.write(FOCUS_OUT), (entry) => entry.focus === false);
    const back = await after(() => term.write(FOCUS_IN), (entry) => entry.focus === true);
    check(out && back, `the core reports the focus lost and regained ${when}`);
  };
  const timesTurnedOn = () => output.split("\x1b[?1004h").length - 1;

  try {
    const start = await after(() => {}, (entry) => entry.start, 60_000);
    if (!check(start?.provider && start.terminal, "the core starts, provides, and has the terminal")) return failures;
    // Let omp's composer come up.
    await sleep(3_000);
    await reportsFocus("after the start");

    if (!check(await after(() => term.write(CTRL_G), (entry) => entry.editor === "open", 15_000), "omp opens the external editor")) return failures;
    const before = timesTurnedOn();
    await loop();
    await sleep(500);
    check(timesTurnedOn() === before, "a loop that starts while the editor is open leaves the editor's terminal alone");
    const leaked = await after(() => term.write(FOCUS_OUT), (entry) => entry.typed?.includes(FOCUS_OUT), 1_500);
    if (screen === "fullscreen") check(!leaked, "no focus report is typed into the editor");
    else console.log(`note (${screen}): focus reports ${leaked ? "are" : "are no longer"} typed into the editor; only omp can turn the mode off for it`);

    touch("quit");
    // omp takes the terminal back.
    await sleep(2_500);
    await loop();
    await sleep(500);
    await reportsFocus("after the editor, from the next loop on");
  } finally {
    if (failures > 0) {
      const trace = path.join(dir, "trace.log");
      console.log(`log:\n${entries().map((entry) => JSON.stringify(entry)).join("\n")}`);
      console.log(`trace:\n${fs.existsSync(trace) ? fs.readFileSync(trace, "utf8") : "(none)"}`);
    }
    term.write(CTRL_C);
    await sleep(300);
    term.write(CTRL_C);
    for (let i = 0; i < 150 && !exited; i++) await sleep(100);
    if (!exited) term.kill();
    await removeDir(dir);
  }
  return failures;
}

(async () => {
  const omp = process.argv[2] ?? findOnPath("omp");
  console.log(`${omp}: ${spawnSync(omp, ["--version"], { encoding: "utf8", windowsHide: true }).stdout?.trim()}`);
  let failures = 0;
  for (const screen of ["inline", "fullscreen"]) failures += await runScreen(omp, screen);
  console.log(failures === 0 ? "real-omp check passed" : `real-omp check failed: ${failures}`);
  // node-pty keeps the process alive otherwise.
  process.exit(failures === 0 ? 0 : 1);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});

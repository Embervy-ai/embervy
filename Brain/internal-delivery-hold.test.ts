import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { internalTurnBlocked, makeInitialState } from "./brain";
import { pruneOldEndedTasks, reconcileOnBoot, watcherTick, type ResidentTaskEntry } from "./resident-tasks";
import { TaskRegistry } from "./resident-tools";

const root = mkdtempSync(join(tmpdir(), "brain-internal-delivery-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function makeTask(overrides: Partial<ResidentTaskEntry> = {}): ResidentTaskEntry {
  return {
    id: "t1",
    label: "build job",
    command: "echo ok",
    cwd: root,
    pid: 999999,
    outFile: join(root, "t1.log"),
    rcFile: join(root, "t1.rc"),
    startedAt: 1000,
    exit: 0,
    endedAt: 2000,
    delivered: false,
    ...overrides,
  };
}

test("resident-tasks retries unknown-exit ended tasks (exit:null, endedAt set) without PID recycling regression", () => {
  const unknownExit = makeTask({ id: "t-null", exit: null, endedAt: 5000, delivered: false });
  // Simulate PID recycled to another live process after this task already ended.
  const tick = watcherTick([unknownExit], 9000, () => true, () => null);
  expect(tick.toAnnounce.map((t) => t.id)).toEqual(["t-null"]);
  expect(tick.tasks[0].endedAt).toBe(5000);

  const boot = reconcileOnBoot([unknownExit], 9500, () => true, () => null);
  expect(boot.toAnnounce.map((t) => t.id)).toEqual(["t-null"]);
  expect(boot.tasks[0].endedAt).toBe(5000);
});

test("pruneOldEndedTasks keeps undelivered tasks and prunes old delivered unknown-exit tasks", () => {
  const old = 1000;
  const now = old + 10 * 24 * 60 * 60 * 1000;
  const kept = pruneOldEndedTasks([
    makeTask({ id: "undelivered-old", exit: 0, endedAt: old, delivered: false }),
    makeTask({ id: "delivered-null-old", exit: null, endedAt: old, delivered: true }),
    makeTask({ id: "running", exit: null, endedAt: null, delivered: false }),
  ], now);
  expect(kept.map((t) => t.id)).toEqual(["undelivered-old", "running"]);
});

test("TaskRegistry defers delivered flag when announce returns false and confirms once via confirmDelivered", () => {
  const dir = mkdtempSync(join(root, "reg-"));
  const file = join(dir, "resident-tasks.json");
  const rcFile = join(dir, "t1.rc");
  writeFileSync(rcFile, "0\n");
  writeFileSync(file, JSON.stringify({ tasks: [makeTask({ id: "t1", rcFile, exit: null, endedAt: null, delivered: false })] }));

  let calls = 0;
  const reg = new TaskRegistry(file, () => { calls++; return false; });
  reg.load(2000);
  expect(calls).toBe(1);
  expect(reg.isDelivered("t1")).toBe(false);
  expect(JSON.parse(readFileSync(file, "utf8")).tasks[0].delivered).toBe(false);

  // Subsequent ticks keep announcing until confirmed.
  reg.tick(3000);
  expect(calls).toBe(2);
  expect(reg.isDelivered("t1")).toBe(false);

  expect(reg.confirmDelivered("t1")).toBe(true);
  expect(reg.confirmDelivered("t1")).toBe(false);
  expect(reg.isDelivered("t1")).toBe(true);
  expect(JSON.parse(readFileSync(file, "utf8")).tasks[0].delivered).toBe(true);

  reg.tick(4000);
  expect(calls).toBe(2);
});

test("internalTurnBlocked gates holds, shutdown, and agy without self-turns", () => {
  const state = makeInitialState([]);
  state.head = { name: "claude", transport: "pipe", pipeKind: "claude", model: "claude-fixture" } as any;
  expect(internalTurnBlocked(null)).toBe(true);
  expect(internalTurnBlocked(state, true)).toBe(true);
  expect(internalTurnBlocked(state, false)).toBe(false);

  state.flagAwaitHuman = true;
  expect(internalTurnBlocked(state, false)).toBe(true);
  state.flagAwaitHuman = false;
  expect(internalTurnBlocked(state, false)).toBe(false);

  const prevSelf = process.env.BRAIN_AGY_SELF_TURNS;
  delete process.env.BRAIN_AGY_SELF_TURNS;
  try {
    state.head = { name: "agy", transport: "pipe", pipeKind: "agy", model: "gemini-fixture" } as any;
    expect(internalTurnBlocked(state, false)).toBe(true);
    process.env.BRAIN_AGY_SELF_TURNS = "on";
    expect(internalTurnBlocked(state, false)).toBe(false);
  } finally {
    if (prevSelf === undefined) delete process.env.BRAIN_AGY_SELF_TURNS;
    else process.env.BRAIN_AGY_SELF_TURNS = prevSelf;
  }
});

async function waitFor(pred: () => boolean, timeoutMs = 8000, stepMs = 40): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return;
    await Bun.sleep(stepMs);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function makeFakeClaude(dir: string, logFile: string, opts: { delayHoldMs?: number; holdItemTimes?: number } = {}): string {
  const bin = join(dir, "fake-claude");
  const delayMs = opts.delayHoldMs ?? 0;
  writeFileSync(bin, `#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");
const logFile = ${JSON.stringify(logFile)};
const delayMs = ${delayMs};
const holdItemTimes = ${opts.holdItemTimes ?? 0};
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
let inited = false;
rl.on("line", (line) => {
  if (!line.trim()) return;
  let parsed;
  try { parsed = JSON.parse(line); } catch { return; }
  if (parsed?.type !== "user") return;
  if (!inited) {
    inited = true;
    out({ type: "system", subtype: "init", session_id: "fake-hold-sess", model: "claude-opus-5-5" });
  }
  const content = parsed?.message?.content;
  const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((b) => b?.text || "").join("\\n") : "";
  fs.appendFileSync(logFile, JSON.stringify({ ts: Date.now(), text }) + "\\n");
  // The log survives the pipe restart that follows a hold, so it can count.
  const itemSeen = fs.readFileSync(logFile, "utf8").split("\\n").filter((l) => l.includes("HELD_ITEM")).length;
  if (text.includes("TRIGGER_HOLD") || (text.includes("HELD_ITEM") && itemSeen <= holdItemTimes)) {
    const emitHold = () => {
      out({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        result: "API Error: 400 safety measures that flagged this message for a test topic.",
        usage: { input_tokens: 10, output_tokens: 0 },
      });
    };
    if (delayMs > 0) setTimeout(emitHold, delayMs);
    else emitHold();
    return;
  }
  out({ type: "assistant", message: { id: "m-" + Date.now(), model: "claude-opus-5-5", content: [{ type: "text", text: "ok" }] } });
  out({ type: "result", subtype: "success", is_error: false, result: "ok", usage: { input_tokens: 10, output_tokens: 5 } });
});
`);
  chmodSync(bin, 0o755);
  return bin;
}

function readPrompts(logFile: string): Array<{ ts: number; text: string }> {
  try {
    return readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

function readEvents(logsDir: string): Array<Record<string, any>> {
  return readdirSync(logsDir)
    .filter((f) => /^session-.+\.jsonl$/.test(f))
    .flatMap((f) => readFileSync(join(logsDir, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
}

test("end-to-end: tasks and escalated reminders survive flagAwaitHuman and deliver once after human message", async () => {
  const dir = mkdtempSync(join(root, "e2e-hold-"));
  const stateDir = join(dir, "state");
  const logsDir = join(dir, "logs");
  const workDir = join(dir, "work");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(logsDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const systemFile = join(dir, "system.md");
  writeFileSync(systemFile, "Fixture system prompt.");
  const promptLog = join(dir, "prompts.jsonl");
  const fakeClaude = makeFakeClaude(dir, promptLog);

  const tasksFile = join(stateDir, "resident-tasks.json");
  const remindersFile = join(stateDir, "reminders-pending.jsonl");
  const taskRc = join(workDir, "t-hold.rc");
  const taskOut = join(workDir, "t-hold.log");

  // Pre-seed a running task BEFORE spawning Brain so taskRegistry.load() adopts it.
  writeFileSync(taskOut, "job output\n");
  const childTask = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 30000)"], { stdout: "ignore", stderr: "ignore" });
  writeFileSync(tasksFile, JSON.stringify({
    tasks: [{
      id: "t-hold",
      label: "held background build",
      command: "build",
      cwd: workDir,
      pid: childTask.pid,
      outFile: taskOut,
      rcFile: taskRc,
      startedAt: Date.now() - 1000,
      exit: null,
      endedAt: null,
      delivered: false,
    }],
  }));

  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "brain.ts")], {
    cwd: dir,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: dir,
      BRAIN_NO_ENV_FILE: "1",
      BRAIN_LANG: "en",
      BRAIN_HEAD: "claude",
      BRAIN_CLAUDE_BIN: fakeClaude,
      BRAIN_FLAG_POLICY: "hold",
      BRAIN_STATE_DIR: stateDir,
      BRAIN_LOG_DIR: logsDir,
      BRAIN_BRIDGE_FILE: join(stateDir, "bridge.md"),
      BRAIN_SYSTEM: systemFile,
      BRAIN_SESSION_ARCHIVE_DIR: join(dir, "sessions"),
      BRAIN_UPLOAD_LEDGER: join(stateDir, "uploaded_sessions"),
      BRAIN_SHELL: "on",
      BRAIN_WORKSPACE_READ: workDir,
      BRAIN_IDLE_TICK_MS: "80",
      BRAIN_REMINDERS_PENDING: remindersFile,
      BRAIN_REMINDERS_ESCALATE_MIN: "0",
      BRAIN_SENSE: "off",
      BRAIN_INLET: "off",
      BRAIN_WEB_BROWSER: "off",
      BRAIN_CACHE_PING: "off",
      BRAIN_MCP_SERVERS: "",
      BRAIN_GREET_PROMPT: "",
      BRAIN_FIRST_TURN_PROMPT: "",
    },
  });

  let stdout = "";
  const drainOut = (async () => {
    const reader = proc.stdout.getReader();
    const dec = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      stdout += dec.decode(value, { stream: true });
    }
  })();

  try {
    await waitFor(() => stdout.includes("Worker runtime ready"));

    // 1. Trigger a real provider hold so Brain sets state.flagAwaitHuman = true.
    proc.stdin.write("TRIGGER_HOLD\n");
    await waitFor(() => readEvents(logsDir).some((e) => e.type === "flag_hold_notice"));

    // 2. While flagAwaitHuman is true, finish the task and drop a due reminder.
    writeFileSync(taskRc, "0\n");
    childTask.kill("SIGKILL");
    await childTask.exited;
    writeFileSync(remindersFile, JSON.stringify({
      id: 42,
      due_at: "2026-12-21T10:00:00Z",
      content: "Check held reminder",
      collected_at: new Date(Date.now() - 7200_000).toISOString(),
      delivered: false,
    }) + "\n");

    // Let several idle ticks run while held.
    await Bun.sleep(400);

    // Neither task nor reminder may be delivered or marked delivered while held.
    const promptsWhileHeld = readPrompts(promptLog);
    expect(promptsWhileHeld.some((p) => p.text.includes("held background build"))).toBe(false);
    expect(promptsWhileHeld.some((p) => p.text.includes("Check held reminder"))).toBe(false);
    const savedTasksWhileHeld = JSON.parse(readFileSync(tasksFile, "utf8")).tasks;
    expect(savedTasksWhileHeld[0].endedAt).not.toBeNull();
    expect(savedTasksWhileHeld[0].delivered).toBe(false);
    const savedReminderWhileHeld = JSON.parse(readFileSync(remindersFile, "utf8").trim());
    expect(savedReminderWhileHeld.delivered).toBe(false);

    // 3. Human sends a fresh message -> clears flagAwaitHuman; task + reminder must deliver exactly once.
    proc.stdin.write("Resume after hold\n");
    await waitFor(() => {
      const prompts = readPrompts(promptLog);
      return prompts.some((p) => p.text.includes("held background build"))
        && prompts.some((p) => p.text.includes("Check held reminder"));
    });

    // Wait a couple more ticks to prove neither is delivered twice.
    await Bun.sleep(300);
    const allPrompts = readPrompts(promptLog);
    expect(allPrompts.filter((p) => p.text.includes("held background build"))).toHaveLength(1);
    expect(allPrompts.filter((p) => p.text.includes("Check held reminder"))).toHaveLength(1);
    expect(JSON.parse(readFileSync(tasksFile, "utf8")).tasks[0].delivered).toBe(true);
    expect(JSON.parse(readFileSync(remindersFile, "utf8").trim()).delivered).toBe(true);
  } finally {
    try { childTask.kill("SIGKILL"); } catch {}
    try { proc.kill("SIGKILL"); } catch {}
    await proc.exited;
    await drainOut;
  }
}, 20_000);

test("end-to-end race: task queued during a turn that ends in a provider hold is not lost", async () => {
  const dir = mkdtempSync(join(root, "e2e-race-"));
  const stateDir = join(dir, "state");
  const logsDir = join(dir, "logs");
  const workDir = join(dir, "work");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(logsDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const systemFile = join(dir, "system.md");
  writeFileSync(systemFile, "Fixture system prompt.");
  const promptLog = join(dir, "prompts.jsonl");
  // Delay the hold response so the background task finishes and queues WHILE the turn is still in flight.
  const fakeClaude = makeFakeClaude(dir, promptLog, { delayHoldMs: 350 });

  const tasksFile = join(stateDir, "resident-tasks.json");
  const taskRc = join(workDir, "t-race.rc");
  const taskOut = join(workDir, "t-race.log");
  writeFileSync(taskOut, "race output\n");
  const childTask = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 30000)"], { stdout: "ignore", stderr: "ignore" });
  writeFileSync(tasksFile, JSON.stringify({
    tasks: [{
      id: "t-race",
      label: "raced background job",
      command: "build",
      cwd: workDir,
      pid: childTask.pid,
      outFile: taskOut,
      rcFile: taskRc,
      startedAt: Date.now() - 1000,
      exit: null,
      endedAt: null,
      delivered: false,
    }],
  }));

  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "brain.ts")], {
    cwd: dir,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: dir,
      BRAIN_NO_ENV_FILE: "1",
      BRAIN_LANG: "en",
      BRAIN_HEAD: "claude",
      BRAIN_CLAUDE_BIN: fakeClaude,
      BRAIN_FLAG_POLICY: "hold",
      BRAIN_STATE_DIR: stateDir,
      BRAIN_LOG_DIR: logsDir,
      BRAIN_BRIDGE_FILE: join(stateDir, "bridge.md"),
      BRAIN_SYSTEM: systemFile,
      BRAIN_SESSION_ARCHIVE_DIR: join(dir, "sessions"),
      BRAIN_UPLOAD_LEDGER: join(stateDir, "uploaded_sessions"),
      BRAIN_SHELL: "on",
      BRAIN_WORKSPACE_READ: workDir,
      BRAIN_IDLE_TICK_MS: "50",
      BRAIN_SENSE: "off",
      BRAIN_INLET: "off",
      BRAIN_WEB_BROWSER: "off",
      BRAIN_CACHE_PING: "off",
      BRAIN_MCP_SERVERS: "",
      BRAIN_GREET_PROMPT: "",
      BRAIN_FIRST_TURN_PROMPT: "",
    },
  });

  let stdout = "";
  const drainOut = (async () => {
    const reader = proc.stdout.getReader();
    const dec = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      stdout += dec.decode(value, { stream: true });
    }
  })();

  try {
    await waitFor(() => stdout.includes("Worker runtime ready"));

    // Start the turn that will hold in 350ms.
    proc.stdin.write("TRIGGER_HOLD\n");
    await waitFor(() => readPrompts(promptLog).some((p) => p.text.includes("TRIGGER_HOLD")));

    // Complete the background task while the held turn is still running (flagAwaitHuman is still false!).
    writeFileSync(taskRc, "0\n");
    childTask.kill("SIGKILL");
    await childTask.exited;

    // Wait for the in-flight turn to finish with a provider hold and for handleItem to drop the queued task.
    await waitFor(() => readEvents(logsDir).some((e) => e.type === "flag_hold_notice"));
    await Bun.sleep(250);

    // Even though the task queued before flagAwaitHuman flipped, it must NOT be lost or marked delivered.
    expect(readPrompts(promptLog).some((p) => p.text.includes("raced background job"))).toBe(false);
    expect(JSON.parse(readFileSync(tasksFile, "utf8")).tasks[0].delivered).toBe(false);

    // Human resumes -> task delivers exactly once.
    proc.stdin.write("Back online\n");
    await waitFor(() => readPrompts(promptLog).some((p) => p.text.includes("raced background job")));
    await Bun.sleep(250);
    expect(readPrompts(promptLog).filter((p) => p.text.includes("raced background job"))).toHaveLength(1);
    expect(JSON.parse(readFileSync(tasksFile, "utf8")).tasks[0].delivered).toBe(true);
  } finally {
    try { childTask.kill("SIGKILL"); } catch {}
    try { proc.kill("SIGKILL"); } catch {}
    await proc.exited;
    await drainOut;
  }
}, 20_000);

test("end-to-end with BRAIN_SENSE=on: escalated reminder appears once in prompt and is recorded as delivered_via brain", async () => {
  const dir = mkdtempSync(join(root, "e2e-sense-on-"));
  const stateDir = join(dir, "state");
  const logsDir = join(dir, "logs");
  const workDir = join(dir, "work");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(logsDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const systemFile = join(dir, "system.md");
  writeFileSync(systemFile, "Fixture system prompt.");
  const promptLog = join(dir, "prompts.jsonl");
  const fakeClaude = makeFakeClaude(dir, promptLog);
  const remindersFile = join(stateDir, "reminders-pending.jsonl");
  writeFileSync(remindersFile, JSON.stringify({
    id: 99,
    due_at: "2026-12-21T10:00:00Z",
    content: "UNIQUE_REMINDER_SENSE_ON",
    collected_at: new Date(Date.now() - 7200_000).toISOString(),
    delivered: false,
  }) + "\n");

  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "brain.ts")], {
    cwd: dir,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: dir,
      BRAIN_NO_ENV_FILE: "1",
      BRAIN_LANG: "en",
      BRAIN_HEAD: "claude",
      BRAIN_CLAUDE_BIN: fakeClaude,
      BRAIN_STATE_DIR: stateDir,
      BRAIN_LOG_DIR: logsDir,
      BRAIN_BRIDGE_FILE: join(stateDir, "bridge.md"),
      BRAIN_SYSTEM: systemFile,
      BRAIN_SESSION_ARCHIVE_DIR: join(dir, "sessions"),
      BRAIN_UPLOAD_LEDGER: join(stateDir, "uploaded_sessions"),
      BRAIN_SHELL: "on",
      BRAIN_WORKSPACE_READ: workDir,
      BRAIN_IDLE_TICK_MS: "60",
      BRAIN_REMINDERS_PENDING: remindersFile,
      BRAIN_REMINDERS_ESCALATE_MIN: "0",
      BRAIN_SENSE: "on",
      BRAIN_INLET: "off",
      BRAIN_WEB_BROWSER: "off",
      BRAIN_CACHE_PING: "off",
      BRAIN_MCP_SERVERS: "",
      BRAIN_GREET_PROMPT: "",
      BRAIN_FIRST_TURN_PROMPT: "",
    },
  });

  let stdout = "";
  const drainOut = (async () => {
    const reader = proc.stdout.getReader();
    const dec = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      stdout += dec.decode(value, { stream: true });
    }
  })();

  try {
    await waitFor(() => readPrompts(promptLog).some((p) => p.text.includes("UNIQUE_REMINDER_SENSE_ON")));
    await Bun.sleep(250);
    const prompts = readPrompts(promptLog).filter((p) => p.text.includes("UNIQUE_REMINDER_SENSE_ON"));
    expect(prompts).toHaveLength(1);
    // Must appear exactly once inside the single prompt (not duplicated into both sense block and escalation body).
    expect(prompts[0].text.match(/UNIQUE_REMINDER_SENSE_ON/g)?.length).toBe(1);
    const saved = JSON.parse(readFileSync(remindersFile, "utf8").trim());
    expect(saved.delivered).toBe(true);
    expect(saved.delivered_via).toBe("brain");
  } finally {
    try { proc.kill("SIGKILL"); } catch {}
    await proc.exited;
    await drainOut;
  }
}, 20_000);

test("end-to-end slow turn: repeated idle ticks while a task turn is in flight never duplicate delivery", async () => {
  const dir = mkdtempSync(join(root, "e2e-slow-dedup-"));
  const stateDir = join(dir, "state");
  const logsDir = join(dir, "logs");
  const workDir = join(dir, "work");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(logsDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const systemFile = join(dir, "system.md");
  writeFileSync(systemFile, "Fixture system prompt.");
  const promptLog = join(dir, "prompts.jsonl");
  // Slow normal reply so 6+ idle ticks fire while a user turn holds the queue busy behind the finished task.
  const bin = join(dir, "fake-claude-slow");
  writeFileSync(bin, `#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
let inited = false;
rl.on("line", (line) => {
  if (!line.trim()) return;
  let parsed; try { parsed = JSON.parse(line); } catch { return; }
  if (parsed?.type !== "user") return;
  if (!inited) { inited = true; out({ type: "system", subtype: "init", session_id: "slow-sess", model: "claude-opus-5-5" }); }
  const content = parsed?.message?.content;
  const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((b) => b?.text || "").join("\\n") : "";
  fs.appendFileSync(${JSON.stringify(promptLog)}, JSON.stringify({ ts: Date.now(), text }) + "\\n");
  const delay = text.includes("SLOW_USER") ? 350 : 10;
  setTimeout(() => {
    out({ type: "assistant", message: { id: "m-" + Date.now(), model: "claude-opus-5-5", content: [{ type: "text", text: "ok" }] } });
    out({ type: "result", subtype: "success", is_error: false, result: "ok", usage: { input_tokens: 10, output_tokens: 5 } });
  }, delay);
});
`);
  chmodSync(bin, 0o755);

  const tasksFile = join(stateDir, "resident-tasks.json");
  const taskRc = join(workDir, "t-slow.rc");
  const taskOut = join(workDir, "t-slow.log");
  writeFileSync(taskOut, "slow output\n");
  const childTask = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 30000)"], { stdout: "ignore", stderr: "ignore" });
  writeFileSync(tasksFile, JSON.stringify({
    tasks: [{
      id: "t-slow",
      label: "slow-turn dedup task",
      command: "build",
      cwd: workDir,
      pid: childTask.pid,
      outFile: taskOut,
      rcFile: taskRc,
      startedAt: Date.now() - 1000,
      exit: null,
      endedAt: null,
      delivered: false,
    }],
  }));

  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "brain.ts")], {
    cwd: dir,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: dir,
      BRAIN_NO_ENV_FILE: "1",
      BRAIN_LANG: "en",
      BRAIN_HEAD: "claude",
      BRAIN_CLAUDE_BIN: bin,
      BRAIN_STATE_DIR: stateDir,
      BRAIN_LOG_DIR: logsDir,
      BRAIN_BRIDGE_FILE: join(stateDir, "bridge.md"),
      BRAIN_SYSTEM: systemFile,
      BRAIN_SESSION_ARCHIVE_DIR: join(dir, "sessions"),
      BRAIN_UPLOAD_LEDGER: join(stateDir, "uploaded_sessions"),
      BRAIN_SHELL: "on",
      BRAIN_WORKSPACE_READ: workDir,
      BRAIN_IDLE_TICK_MS: "40",
      BRAIN_SENSE: "off",
      BRAIN_INLET: "off",
      BRAIN_WEB_BROWSER: "off",
      BRAIN_CACHE_PING: "off",
      BRAIN_MCP_SERVERS: "",
      BRAIN_GREET_PROMPT: "",
      BRAIN_FIRST_TURN_PROMPT: "",
    },
  });

  let stdout = "";
  const drainOut = (async () => {
    const reader = proc.stdout.getReader();
    const dec = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      stdout += dec.decode(value, { stream: true });
    }
  })();

  try {
    await waitFor(() => stdout.includes("Worker runtime ready"));
    proc.stdin.write("SLOW_USER\n");
    await waitFor(() => readPrompts(promptLog).some((p) => p.text.includes("SLOW_USER")));

    // Finish task while SLOW_USER is busy so 6+ ticks fire before handleItem picks up the task.
    writeFileSync(taskRc, "0\n");
    childTask.kill("SIGKILL");
    await childTask.exited;

    await waitFor(() => readPrompts(promptLog).some((p) => p.text.includes("slow-turn dedup task")));
    await Bun.sleep(250);
    expect(readPrompts(promptLog).filter((p) => p.text.includes("slow-turn dedup task"))).toHaveLength(1);
    expect(JSON.parse(readFileSync(tasksFile, "utf8")).tasks[0].delivered).toBe(true);
  } finally {
    try { childTask.kill("SIGKILL"); } catch {}
    try { proc.kill("SIGKILL"); } catch {}
    await proc.exited;
    await drainOut;
  }
}, 20_000);

// The entry's own turn is what the provider stops. It is not sent again (it may be the cause),
// but the agent learns with the next message that something was in it, without its content.
for (const [name, sense, line] of [
  ["a task", "off", "background task(s) ended: t-own."],
  ["a reminder shown in the person's message", "on", "1 due reminder(s) of yours."],
] as const) {
  test(`end-to-end own hold: ${name} is named once in the line about the held turn`, async () => {
    const dir = mkdtempSync(join(root, "e2e-own-hold-"));
    const stateDir = join(dir, "state"), logsDir = join(dir, "logs"), workDir = join(dir, "work");
    for (const d of [stateDir, logsDir, workDir]) mkdirSync(d, { recursive: true });
    const systemFile = join(dir, "system.md");
    writeFileSync(systemFile, "Fixture system prompt.");
    const promptLog = join(dir, "prompts.jsonl");
    const fakeClaude = makeFakeClaude(dir, promptLog, { holdItemTimes: 99 });
    const tasksFile = join(stateDir, "resident-tasks.json");
    const remindersFile = join(stateDir, "reminders-pending.jsonl");
    const taskRc = join(workDir, "t.rc"), taskOut = join(workDir, "t.log");
    writeFileSync(taskOut, "out\n");
    const childTask = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 30000)"], { stdout: "ignore", stderr: "ignore" });
    writeFileSync(tasksFile, JSON.stringify({ tasks: sense === "on" ? [] : [{ id: "t-own", label: "HELD_ITEM build", command: "build", cwd: workDir,
      pid: childTask.pid, outFile: taskOut, rcFile: taskRc, startedAt: Date.now() - 1000, exit: null, endedAt: null, delivered: false }] }));
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "brain.ts")], {
      cwd: dir, stdin: "pipe", stdout: "pipe", stderr: "ignore",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, BRAIN_NO_ENV_FILE: "1", BRAIN_LANG: "en", BRAIN_HEAD: "claude",
        BRAIN_CLAUDE_BIN: fakeClaude, BRAIN_FLAG_POLICY: "hold", BRAIN_STATE_DIR: stateDir, BRAIN_LOG_DIR: logsDir,
        BRAIN_BRIDGE_FILE: join(stateDir, "bridge.md"), BRAIN_SYSTEM: systemFile, BRAIN_SESSION_ARCHIVE_DIR: join(dir, "sessions"),
        BRAIN_UPLOAD_LEDGER: join(stateDir, "uploaded_sessions"), BRAIN_SHELL: "on", BRAIN_WORKSPACE_READ: workDir, BRAIN_IDLE_TICK_MS: "60",
        BRAIN_REMINDERS_PENDING: remindersFile, BRAIN_REMINDERS_ESCALATE_MIN: "600", BRAIN_SENSE: sense, BRAIN_INLET: "off",
        BRAIN_WEB_BROWSER: "off", BRAIN_CACHE_PING: "off", BRAIN_MCP_SERVERS: "", BRAIN_GREET_PROMPT: "", BRAIN_FIRST_TURN_PROMPT: "" },
    });
    let stdout = "";
    const drainOut = (async () => { for await (const chunk of proc.stdout) stdout += new TextDecoder().decode(chunk); })();
    const count = (text: string) => readPrompts(promptLog).filter((p) => p.text.includes(text)).length;
    const holdsSeen = () => readEvents(logsDir).filter((e) => e.type === "flag_hold_notice").length;
    const say = async (text: string) => {
      proc.stdin.write(`${text}\n`);
      await waitFor(() => count(text) > 0);
      await Bun.sleep(300);
      return readPrompts(promptLog).find((p) => p.text.includes(text))!.text;
    };
    try {
      await waitFor(() => stdout.includes("Worker runtime ready"));
      await say("plain first turn");
      if (sense === "on") {
        writeFileSync(remindersFile, JSON.stringify({ id: 7, due_at: "2026-12-21T10:00:00Z", content: "HELD_ITEM reminder",
          collected_at: new Date().toISOString(), delivered: false }) + "\n");
        await say("human turn one");
      } else {
        writeFileSync(taskRc, "0\n");
        childTask.kill("SIGKILL");
      }
      await waitFor(() => holdsSeen() === 1);
      expect(await say("human turn two")).toContain(line);
      expect(await say("human turn three")).not.toContain("It carried");
      expect(count("HELD_ITEM")).toBe(1);
      expect(count(line)).toBe(1);
      expect(holdsSeen()).toBe(1);
    } finally {
      try { childTask.kill("SIGKILL"); } catch {}
      try { proc.kill("SIGKILL"); } catch {}
      await proc.exited;
      await drainOut;
    }
  }, 30_000);
}

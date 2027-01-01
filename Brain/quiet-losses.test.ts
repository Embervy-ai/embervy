import { afterAll, expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalDetail } from "./brain";
import { appendDueReminders, markRemindersDelivered, readPendingReminders } from "./sense";

const root = mkdtempSync(join(tmpdir(), "brain-quiet-losses-"));
const stops: Array<() => void> = [];
afterAll(() => { for (const stop of stops) stop(); rmSync(root, { recursive: true, force: true }); });

test("a rescheduled reminder is collected again, the same one is not", () => {
  const file = join(root, "reminders.jsonl"), now = new Date("2026-12-22T08:00:00Z");
  const first = { id: 7, due_at: "2026-12-22T07:00:00.000Z", content: "call back" };
  expect(appendDueReminders(file, [first, { id: 8, due_at: first.due_at, content: "other" }], now)).toEqual([7, 8]);
  markRemindersDelivered(file, [7], "sense", now);
  appendDueReminders(file, [first], now);
  expect(readPendingReminders(file).map((row) => [row.id, row.delivered])).toEqual([[7, true], [8, false]]);
  expect(appendDueReminders(file, [{ ...first, due_at: "2026-12-22T09:00:00.000Z" }], now)).toEqual([7]);
  expect(readPendingReminders(file).map((row) => [row.id, row.due_at, row.delivered])).toEqual([
    [8, first.due_at, false], [7, "2026-12-22T09:00:00.000Z", false]]);
});

test("an approval card keeps the end of a long command and names the gap", () => {
  expect(approvalDetail({ command: "ls" })).toBe('{\n  "command": "ls"\n}');
  const card = approvalDetail({ command: `${"echo padding; ".repeat(400)}rm -rf /srv/photos` });
  expect(card).toContain("rm -rf /srv/photos");
  expect(card).toContain("characters not shown");
  expect(card.length).toBeLessThanOrEqual(2000); // the app refuses more
});

test("the watchdog leaves an open turn to Brain, but not forever", () => {
  const file = join(root, "context.json");
  const decide = (state: Record<string, unknown>) => {
    writeFileSync(file, JSON.stringify({ tokens: 910, cut_tokens: 900, warn_tokens: 800, window: 1000, pid: 1, session_id: "s", ts: new Date().toISOString(), ...state }));
    const run = Bun.spawnSync(["bash", join(import.meta.dir, "scripts/brain-watchdog.sh"), "--decide", file], {
      env: { PATH: process.env.PATH, HOME: root, EMBERVY_HOME: root, BRAIN_NO_ENV_FILE: "1", BRAIN_STATE_DIR: join(root, "wd"), BRAIN_LOG_DIR: join(root, "wd") } });
    return run.stdout.toString().split(" ")[0]!.trim();
  };
  const open = { turn_started_at: new Date().toISOString(), turn_open: true };
  expect(decide({})).toBe("cut");
  expect(decide({ ...open, turn_open: false })).toBe("cut"); // the start time outlives its turn
  expect(decide(open)).toBe("none");
  expect(decide({ ...open, tokens: 850 })).toBe("warn");
  expect(decide({ ...open, tokens: 970 })).toBe("cut"); // the provider would compact before the turn ends
  expect(decide({ ...open, ts: new Date(Date.now() - 45 * 60_000).toISOString() })).toBe("cut");
  expect(decide({ ...open, window: null, tokens: 950 })).toBe("none");
});

async function until(what: string, done: () => boolean, ms = 12_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(40)) if (done()) return;
  throw new Error(`timed out: ${what}`);
}

function house(name: string, extra: Record<string, string> = {}) {
  const dir = join(root, name);
  for (const sub of ["state", "logs", ".claude"]) mkdirSync(join(dir, sub), { recursive: true });
  writeFileSync(join(dir, "system.md"), "Fixture.");
  writeFileSync(join(dir, "inbox.jsonl"), "");
  writeFileSync(join(dir, ".claude/.credentials.json"), JSON.stringify({ claudeAiOauth: { expiresAt: Date.now() + 9e8 } }));
  const notices: string[] = [], archive = new Map<string, string>(), service = { up: true, slow: 0 };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/api/internal/broadcast") { notices.push(((await request.json()) as { text: string }).text); return Response.json({ ok: true, delivered: 1 }); }
    if (service.slow) await Bun.sleep(service.slow);
    if (path === "/list") return Response.json({ files: [...archive.keys()].map((file) => ({ name: file })) });
    if (path === "/upload") {
      if (!service.up) return new Response("down", { status: 503 });
      const file = (await request.formData()).get("file") as File;
      archive.set(file.name, await file.text());
    }
    return Response.json({ ok: true });
  } });
  stops.push(() => server.stop(true));
  const cli = join(dir, "fake-claude");
  writeFileSync(cli, `#!${process.execPath}
const fs = require("node:fs"), out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let n = 0, heard = 0, answering = null;
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  let p; try { p = JSON.parse(line); } catch { return; }
  if (p.type === "control_request") return out({ type: "control_response", response: { subtype: "success", request_id: p.request_id, response: {} } });
  if (p.type !== "user") return;
  if (!n++) out({ type: "system", subtype: "init", session_id: "s", model: "claude-opus-5-5" });
  if (fs.existsSync(${JSON.stringify(join(dir, "failing"))})) return out({ type: "result", subtype: "error_during_execution", is_error: true, result: "API Error: 529 overloaded", usage: { input_tokens: 0, output_tokens: 0 } });
  if (JSON.stringify(p.message).includes("Remember the coat")) {
    const usage = { input_tokens: 100, output_tokens: 5 }, model = "claude-opus-5-5", id = "note" + n;
    const step = (use, input, result) => {
      out({ type: "assistant", message: { id: id + use, model, content: [{ type: "tool_use", id: use, name: use, input }], usage } });
      out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: use, content: [{ type: "text", text: result }] }] } });
    };
    step("mcp__app__reply", { text: "It hangs in the hall." }, "sent");
    step("mcp__lore__write", { kind: "observation", content: "The yellow coat: it hangs in the hall." }, "Wrote event 42 (kind=observation, weight=medium, embedded=1)");
    out({ type: "assistant", message: { id: id + "b", model, content: [{ type: "text", text: "Done." }], usage } });
    return out({ type: "result", subtype: "success", is_error: false, result: "Done.", usage });
  }
  heard++;
  if (answering) return;
  const usage = { input_tokens: 100, output_tokens: 5 };
  const id = "m" + n + "-" + Date.now();
  out({ type: "assistant", message: { id, model: "claude-opus-5-5", content: [{ type: "text", text: "let me see" }], usage } });
  answering = setTimeout(() => {
    const text = "answer to " + heard;
    answering = null; heard = 0;
    out({ type: "assistant", message: { id: id + "b", model: "claude-opus-5-5", content: [{ type: "text", text }], usage } });
    out({ type: "result", subtype: "success", is_error: false, result: text, usage });
  }, fs.existsSync(${JSON.stringify(join(dir, "slow"))}) ? 2500 : 20);
});
`);
  chmodSync(cli, 0o755);
  const base = `http://127.0.0.1:${server.port}`;
  const env = {
    PATH: process.env.PATH!, LANG: "C.UTF-8", HOME: dir, EMBERVY_HOME: dir, TMPDIR: root, BRAIN_NO_ENV_FILE: "1", BRAIN_LANG: "en",
    BRAIN_HEAD: "claude", BRAIN_CLAUDE_BIN: cli, BRAIN_CLAUDE_CWD: dir, BRAIN_CLAUDE_LOGIN_CHECK: "0", BRAIN_SYSTEM: join(dir, "system.md"),
    BRAIN_STATE_DIR: join(dir, "state"), BRAIN_LOG_DIR: join(dir, "logs"), BRAIN_WATCHDOG_STATE: join(dir, "state/watchdog.json"),
    BRAIN_APP_URL: base, BRAIN_APP_TOKEN: "fixture-app-token-1", BRAIN_APP_INBOX_FILE: join(dir, "inbox.jsonl"),
    BRAIN_RAG_URL: base, BRAIN_RAG_AUTH_TOKEN: "fixture-rag-token-1", BRAIN_INLET: "false", BRAIN_CACHE_PING: "off",
    BRAIN_MCP_SERVERS: "", BRAIN_WEB_BROWSER: "off", BRAIN_USER_NAME: "Pat", BRAIN_WORKER_NAME: "Robo", BRAIN_IDLE_TICK_MS: "300",
    ...extra,
  };
  const events = (type: string) => readdirSync(join(dir, "logs")).filter((file) => /^session-.*\.jsonl$/.test(file))
    .flatMap((file) => readFileSync(join(dir, "logs", file), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)))
    .filter((event) => event.type === type).length;
  let sent = 0, lives = 0;
  return {
    dir, notices, archive, service, events,
    say: (text: string, type = "text", source?: string) => appendFileSync(join(dir, "inbox.jsonl"), `${JSON.stringify({ id: `m${++sent}`, text, ts: new Date().toISOString(), type, source })}\n`),
    /** Brain in a real terminal, the way a house runs it: a tmux server that ends with the machine. */
    async startInTmux() {
      const socket = join(dir, "tmux.sock"), pidFile = join(dir, "brain.pid"), launcher = join(dir, "launch.sh");
      const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
      writeFileSync(launcher, `cd ${quote(dir)}\nenv -i ${Object.entries(env).map(([key, value]) => `${key}=${quote(value)}`).join(" ")} ${quote(process.execPath)} ${quote(join(import.meta.dir, "brain.ts"))}\n`);
      const made = Bun.spawnSync(["tmux", "-S", socket, "new-session", "-d", "-x", "120", "-y", "40", `echo $$ > ${quote(pidFile)}; . ${quote(launcher)}`], { env: { PATH: env.PATH, HOME: dir, TERM: "xterm", LANG: "C.UTF-8" } });
      if (made.exitCode !== 0) throw new Error(made.stderr.toString());
      const server = Number(Bun.spawnSync(["tmux", "-S", socket, "display-message", "-p", "#{pid}"]).stdout.toString());
      const pane = () => Number(readFileSync(pidFile, "utf8"));
      const child = () => Number(readFileSync(`/proc/${pane()}/task/${pane()}/children`, "utf8").trim().split(/\s+/)[0]) || pane();
      let pid = 0;
      // Registered before anything can fail: a start that hangs must not leave a server behind.
      stops.push(() => { for (const find of [() => pid || child(), pane, () => server]) try { process.kill(find(), "SIGKILL"); } catch { /* gone */ } });
      lives++;
      await until(`life ${lives}`, () => events("app_inbox_listening") >= lives);
      pid = child();
      return { pid, server, alive: () => existsSync(`/proc/${pid}`) };
    },
    async start() {
      const brain = Bun.spawn([process.execPath, join(import.meta.dir, "brain.ts")], { cwd: dir, env, stdin: "pipe", stdout: "ignore", stderr: "ignore" });
      stops.push(() => brain.kill("SIGKILL"));
      lives++;
      await until(`life ${lives}`, () => events("app_inbox_listening") >= lives);
      return brain;
    },
  };
}

test("every message without an answer is named, not only the first", async () => {
  const h = house("failing-head");
  writeFileSync(join(h.dir, "failing"), "");
  const brain = await h.start();
  for (let i = 1; i <= 3; i++) {
    h.say(`question ${i}`);
    await until(`error ${i}`, () => h.events("turn_error") >= i);
  }
  await until("three notices", () => h.notices.length >= 3);
  expect(h.notices).toHaveLength(3);
  expect(h.notices[0]).toContain("Your message arrived but got no answer");
  expect(h.notices.slice(1).every((text) => text.includes("got no answer either"))).toBe(true);
  // Nobody wrote these: they must not ring through a long outage.
  h.say("Good morning round", "text", "scheduled");
  h.say('[thumbs-up] on: "Done"', "reaction");
  h.say("[gateway:silent] Look around.");
  await until("quiet errors", () => h.events("turn_error_notice_suppressed") >= 1);
  await Bun.sleep(800);
  expect(h.notices).toHaveLength(3);
  brain.kill("SIGKILL"); await brain.exited;
}, 40_000);

for (const [how, signals] of [["the machine shuts down", true], ["only the terminal goes away", false]] as const) {
  test(`the session reaches the archive under its own number when ${how}`, async () => {
    const h = house(signals ? "shutdown" : "terminal-gone");
    const brain = await h.startInTmux();
    h.say("SHUTDOWN-WORD");
    await until("turn", () => h.events("claude_pipe_turn_end") >= 1);
    h.service.slow = 1500;
    process.kill(brain.server, "SIGTERM");
    if (signals) process.kill(brain.pid, "SIGTERM");
    await until("end of the process", () => !brain.alive());
    expect(h.events("shutdown")).toBe(1);
    expect(h.events("terminal_failed")).toBe(1);
    expect(h.events("session_archived")).toBe(1);
    expect([...h.archive.keys()]).toHaveLength(1);
    expect([...h.archive.keys()][0]).not.toMatch(/\.\d+(_part\d+)?\.md$/);
    expect([...h.archive.values()][0]).toContain("SHUTDOWN-WORD");
  }, 40_000);
}

test("no error of a lost terminal ends the process, whichever comes first", async () => {
  const script = `import { openTerminal } from ${JSON.stringify(join(import.meta.dir, "terminal-loss.ts"))};
    const heard = [];
    openTerminal(process.stdin, process.stdout, process.stderr, (error) => heard.push(error));
    const eio = () => Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    for (const stream of [process.stdin, process.stdout, process.stderr]) { stream.emit("error", eio()); await Bun.sleep(20); }
    process.stderr.emit("error", Object.assign(new Error("ENOSPC: disk full"), { code: "ENOSPC" }));
    await Bun.write(process.env.RESULT, JSON.stringify(heard));
    process.exit(0);`;
  const result = join(root, "terminal-errors.json");
  const child = Bun.spawn([process.execPath, "-e", script], { env: { PATH: process.env.PATH!, HOME: root, RESULT: result }, stdin: "pipe", stdout: "ignore", stderr: "ignore" });
  expect(await child.exited).toBe(0);
  expect(JSON.parse(readFileSync(result, "utf8"))).toEqual(["EIO: i/o error", "ENOSPC: disk full"]);
}, 20_000);

test("a refused /move leaves the session whole in the archive", async () => {
  const h = house("refused-move");
  let brain = await h.start();
  h.say("PART-A first half");
  await until("first turn", () => h.events("claude_pipe_turn_end") >= 1);
  h.service.up = false;
  h.say("/move claude claude-fable-5-2[1m]");
  await until("refusal", () => h.events("move_refused") >= 1);
  h.service.up = true;
  h.say("PART-B second half");
  await until("second turn", () => h.events("claude_pipe_turn_end") >= 2);
  h.say("/respawn");
  await brain.exited;
  brain = await h.start();
  await until("upload", () => h.archive.size > 0);
  await Bun.sleep(800);
  const files = [...h.archive.values()];
  expect(files).toHaveLength(1);
  expect(files[0]).toContain("PART-A");
  expect(files[0]).toContain("PART-B");
  const local = join(h.dir, "logs/sessions");
  expect(existsSync(local) ? readdirSync(local).filter((file) => file.endsWith(".md")) : []).toHaveLength(1);
  brain.kill("SIGKILL"); await brain.exited;
}, 60_000);

test("a question that joins a turn opened by a reaction gets its answer; a reaction alone stays quiet", async () => {
  const h = house("reaction");
  writeFileSync(join(h.dir, "slow"), "");
  writeFileSync(join(h.dir, "state/reply-gateway-off.migrated"), "");
  const brain = await h.start();
  const context = () => JSON.parse(readFileSync(join(h.dir, "state/brain_context.json"), "utf8")).turn_open;
  h.say('[thumbs-up] on: "Done"', "reaction");
  await until("quiet turn", () => h.events("claude_pipe_turn_end") >= 1);
  await Bun.sleep(400);
  expect(h.notices).toEqual([]);
  h.say('[thumbs-up] on: "Done"', "reaction");
  await until("open turn on record", () => context() === true);
  h.say("When is the train?");
  await until("steered", () => h.events("pipe_steering_sent") >= 1);
  await until("answer", () => h.notices.length > 0);
  expect(h.notices.join()).toContain("answer to 2");
  await until("closed turn on record", () => context() === false);
  const before = h.notices.length, steered = h.events("pipe_steering_sent");
  h.say("Good morning round", "text", "scheduled");
  await until("scheduled turn", () => context() === true);
  h.say("And the bus?");
  await until("steered again", () => h.events("pipe_steering_sent") > steered);
  await until("scheduled turn closed", () => context() === false);
  await Bun.sleep(600);
  expect(h.notices).toHaveLength(before); // the round's own notes stay private
  brain.kill("SIGKILL"); await brain.exited;
}, 40_000);

test("a head that cannot start is not asked again on every idle tick", async () => {
  const h = house("no-program", { BRAIN_CLAUDE_BIN: join(root, "gone") });
  writeFileSync(join(h.dir, "state/reminders-pending.jsonl"), `${JSON.stringify({ id: 5, due_at: "2026-12-22T06:00:00.000Z", content: "call back", collected_at: new Date(Date.now() - 2 * 3_600_000).toISOString(), delivered: false })}\n`);
  const brain = await h.start();
  await until("one attempt", () => h.events("turn_error") >= 1);
  await Bun.sleep(3000);
  expect(h.events("turn_error")).toBe(1);
  expect(readFileSync(join(h.dir, "state/reminders-pending.jsonl"), "utf8")).toContain('"delivered":false');
  h.say("/effort high"); // a change by the person ends the pause
  await until("second attempt", () => h.events("turn_error") >= 2);
  brain.kill("SIGKILL"); await brain.exited;
}, 30_000);

test("the archive of a cut shows where the agent noted something, on a pipe head too", async () => {
  const h = house("note-marks");
  const brain = await h.start();
  h.say("Remember the coat");
  await until("answer", () => h.events("assistant") >= 1);
  h.say("Thank you");
  await until("second answer", () => h.events("assistant") >= 2);
  brain.kill("SIGTERM");
  await brain.exited;
  const text = [...h.archive.values()].join("\n");
  expect(text).toContain("It hangs in the hall.\n\n[obs42 · The yellow coat]\n");
  expect(text.match(/\[obs42/g)).toHaveLength(1);
}, 40_000);

import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPTS_DIR = import.meta.dir;
const EXTRACT_BRIDGE = join(SCRIPTS_DIR, "extract_bridge.py");
const SESSION_TO_RAG = join(SCRIPTS_DIR, "session-to-rag.sh");

const root = mkdtempSync(join(tmpdir(), "queued-command-transcript-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function jsonl(rows: unknown[]): string {
  return rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
}

function runBridge(sessionFile: string, extraEnv: Record<string, string> = {}) {
  const out = join(mkdtempSync(join(root, "bridge-")), "bridge.md");
  const proc = Bun.spawnSync(["python3", EXTRACT_BRIDGE, "--output", out], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      SESSION_FILE: sessionFile,
      EMBERVY_BRIDGE_MODE: "turns",
      USER_LABEL: "Sam",
      AGENT_LABEL: "Wren",
      EMBERVY_HOME: root,
      ...extraEnv,
    },
  });
  return { exitCode: proc.exitCode, stderr: proc.stderr.toString(), text: proc.exitCode === 0 ? readFileSync(out, "utf8") : "" };
}

function runChronicleDry(sessionFile: string, extraEnv: Record<string, string> = {}) {
  const work = mkdtempSync(join(root, "rag-"));
  const out = join(work, "archive.md");
  const proc = Bun.spawnSync(["bash", SESSION_TO_RAG, "Session_1", "1"], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: work,
      SESSION_FILE: sessionFile,
      EMBERVY_HOME: root,
      RAG_URL: "http://rag.invalid",
      USER_LABEL: "Sam",
      AGENT_LABEL: "Wren",
      DRY_RUN: "1",
      DRY_OUT: out,
      ...extraEnv,
    },
  });
  const stdout = proc.stdout.toString();
  const text = proc.exitCode === 0 ? readFileSync(out, "utf8") : stdout;
  return { exitCode: proc.exitCode, stdout, stderr: proc.stderr.toString(), text };
}

// Exact fixture shape from Claude/app/terminal-log.test.ts:109-120
const TERMINAL_FIXTURE = [
  { type: "user", timestamp: "2026-10-09T05:00:00Z", message: { role: "user", content: '<channel source="app" user="Sam">\nHello\n</channel>' } },
  { type: "user", isMeta: true, timestamp: "2026-10-09T05:00:01Z", message: { role: "user", content: "[Image: original 1170x2532]" } },
  { type: "assistant", timestamp: "2026-10-09T05:00:02Z", message: { role: "assistant", content: [
    { type: "text", text: "Looking." },
    { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/opt/house/notes.md" } },
  ] } },
  { type: "user", timestamp: "2026-10-09T05:00:03Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "line one\nline two" }] }] } },
  { type: "attachment", timestamp: "2026-10-09T05:00:04Z", attachment: { type: "queued_command", prompt: '<channel source="app" user="Sam">\nStill there?\n</channel>' } },
  { type: "user", timestamp: "2026-10-09T05:00:05Z", message: { role: "user", content: '<task-notification><task-id>x</task-id><summary>Background command "Build the package" completed (exit code 0)</summary></task-notification>' } },
  { type: "assistant", timestamp: "2026-10-09T05:00:06Z", message: { role: "assistant", content: [
    { type: "tool_use", id: "t2", name: "mcp__app__reply", input: { text: "Yes, here." } },
  ] } },
];

describe("Claude Code queued_command normalization across bridge and chronicle", () => {
  test("extract_bridge.py and session-to-rag.sh both preserve mid-turn queued_command messages from the terminal fixture", () => {
    const file = join(root, "terminal-fixture.jsonl");
    writeFileSync(file, jsonl(TERMINAL_FIXTURE));

    const bridge = runBridge(file);
    expect(bridge.exitCode).toBe(0);
    expect(bridge.text).toContain("Hello");
    expect(bridge.text).toContain("Still there?");
    expect(bridge.text).toContain('Background command "Build the package" completed (exit code 0)');
    expect(bridge.text).toContain("Yes, here.");
    expect(bridge.text.indexOf("Hello")).toBeLessThan(bridge.text.indexOf("Still there?"));
    expect(bridge.text.indexOf("Still there?")).toBeLessThan(bridge.text.indexOf("Yes, here."));

    const chronicle = runChronicleDry(file);
    expect(chronicle.exitCode).toBe(0);
    expect(chronicle.text).toContain("Hello");
    expect(chronicle.text).toContain("Still there?");
    expect(chronicle.text).toContain('Background command "Build the package" completed (exit code 0)');
    expect(chronicle.text).toContain("Yes, here.");
    expect(chronicle.text.indexOf("Hello")).toBeLessThan(chronicle.text.indexOf("Still there?"));
    expect(chronicle.text.indexOf("Still there?")).toBeLessThan(chronicle.text.indexOf("Yes, here."));
  });

  test("a meta mark inside the attachment keeps channel messages and leaves out another agent's text", () => {
    const file = join(root, "attachment-meta.jsonl");
    writeFileSync(file, jsonl([
      { type: "attachment", timestamp: "2026-10-09T05:00:04Z", attachment: { type: "queued_command", isMeta: true, origin: { kind: "channel" }, prompt: '<channel source="app" user="Sam">\nFrom the person\n</channel>' } },
      { type: "attachment", timestamp: "2026-10-09T05:00:05Z", attachment: { type: "queued_command", isMeta: true, origin: { kind: "peer" }, prompt: "Report of a helper agent" } },
      { type: "assistant", timestamp: "2026-10-09T05:00:06Z", message: { role: "assistant", content: [{ type: "tool_use", id: "r1", name: "mcp__app__reply", input: { text: "Read" } }] } },
    ]));
    for (const run of [runBridge(file), runChronicleDry(file)]) {
      expect(run.exitCode).toBe(0);
      expect(run.text).toContain("From the person");
      expect(run.text).not.toContain("Report of a helper agent");
    }
  });

  test("deduplicates queued_command when the same message also appears as a regular user entry (with or without message_id)", () => {
    const file = join(root, "dedup.jsonl");
    writeFileSync(file, jsonl([
      // Case 1: same message_id in queued_command and later flushed regular user record (even across an assistant line)
      { type: "attachment", timestamp: "2026-10-09T05:00:04Z", attachment: { type: "queued_command", prompt: '<channel source="app" user="Sam" message_id="m-100">\nPing with id\n</channel>' } },
      { type: "assistant", timestamp: "2026-10-09T05:00:05Z", message: { role: "assistant", content: [{ type: "tool_use", id: "r1", name: "mcp__app__reply", input: { text: "First reply" } }] } },
      { type: "user", timestamp: "2026-10-09T05:00:06Z", message: { role: "user", content: '<channel source="app" user="Sam" message_id="m-100">\nPing with id\n</channel>\n<channel source="app" user="Sam" message_id="m-101">\nSecond stacked message\n</channel>' } },

      // Case 2: identical text without message_id flushed right after
      { type: "attachment", timestamp: "2026-10-09T05:01:00Z", attachment: { type: "queued_command", prompt: '<channel source="app" user="Sam">\nPlain queued text\n</channel>' } },
      { type: "user", timestamp: "2026-10-09T05:01:02Z", message: { role: "user", content: '<channel source="app" user="Sam">\nPlain queued text\n</channel>' } },

      // Case 3: two genuine regular human repeats must BOTH be kept
      { type: "user", timestamp: "2026-10-09T05:02:00Z", message: { role: "user", content: '<channel source="app" user="Sam">\nRepeat me\n</channel>' } },
      { type: "assistant", timestamp: "2026-10-09T05:02:01Z", message: { role: "assistant", content: [{ type: "tool_use", id: "r2", name: "mcp__app__reply", input: { text: "Got it" } }] } },
      { type: "user", timestamp: "2026-10-09T05:02:05Z", message: { role: "user", content: '<channel source="app" user="Sam">\nRepeat me\n</channel>' } },
    ]));

    for (const out of [runBridge(file), runChronicleDry(file)]) {
      expect(out.exitCode).toBe(0);
      expect(out.text.match(/Ping with id/g)?.length ?? 0).toBe(1);
      expect(out.text.match(/Second stacked message/g)?.length ?? 0).toBe(1);
      expect(out.text.match(/Plain queued text/g)?.length ?? 0).toBe(1);
      expect(out.text.match(/Repeat me/g)?.length ?? 0).toBe(2);
    }
  });

  test("preserves room speaker attribution, attachment timestamp fallback, and existing noise/sidechain filters", () => {
    const file = join(root, "filters-and-rooms.jsonl");
    writeFileSync(file, jsonl([
      // Sidechain queued_command must be skipped
      { type: "attachment", isSidechain: true, timestamp: "2026-10-09T05:00:00Z", attachment: { type: "queued_command", prompt: '<channel source="app" user="Sam">\nSidechain secret\n</channel>' } },
      // Scheduled / automatic prompts must remain filtered
      { type: "attachment", timestamp: "2026-10-09T05:00:01Z", attachment: { type: "queued_command", prompt: '<channel source="app" kind="scheduled">\nScheduled wakeup\n</channel>' } },
      { type: "attachment", timestamp: "2026-10-09T05:00:02Z", attachment: { type: "queued_command", prompt: "[gateway:silent] Cache keep-warm" } },
      // Room speaker attribution + attachment.timestamp fallback
      { type: "attachment", attachment: { type: "queued_command", timestamp: "2026-10-09T05:03:00Z", prompt: '<channel source="app" kind="room" room="Lounge">\n[Lounge/Kim] Anyone around?\n</channel>' } },
      { type: "assistant", timestamp: "2026-10-09T05:03:05Z", message: { role: "assistant", content: [{ type: "tool_use", id: "r3", name: "mcp__app__room", input: { room: "lounge", text: "Right here." } }] } },
    ]));

    const bridge = runBridge(file, { EMBERVY_ROOM_NAME: "Lounge" });
    expect(bridge.exitCode).toBe(0);
    expect(bridge.text).not.toContain("Sidechain secret");
    expect(bridge.text).not.toContain("Scheduled wakeup");
    expect(bridge.text).not.toContain("Cache keep-warm");
    expect(bridge.text).toContain("**Kim**");
    expect(bridge.text).toContain("[Lounge/Kim] Anyone around?");
    expect(bridge.text).toContain("[Room] Right here.");

    const chronicle = runChronicleDry(file, { EMBERVY_ROOM_NAME: "Lounge" });
    expect(chronicle.exitCode).toBe(0);
    expect(chronicle.text).not.toContain("Sidechain secret");
    expect(chronicle.text).not.toContain("Scheduled wakeup");
    expect(chronicle.text).not.toContain("Cache keep-warm");
    expect(chronicle.text).toContain("**Kim**");
    expect(chronicle.text).toContain("[Lounge/Kim] Anyone around?");
  });

  test("mid-turn queued_command preserves reply-gateway whole-turn hash (prose before and after stays in export)", () => {
    const gwDir = mkdtempSync(join(root, "gw-"));
    const composed = "P1 starting check\n\nP2 finished check";
    const hash = createHash("sha256").update(composed, "utf8").digest("hex");
    writeFileSync(join(gwDir, "gateway-sent-hashes.log"), `${hash}\n`);

    const file = join(root, "gw-midturn.jsonl");
    writeFileSync(file, jsonl([
      { type: "user", timestamp: "2026-10-09T05:00:00Z", message: { role: "user", content: '<channel source="app" user="Sam">\nRun check\n</channel>' } },
      { type: "assistant", timestamp: "2026-10-09T05:00:01Z", message: { role: "assistant", content: [
        { type: "text", text: "P1 starting check" },
        { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/opt/house/a.md" } },
      ] } },
      { type: "user", timestamp: "2026-10-09T05:00:02Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } },
      { type: "attachment", timestamp: "2026-10-09T05:00:03Z", attachment: { type: "queued_command", prompt: '<channel source="app" user="Sam">\nMid-turn ping\n</channel>' } },
      { type: "assistant", timestamp: "2026-10-09T05:00:04Z", message: { role: "assistant", content: [
        { type: "text", text: "P2 finished check" },
      ] } },
    ]));

    for (const out of [runBridge(file, { EMBERVY_GATEWAY_STATE_DIR: gwDir }), runChronicleDry(file, { EMBERVY_GATEWAY_STATE_DIR: gwDir })]) {
      expect(out.exitCode).toBe(0);
      expect(out.text).toContain("P1 starting check");
      expect(out.text).toContain("Mid-turn ping");
      expect(out.text).toContain("P2 finished check");
    }
  });

  test("stacked duplicate channel block preserves adjacent task-notification and keeps legitimate repeats after assistant reply", () => {
    const gwDir = mkdtempSync(join(root, "gw-dup-"));
    const h1 = createHash("sha256").update("First turn prose", "utf8").digest("hex");
    const h2 = createHash("sha256").update("Second turn prose", "utf8").digest("hex");
    writeFileSync(join(gwDir, "gateway-sent-hashes.log"), `${h1}\n${h2}\n`);

    const file = join(root, "edge-cases.jsonl");
    writeFileSync(file, jsonl([
      // Stacked duplicate channel block + adjacent task-notification: task must NOT be dropped
      { type: "attachment", timestamp: "2026-10-09T05:00:00Z", attachment: { type: "queued_command", prompt: '<channel source="app" user="Sam" message_id="m-dup">\nCheck build\n</channel>' } },
      { type: "user", timestamp: "2026-10-09T05:00:02Z", message: { role: "user", content: '<channel source="app" user="Sam" message_id="m-dup">\nCheck build\n</channel>\n<task-notification><task-id>b1</task-id><summary>Build done</summary></task-notification>' } },

      // Suppressed regular duplicate still preserves the turn boundary for separate gateway hashes
      { type: "user", timestamp: "2026-10-09T05:01:00Z", message: { role: "user", content: '<channel source="app" user="Sam" message_id="m-a">\nStart\n</channel>' } },
      { type: "attachment", timestamp: "2026-10-09T05:01:01Z", attachment: { type: "queued_command", prompt: '<channel source="app" user="Sam" message_id="m-b">\nFollow up\n</channel>' } },
      { type: "assistant", timestamp: "2026-10-09T05:01:02Z", message: { role: "assistant", content: [{ type: "text", text: "First turn prose" }] } },
      { type: "user", timestamp: "2026-10-09T05:01:03Z", message: { role: "user", content: '<channel source="app" user="Sam" message_id="m-b">\nFollow up\n</channel>' } },
      { type: "assistant", timestamp: "2026-10-09T05:01:04Z", message: { role: "assistant", content: [{ type: "text", text: "Second turn prose" }] } },

      // Genuine repeat of "yes" 60s later across an assistant reply must NOT be dropped
      { type: "user", timestamp: "2026-10-09T05:05:00Z", message: { role: "user", content: '<channel source="app" user="Sam">\nQuestion?\n</channel>' } },
      { type: "attachment", timestamp: "2026-10-09T05:05:10Z", attachment: { type: "queued_command", prompt: '<channel source="app" user="Sam">\nyes\n</channel>' } },
      { type: "assistant", timestamp: "2026-10-09T05:05:12Z", message: { role: "assistant", content: [{ type: "tool_use", id: "r9", name: "mcp__app__reply", input: { text: "Next question?" } }] } },
      { type: "user", timestamp: "2026-10-09T05:06:10Z", message: { role: "user", content: '<channel source="app" user="Sam">\nyes\n</channel>' } },
    ]));

    for (const out of [runBridge(file, { EMBERVY_GATEWAY_STATE_DIR: gwDir }), runChronicleDry(file, { EMBERVY_GATEWAY_STATE_DIR: gwDir })]) {
      expect(out.exitCode).toBe(0);
      expect(out.text.match(/Check build/g)?.length ?? 0).toBe(1);
      expect(out.text).toContain("Build done");
      expect(out.text.match(/Follow up/g)?.length ?? 0).toBe(1);
      expect(out.text).toContain("First turn prose");
      expect(out.text).toContain("Second turn prose");
      expect(out.text.match(/\byes\b/g)?.length ?? 0).toBe(2);
    }
  });

  test("distinct message_ids with identical short text within 15s are both kept", () => {
    const file = join(root, "distinct-ids-short-text.jsonl");
    writeFileSync(file, jsonl([
      // Probe 1: queued ok (m-1), assistant, then new ok (m-2) 8s later
      { type: "user", timestamp: "2026-10-09T06:00:00Z", message: { role: "user", content: '<channel source="app" user="Sam" message_id="m-0">\nStart\n</channel>' } },
      { type: "attachment", timestamp: "2026-10-09T06:00:02Z", attachment: { type: "queued_command", prompt: '<channel source="app" user="Sam" message_id="m-1">\nok\n</channel>' } },
      { type: "assistant", timestamp: "2026-10-09T06:00:04Z", message: { role: "assistant", content: [{ type: "tool_use", id: "r1", name: "mcp__app__reply", input: { text: "Sure" } }] } },
      { type: "user", timestamp: "2026-10-09T06:00:10Z", message: { role: "user", content: '<channel source="app" user="Sam" message_id="m-2">\nok\n</channel>' } },

      // Probe 2: queued thanks (m-10), flushed m-10 (suppressed), assistant, then new thanks (m-11) 6s later
      { type: "attachment", timestamp: "2026-10-09T06:01:00Z", attachment: { type: "queued_command", prompt: '<channel source="app" user="Sam" message_id="m-10">\nthanks\n</channel>' } },
      { type: "user", timestamp: "2026-10-09T06:01:01Z", message: { role: "user", content: '<channel source="app" user="Sam" message_id="m-10">\nthanks\n</channel>' } },
      { type: "assistant", timestamp: "2026-10-09T06:01:02Z", message: { role: "assistant", content: [{ type: "tool_use", id: "r2", name: "mcp__app__reply", input: { text: "Welcome" } }] } },
      { type: "user", timestamp: "2026-10-09T06:01:06Z", message: { role: "user", content: '<channel source="app" user="Sam" message_id="m-11">\nthanks\n</channel>' } },
    ]));

    for (const out of [runBridge(file), runChronicleDry(file)]) {
      expect(out.exitCode).toBe(0);
      expect(out.text.match(/\bok\b/g)?.length ?? 0).toBe(2);
      expect(out.text.match(/\bthanks\b/g)?.length ?? 0).toBe(2);
    }
  });
});

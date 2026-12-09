import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
test("Claude archive retains the key field mark but drops tool output", () => {
  const root = mkdtempSync(join(tmpdir(), "key-field-chronicle-"));
  const mark = "[Key field · abcdef123456]", value = "CANARY-tool-output-only-5821";
  const session = join(root, "session.jsonl"), out = join(root, "archive.md");
  try {
    writeFileSync(session, [
      { type: "user", message: { role: "user", content: `Here is the key.\n\n${mark}` } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "read-key", name: "Bash", input: { command: "bun shared/scripts/key-field.ts read abcdef123456" } }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "read-key", content: value }] } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "reply", name: "mcp__app__reply", input: { text: `Here is the value.\n\n${mark}` } }] } },
    ].map(row => JSON.stringify(row)).join("\n"));
    const run = Bun.spawnSync(["bash", join(import.meta.dir, "session-to-rag.sh"), "Session_1", "1"], {
      env: { PATH: process.env.PATH!, HOME: root, EMBERVY_HOME: root, SESSION_FILE: session, RAG_URL: "http://rag.invalid", DRY_RUN: "1", DRY_OUT: out }, stdout: "pipe", stderr: "pipe",
    });
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    const archive = readFileSync(out, "utf8");
    expect(archive).toContain(`Here is the key.\n\n${mark}`);
    expect(archive).toContain(`Here is the value.\n\n${mark}`);
    expect(archive).not.toContain(value);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

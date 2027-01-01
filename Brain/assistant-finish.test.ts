import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A caller that waits for a verdict must see whether the answer was finished or cut off.
for (const finish of ["stop", "length", undefined]) test(`an API answer is logged with its finish reason: ${finish ?? "none given"}`, () => {
  const dir = mkdtempSync(join(tmpdir(), "assistant-finish-"));
  try {
    writeFileSync(join(dir, "system.md"), "You are a test assistant.");
    const script = `
      import { makeInitialState, runTurn } from ${JSON.stringify(join(import.meta.dir, "brain.ts"))};
      const state = makeInitialState([]);
      state.wakeLoaded = true;
      state.head = { name: "api", transport: "api", model: "fixture", contextWindow: 100000, endpoint: "https://fixture.invalid/v1", apiKey: "", pipeEnv: {}, unavailable: null };
      globalThis.fetch = async () => Response.json({ model: "fixture", choices: [{ message: { role: "assistant", content: "PASS" }, finish_reason: ${JSON.stringify(finish)} }] });
      await runTurn(state, "Judge this", false);
    `;
    const run = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], { cwd: dir, env: {
      HOME: dir, PATH: process.env.PATH!, BRAIN_NO_ENV_FILE: "1", BRAIN_STERILE: "1", BRAIN_SYSTEM: join(dir, "system.md"),
      BRAIN_STATE_DIR: dir, BRAIN_LOG_DIR: dir, BRAIN_HEAD: "api", BRAIN_ENDPOINT: "https://fixture.invalid/v1", BRAIN_LIVE_VIEW: "off",
    } });
    expect(run.stderr.toString()).toBe("");
    const rows = readdirSync(dir).filter(f => f.endsWith(".jsonl")).flatMap(f => readFileSync(join(dir, f), "utf8").trim().split("\n")).filter(Boolean).map(l => JSON.parse(l));
    const logged = rows.find(r => r.type === "assistant");
    expect(logged.finish_reason).toBe(finish ?? null);
    expect(rows.find(r => r.role === "assistant").speech_id).toBe(logged.speech_id);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

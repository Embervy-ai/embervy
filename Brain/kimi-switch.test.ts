import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Runs one command in its own process, so that the house state of this checkout stays untouched. */
function command(line: string, from: { model: string; contextWindow: number }, env: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), "kimi-switch-"));
  try {
    mkdirSync(join(home, "state"));
    writeFileSync(join(home, "brain.env"), "");
    const run = Bun.spawnSync([process.execPath, "--no-env-file", "-e", `
      const { handleCommand } = await import(${JSON.stringify(join(import.meta.dir, "brain.ts"))});
      const { resolveHeadChoice } = await import(${JSON.stringify(join(import.meta.dir, "heads.ts"))});
      const sent = [];
      const state = { effort: null, tools: [], mcpClients: new Map(), liveSegmentNames: [],
        head: resolveHeadChoice("kimi", process.env, { ...${JSON.stringify(from)}, transport: "pipe" }),
        pipe: { isAlive: () => true, isBusy: () => false, stop: async () => {}, setModel: async model => { sent.push(model); return { ok: true, model }; } } };
      const answer = await handleCommand(state, ${JSON.stringify(line)}, "terminal");
      console.log("RESULT " + JSON.stringify({ text: answer.text, model: state.head.model, window: state.head.contextWindow, helper: state.head.pipeEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL, sent }));
      process.exit(0);
    `], {
      cwd: home, stdout: "pipe", stderr: "pipe", timeout: 20_000,
      env: { PATH: process.env.PATH!, HOME: home, BRAIN_STATE_DIR: join(home, "state"), BRAIN_LOG_DIR: join(home, "logs"),
        BRAIN_ENV_FILE: join(home, "brain.env"), BRAIN_HEAD: "kimi", KIMI_CODE_KEY: "not-a-real-key", BRAIN_KIMI_BASE: "http://127.0.0.1:9", ...env },
    });
    const result = /^RESULT (.*)$/m.exec(run.stdout.toString())?.[1];
    if (!result) throw new Error(run.stderr.toString() || run.stdout.toString());
    return { ...JSON.parse(result), saved: JSON.parse(readFileSync(join(home, "state/brain-head.json"), "utf8")) };
  } finally { rmSync(home, { recursive: true, force: true }); }
}

const pro = { model: "k3.1-pro", contextWindow: 1_048_576 };

test.each(["/model kimi-for-coding", "/head kimi kimi-for-coding"])("%s switches to the successor, running and saved", (line) => {
  const result = command(line, pro);
  expect(result).toMatchObject({ model: "k3.2-flash", window: 1_048_576, helper: "k3.2-flash", sent: ["k3.2-flash"], saved: { head: "kimi", model: "k3.2-flash", window: 1_048_576 } });
});

test.each(["/model k3", "/head kimi k3"])("%s brings the smaller window of that model", (line) => {
  const result = command(line, pro);
  expect(result).toMatchObject({ model: "k3", window: 262_144, saved: { model: "k3", window: 262_144 } });
  expect(result.sent).toEqual([]); // A running CLI keeps its window, so the pipe starts anew.
});

test("the million that an earlier installer wrote does not reach a smaller model", () => {
  expect(command("/model k3", pro, { BRAIN_KIMI_CONTEXT: "1048576" })).toMatchObject({ model: "k3", window: 262_144 });
});

test("/head kimi takes the configured model together with its window", () => {
  expect(command("/head kimi", { model: "k3.2-flash", contextWindow: 1_048_576 }, { BRAIN_KIMI_MODEL: "k3" })).toMatchObject({ model: "k3", window: 262_144 });
});

test("a window set by the owner holds for every Kimi model", () => {
  expect(command("/model k3.2-flash", { model: "k3.1-pro", contextWindow: 262_144 }, { BRAIN_KIMI_CONTEXT: "262144" }))
    .toMatchObject({ model: "k3.2-flash", window: 262_144 });
});

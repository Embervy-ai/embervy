import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalMatch, loadApprovalRules } from "./approval-rules";
import { effortLevelsFor, headChoices, requestEffort, resolveHead, validateTargetEffort } from "./heads";

function turnAtLimit(closing: string, hops = "3") {
  const dir = mkdtempSync(join(tmpdir(), "hop-limit-"));
  try {
    writeFileSync(join(dir, "system.md"), "You are a test assistant.");
    const script = `
      import { makeInitialState, runTurn } from ${JSON.stringify(join(import.meta.dir, "brain.ts"))};
      const state = makeInitialState([{ type: "function", function: { name: "pins", description: "", parameters: { type: "object", properties: {} } } }]);
      state.wakeLoaded = true;
      state.head = { name: "api", transport: "api", model: "fixture", contextWindow: 100000, endpoint: "https://fixture.invalid/v1", apiKey: "", pipeEnv: {}, unavailable: null };
      const seen = [];
      globalThis.fetch = async (url, options) => {
        const body = JSON.parse(options.body);
        const last = body.messages.at(-1);
        seen.push({ choice: body.tool_choice, tools: body.tools?.length ?? 0, last });
        if (String(last.content).startsWith("[system] This turn has used")) return ${closing};
        return Response.json({ model: "fixture", choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "c" + seen.length, type: "function", function: { name: "pins", arguments: "{}" } }] } }] });
      };
      const answer = await runTurn(state, "Build something", false);
      console.log("RESULT" + JSON.stringify({ answer, seen, last: state.history.at(-1), users: state.history.filter(m => m.role === "user").length }));
    `;
    const run = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], { cwd: dir, env: {
      HOME: dir, PATH: process.env.PATH!, BRAIN_NO_ENV_FILE: "1", BRAIN_STERILE: "1", BRAIN_SYSTEM: join(dir, "system.md"),
      BRAIN_STATE_DIR: dir, BRAIN_LOG_DIR: dir, BRAIN_HEAD: "api", BRAIN_ENDPOINT: "https://fixture.invalid/v1", BRAIN_LIVE_VIEW: "off", BRAIN_MAX_TOOL_HOPS: hops,
    } });
    const line = run.stdout.toString().split("\n").find(l => l.startsWith("RESULT"));
    if (!line) throw new Error(run.stderr.toString() || run.stdout.toString());
    const events = readdirSync(dir).filter(f => f.endsWith(".jsonl")).map(f => readFileSync(join(dir, f), "utf8")).join("\n");
    return { ...JSON.parse(line.slice(6)), events };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("at the request limit the agent says itself where it stands", () => {
  const r = turnAtLimit(`Response.json({ model: "fixture", choices: [{ message: { role: "assistant", content: "Half of it is done; the rest follows." } }] })`);
  expect(r.answer).toBe("Half of it is done; the rest follows.");
  expect(r.last).toMatchObject({ role: "assistant", content: "Half of it is done; the rest follows." });
  expect(r.seen.map((s: any) => s.choice)).toEqual(["auto", "auto", "auto", "none"]);
  expect(r.seen.at(-1).last.content).toContain("used its 3 model requests");
  // The request to sum up is not part of the conversation.
  expect(r.users).toBe(1);
  expect(r.events).toContain("tool_hop_limit");
  expect(r.events).toContain('"finish_reason":"tool_limit"');
});

test("a failed closing request leaves the note in the history only", () => {
  const r = turnAtLimit(`new Response("no", { status: 400 })`);
  expect(r.last.content).toStartWith("(Tool-call limit reached after 3 model requests.");
  expect(r.events).toContain("tool_hop_limit_closing_failed");
});

test("an unreadable limit falls back instead of allowing no request at all", () => {
  const r = turnAtLimit(`Response.json({ choices: [{ message: { role: "assistant", content: "Done." } }] })`, "<maximum-tool-hops>");
  expect(r.seen.length).toBe(101);
}, 30_000);

test("an own endpoint offers exactly the effort values its owner named", () => {
  const env = { BRAIN_ENDPOINT: "http://127.0.0.1:8000/v1/chat/completions", BRAIN_MODEL: "local", BRAIN_API_EFFORTS: "low, medium high,none,value!,High" };
  const head = resolveHead("api", env);
  expect(head.effortLevels).toEqual(["low", "medium", "high"]);
  expect(effortLevelsFor(head)).toEqual({ supported: true, levels: ["low", "medium", "high"] });
  expect(requestEffort(head, "high")).toBe("high");
  expect(requestEffort(head, "xhigh")).toBeUndefined();
  expect(validateTargetEffort(head, "high")).toEqual({ ok: true, level: "high" });
  expect(validateTargetEffort(head, "max").ok).toBe(false);
  expect(headChoices(env, {}).find(h => h.name === "api")!.models[0]).toMatchObject({ supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] });

  const plain = resolveHead("api", { ...env, BRAIN_API_EFFORTS: undefined });
  expect(plain.effortLevels).toBeUndefined();
  expect(effortLevelsFor(plain)).toEqual({ supported: false, levels: [] });
  expect(requestEffort(plain, "high")).toBeUndefined();
});

test("ending the own session asks first, reading the script does not", () => {
  const rules = loadApprovalRules();
  const asks = (command: string) => Boolean(approvalMatch(rules, "app", "bash", { command }));
  for (const command of ["bash /opt/embervy/Brain/scripts/brain-cutoff.sh", "cd /opt/embervy && Brain/scripts/brain-cutoff.sh", "setsid \"$EMBERVY_HOME/Claude/scripts/cutoff.sh\"", "./cutoff.sh", "  Brain/scripts/brain-cutoff.sh", "WAIT=1 Brain/scripts/brain-cutoff.sh", "REASON=\"a short rest\" Brain/scripts/brain-cutoff.sh", "REASON=\"a\\\"b c\" ./cutoff.sh", "REASON=a\\ b ./cutoff.sh", "systemd-run --on-active=90 /opt/embervy/Brain/scripts/brain-cutoff.sh", "/usr/bin/systemd-run --user --on-active=90 /opt/embervy/Brain/scripts/brain-cutoff.sh", "nohup /usr/bin/timeout 60 ./cutoff.sh", "systemd-run --user --unit cut-1 \\\n  --on-active=90 \"/opt/embervy/Brain/scripts/brain-cutoff.sh\"", "timeout 60 ./cutoff.sh", "nice -n 10 Brain/scripts/brain-cutoff.sh", "sudo -u root ./cutoff.sh", "timeout -s KILL 60 ./cutoff.sh", "echo /opt/embervy/Brain/scripts/brain-cutoff.sh | at now + 2 minutes", "systemd-run --user " + "--setenv=EMBERVY_HOME=/opt/embervy ".repeat(30) + "/opt/embervy/Brain/scripts/brain-cutoff.sh"]) expect({ command, asks: asks(command) }).toEqual({ command, asks: true });
  for (const command of ["cat Brain/scripts/brain-cutoff.sh", "grep -n log Brain/scripts/brain-cutoff.sh", "tail Brain/logs/brain-cutoff.log", "bash -n Brain/scripts/brain-cutoff.sh", "systemd-run --on-active=90 /usr/bin/true; cat Brain/scripts/brain-cutoff.sh", "systemctl status embervy-brain; ls Brain/scripts/brain-cutoff.sh", "sudo cat ./cutoff.sh", "sudo /usr/bin/cat ./cutoff.sh", "timeout 5 bash -n ./cutoff.sh"]) expect({ command, asks: asks(command) }).toEqual({ command, asks: false });
  // Neither an open quote nor a very long command may keep the rule busy: twice the length, not four times the work.
  for (const text of ['a=" ', "systemd-run \\\n ", "sudo a/", "timeout ", "cutoff.s", "x/", "A=1;", '"systemd-run ']) {
    const started = performance.now();
    asks(text.repeat(Math.ceil(20_000 / text.length)) + " echo cutoff.sh;");
    expect({ text, slow: performance.now() - started > 1_500 }).toEqual({ text, slow: false });
  }
});

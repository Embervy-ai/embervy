import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adapterToken } from "../scripts/local-service-auth";
import { resolveHead } from "../../Brain/heads";
import { adapterUnitArgs, gptAdapterStartPlan } from "../../Brain/move";

for (const configured of [false, true]) test(`adapter local authorization, configured=${configured}`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "adapter-auth-"));
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port; probe.stop(true);
  const token = adapterToken();
  writeFileSync(join(dir, "brain.env"), `GPT_ADAPTER_TOKEN=${token}\n`, { mode: 0o600 });
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "chatgpt-oauth-adapter.ts")], {
    cwd: dir, env: { PATH: process.env.PATH!, HOME: dir, ADAPTER_PORT: String(port), ...(configured ? { GPT_ADAPTER_ENV_FILE: join(dir, "brain.env") } : {}) }, stdout: "pipe", stderr: "pipe",
  });
  const output = new Response(proc.stdout).text(), errors = new Response(proc.stderr).text();
  const origin = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let i = 0; i < 100; i++) {
      try { ready = (await fetch(origin + "/health")).ok; } catch {}
      if (ready) break;
      await Bun.sleep(20);
    }
    expect(ready).toBe(true);
    const health = await fetch(origin + "/health").then(r => r.json());
    if (configured) expect(health).toEqual({ ok: true });
    else expect(health.backend).toBe("chatgpt-oauth");
    for (const secret of [undefined, "wrong", token]) {
      const response = await fetch(origin + "/v1/messages/count_tokens", { method: "POST", headers: { "content-type": "application/json", ...(secret ? { Authorization: `Bearer ${secret}` } : {}) }, body: JSON.stringify({ messages: [] }) });
      expect(response.status).toBe(configured && secret !== token ? 401 : 200);
      expect(await response.text()).not.toContain(token);
    }
    if (configured) {
      const response = await fetch(origin + "/health", { headers: { Authorization: `Bearer ${token}` } });
      expect((await response.json()).backend).toBe("chatgpt-oauth");
      expect((await fetch(origin + "/unknown")).status).toBe(401);
    }
  } finally {
    proc.kill(); await proc.exited;
    const logs = await output + await errors;
    expect(logs).not.toContain(token);
    expect(logs.split("unprotected against local users").length - 1).toBe(configured ? 0 : 1);
    rmSync(dir, { recursive: true, force: true });
  }
}, 10000);

test("Brain real head resolution supplies the key but unit arguments carry only its environment path", () => {
  const token = adapterToken();
  const env = { GPT_ADAPTER_TOKEN: token, BRAIN_GPT_CACHE_KEY: "house", GPT_ADAPTER_PORT: "3042", BRAIN_GPT_ADAPTER: "/opt/house/shared/tools/chatgpt-oauth-adapter.ts" };
  for (const transport of ["api", "pipe"] as const) {
    const head = resolveHead("gpt", env, transport);
    expect(head.apiKey).toBe(token);
    if (transport === "pipe") expect(head.pipeEnv.ANTHROPIC_AUTH_TOKEN).toBe(token);
    const plan = gptAdapterStartPlan(head, env, { home: "/home/house", brainHome: "/opt/house/Brain", logDir: "/opt/house/logs" });
    expect(plan.env.GPT_ADAPTER_ENV_FILE).toBe("/opt/house/Brain/brain.env");
    expect(JSON.stringify(adapterUnitArgs(plan, "/home/house"))).not.toContain(token);
  }
  for (const file of ["../../Brain/brain.ts", "../../Claude/app/server.ts", "./embervy-doctor.ts", "../../Brain/scripts/brain-loop.sh"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    expect(source).toContain("GPT_ADAPTER_TOKEN");
    expect(source).toContain("/health");
  }
});

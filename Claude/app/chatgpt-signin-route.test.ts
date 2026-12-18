// The ChatGPT sign-in from the Brain menu, end to end through the real server:
// OpenAI's token endpoint and the subscription backend are stood in for by a
// preloaded fetch, everything else (session, routes, files) is the real thing.
// It walks the part of the route that only a successful sign-in reaches.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PASSWORD = "chatgpt-route-password-not-real";
import { startTestApp } from "./test-app-start";

const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const ID_TOKEN = `${b64url({ alg: "none" })}.${b64url({ "https://api.openai.com/auth": { chatgpt_account_id: "acc-route-test" } })}.sig`;

function preload(dir: string, seen: string): string {
  const file = join(dir, "fake-openai.ts");
  writeFileSync(file, `
const real = globalThis.fetch;
let polls = 0;
const fs = require("node:fs");
const gate = ${JSON.stringify(join(dir, "gate"))};
// Deliberately ignore cancellation while blocked, like a late provider response.
async function pause(step: string, signal: AbortSignal) {
  if (!fs.existsSync(gate) || fs.readFileSync(gate, "utf8") !== step) return;
  fs.writeFileSync(gate + ".ready", step);
  while (fs.existsSync(gate)) await Bun.sleep(5);
  if (signal.aborted) fs.writeFileSync(gate + ".aborted", step);
}
globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(typeof input === "string" ? input : input.url);
  if (url === "https://auth.openai.com/api/accounts/deviceauth/usercode") {
    polls = 0;
    return Response.json({ device_auth_id: "private-id", user_code: "TEST-CODE", interval: "2" });
  }
  if (url === "https://auth.openai.com/api/accounts/deviceauth/token") {
    const body = JSON.parse(init.body);
    if (body.device_auth_id !== "private-id" || body.user_code !== "TEST-CODE") return new Response(null, { status: 400 });
    if (++polls === 1) return new Response(null, { status: 403 });
    if (polls > 2) throw new Error("duplicate poll");
    await pause("poll", init.signal);
    await Bun.sleep(100);
    return Response.json({ authorization_code: "device-code", code_verifier: "private-verifier", code_challenge: "challenge" });
  }
  if (url === "https://auth.openai.com/oauth/token") {
    require("node:fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ type: init?.headers?.["Content-Type"], body: String(init?.body) }));
    return Response.json({ access_token: "at-test", refresh_token: "rt-test", id_token: ${JSON.stringify(ID_TOKEN)} });
  }
  if (url === "https://chatgpt.com/backend-api/codex/responses") {
    await pause("probe", init.signal);
    return new Response('data: {"type":"response.completed"}\\n\\n', { headers: { "content-type": "text/event-stream" } });
  }
  return real(input, init);
}) as typeof fetch;
`);
  return file;
}

test("device sign-in checks the route, serializes polling and installs credentials once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "device-route-"));
  const envFile = join(dir, "brain.env"), seen = join(dir, "request.json");
  const state = join(dir, "state"), home = join(dir, "home");
  mkdirSync(home);
  const settings = `BRAIN_STATE_DIR=${state}\nCHATGPT_AUTH_FILE=~/.codex/auth.json\n`;
  writeFileSync(envFile, `${settings}CHATGPT_ROUTE=official\n`);
  const { base, proc, password } = await startTestApp({
    cmd: ["bun", `--preload=${preload(dir, seen)}`, join(import.meta.dir, "server.ts")], cwd: dir,
    env: { PATH: process.env.PATH!, HOME: dir, EMBERVY_HOME: home, EMBERVY_HARNESS: "brain", BRAIN_ENV_FILE: envFile,
      EMBERVY_APP_HOST: "127.0.0.1", EMBERVY_APP_DATA_DIR: join(dir, "data"), EMBERVY_TERMINAL_PANEL: "0",
      EMBERVY_TMUX_SESSION: "device-route-test-no-session", APP_SESSION_SECRET: "device-route-session-secret",
      INTERNAL_API_TOKEN: "agent-bearer-for-tests" }, stdout: "ignore", stderr: "ignore",
  });
  try {
    const login = await fetch(`${base}/api/auth`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password }) });
    expect(login.status).toBe(200);
    const cookie = (login.headers.get("set-cookie") || "").split(";")[0]!;
    const post = (step: string, attemptId?: string) => fetch(`${base}/api/brain/chatgpt-signin/device/${step}`, {
      method: "POST", headers: { cookie, origin: base, "content-type": "application/json" }, body: JSON.stringify({ attemptId }),
    });
    const startId = async () => {
      const res = await post("start");
      expect(res.status).toBe(200);
      return (await res.json() as { attemptId: string }).attemptId;
    };
    const rejected = await post("start");
    expect(rejected.status).toBe(400);
    expect(await rejected.text()).toContain("use the sign-in link instead");
    writeFileSync(envFile, `BRAIN_STATE_DIR=${state}\nCHATGPT_ROUTE=codex\n`);
    expect((await post("poll")).status).toBe(409);
    const gate = join(dir, "gate");
    for (const step of ["poll", "probe"]) {
      const id = await startId();
      expect(await (await post("poll", id)).json()).toEqual({ ok: true, status: "pending" });
      writeFileSync(gate, step);
      const pending = post("poll", id);
      for (let n = 0; n < 400 && !existsSync(gate + ".ready"); n++) await Bun.sleep(5);
      expect(readFileSync(gate + ".ready", "utf8")).toBe(step);
      expect((await post("cancel", id)).status).toBe(200);
      rmSync(gate);
      expect((await pending).status).toBe(409);
      expect(readFileSync(gate + ".aborted", "utf8")).toBe(step);
      expect(existsSync(join(state, "chatgpt-auth.json"))).toBe(false);
      expect(readFileSync(envFile, "utf8")).not.toContain("BRAIN_GPT_CACHE_KEY");
      rmSync(gate + ".ready");
      rmSync(gate + ".aborted");
      rmSync(seen, { force: true });
    }
    writeFileSync(envFile, `${settings}CHATGPT_ROUTE=codex\n`);
    const previous = await startId();
    const start = await post("start");
    expect(start.headers.get("cache-control")).toBe("no-store");
    const data = await start.json() as { expiresInSec: number; attemptId: string };
    const { attemptId } = data;
    expect(attemptId).toBeTruthy();
    expect(attemptId).not.toBe(previous);
    expect(data).toEqual({ ok: true, attemptId, userCode: "TEST-CODE", verificationUrl: "https://auth.openai.com/codex/device", intervalSec: 2, expiresInSec: data.expiresInSec });
    expect(data.expiresInSec).toBeGreaterThan(895);
    expect(data.expiresInSec).toBeLessThanOrEqual(900);
    for (const id of [undefined, previous]) {
      const stale = await post("poll", id);
      expect(stale.status).toBe(409);
      expect(await stale.text()).toContain("Device sign-in attempt was cancelled or replaced. Request a new code.");
    }
    expect((await post("cancel", previous)).status).toBe(200);
    expect(await (await post("poll", attemptId)).json()).toEqual({ ok: true, status: "pending" });
    expect(existsSync(seen)).toBe(false);
    const results = await Promise.all([post("poll", attemptId), post("poll", attemptId)].map(async pending => {
      const res = await pending;
      expect(res.status).toBe(200);
      return await res.json() as { status: string; ok: boolean; detail?: string };
    }));
    expect(results.map(r => r.status).sort()).toEqual(["ok", "pending"]);
    expect(results.every(r => r.ok)).toBe(true);
    expect(results.find(r => r.status === "ok")?.detail).toContain("subscription answers");
    expect(JSON.stringify(results)).not.toContain("at-test");
    expect((await post("poll", attemptId)).status).toBe(409);
    const params = new URLSearchParams(JSON.parse(readFileSync(seen, "utf8")).body);
    expect(params.get("redirect_uri")).toBe("https://auth.openai.com/deviceauth/callback");
    expect(params.get("code_verifier")).toBe("private-verifier");
    const auth = join(dir, ".codex", "auth.json");
    expect(statSync(auth).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(auth, "utf8")).tokens.account_id).toBe("acc-route-test");
    expect(readFileSync(envFile, "utf8").match(/^BRAIN_GPT_CACHE_KEY=/gm)).toHaveLength(1);
  } finally { proc.kill(); await proc.exited; rmSync(dir, { recursive: true, force: true }); }
}, 20_000);

test("a successful ChatGPT sign-in saves the tokens and prepares the ChatGPT head in brain.env", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chatgpt-route-"));
  const home = join(dir, "home");
  const state = join(dir, "state");
  const envFile = join(dir, "brain.env");
  const seen = join(dir, "token-request.json");
  mkdirSync(home, { recursive: true });
  writeFileSync(envFile, `BRAIN_STATE_DIR=${state}\n`);
  const { base, proc, password: PASSWORD } = await startTestApp({
    cmd: ["bun", `--preload=${preload(dir, seen)}`, join(import.meta.dir, "server.ts")],
    cwd: dir,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: dir,
      EMBERVY_HOME: home,
      EMBERVY_HARNESS: "brain",
      BRAIN_ENV_FILE: envFile,
      EMBERVY_APP_HOST: "127.0.0.1",
      EMBERVY_APP_DATA_DIR: join(dir, "data"),
      EMBERVY_TERMINAL_PANEL: "0",
      EMBERVY_TMUX_SESSION: "chatgpt-route-test-no-such-session",
      APP_SESSION_SECRET: "chatgpt-route-session-secret",
      INTERNAL_API_TOKEN: "agent-bearer-for-tests",
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  try {
    const login = await fetch(`${base}/api/auth`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: PASSWORD }) });
    expect(login.status).toBe(200);
    const cookie = (login.headers.get("set-cookie") || "").split(";")[0]!;

    const start = await fetch(`${base}/api/brain/chatgpt-signin/start`, { method: "POST", headers: { cookie } });
    expect(start.status).toBe(200);
    const url = new URL(((await start.json()) as { url: string }).url);
    expect(url.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:1455/auth/callback");

    const pasted = `http://127.0.0.1:1455/auth/callback?code=ac_route_test&scope=openid&state=${url.searchParams.get("state")}`;
    const done = await fetch(`${base}/api/brain/chatgpt-signin/code`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ pasted }) });
    const body = (await done.json()) as { ok?: boolean; error?: string };
    expect([done.status, body.error]).toEqual([200, undefined]);

    const request = JSON.parse(readFileSync(seen, "utf8"));
    expect(request.type).toBe("application/x-www-form-urlencoded");
    expect(new URLSearchParams(request.body).get("redirect_uri")).toBe("http://127.0.0.1:1455/auth/callback");

    const authFile = join(state, "chatgpt-auth.json");
    expect(existsSync(authFile)).toBe(true);
    expect(statSync(authFile).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(authFile, "utf8")).tokens.account_id).toBe("acc-route-test");

    const env = readFileSync(envFile, "utf8");
    expect(env).toMatch(/^BRAIN_GPT_CACHE_KEY=embervy-[0-9a-f]{24}$/m);
    expect(env).toContain(`BRAIN_GPT_ADAPTER=${home}/shared/tools/chatgpt-oauth-adapter.ts`);
    expect(env).toContain(`CHATGPT_AUTH_FILE=${authFile}`);
  } finally {
    proc.kill();
    await proc.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

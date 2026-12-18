// Real app routes, session cookies and settings files with only the CLI runner replaced.
// This suite needs the full app dependencies; it never downloads a CLI or contacts Google.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestApp } from "./test-app-start";
import { AGY_HEAD_ENV_KEYS } from "../../shared/scripts/agy-signin";
import { parseEnv } from "../../shared/scripts/env-file";

const CODE = "4/route-test-authorization-code";
const CALLBACK = `https://antigravity.google/oauth-callback?code=${encodeURIComponent(CODE)}&state=test`;
const URL = "https://accounts.google.com/o/oauth2/auth?client_id=test&state=test";

function preload(dir: string, bin: string, token: string): string {
  const file = join(dir, "fake-agy.ts");
  writeFileSync(file, `
import { localRunner } from ${JSON.stringify(join(import.meta.dir, "../../shared/scripts/claude-signin.ts"))};
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
let installed = false, signedIn = false, waiting = false;
localRunner.userServices = false;
let pasted = false, loaded = false;
localRunner.run = async (cmd, opts) => {
  const text = cmd.join(" ");
  if (text.includes(${JSON.stringify(CALLBACK)}) || text.includes("4/throw-secret-test")) throw new Error("Unexpected argument");
  if (text.includes("curl -fsSL")) { installed = true; return { code: 0, out: "" }; }
  if (text.includes('test -x "$p"')) return { code: installed ? 0 : 1, out: installed ? ${JSON.stringify(bin)} : "" };
  if (text.includes("sha256sum")) return { code: 0, out: signedIn ? "new-stamp" : "missing" };
  if (text.includes("test -s")) return { code: signedIn ? 0 : 1, out: "" };
  if (cmd.includes("new-session")) { waiting = true; return { code: 0, out: "" }; }
  if (cmd.includes("capture-pane")) return { code: 0, out: waiting ? ${JSON.stringify(URL)} : "Waiting" };
  if (cmd.includes("load-buffer")) {
    if (opts?.stdin === "4/throw-secret-test") throw new Error("runner exception " + opts.stdin);
    loaded = cmd.at(-1) === "-" && opts?.stdin === ${JSON.stringify(CALLBACK)};
    if (!loaded) return { code: 1, out: "Rejected" };
  }
  if (cmd.includes("paste-buffer")) pasted = loaded && cmd.includes("-d");
  if (cmd.includes("delete-buffer")) loaded = false;
  if (cmd.includes("send-keys") && cmd.includes("Enter")) {
    if (!pasted || loaded) return { code: 1, out: "Missing input or cleanup" };
    signedIn = true; waiting = false;
    mkdirSync(dirname(${JSON.stringify(token)}), { recursive: true });
    writeFileSync(${JSON.stringify(token)}, "fake-oauth-token-private", { mode: 0o600 });
  }
  return { code: 0, out: "" };
};
`);
  return file;
}

for (const brain of [true, false]) test(`Gemini routes require a human session and enforce the house mode (brain=${brain})`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-route-auth-"));
  let app: Awaited<ReturnType<typeof startTestApp>> | undefined;
  try {
    app = await startTestApp({ cwd: dir, env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, EMBERVY_HOME: dir,
      EMBERVY_HARNESS: brain ? "brain" : "claude", EMBERVY_APP_DATA_DIR: join(dir, "data"),
      BRAIN_ENV_FILE: join(dir, "brain.env"), EMBERVY_TERMINAL_PANEL: "0",
      APP_SESSION_SECRET: "agy-route-auth-session", INTERNAL_API_TOKEN: "agent-test-token",
    } });
    for (const action of ["start", "code"]) {
      const url = `${app.base}/api/brain/agy-signin/${action}`;
      expect((await fetch(url, { method: "POST" })).status).toBe(401);
      expect((await fetch(url, { method: "POST", headers: { authorization: "Bearer agent-test-token" } })).status).toBe(401);
      expect((await fetch(url, { method: "POST", headers: { cookie: app.cookie, origin: "https://other.invalid" } })).status).toBe(403);
      if (!brain) {
        const response = await fetch(url, { method: "POST", headers: { cookie: app.cookie, origin: app.base } });
        expect(response.status).toBe(404);
        expect(response.headers.get("cache-control")).toBe("no-store");
      }
    }
    if (brain) {
      for (const code of ["-not-a-code", "x".repeat(2049), "4/test-code\n", null]) {
        const response = await fetch(`${app.base}/api/brain/agy-signin/code`, {
          method: "POST", headers: { cookie: app.cookie, "content-type": "application/json" }, body: JSON.stringify({ code }),
        });
        expect(response.status).toBe(400);
        expect(response.headers.get("cache-control")).toBe("no-store");
      }
    }
  } finally {
    if (app) { app.proc.kill(); await app.proc.exited; }
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

test("Gemini login installs, accepts a callback, prepares missing settings, and never returns secrets", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-route-"));
  const home = join(dir, "house"), state = join(dir, "state"), envFile = join(dir, "brain.env");
  const bin = join(dir, ".local/bin/agy");
  const token = join(dir, ".custom-gemini", "custom-data", "antigravity-oauth-token");
  mkdirSync(home, { recursive: true });
  // No final newline: appending defaults must not corrupt the last existing setting.
  writeFileSync(envFile, `BRAIN_STATE_DIR=${state}\nBRAIN_AGY_GEMINI_DIR=.custom-gemini\nBRAIN_AGY_APP_DATA_DIR=custom-data\nBRAIN_AGY_HOUSE_TOOLS=off`);
  let app: Awaited<ReturnType<typeof startTestApp>> | undefined;
  let logs: Promise<string> | undefined;
  try {
    app = await startTestApp({
      cmd: [process.execPath, `--preload=${preload(dir, bin, token)}`, join(import.meta.dir, "server.ts")], cwd: dir,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, EMBERVY_HOME: home,
        EMBERVY_HARNESS: "brain", BRAIN_ENV_FILE: envFile, EMBERVY_APP_DATA_DIR: join(dir, "data"),
        EMBERVY_TERMINAL_PANEL: "0", EMBERVY_TMUX_SESSION: "agy-route-no-session",
        APP_SESSION_SECRET: "agy-route-session-secret", INTERNAL_API_TOKEN: "agent-test-token" },
      stderr: "pipe",
    });
    logs = new Response(app.proc.stderr as ReadableStream).text();
    const post = (action: string, code?: string) => fetch(`${app!.base}/api/brain/agy-signin/${action}`, {
      method: "POST", headers: { cookie: app!.cookie, origin: app!.base, "content-type": "application/json" },
      body: JSON.stringify(code === undefined ? {} : { code }),
    });
    const start = await post("start");
    expect(start.status).toBe(200);
    expect(start.headers.get("cache-control")).toBe("no-store");
    expect(await start.json()).toEqual({ ok: true, url: URL });
    expect(parseEnv(readFileSync(envFile, "utf8")).BRAIN_AGY_BIN).toBeUndefined();

    const failed = await post("code", "4/throw-secret-test");
    expect(failed.status).toBe(400);
    expect(await failed.text()).not.toContain("4/throw-secret-test");
    expect((await post("start")).status).toBe(200);
    const done = await post("code", ` ${CALLBACK} `);
    expect(done.status).toBe(200);
    expect(done.headers.get("cache-control")).toBe("no-store");
    expect(await done.json()).toEqual({ ok: true });

    const text = readFileSync(envFile, "utf8"), env = parseEnv(text);
    for (const key of AGY_HEAD_ENV_KEYS) expect(env[key]).toBeDefined();
    expect(env.BRAIN_AGY_BIN).toBe(bin);
    expect(env.BRAIN_AGY_CWD).toBe(home);
    expect(env.BRAIN_AGY_RELAY_DIR).toBe(join(state, "agy-relay"));
    expect(env.BRAIN_AGY_RELAY_RUNTIME).toBe(process.execPath);
    expect(env.BRAIN_AGY_GEMINI_DIR).toBe(".custom-gemini");
    expect(env.BRAIN_AGY_APP_DATA_DIR).toBe("custom-data");
    expect(env.BRAIN_AGY_HOUSE_TOOLS).toBe("off");
    expect(env.BRAIN_AGY_LOGIN_CHECK).toBe("1");
    for (const secret of [CODE, CALLBACK, "fake-oauth-token-private"]) expect(text).not.toContain(secret);

    const again = await post("start");
    expect(await again.json()).toEqual({ ok: true, already: true });
    expect(readFileSync(envFile, "utf8")).toBe(text);
    // Already-signed-in setup also repairs missing defaults without a new login.
    writeFileSync(envFile, `BRAIN_STATE_DIR=${state}\nBRAIN_AGY_GEMINI_DIR=.custom-gemini\nBRAIN_AGY_APP_DATA_DIR=custom-data\n`);
    expect(await (await post("start")).json()).toEqual({ ok: true, already: true });
    expect(parseEnv(readFileSync(envFile, "utf8")).BRAIN_AGY_BIN).toBe(bin);
  } finally {
    if (app) { app.proc.kill(); await app.proc.exited; }
    const captured = logs ? await logs : "";
    rmSync(dir, { recursive: true, force: true });
    for (const secret of [CODE, CALLBACK, "fake-oauth-token-private", "4/throw-secret-test"]) expect(captured).not.toContain(secret);
  }
}, 20_000);


test("Gemini sign-in start failure returns HTTP 424 with JSON error body instead of 502", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-route-fail-"));
  const file = join(dir, "fake-fail.ts");
  writeFileSync(file, `
import { localRunner } from ${JSON.stringify(join(import.meta.dir, "../../shared/scripts/claude-signin.ts"))};
localRunner.userServices = false;
localRunner.run = async () => ({ code: 1, out: "failed" });
`);
  let app: Awaited<ReturnType<typeof startTestApp>> | undefined;
  try {
    app = await startTestApp({
      cmd: [process.execPath, `--preload=${file}`, join(import.meta.dir, "server.ts")], cwd: dir,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, EMBERVY_HOME: dir,
        EMBERVY_HARNESS: "brain", EMBERVY_APP_DATA_DIR: join(dir, "data"),
        BRAIN_ENV_FILE: join(dir, "brain.env"), EMBERVY_TERMINAL_PANEL: "0",
        EMBERVY_TMUX_SESSION: "agy-route-fail-no-session",
        APP_SESSION_SECRET: "agy-route-fail-session", INTERNAL_API_TOKEN: "agent-fail-token",
      },
    });
    const res = await fetch(`${app.base}/api/brain/agy-signin/start`, {
      method: "POST",
      headers: { cookie: app.cookie, origin: app.base },
    });
    expect(res.status).toBe(424);
    const body = await res.json() as { error?: string };
    expect(body.error).toContain("Antigravity CLI");
  } finally {
    if (app) { app.proc.kill(); await app.proc.exited; }
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

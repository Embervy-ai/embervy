import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync, cpSync, mkdirSync, symlinkSync, existsSync, utimesSync } from "node:fs";
import { startTestApp } from "./test-app-start";
import { tmpdir } from "node:os";
import { join } from "node:path";
let root: string, data: string, base: string, cookie: string, server: ReturnType<typeof Bun.spawn>;
const post = (body: object) => fetch(base + "/api/message", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "key-field-server-")); data = join(root, "data");
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = probe.port; probe.stop(true); base = `http://127.0.0.1:${port}`;
  server = Bun.spawn([process.execPath, join(import.meta.dir, "server.ts")], { cwd: root,
    env: { PATH: process.env.PATH!, HOME: root, EMBERVY_HOME: root, EMBERVY_APP_DATA_DIR: data,
      EMBERVY_APP_HOST: "127.0.0.1", EMBERVY_APP_PORT: String(port), APP_PASSWORD: "fixture-password",
      APP_SESSION_SECRET: "fixture-session-secret", EMBERVY_INPUT_GUARD: "0", EMBERVY_TERMINAL_PANEL: "0" },
    stdout: Bun.file(join(root, "stdout")), stderr: Bun.file(join(root, "stderr")),
  });
  let up = false;
  for (let i = 0; i < 100 && !up; i++) { try { up = (await fetch(base + "/health")).ok; } catch {} if (!up) await Bun.sleep(50); }
  expect(up).toBe(true);
  const login = await fetch(base + "/api/auth", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "fixture-password" }) });
  expect(login.status).toBe(200); cookie = login.headers.get("set-cookie")!.split(";")[0];
}, 15000);
afterAll(async () => { if (server) { server.kill(); await server.exited; } if (root) rmSync(root, { recursive: true, force: true }); });
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)]);
}
test("HTTP acceptance, replay and private retrieval leave exactly one stored canary", async () => {
  const value = "CANARY-key-field-server-8675309", text = "Here is the API key.";
  const body = { text, key_field: value, client_id: "key-field-replay-1234" };
  const first = await post(body); expect(first.status).toBe(200);
  const result = await first.json(); expect(result.ok).toBe(true); expect(result.blocked).toBeUndefined();
  expect(result.text).toMatch(/^Here is the API key\.\n\n\[Key field · [a-f0-9]{12}\]$/);
  const id = result.text.match(/[a-f0-9]{12}/)[0];
  expect(await (await post(body)).json()).toEqual(result);
  expect(readFileSync(join(data, "inbox.jsonl"), "utf8")).toContain(result.text.replaceAll("\n", "\\n"));
  expect(files(data).filter(file => readFileSync(file, "utf8").includes(value))).toEqual([join(data, "key-field", id)]);
  for (const log of ["stdout", "stderr"]) expect(readFileSync(join(root, log), "utf8")).not.toContain(value);
  const path = `/api/key-field/${id}`;
  expect((await fetch(base + path)).status).toBe(401);
  const got = await fetch(base + path, { headers: { cookie } });
  expect(got.headers.get("cache-control")).toBe("private, no-store"); expect(await got.json()).toEqual({ ok: true, value });
  const missing = await fetch(base + "/api/key-field/000000000000", { headers: { cookie } });
  expect(missing.status).toBe(404); expect(missing.headers.get("cache-control")).toBe("private, no-store");
});
test("key-only messages work; commands, empty and oversized values write nothing", async () => {
  const result = await (await post({ key_field: "CANARY-key-only" })).json();
  expect(result.text).toMatch(/^\[Key field · [a-f0-9]{12}\]$/);
  const before = files(data).map(file => [file, readFileSync(file, "utf8")]);
  for (const [body, status] of [[{ text: "/status", key_field: "CANARY-command" }, 400], [{ key_field: "" }, 400], [{ key_field: {} }, 400], [{ key_field: "x".repeat(16385) }, 413]] as const) {
    expect((await post(body)).status).toBe(status);
  }
  expect(files(data).map(file => [file, readFileSync(file, "utf8")])).toEqual(before);
});
test("expired values are refused over HTTP without another write", async () => {
  const result = await (await post({ key_field: "CANARY-expired-http" })).json();
  const id = result.text.match(/[a-f0-9]{12}/)[0];
  const past = new Date(Date.now() - 8 * 86400000);
  utimesSync(join(data, "key-field", id), past, past);
  const response = await fetch(base + `/api/key-field/${id}`, { headers: { cookie } });
  expect(response.status).toBe(404);
  expect(await response.text()).not.toContain("CANARY-expired-http");
});

for (const override of [undefined, "relative-data"]) test(`real server and CLI share storage: ${override || "no data override"}`, async () => {
  const home = mkdtempSync(join(tmpdir(), "key-field-layout-"));
  let child: Awaited<ReturnType<typeof startTestApp>> | undefined;
  try {
    // Copy code into an ordinary house layout so the default directory is isolated.
    // Dependencies may be linked; the resolver itself must belong to this house.
    mkdirSync(join(home, "Claude"), { recursive: true });
    cpSync(import.meta.dir, join(home, "Claude/app"), { recursive: true,
      filter: path => !/(?:^|\/)(?:node_modules|data|\.test-results)(?:\/|$)/.test(path) });
    mkdirSync(join(home, "shared"));
    cpSync(join(import.meta.dir, "../../shared/scripts"), join(home, "shared/scripts"), { recursive: true });
    for (const entry of readdirSync(join(import.meta.dir, "../../shared"))) {
      if (entry !== "scripts") symlinkSync(join(import.meta.dir, "../../shared", entry), join(home, "shared", entry));
    }
    symlinkSync(join(import.meta.dir, "../../Brain"), join(home, "Brain"));
    for (const [source, target] of [[join(import.meta.dir, "node_modules"), join(home, "Claude/app/node_modules")], [join(import.meta.dir, "../../node_modules"), join(home, "node_modules")]]) {
      if (existsSync(source)) symlinkSync(source, target);
    }
    const env = { PATH: process.env.PATH!, HOME: home, EMBERVY_HOME: home,
      EMBERVY_INPUT_GUARD: "0", EMBERVY_TERMINAL_PANEL: "0", APP_SESSION_SECRET: "layout-test-secret",
      ...(override ? { EMBERVY_APP_DATA_DIR: override } : {}) };
    const directory = join(home, override || "Claude/app/data", "key-field");
    mkdirSync(directory, { recursive: true });
    const old = join(directory, "000000000001"); writeFileSync(old, "CANARY-startup-expired");
    const past = new Date(Date.now() - 8 * 86400000); utimesSync(old, past, past);
    child = await startTestApp({ cwd: home, env, cmd: [process.execPath, join(home, "Claude/app/server.ts")] });
    expect(existsSync(old)).toBe(false);
    const run = (...args: string[]) => Bun.spawnSync([process.execPath, join(home, "shared/scripts/key-field.ts"), ...args], { cwd: home, env, stdout: "pipe", stderr: "pipe" });
    const value = "CANARY-default-roundtrip", file = join(home, "source"); writeFileSync(file, value + "\r\n");
    const offered = run("offer", file); expect(offered.exitCode).toBe(0);
    const id = offered.stdout.toString().match(/[a-f0-9]{12}/)![0];
    expect(readFileSync(join(directory, id), "utf8")).toBe(value);
    const got = await fetch(child.base + `/api/key-field/${id}`, { headers: { cookie: child.cookie } });
    expect(await got.json()).toEqual({ ok: true, value });
    const response = await fetch(child.base + "/api/message", { method: "POST", headers: { cookie: child.cookie, "content-type": "application/json" }, body: JSON.stringify({ key_field: value + " reverse\n\n" }) });
    const answer = await response.json(); expect(response.status).toBe(200);
    const reverse = answer.text.match(/[a-f0-9]{12}/)[0];
    const read = run("read", reverse); expect(read.exitCode).toBe(0);
    expect(read.stdout.toString()).toBe(value + " reverse\n\n");
  } finally {
    if (child) { child.proc.kill(); await child.proc.exited; }
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);

test("WebSocket explicitly rejects key_field instead of dropping or forwarding it", async () => {
  const ws = new WebSocket(base.replace("http:", "ws:") + "/ws", { headers: { cookie } });
  try {
    const answer = await new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("No rejection")), 3000);
      ws.onopen = () => ws.send(JSON.stringify({ type: "message", text: "hello", key_field: "CANARY-ws" }));
      ws.onmessage = event => { const data = JSON.parse(String(event.data)); if (data.type === "error") { clearTimeout(timer); resolve(data); } };
      ws.onerror = () => { clearTimeout(timer); reject(new Error("WebSocket failed")); };
    });
    expect(answer.error).toContain("key_field");
    expect(files(data).some(file => readFileSync(file, "utf8").includes("CANARY-ws"))).toBe(false);
  } finally { ws.close(); }
});

// Signing the server in to a provider account is the person's act: the routes
// answer only with the person's session, never with the agent's bearer.
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startTestApp } from "./test-app-start";

test("Claude, ChatGPT and Gemini sign-in routes require a human session and a trusted origin", async () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-signin-"));
  const { base, proc, cookie } = await startTestApp({
    cwd: dir,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: dir,
      EMBERVY_HARNESS: "claude",
      EMBERVY_APP_HOST: "127.0.0.1",
      EMBERVY_APP_DATA_DIR: join(dir, "data"),
      EMBERVY_TERMINAL_PANEL: "0",
      EMBERVY_TMUX_SESSION: "signin-test-no-such-session",
      APP_PASSWORD: "signin-password",
      APP_SESSION_SECRET: "signin-session-secret-for-tests",
      INTERNAL_API_TOKEN: "agent-bearer-for-tests",
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  try {
    const viaTunnel = { "cf-ray": "test-ray", "cf-connecting-ip": "203.0.113.9" };
    for (const path of ["/api/brain/claude-signin/start", "/api/brain/claude-signin/code", "/api/brain/chatgpt-signin/start", "/api/brain/chatgpt-signin/code", "/api/brain/chatgpt-signin/device/start", "/api/brain/chatgpt-signin/device/poll", "/api/brain/agy-signin/start", "/api/brain/agy-signin/code"]) {
      const bare = await fetch(`${base}${path}`, { method: "POST", headers: viaTunnel });
      expect([path, bare.status]).toEqual([path, 401]);
      const agent = await fetch(`${base}${path}`, { method: "POST", headers: { ...viaTunnel, authorization: "Bearer agent-bearer-for-tests", "content-type": "application/json" }, body: JSON.stringify({ code: "aBcD1234#XyZ" }) });
      expect([path, agent.status]).toEqual([path, 401]);
      const foreign = await fetch(`${base}${path}`, { method: "POST", headers: { cookie, origin: "https://other.invalid" } });
      expect([path, foreign.status]).toEqual([path, 403]);
      // Claude account recovery also serves Claude Code houses; subscription head setup does not.
      if (!path.includes("claude-signin")) {
        const nonBrain = await fetch(`${base}${path}`, { method: "POST", headers: { cookie, origin: base } });
        expect([path, nonBrain.status]).toEqual([path, 404]);
        expect(nonBrain.headers.get("cache-control")).toBe("no-store");
      }
    }
  } finally {
    proc.kill();
    await proc.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

test("a sign-in that ends within days can be renewed while it still works", async () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-ending-"));
  const bin = join(dir, "bin"), config = join(dir, "profile"), brain = join(dir, "state");
  for (const path of [bin, config, brain]) mkdirSync(path);
  writeFileSync(join(brain, "claude-auth.json"), JSON.stringify({ state: "ok", config_dir: config }));
  // Signed in as far as the program is concerned; a new sign-in would begin with its own tmux session.
  writeFileSync(join(bin, "claude"), `#!/bin/sh\necho '{"loggedIn":true}'\n`);
  writeFileSync(join(bin, "tmux"), `#!/bin/sh\necho "$*" >> "${dir}/tmux.log"\ncase "$*" in *capture-pane*) echo "https://claude.ai/oauth/authorize?code=true&state=x";; esac\n`);
  for (const name of ["claude", "tmux"]) chmodSync(join(bin, name), 0o755);
  const ends = (days: number | null) => writeFileSync(join(config, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "private-test-token", ...(days === null ? {} : { refreshTokenExpiresAt: Date.now() + days * 86_400_000 }) } }));
  ends(20);
  const { base, proc, cookie } = await startTestApp({
    cwd: dir,
    env: {
      PATH: `${bin}:/usr/bin:/bin`, HOME: dir, EMBERVY_HARNESS: "brain", BRAIN_STATE_DIR: brain, EMBERVY_SYSTEMD_SCOPE: "system",
      EMBERVY_APP_HOST: "127.0.0.1", EMBERVY_APP_DATA_DIR: join(dir, "data"), EMBERVY_TERMINAL_PANEL: "0",
      EMBERVY_TMUX_SESSION: "ending-test-no-such-session", APP_PASSWORD: "signin-password", APP_SESSION_SECRET: "signin-session-secret-for-tests",
    },
    stdout: "ignore", stderr: "ignore",
  });
  try {
    const read = async () => (await fetch(`${base}/api/claude-auth`, { headers: { cookie } })).json() as Promise<any>;
    const start = async () => (await fetch(`${base}/api/brain/claude-signin/start`, { method: "POST", headers: { cookie, origin: base } })).json() as Promise<any>;
    for (const days of [20, 5.1, -1, null]) {
      ends(days);
      expect([days, await read()]).toEqual([days, { expired: false, kept: true }]);
    }
    expect(await start()).toEqual({ ok: true, already: true });
    // The first sign-in of a house: Brain has never seen one expire, so it has written nothing yet.
    rmSync(join(brain, "claude-auth.json"));
    mkdirSync(join(dir, ".claude"));
    const first = Date.now() + 3 * 86_400_000;
    writeFileSync(join(dir, ".claude/.credentials.json"), JSON.stringify({ claudeAiOauth: { refreshTokenExpiresAt: first } }));
    expect(await read()).toEqual({ expired: false, kept: true, endsAt: new Date(first).toISOString() });
    expect(await start()).toMatchObject({ ok: true, url: expect.stringContaining("/oauth/authorize?") });
    writeFileSync(join(brain, "claude-auth.json"), "{");
    expect(await read()).toHaveProperty("error"); // A file that is there and says nothing is not a clean bill.
    writeFileSync(join(brain, "claude-auth.json"), JSON.stringify({ state: "ok", config_dir: config }));
    ends(3);
    const ending = await read();
    expect(ending).toMatchObject({ expired: false, kept: true });
    expect(Math.round((Date.parse(ending.endsAt) - Date.now()) / 86_400_000)).toBe(3);
    expect(await start()).toMatchObject({ ok: true, url: expect.stringContaining("/oauth/authorize?") });
    // A sign-in that has really expired speaks for itself, without a date.
    writeFileSync(join(brain, "claude-auth.json"), JSON.stringify({ state: "expired", config_dir: config }));
    expect(await read()).toEqual({ expired: true, kept: true });
  } finally {
    proc.kill();
    await proc.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("the banner names the day and disappears without one", () => {
  const source = readFileSync(join(import.meta.dir, "public/app.js"), "utf8");
  const start = source.indexOf("  function renderClaudeAuth(data) {"), end = source.indexOf("  async function pollClaudeAuth()", start);
  const elements: Record<string, any> = {};
  const element = (id: string) => elements[id] ??= { hidden: true, textContent: "", value: "", setAttribute() {}, removeAttribute() {} };
  const render = new Function("claudeAuthEl", "t", "I18N", `let claudeAuthRetry = false; ${source.slice(start, end)}; return renderClaudeAuth;`)(
    element, (key: string, vars?: any) => vars ? `${key} ${vars.date}` : key, { language: "en" });
  render({ expired: false, kept: true, endsAt: "2027-01-06T12:00:00.000Z" });
  expect(elements.banner.hidden).toBe(false);
  expect(elements.text.textContent).toContain("claudeAuth.ending Wednesday");
  render({ expired: true, kept: true });
  expect(elements.text.textContent).toBe("claudeAuth.kept");
  render({ expired: false, kept: true });
  expect(elements.banner.hidden).toBe(true);
});

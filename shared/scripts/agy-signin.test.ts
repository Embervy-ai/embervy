import { describe, expect, test } from "bun:test";
import { AGY_DEFAULT_APP_DATA_DIR, AGY_DEFAULT_GEMINI_DIR, AGY_HEAD_ENV_KEYS, AGY_INSTALL_URL,
  AGY_LOGIN_SESSION, agyBinaryPath, agyHeadEnvLines, agySignedIn, agyTokenPathExpr,
  ensureAgyInstalled, extractAgySignInUrl, finishAgySignIn, startAgySignIn, validAgyCode } from "./agy-signin";
import type { Runner } from "./claude-signin";
import { parseEnv } from "./env-file";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Exercise the real route callbacks without loading Hono or spawning a server.
function routeHarness(options: { brain?: boolean; already?: boolean; finishError?: boolean } = {}) {
  const source = readFileSync(join(import.meta.dir, "../../Claude/app/server.ts"), "utf8");
  const start = source.indexOf("// Pin the binary and profile to the link.");
  const end = source.indexOf("const CHATGPT_ATTEMPT_MS", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const code = new Bun.Transpiler({ loader: "ts" }).transformSync(source.slice(start, end));
  const routes: Record<string, Function> = {};
  let text = "BRAIN_STATE_DIR=/house/state\nBRAIN_AGY_GEMINI_DIR=.custom\nBRAIN_AGY_HOUSE_TOOLS=off";
  const starts: any[] = [], finishes: any[] = [];
  const env = {
    app: { post: (path: string, handler: Function) => { routes[path] = handler; } },
    BRAIN_HARNESS: options.brain ?? true, BRAIN_ENV_FILES: ["/house/brain.env"], BRAIN_DIR: "/house/Brain",
    EMBERVY_HOME_DIR: "/house", localRunner: {}, process: { execPath: "/usr/bin/bun" },
    readText: () => text, parseEnv, join, AGY_HEAD_ENV_KEYS, agyHeadEnvLines, validAgyCode,
    appendFileSync: (_file: string, added: string) => { text += added; },
    agySignedIn: async () => ({ signedIn: options.already ?? false, bin: BIN }),
    startAgySignIn: async (_runner: unknown, wait: unknown) => { starts.push(wait); return { ok: true, url: URL, bin: BIN }; },
    finishAgySignIn: async (_runner: unknown, input: string, wait: unknown) => {
      finishes.push({ input, wait });
      if (options.finishError) throw new Error(`spawn exception ${input}`);
      return { ok: true, detail: "done" };
    },
  };
  new Function(...Object.keys(env), code)(...Object.values(env));
  const call = async (action: string, body: unknown = {}) => {
    const headers: Record<string, string> = {};
    const result = await routes[`/api/brain/agy-signin/${action}`]!({
      header: (key: string, value: string) => { headers[key] = value; },
      req: { json: async () => body }, json: (body: unknown, status = 200) => ({ body, status }),
    });
    return { ...result, headers };
  };
  return { call, starts, finishes, text: () => text, setText: (value: string) => { text = value; } };
}

describe("Gemini route callbacks without server dependencies", () => {
  test("rejects non-Brain houses and invalid or unsolicited input without invoking the CLI", async () => {
    const disabled = routeHarness({ brain: false });
    for (const action of ["start", "code"]) expect((await disabled.call(action)).status).toBe(404);
    expect(disabled.starts).toHaveLength(0);
    const h = routeHarness();
    for (const code of [null, "-not-a-code", "x".repeat(2049), "4/test-code\n"]) {
      const response = await h.call("code", { code });
      expect(response.status).toBe(400);
      expect(response.headers["Cache-Control"]).toBe("no-store");
    }
    expect((await h.call("code", { code: CODE })).status).toBe(409);
    expect(h.finishes).toHaveLength(0);
  });
  test("pins resolved login settings and rereads existing defaults before appending", async () => {
    const h = routeHarness();
    expect((await h.call("start")).body).toEqual({ ok: true, url: URL });
    expect(h.starts[0]).toMatchObject({ geminiDir: ".custom", installIfMissing: true });
    h.setText(h.text() + "\nBRAIN_AGY_BUILTIN_TOOLS=deny\n");
    const done = await h.call("code", { code: ` ${CODE} ` });
    expect(done).toMatchObject({ status: 200, body: { ok: true }, headers: { "Cache-Control": "no-store" } });
    expect(h.finishes[0]).toMatchObject({ input: CODE, wait: { bin: BIN, geminiDir: ".custom" } });
    expect(parseEnv(h.text())).toMatchObject({ BRAIN_AGY_BIN: BIN, BRAIN_AGY_GEMINI_DIR: ".custom", BRAIN_AGY_HOUSE_TOOLS: "off", BRAIN_AGY_BUILTIN_TOOLS: "deny", BRAIN_AGY_LOGIN_CHECK: "1", BRAIN_AGY_CWD: "/house", BRAIN_AGY_RELAY_DIR: "/house/state/agy-relay" });
    expect(h.text()).not.toContain(CODE);
    expect((await h.call("code", { code: CODE })).status).toBe(409);
  });
  test("already-signed-in setup is idempotent and exceptions never reveal input", async () => {
    const h = routeHarness({ already: true });
    expect((await h.call("start")).body).toEqual({ ok: true, already: true });
    const before = h.text();
    expect(parseEnv(before).BRAIN_AGY_BIN).toBe(BIN);
    await h.call("start");
    expect(h.text()).toBe(before);
    expect(h.starts).toHaveLength(0);
    const failed = routeHarness({ finishError: true });
    await failed.call("start");
    const response = await failed.call("code", { code: CODE });
    expect(response.status).toBe(424);
    expect(JSON.stringify(response)).not.toContain(CODE);
    expect(failed.text()).not.toContain("BRAIN_AGY_BIN");
  });
  test("server and integration test sources parse without resolving app dependencies", () => {
    const transpiler = new Bun.Transpiler({ loader: "ts" });
    for (const file of ["server.ts", "agy-signin-route.test.ts", "claude-signin-server.test.ts"]) {
      const source = readFileSync(join(import.meta.dir, "../../Claude/app", file), "utf8");
      expect(() => transpiler.transformSync(source)).not.toThrow();
    }
  });
});

const URL = "https://accounts.google.com/o/oauth2/auth?client_id=test&state=unit-test";
const CODE = "4/test-authorization-code";
const BIN = "/home/test/.local/bin/agy";
const WAIT = { pollMs: 1, timeoutMs: 2, sleep: async () => {} };
type Call = { cmd: string[]; opts?: { timeoutMs?: number; stdin?: string } };
function runner(config: {
  bin?: string | null; install?: boolean; installCode?: number; screens?: string[];
  stamps?: string[]; token?: boolean; userServices?: boolean; fail?: string; throws?: string;
} = {}) {
  const calls: Call[] = [];
  let installed = false, captures = 0, stamps = 0;
  const t: Runner = {
    userServices: config.userServices,
    async run(cmd, opts) {
      calls.push({ cmd, opts });
      const joined = cmd.join(" ");
      if (config.throws && joined.includes(config.throws)) throw new Error(`runner exception ${CODE}`);
      if (config.fail && joined.includes(config.fail)) return { code: 1, out: `failed ${CODE}` };
      if (joined.includes("curl -fsSL")) {
        installed = config.install ?? true;
        return { code: config.installCode ?? 0, out: "installer output must not escape" };
      }
      if (joined.includes('test -x "$p"')) {
        const bin = installed ? BIN : config.bin === undefined ? BIN : config.bin;
        return { code: bin ? 0 : 1, out: bin || "" };
      }
      if (joined.includes("sha256sum")) {
        const values = config.stamps || ["missing", "new-stamp"];
        return { code: 0, out: values[Math.min(stamps++, values.length - 1)]! };
      }
      if (joined.includes("test -s")) return { code: config.token ? 0 : 1, out: "" };
      if (cmd.includes("capture-pane")) {
        const values = config.screens || [URL, "Waiting"];
        return { code: 0, out: values[Math.min(captures++, values.length - 1)]! };
      }
      return { code: 0, out: "" };
    },
  };
  return { t, calls };
}

describe("Antigravity input and settings", () => {
  test("extracts only the Google OAuth link without quotes or terminal styling", () => {
    for (const screen of [`Open ${URL}\n`, `\"${URL}\" trailing`, `'${URL}'`, `\x1b[32m${URL}\x1b[0m`]) {
      expect(extractAgySignInUrl(screen)).toBe(URL);
    }
    for (const screen of ["waiting", "https://accounts.google.com.attacker.test/o/oauth2/auth?a=b", "http://accounts.google.com/o/oauth2/auth?a=b", "https://accounts.google.com/o/oauth2/auth"]) {
      expect(extractAgySignInUrl(screen)).toBeNull();
    }
  });
  test("accepts bounded OAuth codes and exact Antigravity callback URLs", () => {
    for (const input of [CODE, `  ${CODE}  `, "abcd1234", "x".repeat(2048), "https://antigravity.google/oauth-callback?code=4%2Ftest-code&state=test"]) {
      expect(validAgyCode(input)).toBe(true);
    }
    for (const input of ["short", "x".repeat(2049), "-not-an-option", ` ${CODE}\n`, `${CODE}\r`, `${CODE}\t`, `${CODE}\0`, `${CODE}\x1b`, `${CODE}\x7f`, `${CODE}\u0085`, `${CODE}\u2028`, "code with spaces", "$(touch /tmp/nope)",
      "https://antigravity.google.attacker.test/oauth-callback?code=abcdefgh", "http://antigravity.google/oauth-callback?code=abcdefgh", "https://antigravity.google/other?code=abcdefgh", "https://antigravity.google/oauth-callback?state=test", "https://antigravity.google/oauth-callback?code=abc%0adef", "https://user@antigravity.google/oauth-callback?code=abcdefgh"]) {
      expect(validAgyCode(input)).toBe(false);
    }
  });
  test("fills only empty or missing settings, preserving manual choices", () => {
    const opts = { bin: BIN, houseDir: "/srv/house", stateDir: "/srv/state", bunPath: "/usr/bin/bun" };
    const lines = agyHeadEnvLines({}, opts);
    expect(lines.map(line => line.split("=")[0])).toEqual(AGY_HEAD_ENV_KEYS);
    expect(parseEnv(lines.join("\n"))).toEqual({
      BRAIN_AGY_BIN: BIN, BRAIN_AGY_CWD: "/srv/house", BRAIN_AGY_GEMINI_DIR: ".gemini-brain",
      BRAIN_AGY_MCP_RELAY: "on", BRAIN_AGY_RELAY_DIR: "/srv/state/agy-relay", BRAIN_AGY_RELAY_RUNTIME: "/usr/bin/bun",
      BRAIN_AGY_HOUSE_TOOLS: "on", BRAIN_AGY_BUILTIN_TOOLS: "allow", BRAIN_AGY_DISALLOWED_TOOLS: "swarm,run_workflow",
      BRAIN_AGY_SELF_TURNS: "on", BRAIN_AGY_LOGIN_CHECK: "1",
    });
    const existing = { ...parseEnv(lines.join("\n")), BRAIN_AGY_BIN: "/custom/agy", BRAIN_AGY_HOUSE_TOOLS: "off" };
    expect(agyHeadEnvLines(existing, opts)).toEqual([]);
    expect(agyHeadEnvLines({ ...existing, BRAIN_AGY_GEMINI_DIR: " \t " }, { ...opts, geminiDir: "/profiles/gemini" })).toEqual(["BRAIN_AGY_GEMINI_DIR=/profiles/gemini"]);
    expect(() => agyHeadEnvLines({}, { ...opts, bin: "bad\nKEY=value" })).toThrow();
    const special = { ...opts, bin: "/home/test's tools/$bin/agy", geminiDir: ".profile #one" };
    expect(parseEnv(agyHeadEnvLines({}, special).join("\n"))).toMatchObject({ BRAIN_AGY_BIN: special.bin, BRAIN_AGY_GEMINI_DIR: special.geminiDir });
  });
  test("token paths use the runner home or an absolute profile and quote shell metacharacters", () => {
    expect(AGY_DEFAULT_GEMINI_DIR).toBe(".gemini-brain");
    expect(AGY_DEFAULT_APP_DATA_DIR).toBe("antigravity-cli");
    expect(agyTokenPathExpr()).toBe('"$HOME"/\'.gemini-brain/antigravity-cli/antigravity-oauth-token\'');
    expect(agyTokenPathExpr("/profiles/gemini", "custom")).toBe("'/profiles/gemini/custom/antigravity-oauth-token'");
    const expression = agyTokenPathExpr(".profile's $HOME", "data");
    expect(expression).toContain("'\\''");
    expect(expression).not.toContain("/root");
  });
});

describe("binary discovery and installation", () => {
  test("tests configured, home-local and PATH candidates in order", async () => {
    const calls: string[] = [];
    const t: Runner = { async run(cmd) {
      calls.push(cmd.join(" "));
      return { code: calls.length < 3 ? 1 : 0, out: calls.length < 3 ? "" : "/usr/bin/agy" };
    } };
    expect(await agyBinaryPath(t, "/custom/agy")).toBe("/usr/bin/agy");
    expect(calls[0]).toContain("p='/custom/agy'");
    expect(calls[1]).toContain('$HOME/.local/bin/agy');
    expect(calls[2]).toContain("command -v agy");
    expect(calls.every(call => call.includes("test -x"))).toBe(true);
    expect(calls.join("\n")).not.toContain("/root");
  });
  test("does not reinstall an executable CLI", async () => {
    const { t, calls } = runner();
    expect(await ensureAgyInstalled(t)).toEqual({ ok: true, bin: BIN });
    expect(calls).toHaveLength(1);
  });
  test("installs with a bounded timeout and discovers the result again", async () => {
    const { t, calls } = runner({ bin: null });
    expect(await ensureAgyInstalled(t)).toEqual({ ok: true, bin: BIN });
    const install = calls.find(c => c.cmd.join(" ").includes("curl -fsSL"))!;
    expect(install.cmd[0]).toBe("bash");
  expect(install.cmd[1]).toBe("-o");
  expect(install.cmd[2]).toBe("pipefail");
  expect(install.cmd[3]).toBe("-c");
  expect(install.cmd[4]).toContain('HOME="${HOME:-$(getent passwd "$(id -u)" | cut -d: -f6)}"');
  expect(install.cmd[4]).toContain(`curl -fsSL ${AGY_INSTALL_URL} | sh`);
    expect(install.opts?.timeoutMs).toBe(120_000);
    expect(calls.at(-1)!.cmd.join(" ")).toContain("test -x");
  });
  test("installer errors, exceptions and missing executables are sanitized", async () => {
    for (const config of [{ install: false }, { installCode: 1 }, { throws: "curl" }]) {
      expect(await ensureAgyInstalled(runner({ bin: null, ...config }).t)).toEqual({ ok: false, error: "installFailed" });
    }
  });
  test("signed-in requires both a CLI and a nonempty token", async () => {
    for (const [bin, token, signedIn] of [[BIN, true, true], [BIN, false, false], [null, true, false]] as const) {
      const { t, calls } = runner({ bin, token });
      expect(await agySignedIn(t, { geminiDir: "/profiles/gemini", appDataDir: "data" })).toEqual({ bin, signedIn });
      if (bin) expect(calls.at(-1)!.cmd.join(" ")).toContain("test -s '/profiles/gemini/data/antigravity-oauth-token'");
      expect(calls.some(c => /\bcat\b/.test(c.cmd.join(" ")))).toBe(false);
    }
  });
});

describe("private login session", () => {
  test("resident launch uses the private socket, wide pane and explicit profile", async () => {
    const { t, calls } = runner({ screens: ["Preparing", URL] });
    expect(await startAgySignIn(t, { ...WAIT, geminiDir: ".custom", appDataDir: "data" })).toEqual({ ok: true, url: URL, bin: BIN });
    const login = calls.find(c => c.cmd.includes("new-session"))!.cmd;
    expect(login.slice(0, 2)).toEqual(["tmux", "-L"]);
    expect(login[2]).toMatch(/^embervy-login/);
    expect(login).toContain(AGY_LOGIN_SESSION);
    expect(login.join(" ")).toContain("-x 400 -y 50");
    expect(login.at(-1)).toContain(`'${BIN}' acp --gemini-dir '.custom' --app-data-dir 'data' --login; sleep 900`);
  });
  test("sandbox user manager launch doubles dollars at the second expansion boundary", async () => {
    const { t, calls } = runner({ userServices: true, bin: "/home/test/$bin/agy" });
    expect((await startAgySignIn(t, { ...WAIT, geminiDir: ".profile-$value" })).ok).toBe(true);
    const login = calls.find(c => c.cmd.includes("new-session"))!.cmd;
    expect(login.slice(0, 7)).toEqual(["systemd-run", "--user", "--collect", "--service-type=forking", "--setenv=PATH", "--setenv=TMUX_TMPDIR", "--"]);
    expect(login.at(-1)).toContain("$$bin");
    expect(login.at(-1)).toContain("$$value");
  });
  test("install opt-out, failed launch, failure output and no-link timeout", async () => {
    const missing = runner({ bin: null });
    expect(await startAgySignIn(missing.t, { ...WAIT, installIfMissing: false })).toEqual({ ok: false, error: "notInstalled" });
    expect(missing.calls.some(c => c.cmd.join(" ").includes("curl"))).toBe(false);
    for (const [config, error] of [[{ fail: "new-session" }, "startFailed"], [{ screens: ["Error: private detail"] }, "loginFailed"], [{ screens: ["Preparing"] }, "noLink"], [{ throws: "new-session" }, "startFailed"]] as const) {
      expect(await startAgySignIn(runner({ ...config, screens: "screens" in config ? [...config.screens] : undefined }).t, WAIT)).toEqual({ ok: false, error });
    }
  });
});

describe("login completion", () => {
  test("changed token stamp proves completion; literal input precedes Enter and cleanup", async () => {
    const { t, calls } = runner({ stamps: ["old-stamp", "new-stamp"] });
    expect(await finishAgySignIn(t, ` ${CODE} `, WAIT)).toEqual({ ok: true, detail: "done" });
    const baseline = calls.findIndex(c => c.cmd.join(" ").includes("sha256sum"));
    const load = calls.findIndex(c => c.cmd.includes("load-buffer"));
    const paste = calls.findIndex(c => c.cmd.includes("paste-buffer"));
    const cleanup = calls.findIndex(c => c.cmd.includes("delete-buffer"));
    const enter = calls.findIndex(c => c.cmd.includes("Enter"));
    expect(baseline).toBeGreaterThanOrEqual(0);
    expect(baseline).toBeLessThan(load);
    expect(load).toBeLessThan(paste);
    expect(paste).toBeLessThan(cleanup);
    expect(cleanup).toBeLessThan(enter);
    const buffer = calls[load]!.cmd.at(-2)!;
    expect(calls[load]!.cmd.slice(-4)).toEqual(["load-buffer", "-b", buffer, "-"]);
    expect(calls[load]!.opts?.stdin).toBe(CODE);
    expect(calls[paste]!.cmd.slice(-6, -2)).toEqual(["paste-buffer", "-d", "-b", buffer]);
    expect(calls[cleanup]!.cmd.slice(-3)).toEqual(["delete-buffer", "-b", buffer]);
    expect(calls.flatMap(c => c.cmd).join(" ")).not.toContain(CODE);
    expect(calls.at(-1)!.cmd).toContain("kill-session");
  });
  test("new success line confirms login even when the stamp is unchanged", async () => {
    for (const line of ["Login successful", "[login] \x1b[32mSuccessfully authenticated\x1b[0m"]) {
      expect(await finishAgySignIn(runner({ screens: [URL, line], stamps: ["missing"] }).t, CODE, WAIT)).toEqual({ ok: true, detail: "done" });
    }
  });
  test("old or missing tokens and stale success lines do not confirm a new login", async () => {
    for (const stamp of ["missing", "existing-stamp"]) {
      expect(await finishAgySignIn(runner({ stamps: [stamp] }).t, CODE, WAIT)).toEqual({ ok: false, error: "unconfirmed" });
    }
    expect(await finishAgySignIn(runner({ screens: [`${URL}\nLogin successful`], stamps: ["same"] }).t, CODE, WAIT)).toEqual({ ok: false, error: "unconfirmed" });
  });
  test("failure and cancellation win over a changed stamp, without revealing details", async () => {
    for (const line of ["Login failed", "Login cancelled", "Login canceled", "invalid_grant", "Error:", "OAuth response: invalid_grant", "[login] \x1b[31mLogin failed\x1b[0m"]) {
      const { t, calls } = runner({ screens: [URL, `${line} ${CODE}`] });
      const result = await finishAgySignIn(t, CODE, WAIT);
      expect(result).toEqual({ ok: false, error: "loginFailed" });
      expect(JSON.stringify(result)).not.toContain(CODE);
      expect(calls.filter(c => c.cmd.join(" ").includes("sha256sum"))).toHaveLength(1);
    }
  });
  test("invalid input never reaches the runner; a missing screen never receives input", async () => {
    const invalid = runner();
    expect(await finishAgySignIn(invalid.t, "-invalid-code", WAIT)).toEqual({ ok: false, error: "invalidCode" });
    expect(invalid.calls).toHaveLength(0);
    const absent = runner({ screens: ["no waiting login"] });
    expect(await finishAgySignIn(absent.t, CODE, WAIT)).toEqual({ ok: false, error: "notWaiting" });
    expect(absent.calls.some(c => c.cmd.includes("send-keys"))).toBe(false);
    expect(absent.calls.some(c => c.opts?.stdin || c.cmd.includes("paste-buffer"))).toBe(false);
  });
  test("accepts callback URLs and sanitizes all runner failure paths", async () => {
    const callback = "https://antigravity.google/oauth-callback?code=4%2Ftest-code&state=test";
    expect((await finishAgySignIn(runner().t, callback, WAIT)).ok).toBe(true);
    for (const point of ["load-buffer", "paste-buffer"]) {
      const { t, calls } = runner({ throws: point });
      expect(await finishAgySignIn(t, CODE, WAIT)).toEqual({ ok: false, error: "finishFailed" });
      expect(calls.at(-1)!.cmd).toContain("delete-buffer");
      expect(calls.some(c => c.cmd.includes("Enter"))).toBe(false);
    }
    for (const point of ["send-keys", "Enter", "sha256sum", "kill-session"]) {
      expect(await finishAgySignIn(runner({ throws: point }).t, CODE, WAIT)).toEqual({ ok: false, error: "finishFailed" });
    }
    expect(await finishAgySignIn(runner({ fail: "send-keys" }).t, CODE, WAIT)).toEqual({ ok: false, error: "finishFailed" });
  });
});

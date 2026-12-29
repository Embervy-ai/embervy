import { expect, test } from "bun:test";
import { resolveHeadChoice, agyLoginAvailable, gptLoginAvailable, headChoices, pipeUnsetEnv, resolveHead, visibleHeadNames } from "./heads";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("the GPT head uses the default only when neither model setting is present", () => {
  const env = { BRAIN_GPT_CACHE_KEY: "fixture" };
  expect(resolveHead("gpt", env).model).toBe("gpt-6.3-astra");
  const fallback = { ...env, EMBERVY_GPT_MODEL: "gpt-6.1-terra" };
  expect(resolveHead("gpt", fallback).model).toBe("gpt-6.1-terra");
  expect(resolveHead("gpt", { ...fallback, BRAIN_GPT_MODEL: "gpt-6.2-sol" }).model).toBe("gpt-6.2-sol");
});

test("a configured adapter login file is required for both transports", () => {
  const home = mkdtempSync(join(tmpdir(), "adapter-login-"));
  try {
    const file = join(home, "custom.json");
    const env = { HOME: home, BRAIN_GPT_CACHE_KEY: "fixture", CHATGPT_AUTH_FILE: ` ${file} ` };
    expect(gptLoginAvailable(env)).toBe(false);
    expect(resolveHead("gpt", { ...env, BRAIN_GPT_CACHE_KEY: "" }).unavailable).toContain("BRAIN_GPT_CACHE_KEY");
    for (const transport of ["api", "pipe"] as const) {
      expect(resolveHead("gpt", env, transport).unavailable).toBe("ChatGPT is not logged in on this server");
    }
    expect(resolveHead("gpt", { ...env, BRAIN_GPT_LOGIN_CHECK: "0" }).unavailable).toBeNull();
    writeFileSync(file, "{}");
    expect(gptLoginAvailable(env)).toBe(true);
    for (const transport of ["api", "pipe"] as const) {
      expect(resolveHead("gpt", env, transport).unavailable).toBeNull();
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("the default adapter login file check is opt-in and respects explicit paths", () => {
  const home = mkdtempSync(join(tmpdir(), "adapter-default-"));
  try {
    const env = { HOME: home, BRAIN_GPT_CACHE_KEY: "fixture" };
    expect(resolveHead("gpt", env).unavailable).toBeNull();
    const checked = { ...env, BRAIN_GPT_LOGIN_CHECK: "1" };
    expect(gptLoginAvailable(checked)).toBe(false);
    expect(resolveHead("gpt", checked).unavailable).not.toBeNull();
    mkdirSync(join(home, ".codex"));
    writeFileSync(join(home, ".codex", "auth.json"), "{}");
    expect(gptLoginAvailable(checked)).toBe(true);
    expect(resolveHead("gpt", checked).unavailable).toBeNull();
    expect(resolveHead("gpt", { ...checked, CHATGPT_AUTH_FILE: join(home, "missing") }).unavailable).not.toBeNull();
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("Gemini is visible before setup, labeled correctly, and unavailable without login", () => {
  const home = mkdtempSync(join(tmpdir(), "agy-head-"));
  try {
    expect(headChoices({}).find(h => h.name === "agy")?.label).toBe("Gemini");
    const env = { HOME: home };
    expect(visibleHeadNames(env)).toContain("agy");
    expect(headChoices(env).find(h => h.name === "agy")).toMatchObject({ name: "agy", label: "Gemini", available: false });
    expect(resolveHead("agy", env).unavailable).toBe("Gemini (Antigravity) is not signed in on this server");
    expect(resolveHead("agy", { ...env, BRAIN_AGY_BIN: " /custom/agy " }).unavailable).toBeNull();
    expect(resolveHead("agy", { ...env, BRAIN_AGY_BIN: " \t " }).unavailable).not.toBeNull();
    expect(resolveHead("agy", { ...env, BRAIN_AGY_BIN: "/custom/agy", BRAIN_AGY_LOGIN_CHECK: "1" }).unavailable).not.toBeNull();
    mkdirSync(join(home, ".gemini-brain", "antigravity-cli"), { recursive: true });
    writeFileSync(join(home, ".gemini-brain", "antigravity-cli", "antigravity-oauth-token"), "fake-token");
    expect(agyLoginAvailable(env)).toBe(true);
    expect(resolveHead("agy", env).unavailable).toBeNull();
    expect(resolveHead("agy", { ...env, BRAIN_AGY_LOGIN_CHECK: "1" }).unavailable).toBeNull();
    expect(headChoices(env).find(h => h.name === "agy")?.available).toBe(true);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("Gemini login lookup supports trimmed home, relative and absolute custom profile paths", () => {
  const home = mkdtempSync(join(tmpdir(), "agy-profile-"));
  try {
    for (const geminiDir of [".custom", join(home, "absolute")]) {
      const base = geminiDir.startsWith("/") ? geminiDir : join(home, geminiDir);
      mkdirSync(join(base, "custom-data"), { recursive: true });
      writeFileSync(join(base, "custom-data", "antigravity-oauth-token"), "fake-token");
      const env = { HOME: ` ${home} `, BRAIN_AGY_GEMINI_DIR: ` ${geminiDir} `, BRAIN_AGY_APP_DATA_DIR: " custom-data ", BRAIN_AGY_LOGIN_CHECK: "1" };
      expect(agyLoginAvailable(env)).toBe(true);
      expect(resolveHead("agy", env).unavailable).toBeNull();
      expect(agyLoginAvailable({ ...env, BRAIN_AGY_APP_DATA_DIR: "missing" })).toBe(false);
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("Kimi and GLM missing keys offer typed key setup; no credential is projected", () => {
  const missing = headChoices({});
  expect(missing.filter(h => h.setup === "key").map(h => h.name)).toEqual(["kimi", "glm"]);
  expect(resolveHead("kimi", {}).unavailableReason).toBe("missing-key");
  expect(resolveHead("glm", {}).unavailableReason).toBe("missing-key");
  for (const [name, vars] of [["kimi", ["KIMI_CODE_KEY", "BRAIN_KIMI_API_KEY"]], ["glm", ["GLM_CODE_KEY", "BRAIN_GLM_API_KEY", "ZAI_MCP_KEY"]]] as const) {
    for (const variable of vars) {
      const key = "NOT-A-REAL-BRAIN-KEY-SENTINEL";
      const choices = headChoices({ [variable]: key });
      const head = choices.find(h => h.name === name)!;
      expect(head.available).toBe(true);
      expect(head.setup).toBeUndefined();
      expect(JSON.stringify(choices).includes(key)).toBe(false);
    }
    expect(headChoices({ [vars[0]]: " \t " }).find(h => h.name === name)!.setup).toBe("key");
  }
});

test("GLM is the Anthropic-compatible z.ai coding pipe with 1M context window", () => {
  const head = resolveHead("glm", { GLM_CODE_KEY: "not-a-real-key" });
  expect(head.transport).toBe("pipe");
  expect(head.endpoint).toBe("https://api.z.ai/api/anthropic");
  expect(head.model).toBe("glm-5.2[1m]");
  expect(head.contextWindow).toBe(1_000_000);
  expect(head.pipeEnv.ANTHROPIC_BASE_URL).toBe(head.endpoint);
  expect(head.pipeEnv.ANTHROPIC_AUTH_TOKEN === head.apiKey).toBe(true);
  expect(head.pipeEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("1000000");
  expect(pipeUnsetEnv(head)).toContain("ANTHROPIC_API_KEY");
});

test("setup hiding is comma-separated presentation metadata, not availability", () => {
  for (const key of [undefined, "not-a-real-key"]) {
    const choices = headChoices({ BRAIN_HEAD_SETUP_HIDE: "unknown, kimi, gpt", KIMI_CODE_KEY: key });
    const kimi = choices.find(h => h.name === "kimi")!;
    expect(kimi.setupHidden).toBe(true);
    expect(kimi.available).toBe(Boolean(key));
    expect(kimi.setup).toBe(key ? undefined : "key");
    expect(choices.find(h => h.name === "gpt")!.setupHidden).toBe(true);
    expect(choices.some(h => h.name === "unknown")).toBe(false);
  }
  expect(headChoices({ BRAIN_HEAD_SETUP_HIDE: "unknown" }).find(h => h.name === "kimi")!.setupHidden).toBeUndefined();
});

test("Kimi is the Anthropic-compatible coding pipe, not the OpenAI API transport", () => {
  const head = resolveHead("kimi", { KIMI_CODE_KEY: "not-a-real-key" });
  expect(head.transport).toBe("pipe");
  expect(head.endpoint).toBe("https://api.kimi.com/coding");
  expect(head.model).toBe("k3.2-flash");
  expect(head.contextWindow).toBe(1_048_576);
  expect(head.pipeEnv.ANTHROPIC_BASE_URL).toBe(head.endpoint);
  expect(head.pipeEnv.ANTHROPIC_AUTH_TOKEN === head.apiKey).toBe(true);
  expect(pipeUnsetEnv(head)).toContain("ANTHROPIC_API_KEY");
});

test("active coding models use the same context window for the head and the pipe", () => {
  for (const model of ["k3.2-flash", "k3.1-pro", "k3.1-pro-highspeed"]) {
    const head = resolveHead("kimi", { KIMI_CODE_KEY: "not-a-real-key", BRAIN_KIMI_MODEL: model });
    expect(head.contextWindow).toBe(1_048_576);
    expect(head.pipeEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("1048576");
  }
  const fast = resolveHead("kimi", { KIMI_CODE_KEY: "not-a-real-key", BRAIN_KIMI_MODEL: "k3-256k" });
  expect(fast.contextWindow).toBe(262_144);
  expect(fast.pipeEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("262144");
});

test("a house set up with a retired Kimi model runs on its successor, from the settings and from the saved head", () => {
  for (const [old, successor] of [["kimi-for-coding", "k3.2-flash"], ["kimi-for-coding-highspeed", "k3.1-pro-highspeed"]] as const) {
    expect(resolveHead("kimi", { KIMI_CODE_KEY: "not-a-real-key", BRAIN_KIMI_MODEL: old }).model).toBe(successor);
    const saved = resolveHeadChoice("kimi", { KIMI_CODE_KEY: "not-a-real-key" }, { model: old, contextWindow: 1_048_576, transport: "pipe" });
    expect([saved.model, saved.contextWindow]).toEqual([successor, 1_048_576]);
  }
  expect(resolveHead("kimi", { KIMI_CODE_KEY: "not-a-real-key", BRAIN_KIMI_MODEL: "k3.1-pro" }).model).toBe("k3.1-pro");
  expect(resolveHead("kimi", { KIMI_CODE_KEY: "not-a-real-key", BRAIN_KIMI_MODEL: "kimi-for-coding[1m]" }).model).toBe("k3.2-flash");
  // A window the owner set, or the saved one, stays.
  const small = resolveHeadChoice("kimi", { KIMI_CODE_KEY: "not-a-real-key" }, { model: "kimi-for-coding-highspeed", contextWindow: 262_144, transport: "pipe" });
  expect([small.model, small.contextWindow]).toEqual(["k3.1-pro-highspeed", 262_144]);
});

test("helpers of a Kimi head ask Kimi for a model that it knows", () => {
  const tiers = ["OPUS", "SONNET", "HAIKU", "FABLE"].map(tier => `ANTHROPIC_DEFAULT_${tier}_MODEL`);
  const head = resolveHead("kimi", { KIMI_CODE_KEY: "not-a-real-key", BRAIN_KIMI_MODEL: "kimi-for-coding" });
  expect(tiers.map(key => head.pipeEnv[key])).toEqual(tiers.map(() => "k3.2-flash"));
  const chosen = resolveHead("kimi", { KIMI_CODE_KEY: "not-a-real-key", BRAIN_KIMI_MODEL: "k3.1-pro", ANTHROPIC_DEFAULT_HAIKU_MODEL: "k3.2-flash" });
  expect(tiers.map(key => chosen.pipeEnv[key])).toEqual(["k3.1-pro", "k3.1-pro", "k3.2-flash", "k3.1-pro"]);
  const stale = resolveHead("kimi", { KIMI_CODE_KEY: "not-a-real-key", ANTHROPIC_DEFAULT_HAIKU_MODEL: "kimi-for-coding-highspeed", ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-5" });
  expect(tiers.map(key => stale.pipeEnv[key])).toEqual(["k3.2-flash", "k3.2-flash", "k3.1-pro-highspeed", "k3.2-flash"]);
  const claude = resolveHead("claude", {});
  expect(tiers.some(key => key in claude.pipeEnv)).toBe(false);
});

test("login and catalog require a readable file under the configured home", async () => {
  const { listCatalogTarget } = await import("./brain");
  const home = mkdtempSync(join(tmpdir(), "catalog-auth-"));
  try {
    const env = { HOME: home, BRAIN_GPT_CACHE_KEY: "fixture", BRAIN_GPT_LOGIN_CHECK: "0" };
    mkdirSync(join(home, ".codex"));
    for (const CHATGPT_AUTH_FILE of ["~", "~/.codex", home, "~/missing"]) {
      const config = { ...env, CHATGPT_AUTH_FILE };
      expect(gptLoginAvailable(config)).toBe(false);
      expect(listCatalogTarget("gpt", config)?.available).toBe(false);
    }
    const authFile = join(home, ".codex", "auth.json");
    writeFileSync(authFile, "{}");
    for (const CHATGPT_AUTH_FILE of [" ~/.codex/auth.json ", " "]) {
      const config = { ...env, CHATGPT_AUTH_FILE };
      expect(gptLoginAvailable(config)).toBe(true);
      expect(listCatalogTarget("gpt", config)).toMatchObject({ authFile, available: true });
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("gptLoginAvailable expands ~/ in CHATGPT_AUTH_FILE against HOME", () => {
  const home = mkdtempSync(join(tmpdir(), "gpt-tilde-"));
  try {
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "auth.json"), "{}");
    const env = { HOME: home, BRAIN_GPT_CACHE_KEY: "test-key", CHATGPT_AUTH_FILE: "~/.codex/auth.json" };
    expect(gptLoginAvailable(env)).toBe(true);
    expect(resolveHead("gpt", env).unavailable).toBeNull();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Gemini passes AGY_CLI_AUTO_COMPACT_OVERRIDE when raised past 510k or set explicitly", () => {
  expect(resolveHead("agy", { BRAIN_AGY_BIN: "/custom/agy" }).pipeEnv).toEqual({});
  expect(resolveHead("agy", { BRAIN_AGY_BIN: "/custom/agy", BRAIN_AGY_CONTEXT: "1000000" }).pipeEnv).toEqual({
    AGY_CLI_AUTO_COMPACT_OVERRIDE: "950K",
  });
  expect(resolveHead("agy", { BRAIN_AGY_BIN: "/custom/agy", BRAIN_AGY_AUTO_COMPACT_OVERRIDE: "800K" }).pipeEnv).toEqual({
    AGY_CLI_AUTO_COMPACT_OVERRIDE: "800K",
  });
});

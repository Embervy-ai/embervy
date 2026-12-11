import { expect, test } from "bun:test";
import { agyLoginAvailable, headChoices, pipeUnsetEnv, resolveHead, visibleHeadNames } from "./heads";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
  expect(head.model).toBe("kimi-for-coding");
  expect(head.contextWindow).toBe(1_048_576);
  expect(head.pipeEnv.ANTHROPIC_BASE_URL).toBe(head.endpoint);
  expect(head.pipeEnv.ANTHROPIC_AUTH_TOKEN === head.apiKey).toBe(true);
  expect(pipeUnsetEnv(head)).toContain("ANTHROPIC_API_KEY");
});

test("Kimi k3.1-pro, k3.1-pro-highspeed and k3 default to 1M context while 256k models stay at 262144", () => {
  for (const model of ["kimi-for-coding", "k3", "k3.1-pro", "k3.1-pro-highspeed"]) {
    const head = resolveHead("kimi", { KIMI_CODE_KEY: "not-a-real-key", BRAIN_KIMI_MODEL: model });
    expect(head.contextWindow).toBe(1_048_576);
    expect(head.pipeEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("1048576");
  }
  for (const model of ["k3-256k", "kimi-for-coding-highspeed"]) {
    const head = resolveHead("kimi", { KIMI_CODE_KEY: "not-a-real-key", BRAIN_KIMI_MODEL: model });
    expect(head.contextWindow).toBe(262_144);
    expect(head.pipeEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("262144");
  }
});

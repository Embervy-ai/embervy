import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { agyBrainTools, loadAgyMcpServers, translateAgyMcpConfig } from "./agy-mcp";

test("agy proxy reuses Brain web tools without Claude effort enums or approval cards", () => {
  const tools = agyBrainTools({ BRAIN_MCP_WEB_TOOLS: "web_search,web_fetch" });
  expect(tools.map(tool => tool.name)).toContain("web_search");
  expect(tools.map(tool => tool.name)).toContain("web_fetch");
  expect(tools.some(tool => tool.name === "approve")).toBe(false);
  expect((tools.find(tool => tool.name === "effort")!.inputSchema as any).properties.level).toEqual({ type: "string" });
});
import { AgyPipe } from "./agy-pipe";
import { createHeadPipe } from "./brain";
import { resolveHead } from "./heads";

for (const [command, env, reason] of [
  ["${A:-${B}}", { B: "bun" }, "malformed or nested placeholder"],
  ["${A", {}, "malformed or nested placeholder"],
  ["${A}", { A: "" }, "expanded command is empty"],
] as const) test(`MCP rejects invalid expansion: ${reason} ${command}`, () => {
  expect(() => translateAgyMcpConfig({ mcpServers: { probe: { command } } }, undefined, env)).toThrow(`agy MCP server 'probe': ${reason}`);
});

test("MCP validates cwd with server and path before launch", () => {
  const cwd = `/nonexistent-agy-${crypto.randomUUID()}`;
  expect(() => translateAgyMcpConfig({ mcpServers: { probe: { command: "bun", cwd } } })).toThrow(`agy MCP server 'probe': cwd is not an existing directory: ${cwd}`);
});

test("MCP translates object environment and logs non-stdio omissions", () => {
  const logs: any[] = [];
  expect(translateAgyMcpConfig({ mcpServers: {
    app: { command: "bun", args: ["server.ts"], env: { TOKEN: "secret", EMPTY: "" } },
    remote: { type: "http", url: "https://unused.invalid" },
  } }, e => logs.push(e))).toEqual([{ name: "app", command: "bun", args: ["server.ts"], env: [{ name: "TOKEN", value: "secret" }, { name: "EMPTY", value: "" }] }]);
  expect(logs).toEqual([{ type: "agy_mcp_skipped", server: "remote", reason: "http_needs_relay" }]);
});

test("invalid MCP names fail before process birth and identify the server", () => {
  expect(() => translateAgyMcpConfig({ mcpServers: { "bad.name": { command: "bun" } } })).toThrow("bad.name");
  expect(() => new AgyPipe({ cwd: "/tmp", systemPrompt: "", mcpServers: [{ name: "bad.name", command: "bun", args: [] }] })).toThrow("bad.name");
  expect(() => translateAgyMcpConfig({ mcpServers: { app: { command: "bun", env: { BAD: 1 } } } })).toThrow("app");
});

test("project and explicit configurations merge with explicit precedence; invalid JSON fails closed", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-mcp-"));
  try {
    writeFileSync(join(dir, "project.json"), JSON.stringify({ mcpServers: { app: { command: "old" }, extra: { command: "extra" } } }));
    writeFileSync(join(dir, "explicit.json"), JSON.stringify({ mcpServers: { app: { command: "new" } } }));
    expect(loadAgyMcpServers(["project.json", "explicit.json"], dir).map(s => [s.name, s.args[4]])).toEqual([["app", "new"], ["extra", "extra"]]);
    writeFileSync(join(dir, "bad.json"), "{");
    expect(() => loadAgyMcpServers(["bad.json"], dir)).toThrow("bad.json");
    expect(() => loadAgyMcpServers(["missing.json"], dir)).toThrow("missing.json");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("MCP expands house variables in command args and env with named missing-variable errors", () => {
  const config = { mcpServers: { "probe-x": { command: "${BIN}", args: ["${ARG}", "${MISSING:-fallback}"], env: { TOKEN: "${TOKEN}", EMPTY: "${EMPTY:-default}" } } } };
  const [server] = translateAgyMcpConfig(config, () => {}, { BIN: "bun", ARG: "server.ts", TOKEN: "secret", EMPTY: "" });
  expect(server).toEqual({ name: "probe-x", command: "bun", args: ["server.ts", "fallback"], env: [{ name: "TOKEN", value: "secret" }, { name: "EMPTY", value: "default" }] });
  expect(() => translateAgyMcpConfig(config, () => {}, { BIN: "bun" })).toThrow("probe-x");
  expect(() => translateAgyMcpConfig(config, () => {}, { BIN: "bun" })).toThrow("ARG");
});

test("MCP launcher runs relative executable and argv in explicit or configuration cwd without shell interpolation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-mcp-cwd-"));
  try {
    mkdirSync(join(dir, "sub"));
    for (const cwd of [dir, join(dir, "sub")]) writeFileSync(join(cwd, "server"), '#!/bin/sh\nprintf "%s\\n" "$PWD" "$@"\n', { mode: 0o700 });
    for (const cwd of [undefined, "sub"]) {
      const config = { mcpServers: { probe: { command: "./server", args: ["relative.txt", "$(do-not-execute)", "a b"], ...(cwd ? { cwd } : {}) } } };
      writeFileSync(join(dir, "mcp.json"), JSON.stringify(config));
      const [server] = loadAgyMcpServers(["mcp.json"], dir);
      const child = Bun.spawn([server.command, ...server.args], { cwd: "/", stdout: "pipe", stderr: "pipe" });
      expect(await new Response(child.stdout).text()).toBe(`${cwd ? join(dir, cwd) : dir}\nrelative.txt\n$(do-not-execute)\na b\n`);
      expect(await child.exited).toBe(0);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const type of ["http", "streamable-http"]) test(`MCP ${type} is relay-only with private expanded environment`, () => {
  const config = { mcpServers: { "remote-x": { type, url: "${ENDPOINT}/mcp?key=${KEY:-default}", headers: { Authorization: "Bearer ${TOKEN}", "X-Default": "${EMPTY:-fallback}" } } } };
  const logs: any[] = [];
  expect(translateAgyMcpConfig(config, e => logs.push(e), {})).toEqual([]);
  expect(logs).toEqual([{ type: "agy_mcp_skipped", server: "remote-x", reason: "http_needs_relay" }]);
  const env = { BRAIN_AGY_MCP_RELAY: "on", ENDPOINT: "https://unused.invalid", TOKEN: "PRIVATE_TOKEN", EMPTY: "" };
  const [server] = translateAgyMcpConfig(config, undefined, env, "/tmp");
  expect(server).toMatchObject({ name: "remote-x", command: process.execPath, args: [join(import.meta.dir, "agy-http-bridge.ts")], relayOnly: true });
  const privateEnv = Object.fromEntries(server.env!.map(e => [e.name, e.value]));
  expect(privateEnv).toEqual({ BRAIN_AGY_HTTP_URL: "https://unused.invalid/mcp?key=default", BRAIN_AGY_HTTP_HEADERS: '{"Authorization":"Bearer PRIVATE_TOKEN","X-Default":"fallback"}', BRAIN_AGY_HTTP_TIMEOUT_MS: "120000" });
  expect(JSON.stringify(server.args)).not.toContain("PRIVATE_TOKEN");
  expect(JSON.stringify(server.args)).not.toContain("unused.invalid");
  expect(() => new AgyPipe({ cwd: "/tmp", systemPrompt: "", mcpServers: [server] })).toThrow("requires relay");
  expect(() => translateAgyMcpConfig(config, undefined, { ...env, TOKEN: undefined })).toThrow("agy MCP server 'remote-x': unresolved variable 'TOKEN'");
  expect(() => translateAgyMcpConfig(config, undefined, { ...env, ENDPOINT: undefined })).toThrow("agy MCP server 'remote-x': unresolved variable 'ENDPOINT'");
});

for (const field of ["url", "header"]) test(`HTTP ${field} rejects malformed and nested placeholders without leaking secrets`, () => {
  for (const value of ["${A:-${B}}", "${A"]) {
    const config = { mcpServers: { remote: { type: "http", url: field === "url" ? value : "https://unused.invalid", headers: { Authorization: field === "header" ? value : "secret" } } } };
    expect(() => translateAgyMcpConfig(config, undefined, { BRAIN_AGY_MCP_RELAY: "on" })).toThrow("agy MCP server 'remote': malformed or nested placeholder");
  }
});

test("HTTP validation is private and legacy SSE has a distinct omission reason", () => {
  const env = { BRAIN_AGY_MCP_RELAY: "on" };
  for (const spec of [{ url: "not a url?secret" }, { url: "file:///secret" }, { url: "https://unused.invalid", headers: { Authorization: "secret\nvalue" } }]) {
    expect(() => translateAgyMcpConfig({ mcpServers: { remote: { type: "http", ...spec } } }, undefined, env)).toThrow("agy MCP server 'remote': invalid HTTP url or headers");
  }
  expect(() => translateAgyMcpConfig({ mcpServers: { "bad.name": { type: "http", url: "https://unused.invalid" } } }, undefined, env)).toThrow("invalid MCP server name 'bad.name'");
  const logs: any[] = [];
  expect(translateAgyMcpConfig({ mcpServers: { legacy: { type: "sse", url: "https://unused.invalid" }, unknown: { type: "other" } } }, e => logs.push(e), env)).toEqual([]);
  expect(logs.map(e => e.reason)).toEqual(["legacy_sse_unsupported", "not_stdio"]);
});

test("human brain server is rejected as reserved only when control proxy is enabled", () => {
  const config = JSON.stringify({ mcpServers: { brain: { command: "human-server" } } });
  expect(() => loadAgyMcpServers([config], "/tmp", () => {}, {}, true)).toThrow("name reserved");
  expect(loadAgyMcpServers([config], "/tmp", () => {}, {}, false)[0].name).toBe("brain");
});


test("createHeadPipe forwards AGY_CLI_AUTO_COMPACT_OVERRIDE into the agy child process environment", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-compact-env-"));
  const out = join(dir, "env.txt");
  const fake = join(dir, "fake-agy.sh");
  writeFileSync(fake, `#!/bin/sh\nprintf '%s' "$AGY_CLI_AUTO_COMPACT_OVERRIDE" > "${out}"\nexit 1\n`, { mode: 0o700 });
  try {
    const head = resolveHead("agy", { BRAIN_AGY_BIN: fake, BRAIN_AGY_CONTEXT: "1000000" });
    const pipe = createHeadPipe(head, { model: "", systemPrompt: "test", cwd: dir });
    await pipe.start().catch(() => {});
    await pipe.stop(0).catch(() => {});
    expect(readFileSync(out, "utf8")).toBe("950K");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

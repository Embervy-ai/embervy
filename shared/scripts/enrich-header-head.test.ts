import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "header-head-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));
mkdirSync(join(home, "shared/subagents"), { recursive: true });
const system = "Write the header.\n---\nReturn nothing else.";
const prompt = "# [Input]\nTranscript:\nSome text";
const header = "# [Input]\nTHEMES=testing";
writeFileSync(join(home, "shared/subagents/auto-rag-header.md"), `---\nmodel: other\ndescription: Test\n---\n\n${system}\n`);

async function run(head: string, endpoint = "", extra: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "enrich-header-head.ts")], {
    cwd: home, env: { PATH: process.env.PATH, HOME: home, EMBERVY_HOME: home,
      EMBERVY_ENRICH_HEAD: head, EMBERVY_ENRICH_ENDPOINT: endpoint, EMBERVY_ENRICH_API_KEY: "test-key",
      EMBERVY_ENRICH_MODEL: "model[1m]", ...extra },
    stdin: new Blob([prompt]), stdout: "pipe", stderr: "pipe", timeout: 4000,
  });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out, err };
}

for (const head of ["api", "gpt", "grok", "kimi", "glm", "minimax"]) test(`${head} sends the house prompt and reads text only`, async () => {
  const messages = ["kimi", "glm", "minimax"].includes(head);
  const requests: { method: string; path: string; headers: Headers; body: unknown }[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    requests.push({ method: req.method, path: new URL(req.url).pathname, headers: req.headers, body: await req.json() });
    const content = [
      { type: "text", text: "```markdown\n# [Input]" }, { type: "thinking", text: "private" },
      { type: "text", text: "THEMES=testing\n```" },
    ];
    if (messages) return Response.json({ content });
    return Response.json({ choices: [{ message: { content: head === "gpt" ? "```\n" + header + "\n```" : content } }] });
  } });
  try {
    const path = messages ? "/base///" : "/custom/completions";
    const result = await run(head, `http://127.0.0.1:${server.port}${path}`);
    expect(result).toEqual({ code: 0, out: header + "\n", err: "" });
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.method).toBe("POST");
    expect(req.path).toBe(messages ? "/base/v1/messages" : path);
    expect(req.headers.get("content-type")).toBe("application/json");
    expect(req.headers.get("authorization")).toBe("Bearer test-key");
    expect(req.headers.get("anthropic-version")).toBe(messages ? "2023-06-01" : null);
    expect(req.headers.get("x-api-key")).toBe(messages ? "test-key" : null);
    const user = { role: "user", content: prompt };
    expect(req.body).toEqual(messages ? { model: "model", max_tokens: 8192, system, messages: [user], ...(head === "kimi" ? { output_config: { effort: "low" } } : {}) }
      : { model: "model", messages: [{ role: "system", content: system }, user], stream: false });
  } finally { server.stop(true); }
});

test("missing settings and unknown heads fail without making a request", async () => {
  let requests = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { requests++; return new Response(); } });
  try {
    for (const [head, reason] of [["api", "endpoint"], ["glm", "API key"], ["kimi", "API key"], ["minimax", "API key"], ["unknown", "Unknown"]] as const) {
      const result = await run(head, head === "api" ? "" : server.url.href, { EMBERVY_ENRICH_API_KEY: "" });
      expect(result.code).toBe(2);
      expect(result.out).toBe("");
      expect(result.err).toContain(reason);
    }
    expect(requests).toBe(0);
  } finally { server.stop(true); }
});

for (const status of [500, 307]) test(`HTTP ${status} does not retry, redirect or expose remote diagnostics`, async () => {
  const paths: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    const path = new URL(req.url).pathname;
    paths.push(path);
    return new Response("private test-key", { status, headers: path === "/" ? { Location: "/other" } : {} });
  } });
  try {
    const result = await run("api", server.url.href);
    expect(result.code).toBe(2);
    expect(result.out).toBe("");
    expect(result.err).toContain(`HTTP ${status}`);
    expect(result.err).not.toContain("test-key");
    expect(paths).toEqual(["/"]);
  } finally { server.stop(true); }
});

test("messages API endpoints that already end in /v1 do not duplicate /v1", async () => {
  const paths: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    paths.push(new URL(req.url).pathname);
    return Response.json({ content: [{ type: "text", text: header }] });
  } });
  try {
    for (const head of ["kimi", "glm", "minimax"]) {
      const result = await run(head, `http://127.0.0.1:${server.port}/coding/v1/`);
      expect(result).toEqual({ code: 0, out: header + "\n", err: "" });
    }
    expect(paths).toEqual(Array(3).fill("/coding/v1/messages"));
  } finally { server.stop(true); }
});

test("ACP uses isolated directories, denies tools and collects only current message chunks", async () => {
  const binary = join(home, "client");
  writeFileSync(binary, `#!/usr/bin/env python3
import json, os, sys

def send(**fields):
    print(json.dumps(dict(jsonrpc='2.0', **fields)), flush=True)

def chunk(session, kind, text):
    send(method='session/update', params=dict(sessionId=session, update=dict(sessionUpdate=kind, content=dict(type='text', text=text))))

record = dict(argv=sys.argv[1:], procCwd=os.getcwd(), settings={})
for line in sys.stdin:
    request = json.loads(line)
    method, params = request['method'], request['params']
    result = {}
    if method == 'initialize':
        result = dict(protocolVersion=1)
    elif method == 'session/new':
        record['session'] = params
        result = dict(sessionId='active')
    elif method == 'session/set_config_option':
        record['settings'][params['configId']] = params['value']
    elif method == 'session/prompt':
        record['prompt'] = params['prompt']
        send(id=99, method='session/request_permission', params=dict(sessionId='active', options=[dict(kind='allow_once', optionId='yes'), dict(kind='reject_once', optionId='no')]))
        record['permission'] = json.loads(sys.stdin.readline())['result']
        with open(os.path.join(os.environ['HOME'], 'record.json'), 'w') as f:
            json.dump(record, f)
        chunk('other', 'agent_message_chunk', 'wrong session')
        chunk('active', 'agent_thought_chunk', 'private')
        chunk('active', 'agent_message_chunk', '# [Input]\\nTHE')
        chunk('active', 'agent_message_chunk', 'MES=testing')
        result = dict(stopReason='end_turn')
    send(id=request['id'], result=result)
`, { mode: 0o700 });
  const result = await run("agy", "", { EMBERVY_ENRICH_AGY_BIN: binary, EMBERVY_ENRICH_MODEL: "selected",
    EMBERVY_ENRICH_AGY_GEMINI_DIR: "/config dir", EMBERVY_ENRICH_AGY_APP_DATA_DIR: "/app data" });
  expect(result).toEqual({ code: 0, out: header + "\n", err: "" });
  const record = JSON.parse(readFileSync(join(home, "record.json"), "utf8"));
  expect(record.argv).toEqual(["acp", "--gemini-dir", "/config dir", "--app-data-dir", "/app data"]);
  expect(record.session.cwd).not.toBe(home);
  expect(record.procCwd).toBe(record.session.cwd);
  expect(existsSync(record.session.cwd)).toBe(false);
  expect(record.session.mcpServers).toEqual([]);
  expect(record.session._meta.antigravity.systemPrompt.append).toBe(system);
  expect(record.settings).toMatchObject({ model: "selected", thought_level: "low" });
  expect(record.permission).toEqual({ outcome: { outcome: "selected", optionId: "no" } });
  expect(record.prompt).toEqual([{ type: "text", text: prompt }]);
});

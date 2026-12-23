import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const endpoints = {
  "/health": "memory.url",
  "/mcp": "memory.key",
  "/": "rag.url",
  "/list": "rag.token",
};
type Check = { id: string; status: string; detail: string };
type Reply = number | "disconnect";

async function run(replies: readonly Reply[], offline = false) {
  const counts: Record<string, number> = {};
  const server = createServer(async (req, res) => {
    const path = req.url!;
    const attempt = counts[path] = (counts[path] ?? 0) + 1;
    const reply = replies[attempt - 1] ?? 200;
    if (reply === "disconnect") {
      req.socket.destroy();
      return;
    }
    if (reply !== 200) {
      if (reply === 302) res.setHeader("Location", path);
      res.writeHead(reply).end();
      return;
    }
    if (path === "/health") res.end(JSON.stringify({ ok: true, version: "1" }));
    else if (req.headers.authorization !== "Bearer [redacted]") res.writeHead(401).end();
    else if (path === "/mcp" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      if (JSON.parse(body).method !== "tools/list") res.writeHead(400).end();
      else res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }));
    } else if (path === "/") res.end("RAG API\n");
    else if (path === "/list") res.end(JSON.stringify({ files: [] }));
    else res.writeHead(404).end();
  });
  const home = mkdtempSync(join(tmpdir(), "doctor-retry-"));
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "embervy-doctor.ts"), "--startup", ...(offline ? ["--offline"] : [])], {
      cwd: home, stdout: "pipe", stderr: "pipe", timeout: 4_000,
      env: { PATH: process.env.PATH!, HOME: home, EMBERVY_HOME: home, EMBERVY_DOCTOR_RETRY_DELAY_MS: "5",
        EMBERVY_URL: url, EMBERVY_API_KEY: "[redacted]", RAG_URL: url, RAG_AUTH_TOKEN: "[redacted]" },
    });
    const output = await new Response(child.stdout).text();
    await child.exited;
    expect(await new Response(child.stderr).text()).toBe("");
    const checks: Check[] = JSON.parse(output).checks;
    return { counts, checks };
  } finally {
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
}

for (const [replies, result] of [
  [[502, 200], "OK"],
  [[502, 502], "FAIL"],
  [[500, 403], "FAIL"],
  [[599, 200], "OK"],
  [["disconnect", 200], "OK"],
  [["disconnect", "disconnect"], "FAIL"],
  [[200], "OK"],
  [[302], "FAIL"],
  [[401], "FAIL"],
  [[429], "FAIL"],
] as const) {
  test(`core checks report ${result} after ${replies.join(" then ")}`, async () => {
    const { counts, checks } = await run(replies);
    for (const [path, id] of Object.entries(endpoints)) {
      expect(counts[path]).toBe(replies.length);
      const entries = checks.filter(check => check.id === id);
      expect(entries).toHaveLength(1);
      expect(entries[0].status).toBe(result);
      const last = replies.at(-1);
      if (last === "disconnect") expect(entries[0].detail).toMatch(/socket|connection|network/i);
      else if (result === "FAIL") expect(entries[0].detail).toContain(`HTTP ${last}`);
    }
  });
}

test("offline core checks skip all requests", async () => {
  const { counts, checks } = await run([], true);
  expect(counts).toEqual({});
  for (const id of Object.values(endpoints)) expect(checks.find(check => check.id === id)?.status).toBe("SKIP");
});

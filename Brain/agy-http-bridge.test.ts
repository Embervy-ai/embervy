import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { createServer } from "node:net";
import { join } from "node:path";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
async function until(check: () => boolean) {
  const deadline = Date.now() + 4000;
  while (!check()) { if (Date.now() > deadline) throw new Error("Condition timed out"); await Bun.sleep(5); }
}
function server(fetch: (req: Request) => Response | Promise<Response>) {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  cleanups.push(() => { s.stop(true); });
  return s.url.origin + "/mcp?private=QUERY_CANARY";
}
function bridge(url: string, env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [join(import.meta.dir, "agy-http-bridge.ts")], {
    env: { BRAIN_AGY_HTTP_URL: url, BRAIN_AGY_HTTP_HEADERS: '{"Authorization":"Bearer HEADER_CANARY"}', ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const output: any[] = []; let stderr = "";
  createInterface({ input: child.stdout }).on("line", line => output.push(JSON.parse(line)));
  child.stderr.on("data", data => { stderr += data; });
  const exited = new Promise<number | null>(resolve => child.on("close", resolve));
  cleanups.push(async () => { if (child.exitCode === null) child.kill("SIGKILL"); await exited; });
  return { child, output, stderr: () => stderr,
    send: (message: any) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n"),
    finish: async () => { child.stdin.end(); return await exited; },
  };
}
const rpc = (id: any, result: any = {}) => ({ jsonrpc: "2.0", id, result });
function expectPrivate(value: unknown) {
  const text = JSON.stringify(value);
  for (const secret of ["HEADER_CANARY", "QUERY_CANARY", "127.0.0.1"]) expect(text).not.toContain(secret);
}

test("bridge forwards configured headers, JSON objects and arrays as individual lines", async () => {
  const requests: any[] = [];
  const url = server(async req => {
    const message = await req.json(); requests.push({ headers: Object.fromEntries(req.headers), message });
    return Response.json(message.id === 1 ? rpc(1, { ok: true }) : [rpc(2), { jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } }]);
  });
  const b = bridge(url);
  b.send({ id: 1, method: "ping" }); b.send({ id: 2, method: "ping" });
  expect(await b.finish()).toBe(0);
  expect(b.output).toHaveLength(3);
  expect(b.output).toContainEqual(rpc(1, { ok: true }));
  expect(b.output).toContainEqual(rpc(2));
  expect(requests).toHaveLength(2);
  expect(requests[0].headers).toMatchObject({ authorization: "Bearer HEADER_CANARY", "content-type": "application/json", accept: "application/json, text/event-stream" });
  expect(b.stderr()).toBe("");
});

test("SSE emits two events incrementally with multiline data and fragmented CRLF/UTF-8", async () => {
  let controller: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const url = server(() => new Response(new ReadableStream({ start(c) { controller = c; } }), { headers: { "Content-Type": "text/event-stream; charset=utf-8" } }));
  const b = bridge(url);
  b.send({ id: "sse", method: "tools/call" });
  await until(() => !!controller!);
  const first = ': heartbeat\r\nevent: message\r\ndata: {"jsonrpc":"2.0",\r\ndata: "method":"notifications/progress","params":{"text":"λ"}}\r\n\r\n';
  for (const byte of encoder.encode(first)) controller!.enqueue(new Uint8Array([byte]));
  await until(() => b.output.length === 1); // Must not wait for the POST stream to close.
  expect(b.output[0].params.text).toBe("λ");
  controller!.enqueue(encoder.encode(`data: ${JSON.stringify(rpc("sse", { ok: true }))}\n\n`));
  controller!.close();
  expect(await b.finish()).toBe(0);
  expect(b.output).toHaveLength(2);
  expect(b.output[1]).toEqual(rpc("sse", { ok: true }));
  expect(b.stderr()).toBe("");
});

for (const sse of [false, true]) test(`initialize negotiates session/version before next request and DELETE: SSE=${sse}`, async () => {
  const requests: any[] = [];
  const url = server(async req => {
    const message = req.method === "POST" ? await req.json() : null;
    requests.push({ method: req.method, headers: Object.fromEntries(req.headers), message });
    if (req.method === "DELETE") return new Response("ignored", { status: 500 });
    if (message.method === "initialize") {
      const reply = rpc(message.id, { protocolVersion: "2025-03-26", capabilities: {} });
      return new Response(sse ? `data: ${JSON.stringify(reply)}\n\n` : JSON.stringify(reply), { headers: {
        "Content-Type": sse ? "text/event-stream" : "application/json", "Mcp-Session-Id": "session-canary",
      } });
    }
    return message.id === undefined ? new Response(null, { status: 202 }) : Response.json(rpc(message.id));
  });
  const b = bridge(url);
  b.send({ id: 0, method: "initialize" });
  await until(() => b.output.length === 1);
  b.send({ method: "notifications/initialized" }); b.send({ id: 2, method: "ping" });
  expect(await b.finish()).toBe(0);
  expect(b.output).toEqual([rpc(0, { protocolVersion: "2025-03-26", capabilities: {} }), rpc(2)]);
  expect(requests).toHaveLength(4);
  expect(requests[0].headers["mcp-session-id"]).toBeUndefined();
  for (const req of requests.slice(1)) expect(req.headers).toMatchObject({ "mcp-session-id": "session-canary", "mcp-protocol-version": "2025-03-26", authorization: "Bearer HEADER_CANARY" });
  expect(requests.at(-1).method).toBe("DELETE");
  expect(b.stderr()).toBe("");
});

for (const status of [401, 503]) test(`HTTP ${status} is a sanitized id-preserving error; notifications silent; process survives`, async () => {
  const url = server(async req => {
    const m = await req.json();
    return m.method === "ping" ? Response.json(rpc(m.id)) : new Response("HEADER_CANARY QUERY_CANARY", { status, statusText: "HEADER_CANARY" });
  });
  const b = bridge(url);
  b.send({ id: "failed", method: "fail" });
  await until(() => b.output.length === 1);
  expect(b.output[0]).toEqual({ jsonrpc: "2.0", id: "failed", error: { code: -32000, message: `HTTP status ${status}` } });
  b.send({ method: "fail" }); b.send({ id: "alive", method: "ping" });
  expect(await b.finish()).toBe(0);
  expect(b.output).toHaveLength(2); expect(b.output[1]).toEqual(rpc("alive"));
  expectPrivate([b.output, b.stderr()]);
});

test("aborted connections produce errors for ids only and leave the process alive", async () => {
  let count = 0;
  const s = createServer(socket => { count++; socket.destroy(); });
  await new Promise<void>(resolve => s.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => s.close(() => resolve())));
  const b = bridge(`http://127.0.0.1:${(s.address() as any).port}/?QUERY_CANARY`);
  b.send({ id: 0, method: "ping" });
  await until(() => b.output.length === 1);
  expect(b.output[0]).toEqual({ jsonrpc: "2.0", id: 0, error: { code: -32000, message: "TransportError" } });
  b.send({ method: "notifications/initialized" }); b.send({ id: "again", method: "ping" });
  expect(await b.finish()).toBe(0);
  expect(b.output.map(m => m.id)).toEqual([0, "again"]);
  expect(count).toBeGreaterThanOrEqual(3);
  expectPrivate([b.output, b.stderr()]);
});

test("202 and empty notification responses emit nothing", async () => {
  const seen: string[] = [];
  const url = server(async req => {
    const m = await req.json(); seen.push(m.method);
    return new Response(null, { status: m.method === "accepted" ? 202 : 200 });
  });
  const b = bridge(url);
  b.send({ method: "accepted" }); b.send({ method: "empty" });
  expect(await b.finish()).toBe(0);
  expect(seen.sort()).toEqual(["accepted", "empty"]);
  expect(b.output).toEqual([]); expect(b.stderr()).toBe("");
});

test("two requests remain concurrent and finish in reverse order even after stdin EOF", async () => {
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  let started = false;
  const url = server(async req => {
    const m = await req.json();
    if (m.id === 1) { started = true; await slow; }
    return Response.json(rpc(m.id));
  });
  const b = bridge(url);
  b.send({ id: 1, method: "tools/call" });
  await until(() => started);
  b.send({ id: 2, method: "tools/call" });
  const finished = b.finish();
  await until(() => b.output.length === 1);
  expect(b.output[0].id).toBe(2); expect(b.child.exitCode).toBeNull();
  release();
  expect(await finished).toBe(0);
  expect(b.output.map(m => m.id)).toEqual([2, 1]);
});

for (const mode of ["headers", "sse", "json"]) test(`timeout includes response body; bridge remains usable: ${mode}`, async () => {
  const url = server(async req => {
    const m = await req.json();
    if (m.method === "ping") return Response.json(rpc(m.id));
    if (mode === "headers") await Bun.sleep(400);
    return new Response(new ReadableStream({ start(c) {
      if (mode !== "headers") c.enqueue(new TextEncoder().encode(mode === "sse" ? ": heartbeat\n\n" : '{"jsonrpc":'));
    } }), { headers: { "Content-Type": mode === "json" ? "application/json" : "text/event-stream" } });
  });
  const b = bridge(url, { BRAIN_AGY_HTTP_TIMEOUT_MS: "100" });
  b.send({ id: "timeout", method: "hang" });
  await until(() => b.output.length === 1);
  expect(b.output[0]).toEqual({ jsonrpc: "2.0", id: "timeout", error: { code: -32000, message: "TimeoutError" } });
  b.send({ method: "hang" }); b.send({ id: "alive", method: "ping" });
  expect(await b.finish()).toBe(0);
  expect(b.output).toHaveLength(2); expect(b.output[1]).toEqual(rpc("alive"));
  expectPrivate([b.output, b.stderr()]);
});

test("invalid response and redirect errors never echo endpoint credentials or bodies", async () => {
  let redirected = false;
  const target = server(() => { redirected = true; return Response.json({}); });
  const url = server(async req => {
    const m = await req.json();
    return m.method === "redirect" ? Response.redirect(target) : new Response("HEADER_CANARY QUERY_CANARY", { headers: { "Content-Type": "application/json" } });
  });
  const b = bridge(url);
  b.send({ id: "bad-json", method: "ping" }); b.send({ id: "redirect", method: "redirect" });
  expect(await b.finish()).toBe(0);
  expect(b.output).toHaveLength(2);
  expect(b.output.every(m => m.error.code === -32000)).toBe(true);
  expect(redirected).toBe(false);
  expectPrivate([b.output, b.stderr()]);
});

test("failed initialize does not negotiate headers or create a session to delete", async () => {
  const seen: any[] = [];
  const url = server(async req => {
    const m = await req.json(); seen.push({ method: req.method, headers: Object.fromEntries(req.headers) });
    return Response.json(m.method === "initialize" ? { jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Rejected" } } : rpc(m.id),
      { headers: { "Mcp-Session-Id": "not-negotiated" } });
  });
  const b = bridge(url);
  b.send({ id: null, method: "initialize" });
  await until(() => b.output.length === 1);
  expect(b.output[0].id).toBeNull(); expect(b.output[0].error.code).toBe(-32602);
  b.send({ id: 2, method: "ping" });
  expect(await b.finish()).toBe(0);
  expect(seen).toHaveLength(2);
  expect(seen.every(r => r.method === "POST" && !r.headers["mcp-session-id"] && !r.headers["mcp-protocol-version"])).toBe(true);
});

test("DELETE cleanup is bounded by the configured timeout and its failure is silent", async () => {
  let deleted = false;
  const url = server(async req => {
    if (req.method === "DELETE") { deleted = true; await Bun.sleep(400); return new Response(null, { status: 204 }); }
    const m = await req.json();
    return Response.json(rpc(m.id, { protocolVersion: "2025-03-26" }), { headers: { "Mcp-Session-Id": "session" } });
  });
  const b = bridge(url, { BRAIN_AGY_HTTP_TIMEOUT_MS: "100" });
  b.send({ id: 1, method: "initialize" });
  expect(await b.finish()).toBe(0);
  expect(deleted).toBe(true); expect(b.output).toHaveLength(1); expect(b.stderr()).toBe("");
});

test("invalid private configuration fails without logging its values", async () => {
  const b = bridge("invalid?QUERY_CANARY", { BRAIN_AGY_HTTP_HEADERS: "HEADER_CANARY" });
  expect(await b.finish()).toBe(1);
  expect(b.output).toEqual([]); expect(b.stderr()).toBe("ConfigurationError\n");
});

test("a reply-shaped answer to a notification is dropped; server notifications on the same response still pass", async () => {
  const url = server(async req => {
    const message = await req.json();
    if (message.method === "notifications/initialized") return Response.json({ jsonrpc: "2.0", error: { code: -32601, message: "Method not found" } });
    if (message.method === "notifications/other") return Response.json([{ jsonrpc: "2.0", id: null, error: { code: -32601, message: "x" } }, { jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } }]);
    return Response.json(rpc(message.id, { ok: true }));
  });
  const b = bridge(url);
  b.send({ method: "notifications/initialized" }); b.send({ method: "notifications/other" }); b.send({ id: 7, method: "ping" });
  await until(() => b.output.some(item => item.id === 7));
  expect(await b.finish()).toBe(0);
  expect(b.output.filter(item => item.error)).toEqual([]);
  expect(b.output.filter(item => item.method === "notifications/progress")).toHaveLength(1);
  expect(b.output.find(item => item.id === 7)?.result).toEqual({ ok: true });
});

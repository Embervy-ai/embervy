/** Private, single-file stdio to Streamable HTTP MCP bridge. No credentials in argv. */
import { createInterface } from "node:readline";

type Rpc = { jsonrpc: "2.0"; id?: string | number | null; method?: string; result?: any; error?: unknown };
class BridgeError extends Error {}

async function main(): Promise<void> {
  const url = process.env.BRAIN_AGY_HTTP_URL ?? "";
  const configured = JSON.parse(process.env.BRAIN_AGY_HTTP_HEADERS ?? "{}");
  const timeoutMs = Number(process.env.BRAIN_AGY_HTTP_TIMEOUT_MS ?? "120000");
  const parsed = new URL(url);
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password ||
      !configured || typeof configured !== "object" || Array.isArray(configured) ||
      Object.values(configured).some(value => typeof value !== "string") ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) throw new Error();
  const baseHeaders = new Headers(configured);
  let sessionId: string | undefined, protocolVersion: string | undefined;
  const headers = () => {
    const result = new Headers(baseHeaders);
    result.set("Content-Type", "application/json");
    result.set("Accept", "application/json, text/event-stream");
    if (sessionId) result.set("Mcp-Session-Id", sessionId);
    if (protocolVersion) result.set("MCP-Protocol-Version", protocolVersion);
    return result;
  };
  const write = (message: unknown) => process.stdout.write(JSON.stringify(message) + "\n");
  const active = new Set<Promise<void>>();
  async function post(message: Rpc): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const hasId = Object.hasOwn(message, "id");
    let answered = false;
    try {
      // Redirects are not followed: fixed credentials belong only to this endpoint.
      const response = await fetch(url, { method: "POST", headers: headers(), body: JSON.stringify(message),
        signal: controller.signal, redirect: "error" });
      if (!response.ok) {
        await response.body?.cancel();
        throw new BridgeError(`HTTP status ${response.status}`);
      }
      if (response.status === 202) { await response.body?.cancel(); return; }
      const emit = (value: unknown) => {
        for (const item of Array.isArray(value) ? value : [value]) {
          if (!item || typeof item !== "object" || item.jsonrpc !== "2.0") continue;
          // A notification has no reply. Some servers answer one with an id-less
          // error; passing that on makes strict clients drop the whole server.
          if (!hasId && typeof item.method !== "string") continue;
          const reply = hasId && item.id === message.id && (Object.hasOwn(item, "result") || Object.hasOwn(item, "error"));
          if (reply) {
            answered = true;
            if (message.method === "initialize" && Object.hasOwn(item, "result") && !Object.hasOwn(item, "error")) {
              sessionId = response.headers.get("Mcp-Session-Id") ?? undefined;
              if (typeof item.result?.protocolVersion === "string") protocolVersion = item.result.protocolVersion;
            }
          }
          write(item);
        }
      };
      const decode = (text: string) => {
        try { emit(JSON.parse(text)); }
        catch { throw new BridgeError("InvalidResponse"); }
      };
      const type = response.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
      if (type === "text/event-stream" && response.body) {
        // Decode incrementally, including UTF-8 and CR/LF split across chunks.
        // Explicit cancellation also wakes readers on runtimes where fetch abort
        // alone does not settle an already-open response stream.
        const reader = response.body.getReader(), decoder = new TextDecoder();
        const abort = () => { void reader.cancel().catch(() => {}); };
        controller.signal.addEventListener("abort", abort, { once: true });
        let data: string[] = [], buffer = "";
        const dispatch = () => { if (data.length) decode(data.join("\n")); data = []; };
        const line = (value: string) => {
          if (value === "") dispatch();
          else if (value === "data") data.push("");
          else if (value.startsWith("data:")) data.push(value.slice(5).replace(/^ /, ""));
        };
        const consume = (final: boolean) => {
          let index: number;
          while ((index = buffer.search(/[\r\n]/)) !== -1) {
            if (!final && buffer[index] === "\r" && index === buffer.length - 1) break;
            const width = buffer[index] === "\r" && buffer[index + 1] === "\n" ? 2 : 1;
            line(buffer.slice(0, index)); buffer = buffer.slice(index + width);
          }
          if (final && buffer) { line(buffer); buffer = ""; }
        };
        try {
          if (controller.signal.aborted) abort();
          while (!controller.signal.aborted) {
            const { done, value } = await reader.read();
            buffer += decoder.decode(value, { stream: !done });
            consume(done);
            if (done) break;
          }
          if (controller.signal.aborted) throw new BridgeError("TimeoutError");
          dispatch();
        } finally {
          controller.signal.removeEventListener("abort", abort);
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      } else {
        const text = await response.text();
        if (text.trim()) {
          if (type !== "application/json") throw new BridgeError("InvalidResponse");
          decode(text);
        }
      }
    } catch (error) {
      // Never forward fetch/parser exception messages, status text, URLs or bodies.
      if (hasId && !answered) write({ jsonrpc: "2.0", id: message.id,
        error: { code: -32000, message: controller.signal.aborted ? "TimeoutError"
          : error instanceof BridgeError ? error.message : "TransportError" } });
    } finally { clearTimeout(timer); }
  }
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of input) {
    let message: Rpc;
    try { message = JSON.parse(line); } catch { continue; }
    if (!message || typeof message !== "object" || Array.isArray(message)) continue;
    const task = post(message);
    active.add(task);
    void task.finally(() => active.delete(task));
  }
  await Promise.all(active);
  if (sessionId) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, { method: "DELETE", headers: headers(), signal: controller.signal, redirect: "error" });
      await response.body?.cancel();
    } catch { /* Session cleanup is best effort. */ }
    finally { clearTimeout(timer); }
  }
}

if (import.meta.main) {
  main().catch(() => { process.stderr.write("ConfigurationError\n"); process.exitCode = 1; });
}

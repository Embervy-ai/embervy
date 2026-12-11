// Exposes local control tools through a stdio MCP proxy.

import { STATUS_TOOL_ACCOUNT_WORD } from "./account";
import { HOUSE_TOOL_NAMES } from "./resident-tools";
import { tr } from "./texts";
import { webToolDefs } from "./web-tools";
import { appendFileSync } from "node:fs";
import { APPROVAL_LIFETIME_MS, approvalFailure, type ApprovalOutcome } from "./app-channel";

// Application deadlines remain authoritative for HTTP calls that may wait for a person.
export function deadlineFetch(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): ReturnType<typeof fetch> {
  return fetch(input, { ...init, timeout: false });
}

const CONTROL_URL = `http://127.0.0.1:${process.env.BRAIN_CONTROL_PORT ?? "3910"}/tool`;
const CONTROL_TOKEN = process.env.BRAIN_CONTROL_TOKEN;

export const TOOLS = [
  { name: "pins", get description() { return tr("List active pins."); }, inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "pin", get description() { return tr("Pin a note to yourself: agreements such as a date tonight survive cuts and head switches. TTL default end_of_day, max 20 pins."); }, inputSchema: { type: "object", properties: { text: { type: "string" }, ttl: { type: "string", get description() { return tr("e.g. end_of_day, eod, 2h, 45m, YYYY-MM-DD HH:MM"); } } }, required: ["text"] } },
  { name: "unpin", get description() { return tr("Remove a pin by id."); }, inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
  { name: "status", get description() { return tr`Your state: head, model (ordered/served), effort, window, cut threshold, ${tr(STATUS_TOOL_ACCOUNT_WORD)}drift.`; }, inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "effort", get description() { return tr("View or set your reasoning effort: low | medium | high | xhigh | max | default (= model default). Raise it before a difficult task, then lower it again. Applies from the next model call, even during a turn; no restart, history stays, as does the cache on Opus 5.5. Persists across cuts and restarts. Without level: current state."); }, inputSchema: { type: "object", properties: { level: { type: "string", enum: ["low", "medium", "high", "xhigh", "max", "default"] } }, additionalProperties: false } },
  { name: "approve", get description() { return tr("Permission prompt tool (called by Claude Code, not manually): presents an approval card in the app and waits for the person's decision."); }, inputSchema: { type: "object", properties: { tool_name: { type: "string" }, input: { type: "object" }, tool_use_id: { type: "string" } }, required: ["tool_name"] } },
];

export function toolsFor(env: Record<string, string | undefined> = process.env): Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> {
  const web = new Set((env.BRAIN_MCP_WEB_TOOLS ?? "").split(",").map((name) => name.trim()));
  const defs = webToolDefs({ search: web.has("web_search"), fetch: web.has("web_fetch"), render: env.BRAIN_MCP_WEB_RENDER === "1" });
  return [...TOOLS, ...defs.map((def) => ({ name: def.function.name, description: def.function.description, inputSchema: def.function.parameters }))];
}

// Approval waits for a person; web rendering may need to start a browser first.
export function callTimeoutMs(name: string, env: Record<string, string | undefined> = process.env): number {
  const ms = (key: string, fallback: number) => {
    const value = Number(env[key]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  if (name === "approve") return APPROVAL_LIFETIME_MS;
  if (name === "web_fetch") return Math.max(150_000, ms("BRAIN_WEB_FETCH_TIMEOUT_MS", 20_000) + 2 * ms("BRAIN_WEB_BROWSER_TIMEOUT_MS", 100_000) + 10_000);
  if (name === "web_search") return Math.max(60_000, ms("BRAIN_WEB_SEARCH_TIMEOUT_MS", 20_000) + 10_000);
  return 30_000;
}

function reply(id: unknown, result: unknown): void {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}
function replyError(id: unknown, code: number, message: string): void {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n");
}

export async function callControl(name: string, args: unknown, fetchImpl: typeof fetch = fetch, opts: {
  signal?: AbortSignal; timeoutMs?: number; log?: (event: Record<string, unknown>) => void;
} = {}): Promise<{ text: string; isError: boolean }> {
  const started = Date.now();
  // The approval handler owns the card deadline, including any deadline returned by the app.
  const deadline = (name === "approve" || HOUSE_TOOL_NAMES.has(name)) && opts.timeoutMs === undefined ? undefined : AbortSignal.timeout(opts.timeoutMs ?? callTimeoutMs(name));
  const signal = opts.signal && deadline ? AbortSignal.any([opts.signal, deadline]) : opts.signal ?? deadline;
  const deny = (outcome: ApprovalOutcome, error?: unknown) => {
    const event = { type: "approval_transport_end", decision: "deny", outcome, wait_ms: Date.now() - started };
    if (opts.log) opts.log(event);
    else if (process.env.BRAIN_APPROVAL_LOG) {
      try { appendFileSync(process.env.BRAIN_APPROVAL_LOG, JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n"); }
      catch { /* Logging must not prevent a fail-closed response. */ }
    }
    return { text: JSON.stringify({ behavior: "deny", message: approvalFailure(outcome) + (outcome === "unreachable" && error ? `: ${error}` : "") }), isError: false };
  };
  let reached = false;
  try {
    const res = await fetchImpl(CONTROL_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(CONTROL_TOKEN ? { authorization: `Bearer ${CONTROL_TOKEN}` } : {}),
      },
      body: JSON.stringify({ name, args }),
      signal, timeout: false,
    });
    reached = true;
    const body: any = await res.json().catch(() => null);
    if (name === "approve") {
      let answer: any;
      try { answer = JSON.parse(body?.text); } catch { /* Invalid responses deny permission. */ }
      if (!res.ok || !body?.ok || !["allow", "deny"].includes(answer?.behavior)) return deny("invalid");
    }
    if (body?.ok && typeof body.text === "string") return { text: body.text, isError: body.isError === true };
    return { text: `error: ${body?.error ?? `HTTP ${res.status}`}`, isError: true };
  } catch (err: any) {
    if (name === "approve") {
      const description = `${err?.name} ${err?.code} ${err?.message}`;
      const refused = /ECONNREFUSED|ConnectionRefused|Unable to connect|ENOTFOUND|EAI_AGAIN/i.test(description);
      const outcome: ApprovalOutcome = deadline?.aborted ? "expired"
        : opts.signal?.aborted ? "disconnected"
        : !reached && refused ? "unreachable"
        : reached || /timeout|timed out|ECONNRESET|EPIPE|closed|socket/i.test(description) ? "disconnected" : "unreachable";
      return deny(outcome, err?.message ?? err);
    }
    return { text: tr`error: Brain endpoint unreachable (${err?.message ?? err}) — is Brain running?`, isError: true };
  }
}

async function handle(msg: any): Promise<void> {
  const { id, method, params } = msg;
  if (method === "initialize") {
    reply(id, {
      protocolVersion: params?.protocolVersion ?? "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "brain", version: "1.0.0" },
    });
    return;
  }
  if (String(method ?? "").startsWith("notifications/")) return;
  if (method === "ping") { reply(id, {}); return; }
  if (method === "tools/list") { reply(id, { tools: toolsFor() }); return; }
  if (method === "tools/call") {
    const name = String(params?.name ?? "");
    const { text, isError } = await callControl(name, params?.arguments ?? {});
    reply(id, { content: [{ type: "text", text }], isError });
    return;
  }
  if (id !== undefined) replyError(id, -32601, `method not found: ${method}`);
}

if (import.meta.main) {
  let buffer = "";
  process.stdin.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let idx: number;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      try { void handle(JSON.parse(line)); } catch { /* broken line: ignore */ }
    }
  });
  process.stdin.on("end", () => process.exit(0));
}

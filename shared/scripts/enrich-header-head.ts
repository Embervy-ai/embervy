import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const env = process.env;
const head = env.EMBERVY_ENRICH_HEAD;
const model = env.EMBERVY_ENRICH_MODEL ?? "";

// Only local diagnostics are safe to print. Remote errors may echo input or credentials.
class HeaderError extends Error {}

async function systemPrompt(): Promise<string> {
  const home = env.EMBERVY_HOME;
  if (!home) throw new HeaderError("Missing home directory");
  const definition = await Bun.file(join(home, "shared/subagents/auto-rag-header.md")).text().catch(() => "");
  const prompt = /^---\n[\s\S]*?\n---\n([\s\S]*)$/.exec(definition.replace(/\r\n?/g, "\n"))?.[1]?.trim();
  if (!prompt) throw new HeaderError("Cannot read the header agent prompt");
  return prompt;
}

async function httpHeader(system: string, prompt: string, messagesApi: boolean): Promise<string> {
  const endpoint = env.EMBERVY_ENRICH_ENDPOINT?.trim();
  const key = env.EMBERVY_ENRICH_API_KEY?.trim();
  if (!endpoint || !/^https?:\/\//i.test(endpoint)) throw new HeaderError("Missing or invalid endpoint");
  if (!key && (messagesApi || head === "grok")) throw new HeaderError("Missing API key");
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (key) headers.Authorization = `Bearer ${key}`;
  const user = { role: "user", content: prompt };
  let url = endpoint;
  if (messagesApi) {
    url = `${endpoint.replace(/\/+$/, "").replace(/\/v1$/, "")}/v1/messages`;
    headers["anthropic-version"] = "2023-06-01";
    headers["x-api-key"] = key!;
  }
  const body = messagesApi
    // These models may think first, and thinking counts against max_tokens.
    ? { model: model.replace(/\[[^\]]+\]$/, ""), max_tokens: 8192, system, messages: [user], ...(head === "kimi" ? { output_config: { effort: "low" } } : {}) }
    : { model: model.replace(/\[1m\]$/, ""), messages: [{ role: "system", content: system }, user], stream: false };
  // A redirect must not forward the transcript to another endpoint.
  const response = await fetch(url, { method: "POST", headers, body: JSON.stringify(body),
    redirect: "manual", signal: AbortSignal.timeout(80_000) });
  if (!response.ok) throw new HeaderError(`Endpoint returned HTTP ${response.status}`);
  const data = await response.json() as { content?: unknown; choices?: { message?: { content?: unknown } }[] };
  const content = messagesApi ? data?.content : data?.choices?.[0]?.message?.content;
  if (!messagesApi && typeof content === "string") return content;
  if (!Array.isArray(content)) throw new HeaderError("Missing response content");
  return content.filter(block => block?.type === "text" && typeof block.text === "string")
    .map(block => block.text).join("\n");
}

async function acpHeader(system: string, prompt: string): Promise<string> {
  const { AgyAcp, AcpRpcError, AgyAuthenticationError } = await import("../../Brain/agy-acp");
  // enrich-header.sh enters EMBERVY_HOME before launching this helper; give ACP
  // an empty temporary directory so it never loads house files as workspace context.
  const cwd = mkdtempSync(join(tmpdir(), "embervy-header-acp-"));
  let sessionId: string | undefined;
  const chunks: string[] = [];
  const client = new AgyAcp({
    cwd, binary: env.EMBERVY_ENRICH_AGY_BIN || "agy",
    geminiDir: env.EMBERVY_ENRICH_AGY_GEMINI_DIR, appDataDir: env.EMBERVY_ENRICH_AGY_APP_DATA_DIR,
    onRequest(method, params) {
      if (method !== "session/request_permission") throw new AcpRpcError(-32601, "Method not supported");
      const deny = params?.options?.find((option: any) =>
        ["reject_once", "reject_always"].includes(option?.kind) && typeof option.optionId === "string");
      return { outcome: deny ? { outcome: "selected", optionId: deny.optionId } : { outcome: "cancelled" } };
    },
    onNotification(method, params) {
      if (method !== "session/update" || !sessionId || params?.sessionId !== sessionId) return;
      const update = params.update;
      if (update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" && typeof update.content.text === "string") {
        chunks.push(update.content.text);
      }
    },
  });
  const deadline = Date.now() + 80_000;
  const request = (method: string, params: unknown) => client.request(method, params, { timeoutMs: Math.max(1, deadline - Date.now()) });
  try {
    client.start();
    await request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const session = await request("session/new", { cwd, mcpServers: [],
      _meta: { antigravity: { systemPrompt: { append: system } } } });
    sessionId = session?.sessionId;
    if (typeof sessionId !== "string" || !sessionId) throw new HeaderError("Missing ACP session");
    const configure = (configId: string, value: string) => request("session/set_config_option", { sessionId, configId, value });
    if (model) await configure("model", model);
    try { await configure("thought_level", "low"); }
    catch (error) {
      // Some models do not expose an effort setting.
      if (!(error instanceof AcpRpcError) || error instanceof AgyAuthenticationError) throw error;
    }
    const result = await request("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] });
    if (result?.stopReason && result.stopReason !== "end_turn") throw new HeaderError("Incomplete ACP response");
    return chunks.join("");
  } finally {
    await client.stop();
    try { rmSync(cwd, { recursive: true, force: true }); } catch {}
  }
}

async function main(): Promise<void> {
  const system = await systemPrompt();
  const prompt = await Bun.stdin.text();
  let answer: string;
  switch (head) {
    case "gpt": case "api": case "grok": answer = await httpHeader(system, prompt, false); break;
    case "kimi": case "glm": case "minimax": answer = await httpHeader(system, prompt, true); break;
    case "agy": answer = await acpHeader(system, prompt); break;
    default: throw new HeaderError("Unknown enrichment head");
  }
  const header = answer.trim().replace(/^```(?:markdown)?[ \t]*\r?\n/i, "").replace(/\r?\n```$/, "").trim();
  if (!header) throw new HeaderError("Empty header response");
  console.log(header);
}

main().catch(error => {
  const reason = error instanceof HeaderError ? error.message : head === "agy" ? "ACP request failed" : "Endpoint request failed";
  console.error(`Header enrichment: ${reason}; keeping original.`);
  process.exitCode = 2;
});

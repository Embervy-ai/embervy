import { readFileSync, statSync } from "node:fs";
import { resolve, dirname } from "node:path";
import type { AgyMcpServer } from "./agy-pipe";
import { toolsFor, callControl } from "./brain-mcp";
import { createInterface } from "node:readline";
import { HOUSE_TOOL_NAMES } from "./resident-tools";

/** Brain supplies a snapshot of its actual API definitions, not a second schema catalog.
 * This private launch setting stays on the house side of the relay. Execution is
 * independently gated by the live head at the authenticated control endpoint. */
export function agyHouseTools(env: Record<string, string | undefined>) {
  if (env.BRAIN_AGY_HOUSE_TOOLS !== "on") return [];
  let defs: any;
  try { defs = JSON.parse(env.BRAIN_AGY_HOUSE_TOOL_DEFS ?? "[]"); } catch { return []; }
  if (!Array.isArray(defs)) return [];
  return defs.filter(def => HOUSE_TOOL_NAMES.has(def?.function?.name)).map(def => ({
    name: def.function.name,
    description: `${def.function.description} Runs in the house, using the house's files and shell, not the program's.`,
    inputSchema: def.function.parameters,
  }));
}

/** Reuse Brain's proxy and web tools, with no Claude effort vocabulary or
 * approval-card tool advertised to this program. Tool execution stays in Brain. */
export function agyBrainTools(env: Record<string, string | undefined> = process.env) {
  return [...toolsFor(env), ...agyHouseTools(env)].filter(tool => tool.name !== "approve").map(tool => {
    if (tool.name === "effort") return { ...tool,
      description: "Read or set thought_level. Values are passed unchanged and validated by the program. Use default to reset.",
      inputSchema: { type: "object", properties: { level: { type: "string" } }, additionalProperties: false },
    };
    if (tool.name === "status") return { ...tool, description: "Read head, program version and context window status." };
    return tool;
  });
}

if (import.meta.main) {
  const reply = (id: unknown, result: unknown) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  const input = createInterface({ input: process.stdin });
  input.on("line", async line => {
    let message: any;
    try { message = JSON.parse(line); } catch { return; }
    if (!message || typeof message !== "object" || Array.isArray(message)) return;
    const { id, method, params } = message;
    if (id === undefined) return;
    if (method === "initialize") return void reply(id, { protocolVersion: params?.protocolVersion ?? "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "brain", version: "1.0.0" } });
    if (method === "ping") return void reply(id, {});
    if (method === "tools/list") return void reply(id, { tools: agyBrainTools() });
    if (method === "tools/call" && agyBrainTools().some(tool => tool.name === params?.name)) {
      const result = await callControl(params.name, params.arguments ?? {});
      return void reply(id, { content: [{ type: "text", text: result.text }], isError: result.isError });
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method or tool not available" } }) + "\n");
  });
}

type Log = (event: Record<string, unknown>) => void;
/** ACP takes stdio descriptions; HTTP bridges are private relay launch descriptions. */
export function translateAgyMcpConfig(config: unknown, log: Log = () => {}, env: Record<string, string | undefined> = process.env, base?: string): AgyMcpServer[] {
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("agy MCP config must be an object");
  const entries = (config as any).mcpServers ?? {};
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) throw new Error("agy mcpServers must be an object");
  const servers: AgyMcpServer[] = [];
  for (const [name, raw] of Object.entries(entries)) {
    const spec = raw as any;
    const http = spec?.type === "http" || spec?.type === "streamable-http";
    const reason = http && env.BRAIN_AGY_MCP_RELAY !== "on" ? "http_needs_relay"
      : spec?.type === "sse" ? "legacy_sse_unsupported"
      : !http && (!spec || typeof spec.command !== "string" || (spec.type && spec.type !== "stdio")) ? "not_stdio" : undefined;
    if (reason) { log({ type: "agy_mcp_skipped", server: name, reason }); continue; }
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) throw new Error(`agy: invalid MCP server name '${name}'`);
    if (spec.args !== undefined && (!Array.isArray(spec.args) || spec.args.some((arg: unknown) => typeof arg !== "string"))) throw new Error(`agy MCP server '${name}': args must be strings`);
    if (spec.env !== undefined && (!spec.env || typeof spec.env !== "object" || Array.isArray(spec.env) || Object.values(spec.env).some(v => typeof v !== "string"))) throw new Error(`agy MCP server '${name}': env must map names to strings`);
    const expand = (value: string): string => {
      // Reject nested/malformed placeholders rather than partially expanding them.
      const placeholder = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^{}]*))?\}/g;
      if (value.replace(placeholder, "").includes("${")) throw new Error(`agy MCP server '${name}': malformed or nested placeholder`);
      return value.replace(placeholder, (_match, variable, fallback) => {
        const resolved = fallback !== undefined ? env[variable] || fallback : env[variable];
        if (resolved === undefined) throw new Error(`agy MCP server '${name}': unresolved variable '${variable}'`);
        return resolved;
      });
    };
    if (http) {
      if (typeof spec.url !== "string") throw new Error(`agy MCP server '${name}': url must be a string`);
      if (spec.headers !== undefined && (!spec.headers || typeof spec.headers !== "object" || Array.isArray(spec.headers) || Object.values(spec.headers).some(v => typeof v !== "string")))
        throw new Error(`agy MCP server '${name}': headers must map names to strings`);
      const url = expand(spec.url);
      const headers = Object.fromEntries(Object.entries(spec.headers ?? {}).map(([key, value]) => [key, expand(value as string)]));
      // Never include parser errors: they can contain the URL or header values.
      try {
        const parsed = new URL(url);
        if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error();
        new Headers(headers);
      } catch { throw new Error(`agy MCP server '${name}': invalid HTTP url or headers`); }
      servers.push({ name, command: process.execPath, args: [resolve(import.meta.dir, "agy-http-bridge.ts")], relayOnly: true,
        env: [
          { name: "BRAIN_AGY_HTTP_URL", value: url },
          { name: "BRAIN_AGY_HTTP_HEADERS", value: JSON.stringify(headers) },
          { name: "BRAIN_AGY_HTTP_TIMEOUT_MS", value: env.BRAIN_AGY_HTTP_TIMEOUT_MS ?? "120000" },
        ] });
      continue;
    }
    const command = expand(spec.command), args = (spec.args ?? []).map(expand);
    if (!command.trim()) throw new Error(`agy MCP server '${name}': expanded command is empty`);
    if (spec.cwd !== undefined && typeof spec.cwd !== "string") throw new Error(`agy MCP server '${name}': cwd must be a string`);
    // A positional-argument shell launcher preserves argv exactly, including relative
    // paths and non-path arguments. No user value is interpolated into shell source.
    const cwd = spec.cwd !== undefined ? resolve(base ?? process.cwd(), expand(spec.cwd)) : base;
    if (cwd) {
      try { if (!statSync(cwd).isDirectory()) throw new Error("not a directory"); }
      catch { throw new Error(`agy MCP server '${name}': cwd is not an existing directory: ${cwd}`); }
    }
    servers.push({ name, command: cwd ? "/bin/sh" : command,
      args: cwd ? ["-c", 'cd -- "$1" && shift && exec "$@"', "agy-mcp", cwd, command, ...args] : args,
      env: Object.entries(spec.env ?? {}).map(([name, value]) => ({ name, value: expand(value as string) })) });
  }
  return servers;
}

/** Later explicit configs override project entries, just as CLI flags override project settings. */
export function loadAgyMcpServers(paths: string[], cwd: string, log: Log = () => {}, env: Record<string, string | undefined> = process.env, reserveBrain = false): AgyMcpServer[] {
  const merged = new Map<string, AgyMcpServer>();
  for (const path of paths) {
    let config: unknown;
    try { config = JSON.parse(path.trimStart().startsWith("{") ? path : readFileSync(resolve(cwd, path), "utf8")); }
    catch { throw new Error(`agy: cannot read MCP configuration '${path.trimStart().startsWith("{") ? "[inline]" : path}'`); }
    if (reserveBrain && Object.hasOwn((config as any)?.mcpServers ?? {}, "brain")) throw new Error("agy MCP server 'brain': name reserved");
    for (const server of translateAgyMcpConfig(config, log, env, path.trimStart().startsWith("{") ? cwd : dirname(resolve(cwd, path)))) merged.set(server.name, server);
  }
  return [...merged.values()];
}

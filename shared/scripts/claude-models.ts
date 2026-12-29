// Asks the installed Claude Code program which models it offers, without running a model turn.
// Brain's menu and the app's model list share this, so neither carries a list that ages.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface ModelInfo {
  id: string;
  label: string;
  description?: string;
  resolvedModel?: string;
  aliases?: string[];
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
}

export function modelsFromInitLine(line: string, requestId: string): ModelInfo[] | null {
  let msg: any;
  try { msg = JSON.parse(line); } catch { return null; }
  if (msg?.type !== "control_response") return null;
  const response = msg.response ?? {};
  if (response.request_id && response.request_id !== requestId) return null;
  const inner = response.response ?? response;
  const models = Array.isArray(inner?.models) ? inner.models : null;
  if (!models) return null;
  return models
    .filter((m: any) => typeof m?.value === "string" && m.value)
    .map((m: any) => {
      const levels = Array.isArray(m.supportedEffortLevels)
        ? m.supportedEffortLevels.filter((l: unknown) => typeof l === "string" && /^[a-z][a-z0-9_-]{0,19}$/.test(l))
        : null;
      return {
        id: m.value,
        label: typeof m.displayName === "string" && m.displayName ? m.displayName : m.value,
        ...(typeof m.description === "string" ? { description: m.description } : {}),
        ...(typeof m.resolvedModel === "string" && m.resolvedModel ? { resolvedModel: m.resolvedModel } : {}),
        ...(typeof m.supportsEffort === "boolean" ? { supportsEffort: m.supportsEffort } : {}),
        ...(levels ? { supportedEffortLevels: levels } : {}),
      };
    });
}

export async function probeClaudeModels(opts: { bin?: string; env: Record<string, string | undefined>; timeoutMs?: number }): Promise<ModelInfo[] | null> {
  const requestId = `models-${Date.now()}`;
  const env: Record<string, string> = {};
  // Catalog probes must not inherit unrelated credentials or provider overrides.
  for (const [k, v] of Object.entries(opts.env)) {
    if (typeof v === "string" && /^(PATH|HOME|USER|LOGNAME|LANG|LANGUAGE|LC_[A-Z_]+|TZ|TMPDIR|XDG_CONFIG_HOME|XDG_CACHE_HOME|CLAUDE_CONFIG_DIR|CLAUDE_CODE_OAUTH_TOKEN|HTTPS_PROXY|HTTP_PROXY|NO_PROXY)$/.test(k)) env[k] = v;
  }
  // Subscription login only; a stray API key would make print mode bill the API.
  for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"]) delete env[k];
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let cwd = "";
  try {
    cwd = mkdtempSync(join(tmpdir(), "claude-models-"));
    proc = Bun.spawn([opts.bin || "claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--setting-sources", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}'], {
      cwd, env, stdin: "pipe", stdout: "pipe", stderr: "ignore",
    });
    const running = proc;
    const reader = (running.stdout as ReadableStream<Uint8Array>).getReader();
    // A child may keep stdout open after the process dies, so a timeout must also cancel reading.
    timer = setTimeout(() => {
      try { running.kill("SIGKILL"); } catch { /* gone */ }
      void reader.cancel().catch(() => {});
    }, opts.timeoutMs ?? 20_000);
    (running.stdin as any).write(`${JSON.stringify({ type: "control_request", request_id: requestId, request: { subtype: "initialize" } })}\n`);
    await (running.stdin as any).flush?.();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return null;
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        const models = line ? modelsFromInitLine(line, requestId) : null;
        if (models) return models;
      }
    }
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
    try { (proc?.stdin as any)?.end?.(); } catch { /* closed */ }
    try { proc?.kill("SIGTERM"); } catch { /* gone */ }
    if (cwd) try { rmSync(cwd, { recursive: true, force: true }); } catch { /* left for the system to clean */ }
  }
}

export interface ClaudeChoice { id: string; label: string }

/** One entry per model, newest generation first as the program lists them; "default" only repeats another entry. */
export function claudeChoices(models: ModelInfo[] | null): ClaudeChoice[] {
  const seen = new Set<string>();
  const out: ClaudeChoice[] = [];
  for (const m of models ?? []) {
    const id = (m.resolvedModel ?? m.id).replace(/\[1m\]$/, "");
    if (m.id === "default" || !/^claude-[a-z0-9-]{1,80}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    // Before sign-in the program names only the family; the version is in the id.
    const version = id.match(/^claude-[a-z]+-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?$/);
    const label = /\d/.test(m.label) || !version ? m.label : `${m.label} ${version[1]}${version[2] ? `.${version[2]}` : ""}`;
    out.push({ id, label: label.slice(0, 60) });
  }
  return out;
}

/** Opus from 4.6 on and Fable keep their one-million window through this suffix; other models are named as they are. */
export function claudeModelArgument(id: string): string {
  const version = id.match(/^claude-(opus|fable)-(\d{1,2})(?:-(\d{1,2}))?$/);
  if (!version) return id;
  return version[1] === "fable" || Number(version[2]) > 4 || Number(version[3] ?? 0) >= 6 ? `${id}[1m]` : id;
}

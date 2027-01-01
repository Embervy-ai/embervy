/** Persistent ACP head pipe; base contract 1.5.16, overlap/images measured on 1.5.17. */
import { randomUUID } from "node:crypto";
import { AppImageTurn, appImageConfig, type AppImageConfig, type AppImageRef } from "./app-images";
import type { HeadPipe } from "./pipe-seam";
import type { AppliedSettings, PipeOptions, PipeUsageSample, SendOptions, SendResult } from "./claude-pipe";
import { PipeNotSentError, usageNumber } from "./claude-pipe";
import { AcpRpcError, AcpTransportError, AgyAcp, AgyAuthenticationError } from "./agy-acp";
import { agyResolveToolCall, AgyTurnEvents, detectAgyProviderErrorBanner } from "./agy-events";
import { AgyRelay, type AgyRelayOptions } from "./agy-relay";
import { modelsFromAgySession, type ModelInfo } from "./head-models";
export { AgyAuthenticationError } from "./agy-acp";

export class AgyProviderBannerError extends Error {
  readonly banner: string;
  constructor(banner: string) {
    super(`AgyPipe: provider error banner (${banner})`);
    this.name = "AgyProviderBannerError";
    this.banner = banner;
  }
}

/** Parse comma-separated MCP server names to omit from agy's eagerMcpServers list. */
export function parseAgyLazyMcp(raw: string | undefined): Set<string> {
  return new Set((raw ?? "").split(",").map(s => s.trim()).filter(Boolean));
}

export interface AgyMcpServer {
  name: string; command: string; args: string[]; env?: Array<{ name: string; value: string }>;
  /** Private launch description; must never be supplied directly over ACP. */
  relayOnly?: boolean;
}
/** Live turn activity from ACP chunks, tool calls and usage_update notifications. */
export interface AgyLiveActivity {
  startedAt: number; lastEventAt: number; tool: string | null;
  outputTokens?: number; outputEstimated?: boolean; windowTokens?: number | null;
}

export interface AgyPipeOptions extends Pick<PipeOptions,
  "logEvent" | "onToolUse" | "onCanonicalEvent" | "onTuiStep" | "onUsage" | "onSuccessfulTurn" | "onTurnBoundary" | "toolRecords"> {
  cwd: string; binary?: string | readonly string[]; env?: Record<string, string | undefined>;
  imageConfig?: AppImageConfig;
  systemPrompt: string; bridge?: string; mcpServers?: AgyMcpServer[]; lazyMcpServers?: ReadonlySet<string>; model?: string; effort?: string | null;
  geminiDir?: string; appDataDir?: string; agent?: string; relay?: AgyRelayOptions;
  onWindowUsage?: (used: number) => void;
  onLiveActivity?: (snapshot: AgyLiveActivity | null) => void;
  requestTimeoutMs?: number; sessionTimeoutMs?: number;
  /** Idle deadline, reset by every program notification/request. */
  turnTimeoutMs?: number;
  toolTimeoutMs?: number;
  /** Optional absolute turn cap; absent or zero disables it. */
  hardTurnTimeoutMs?: number;
  onPermission?: (name: string, args: unknown, info: { knownServer: boolean; kind: string }) => "allow" | "deny" | Promise<"allow" | "deny">;
  onCompaction?: (event: { before: number; after: number }) => void;
}
export interface AgySendOptions extends SendOptions { appImages?: readonly AppImageRef[] }
export interface AgySendResult extends SendResult { stopReason: string | null; deniedTools: string[]; toolHistory: string; turnBleedDetected?: boolean }

type Timer = ReturnType<typeof setTimeout>;
/** Separate scheduling seam permits deadline tests without races against a busy host clock. */
export class AgyTurnDeadline {
  private idle?: Timer;
  private hard?: Timer;
  private paused = 0;
  private closed = false;
  constructor(private idleMs: number, private toolMs: number, hardMs: number | undefined,
    private tools: () => number, private expire: (kind: string) => void,
    private schedule: (fn: () => void, ms: number) => Timer = setTimeout,
    private cancel: (timer: Timer | undefined) => void = clearTimeout) {
    if (hardMs && hardMs > 0) this.hard = schedule(() => expire("hard"), hardMs);
    this.touch();
  }
  touch(): void {
    this.cancel(this.idle); this.idle = undefined;
    if (this.closed || this.paused) return;
    this.idle = this.schedule(() => this.expire("idle"), this.tools() ? Math.max(this.idleMs, this.toolMs) : this.idleMs);
  }
  pause(): void { this.paused++; this.touch(); }
  resume(): void { this.paused = Math.max(0, this.paused - 1); this.touch(); }
  close(): void { this.closed = true; this.cancel(this.idle); this.cancel(this.hard); }
}
type Turn = { startedAt?: number; written: boolean; number: number; events: AgyTurnEvents; before: number | null; used: number | null; compacted: boolean; deadline?: AgyTurnDeadline;
  latestPrompt: number; pendingPrompts: Set<number>; steerable: boolean; images: AppImageTurn;
  permissions?: Map<symbol, string>;
  settle: (prompt: number, answer?: any, error?: Error) => void;
};

export class AgyPipe implements HeadPipe {
  private acp?: AgyAcp;
  private relay?: AgyRelay;
  private starting?: Promise<void>;
  private sessionId?: string;
  private ready = false;
  private imageCapable = false;
  private stopped = false;
  private turn?: Turn;
  private sequence = 0;
  // ACP tool IDs are session-scoped. Remember ownership past turn close so
  // delayed completions cannot become calls or replies of a later turn.
  // IDs are unique across the session (measured 1.5.16). This grows with calls
  // for the lifetime of this pipe; eviction would incorrectly reassign old IDs.
  private toolOwners = new Map<string, number>();
  private visible: number;
  private previousTurnUsed: number | null = null;
  private birthSettings: AppliedSettings = { ok: false, error: "pipe not running" };
  private settings: AppliedSettings = { ok: false, error: "pipe not running" };
  private configEffortLevels: string[] = [];
  private configModels: ModelInfo[] = [];
  private readonly servers: AgyMcpServer[];
  private readonly append: string;

  constructor(private readonly options: AgyPipeOptions) {
    this.servers = (options.mcpServers ?? []).map(server => {
      if (server.relayOnly && !options.relay) throw new Error("AgyPipe: HTTP MCP requires relay");
      if (typeof server.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(server.name)) throw new Error(`AgyPipe: invalid MCP server name '${server.name}'`);
      return { name: server.name, command: server.command, args: [...server.args], env: (server.env ?? []).map(e => ({ ...e })) };
    });
    this.append = options.systemPrompt + (options.bridge ? `\n\n${options.bridge}` : "");
    this.visible = Math.ceil(this.append.length / 2);
  }
  private log(event: any): void { try { this.options.logEvent?.(event); } catch {} }
  private callback(name: string, fn: (() => void) | undefined): void {
    try { fn?.(); } catch { this.log({ type: "agy_pipe_callback_error", callback: name }); }
  }
  start(): Promise<void> { return this.starting ??= this.initialize(); }
  private async initialize(): Promise<void> {
    if (this.stopped) throw new Error("AgyPipe: already stopped");
    this.acp = new AgyAcp({ cwd: this.options.cwd, binary: this.options.binary, env: this.options.env,
      geminiDir: this.options.geminiDir, appDataDir: this.options.appDataDir, agent: this.options.agent,
      // An open turn must drain buffered ACP completions before dropping its relay previews.
      logEvent: event => { this.log(event); if (event.type === "agy_acp_exit" && !this.turn) void this.relay?.stop(); }, onNotification: (method, params) => this.notification(method, params),
      onRequest: (method, params, afterResponse) => this.permission(method, params, afterResponse) });
    try {
      this.acp.start();
      const initialized = await this.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      if (initialized?.protocolVersion !== 1) throw new Error("AgyPipe: unsupported ACP protocol version");
      this.imageCapable = initialized?.agentCapabilities?.promptCapabilities?.image === true;
      const version = typeof initialized?.agentInfo?.version === "string" ? initialized.agentInfo.version : null;
      this.log({ type: "agy_pipe_version", version });
      if (version !== "1.5.16" && version !== "1.5.17") this.log({ type: "agy_pipe_version_warning", expected: "1.5.16 or 1.5.17", version });
      const servers = this.options.relay
        ? await (this.relay = new AgyRelay(this.options.relay)).start(this.servers) : this.servers;
      const lazy = this.options.lazyMcpServers;
      const names = servers.map(s => s.name);
      const eagerMcpServers = names.filter(name => !lazy?.has(name));
      if (lazy?.size) {
        const lazyMatched = names.filter(name => lazy.has(name));
        const unmatched = [...lazy].filter(name => !names.includes(name));
        this.log({ type: "agy_mcp_servers", eager: eagerMcpServers, lazy: lazyMatched, ...(unmatched.length ? { unmatched } : {}) });
      }
      const session = await this.request("session/new", { cwd: this.options.cwd,
        mcpServers: servers, _meta: { antigravity: { systemPrompt: { append: this.append }, ...(eagerMcpServers.length ? { eagerMcpServers } : {}) } } });
      if (typeof session?.sessionId !== "string" || !session.sessionId) throw new Error("AgyPipe: session/new missing sessionId");
      this.sessionId = session.sessionId;
      try { await this.configure("mode", "default"); }
      catch (error) {
        if (error instanceof AgyAuthenticationError || error instanceof AcpTransportError || error instanceof PipeNotSentError) throw error;
        throw new Error(`AgyPipe: required mode=default rejected: ${error instanceof Error ? error.message : String(error)}`);
      }
      this.settings = { ok: true, model: null, effort: null };
      const sessionModels = modelsFromAgySession(session);
      if (sessionModels?.length) this.configModels = sessionModels;
      this.captureConfigOptions(session?.configOptions, true);
      if (this.options.model !== undefined) {
        const res = await this.configure("model", this.options.model);
        this.settings.model = this.options.model;
        this.captureConfigOptions(res?.configOptions, false);
      }
      if (this.options.effort != null) {
        try {
          const res = await this.configure("thought_level", this.options.effort);
          this.settings.effort = this.options.effort;
          this.captureConfigOptions(res?.configOptions, false);
        }
        catch (error) {
          if (!(error instanceof AcpRpcError) || error instanceof AgyAuthenticationError) throw error;
          this.log({ type: "agy_birth_effort_refused", error: error.message });
        }
      }
      this.birthSettings = { ...this.settings }; this.ready = true;
    } catch (error) { await this.stop(); throw error; }
  }
  private request(method: string, params: unknown): Promise<any> {
    if (!this.acp) return Promise.reject(new Error("AgyPipe: process not running"));
    // Controls get 10 s for responsive fallback; session creation gets 60 s for MCP startup.
    const timeoutMs = method === "session/new" ? this.options.sessionTimeoutMs ?? 60_000 : this.options.requestTimeoutMs ?? 10_000;
    return this.acp.request(method, params, { timeoutMs });
  }
  private configure(configId: "mode" | "model" | "thought_level", value: string | null): Promise<any> {
    return this.request("session/set_config_option", { sessionId: this.sessionId, configId, value });
  }
  private captureConfigOptions(options: unknown, applyCurrentEffort: boolean): void {
    if (!Array.isArray(options)) return;
    const thought = options.find((opt: any) => opt && typeof opt === "object" && opt.id === "thought_level");
    if (!thought) return;
    if (Array.isArray(thought.options)) {
      const levels = thought.options
        .map((opt: any) => (typeof opt?.value === "string" ? opt.value.trim() : ""))
        .filter((v: string) => v.length > 0);
      if (levels.length) this.configEffortLevels = [...new Set(levels)];
    }
    if (applyCurrentEffort && this.options.effort == null && typeof thought.currentValue === "string" && thought.currentValue.trim()) {
      this.settings.effort = thought.currentValue.trim();
    }
  }
  effortLevels(): string[] { return [...this.configEffortLevels]; }
  catalogModels(): ModelInfo[] { return [...this.configModels]; }
  private async change(configId: "model" | "thought_level", value: string | null): Promise<AppliedSettings> {
    if (!this.ready || !this.isAlive()) return { ok: false, error: "pipe not running" };
    try {
      const res = await this.configure(configId, value);
      this.captureConfigOptions(res?.configOptions, false);
      this.settings = { ...this.settings, [configId === "model" ? "model" : "effort"]: value }; return { ...this.settings };
    } catch (error) {
      return { ok: false, error: error instanceof AgyAuthenticationError ? `AgyAuthenticationError: ${error.message}` : error instanceof Error ? error.message : String(error) };
    }
  }
  async appliedSettings(): Promise<AppliedSettings> {
    if (!this.ready || !this.isAlive()) return { ok: false, error: "pipe not running" };
    // Birth snapshot, not readback; live writes return their own acknowledgement.
    return { ...this.birthSettings };
  }
  setModel(model: string): Promise<AppliedSettings> { return this.change("model", model); }
  setEffort(level: string | null): Promise<AppliedSettings> {
    return level === null ? Promise.resolve({ ok: false, error: "default requires rebirth" }) : this.change("thought_level", level);
  }

  private async permission(method: string, params: any, afterResponse?: (callback: () => void) => void): Promise<unknown> {
    const turn = this.turn;
    const permissionKey = Symbol();
    turn?.deadline?.touch();
    if (method !== "session/request_permission") {
      this.log({ type: "agy_pipe_request", method, decision: "unsupported" });
      throw new AcpRpcError(-32601, "Method not supported");
    }
    this.log({ type: "agy_pipe_permission_received", sessionMatches: !!this.sessionId && params?.sessionId === this.sessionId, openTurn: !!turn });
    turn?.deadline?.pause();
    try {
      const tool = params?.toolCall;
      const wireName = typeof tool?.name === "string" && tool.name.trim() ? tool.name : undefined;
      const ownedName = turn?.events.toolName(tool?.toolCallId);
      const rawInput = tool?.args ?? tool?.rawInput ?? turn?.events.rawToolInput(tool?.toolCallId) ?? turn?.events.toolInput(tool?.toolCallId);
      const mapped = agyResolveToolCall(wireName ?? ownedName ?? "unknown tool", rawInput, this.servers.map(s => s.name));
      const identified = !!(wireName || ownedName);
      const choices = Array.isArray(params?.options) ? params.options : [];
      const allow = choices.find((o: any) => o?.kind === "allow_once" && typeof o.optionId === "string");
      const deny = choices.find((o: any) => ["reject_once", "reject_always"].includes(o?.kind) && typeof o.optionId === "string");
      const owner = this.toolOwners.get(tool?.toolCallId);
      const eligible = identified && !!turn?.written && (owner === undefined || owner === turn.number) && !!this.sessionId && params?.sessionId === this.sessionId && !mapped.ambiguous && !!allow;
      // Global/customization MCP tools are not client-owned, even when built-ins are enabled.
      const foreignMcp = mapped.foreignMcp;
      let decision: "allow" | "deny" = eligible && !foreignMcp && mapped.knownServer ? "allow" : "deny";
      if (eligible && !foreignMcp && this.options.onPermission) {
        try {
          const result = this.options.onPermission(mapped.name, mapped.args, { knownServer: mapped.knownServer, kind: typeof tool?.kind === "string" ? tool.kind : "unknown" });
          if (typeof result === "string") decision = result === "allow" ? "allow" : "deny";
          else {
            // Synchronous policy decisions never open an approval wait.
            if (turn && this.turn === turn && this.isAlive()) {
              (turn.permissions ??= new Map()).set(permissionKey, mapped.name);
              this.activity(turn);
            }
            decision = await result === "allow" ? "allow" : "deny";
          }
        } catch { decision = "deny"; }
      }
      if (this.turn !== turn || !this.isAlive()) decision = "deny";
      if (decision === "deny" && turn?.written && (owner === undefined || owner === turn.number) && params?.sessionId === this.sessionId) turn.events.deniedTools.push(mapped.name);
      if (decision === "allow" && turn) {
        // Permission may be the first evidence of a call. Record it before replying.
        turn.events.replayUnsafe = true;
        if (typeof tool?.toolCallId === "string" && tool.toolCallId && !turn.events.startedToolUses.some(call => call.id === tool.toolCallId)) {
          this.toolOwners.set(tool.toolCallId, turn.number);
          turn.events.observe({ ...tool, name: wireName ?? ownedName, sessionUpdate: "tool_call", status: "pending" });
          this.activity(turn);
        }
      }
      const option = decision === "allow" ? allow : deny;
      const outcome = option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" };
      this.log({ type: "agy_pipe_permission", name: mapped.name, decision: option ? decision : "cancelled",
        outcome, ...(mapped.ambiguous ? { ambiguous: true } : {}) });
      return { outcome };
    } finally {
      // Approval remains open until its reply has been flushed (or transport has failed).
      const settled = () => {
        if (turn?.permissions?.delete(permissionKey)) this.activity(turn);
        turn?.deadline?.resume();
      };
      if (afterResponse) afterResponse(settled);
      else settled();
    }
  }

  /** Client-owned MCP actions can wait for the same approval UI after ACP permission completes. */
  waitForApproval(name: string): () => void {
    const turn = this.turn;
    if (!turn?.written) return () => {};
    const key = Symbol();
    (turn.permissions ??= new Map()).set(key, name);
    turn.deadline?.pause();
    this.activity(turn);
    return () => {
      if (!turn.permissions?.delete(key)) return;
      turn.deadline?.resume();
      this.activity(turn);
    };
  }

  private activity(turn: Turn): void {
    if (this.turn !== turn || turn.startedAt === undefined) return;
    this.callback("onLiveActivity", () => this.options.onLiveActivity?.({
      startedAt: turn.startedAt!, lastEventAt: Date.now(),
      // The native pipe exposes activity through tool and lastEventAt, not a separate approval flag.
      tool: turn.permissions?.size ? `Awaiting approval: ${[...turn.permissions.values()].at(-1)}` : turn.events.activeTool(),
      outputTokens: turn.events.estimatedOutputTokens(),
      outputEstimated: true,
      ...(turn.used !== null ? { windowTokens: turn.used } : {}),
    }));
  }

  private notification(method: string, params: any): void {
    this.turn?.deadline?.touch();
    if (method !== "session/update" || !this.sessionId || params?.sessionId !== this.sessionId) return;
    const update = params.update;
    if (!update || typeof update !== "object") return;
    const turn = this.turn;
    if (update.sessionUpdate === "usage_update") {
      const used = usageNumber(update.used);
      if (used !== null) this.visible = used;
    }
    if (!turn?.written && update.sessionUpdate !== "usage_update") {
      this.log({ type: "agy_pipe_unowned_update", sessionUpdate: update.sessionUpdate });
      if (update.sessionUpdate === "agent_message_chunk") this.log({ type: "agy_pipe_unowned_text", chars: update.content?.text?.length ?? 0 });
      return;
    }
    if ((update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") && typeof update.toolCallId === "string") {
      const owner = this.toolOwners.get(update.toolCallId);
      if (owner !== undefined && owner !== turn?.number) {
        this.log({ type: "agy_pipe_late_tool_update", toolCallId: update.toolCallId, owner, current: turn?.number ?? null });
        return;
      }
      if (owner === undefined && update.sessionUpdate !== "tool_call") {
        // An orphan update is not a call or a delivery receipt, but replay is unsafe.
        if (turn) turn.events.replayUnsafe = true;
        this.log({ type: "agy_pipe_unknown_tool_update", toolCallId: update.toolCallId }); return;
      }
      this.toolOwners.set(update.toolCallId, turn?.number ?? this.sequence);
    }
    if (!turn) {
      this.log({ type: "agy_pipe_unowned_update", sessionUpdate: update.sessionUpdate });
      if (update.sessionUpdate === "agent_message_chunk") this.log({ type: "agy_pipe_unowned_text", chars: typeof update.content?.text === "string" ? update.content.text.length : 0 });
      return;
    }
    if (update.sessionUpdate === "usage_update") {
      const used = usageNumber(update.used);
      if (used === null) return;
      if (!turn.written) return;
      const before = turn.used ?? turn.before;
      turn.used = used;
      this.activity(turn);
      this.callback("onWindowUsage", () => this.options.onWindowUsage?.(used));
      if (!turn.compacted && before !== null && used < before / 2 && before - used > 50_000) {
        turn.compacted = true;
        const event = { before, after: used };
        this.log({ type: "agy_pipe_compaction", ...event }); this.callback("onCompaction", () => this.options.onCompaction?.(event));
      }
      return;
    }
    turn.events.observe(update);
    this.activity(turn);
    turn.deadline?.touch(); // The tool update may have changed the applicable idle limit.
  }

  private prompt(text: string, refs: readonly AppImageRef[], images: AppImageTurn) {
    if (refs.length && !this.imageCapable) {
      this.log({ type: "agy_pipe_images_skipped", reason: "image_capability_not_true", count: refs.length });
      return { blocks: [{ type: "text", text }], count: 0, bytes: 0 };
    }
    const prepared = images.prepare(text, refs);
    const blocks = prepared.parts.map(part => {
      const url = part.image_url.url, comma = url.indexOf(",");
      return { type: "image", mimeType: url.slice(5, url.indexOf(";")), data: url.slice(comma + 1) };
    });
    return { blocks: [{ type: "text", text: prepared.text }, ...blocks], count: blocks.length,
      bytes: blocks.reduce((sum, block) => sum + Buffer.byteLength(block.data, "base64"), 0) };
  }
  private imagesWritten(prompt: { count: number; bytes: number }): void {
    if (prompt.count) this.log({ type: "agy_pipe_images_sent", count: prompt.count, bytes: prompt.bytes });
  }

  async send(userBlock: string, options: AgySendOptions = {}): Promise<AgySendResult> {
    if (!this.ready || !this.isAlive()) throw new PipeNotSentError(new Error("AgyPipe: process not running"));
    if (this.turn) throw new PipeNotSentError(new Error("AgyPipe: send already in progress; use steer"));
    let resolve!: (answer: any) => void, reject!: (error: Error) => void;
    const completion = new Promise<any>((yes, no) => { resolve = yes; reject = no; });
    this.relay?.beginTurn();
    const turn: Turn = { written: false, number: ++this.sequence, events: new AgyTurnEvents(this.servers.map(s => s.name), this.options, this.relay),
      before: this.previousTurnUsed, used: null, compacted: false, latestPrompt: 1, pendingPrompts: new Set([1]),
      steerable: options.steerable !== false && options.usageSource !== "cache_ping",
      images: new AppImageTurn(this.options.imageConfig ?? appImageConfig(), "api",
        reason => this.log({ type: "agy_pipe_images_skipped", reason })), settle: () => {} };
    this.turn = turn;
    // Prompt responses partition completed model steps (agy 1.5.17), not windows.
    // Keep their usage private until the whole logical turn succeeds.
    const usage: Record<string, number> = {};
    let usageReported = false;
    const addUsage = (part: any) => {
      if (!part) return;
      usageReported = true;
      for (const field of ["inputTokens", "cachedReadTokens", "cachedWriteTokens", "outputTokens", "totalTokens"]) {
        const value = usageNumber(part[field]);
        if (value !== null) usage[field] = (usage[field] ?? 0) + value;
      }
    };
    // Match the existing pipe: 10 min idle, ~32 min during tools, no default hard cap.
    turn.deadline = new AgyTurnDeadline(this.options.turnTimeoutMs ?? 600_000, this.options.toolTimeoutMs ?? 1_900_000,
      this.options.hardTurnTimeoutMs, () => turn.events.outstandingTools(),
      kind => this.acp!.abort(new AcpTransportError(`AgyPipe: session/prompt ${kind} timeout`)));
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      turn.deadline?.close(); turn.events.close(); this.relay?.endTurn();
      if (!this.acp?.isAlive()) void this.relay?.stop();
      if (turn.used !== null) this.previousTurnUsed = turn.used;
      if (this.turn === turn) {
        this.turn = undefined;
        this.callback("onLiveActivity", () => this.options.onLiveActivity?.(null));
      }
    };
    turn.settle = (prompt, answer, error) => {
      if (this.turn !== turn || !turn.pendingPrompts.delete(prompt)) return;
      if (prompt < turn.latestPrompt) {
        // Absorption may report steps completed before the interjection,
        // but it is not model progress: do not reset the idle deadline.
        if (!error && answer?.stopReason === "end_turn") {
          addUsage(answer.usage);
          this.log({ type: "agy_pipe_prompt_absorbed", turn: turn.number, prompt });
          return;
        }
        this.log({ type: "agy_pipe_absorption_failed", turn: turn.number, prompt,
          error: error ? error.name : null, code: error instanceof AcpRpcError ? error.code : null,
          stopReason: ["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"].includes(answer?.stopReason)
            ? answer.stopReason : "unknown", hasUsage: answer?.usage != null });
        error ??= new AcpTransportError("AgyPipe: unexpected absorbed prompt response");
      } else if (!error && turn.pendingPrompts.size) {
        this.log({ type: "agy_pipe_absorption_failed", reason: "latest_response_before_absorbed_responses" });
        error = new AcpTransportError("AgyPipe: unresolved absorbed prompts at turn end");
      }
      close(); // Before the next stdout line, not in a Promise continuation.
      if (error) reject(error); else resolve(answer);
    };
    try {
      const prompt = this.prompt(userBlock, options.appImages ?? [], turn.images);
      void this.acp!.request("session/prompt", { sessionId: this.sessionId, prompt: prompt.blocks },
        { onWritten: () => { turn.written = true; turn.startedAt = Date.now(); this.activity(turn); this.imagesWritten(prompt); options.onWritten?.(); },
          onSettled: (answer, error) => turn.settle(1, answer, error) }).catch(error => turn.settle(1, undefined, error));
      const answer = await completion;
      addUsage(answer?.usage);
      const u = usageReported ? usage : undefined;
      const tokens = { input: usageNumber(u?.inputTokens), cache_read: usageNumber(u?.cachedReadTokens),
        cache_write: usageNumber(u?.cachedWriteTokens), output: usageNumber(u?.outputTokens) };
      const sample: PipeUsageSample = { input: null, cache_read: null, cache_write: null, output: null,
        reported_result_usage: tokens, message_id: options.messageId ?? `agy:${this.sessionId}:${turn.number}:${randomUUID()}`,
        model: "unknown", source: options.usageSource ?? "turn", ts: new Date().toISOString(),
        reason: u ? "result_without_hops" : "turn_usage_not_reported",
        ...(usageNumber(u?.totalTokens) !== null ? { reported_total_tokens: u.totalTokens } : {}) };
      this.callback("onUsage", () => this.options.onUsage?.(sample));
      const resultUsage = { input_tokens: tokens.input ?? 0, cache_read_input_tokens: tokens.cache_read ?? 0,
        cache_creation_input_tokens: tokens.cache_write ?? 0, output_tokens: tokens.output ?? 0,
        total_input: (tokens.input ?? 0) + (tokens.cache_read ?? 0) + (tokens.cache_write ?? 0) };
      turn.events.finalizeText();
      const noWork = !turn.events.nonAppToolUses.length && !turn.events.startedToolUses.length
        && !turn.events.appReplyTexts.length && !turn.events.roomTexts.length && !turn.events.peerTexts.length;
      const noTokens = !usageReported || (resultUsage.total_input === 0 && resultUsage.output_tokens === 0);
      const providerBanner = noWork && noTokens ? detectAgyProviderErrorBanner(turn.events.text) : null;
      if (providerBanner) {
        this.log({ type: "agy_pipe_provider_error_banner", turn: turn.number, detail: providerBanner });
        throw new AgyProviderBannerError(providerBanner);
      }
      const result: AgySendResult = { finalContent: turn.events.text, assistantText: turn.events.text, finalText: turn.events.finalText(),
        stopReason: typeof answer?.stopReason === "string" ? answer.stopReason : null,
        appReplyTexts: turn.events.appReplyTexts, undeliveredReplyTexts: [...new Set(turn.events.undeliveredReplyTexts)].filter(text => !turn.events.appReplyTexts.includes(text)),
        roomTexts: turn.events.roomTexts, peerTexts: turn.events.peerTexts, deniedTools: turn.events.deniedTools, resultUsage, hopUsages: [],
        maxHopPromptTokens: 0, lastHopPromptTokens: 0, lastHopInputReported: false, sumHopPromptTokens: resultUsage.total_input,
        toolHistory: turn.events.historyText(), sawCompactBoundary: turn.compacted, nonAppToolUses: turn.events.nonAppToolUses,
        turnBleedDetected: turn.events.turnBleedDetected };
      if (answer?.stopReason === "end_turn") this.callback("onSuccessfulTurn", () => this.options.onSuccessfulTurn?.());
      return result;
    } catch (error) {
      close();
      // Every failure of an open prompt has the same effect snapshot, irrespective
      // of whether it came from RPC, a deadline, framing or a failed write.
      Object.assign(error as object, { completedEffects: {
        appReplyTexts: [...turn.events.appReplyTexts], roomTexts: [...turn.events.roomTexts], peerTexts: [...turn.events.peerTexts],
        startedToolUses: [...turn.events.startedToolUses], completedToolUses: [...turn.events.completedToolUses],
        deniedTools: [...new Set(turn.events.deniedTools)], replayUnsafe: turn.events.replayUnsafe,
      } });
      await this.stop();
      throw error;
    } finally {
      close(); this.callback("onTurnBoundary", () => this.options.onTurnBoundary?.({ turn: turn.number, held: false }));
    }
  }
  async stop(timeoutMs?: number): Promise<void> {
    this.stopped = true; this.ready = false;
    try { await this.acp?.stop(timeoutMs); } finally { await this.relay?.stop(); }
  }
  isAlive(): boolean { return this.acp?.isAlive() ?? false; }
  isBusy(): boolean { return this.isAlive() && !!this.turn; }
  hasOpenTurn(): boolean { return this.isBusy(); }
  currentTurnIsSend(): boolean { return this.hasOpenTurn(); }
  currentTurnNumber(): number { return this.turn?.number ?? this.sequence; }
  steeringTurnNumber(): number { return this.turn?.number ?? this.sequence + 1; }
  brainVisibleTokens(): number { return this.visible; }
  canSteer(): boolean { return this.isAlive() && !!this.turn?.written && this.turn.steerable; }
  steer(text: string, _uuid?: string, appImages: readonly AppImageRef[] = []): boolean {
    if (!this.canSteer()) return false;
    const turn = this.turn!, images = turn.images.fork();
    const prompt = this.prompt(text, appImages, images), next = turn.latestPrompt + 1;
    if (!this.acp!.tryRequest("session/prompt", { sessionId: this.sessionId, prompt: prompt.blocks },
      (answer, error) => turn.settle(next, answer, error))) {
      this.log({ type: "agy_pipe_steering_not_written", turn: turn.number });
      return false;
    }
    turn.latestPrompt = next; turn.pendingPrompts.add(next); turn.images = images;
    turn.events.replayUnsafe = true;
    // Steering is user input, not model progress: leave the idle deadline alone.
    this.log({ type: "agy_pipe_steering_sent", turn: turn.number, prompt: next });
    this.imagesWritten(prompt);
    return true;
  }
  // Emit accumulated prompt usage only once, on successful logical-turn settlement.
  flushUsage(): void {}
}

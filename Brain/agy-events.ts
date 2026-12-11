import type { PipeOptions, SendResult } from "./claude-pipe";
import { isAppReplyTool, appReplySpeech, roomSpeechLine, peerSpeechLine } from "./app-channel";
import type { CanonicalPipeRecord } from "./pipe-canonical";
import type { AgyRelay } from "./agy-relay";
import { characterCount, characterPrefix, sanitizeLogText, toolLogPreview } from "./live-view";

export const THOUGHT_BLOCK_LIMIT = 16_000;
export const THOUGHT_TURN_LIMIT = 64_000;
export const TOOL_OUTPUT_CACHE_LIMIT = 128;
export const TOOL_OUTPUT_PREVIEW_LIMIT = 64_000;
const NOTICE_RESERVE = 100;

/** Only text-bearing ACP/MCP blocks are displayable; never stringify arbitrary payloads. */
function outputText(value: unknown): string {
  if (typeof value === "string") return value;
  const block = value as any;
  const blocks = Array.isArray(value) ? value
    : ["text", "resource"].includes(block?.type) ? [block] : block?.content;
  if (!Array.isArray(blocks)) return "";
  return blocks.map((entry: any) => {
    // ACP ToolCallContent wraps a ContentBlock; raw MCP output has direct ContentBlocks.
    const block = entry?.type === "content" ? entry.content : entry;
    if (block?.type === "text" && typeof block.text === "string") return block.text;
    if (block?.type === "resource" && typeof block.resource?.text === "string") return block.resource.text;
    return "";
  }).filter(Boolean).join("\n");
}

/** Shown under a completed call whose output reached neither ACP nor the relay capture, so a result is never an empty heading. */
export const NO_OUTPUT_CAPTURED = "[no output captured]";

export function outputPreview(value: unknown, limit = TOOL_OUTPUT_PREVIEW_LIMIT): string | null {
  const text = outputText(value);
  // Same secret policy as the live view, before clipping; also remove terminal controls.
  const clean = sanitizeLogText(text);
  return clean.trim() ? toolLogPreview(clean, limit) : null;
}

/** Antigravity truncates large MCP tool results in ACP updates and replaces them with a preview notice. */
export function isAgyTruncatedOutput(text: string | null): boolean {
  return text !== null && /^The tool's output was truncated\b/.test(text);
}

export type AgyEventCallbacks = Pick<PipeOptions, "onToolUse" | "onCanonicalEvent" | "onTuiStep" | "logEvent" | "toolRecords">;

export function agyToolName(name: string, servers: readonly string[]): { name: string; knownServer: boolean; ambiguous?: boolean } {
  const matches = servers.filter(server => name.startsWith(`mcp_${server}_`) && name.length > server.length + 5);
  if (matches.length > 1) return { name, knownServer: false, ambiguous: true };
  if (matches.length === 1) return { name: `mcp__${matches[0]}__${name.slice(matches[0].length + 5)}`, knownServer: true };
  return { name, knownServer: false };
}

export function agyToolInput(input: any): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input ?? {};
  const { toolSummary: _summary, ...args } = input;
  return args;
}

/**
 * Resolve eager (`mcp_<server>_<tool>`) and lazy (`call_mcp_tool`, agy >= 1.5.26)
 * MCP dispatches. Lazy calls are mapped only when ServerName matches a client-owned
 * server; global or unknown servers stay marked as foreignMcp so the gate denies them.
 */
export function agyResolveToolCall(
  wireName: string,
  rawInput: any,
  servers: readonly string[],
): { name: string; knownServer: boolean; ambiguous?: boolean; foreignMcp: boolean; args: unknown } {
  if (wireName === "call_mcp_tool") {
    const server = typeof rawInput?.ServerName === "string" ? rawInput.ServerName.trim() : "";
    const tool = typeof rawInput?.ToolName === "string" ? rawInput.ToolName.trim() : "";
    if (server && tool && servers.includes(server)) {
      return {
        name: `mcp__${server}__${tool}`,
        knownServer: true,
        foreignMcp: false,
        args: agyToolInput(rawInput?.Arguments ?? {}),
      };
    }
    return {
      name: `call_mcp_tool (${server || "unknown server"}/${tool || "unknown tool"})`,
      knownServer: false,
      foreignMcp: true,
      args: agyToolInput(rawInput ?? {}),
    };
  }
  const mapped = agyToolName(wireName, servers);
  return { ...mapped, foreignMcp: false, args: agyToolInput(rawInput ?? {}) };
}

const BLEED_SIGNALS = /^(?:<\/USER_REQUEST>|<ADDITIONAL_METADATA>|[<‹]channel\s+source=|SENSE\s+·\s+|⏰\s+)/m;

/** Detect and trim leaked ACP turn delimiters (e.g. `\nuser\n<USER_REQUEST>\n...`) outside fenced code blocks. */
export function stripAgyTurnBleed(text: string): { text: string; dropped: number } {
  if (!text || !text.includes("<USER_REQUEST>")) return { text, dropped: 0 };
  const lines: Array<{ raw: string; start: number }> = [];
  let offset = 0;
  for (const part of text.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    lines.push({ raw: part[0], start: offset });
    offset += part[0].length;
  }
  let fenceChar = "";
  let fenceLen = 0;
  let cutAt = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].raw.replace(/\r?\n$/, "");
    if (fenceChar) {
      if (new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`).test(line)) {
        fenceChar = ""; fenceLen = 0;
      }
      continue;
    }
    const openBacktick = /^ {0,3}(`{3,})[^`]*$/.exec(line);
    const openTilde = openBacktick ? null : /^ {0,3}(~{3,}).*$/.exec(line);
    if (openBacktick || openTilde) {
      const m = (openBacktick ?? openTilde)!;
      fenceChar = m[1][0]; fenceLen = m[1].length;
      continue;
    }
    if (line === "user" && i + 1 < lines.length && lines[i + 1].raw.replace(/\r?\n$/, "") === "<USER_REQUEST>") {
      cutAt = lines[i].start;
      break;
    }
    if (line === "<USER_REQUEST>") {
      const rest = text.slice(lines[i].start + lines[i].raw.length);
      if (BLEED_SIGNALS.test(rest)) {
        cutAt = lines[i].start;
        break;
      }
    }
  }
  if (cutAt < 0) return { text, dropped: 0 };
  const cleaned = text.slice(0, cutAt).trimEnd();
  return { text: cleaned, dropped: text.length - cleaned.length };
}

const AGY_PROVIDER_ERROR_LINE = /^⚠\s*(?:RESOURCE_EXHAUSTED\s*\(code\s*429\)|[A-Z][A-Z0-9_]*\s*\(code\s*(?:429|5\d\d)\))\s*:\s*.+$/;

/** Detect an agy provider error banner emitted as plain assistant text
 * (e.g. "⚠ RESOURCE_EXHAUSTED (code 429): ..."). Every non-empty line must
 * match so ordinary prose discussing error codes never false-positives. */
export function detectAgyProviderErrorBanner(text: string): string | null {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!lines.length) return null;
  if (!lines.every(line => AGY_PROVIDER_ERROR_LINE.test(line))) return null;
  return lines[0].slice(0, 200);
}

type Call = { name: string; wireName?: string; input: any; rawInput?: any; terminal: boolean; status?: string; sequence: number };
/** Per-turn state prevents replayed status updates from duplicating tool calls. */
export class AgyTurnEvents {
  text = "";
  replayUnsafe = false;
  turnBleedDetected = false;
  private prose = "";
  private thinking = "";
  private outputChars = 0;
  private thinkingChars = 0;
  private thinkingOmitted = 0;
  private thinkingWritten = 0;
  private thinkingOverflow = 0;
  private thinkingSurrogate = "";
  // Only bounded display text is retained, not raw output payloads.
  private outputs = new Map<string, string | null>();
  private separate = false;
  private calls = new Map<string, Call>();
  readonly appReplyTexts: string[] = [];
  readonly nonAppToolUses: SendResult["nonAppToolUses"] = [];
  readonly completedToolUses: SendResult["nonAppToolUses"] = [];
  readonly startedToolUses: SendResult["nonAppToolUses"] = [];
  toolName(id: string): string | undefined { return this.calls.get(id)?.wireName; }
  toolInput(id: string): any { return this.calls.get(id)?.input; }
  rawToolInput(id: string): any { return this.calls.get(id)?.rawInput; }
  readonly roomTexts: string[] = [];
  readonly peerTexts: string[] = [];
  readonly undeliveredReplyTexts: string[] = [];
  readonly deniedTools: string[] = [];
  constructor(private servers: readonly string[], private callbacks: AgyEventCallbacks,
    private relay?: Pick<AgyRelay, "takeResult" | "nextSequence">) {}
  private emit<K extends Exclude<keyof AgyEventCallbacks, "toolRecords">>(key: K, value: any): void {
    try { this.callbacks[key]?.(value); }
    catch { try { this.callbacks.logEvent?.({ type: "agy_pipe_callback_error", callback: key }); } catch {} }
  }
  private canonical(record: CanonicalPipeRecord): void { this.emit("onCanonicalEvent", record); }
  outstandingTools(): number { return [...this.calls.values()].filter(call => !call.terminal).length; }
  activeTool(): string | null { return [...this.calls.values()].filter(call => !call.terminal).at(-1)?.name ?? null; }
  estimatedOutputTokens(): number { return Math.ceil(this.outputChars / 4); }
  private appendThinking(text: string): void {
    text = this.thinkingSurrogate + text;
    this.thinkingSurrogate = "";
    if (/[\ud800-\udbff]$/.test(text)) {
      this.thinkingSurrogate = text.slice(-1); text = text.slice(0, -1);
    }
    const count = characterCount(text);
    const keep = Math.min(count, THOUGHT_BLOCK_LIMIT - this.thinkingChars);
    this.thinking += characterPrefix(text, keep);
    this.thinkingChars += keep;
    this.thinkingOmitted += count - keep;
  }
  private thoughtRecord(thinking: string): void {
    this.thinkingWritten += characterCount(thinking);
    this.canonical({ role: "assistant", content: null, thinking, non_spoken: true, intermediate: true });
  }
  private flushThinking(): void {
    if (this.thinkingSurrogate) {
      this.thinkingSurrogate = "";
      this.appendThinking("\ufffd");
    }
    if (!this.thinkingChars && !this.thinkingOmitted) return;
    // Reserve one final notice so even exhausted turns can report subsequent omissions.
    const budget = Math.min(THOUGHT_BLOCK_LIMIT, THOUGHT_TURN_LIMIT - this.thinkingWritten - NOTICE_RESERVE);
    if (budget < NOTICE_RESERVE) this.thinkingOverflow += this.thinkingChars + this.thinkingOmitted;
    else {
      let text = sanitizeLogText(String(this.callbacks.toolRecords?.diagnostic(this.thinking) ?? this.thinking), this.thinkingOmitted > 0);
      let omitted = this.thinkingOmitted;
      let chars = characterCount(text);
      let notice = omitted ? `\n[${omitted} characters omitted.]` : "";
      while (chars + notice.length > budget) {
        const keep = Math.max(0, budget - notice.length);
        omitted += chars - keep;
        text = characterPrefix(text, keep); chars = keep;
        notice = `\n[${omitted} characters omitted.]`;
      }
      if (text || notice) this.thoughtRecord(text + notice);
    }
    this.thinking = ""; this.thinkingChars = 0; this.thinkingOmitted = 0;
  }

  private finish(id: string, call: Call, status: string, preview = this.outputs.get(id) ?? null, incomplete = false): void {
    if (call.terminal) return;
    this.flushThinking();
    this.outputs.delete(id);
    call.terminal = true; call.status = status;
    if (isAppReplyTool(call.name)) {
      const text = appReplySpeech(call.name, call.input);
      if (text.trim()) (status === "completed" ? this.appReplyTexts : this.undeliveredReplyTexts).push(text);
    }
    if (status === "completed") {
      this.completedToolUses.push({ id, name: call.name, inputChars: JSON.stringify(call.input).length });
      const room = roomSpeechLine(call.name, call.input), peer = peerSpeechLine(call.name, call.input);
      if (room) this.roomTexts.push(room);
      if (peer) this.peerTexts.push(peer);
    }
    // Consume even when ACP wins or the call did not complete, without displaying a stale result.
    // Prefer the full relay capture when ACP omitted output or replaced it with a truncation wrapper.
    const consumed = this.relay?.takeResult(call.name, call.input, call.sequence);
    const relayed = status === "completed" ? consumed : undefined;
    const useRelay = relayed?.preview != null && (preview === null || isAgyTruncatedOutput(preview));
    const contentSource = useRelay ? "relay" : preview !== null ? "acp" : "none";
    if (useRelay) preview = relayed!.preview;
    this.canonical({ role: "tool", tool_call_id: id, agy_status: status,
      ...(contentSource === "relay" && relayed?.isError ? { is_error: true } : {}),
      content: incomplete
        ? `Tool did not complete: ${status}` + (preview !== null ? `\nIncomplete output:\n${preview}` : "")
        : preview ?? (status === "completed" ? NO_OUTPUT_CAPTURED : `Tool did not complete: ${status}`),
      content_reported: preview !== null } as CanonicalPipeRecord);
    this.emit("onTuiStep", { kind: "tool", title: `${status === "completed" ? "Completed" : "Ended"}: ${call.name}`, collapsed: true });
    this.emit("logEvent", { type: "agy_pipe_tool_result_seen", id, name: call.name, status,
      content_reported: preview !== null, content_source: contentSource });
  }
  close(reason = "turn_ended"): void {
    this.flushThinking();
    for (const [id, call] of this.calls) this.finish(id, call, reason, this.outputs.get(id) ?? null, true);
    if (this.thinkingOverflow) {
      this.thoughtRecord(`[${this.thinkingOverflow} characters omitted after turn thought limit.]`);
      this.thinkingOverflow = 0;
    }
    this.outputs.clear();
  }
  observe(update: any): void {
    if (update.sessionUpdate === "agent_thought_chunk") {
      if (update.content?.type === "text" && typeof update.content.text === "string") {
        this.outputChars += update.content.text.length;
        this.appendThinking(update.content.text);
      }
      return;
    }
    if (update.sessionUpdate === "agent_message_chunk") {
      this.flushThinking();
      if (update.content?.type !== "text" || typeof update.content.text !== "string" || !update.content.text) return;
      this.outputChars += update.content.text.length;
      if (this.separate) { this.text = this.text.trimEnd() + "\n\n"; this.separate = false; }
      this.text += update.content.text; this.prose += update.content.text; return;
    }
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
    const id = update.toolCallId;
    if (typeof id !== "string" || !id) return;
    let call = this.calls.get(id);
    if (!call) {
      if (update.sessionUpdate !== "tool_call") return;
      const sequence = this.relay?.nextSequence() ?? 0;
      this.flushThinking();
      if (this.prose) {
        const bleed = stripAgyTurnBleed(this.prose);
        if (bleed.dropped > 0) {
          this.turnBleedDetected = true;
          if (this.text.endsWith(this.prose)) {
            const before = this.text.slice(0, this.text.length - this.prose.length);
            this.text = bleed.text ? before + bleed.text : before.trimEnd();
          }
          this.prose = bleed.text;
          this.emit("logEvent", { type: "agy_pipe_turn_bleed_dropped", stage: "intermediate", dropped_chars: bleed.dropped });
        }
        if (this.prose) this.canonical({ role: "assistant", content: this.prose, intermediate: true });
        this.prose = "";
      }
      if (this.text) this.separate = true;
      const wireName = typeof update.name === "string" && update.name.trim() ? update.name : undefined;
      const rawInput = update.args ?? update.rawInput ?? {};
      const resolved = agyResolveToolCall(wireName ?? "unknown tool", rawInput, this.servers);
      const name = resolved.name;
      const input = resolved.args;
      call = { name, wireName, input, rawInput, terminal: false, sequence }; this.calls.set(id, call);
      const serializedInput = JSON.stringify(input);
      this.outputChars += name.length + serializedInput.length;
      this.startedToolUses.push({ id, name, inputChars: serializedInput.length });
      this.emit("onToolUse", { id, name, input });
      this.canonical({ role: "assistant", content: null, tool_calls: [
        { id, type: "function", function: { name, arguments: JSON.stringify(input) } },
      ] });
      if (!isAppReplyTool(name)) this.nonAppToolUses.push({ id, name, inputChars: JSON.stringify(input).length });
      this.emit("onTuiStep", { kind: "tool", title: `Tool: ${name}`, collapsed: true });
      this.emit("logEvent", { type: "agy_pipe_tool_use_seen", id, name });
    }
    if (call.terminal) return;
    if (update.args !== undefined || update.rawInput !== undefined) {
      call.rawInput = update.args ?? update.rawInput;
      const updated = agyResolveToolCall(call.wireName ?? "unknown tool", call.rawInput, this.servers);
      call.input = updated.args;
      if (call.wireName === "call_mcp_tool" && updated.knownServer) call.name = updated.name;
    }
    // Optional patches replace a preview only when they carry displayable output.
    const preview = outputPreview(update.rawOutput) ?? outputPreview(update.content);
    if (preview !== null) {
      this.outputs.delete(id);
      this.outputs.set(id, preview);
      if (this.outputs.size > TOOL_OUTPUT_CACHE_LIMIT) this.outputs.delete(this.outputs.keys().next().value!);
    }
    if (["completed", "failed", "cancelled"].includes(update.status)) {
      this.finish(id, call, update.status);
    }
  }
  historyText(): string {
    return [...this.calls].map(([id, call]) => `[Tool ${call.name} (${id}): ${call.status ?? "turn_ended"}]`).join("\n");
  }
  finalizeText(): void {
    const proseBleed = stripAgyTurnBleed(this.prose);
    if (proseBleed.dropped > 0) {
      this.turnBleedDetected = true;
      if (this.text.endsWith(this.prose)) {
        const before = this.text.slice(0, this.text.length - this.prose.length);
        this.text = proseBleed.text ? before + proseBleed.text : before.trimEnd();
      }
      this.prose = proseBleed.text;
      this.emit("logEvent", { type: "agy_pipe_turn_bleed_dropped", stage: "final", dropped_chars: proseBleed.dropped });
    }
    const textBleed = stripAgyTurnBleed(this.text);
    if (textBleed.dropped > 0) {
      this.turnBleedDetected = true;
      this.text = textBleed.text;
      this.emit("logEvent", { type: "agy_pipe_turn_bleed_dropped", stage: "final_text", dropped_chars: textBleed.dropped });
    }
    const text = this.text.trimEnd(), prose = this.prose.trimEnd();
    if (!prose || !text.endsWith("\u9009")) return;
    const prefix = text.slice(0, -1);
    // Only the measured U+9009 artifact, never text with East Asian scripts or punctuation.
    if (!prefix || /\s$/.test(prefix)
      || /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}\u3000-\u303f\ufe30-\ufe4f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]/u.test(prefix)) return;
    const glyph = text.slice(-1);
    this.text = prefix;
    this.prose = prose.slice(0, -1);
    this.emit("logEvent", { type: "agy_pipe_trailing_glyph_dropped",
      codepoint: `U+${glyph.codePointAt(0)!.toString(16).toUpperCase()}` });
  }
  finalText(): string { return this.prose; }
}

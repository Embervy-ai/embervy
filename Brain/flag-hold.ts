import { isNativeClaudePipe } from "./heads";
// Provider-stop evidence and content-free conversation tombstones.
import { normalizeModel } from "./drift-guard";
export const STOPPED_TOOL_RESULT = "Not run: the response that made this tool call was stopped by a safety classifier.";
export const STOPPED_REPLY = "[a reply was stopped by the provider's safeguards and was not delivered]";
export const PREVIOUS_HELD = "[Brain: the previous turn was held. Completed actions and delivered replies, if any, remain; the failed attempt was not kept. The turn ended there.]";
export const UNCERTAIN_HELD_NOTICE = "Held: this turn ended with an error. It may have been stopped by the provider's safeguards or may be an ordinary failure. Nothing from the failed attempt was kept. Send your message again; if it is held again, rephrase it.";
export type FlagStage = "your message" | "the agent's answer" | "first turn after a cut";
export type FlagPolicy = "switch" | "hold";
export function flagPolicy(value?: string): FlagPolicy { return value?.trim().toLowerCase() === "hold" ? "hold" : "switch"; }
export function nativeFlagHold(head: { name: string; transport: string; pipeEnv?: Record<string, string> }, env: Record<string, string | undefined>): boolean {
  return flagPolicy(env.BRAIN_FLAG_POLICY) === "hold" && isNativeClaudePipe(head) && !env.ANTHROPIC_BASE_URL;
}
export function stoppedTool(content: unknown, isError = true): boolean {
  const text = typeof content === "string" ? content : Array.isArray(content) ? content.map(b => b?.type === "text" ? b.text : "").join("") : "";
  return isError && text === STOPPED_TOOL_RESULT;
}
export class FlagHeldError extends Error {
  constructor(readonly stage: FlagStage, readonly uncertain = false) { super("Provider-held turn"); this.name = "FlagHeldError"; }
}
export function previousHeld(times: readonly string[] = [], items: { tasks: readonly string[]; reminders: readonly string[] } = { tasks: [], reminders: [] }): string {
  const lines = [
    ...(times.length ? [`${times.length} message(s) from your person did not reach you (${times.join(", ")}). Their content was not kept; ask for it if it matters.`] : []),
    ...(items.tasks.length ? [`It carried the notice that background task(s) ended: ${items.tasks.join(", ")}. It is not sent again; task_status and task_output have the result.`] : []),
    ...(items.reminders.length ? [`It carried ${items.reminders.length} due reminder(s) of yours. They are not sent again; look at your own reminders.`] : []),
  ];
  return lines.length ? PREVIOUS_HELD.replace("The turn ended there.", lines.join(" ")) : PREVIOUS_HELD;
}

export function missingMessagesLine(times: readonly string[]): string {
  return `${times.length} of your messages did not reach the agent (${times.join(", ")}) and ${times.length === 1 ? "was" : "were"} not kept.`;
}

export function heldNotice(stage: FlagStage, uncertain = false, times: readonly string[] = []): string {
  if (uncertain && stage !== "first turn after a cut") return times.length
    ? `Held: this turn ended with an error. It may be an ordinary failure or a stop by the provider's safeguards. ${missingMessagesLine(times)} Nothing is sent again by itself: send ${times.length === 1 ? "it" : "them"} again if you want ${times.length === 1 ? "it" : "them"} to arrive, or rephrase ${times.length === 1 ? "it" : "them"} if this repeats.`
    : UNCERTAIN_HELD_NOTICE;
  if (stage === "your message") return "Held: the provider's safeguards stopped this message. It was left out of the conversation, so you are not stuck: rephrase it or ask something else.";
  if (stage === "the agent's answer") return "Held: the provider's safeguards stopped the agent's answer. What reached you before stays; the stopped part was left out. Ask differently, or use /undo to take the whole turn out.";
  return "Held: the first turn after a cut was stopped even without the bridge. The agent is waiting for your next message.";
}

// Only the CLI's anchored diagnostic is evidence, not discussion of safeguards.
export function flaggedApiError(text: unknown): { category?: string } | undefined {
  if (typeof text !== "string" || !text.trimStart().startsWith("API Error:") || !text.includes("safety measures that flagged this message")) return;
  const category = /safety measures that flagged this message for a ([^\r\n]+?) topic\b/.exec(text)?.[1];
  return { ...(category && category.length <= 40 && /^[\p{L}\p{N}]+(?:[ -][\p{L}\p{N}]+)*$/u.test(category) ? { category } : {}) };
}

function errorText(value: any): unknown { return typeof value === "string" ? value : value?.message; }
function assistantText(content: any): string {
  return typeof content === "string" ? content : Array.isArray(content)
    ? content.filter(b => b?.type === "text" && typeof b.text === "string").map(b => b.text).join("\n") : "";
}

// These terminal reasons follow OpenClaw's stop-reason list for the same CLI, with refusal included.
const CLI_ABORT_REASONS = new Set(["hook_stopped", "stop_hook_prevented", "aborted_tools", "aborted_streaming", "budget_exhausted", "refusal"]);

// These fields identify failures, not a documented provider-safeguard cause.
export function cliErrorOrRefusal(evt: any, hasAnswer = false): boolean {
  if (evt.type === "assistant") return evt.message?.stop_reason === "refusal";
  if (evt.type !== "result") return false;
  return evt.is_error === true || evt.subtype === "error" || (typeof evt.subtype === "string" && evt.subtype.startsWith("error_"))
    || evt.subtype === "refusal" || evt.status === "error" || (Array.isArray(evt.errors) && evt.errors.length > 0)
    || evt.stop_reason === "refusal" || evt.terminal_reason === "refusal"
    || (!hasAnswer && !assistantText(evt.result).trim() && [evt.terminal_reason, evt.stop_reason].some(reason => CLI_ABORT_REASONS.has(reason)));
}

export class FlagDetector {
  private zero = false;
  private answer = false;
  private streamText = "";
  private streamOrdinary = false;
  private acted = false;
  private streamModel = "";
  private seen = new Set<string>();
  private proven = false;
  get uncertain(): boolean { return !this.proven; }
  get hasStopEvidence(): boolean { return this.proven; }
  constructor(readonly ordered: string, readonly turn: number, readonly first: boolean, private emit: (event: any) => void) {}
  get stage(): FlagStage { return this.first ? "first turn after a cut" : this.acted ? "the agent's answer" : "your message"; }
  private evidence(signal: string, served: string, category?: string): void {
    const key = `${signal}:${served}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    if (signal !== "error_or_refusal" && signal !== "ordered_zero_output") this.proven = true;
    this.emit({ type: "provider_flag", ts: new Date().toISOString(), turn: this.turn, stage: this.stage, signal, ordered: this.ordered, served, ...(category ? { category } : {}) });
  }
  failure(evt: any): boolean { return cliErrorOrRefusal(evt, this.answer); }
  // A message_start usage of zero is normal streaming initialization, not an empty answer.
  observe(evt: any, monitorModel = true): boolean {
    if (evt.parent_tool_use_id) return false;
    const se = evt.type === "stream_event" ? evt.event : null;
    const msg = evt.type === "assistant" ? evt.message : se?.type === "message_start" ? se.message : null;
    if (se?.type === "message_start") { this.streamModel = msg?.model ?? ""; this.streamText = ""; this.streamOrdinary = false; }
    if (se && !this.streamOrdinary) {
      if (se.type === "content_block_start" && se.content_block?.type === "text") this.streamText += se.content_block.text ?? "";
      if (se.type === "content_block_delta" && typeof se.delta?.text === "string") this.streamText += se.delta.text;
      const prefix = this.streamText.trimStart();
      if (prefix && !"API Error:".startsWith(prefix) && !prefix.startsWith("API Error:")) {
        // Ordinary output cannot become an anchored diagnostic later. Avoid
        // retaining and rescanning an entire long streamed answer here.
        this.streamOrdinary = true;
        this.streamText = "";
      }
    }
    const texts: unknown[] = evt.type === "assistant" ? [assistantText(msg?.content), errorText(evt.error)]
      : evt.type === "result" ? [errorText(evt.error), ...(Array.isArray(evt.errors) ? evt.errors.map(errorText) : []), ...(this.failure(evt) ? [evt.result] : [])]
      : se ? [this.streamText] : [];
    let apiFlag = false;
    for (const text of texts) {
      const flagged = flaggedApiError(text);
      if (flagged) {
        this.evidence("flagged_api_error", msg?.model || this.streamModel || this.ordered, flagged.category);
        apiFlag = true;
        break;
      }
    }
    const served = msg?.model;
    if (monitorModel && typeof served === "string" && served && served !== "unknown" && !served.startsWith("<")) {
      if (normalizeModel(served) !== normalizeModel(this.ordered)) {
        this.evidence(this.zero ? "zero_output_then_switch" : "served_model_mismatch", served);
        return true;
      }
      if (evt.type === "assistant" && msg.usage?.output_tokens === 0) { this.zero = true; this.evidence("ordered_zero_output", served); }
    }
    if (monitorModel && se?.type === "message_delta" && se.usage?.output_tokens === 0 && normalizeModel(this.streamModel) === normalizeModel(this.ordered)) {
      this.zero = true; this.evidence("ordered_zero_output", this.streamModel);
    }
    if (apiFlag) return true;
    if (evt.type === "user") for (const block of Array.isArray(evt.message?.content) ? evt.message.content : []) {
      if (block.type === "tool_result") this.answer = false;
      if (block.type === "tool_result" && stoppedTool(block.content, block.is_error === true)) {
        this.acted = true; this.evidence("stopped_tool", this.streamModel || this.ordered);
      }
    }
    if (evt.type === "assistant") {
      const tools = Array.isArray(msg?.content) && msg.content.some((b: any) => b?.type === "tool_use");
      const text = assistantText(msg?.content).trim();
      if (tools || text) this.acted = true;
      if (tools) this.answer = false;
      else if (text) this.answer = true;
    }
    // Do not let the streamed diagnostic itself turn a rejected input into an answer.
    if (se && (this.streamOrdinary || (se.type === "message_stop" && this.streamText.trim()))) {
      this.acted = true; this.answer = true;
    }
    return false;
  }
  error(): void { this.evidence("error_or_refusal", this.streamModel || this.ordered); }
}

// External memory helpers may expose CLI JSONL or a plain diagnostic. Never
// inspect archived conversation prose as helper output.
export function helperOutputHasStop(output: string): boolean {
  let stopped = false;
  const detector = new FlagDetector("", 0, false, () => { stopped = true; });
  for (const line of output.split(/\r?\n/)) {
    if (flaggedApiError(line) || stoppedTool(line.trim())) return true;
    try {
      const evt = JSON.parse(line);
      // A JSON string or a successful result can itself be a stop diagnostic.
      const result = typeof evt === "string" ? evt : evt?.type === "result" ? assistantText(evt.result) : "";
      if (flaggedApiError(result) || stoppedTool(result.trim())) return true;
      if (!evt || typeof evt !== "object") continue;
      detector.observe(evt, false);
      // Unlike an interactive turn, a file-editing helper needs no answer text.
      if (cliErrorOrRefusal(evt, true)) return true;
    } catch { /* Non-protocol helper output is not stop evidence. */ }
  }
  return stopped;
}

type RecordLike = Record<string, any>;

// A held turn keeps only the completed prefix. Tool calls without results are
// attempts, not completed actions. The marker is replayable by every log reader.
function completedHeldPrefix<T extends RecordLike>(records: T[], keepUser: boolean): T[] {
  const stoppedAt = records.findIndex(r => r.provider_stopped_placeholder);
  const prefix = stoppedAt < 0 ? records : records.slice(0, stoppedAt);
  const completed = new Set(records.filter(r => r.role === "tool").map(r => r.tool_call_id));
  const calls = new Set(prefix.flatMap(r => (r.tool_calls ?? []).map((c: any) => c.id)));
  let lastResult = -1;
  prefix.forEach((r, i) => { if (r.role === "tool" && calls.has(r.tool_call_id)) lastResult = i; });
  const kept: T[] = [];
  for (let i = 0; i < prefix.length; i++) {
    const r = prefix[i];
    if (r.role === "user") { if (keepUser) kept.push(r); continue; }
    if (r.role === "tool") { if (calls.has(r.tool_call_id)) kept.push(r); continue; }
    if (r.tool_calls?.length) {
      const done = r.tool_calls.filter((c: any) => completed.has(c.id));
      if (done.length) kept.push({ ...r, content: done.length === r.tool_calls.length ? r.content : null, tool_calls: done });
    } else if (r.role === "assistant" && i < lastResult) kept.push(r);
  }
  // A placeholder can occupy the assistant's position before an already
  // completed sibling's result. Keep that result with its surviving call.
  for (const r of records.slice(prefix.length)) if (r.role === "tool" && calls.has(r.tool_call_id)) kept.push(r);
  if (keepUser || kept.length) {
    const source = records[stoppedAt] ?? records.at(-1) ?? {};
    kept.push({ role: "assistant", content: STOPPED_REPLY, ts: source.ts, flag_turn: source.flag_turn,
      flag_at: source.flag_at, provider_stopped_placeholder: true, flag_complete: true,
      ...(source.provider_message ? { provider_message: source.provider_message, stopped_tool_ids: source.stopped_tool_ids ?? [] } : {}) } as unknown as T);
  }
  return kept.map(r => ({ ...r, flag_retained: true }));
}

// Apply tombstones BEFORE slicing by time, folding outreach receipts or rendering text.
// Undo is a live-window operation; archives intentionally retain undone turns.
export function safeConversation<T extends RecordLike>(records: readonly T[], archive = false): T[] {
  // Steering writes have provisional ownership until the CLI echoes their UUID.
  // Apply corrections and redelivery tombstones before any turn-level filtering.
  const steerOwners = new Map<string, string>();
  const requeuedSteers = new Set<string>();
  for (const r of records) {
    if (r.flag_action === "steer_owner") steerOwners.set(r.flag_steer_uuid, r.flag_turn);
    if (r.flag_action === "steer_requeued" || r.flag_action === "steer_discarded") requeuedSteers.add(r.flag_steer_uuid);
  }
  records = records.flatMap(r => {
    if (r.flag_action || !r.flag_steer_uuid) return [r];
    if (requeuedSteers.has(r.flag_steer_uuid)) return [];
    const owner = steerOwners.get(r.flag_steer_uuid);
    return [owner && owner !== r.flag_turn ? { ...r, flag_turn: owner } : r];
  });
  // Successful receipts before a classifier stop cannot be undone by a sibling
  // stop in the same model message. Keep only their calls, never rejected prose.
  const owners = new Map<string, string>();
  for (const r of records) for (const c of r.tool_calls ?? []) owners.set(c.id, r.provider_message ?? c.id);
  const stopIndexes = new Map<string, number>();
  records.forEach((r, i) => {
    if (r.role === "tool" && (r.provider_stopped || stoppedTool(r.content, r.is_error !== false))) {
      const owner = owners.get(r.tool_call_id);
      if (owner && !stopIndexes.has(owner)) stopIndexes.set(owner, i);
    }
  });
  const completedBeforeStop = new Set<string>();
  records.forEach((r, i) => {
    const stop = stopIndexes.get(owners.get(r.tool_call_id) ?? "");
    if (r.role === "tool" && stop !== undefined && i < stop) completedBeforeStop.add(r.tool_call_id);
  });
  if (completedBeforeStop.size) records = records.flatMap(r => {
    if (!r.tool_calls?.some((c: any) => completedBeforeStop.has(c.id))) return [r];
    const done = r.tool_calls.filter((c: any) => completedBeforeStop.has(c.id));
    const pending = r.tool_calls.filter((c: any) => !completedBeforeStop.has(c.id));
    const kept = { ...r, content: null, tool_calls: done, provider_message: `${r.provider_message ?? done[0].id}:completed` };
    return pending.length ? [kept, { ...r, tool_calls: pending }] : [kept];
  });
  const held = new Set<string>(), undone = new Set<string>(), stopped = new Set<string>();
  const partial = new Map<string, boolean>();
  for (const r of records) {
    if (r.flag_action === "held" && r.flag_turn) {
      if (r.flag_keep_completed) partial.set(r.flag_turn, r.flag_keep_user === true);
      else held.add(r.flag_turn);
    }
    if (r.flag_action === "undo" && r.flag_turn) undone.add(r.flag_turn);
    for (const id of r.stopped_tool_ids ?? []) stopped.add(id);
    if (r.role === "tool" && (r.provider_stopped || stoppedTool(r.content, r.is_error !== false))) stopped.add(r.tool_call_id);
  }
  const messageTools = new Map<string, string[]>();
  for (const r of records) if (r.provider_message && r.tool_calls?.length) messageTools.set(r.provider_message,
    [...(messageTools.get(r.provider_message) ?? []), ...r.tool_calls.map((c: any) => c.id)]);
  const rejectedMessages = new Set<string>(records.filter(r => r.provider_stopped_placeholder && r.provider_message).map(r => r.provider_message));
  for (const r of records) if (r.tool_calls?.some((c: any) => stopped.has(c.id))) {
    if (r.provider_message) rejectedMessages.add(r.provider_message);
    for (const call of r.tool_calls) stopped.add(call.id);
  }
  for (const message of rejectedMessages) for (const id of messageTools.get(message) ?? []) stopped.add(id);
  // Older aggregate pipe answers also included undelivered app replies. Remove
  // those copies in the same turn, not just their original tool-call records.
  const forbiddenByTurn = new Map<string, Set<string>>();
  const turnKeys: string[] = [];
  let legacyTurn = 0;
  for (const r of records) {
    if (r.role === "user" && !r.origin) legacyTurn++;
    const key = r.flag_turn ?? `legacy:${legacyTurn}`;
    turnKeys.push(key);
    if (r.tool_calls?.some((c: any) => stopped.has(c.id)) || (r.provider_message && rejectedMessages.has(r.provider_message))) {
      const snippets = forbiddenByTurn.get(key) ?? new Set<string>();
      if (typeof r.content === "string" && r.content) snippets.add(r.content);
      for (const call of r.tool_calls ?? []) {
        try {
          const input = JSON.parse(call.function?.arguments ?? "{}");
          for (const field of ["text", "caption"]) if (typeof input[field] === "string" && input[field]) snippets.add(input[field]);
        } catch { /* A malformed argument record is removed with its attempt. */ }
      }
      forbiddenByTurn.set(key, snippets);
    }
  }
  const out: T[] = [];
  const placeholders = new Set<string>();
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    if (r.flag_action) continue;
    if (r.flag_held || held.has(r.flag_turn) || (!archive && (r.flag_undone || undone.has(r.flag_turn)))) continue;
    if (r.provider_stopped_placeholder) { out.push(r); continue; }
    const bad = r.provider_stopped || (r.provider_message && rejectedMessages.has(r.provider_message)) || r.tool_calls?.some((c: any) => stopped.has(c.id)) || (r.role === "tool" && stopped.has(r.tool_call_id));
    if (bad) {
      if (r.role !== "tool") {
        const key = r.provider_message || r.tool_calls?.[0]?.id || String(i);
        if (!placeholders.has(key)) {
          placeholders.add(key);
          out.push({ role: "assistant", content: STOPPED_REPLY, ts: r.ts, flag_turn: r.flag_turn, provider_message: r.provider_message, stopped_tool_ids: messageTools.get(r.provider_message) ?? r.tool_calls?.map((c: any) => c.id) ?? [], provider_stopped_placeholder: true } as unknown as T);
        }
      }
      continue;
    }
    const forbidden = forbiddenByTurn.get(turnKeys[i]);
    if (r.role === "assistant" && r.via === "pipe" && forbidden?.size) {
      const clean: RecordLike = { ...r };
      for (const field of ["content", "pipe_final_text", "outreach_text", "gateway_text"]) if (typeof clean[field] === "string") {
        for (const snippet of forbidden) clean[field] = clean[field].split(snippet).join(STOPPED_REPLY);
      }
      out.push(clean as T);
    } else out.push(r);
  }
  if (!partial.size) return out;
  const prefixes = new Map([...partial].map(([turn, keepUser]) => [turn, completedHeldPrefix(out.filter(r => r.flag_turn === turn), keepUser)]));
  const emitted = new Set<string>();
  return out.flatMap(r => {
    if (!prefixes.has(r.flag_turn)) return [r];
    if (emitted.has(r.flag_turn)) return [];
    emitted.add(r.flag_turn);
    return prefixes.get(r.flag_turn)!;
  });
}

export function undoLastCompletedTurn<T extends RecordLike>(history: T[]): { id: string; at: string } | null {
  const end = [...history].reverse().find(r => r.flag_complete && !r.flag_held && !r.flag_undone && r.flag_turn);
  if (!end) return null;
  const turn = history.filter(r => r.flag_turn === end.flag_turn);
  for (const r of turn) r.flag_undone = true;
  return { id: end.flag_turn, at: turn.find(r => r.flag_at)?.flag_at ?? end.flag_at };
}

// Only a content-free initial turn may use this deletion-only ladder.
export function nextStartOmission(hasInlet: boolean, hasBridge: boolean): "inlet" | "bridge" | null {
  return hasInlet ? "inlet" : hasBridge ? "bridge" : null;
}

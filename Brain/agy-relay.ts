import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server, type Socket } from "node:net";
import { chmodSync, chownSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AgyMcpServer } from "./agy-pipe";
import { createHash } from "node:crypto";
import { agyToolInput, agyToolName, outputPreview } from "./agy-events";

export const RELAY_MESSAGE_BYTES = 256_000;
export const RELAY_RESULT_LIMIT = 128;
export const RELAY_RESULT_CHARS = 512_000;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** Hash the full sorted JSON, not a clipped/redacted argument preview. */
function resultKey(name: string, input: unknown): string {
  const sort = (value: any): any => Array.isArray(value) ? value.map(sort)
    : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sort(value[key])])) : value;
  return digest(JSON.stringify([name, sort(agyToolInput(input))]));
}
export type AgyRelayResult = { preview: string | null; isError: boolean };
type Captured = AgyRelayResult & { fingerprint: string; sequence: number };
type ResultGroup = { pending: number; results: Captured[]; ambiguous: boolean };
type DropReason = "request_limit" | "char_limit" | "duplicate_id" | "oversized_frame" | "invalid_frame" | "rpc_error";

/** What is kept of a frame over the limit: its first bytes, its last bytes and its size. */
export type OversizedFrame = { head: Buffer; tail: Buffer; total: number };
const RELAY_TAIL_BYTES = 256;
const RELAY_OVERSIZED_TEXT = 16_000;

/** The response id of an oversized frame, read only where it cannot be part of the result: as a leading member
 * directly before "result", or as the very last envelope member of a frame that starts with "result".
 * Requests, errors, anything else and two different ids give no id: rather no text than a wrongly attributed one. */
export function oversizedFrameId(frame: OversizedFrame): string | number | undefined {
  const token = String.raw`("(?:[^"\\]|\\.){0,200}"|-?\d{1,20})`, version = String.raw`(?:"jsonrpc"\s*:\s*"2\.0"\s*,\s*)?`;
  const head = frame.head.subarray(0, 600).toString("utf8"), tail = frame.tail.toString("utf8");
  const leading = new RegExp(String.raw`^[ \t\r\n]*\{\s*${version}"id"\s*:\s*${token}\s*,\s*${version}"result"\s*:`).exec(head);
  const trailing = new RegExp(String.raw`^[ \t\r\n]*\{\s*${version}"result"\s*:`).test(head)
    ? new RegExp(String.raw`\}\s*,\s*${version}"id"\s*:\s*${token}\s*(?:,\s*"jsonrpc"\s*:\s*"2\.0"\s*)?\}\s*$`).exec(tail) : null;
  const last = new RegExp(String.raw`"id"\s*:\s*${token}\s*(?:,\s*"jsonrpc"\s*:\s*"2\.0"\s*)?\}\s*$`).exec(tail);
  const match = leading ?? trailing;
  if (!match || (leading && last && last[1] !== leading[1])) return;
  try { const id = JSON.parse(match[1]); return typeof id === "string" || typeof id === "number" ? id : undefined; } catch { return; }
}

/** The beginning of an oversized result's text, only when the result starts with a text block; otherwise "". */
export function oversizedFrameText(frame: OversizedFrame): string {
  const head = frame.head.toString("utf8");
  const start = /"result"\s*:\s*\{\s*"content"\s*:\s*\[\s*\{\s*"type"\s*:\s*"text"\s*,\s*"text"\s*:\s*"/.exec(head.slice(0, 800));
  if (!start) return "";
  let raw = head.slice(start.index + start[0].length, start.index + start[0].length + RELAY_OVERSIZED_TEXT);
  const closed = /^(?:[^"\\]|\\.)*"/.exec(raw);
  if (closed) raw = closed[0].slice(0, -1);
  // Never cut inside an escape: drop a dangling backslash or a partial \uXXXX, and no half surrogate pair at the end.
  for (let cut = 0; cut < 8 && raw; cut++) {
    try { return (JSON.parse(`"${raw}"`) as string).toWellFormed().replace(/�$/, ""); } catch { raw = raw.slice(0, -1); }
  }
  return "";
}

/** A passive bounded NDJSON reader. Broken/oversized frames never affect the pipe.
 * With an oversized handler the reader keeps a bounded head and tail of such a frame and reports it at its end. */
class McpObserver {
  private bytes = Buffer.alloc(0);
  private dropping = false;
  private over: OversizedFrame | null = null;
  constructor(private active: () => boolean, private message: (value: any) => void,
    private dropped: (reason: DropReason) => void, private oversized?: (frame: OversizedFrame) => void) {}
  reset(): void {
    // A partial old frame must not be interpreted as a new turn's frame.
    this.dropping ||= this.bytes.length > 0 || this.over !== null;
    this.bytes = Buffer.alloc(0); this.over = null;
  }
  read(chunk: Buffer): void {
    try {
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start), end = newline < 0 ? chunk.length : newline;
        const length = end - start;
        if (!this.active()) {
          this.bytes = Buffer.alloc(0); this.dropping = true; this.over = null;
        } else if (this.over) {
          this.over.total += length;
          if (length) this.over.tail = Buffer.concat([this.over.tail, chunk.subarray(start, end)]).subarray(-RELAY_TAIL_BYTES);
        } else if (!this.dropping && this.bytes.length + length > RELAY_MESSAGE_BYTES) {
          if (this.oversized) {
            const whole = Buffer.concat([this.bytes, chunk.subarray(start, end)]);
            this.over = { head: Buffer.from(whole.subarray(0, RELAY_MESSAGE_BYTES)), tail: Buffer.from(whole.subarray(-RELAY_TAIL_BYTES)), total: whole.length };
          } else { this.dropped("oversized_frame"); this.dropping = true; }
          this.bytes = Buffer.alloc(0);
        }
        if (!this.dropping && !this.over && length) this.bytes = Buffer.concat([this.bytes, chunk.subarray(start, end)]);
        if (newline < 0) break;
        const frame = this.bytes, over = this.over; this.bytes = Buffer.alloc(0); this.over = null;
        if (over) { try { this.oversized?.(over); } catch {} }
        else if (!this.dropping && frame.length) {
          let value: any;
          try { value = JSON.parse(frame.toString("utf8")); }
          catch { this.dropped("invalid_frame"); }
          if (value !== undefined) this.message(value);
        }
        this.dropping = false; start = newline + 1;
      }
    } catch { this.bytes = Buffer.alloc(0); this.dropping = true; this.over = null; }
  }
}


export interface AgyRelayOptions {
  directory: string; runtime?: string; group?: string; cwd: string;
  logEvent?: (event: Record<string, unknown>) => void;
}
type Entry = { name: string; path: string; server: Server; child: ChildProcess; socket?: Socket; connected: boolean; exited: Promise<void> };

function groupId(group?: string): number | undefined {
  if (!group) return undefined;
  if (/^\d+$/.test(group)) return Number(group);
  const row = readFileSync("/etc/group", "utf8").split("\n").find(row => row.split(":")[0] === group);
  if (!row) throw new Error("agy relay: group not found");
  return Number(row.split(":")[2]);
}

// Observe MCP IDs per connection without changing bytes; match ACP by canonical name and sorted arguments.
// Consume only unambiguous results (identical concurrent outputs may use oldest first); ACP output wins.
// Retain bounded, redacted previews only within a turn; discard stale, malformed and oversized observations.
export class AgyRelay {
  private entries: Entry[] = [];
  private directory?: string;
  private stopping?: Promise<void>;
  private capturing = false;
  private overflow = false;
  private groups = new Map<string, ResultGroup>();
  // Open requests plus unconsumed results, not lifetime requests in this turn.
  private requests = 0;
  private sequence = 0;
  private dropped = new Set<DropReason>();
  private chars = 0;
  private resets: Array<() => void> = [];
  private serverNames: string[] = [];
  constructor(private options: AgyRelayOptions) {}
  beginTurn(): void { this.endTurn(); this.capturing = true; }
  endTurn(): void {
    this.capturing = false; this.overflow = false; this.dropped.clear();
    this.clearCapture();
  }
  /** Shared observation order for MCP requests and first-seen ACP tool calls. */
  nextSequence(): number { return ++this.sequence; }
  private clearCapture(): void {
    this.groups.clear(); this.requests = 0; this.chars = 0;
    for (const reset of this.resets) reset();
  }
  private drop(reason: DropReason, name: string): void {
    if (!this.capturing || this.dropped.has(reason)) return;
    this.dropped.add(reason);
    this.log({ type: "agy_relay_capture_dropped", reason, name });
  }
  resultStats(): { entries: number; pending: number; chars: number } {
    return { entries: [...this.groups.values()].reduce((n, group) => n + group.results.length, 0),
      pending: [...this.groups.values()].reduce((n, group) => n + group.pending, 0), chars: this.chars };
  }
  private abandon(reason: DropReason, server: string): void {
    this.drop(reason, server);
    this.overflow = true; this.clearCapture();
  }
  private release(result: Captured): void {
    this.requests--; this.chars -= result.preview?.length ?? 0;
  }
  takeResult(name: string, input: unknown, afterSequence = 0): AgyRelayResult | undefined {
    try {
      const key = resultKey(name, input), group = this.groups.get(key);
      if (!group) return;
      // Request order, not response arrival: a late reply can still belong to an older call.
      group.results = group.results.filter(result => {
        if (result.sequence > afterSequence) return true;
        this.release(result); return false;
      });
      // An outstanding identical request may still return a different result.
      // Keep ambiguity until this batch has been drained, but consume even when hidden.
      if (group.pending || group.results.some(result => result.fingerprint !== group.results[0]?.fingerprint)) {
        group.ambiguous = true;
      }
      // Consume oldest request first even when replies arrived in reverse order.
      group.results.sort((a, b) => a.sequence - b.sequence);
      const result = group.results.shift();
      if (result) this.release(result);
      if (!group.pending && !group.results.length) this.groups.delete(key);
      return group.ambiguous ? undefined : result;
    } catch { return; }
  }
  private observers(server: string): { request: McpObserver; response: McpObserver } {
    const pending = new Map<string, { key: string; sequence: number }>();
    const requestId = (id: unknown) => digest(JSON.stringify(id) ?? "null");
    const active = () => this.capturing;
    const dropped = (reason: DropReason) => this.drop(reason, server);
    const request = new McpObserver(active, message => {
      if (!message?.method || !["string", "number"].includes(typeof message.id)) return;
      const sequence = this.nextSequence();
      if (this.overflow || message.method !== "tools/call" || typeof message.params?.name !== "string") return;
      const id = requestId(message.id);
      if (pending.has(id)) { this.abandon("duplicate_id", server); return; }
      const name = agyToolName(`mcp_${server}_${message.params.name}`, this.serverNames);
      if (!name.knownServer) return; // Same ambiguity rules as ACP.
      if (this.requests >= RELAY_RESULT_LIMIT) { this.abandon("request_limit", server); return; }
      const key = resultKey(name.name, message.params.arguments ?? {});
      const group = this.groups.get(key) ?? { pending: 0, results: [], ambiguous: false };
      this.requests++; group.pending++; this.groups.set(key, group); pending.set(id, { key, sequence });
    }, dropped);
    const response = new McpObserver(active, message => {
      if (!message || message.method) return;
      if (message.error !== undefined) dropped("rpc_error");
      if (this.overflow || !["string", "number"].includes(typeof message.id)) return;
      const id = requestId(message.id);
      if (!pending.has(id)) return;
      const { key, sequence } = pending.get(id)!; pending.delete(id);
      const group = this.groups.get(key);
      if (!group) return;
      group.pending--;
      if (message.error !== undefined || !Array.isArray(message.result?.content)) {
        this.requests--; group.ambiguous = true;
        if (!group.pending && !group.results.length) this.groups.delete(key);
        return;
      }
      const text = message.result.content.map((block: any) => {
        if (block?.type === "text" && typeof block.text === "string") return block.text;
        if (block?.type === "resource" && typeof block.resource?.text === "string") return block.resource.text;
        return `[${typeof block?.type === "string" && /^[a-zA-Z_-]{1,24}$/.test(block.type) ? block.type : "content"}]`;
      }).join("\n");
      const preview = outputPreview(text), isError = message.result.isError === true;
      // Compare full text and error semantics before sanitation/clipping; retain only a digest.
      const fingerprint = digest(JSON.stringify([text, isError]));
      this.chars += preview?.length ?? 0;
      if (this.chars > RELAY_RESULT_CHARS) { this.abandon("char_limit", server); return; }
      group.results.push({ preview, isError, fingerprint, sequence });
    }, dropped, frame => {
      // A result over the frame limit keeps its beginning when its id is certain; otherwise it is dropped as before.
      const raw = this.overflow ? undefined : oversizedFrameId(frame);
      const id = raw === undefined ? undefined : requestId(raw);
      if (id === undefined || !pending.has(id)) { dropped("oversized_frame"); return; }
      const { key, sequence } = pending.get(id)!; pending.delete(id);
      const group = this.groups.get(key);
      if (!group) return;
      group.pending--;
      const start = outputPreview(oversizedFrameText(frame));
      const preview = `${start ? `${start}\n` : ""}[result too large to show in full: ${frame.total} bytes]`;
      this.chars += preview.length;
      if (this.chars > RELAY_RESULT_CHARS) { this.abandon("char_limit", server); return; }
      group.results.push({ preview, isError: false, fingerprint: digest(JSON.stringify(["oversized", frame.total, digest(frame.head.toString("latin1")), digest(frame.tail.toString("latin1"))])), sequence });
      this.log({ type: "agy_relay_capture_truncated", name: server, bytes: frame.total });
    });
    this.resets.push(() => { pending.clear(); request.reset(); response.reset(); });
    return { request, response };
  }
  private log(event: Record<string, unknown>): void { try { this.options.logEvent?.(event); } catch {} }
  async start(specs: AgyMcpServer[]): Promise<AgyMcpServer[]> {
    if (this.directory || this.stopping) throw new Error("agy relay: already started or stopped");
    this.serverNames = specs.map(spec => spec.name);
    const gid = groupId(this.options.group);
    const mode = gid === undefined ? 0o700 : 0o750;
    const root = resolve(this.options.directory);
    mkdirSync(root, { recursive: true, mode });
    const stat = lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o002) || stat.uid !== process.getuid?.())
      throw new Error("agy relay: directory must be owned by Brain and not world-writable or a symlink");
    const protect = (path: string, permissions: number) => {
      if (gid !== undefined) chownSync(path, process.getuid!(), gid);
      chmodSync(path, permissions);
    };
    protect(root, mode);
    this.directory = mkdtempSync(join(root, "pipe-"));
    try {
      protect(this.directory, mode);
      const client = join(this.directory, "relay.ts");
      copyFileSync(join(import.meta.dir, "agy-relay-client.ts"), client);
      protect(client, gid === undefined ? 0o600 : 0o640);
      const result: AgyMcpServer[] = [];
      for (const [index, spec] of specs.entries()) {
        if (this.stopping) throw new Error("agy relay: stopped during birth");
        const path = join(this.directory, `${index}.sock`);
        if (Buffer.byteLength(path) > 103) throw new Error("agy relay: socket path too long; set BRAIN_AGY_RELAY_DIR to a shorter path");
        const child = spawn(spec.command, spec.args, { cwd: this.options.cwd,
          env: { ...process.env, ...Object.fromEntries((spec.env ?? []).map(e => [e.name, e.value])) },
          stdio: ["pipe", "pipe", "pipe"], detached: true });
        const server = createServer({ allowHalfOpen: true }, socket => {
          if (entry.connected || child.exitCode !== null || child.signalCode !== null || this.stopping) { socket.destroy(); return; }
          entry.connected = true; entry.socket = socket;
          socket.allowHalfOpen = true;
          socket.on("error", () => socket.destroy());
          const observe = this.observers(spec.name);
          socket.on("data", bytes => observe.request.read(bytes));
          child.stdout!.on("data", bytes => observe.response.read(bytes));
          socket.pipe(child.stdin!); child.stdout!.pipe(socket);

          socket.on("close", () => { child.stdin?.end(); });
        });
        const entry: Entry = { name: spec.name, path, child, server, connected: false, exited: Promise.resolve() };
        this.entries.push(entry);
        child.stdin!.on("error", () => entry.socket?.destroy());
        child.stderr!.resume(); // Never log tool contents or keys.
        entry.exited = new Promise(resolveExit => {
          const ended = () => {
            // Drain already buffered stdout before closing the client. Killing the
            // socket on child exit can silently discard the last MCP response.
            if (entry.socket) {
              const socket = entry.socket;
              if (child.stdout?.readableEnded) socket.end();
              else child.stdout?.once("end", () => socket.end());
              const timer = setTimeout(() => socket.destroy(), 1000);
              timer.unref(); socket.once("close", () => clearTimeout(timer));
            } else child.stdout?.resume();
            server.close(); rmSync(path, { force: true });
            if (!this.stopping) this.log({ type: "agy_relay_server_exit", name: spec.name });
            resolveExit();
          };
          child.once("exit", ended); child.once("error", ended);
        });
        await new Promise<void>((resolveListen, reject) => {
          const failed = () => reject(new Error(`agy relay: server failed to start: ${spec.name}`));
          child.once("error", failed); child.once("exit", failed);
          server.once("error", reject); server.listen(path, () => {
            child.removeListener("error", failed); child.removeListener("exit", failed);
            server.removeListener("error", reject); server.on("error", () => { this.log({ type: "agy_relay_socket_error", name: spec.name }); });
            resolveListen();
          });
        });
        protect(path, gid === undefined ? 0o600 : 0o660);
        // Spawn errors/early exits are startup failures, not a usable relay.
        if (!child.pid || child.exitCode !== null || child.signalCode !== null) throw new Error(`agy relay: server failed to start: ${spec.name}`);
        this.log({ type: "agy_relay_server_started", name: spec.name, pid: child.pid });
        result.push({ name: spec.name, command: this.options.runtime || process.execPath, args: [client, path], env: [] });
      }
      return result;
    } catch (error) { await this.stop(); throw error; }
  }
  stop(): Promise<void> { return this.stopping ??= this.close(); }
  private async close(): Promise<void> {
    this.endTurn();
    const signal = (entry: Entry, signal: NodeJS.Signals) => { try { if (entry.child.pid) process.kill(-entry.child.pid, signal); } catch {} };
    for (const entry of this.entries) { entry.socket?.destroy(); entry.server.close(); signal(entry, "SIGTERM"); }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.all(this.entries.map(e => e.exited)), new Promise(resolve => { timer = setTimeout(resolve, 500); })]);
    clearTimeout(timer);
    // Also terminate descendants that kept a pipe open after their parent exited.
    for (const entry of this.entries) signal(entry, "SIGKILL");
    if (this.directory) rmSync(this.directory, { recursive: true, force: true });
  }
}

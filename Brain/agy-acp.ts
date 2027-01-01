import { spawn, type Subprocess } from "bun";
import { PipeNotSentError } from "./claude-pipe";

export class AcpRpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message); this.name = "AcpRpcError";
  }
}
export class AgyAuthenticationError extends AcpRpcError {
  constructor(message = "Authentication required", data?: unknown) {
    super(-32000, message, data); this.name = "AgyAuthenticationError";
  }
}
export class AcpTransportError extends Error {
  constructor(message: string) { super(message); this.name = "AcpTransportError"; }
}
export interface AgyTurnEffects {
  appReplyTexts: string[]; roomTexts: string[]; peerTexts: string[];
  startedToolUses: Array<{ id: string; name: string; inputChars: number }>;
  completedToolUses: Array<{ id: string; name: string; inputChars: number }>;
  deniedTools: string[];
  replayUnsafe?: boolean;
}
export function agyTurnEffects(error: unknown): AgyTurnEffects | undefined {
  return (error as { completedEffects?: AgyTurnEffects } | null)?.completedEffects;
}
export class AgyProcessEndedError extends AcpTransportError {
  completedEffects?: AgyTurnEffects;
  constructor(reason: string, stderrBytes: number, tail: string) {
    super(`AgyAcp: ${reason}; stderr bytes=${stderrBytes}${tail ? `; last lines:\n${tail}` : ""}`);
    this.name = "AgyProcessEndedError";
  }
}

export interface AcpOptions {
  cwd: string;
  // Executable or argv prefix; the ACP subcommand is appended without a shell.
  binary?: string | readonly string[];
  env?: Record<string, string | undefined>;
  geminiDir?: string;
  appDataDir?: string;
  agent?: string;
  logEvent?: (event: any) => void;
  onNotification?: (method: string, params: any) => void;
  onRequest?: (method: string, params: any, afterResponse: (callback: () => void) => void) => unknown | Promise<unknown>;
}
type Pending = {
  resolve: (value: any) => void; reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>; written: boolean;
  onWritten?: () => void; onSettled?: (result?: any, error?: Error) => void;
};

export function agyChildEnvironment(explicit: AcpOptions["env"] = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(process.env))
    if (/^(PATH|HOME|LANG|TERM|TMPDIR|LC_.*|XDG_.*)$/.test(name)) env[name] = value;
  return { ...env, ...explicit };
}

export function agyLoginCommand(env: Record<string, string | undefined>): string {
  const quote = (value: string) => /^[A-Za-z0-9_./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
  return [env.BRAIN_AGY_BIN?.trim() || "agy", "acp",
    ...(env.BRAIN_AGY_GEMINI_DIR?.trim() ? ["--gemini-dir", env.BRAIN_AGY_GEMINI_DIR.trim()] : []),
    ...(env.BRAIN_AGY_APP_DATA_DIR?.trim() ? ["--app-data-dir", env.BRAIN_AGY_APP_DATA_DIR.trim()] : []), "--login"].map(quote).join(" ");
}

/** Newline-delimited JSON-RPC; stdout is protocol data, stderr is diagnostic only. */
export class AgyAcp {
  private proc?: Subprocess<"pipe", "pipe", "pipe">;
  private pending = new Map<number, Pending>();
  private nextId = 0;
  private closed = false;
  private stopping = false;
  private stopPromise?: Promise<void>;
  private reader?: Promise<void>;
  private diagnostics?: Promise<void>;
  private stdoutReader?: ReadableStreamDefaultReader<Uint8Array>;
  private stderrReader?: ReadableStreamDefaultReader<Uint8Array>;
  private eof = false;
  private stderrTail = "";
  private stderrBytes = 0;
  malformedLines = 0;
  static readonly maxLineBytes = 8 * 1024 * 1024;

  constructor(private readonly options: AcpOptions) {}
  private log(event: any): void { try { this.options.logEvent?.(event); } catch {} }
  private callback(fn?: () => void): void {
    try { fn?.(); } catch { this.log({ type: "agy_acp_callback_error" }); }
  }
  private ended(reason: string): AgyProcessEndedError {
    return new AgyProcessEndedError(reason, this.stderrBytes, this.stderrTail.split("\n").slice(-8).join("\n"));
  }

  start(): void {
    if (this.proc || this.closed) throw new Error("AgyAcp: transport already started or closed");
    const binary = this.options.binary ?? "agy";
    this.proc = spawn([...(typeof binary === "string" ? [binary] : binary), "acp",
      ...(this.options.geminiDir ? ["--gemini-dir", this.options.geminiDir] : []),
      ...(this.options.appDataDir ? ["--app-data-dir", this.options.appDataDir] : []),
      ...(this.options.agent ? ["--agent", this.options.agent] : [])], {
      cwd: this.options.cwd, env: agyChildEnvironment(this.options.env), stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    this.diagnostics = this.readDiagnostics(this.proc.stderr);
    this.reader = this.read(this.proc.stdout);
    void this.proc.exited.then(async code => {
      this.log({ type: "agy_acp_exit", code });
      // 100 ms drains buffered replies but bounds a descendant holding stdout open.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([this.reader, new Promise<void>(resolve => { timer = setTimeout(resolve, 100); })]);
      clearTimeout(timer);
      if (!this.closed) {
        this.eof = true;
        await this.drainDiagnostics();
        this.fail(this.ended("process ended before response"));
      }
    }).catch(() => this.fail(this.ended("process exit observation failed")));
  }

  isAlive(): boolean {
    return !!this.proc && !this.closed && !this.eof && !this.stopping && this.proc.exitCode === null && this.proc.signalCode === null;
  }

  request(method: string, params: unknown, options: { timeoutMs?: number; onWritten?: () => void; onSettled?: Pending["onSettled"] } = {}): Promise<any> {
    if (!this.isAlive()) return Promise.reject(new PipeNotSentError(new Error("AgyAcp: process not running")));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const entry: Pending = { resolve, reject, written: false, onWritten: options.onWritten, onSettled: options.onSettled };
      this.pending.set(id, entry);
      if (options.timeoutMs !== undefined) entry.timer = setTimeout(() => {
        this.pending.delete(id);
        const error = new AcpTransportError(`AgyAcp: ${method} timeout after ${options.timeoutMs}ms`);
        this.callback(() => entry.onSettled?.(undefined, error));
        reject(error);
      }, options.timeoutMs);
      void this.write({ jsonrpc: "2.0", id, method, params }).then(() => {
        if (this.pending.get(id) === entry) this.markWritten(entry);
      }).catch(() => {
        // A failed write is retryable, unlike a request known to have reached the peer.
        this.fail(new AcpTransportError("AgyAcp: stdin write failed"));
      });
    });
  }

  /** Synchronous stdin acceptance, like the Claude steering seam. A rejected
   * write leaves existing requests intact; a later flush failure is transport death. */
  tryRequest(method: string, params: unknown, onSettled: NonNullable<Pending["onSettled"]>): boolean {
    if (!this.isAlive() || !this.proc) return false;
    const id = ++this.nextId;
    const entry: Pending = { resolve: () => {}, reject: () => {}, written: false, onSettled };
    this.pending.set(id, entry);
    try { this.writeAccepted({ jsonrpc: "2.0", id, method, params }); }
    catch { this.pending.delete(id); return false; }
    entry.written = true;
    try { void Promise.resolve(this.proc.stdin.flush()).catch(() => this.fail(new AcpTransportError("AgyAcp: stdin flush failed"))); }
    catch { queueMicrotask(() => this.fail(new AcpTransportError("AgyAcp: stdin flush failed"))); }
    return true;
  }

  private writeAccepted(message: unknown): void {
    this.proc!.stdin.write(JSON.stringify(message) + "\n");
  }

  private markWritten(entry: Pending): void {
    if (entry.written) return;
    entry.written = true;
    this.callback(entry.onWritten);
  }
  private async write(message: unknown): Promise<void> {
    if (!this.isAlive() || !this.proc) throw new Error("AgyAcp: stdin closed");
    this.writeAccepted(message);
    await this.proc.stdin.flush();
  }

  abort(error: AcpTransportError): void { this.fail(error); }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      const failure = entry.written ? error : new PipeNotSentError(error);
      this.callback(() => entry.onSettled?.(undefined, failure));
      entry.reject(failure);
    }
    this.pending.clear();
    void this.stop().catch(() => this.log({ type: "agy_acp_stop_error" }));
  }

  private async read(stream: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "", lineBytes = 0;
    const reader = this.stdoutReader = stream.getReader();
    try {
      while (!this.closed) {
        const { value: bytes, done } = await reader.read();
        if (done) break;
        // Count wire bytes, including a UTF-8 character split across reads.
        for (const byte of bytes) {
          if (byte === 10) lineBytes = 0;
          else if (++lineBytes > AgyAcp.maxLineBytes) throw new AcpTransportError("AgyAcp: line exceeds 8 MB");
        }
        buffer += decoder.decode(bytes, { stream: true });
        let end: number;
        while ((end = buffer.indexOf("\n")) >= 0 && !this.closed) {
          this.line(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
        }
      }
      buffer += decoder.decode();
      if (!this.closed && buffer.trim()) this.line(buffer);
    } catch (error) {
      this.fail(error instanceof AcpTransportError ? error : this.ended("stdout read failed"));
    } finally {
      reader.releaseLock();
      this.stdoutReader = undefined;
      this.eof = true;
      // Drain diagnostics before constructing the death error, even if stdout won the read race.
      if (!this.closed) {
        await this.drainDiagnostics();
        this.fail(this.ended("stdout EOF before response (process ended)"));
      }
    }
  }

  private line(line: string): void {
    if (!line.trim()) return;
    let message: any;
    try {
      message = JSON.parse(line);
      if (!message || Array.isArray(message) || message.jsonrpc !== "2.0" ||
          (typeof message.method !== "string" && !("id" in message && ("result" in message || "error" in message)))) throw new Error("Invalid JSON-RPC envelope");
    } catch {
      this.malformedLines++;
      this.log({ type: "agy_acp_malformed_line", count: this.malformedLines, chars: line.length }); return;
    }
    if (typeof message.method === "string") {
      if ("id" in message) void this.respond(message).catch(() => this.log({ type: "agy_acp_response_not_written", id: message.id }));
      else {
        try { this.options.onNotification?.(message.method, message.params); }
        catch { this.log({ type: "agy_acp_callback_error", callback: "onNotification" }); }
      }
      return;
    }
    const entry = this.pending.get(message.id);
    if (!entry) { this.log({ type: "agy_acp_unmatched_response", id: message.id }); return; }
    this.markWritten(entry); // A correlated reply also proves the write arrived.
    clearTimeout(entry.timer); this.pending.delete(message.id);
    let error: Error | undefined;
    if (message.error) {
      const { code, message: text, data } = message.error;
      const auth = code === -32000 && typeof text === "string" && /authentication required|not (?:logged|signed) in|unauthenticated|login required|sign.in required/i.test(text);
      error = auth ? new AgyAuthenticationError(text, data) : new AcpRpcError(code, text, data);
    }
    // Close ownership synchronously, before parsing the next line of the same read.
    this.callback(() => entry.onSettled?.(message.result, error));
    if (error) entry.reject(error);
    else entry.resolve(message.result);
  }

  private async respond(message: any): Promise<void> {
    let response: any;
    const afterResponse: Array<() => void> = [];
    try {
      if (!this.options.onRequest) throw new AcpRpcError(-32601, "Method not supported");
      response = { result: (await this.options.onRequest(message.method, message.params, fn => afterResponse.push(fn))) ?? null };
    } catch (error) {
      response = { error: { code: error instanceof AcpRpcError ? error.code : -32603,
        message: error instanceof AcpRpcError ? error.message : "Client request handler failed" } };
    }
    try { await this.write({ jsonrpc: "2.0", id: message.id, ...response }); }
    catch { this.log({ type: "agy_acp_response_not_written", id: message.id }); this.fail(new AcpTransportError("AgyAcp: response write failed")); }
    finally { for (const fn of afterResponse) this.callback(fn); }
  }

  private async drainDiagnostics(): Promise<void> {
    // 100 ms also bounds stderr inherited by a descendant after the parent dies.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.diagnostics, new Promise<void>(resolve => { timer = setTimeout(resolve, 100); })]);
    clearTimeout(timer);
  }
  private async readDiagnostics(stream: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder(), reader = this.stderrReader = stream.getReader();
    try {
      while (true) {
        const { value: bytes, done } = await reader.read();
        if (done) break;
        this.stderrBytes += bytes.byteLength;
        this.stderrTail = (this.stderrTail + decoder.decode(bytes, { stream: true })).slice(-4096);
        this.log({ type: "agy_acp_stderr", chars: bytes.byteLength });
      }
      this.stderrTail = (this.stderrTail + decoder.decode()).slice(-4096);
    } catch { /* Exit may close stderr before the reader. */ }
    finally { reader.releaseLock(); this.stderrReader = undefined; }
  }

  stop(_timeoutMs?: number): Promise<void> {
    if (!this.stopPromise) {
      // Defer entry so fail() can safely call stop() again.
      this.stopPromise = Promise.resolve().then(() => this.finishStop());
    }
    return this.stopPromise;
  }
  private async finishStop(): Promise<void> {
    this.stopping = true;
    this.fail(this.ended("stopped before response"));
    if (!this.proc) return;
    const proc = this.proc;
    this.log({ type: "agy_acp_shutdown", stage: "stdin_end" });
    try { void Promise.resolve(proc.stdin.end()).catch(() => undefined); } catch {}
    this.log({ type: "agy_acp_shutdown", stage: "sigterm" });
    try { proc.kill("SIGTERM"); } catch {}
    // Two seconds gives graceful signal handlers time to run before forced teardown.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([proc.exited, new Promise<void>(resolve => { timer = setTimeout(resolve, 2000); })]);
    clearTimeout(timer);
    if (proc.exitCode === null && proc.signalCode === null) {
      this.log({ type: "agy_acp_shutdown", stage: "sigkill" });
      try { proc.kill("SIGKILL"); } catch {}
    }
    await proc.exited;
    await this.stdoutReader?.cancel().catch(() => undefined);
    await this.stderrReader?.cancel().catch(() => undefined);
    await this.reader;
    await this.diagnostics;
  }
}

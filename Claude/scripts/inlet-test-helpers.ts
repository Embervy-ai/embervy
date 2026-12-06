import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type Options = {
  env?: Record<string, string>; root?: string; message?: string; cls?: any;
  events?: Record<string, any[]>; failure?: string; lookup?: any; placeLookup?: any; fallback?: string; fallbackEvents?: any[];
  temporal?: boolean; noMemory?: boolean; noClassifier?: boolean; unsetSwitch?: boolean;
  vetoes?: any[]; touchFailure?: "timeout" | "http";
  memoryFetch?: (request: Request) => Promise<Response>;
};
const classification = { persons: ["speaker"], places: ["venue"], turn_category: "technical", rag_queries: [{ q: "storage query", cat: "technical" }] };
const event = () => ({ id: 101, kind: "observation", ts: "2025-04-02 12:30:00", content: "Storage conclusion: use separate volumes", entity_name: "topic", _final_score: 0.8 });

// Only loopback HTTP is allowed; the model endpoint is redirected by the child preload.
export async function run(options: Options = {}) {
  const root = options.root ?? mkdtempSync(join(tmpdir(), "inlet-thoughts-"));
  const calls: any[] = [];
  let thoughtCalls = 0;
  let archiveStarted!: () => void, thoughtsStarted!: () => void;
  const archiveReady = new Promise<void>(resolve => { archiveStarted = resolve; });
  const thoughtsReady = new Promise<void>(resolve => { thoughtsStarted = resolve; });
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const body = request.method === "POST" ? await request.json() as any : null;
      calls.push({ path: url.pathname, body, query: Object.fromEntries(url.searchParams) });
      if (options.memoryFetch && ['/lookup', '/mcp', '/touch'].includes(url.pathname)) return options.memoryFetch(new Request(request.url, { method: request.method, headers: request.headers, ...(body ? { body: JSON.stringify(body) } : {}) }));
      if (url.pathname === "/touch") {
        if (options.touchFailure === "timeout") return await new Promise<Response>(() => {});
        if (options.touchFailure === "http") return new Response("Unavailable", { status: 503 });
        return Response.json({ touched: body.ids.length });
      }
      if (url.pathname === "/classify") {
        if (options.failure === "classifier") return new Response("private failure", { status: 503 });
        return Response.json({ choices: [{ message: { content: JSON.stringify(options.cls ?? classification) } }] });
      }
      if (url.pathname === "/lookup") {
        const fallback = { card: { description: "entity context" }, recent: [], relations: [], canon: [] };
        return Response.json(url.searchParams.get("name") === "venue"
          ? options.placeLookup ?? options.lookup ?? fallback : options.lookup ?? fallback);
      }
      if (url.pathname === "/mcp") {
        if (body.params.arguments.kind !== "observation") {
          return Response.json({ result: { content: [{ type: "text", text: options.fallback ?? "Found 0 events" }],
            ...(options.fallbackEvents ? { structuredContent: { events: options.fallbackEvents } } : {}) } });
        }
        const query = body.params.arguments.query;
        if (++thoughtCalls >= 2) thoughtsStarted();
        if (options.failure === "timeout") return await new Promise<Response>(() => {});
        if (options.failure === "body timeout") return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{"result":')); } }));
        if (options.failure === "http") return new Response("private failure", { status: 503 });
        if (options.failure === "envelope") return new Response("not json");
        if (options.failure === "rpc") return Response.json({ error: { message: "private failure" } });
        if (options.failure === "nonsense" || (options.failure === "partial" && query === "Discuss storage")) return Response.json({ result: { content: [{ type: "text", text: "Found events without JSON" }] } });
        if (options.failure === "parallel") await archiveReady;
        const events = options.events ? options.events[query] ?? [] : [event()];
        return Response.json({ result: { content: [{ type: "text", text: "Found events:\n\n```json\n" + JSON.stringify({ events, archive_hits: [], total: events.length }) + "\n```" }] } });
      }
      if (url.pathname === "/search") {
        archiveStarted();
        if (options.failure === "parallel") await thoughtsReady;
        return Response.json({ results: [{ filename: "excerpt.md", chunkIndex: 0, score: 0.85, sources: ["rerank"], content: "archive context", date: "2025-04-02" }] });
      }
      if (url.pathname === "/files") return Response.json({ files: [{ filename: "excerpt.md", date: "2025-04-02", total_chunks: 1, themes: "day context" }] });
      if (url.pathname === "/expand") return Response.json({ results: [], vetoes: options.vetoes ?? [] });
      return new Response("Unexpected route", { status: 404 });
    },
  });
  const preload = join(root, "offline.ts");
  writeFileSync(preload, `
    const original = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = new URL(String(input));
      if (url.origin === "https://openrouter.ai") return original(${JSON.stringify(server.url + "classify")}, init);
      if (url.hostname !== "127.0.0.1") throw new Error("External network disabled");
      return original(input, init);
    };
  `);
  const started = Date.now();
  try {
    const child = Bun.spawn([process.execPath, "--no-env-file", "--preload", preload,
      join(import.meta.dir, "inlet-worker.ts"), options.message ?? "Discuss storage"], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root,
        OPENROUTER_API_KEY: options.noClassifier ? "" : "offline",
        EMBERVY_API_KEY: options.noMemory ? "" : "offline", EMBERVY_URL: server.url.toString().replace(/\/$/, ""),
        RAG_URL: server.url.toString().replace(/\/$/, ""), ...(options.unsetSwitch ? {} : { INLET_THOUGHTS: "1" }),
        INLET_TEMPORAL: options.temporal ? "1" : "0", INLET_NOW: "2025-04-03T12:00:00Z",
        EMBERVY_TIMEZONE: "UTC", EMBERVY_STRINGS_LOCAL: join(root, "missing.json"), ...options.env },
      stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(`Worker failed: ${stderr}`);
    return { stdout, stderr, calls, elapsed: Date.now() - started };
  } finally { server.stop(true); if (!options.root) rmSync(root, { recursive: true, force: true }); }
}

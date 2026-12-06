import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import worker, { eventVectorIds } from "../src/index";

export function fixture() {
  const db = new Database(":memory:");
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  const objects = new Map<string, string>();
  const vectors = new Set<string>();
  const vectorRows = new Map<string, any>();
  const failures = new Set<string>();
  const calls = { query: 0, getByIds: 0, embedding: 0, r2: 0, sql: [] as string[] };
  const env: any = {
    EMBERVY_API_KEY: "test-key",
    DB: {
      async batch(statements: any[]) {
        db.exec("BEGIN");
        try {
          const results = [];
          for (const statement of statements) results.push(await statement.run());
          db.exec("COMMIT");
          return results;
        } catch (error) { db.exec("ROLLBACK"); throw error; }
      },
      prepare(sql: string) {
        let binds: any[] = [];
        const check = () => { calls.sql.push(sql); if (failures.has(sql)) throw new Error("D1 unavailable"); };
        return {
          bind(...args: any[]) { binds = args; return this; },
          async first() { check(); return db.query(sql).get(...binds); },
          async all() { check(); return { results: db.query(sql).all(...binds) }; },
          async run() {
            check();
            const result = db.query(sql).run(...binds);
            return { meta: { ...result, last_row_id: Number(result.lastInsertRowid) } };
          },
        };
      },
    },
    AI: { async run() {
      calls.embedding++;
      if (failures.has("embedding")) throw new Error("AI unavailable");
      return { data: [[1, 0, 0]] };
    } },
    ARCHIVE: {
      async put(key: string, value: string) {
        if (failures.has("put")) throw new Error("R2 unavailable");
        objects.set(key, value);
      },
      async get(key: string) {
        calls.r2++;
        if (failures.has("get") || failures.has(`get:${key}`)) throw new Error("R2 unavailable");
        const value = objects.get(key);
        return value === undefined ? null : { json: async () => JSON.parse(value), text: async () => { if (failures.has(`body:${key}`)) throw new Error('Body stream interrupted'); return value; }, body: value };
      },
      async head(key: string) { return objects.has(key) ? { size: objects.get(key)!.length } : null; },
      async delete(key: string) {
        if (failures.has(key)) throw new Error("R2 unavailable");
        objects.delete(key);
      },
    },
    VECTORS: {
      async query(_vec: number[], opts: { topK: number; returnMetadata?: string }) {
        calls.query++;
        if (failures.has("query")) throw new Error("Index unavailable");
        if (opts.returnMetadata === "all" && opts.topK > 50) throw new Error("VECTOR_QUERY_ERROR: topK too large");
        return { matches: [...vectors].slice(0, opts.topK).map(id => ({ id, score: 0.9 })) };
      },
      async upsert(rows: any[]) { rows.forEach(row => { vectors.add(row.id); vectorRows.set(row.id, row); }); },
      async getByIds(ids: string[]) {
        calls.getByIds++;
        if (ids.length > 20) throw new Error("Index accepts at most twenty IDs");
        return ids.filter(id => vectors.has(id)).map(id => vectorRows.get(id) ?? { id });
      },
      async deleteByIds(ids: string[]) {
        if (failures.has("vectors")) throw new Error("Vectorize unavailable");
        ids.forEach(id => { vectors.delete(id); vectorRows.delete(id); });
      },
    },
  };
  const request = (path: string) => worker.fetch(new Request(`https://memory.example${path}`, { headers: { Authorization: `Bearer ${env.EMBERVY_API_KEY}` } }), env);
  async function rpc(name: string, args: any) {
    const response = await worker.fetch(new Request("https://memory.example/mcp", {
      method: "POST", headers: { Authorization: `Bearer ${env.EMBERVY_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }), env);
    return await response.json() as any;
  }
  async function tool(name: string, args: any) {
    const reply = await rpc(name, args);
    if (reply.error) throw new Error(reply.error.message);
    return reply.result;
  }
  function seed(id: number, kind = "observation", archived = false) {
    const content = "private needle ".repeat(2000);
    if (archived) {
      db.run("INSERT INTO events_archive (id, ts, kind, summary, r2_path) VALUES (?, datetime('now'), ?, ?, ?)", [id, kind, "private needle", `archive/${id}.json`]);
      objects.set(`archive/${id}.json`, JSON.stringify({ content }));
    } else db.run("INSERT INTO events_hot (id, kind, content) VALUES (?, ?, ?)", [id, kind, content]);
    eventVectorIds(id, content).forEach(v => vectors.add(v));
  }
  return { db, objects, vectors, vectorRows, failures, calls, env, request, rpc, tool, seed };
}

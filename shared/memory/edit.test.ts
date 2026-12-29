import { expect, test } from "bun:test";
import { fixture } from "./testing/fixture";
import { consolidateEvent } from "./src/index";

const row = (f: any, id: number) => f.db.query("SELECT * FROM events_hot WHERE id = ?").get(id) as any;
const meta = (f: any, id: number) => JSON.parse(row(f, id).meta ?? "{}");
const data = (result: any) => JSON.parse(result.content[0].text.split("```json\n")[1].split("\n```")[0]);
const long = (word: string) => `${word} `.repeat(400);
const vectorsOf = (f: any, id: number) => [...f.vectors].filter((v: string) => v === `event-${id}` || v.startsWith(`event-${id}-`)).sort();

test("a text change is stored in one write, embedded, and leaves no vectors of the old text", async () => {
  const f = fixture(); try {
    const id = data(await f.tool("write", { kind: "observation", content: long("harbour") })).event_id;
    expect(vectorsOf(f, id).length).toBeGreaterThan(1);
    const edited = await f.tool("edit", { event_id: id, patch: { content: "short note" } });
    expect(edited.isError).toBeUndefined();
    expect(row(f, id).content).toBe("short note");
    expect(vectorsOf(f, id)).toEqual([`event-${id}`]);
    expect(row(f, id).embedded).toBe(1);
    expect(meta(f, id)).toEqual({});
    expect(f.db.query("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'event_deletions'").get()).toEqual({ n: 0 });
  } finally { f.db.close(); }
});

for (const failure of ["embedding", "vectors"]) test(`when ${failure} fails the new text is stored, marked, and finished by the nightly retry`, async () => {
  const f = fixture(); try {
    const id = data(await f.tool("write", { kind: "observation", content: long("harbour") })).event_id;
    f.failures.add(failure);
    const edited = await f.tool("edit", { event_id: id, patch: { content: "short note" } });
    expect(edited.isError).toBeUndefined();
    expect(data(edited).vectors_pending).toBe(true);
    expect(row(f, id).content).toBe("short note");
    expect(meta(f, id).embedding_failed).toBe(true);
    // The entry stays editable while its vectors are pending.
    expect((await f.tool("edit", { event_id: id, patch: { content: "second note" } })).isError).toBeUndefined();
    f.failures.clear();
    const retry = await (await (await import("./src/index")).default.fetch(new Request("https://memory.example/daemon/retry-embeddings", { method: "POST", headers: { Authorization: "Bearer test-key" } }), f.env)).json() as any;
    expect(retry.embedded).toBe(1);
    expect(row(f, id).content).toBe("second note");
    expect(vectorsOf(f, id)).toEqual([`event-${id}`]);
    expect(meta(f, id)).toEqual({});
  } finally { f.db.close(); }
});

test("an edit without embedding removes the vectors of the old text", async () => {
  const f = fixture(); try {
    const id = data(await f.tool("write", { kind: "observation", content: long("harbour") })).event_id;
    const before = f.calls.embedding;
    await f.tool("edit", { event_id: id, patch: { content: "short note" }, re_embed: false });
    expect(f.calls.embedding).toBe(before);
    expect(vectorsOf(f, id)).toEqual([]);
    expect(row(f, id).embedded).toBe(0);
    expect(meta(f, id)).toEqual({});
  } finally { f.db.close(); }
});

test("a failing database write changes nothing and touches no vector", async () => {
  const f = fixture(); try {
    const id = data(await f.tool("write", { kind: "observation", content: long("harbour") })).event_id;
    const before = vectorsOf(f, id);
    const batch = f.env.DB.batch; f.env.DB.batch = async () => { throw new Error("D1 unavailable"); };
    await expect(f.tool("edit", { event_id: id, patch: { content: "short note" } })).rejects.toThrow();
    f.env.DB.batch = batch;
    expect(row(f, id).content).toBe(long("harbour"));
    expect(vectorsOf(f, id)).toEqual(before);
  } finally { f.db.close(); }
});

test("the nightly retry visits entries that failed less often first", async () => {
  const f = fixture(); try {
    for (let id = 1; id <= 30; id++) f.db.run("INSERT INTO events_hot (id, kind, content, meta) VALUES (?, 'observation', 'note', ?)", [id, JSON.stringify({ embedding_failed: true, ...(id <= 25 ? { embedding_attempts: 3 } : {}) })]);
    const { default: worker } = await import("./src/index");
    const retry = await (await worker.fetch(new Request("https://memory.example/daemon/retry-embeddings", { method: "POST", headers: { Authorization: "Bearer test-key" } }), f.env)).json() as any;
    expect(retry.embedded).toBe(25);
    for (let id = 26; id <= 30; id++) expect(meta(f, id)).toEqual({});
  } finally { f.db.close(); }
});

test("merging a duplicate is one pointer: text and vectors stay, delivery follows it", async () => {
  const f = fixture(); try {
    const keep = data(await f.tool("write", { kind: "observation", content: "the kept conclusion" })).event_id;
    const dup = data(await f.tool("write", { kind: "observation", content: "the duplicate conclusion" })).event_id;
    for (const failure of ["vectors", "get", "embedding"]) f.failures.add(failure);
    await consolidateEvent(f.env, dup, keep, "duplicate");
    f.failures.clear();
    expect(row(f, dup).content).toBe("the duplicate conclusion");
    expect(meta(f, dup).consolidated_into).toBe(keep);
    expect(vectorsOf(f, dup)).toEqual([`event-${dup}`]);
    const found = data(await f.tool("find", { query: "duplicate conclusion", mode: "keyword", include_json: true })).events;
    expect(found.map((e: any) => e.id)).toEqual([keep]);
  } finally { f.db.close(); }
});

test("an embedding that finishes for a text that has since changed leaves the entry marked, and the retry embeds what is stored", async () => {
  const f = fixture(); try {
    const id = data(await f.tool("write", { kind: "observation", content: "version zero" })).event_id;
    const run = f.env.AI.run; let release = () => {}; let held = false;
    f.env.AI.run = async (...a: any[]) => { if (!held) { held = true; await new Promise<void>(r => { release = r; }); } return run.apply(f.env.AI, a as any); };
    const first = f.tool("edit", { event_id: id, patch: { content: "version A" } });
    await new Promise(r => setTimeout(r, 20));
    await f.tool("edit", { event_id: id, patch: { content: "version B" } });
    expect(meta(f, id)).toEqual({});
    release(); await first;
    expect(row(f, id).content).toBe("version B");
    expect(meta(f, id).embedding_failed).toBe(true);
    const retry = await (await (await import("./src/index")).default.fetch(new Request("https://memory.example/daemon/retry-embeddings", { method: "POST", headers: { Authorization: "Bearer test-key" } }), f.env)).json() as any;
    expect(retry.embedded).toBe(1);
    expect(meta(f, id)).toEqual({});
    expect(vectorsOf(f, id)).toEqual([`event-${id}`]);
  } finally { f.db.close(); }
});

test("a write that is refused for a missing field stores nothing, and the entry engage writes is embedded, or marked when embedding fails", async () => {
  const f = fixture(); try {
    await expect(f.tool("write", { kind: "entity", content: "a card", entity: "Mira" })).rejects.toThrow();
    await expect(f.tool("write", { kind: "relation", content: "knows" })).rejects.toThrow();
    expect(f.db.query("SELECT COUNT(*) AS n FROM events_hot").get()).toEqual({ n: 0 });
    f.db.run("INSERT INTO events_hot (id, kind, content, meta) VALUES (1, 'surface', 'a pattern', '{}')");
    await f.tool("engage", { surface_id: 1, meaning: "it matters" });
    const written = f.db.query("SELECT id, meta FROM events_hot WHERE kind = 'observation'").get() as any;
    expect(JSON.parse(written.meta).embedding_failed).toBeUndefined();
    expect(vectorsOf(f, written.id)).toEqual([`event-${written.id}`]);
    f.db.run("INSERT INTO events_hot (id, kind, content, meta) VALUES (10, 'surface', 'another pattern', '{}')");
    f.failures.add("embedding");
    await f.tool("engage", { surface_id: 10, meaning: "it matters too" });
    const marked = f.db.query("SELECT meta FROM events_hot WHERE kind = 'observation' ORDER BY id DESC").get() as any;
    expect(JSON.parse(marked.meta).embedding_failed).toBe(true);
  } finally { f.db.close(); }
});

test("an edit without embedding that is overtaken by a later edit leaves the entry marked, and the retry embeds it", async () => {
  const f = fixture(); try {
    const id = data(await f.tool("write", { kind: "observation", content: "version zero" })).event_id;
    const remove = f.env.VECTORS.deleteByIds; let release = () => {}; let held = false;
    f.env.VECTORS.deleteByIds = async (...a: any[]) => { if (!held) { held = true; await new Promise<void>(r => { release = r; }); } return remove.apply(f.env.VECTORS, a as any); };
    const first = f.tool("edit", { event_id: id, patch: { content: "version A" }, re_embed: false });
    await new Promise(r => setTimeout(r, 20));
    await f.tool("edit", { event_id: id, patch: { content: "version B" } });
    release(); await first;
    expect(row(f, id).content).toBe("version B");
    if (!vectorsOf(f, id).length) expect(meta(f, id).embedding_failed).toBe(true);
    await (await import("./src/index")).default.fetch(new Request("https://memory.example/daemon/retry-embeddings", { method: "POST", headers: { Authorization: "Bearer test-key" } }), f.env);
    expect(vectorsOf(f, id)).toEqual([`event-${id}`]);
    expect(meta(f, id)).toEqual({});
  } finally { f.db.close(); }
});

import { expect, test } from "bun:test";
import worker, { eventVectorIds, consolidateEvent, clearPendingLeftovers } from "./src/index";
import { runMechanicalDecay } from "./src/daemon";
import { fixture } from "./testing/fixture";
import { data } from "./test-helpers";

for (const kind of ["hot", "archive", "image", "video"]) {
  test(`delete removes ${kind}, vectors and all media access`, async () => {
    const f = fixture();
    try {
      f.seed(1, kind === "hot" || kind === "archive" ? "observation" : kind, kind === "archive");
      if (kind === "image") f.db.run("INSERT INTO images_data (path, data, mime_type, event_id) VALUES ('image', 'aGk=', 'image/png', 1)");
      if (kind === "video") f.objects.set("videos/1.mp4", "video bytes");
      if (kind === "image" || kind === "video") expect((await f.request(`/${kind}s/1`)).status).toBe(200);
      const result = await f.tool("delete", { event_id: 1 });
      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain("Deleted event 1.");
      for (const table of ["events_hot", "events_archive", "images_data", "memory_cleanup"]) expect(f.db.query(`SELECT * FROM ${table}`).all()).toHaveLength(0);
      expect(f.objects.size).toBe(0);
      expect(f.vectors.size).toBe(0);
      for (const route of ["images", "videos"]) expect((await f.request(`/${route}/1`)).status).toBe(404);
      const find = await f.tool("find", { query: "private needle", mode: "keyword", include_archive: true });
      expect(find.content[0].text).not.toContain("private needle");
      expect((await f.tool("delete", { event_id: 1 })).content[0].text).toContain("not found");
    } finally { f.db.close(); }
  });
}

test("stored archive paths survive a failed deletion and archived media stays readable until deletion", async () => {
  const f = fixture();
  try {
    f.seed(1, "image", true);
    const key = "archive/imported-event.json";
    f.objects.set(key, f.objects.get("archive/1.json")!);
    f.objects.delete("archive/1.json");
    f.db.run("UPDATE events_archive SET r2_path = ? WHERE id = 1", [key]);
    f.db.run("INSERT INTO images_data (path, data, mime_type, event_id) VALUES ('image', 'aGk=', 'image/png', 1)");
    f.objects.set("videos/1.mp4", "video bytes");
    for (const route of ["images", "videos"]) expect((await f.request(`/${route}/1`)).status).toBe(200);
    f.failures.add(key);
    const first = await f.tool("delete", { event_id: 1 });
    expect(first.isError).toBeUndefined();
    expect(data(first).leftovers_pending).toBe(true);
    expect(f.objects.has(key)).toBe(true);
    expect(JSON.parse((f.db.query("SELECT keys FROM memory_cleanup WHERE event_id = 1").get() as any).keys)).toContain(key);
    f.failures.clear();
    expect(await clearPendingLeftovers(f.env)).toEqual({ scanned: 1, cleared: 1 });
    expect(f.objects.size).toBe(0);
    expect(f.vectors.size).toBe(0);
  } finally { f.db.close(); }
});

test("unknown event is not found and orphan media is inaccessible", async () => {
  const f = fixture();
  try {
    expect((await f.tool("delete", { event_id: 999 })).content[0].text).toContain("not found");
    // Leftovers are cleared only for an id that was once assigned; ids are never reused.
    f.db.run("INSERT INTO events_hot (id, kind, content) VALUES (999, 'observation', 'gone')");
    f.db.run("DELETE FROM events_hot WHERE id = 999");
    f.objects.set("videos/999.mp4", "video bytes");
    f.db.run("INSERT INTO images_data (path, data, mime_type, event_id) VALUES ('orphan', 'aGk=', 'image/png', 999)");
    for (const route of ["images", "videos"]) expect((await f.request(`/${route}/999`)).status).toBe(404);
    expect((await f.tool("delete", { event_id: 999 })).content[0].text).toContain("not found");
    expect(f.objects.size).toBe(0);
    expect(f.db.query("SELECT * FROM images_data").all()).toHaveLength(0);
  } finally { f.db.close(); }
});

for (const failure of ["archive/1.json", "videos/1.mp4", "vectors", "DELETE FROM images_data WHERE event_id = ?"]) {
  test(`partial failure is explicit and retry completes: ${failure}`, async () => {
    const f = fixture();
    try {
      f.seed(1, "observation", true);
      f.objects.set("videos/1.mp4", "video bytes");
      f.db.run("INSERT INTO images_data (path, data, mime_type, event_id) VALUES ('image', 'aGk=', 'image/png', 1)");
      f.failures.add(failure);
      const d1Failed = failure.startsWith("DELETE");
      if (d1Failed) {
        // The database part is one batch: a failure there is reported and changes nothing anywhere.
        await expect(f.tool("delete", { event_id: 1 })).rejects.toThrow("unavailable");
        expect(f.db.query("SELECT * FROM images_data").all()).toHaveLength(1);
        expect(f.objects.has("videos/1.mp4")).toBe(true);
      } else {
        // Leftovers in the index or the bucket are reported and listed; the deletion itself stands.
        const first = await f.tool("delete", { event_id: 1 });
        expect(first.isError).toBeUndefined();
        expect(data(first).leftovers_pending).toBe(true);
        for (const route of ["images", "videos"]) expect((await f.request(`/${route}/1`)).status).toBe(404);
        expect(f.db.query("SELECT * FROM memory_cleanup WHERE event_id = 1").get()).not.toBeNull();
      }
      expect(f.db.query("SELECT * FROM events_archive").all()).toHaveLength(d1Failed ? 1 : 0);
      f.failures.clear();
      if (d1Failed) {
        const second = await f.tool("delete", { event_id: 1 });
        expect(second.isError).toBeUndefined();
        expect(second.content[0].text).toContain("Deleted event 1");
      } else expect(await clearPendingLeftovers(f.env)).toEqual({ scanned: 1, cleared: 1 });
      expect(f.objects.size).toBe(0);
      expect(f.vectors.size).toBe(0);
      expect(f.db.query("SELECT * FROM images_data").all()).toHaveLength(0);
      expect(f.db.query("SELECT * FROM memory_cleanup").all()).toHaveLength(0);
    } finally { f.db.close(); }
  });
}

test("large graph and trace reads keep all nodes with bounded SQL bindings", async () => {
  const f = fixture();
  try {
    f.db.exec(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<205)
      INSERT INTO events_hot(id, kind, content) SELECT n, 'observation', 'node ' || n FROM ids`);
    f.db.exec(`INSERT INTO event_edges(from_event, to_event, relation, status, proposed_by, reason)
      SELECT 1, id, 'led_to', 'confirmed', 'test', 'test edge' FROM events_hot WHERE id > 1`);
    const prepare = f.env.DB.prepare.bind(f.env.DB);
    f.env.DB.prepare = (sql: string) => {
      const statement = prepare(sql);
      const bind = statement.bind.bind(statement);
      statement.bind = (...values: any[]) => { expect(values.length).toBeLessThanOrEqual(100); return bind(...values); };
      return statement;
    };
    const graph = await (await f.request("/graph")).json() as any;
    expect(graph.events).toHaveLength(205);
    expect(graph.edges).toHaveLength(204);
    const trace = await f.tool("trace", { event_id: 1, direction: "forward" });
    const payload = JSON.parse(trace.content[0].text.split("```json\n")[1].split("\n```")[0]);
    expect(payload.nodes).toHaveLength(205);
    expect(payload.edges).toHaveLength(204);
  } finally { f.db.close(); }
});

test("wake sorts inherited-property goal statuses after recognized statuses", async () => {
  const f = fixture();
  try {
    for (const status of ["constructor", "fulfilled", "__proto__", "open", "toString", "closer"]) {
      f.db.run("INSERT INTO events_hot(kind, content, meta) VALUES ('goal', ?, ?)", [`goal-${status}`, JSON.stringify({ status })]);
    }
    const text = (await f.tool("wake", {})).content[0].text;
    expect(text.indexOf("goal-open")).toBeLessThan(text.indexOf("goal-closer"));
    expect(text.indexOf("goal-closer")).toBeLessThan(text.indexOf("goal-fulfilled"));
    for (const status of ["constructor", "__proto__", "toString"]) {
      expect(text.indexOf("goal-fulfilled")).toBeLessThan(text.indexOf(`goal-${status}`));
    }
  } finally { f.db.close(); }
});

test("graph edges and proposals disappear; derived surfaces are named, not deleted", async () => {
  const f = fixture();
  try {
    f.seed(1);
    f.seed(2, "surface");
    f.seed(3);
    f.db.run("UPDATE events_hot SET meta = ? WHERE id = 2", [JSON.stringify({ source_event_ids: [1, 3], observations: ["private needle"] })]);
    const pattern = (f.db.query("SELECT content FROM events_hot WHERE id = 2").get() as any).content;
    f.db.run("UPDATE mood_state SET active_surfaces = ?", [JSON.stringify([{ pattern, observations: ["private needle"] }, { pattern: "unrelated" }])]);
    f.db.run("INSERT INTO event_edges (from_event, to_event, relation, proposed_by, reason) VALUES (1, 3, 'led_to', 'test', 'private needle')");
    f.db.run("INSERT INTO relations (from_entity, to_entity, relation_type, source_event_id) VALUES ('a', 'b', 'test', 1)");
    f.db.run("INSERT INTO consolidation_proposals (duplicate_ids, keep_id) VALUES ('[1]', 3)");
    f.db.exec("CREATE TABLE resolution_proposals (event_id INTEGER, note TEXT); INSERT INTO resolution_proposals VALUES (1, 'private needle')");
    const result = await f.tool("delete", { event_id: 1 });
    expect(result.isError).toBeUndefined();
    expect(JSON.stringify(result)).toContain("still exist: 2");
    expect(f.db.query("SELECT id FROM events_hot ORDER BY id").all()).toEqual([{ id: 2 }, { id: 3 }]);
    for (const table of ["event_edges", "relations", "consolidation_proposals", "resolution_proposals"]) expect(f.db.query(`SELECT * FROM ${table}`).all()).toHaveLength(0);
    expect([...f.vectors].some(id => id.startsWith("event-1"))).toBe(false);
    expect(JSON.parse((f.db.query("SELECT active_surfaces FROM mood_state").get() as any).active_surfaces)).toHaveLength(2);
  } finally { f.db.close(); }
});

test("todo resolve preserves exact cleanup on failure and rejects missing targets", async () => {
  const f = fixture();
  try {
    f.seed(1, "todo");
    f.db.run("INSERT INTO event_edges (from_event, to_event, relation, proposed_by, reason) VALUES (1, 2, 'led_to', 'test', 'private needle')");
    f.failures.add("vectors");
    const first = await f.tool("todo", { action: "resolve", todo_id: 1 });
    expect(first.isError).toBeUndefined();
    expect(data(first).leftovers_pending).toBe(true);
    f.failures.clear();
    expect(await clearPendingLeftovers(f.env)).toEqual({ scanned: 1, cleared: 1 });
    expect(f.vectors.size).toBe(0);
    expect(f.db.query("SELECT * FROM event_edges").all()).toHaveLength(0);
    expect((await f.tool("todo", { action: "resolve", todo_id: 999 })).isError).toBe(true);
    expect((await f.tool("find", { query: "private needle", mode: "keyword", include_archive: true })).content[0].text).not.toContain("private needle");
  } finally { f.db.close(); }
});

for (const failure of ["vectors", "embedding"]) {
  test(`a todo text change retries ${failure} without losing old chunk identities`, async () => {
    const f = fixture();
    try {
      f.seed(1, "todo");
      const args = { action: "update", todo_id: 1, new_content: "replacement" };
      f.failures.add(failure);
      expect((await f.tool("todo", args)).isError).toBeUndefined();
      expect(JSON.parse((f.db.query("SELECT meta FROM events_hot WHERE id = 1").get() as any).meta).embedding_failed).toBe(true);
      f.failures.clear();
      await worker.fetch(new Request("https://memory.example/daemon/retry-embeddings", { method: "POST", headers: { Authorization: `Bearer ${f.env.EMBERVY_API_KEY}` } }), f.env);
      expect([...f.vectors]).toEqual(["event-1"]);
      expect((await f.tool("find", { query: "private needle", mode: "keyword", include_archive: true })).content[0].text).not.toContain("private needle");
      expect((await f.tool("edit", { event_id: 999, patch: { content: "missing" } })).isError).toBe(true);
      expect((await f.tool("resolve", { event_id: 999, note: "missing" })).isError).toBe(true);
      await f.tool("delete", { event_id: 1 });
      expect(f.vectors.size).toBe(0);
    } finally { f.db.close(); }
  });
}

test("canon replacement restores an archived predecessor and supersedes it without deleting", async () => {
  const f = fixture();
  try {
    f.seed(1, "observation", true);
    f.db.run("UPDATE events_archive SET entity_name = 'subject', tags = '[\"canon:fact\"]' WHERE id = 1");
    f.objects.set("archive/1.json", JSON.stringify({ content: "old fact", entity_name: "subject", tags: ["canon:fact"] }));
    const args = { kind: "observation", entity: "subject", tags: ["canon:fact"], content: "corrected fact" };
    f.failures.add("vectors");
    const written = await f.tool("write", args);
    expect(written.isError).toBeUndefined();
    const old = f.db.query("SELECT * FROM events_hot WHERE id = 1").get() as any;
    expect(old.content).toBe("old fact");
    expect(old.superseded_by).toBeGreaterThan(1);
    expect(JSON.parse(old.tags)).toEqual([]);
    expect(f.db.query("SELECT COUNT(*) AS n FROM events_archive").get()).toEqual({ n: 0 });
    expect(f.objects.has("archive/1.json")).toBe(true);
  } finally { f.db.close(); }
});

test("a canon write is stored and names an archived predecessor that cannot be restored yet", async () => {
  const f = fixture();
  try {
    f.seed(1, "observation", true);
    f.db.run("UPDATE events_archive SET entity_name = 'subject', tags = '[\"canon:fact\"]' WHERE id = 1");
    f.failures.add("get");
    const written = await f.tool("write", { kind: "observation", entity: "subject", tags: ["canon:fact"], content: "corrected fact" });
    expect(written.isError).toBeUndefined();
    expect(written.content[0].text).toContain("still archived and were not replaced: 1");
    expect(f.db.query("SELECT COUNT(*) AS n FROM events_hot WHERE content = 'corrected fact'").get()).toEqual({ n: 1 });
    expect(f.db.query("SELECT COUNT(*) AS n FROM events_archive").get()).toEqual({ n: 1 });
  } finally { f.db.close(); }
});

test("a merged duplicate stays behind its kept entry while resting", async () => {
  const f = fixture();
  try {
    f.seed(1);
    f.db.exec("INSERT INTO events_hot (id, kind, content) VALUES (2, 'observation', 'retained conclusion')");
    f.failures.add("vectors");
    await consolidateEvent(f.env, 1, 2, "duplicate");
    f.failures.clear();
    f.db.run("UPDATE events_hot SET ts = datetime('now', '-30 days') WHERE id = 1");
    expect((await runMechanicalDecay(f.env)).ok).toBe(true);
    expect((f.db.query("SELECT resting_since FROM events_hot WHERE id = 1").get() as any).resting_since).not.toBeNull();
    expect((await f.tool("find", { query: "private needle", mode: "keyword", include_archive: true })).content[0].text).not.toContain("private needle");
  } finally { f.db.close(); }
});

test("resting never writes R2 and explicit deletion removes a resting event", async () => {
  const f = fixture();
  try {
    f.seed(1);
    f.db.run("UPDATE events_hot SET ts = datetime('now', '-60 days') WHERE id = 1");
    f.env.ARCHIVE.put = async () => { throw new Error("Unexpected archive write"); };
    const report = await runMechanicalDecay(f.env);
    expect(report.ok).toBe(true);
    expect(report.resting).toBe(1);
    expect((f.db.query("SELECT resting_since FROM events_hot WHERE id = 1").get() as any).resting_since).not.toBeNull();
    expect(f.objects.size).toBe(0);
    expect((await f.tool("delete", { event_id: 1 })).isError).toBeUndefined();
    expect(f.db.query("SELECT * FROM events_hot").all()).toHaveLength(0);
    expect(f.vectors.size).toBe(0);
  } finally { f.db.close(); }
});

test("legacy archive cleanup retains a failed intent and retries", async () => {
  const f = fixture();
  try {
    f.db.exec("CREATE TABLE event_deletions (id INTEGER PRIMARY KEY, tasks TEXT NOT NULL)");
    const key = "archive/1/unfinished.json";
    f.objects.set(key, JSON.stringify({ content: "old object" }));
    f.db.run("INSERT INTO event_deletions VALUES (-1, ?)", [JSON.stringify([{ label: "archive attempt", eventId: 1, key, finished: true }])]);
    f.failures.add(key);
    expect((await runMechanicalDecay(f.env)).ok).toBe(false);
    expect(f.db.query("SELECT * FROM event_deletions").all()).toHaveLength(1);
    f.failures.clear();
    expect((await runMechanicalDecay(f.env)).ok).toBe(true);
    expect(f.objects.size).toBe(0);
    expect(f.db.query("SELECT * FROM event_deletions").all()).toHaveLength(0);
  } finally { f.db.close(); }
});

test("vector search with the default limit stays within the index's topK limit", async () => {
  const f = fixture();
  f.seed(7);
  for (const limit of [undefined, 20, 100]) {
    const result = await f.tool("find", { query: "a question in other words", mode: "vector", ...(limit ? { limit } : {}) });
    expect(result.content[0].text).toContain("[7]");
  }
});

test("the nightly run keeps protected observations awake without moving content", async () => {
  const f = fixture();
  try {
    f.seed(1);
    f.db.run("UPDATE events_hot SET ts = datetime('now', '-60 days'), weight = 'heavy', tags = '[\"canon:birthday\"]' WHERE id = 1");
    const report = await runMechanicalDecay(f.env);
    expect(report.ok).toBe(true);
    expect(report.resting).toBe(0);
    expect(f.db.query("SELECT * FROM events_hot WHERE id = 1").get()).not.toBeNull();
    expect(f.db.query("SELECT * FROM events_archive").all()).toHaveLength(0);
    expect(f.objects.size).toBe(0);
    // The scheduled run and the manual trigger use the same default.
    const response = await worker.fetch(new Request("https://memory.example/daemon/decay", { method: "POST", headers: { Authorization: `Bearer ${f.env.EMBERVY_API_KEY}` } }), f.env);
    expect(response.status).toBe(200);
    expect(f.db.query("SELECT * FROM events_hot WHERE id = 1").get()).not.toBeNull();
  } finally { f.db.close(); }
});

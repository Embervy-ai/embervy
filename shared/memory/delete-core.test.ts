import { expect, test } from "bun:test";
import { fixture } from "./testing/fixture";
import worker, { clearPendingLeftovers } from "./src/index";

const row = (f: any, id: number) => f.db.query("SELECT * FROM events_hot WHERE id = ?").get(id) as any;
const data = (result: any) => JSON.parse(result.content[0].text.split("```json\n")[1].split("\n```")[0]);
const count = (f: any, sql: string) => (f.db.query(sql).get() as any).n;
const vectorsOf = (f: any, id: number) => [...f.vectors].filter((v: string) => v === `event-${id}` || v.startsWith(`event-${id}-`));

test("delete removes the row, its vectors and its archive object, and leaves no list entry", async () => {
  const f = fixture(); try {
    f.seed(1); f.objects.set("archive/1.json", "{}");
    const result = await f.tool("delete", { event_id: 1 });
    expect(result.isError).toBeUndefined();
    expect(data(result).leftovers_pending).toBe(false);
    expect(row(f, 1)).toBeNull();
    expect(vectorsOf(f, 1)).toEqual([]);
    expect(f.objects.size).toBe(0);
    expect(count(f, "SELECT COUNT(*) AS n FROM memory_cleanup")).toBe(0);
  } finally { f.db.close(); }
});

for (const failure of ["vectors", "archive/1.json"]) test(`delete succeeds while ${failure} cleanup fails; the nightly run clears the leftovers`, async () => {
  const f = fixture(); try {
    f.seed(1); f.objects.set("archive/1.json", "{}");
    f.failures.add(failure);
    const result = await f.tool("delete", { event_id: 1 });
    expect(result.isError).toBeUndefined();
    expect(data(result).leftovers_pending).toBe(true);
    expect(row(f, 1)).toBeNull();
    expect(count(f, "SELECT COUNT(*) AS n FROM memory_cleanup")).toBe(1);
    // Nothing is locked: the same id reports not found, other writes proceed.
    expect((await f.tool("delete", { event_id: 1 })).content[0].text).toContain("not found");
    expect((await f.tool("write", { kind: "observation", content: "next" })).isError).toBeUndefined();
    f.failures.clear();
    expect(await clearPendingLeftovers(f.env)).toEqual({ scanned: 1, cleared: 1 });
    expect(vectorsOf(f, 1)).toEqual([]);
    expect(f.objects.size).toBe(0);
    expect(count(f, "SELECT COUNT(*) AS n FROM memory_cleanup")).toBe(0);
  } finally { f.db.close(); }
});

test("a failing database batch deletes nothing anywhere", async () => {
  const f = fixture(); try {
    f.seed(1);
    const before = vectorsOf(f, 1).length;
    const batch = f.env.DB.batch; f.env.DB.batch = async () => { throw new Error("D1 unavailable"); };
    await expect(f.tool("delete", { event_id: 1 })).rejects.toThrow();
    f.env.DB.batch = batch;
    expect(row(f, 1)).not.toBeNull();
    expect(vectorsOf(f, 1).length).toBe(before);
  } finally { f.db.close(); }
});

test("deleting the middle of a chain hands its predecessors to its successor", async () => {
  const f = fixture(); try {
    for (const id of [1, 2, 3]) f.db.run("INSERT INTO events_hot (id, kind, content) VALUES (?, 'observation', ?)", [id, `text ${id}`]);
    f.db.run("UPDATE events_hot SET superseded_by = 2 WHERE id = 1");
    f.db.run("UPDATE events_hot SET superseded_by = 3 WHERE id = 2");
    await f.tool("delete", { event_id: 2 });
    expect(row(f, 1).superseded_by).toBe(3);
    expect(row(f, 1).content).toBe("text 1");
  } finally { f.db.close(); }
});

test("deleting the end of a chain leaves its predecessor current, and invalid old chains never block", async () => {
  const f = fixture(); try {
    for (const id of [1, 2, 3]) f.db.run("INSERT INTO events_hot (id, kind, content) VALUES (?, 'observation', ?)", [id, `text ${id}`]);
    f.db.run("UPDATE events_hot SET superseded_by = 2 WHERE id = 1");
    await f.tool("delete", { event_id: 2 });
    expect(row(f, 1).superseded_by).toBeNull();
    f.db.exec("DROP TRIGGER memory_supersession_guard");
    f.db.run("INSERT INTO events_hot (id, kind, content) VALUES (4, 'observation', 'text 4')");
    f.db.run("UPDATE events_hot SET superseded_by = 4 WHERE id = 3");
    f.db.run("UPDATE events_hot SET superseded_by = 3 WHERE id = 4");
    expect((await f.tool("delete", { event_id: 3 })).isError).toBeUndefined();
    expect(row(f, 3)).toBeNull();
    expect(row(f, 4).content).toBe("text 4");
  } finally { f.db.close(); }
});

test("plans left by an older version are retired: deletions finish, edits keep their text", async () => {
  const f = fixture(); try {
    f.seed(1); f.seed(2);
    f.db.exec("CREATE TABLE event_deletions (id INTEGER PRIMARY KEY, tasks TEXT NOT NULL)");
    f.db.run("INSERT INTO event_deletions VALUES (1, ?)", [JSON.stringify([{ label: "vectors 1", vectors: ["event-1", "event-1-0"] }, { label: "R2 archive/1.json", key: "archive/1.json" }, { label: "events_hot 1", sql: "DELETE FROM events_hot WHERE id = ?", binds: [1] }])]);
    f.db.run("INSERT INTO event_deletions VALUES (2, ?)", [JSON.stringify([{ label: "replacement 2", replacement: true, sql: "UPDATE events_hot SET content = ? WHERE id = ?", binds: ["never applied", 2] }, { label: "vectors 2", vectors: ["event-2-0"] }])]);
    const kept = row(f, 2).content;
    await clearPendingLeftovers(f.env);
    expect(row(f, 1)).toBeNull();
    expect(row(f, 2).content).toBe(kept);
    expect(JSON.parse(row(f, 2).meta).embedding_failed).toBe(true);
    expect(count(f, "SELECT COUNT(*) AS n FROM event_deletions")).toBe(0);
    expect(count(f, "SELECT COUNT(*) AS n FROM memory_cleanup")).toBe(0);
    expect((await f.tool("edit", { event_id: 2, patch: { content: "edited after upgrade" } })).isError).toBeUndefined();
  } finally { f.db.close(); }
});

test("resolving a todo deletes it and refuses other kinds", async () => {
  const f = fixture(); try {
    f.seed(1, "todo"); f.seed(2);
    expect((await f.tool("todo", { action: "resolve", todo_id: 2 })).isError).toBe(true);
    expect(row(f, 2)).not.toBeNull();
    expect((await f.tool("todo", { action: "resolve", todo_id: 1 })).isError).toBeUndefined();
    expect(row(f, 1)).toBeNull();
    void worker;
  } finally { f.db.close(); }
});

test("deleting an id that was never assigned lists nothing, so the entry that later gets it keeps its vectors", async () => {
  const f = fixture(); try {
    const first = data(await f.tool("write", { kind: "observation", content: "first" })).event_id;
    f.failures.add("vectors");
    expect((await f.tool("delete", { event_id: first + 1 })).content[0].text).toContain("not found");
    f.failures.clear();
    expect(count(f, "SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'memory_cleanup'") && count(f, "SELECT COUNT(*) AS n FROM memory_cleanup")).toBe(0);
    const second = data(await f.tool("write", { kind: "observation", content: "second" })).event_id;
    expect(second).toBe(first + 1);
    await clearPendingLeftovers(f.env);
    expect(vectorsOf(f, second)).toEqual([`event-${second}`]);
  } finally { f.db.close(); }
});

test("a deletion plan left by an older version is carried out as an ordinary deletion", async () => {
  const f = fixture(); try {
    for (const id of [1, 2, 3]) f.db.run("INSERT INTO events_hot (id, kind, content) VALUES (?, 'observation', ?)", [id, `text ${id}`]);
    f.db.run("UPDATE events_hot SET superseded_by = 2 WHERE id = 1");
    f.db.run("UPDATE events_hot SET superseded_by = 3 WHERE id = 2");
    f.db.run("INSERT INTO images_data (path, data, mime_type, event_id) VALUES ('image', 'aGk=', 'image/png', 2)");
    f.db.exec("CREATE TABLE event_deletions (id INTEGER PRIMARY KEY, tasks TEXT NOT NULL)");
    f.db.run("INSERT INTO event_deletions VALUES (2, ?)", [JSON.stringify([{ label: "vectors 2", vectors: ["event-2"] }, { label: "events_hot 2", sql: "DELETE FROM events_hot WHERE id = ?", binds: [2] }])]);
    await clearPendingLeftovers(f.env);
    expect(row(f, 2)).toBeNull();
    expect(row(f, 1).superseded_by).toBe(3);
    expect(count(f, "SELECT COUNT(*) AS n FROM images_data")).toBe(0);
    expect(count(f, "SELECT COUNT(*) AS n FROM event_deletions")).toBe(0);
  } finally { f.db.close(); }
});

test("a canon replacement plan whose entry is already gone lists what it left in other stores", async () => {
  const f = fixture(); try {
    f.vectors.add("event-9"); f.objects.set("archive/9.json", "{}");
    f.db.exec("CREATE TABLE event_deletions (id INTEGER PRIMARY KEY, tasks TEXT NOT NULL)");
    f.db.run("INSERT INTO event_deletions VALUES (9, ?)", [JSON.stringify([{ label: 'canon ["Mira","canon:home"]' }, { label: "vectors 9", vectors: ["event-9"] }, { label: "R2 archive/9.json", key: "archive/9.json" }])]);
    await clearPendingLeftovers(f.env);
    expect(f.vectors.has("event-9")).toBe(false);
    expect(f.objects.size).toBe(0);
    expect(count(f, "SELECT COUNT(*) AS n FROM event_deletions")).toBe(0);
    expect(count(f, "SELECT COUNT(*) AS n FROM memory_cleanup")).toBe(0);
  } finally { f.db.close(); }
});

test("a passing database error deletes nothing; the chain is handed over on the retry", async () => {
  const f = fixture(); try {
    for (const id of [1, 2, 3]) f.db.run("INSERT INTO events_hot (id, kind, content) VALUES (?, 'observation', ?)", [id, `text ${id}`]);
    f.db.run("UPDATE events_hot SET superseded_by = 2 WHERE id = 1");
    f.db.run("UPDATE events_hot SET superseded_by = 3 WHERE id = 2");
    const batch = f.env.DB.batch; let failed = false;
    f.env.DB.batch = async (...a: any[]) => { if (!failed) { failed = true; throw new Error("D1 unavailable"); } return batch.apply(f.env.DB, a as any); };
    await expect(f.tool("delete", { event_id: 2 })).rejects.toThrow();
    expect(row(f, 2)).not.toBeNull();
    await f.tool("delete", { event_id: 2 });
    expect(row(f, 1).superseded_by).toBe(3);
  } finally { f.db.close(); }
});

test("a duplicate merged into a deleted entry is delivered on its own again", async () => {
  const f = fixture(); try {
    f.seed(1); f.seed(2);
    f.db.run("UPDATE events_hot SET meta = ?, resolved_at = datetime('now') WHERE id = 2", [JSON.stringify({ consolidated_into: 1, consolidation_reason: "same" })]);
    await f.tool("delete", { event_id: 1 });
    expect(JSON.parse(row(f, 2).meta ?? "{}").consolidated_into).toBeUndefined();
    expect(row(f, 2).resolved_at).toBeNull();
  } finally { f.db.close(); }
});

test("an old deletion plan survives a passing error untouched and is carried out the next night", async () => {
  const f = fixture(); try {
    f.seed(1);
    f.db.exec("CREATE TABLE event_deletions (id INTEGER PRIMARY KEY, tasks TEXT NOT NULL)");
    f.db.run("INSERT INTO event_deletions VALUES (1, ?)", [JSON.stringify([{ label: "vectors 1", vectors: ["event-1", "event-1-0"] }, { label: "events_hot 1", sql: "DELETE FROM events_hot WHERE id = ?", binds: [1] }])]);
    const before = vectorsOf(f, 1).length;
    const batch = f.env.DB.batch; let failed = false;
    f.env.DB.batch = async (...a: any[]) => { if (!failed) { failed = true; throw new Error("D1 unavailable"); } return batch.apply(f.env.DB, a as any); };
    await clearPendingLeftovers(f.env);
    expect(row(f, 1)).not.toBeNull();
    expect(vectorsOf(f, 1).length).toBe(before);
    expect(count(f, "SELECT COUNT(*) AS n FROM event_deletions")).toBe(1);
    expect(count(f, "SELECT COUNT(*) AS n FROM memory_cleanup")).toBe(0);
    await clearPendingLeftovers(f.env);
    expect(row(f, 1)).toBeNull();
    expect(vectorsOf(f, 1)).toEqual([]);
    expect(count(f, "SELECT COUNT(*) AS n FROM event_deletions")).toBe(0);
  } finally { f.db.close(); }
});

for (const tasks of ['not json', 'null', '{}', '"text"', '[null, 5]']) test(`an unreadable old plan (${tasks}) is retired and deletes nothing`, async () => {
  const f = fixture(); try {
    f.seed(1);
    f.db.exec("CREATE TABLE event_deletions (id INTEGER PRIMARY KEY, tasks TEXT NOT NULL)");
    f.db.run("INSERT INTO event_deletions VALUES (1, ?)", [tasks]);
    await clearPendingLeftovers(f.env);
    expect(row(f, 1)).not.toBeNull();
    expect(count(f, "SELECT COUNT(*) AS n FROM event_deletions")).toBe(0);
  } finally { f.db.close(); }
});

test("a repeated delete after an upgrade clears what the old plan still names, also for an entry that is already gone", async () => {
  const f = fixture(); try {
    f.db.run("INSERT INTO events_hot (id, kind, content) VALUES (4, 'observation', 'gone')");
    f.db.run("DELETE FROM events_hot WHERE id = 4");
    f.objects.set("archive/imported-4.json", "{}"); f.vectors.add("event-4-7");
    f.db.exec("CREATE TABLE event_deletions (id INTEGER PRIMARY KEY, tasks TEXT NOT NULL)");
    f.db.run("INSERT INTO event_deletions VALUES (4, ?)", [JSON.stringify([{ label: "vectors 4", vectors: ["event-4-7"] }, { label: "R2 archive/imported-4.json", key: "archive/imported-4.json" }, { label: "events_hot 4", sql: "DELETE FROM events_hot WHERE id = ?", binds: [4] }])]);
    expect((await f.tool("delete", { event_id: 4 })).content[0].text).toContain("not found");
    expect(f.objects.size).toBe(0);
    expect(f.vectors.has("event-4-7")).toBe(false);
    expect(count(f, "SELECT COUNT(*) AS n FROM event_deletions")).toBe(0);
  } finally { f.db.close(); }
});

test("an id above the table's own sequence is never listed, whatever the archive holds", async () => {
  const f = fixture(); try {
    f.seed(1);
    f.db.run("INSERT INTO events_archive (id, ts, kind, summary, r2_path) VALUES (100, datetime('now'), 'observation', 's', 'archive/100.json')");
    f.failures.add("vectors");
    expect((await f.tool("delete", { event_id: 6 })).content[0].text).toContain("not found");
    expect(count(f, "SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'memory_cleanup'") && count(f, "SELECT COUNT(*) AS n FROM memory_cleanup")).toBe(0);
  } finally { f.db.close(); }
});

test("an old edit plan adds its vectors to the stale ones the entry already lists", async () => {
  const f = fixture(); try {
    f.db.run("INSERT INTO events_hot (id, kind, content, meta) VALUES (2, 'observation', 'text', ?)", [JSON.stringify({ vector_cleanup_ids: ["event-2-5"] })]);
    f.db.exec("CREATE TABLE event_deletions (id INTEGER PRIMARY KEY, tasks TEXT NOT NULL)");
    f.db.run("INSERT INTO event_deletions VALUES (2, ?)", [JSON.stringify([{ label: "replacement 2", replacement: true }, { label: "vectors 2", vectors: ["event-2-0"] }])]);
    f.failures.add("embedding");
    await clearPendingLeftovers(f.env);
    expect(JSON.parse(row(f, 2).meta).vector_cleanup_ids.sort()).toEqual(["event-2-0", "event-2-5"]);
  } finally { f.db.close(); }
});

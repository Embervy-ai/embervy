import { expect, test } from "bun:test";
import { fixture } from "./testing/fixture";
import { clearPendingLeftovers } from "./src/index";

const row = (f: any, id: number) => f.db.query("SELECT * FROM events_hot WHERE id = ?").get(id) as any;
const data = (result: any) => JSON.parse(result.content[0].text.split("```json\n")[1].split("\n```")[0]);
const fact = (f: any, content: string, tags: any = ["canon:city"], entity = "Anna") =>
  f.tool("write", { kind: "observation", entity, tags, content });

test("replacing a keyed canon fact supersedes the old entry and deletes nothing", async () => {
  const f = fixture(); try {
    const first = data(await fact(f, "Anna lives in Northport")).event_id;
    const second = data(await fact(f, "Anna lives in Southport"));
    expect(second.canon_superseded).toBe(1);
    const old = row(f, first);
    expect(old.content).toBe("Anna lives in Northport");
    expect(old.superseded_by).toBe(second.event_id);
    expect(JSON.parse(old.tags)).toEqual([]);
    expect(JSON.parse(row(f, second.event_id).tags)).toEqual(["canon:city"]);
    expect(f.db.query("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'event_deletions'").get()).toEqual({ n: 0 });
    const lookup = await (await f.request("/lookup?name=Anna")).json() as any;
    expect(lookup.canon.map((r: any) => r.id)).toEqual([second.event_id]);
  } finally { f.db.close(); }
});

test("an entry with two canon keys keeps its other fact", async () => {
  const f = fixture(); try {
    const both = data(await fact(f, "Anna, born 1990, lives in Northport", ["canon:birth", "canon:city", "family"])).event_id;
    const next = data(await fact(f, "Anna lives in Southport"));
    const old = row(f, both);
    expect(old.content).toBe("Anna, born 1990, lives in Northport");
    expect(old.superseded_by).toBeNull();
    expect(JSON.parse(old.tags)).toEqual(["canon:birth", "family"]);
    expect(next.canon_superseded).toBeUndefined();
    expect(next.canon_tags_removed).toBe(1);
  } finally { f.db.close(); }
});

test("canon keys and the canon tag itself match without regard to ASCII case", async () => {
  const f = fixture(); try {
    const first = data(await fact(f, "Anna lives in Northport", ["Canon:City"])).event_id;
    const second = data(await fact(f, "Anna lives in Southport", ["canon:city"])).event_id;
    expect(row(f, first).superseded_by).toBe(second);
    const other = data(await fact(f, "Ben lives in Kiel", ["Canon:City"], "Ben")).event_id;
    expect(row(f, other).superseded_by).toBeNull();
  } finally { f.db.close(); }
});

test("a canon write is stored while the vector index and the archive bucket are failing", async () => {
  const f = fixture(); try {
    const first = data(await fact(f, "Anna lives in Northport")).event_id;
    for (const failure of ["vectors", "get", "put", "query"]) f.failures.add(failure);
    const second = await fact(f, "Anna lives in Southport");
    expect(second.isError).toBeUndefined();
    expect(row(f, first).superseded_by).toBe(data(second).event_id);
  } finally { f.db.close(); }
});

test("a failing database batch stores neither the new fact nor a half replacement", async () => {
  const f = fixture(); try {
    const first = data(await fact(f, "Anna lives in Northport")).event_id;
    const batch = f.env.DB.batch; f.env.DB.batch = async () => { throw new Error("D1 unavailable"); };
    await expect(fact(f, "Anna lives in Southport")).rejects.toThrow();
    f.env.DB.batch = batch;
    expect(f.db.query("SELECT COUNT(*) AS n FROM events_hot").get()).toEqual({ n: 1 });
    expect(JSON.parse(row(f, first).tags)).toEqual(["canon:city"]);
  } finally { f.db.close(); }
});

test("sloppy tag shapes are stored as a list of strings and never refuse the write", async () => {
  const f = fixture(); try {
    for (const [tags, expected] of [[null, null], ["", null], ["family", ["family"]], ['["a","b"]', ["a", "b"]], [["a", null, 3], ["a"]], [{ a: 1 }, null]] as const) {
      const id = data(await f.tool("write", { kind: "observation", content: "note", tags })).event_id;
      const stored = row(f, id).tags;
      expect(stored === null ? null : JSON.parse(stored)).toEqual(expected as any);
    }
  } finally { f.db.close(); }
});

for (const stored of ['canon:city', '"canon:city"', '"[\\"canon:city\\"]"', '["Canon:City"]']) test(`a predecessor whose tags are stored as ${stored} is replaced`, async () => {
  const f = fixture(); try {
    f.db.run("INSERT INTO events_hot (id, kind, content, entity_name, tags) VALUES (1, 'observation', 'Anna lives in Northport', 'Anna', ?)", [stored]);
    const second = data(await fact(f, "Anna lives in Southport"));
    expect(second.canon_superseded).toBe(1);
    expect(row(f, 1).superseded_by).toBe(second.event_id);
  } finally { f.db.close(); }
});

test("the night changes no canon holder on its own, and health counts keys held twice", async () => {
  const { runMechanicalDecay, ensureUsedColumns } = await import("./src/daemon");
  const f = fixture(); try {
    await ensureUsedColumns(f.env);
    const add = (id: number, entity: string, tags: string[], content: string) =>
      f.db.run("INSERT INTO events_hot (id, ts, kind, content, entity_name, tags) VALUES (?, datetime('now', ?), 'observation', ?, ?, ?)", [id, `-${100 - id} minutes`, content, entity, JSON.stringify(tags)]);
    add(1, "Family", ["canon:birthday"], "Kit 12 July"); add(2, "Family", ["canon:birthday"], "Wren 15 February");
    add(3, "Anna", ["canon:city"], "Northport"); add(4, "Anna", ["Canon:City"], "Southport"); add(5, "", ["canon:k"], "a"); add(6, "", ["canon:k"], "b");
    const before = JSON.stringify(f.db.query("SELECT id, tags, superseded_by FROM events_hot ORDER BY id").all());
    await runMechanicalDecay(f.env);
    expect(JSON.stringify(f.db.query("SELECT id, tags, superseded_by FROM events_hot ORDER BY id").all())).toBe(before);
    const health = data(await f.tool("health", {}));
    expect(health.canon_duplicate_keys).toBe(2);
    const wake = (await f.tool("wake", {})).content[0].text;
    expect(wake).toContain("Canon keys held twice — 2");
    expect(wake).toContain("Family · canon:birthday: [2]");
    // Writing the fact again settles it, as the doctor advises.
    await fact(f, "Anna lives in Southport", ["canon:city"]);
    expect(data(await f.tool("health", {})).canon_duplicate_keys).toBe(1);
  } finally { f.db.close(); }
});

test("an unfinished canon replacement left by 1.0.10 supersedes the old entry toward the newer holder, and nothing else", async () => {
  const f = fixture(); try {
    const add = (id: number, tags: string[], content: string) =>
      f.db.run("INSERT INTO events_hot (id, ts, kind, content, entity_name, tags) VALUES (?, datetime('now', ?), 'observation', ?, 'Anna', ?)", [id, `-${100 - id} minutes`, content, JSON.stringify(tags)]);
    add(1, ["canon:city", "canon:birthday"], "Northport, born 3 May"); add(2, ["canon:city"], "Southport"); add(3, ["canon:job"], "sailmaker");
    f.db.exec("CREATE TABLE event_deletions (id INTEGER PRIMARY KEY, tasks TEXT NOT NULL)");
    f.db.run("INSERT INTO event_deletions VALUES (1, ?)", [JSON.stringify([{ label: 'canon ["Anna","canon:city"]' }, { label: "vectors 1", vectors: ["event-1"] }])]);
    f.db.run("INSERT INTO event_deletions VALUES (3, ?)", [JSON.stringify([{ label: 'canon ["Anna","canon:job"]' }])]);
    await clearPendingLeftovers(f.env);
    expect(JSON.parse(row(f, 1).tags)).toEqual(["canon:birthday"]);
    expect(row(f, 1).superseded_by).toBeNull();
    expect(row(f, 1).content).toBe("Northport, born 3 May");
    expect(row(f, 3).superseded_by).toBeNull();
    expect(JSON.parse(row(f, 3).tags)).toEqual(["canon:job"]);
    expect(f.db.query("SELECT COUNT(*) AS n FROM event_deletions").get()).toEqual({ n: 0 });
  } finally { f.db.close(); }
});

test("an edit that gives an older entry a canon key makes it the holder at once", async () => {
  const { runMechanicalDecay } = await import("./src/daemon");
  const f = fixture(); try {
    const older = data(await f.tool("write", { kind: "observation", entity: "Zoe", content: "Zoe lives by the harbour" })).event_id;
    f.db.run("UPDATE events_hot SET ts = datetime('now', '-3 days') WHERE id = ?", [older]);
    const newer = data(await fact(f, "Zoe lives uptown", ["canon:home"], "Zoe")).event_id;
    expect((await f.tool("edit", { event_id: older, patch: { tags: ["canon:home"] } })).isError).toBeUndefined();
    expect(row(f, newer).superseded_by).toBe(older);
    expect(JSON.parse(row(f, newer).tags)).toEqual([]);
    await runMechanicalDecay(f.env);
    expect(row(f, older).superseded_by).toBeNull();
    expect(JSON.parse(row(f, older).tags)).toEqual(["canon:home"]);
    expect(row(f, newer).superseded_by).toBe(older);
  } finally { f.db.close(); }
});

test("old canon plans: only toward a newer holder, only for canon keys, and one refused plan does not stop the others", async () => {
  const f = fixture(); try {
    const add = (id: number, ts: string, entity: string, tags: string[]) =>
      f.db.run("INSERT INTO events_hot (id, ts, kind, content, entity_name, tags) VALUES (?, ?, 'observation', ?, ?, ?)", [id, ts, `text ${id}`, entity, JSON.stringify(tags)]);
    add(1, "2026-03-01 10:00:00", "Anna", ["canon:city"]); add(2, "2026-01-01 10:00:00", "Anna", ["canon:city"]);
    add(3, "2026-01-01 10:00:00", "Ben", ["family"]); add(4, "2026-02-01 10:00:00", "Ben", ["family"]);
    add(5, "2026-01-01 10:00:00", "Cy", ["canon:job", 'x"canon:z']); add(6, "2026-02-01 10:00:00", "Cy", ["canon:job"]);
    f.db.exec("CREATE TABLE event_deletions (id INTEGER PRIMARY KEY, tasks TEXT NOT NULL)");
    f.db.run("INSERT INTO event_deletions VALUES (1, ?)", [JSON.stringify([{ label: 'canon ["Anna","canon:city"]' }])]);
    f.db.run("INSERT INTO event_deletions VALUES (3, ?)", [JSON.stringify([{ label: 'canon ["Ben","family"]' }])]);
    f.db.run("INSERT INTO event_deletions VALUES (5, ?)", [JSON.stringify([{ label: 'canon ["Cy","canon:job"]' }])]);
    f.db.run("INSERT INTO event_deletions VALUES (7, ?)", [JSON.stringify([{ label: "vectors 7", vectors: ["event-7"] }])]);
    f.vectors.add("event-7");
    await clearPendingLeftovers(f.env);
    expect(row(f, 1).superseded_by).toBeNull();
    expect(JSON.parse(row(f, 1).tags)).toEqual(["canon:city"]);
    expect(row(f, 3).superseded_by).toBeNull();
    expect(row(f, 5).superseded_by).toBeNull();
    expect(JSON.parse(row(f, 5).tags)).toEqual(['x"canon:z']);
    expect(f.vectors.has("event-7")).toBe(false);
    expect(f.db.query("SELECT COUNT(*) AS n FROM event_deletions").get()).toEqual({ n: 0 });
  } finally { f.db.close(); }
});

test("a keyed write is stored when an older holder carries a tag the database reads as canon", async () => {
  const f = fixture(); try {
    f.db.run("INSERT INTO events_hot (id, kind, content, entity_name, tags) VALUES (1, 'observation', 'old', 'Anna', ?)", [JSON.stringify(["canon:city", 'q"canon:x'])]);
    const written = await fact(f, "Anna lives in Southport");
    expect(written.isError).toBeUndefined();
    expect(JSON.parse(row(f, 1).tags)).toEqual(['q"canon:x']);
  } finally { f.db.close(); }
});

test("a merged duplicate that becomes canon stands on its own and is delivered", async () => {
  const f = fixture(); try {
    f.db.run("INSERT INTO events_hot (id, kind, content, entity_name, tags) VALUES (1, 'observation', 'Anna lives in Northport', 'Anna', '[\"canon:city\"]')");
    f.db.run("INSERT INTO events_hot (id, kind, content, entity_name, resolved_at, resolution_note, meta) VALUES (2, 'observation', 'Anna lives in Southport', 'Anna', datetime('now'), 'merged into event 1: same', '{\"consolidated_into\":1}')");
    expect((await f.tool("edit", { event_id: 2, patch: { tags: ["canon:city"] } })).isError).toBeUndefined();
    expect(JSON.parse(row(f, 2).meta ?? "{}").consolidated_into).toBeUndefined();
    expect(row(f, 2).resolved_at).toBeNull();
    expect(row(f, 1).superseded_by).toBe(2);
    const lookup = await (await f.request("/lookup?name=Anna")).json() as any;
    expect(lookup.canon.map((r: any) => r.id)).toEqual([2]);
  } finally { f.db.close(); }
});

test("the canon block shows only current entries that carry a real canon tag", async () => {
  const f = fixture(); try {
    f.db.run("INSERT INTO events_hot (id, ts, kind, content, entity_name, tags) VALUES (1, datetime('now', '-1 hour'), 'observation', 'old', 'Anna', ?)", [JSON.stringify(["canon:city", 'q"canon:x'])]);
    const second = data(await fact(f, "Anna lives in Southport")).event_id;
    const lookup = await (await f.request("/lookup?name=Anna")).json() as any;
    expect(lookup.canon.map((r: any) => r.id)).toEqual([second]);
  } finally { f.db.close(); }
});

test("a superseded entry no longer counts as unresolved", async () => {
  const f = fixture(); try {
    await fact(f, "Anna lives in Northport");
    const before = data(await f.tool("health", {})).unresolved_observations;
    await fact(f, "Anna lives in Southport");
    expect(data(await f.tool("health", {})).unresolved_observations).toBe(before);
  } finally { f.db.close(); }
});

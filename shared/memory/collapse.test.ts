import { expect, test } from "bun:test";
import { fixture } from "./testing/fixture";
import { data, row } from "./test-helpers";
import { deliveryRows } from "./src/index";

test('lookup reads at most twenty live candidates before collapse and selects the newest three', async () => {
  const f = fixture();
  try {
    for (let id = 1; id <= 70; id++) f.seed(id);
    f.db.exec(`UPDATE events_hot SET entity_name = 'subject', ts = datetime('2020-01-01', '+' || id || ' minutes');
      UPDATE events_hot SET superseded_by = 30 WHERE id > 50;
      UPDATE events_hot SET meta = '{"consolidated_into":30}' WHERE id BETWEEN 31 AND 50;
      UPDATE events_hot SET similar_to = 30 WHERE id = 29`);
    const prepare = f.env.DB.prepare;
    const selected: number[][] = [];
    f.env.DB.prepare = (sql: string) => {
      const statement = prepare(sql);
      if (sql.startsWith('SELECT * FROM events_hot WHERE entity_name = ?')) {
        const all = statement.all;
        statement.all = async () => {
          const result = await all();
          selected.push(result.results.map((r: any) => r.id));
          return result;
        };
      }
      return statement;
    };
    const lookup: any = await (await f.request('/lookup?name=subject')).json();
    expect(selected).toEqual([Array.from({ length: 20 }, (_, i) => 30 - i)]);
    // A link that points to a newer entry folds nothing: only an older entry becomes a reference.
    expect(lookup.recent.map((r: any) => r.id)).toEqual([30, 29, 28]);
  } finally { f.db.close(); }
});

test('tags retain similarity but editing a target releases its inbound links', async () => {
  const f = fixture();
  try {
    similarIndex(f);
    const a = await write(f, 'needle predecessor');
    const b = await write(f, 'needle successor');
    await f.tool('edit', { event_id: b, patch: { tags: ['topic'] } });
    expect(row(f, b).similar_to).toBe(a);
    const query = f.env.VECTORS.query;
    f.env.VECTORS.query = async () => ({ matches: [] });
    f.vectors.delete(`event-${b}`);
    const embeddings = f.calls.embedding;
    await f.tool('edit', { event_id: b, patch: { content: row(f, b).content } });
    expect(f.calls.embedding).toBe(embeddings + 1);
    expect(f.vectors.has(`event-${b}`)).toBe(true);
    expect(row(f, b).similar_to).toBe(a);
    f.env.VECTORS.query = query;
    await f.tool('edit', { event_id: a, patch: { content: 'unrelated replacement' } });
    expect(row(f, b).similar_to).toBeNull();
  } finally { f.db.close(); }
});

test('hybrid keywords fill only an actual delivery shortage and cannot outrank vector evidence', async () => {
  const f = fixture();
  try {
    for (let id = 1; id <= 3; id++) f.seed(id);
    f.db.exec("UPDATE events_hot SET similar_to = 1, resting_since = 'resting-marker' WHERE id = 2");
    f.env.VECTORS.query = async () => ({ matches: [{ id: 'event-2', score: 0.51 }] });
    const before = f.calls.sql.length;
    expect(data(await f.tool('find', { query: 'needle', limit: 1, touch: false, recency_boost: false, include_json: true })).events[0].id).toBe(2);
    expect(f.calls.sql.slice(before).some(sql => sql.includes('content LIKE'))).toBe(false);
    const hits = data(await f.tool('find', { query: 'needle', limit: 2, touch: false, recency_boost: false, collapse_similar: false, include_json: true })).events;
    expect(hits[0].id).toBe(2);
    expect(hits).toHaveLength(2);
  } finally { f.db.close(); }
});

test('lookup fills three slots after resolving the newest entries into one chain', async () => {
  const f = fixture();
  try {
    for (let id = 1; id <= 5; id++) f.seed(id);
    f.db.exec(`UPDATE events_hot SET entity_name = 'subject', ts = printf('2020-01-%02d 00:00:00', id);
      UPDATE events_hot SET superseded_by = 5 WHERE id IN (3, 4)`);
    const lookup: any = await (await f.request('/lookup?name=subject')).json();
    expect(lookup.recent.map((r: any) => r.id)).toEqual([5, 2, 1]);
  } finally { f.db.close(); }
});

test('explicit history survives default collapse when the successor is also similar', async () => {
  const f = fixture();
  try {
    similarIndex(f);
    const a = await write(f, 'needle old');
    const b = await write(f, 'needle new');
    await f.tool('edit', { event_id: b, patch: { supersedes: a } });
    const hits = data(await f.tool('find', { query: 'needle', include_superseded: true, touch: false, include_json: true })).events;
    expect(hits.map((h: any) => h.id).sort()).toEqual([a, b]);
    expect(hits.find((h: any) => h.id === a).superseded_by).toBe(b);
  } finally { f.db.close(); }
});

test('delivery resolves chains and similar pairs in two queries per candidate phase', async () => {
  const f = fixture();
  try {
    for (let id = 1; id <= 24; id++) f.seed(id);
    await f.tool('edit', { event_id: 24, patch: { supersedes: [1, 2, 3, 4] } });
    f.db.exec('UPDATE events_hot SET similar_to = id - 1 WHERE id BETWEEN 6 AND 23');
    let before = f.calls.sql.length;
    await deliveryRows(f.env, f.db.query('SELECT * FROM events_hot').all());
    expect(f.calls.sql.length - before).toBeLessThanOrEqual(2);
    before = f.calls.sql.length;
    await f.tool('find', { query: 'private needle', mode: 'hybrid', touch: false });
    expect(f.calls.sql.slice(before).filter(sql => sql.includes('WITH RECURSIVE delivery_graph')).length).toBeLessThanOrEqual(2);
  } finally { f.db.close(); }
});

test('a qualified older pair member wakes the delivered newer entry', async () => {
  const f = fixture();
  try {
    similarIndex(f);
    const a = await write(f, 'needle old');
    const b = await write(f, 'needle new');
    f.db.exec("UPDATE events_hot SET resting_since = datetime('now')");
    f.env.VECTORS.query = async () => ({ matches: [{ id: `event-${a}`, score: 0.99 }] });
    const hits = data(await f.tool('find', { query: 'needle', mode: 'hybrid', include_json: true })).events;
    expect(hits.map((h: any) => h.id)).toEqual([b]);
    expect(row(f, b).resting_since).toBeNull();
    expect(row(f, b).last_searched_at).not.toBeNull();
    expect(row(f, a).resting_since).not.toBeNull();
  } finally { f.db.close(); }
});

function similarIndex(f: ReturnType<typeof fixture>) {
  f.env.AI.run = async (_model: string, input: any) => { f.calls.embedding++; return { data: [[input.text[0].includes("unrelated") ? 0 : 1, 0, 0]] }; };
  f.env.VECTORS.query = async (vector: number[]) => {
    f.calls.query++;
    return { matches: [...f.vectorRows.values()].reverse().map(v => ({ id: v.id, score: v.values[0] === vector[0] ? 0.99 : 0.6 })) };
  };
}
const write = async (f: ReturnType<typeof fixture>, content: string, extra = {}) => data(await f.tool("write", { kind: "observation", content, entity: "subject", ...extra })).event_id;

test("write-time links fold only a direct pair, keep the rest of a chain visible and require no delivery index reads", async () => {
  const f = fixture();
  try {
    similarIndex(f);
    const a = await write(f, "needle first version");
    const b = await write(f, "needle second version");
    const c = await write(f, "needle third version");
    const d = await write(f, "needle unrelated version");
    expect(row(f, b).similar_to).toBe(a);
    expect(row(f, c).similar_to).toBe(b);
    expect(row(f, d).similar_to).toBeNull();
    for (const id of [a, b, c]) expect(row(f, id).resting_since).toBeNull();
    for (const mode of ["keyword", "vector", "hybrid"]) {
      const before = { ...f.calls };
      const result = await f.tool("find", { query: "needle", mode, recency_boost: false, touch: false, include_json: true });
      const hits = data(result).events;
      // C carries B as its single reference; A is not hidden behind the chain and stays a full result.
      expect(hits.map((h: any) => h.id).sort()).toEqual([a, c, d]);
      const newest = hits.find((h: any) => h.id === c), oldest = hits.find((h: any) => h.id === a);
      expect(newest.similar_entries).toEqual([{ id: b, ts: row(f, b).ts }]);
      expect(newest.similar_count).toBe(1);
      expect(newest.content).toBe("needle third version");
      expect(oldest.content).toBe("needle first version");
      expect(oldest.similar_entries).toBeUndefined();
      expect(oldest.similar_count).toBeUndefined();
      expect(result.content[0].text).toContain("Similar:");
      expect(f.calls.getByIds).toBe(before.getByIds);
      expect(f.calls.query - before.query).toBe(mode === "keyword" ? 0 : 1);
      expect(data(await f.tool("find", { query: "needle", mode, touch: false, collapse_similar: false, include_json: true })).events).toHaveLength(4);
    }
    expect(data(await f.tool("find", { query: "first", mode: "keyword", touch: false, include_json: true })).events.map((h: any) => h.id)).toEqual([a]);
    expect((await f.tool("delete", { event_id: b })).isError).toBeUndefined();
    expect(row(f, c).similar_to).toBeNull();
    expect(f.db.query("SELECT * FROM events_hot WHERE similar_to = ?").all(b)).toHaveLength(0);
  } finally { f.db.close(); }
});

test("entity boundaries and canon exclude similarity links in either direction", async () => {
  const f = fixture();
  try {
    similarIndex(f);
    const a = await write(f, "same content", { entity: "one" });
    const b = await write(f, "same content", { entity: "two" });
    const c = await write(f, "same content", { entity: "three", tags: ["canon"] });
    const d = await write(f, "same content", { entity: "three" });
    for (const id of [a, b, c, d]) expect(row(f, id).similar_to).toBeNull();
    expect(data(await f.tool("find", { query: "same content", mode: "keyword", touch: false, include_json: true })).events).toHaveLength(4);
  } finally { f.db.close(); }
});

test("editing text recomputes its link and lookup collapses only its returned candidates", async () => {
  const f = fixture();
  try {
    similarIndex(f);
    const a = await write(f, "needle version");
    const b = await write(f, "needle changed");
    expect(row(f, b).similar_to).toBe(a);
    const lookup: any = await (await f.request("/lookup?name=subject")).json();
    expect(lookup.recent.map((r: any) => r.id)).toEqual([b]);
    expect(lookup.recent[0].similar_entries[0].id).toBe(a);
    await f.tool("edit", { event_id: b, patch: { content: "unrelated content" } });
    expect(row(f, b).similar_to).toBeNull();
  } finally { f.db.close(); }
});

test('explicit supersession precedes similarity and unembedded edits never reuse a stale vector', async () => {
  const f = fixture();
  try {
    similarIndex(f);
    const a = await write(f, 'first needle', { entity: null });
    const b = await write(f, 'second needle', { entity: null });
    expect(row(f, b).similar_to).toBe(a);
    const c = await write(f, 'third needle', { entity: null, supersedes: [a, b] });
    const hits = data(await f.tool('find', { query: 'needle', mode: 'keyword', touch: false, include_json: true })).events;
    expect(hits.map((h: any) => h.id)).toEqual([c]);
    expect(hits[0].found_via.sort()).toEqual([a, b]);
    expect(hits[0].similar_entries).toBeUndefined();
    await f.tool('edit', { event_id: c, patch: { content: 'unrelated replacement' }, re_embed: false });
    expect(row(f, c).similar_to).toBeNull();
    // No vector of the old text is left to be reused.
    expect(f.vectorRows.has(`event-${c}`)).toBe(false);
  } finally { f.db.close(); }
});

test('similarity does not supersede a sibling when its ancestor is replaced', async () => {
  const f = fixture();
  try {
    similarIndex(f);
    const a = await write(f, 'needle original');
    const b = await write(f, 'needle near original');
    const c = await write(f, 'needle unrelated replacement', { supersedes: a });
    const hits = data(await f.tool('find', { query: 'needle', mode: 'keyword', touch: false, include_json: true })).events;
    expect(hits.map((h: any) => h.id).sort()).toEqual([b, c]);
    expect(hits.find((h: any) => h.id === c).found_via).toEqual([a]);
    expect(hits.find((h: any) => h.id === c).similar_entries).toBeUndefined();
  } finally { f.db.close(); }
});

test("a merged hit leads to its open entry also when keyword hits are added and only open entries are asked for", async () => {
  const f = fixture(); try {
    f.db.run("INSERT INTO events_hot (id, kind, content) VALUES (1, 'observation', 'kept note')");
    f.db.run("INSERT INTO events_hot (id, kind, content, resolved_at, meta) VALUES (2, 'observation', 'old note', datetime('now'), '{\"consolidated_into\":1}')");
    f.db.run("INSERT INTO events_hot (id, kind, content) VALUES (3, 'observation', 'harbour boat')");
    f.vectors.clear(); f.vectors.add("event-2");
    const found = await f.tool("find", { query: "harbour", mode: "hybrid", resolved: false, limit: 5, touch: false, include_json: true });
    const ids = JSON.parse(found.content[0].text.split("```json\n")[1].split("\n```")[0]).events?.map((e: any) => e.id)
      ?? [...found.content[0].text.matchAll(/^\[(\d+)\]/gm)].map(m => Number(m[1]));
    expect(ids).toContain(1);
    expect(ids).toContain(3);
    expect(ids).not.toContain(2);
  } finally { f.db.close(); }
});

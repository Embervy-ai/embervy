import { expect, test } from "bun:test";
import { fixture } from "./testing/fixture";
import { data, row } from "./test-helpers";
import { backfillSimilarity, deliveryRows, MAX_SIMILARITY_DEPTH } from "./src/index";
import { budgetedEnv, InvocationBudget } from './src/daemon';

test('similarity maintenance preserves invalid metadata instead of replacing free text', async () => {
  const f = fixture();
  try {
    f.seed(1); f.seed(2);
    f.db.exec("UPDATE events_hot SET ts = datetime('now', '-2 hours'), embedded = 1; UPDATE events_hot SET meta = 'legacy free text' WHERE id = 1");
    for (const id of [1, 2]) f.vectorRows.set(`event-${id}`, { id: `event-${id}`, values: [1, 0] });
    f.env.VECTORS.query = async () => ({ matches: [] });
    await backfillSimilarity(f.env);
    expect(row(f, 1).meta).toBe('legacy free text');
    expect(row(f, 2).similarity_checked_at).not.toBeNull();
  } finally { f.db.close(); }
});

test('lookup reads at most twenty live candidates before collapse and selects the newest three', async () => {
  const f = fixture();
  try {
    for (let id = 1; id <= 70; id++) f.seed(id);
    f.db.exec(`UPDATE events_hot SET entity_name = 'subject', ts = datetime('2020-01-01', '+' || id || ' minutes');
      UPDATE events_hot SET superseded_by = 30 WHERE id > 50;
      UPDATE events_hot SET meta = '{"consolidated_into":30}' WHERE id BETWEEN 31 AND 50;
      UPDATE events_hot SET similar_to = 30 WHERE id IN (28, 29)`);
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
    expect(lookup.recent.map((r: any) => r.id)).toEqual([30, 27, 26]);
  } finally { f.db.close(); }
});

test('nightly similarity skips impossible vectors and checks the stock behind a vectorless prefix', async () => {
  const f = fixture();
  try {
    for (let id = 1; id <= 40; id++) f.seed(id);
    f.db.exec(`UPDATE events_hot SET ts = datetime('now', '-2 hours'), embedded = 1;
      UPDATE events_hot SET meta = '{"consolidated_into":40}' WHERE id <= 3;
      UPDATE events_hot SET superseded_by = 40 WHERE id BETWEEN 4 AND 6;
      UPDATE events_hot SET meta = '{"embedding_failed":true}' WHERE id BETWEEN 7 AND 9;`);
    f.vectors.clear();
    for (let id = 11; id <= 40; id++) { f.vectors.add(`event-${id}`); f.vectorRows.set(`event-${id}`, { id: `event-${id}`, values: [1, 0] }); }
    f.env.VECTORS.query = async () => ({ matches: [] });
    await backfillSimilarity(f.env);
    for (let id = 1; id <= 9; id++) expect(JSON.parse(row(f, id).meta ?? '{}').similarity_attempted_at).toBeUndefined();
    expect(row(f, 10).similarity_checked_at).toBeNull();
    for (let id = 11; id <= 40; id++) expect(row(f, id).similarity_checked_at).not.toBeNull();
  } finally { f.db.close(); }
});

test('budgeted similarity attempts rotate past vectors that remain invisible', async () => {
  const f = fixture();
  try {
    for (let id = 1; id <= 30; id++) f.seed(id);
    f.db.exec("UPDATE events_hot SET ts = datetime('now', '-2 hours'), embedded = 1");
    f.vectors.clear();
    f.vectors.add('event-30'); f.vectorRows.set('event-30', { id: 'event-30', values: [1, 0] });
    f.env.VECTORS.query = async () => ({ matches: [] });
    for (let i = 0; i < 4; i++) await backfillSimilarity(budgetedEnv(f.env, new InvocationBudget(80)));
    expect(row(f, 30).similarity_checked_at).not.toBeNull();
  } finally { f.db.close(); }
});

test('tags retain similarity but editing a target releases its inbound links for rechecking', async () => {
  const f = fixture();
  try {
    similarIndex(f);
    const a = await write(f, 'needle predecessor');
    const b = await write(f, 'needle successor');
    const stamp = row(f, b).similarity_checked_at;
    await f.tool('edit', { event_id: b, patch: { tags: ['topic'] } });
    expect(row(f, b).similar_to).toBe(a);
    expect(row(f, b).similarity_checked_at).toBe(stamp);
    const query = f.env.VECTORS.query;
    f.env.VECTORS.query = async () => ({ matches: [] });
    f.vectors.delete(`event-${b}`);
    const embeddings = f.calls.embedding;
    await f.tool('edit', { event_id: b, patch: { content: row(f, b).content } });
    expect(f.calls.embedding).toBe(embeddings + 1);
    expect(f.vectors.has(`event-${b}`)).toBe(true);
    expect(row(f, b).similar_to).toBe(a);
    expect(row(f, b).similarity_checked_at).toBe(stamp);
    f.env.VECTORS.query = query;
    await f.tool('edit', { event_id: a, patch: { content: 'unrelated replacement' } });
    expect(row(f, b).similar_to).toBeNull();
    expect(row(f, b).similarity_checked_at).toBeNull();
  } finally { f.db.close(); }
});

test('similarity traversal is depth bounded and intermediate bodies are never selected', async () => {
  const f = fixture();
  try {
    const last = MAX_SIMILARITY_DEPTH + 3;
    for (let id = 1; id <= last; id++) f.seed(id);
    f.db.exec('UPDATE events_hot SET similar_to = id - 1 WHERE id > 1');
    const before = f.calls.sql.length;
    expect(await deliveryRows(f.env, [row(f, 1), row(f, last)])).toHaveLength(2);
    const graph = f.calls.sql.slice(before).find(sql => sql.includes('WITH RECURSIVE delivery_graph'))!;
    expect(graph).not.toContain('h.*');
    expect(graph).not.toContain('h.content');
    expect(graph).toContain(`g.depth < ${MAX_SIMILARITY_DEPTH}`);
  } finally { f.db.close(); }
});

test('hybrid keywords fill only an actual delivery shortage and cannot outrank vector evidence', async () => {
  const f = fixture();
  try {
    for (let id = 1; id <= 3; id++) f.seed(id);
    f.db.exec("UPDATE events_hot SET similar_to = 1, resting_since = 'resting-marker' WHERE id = 2");
    f.env.VECTORS.query = async () => ({ matches: [{ id: 'event-2', score: 0.51 }] });
    const before = f.calls.sql.length;
    expect(data(await f.tool('find', { query: 'needle', limit: 1, touch: false, recency_boost: false })).events[0].id).toBe(2);
    expect(f.calls.sql.slice(before).some(sql => sql.includes('content LIKE'))).toBe(false);
    const hits = data(await f.tool('find', { query: 'needle', limit: 2, touch: false, recency_boost: false, collapse_similar: false })).events;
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

test('delayed index visibility leaves writes open until an hour-old backfill finds the predecessor', async () => {
  const f = fixture();
  try {
    similarIndex(f);
    const query = f.env.VECTORS.query;
    f.env.VECTORS.query = async () => ({ matches: [] });
    const a = await write(f, 'needle earlier');
    const b = await write(f, 'needle later');
    expect(row(f, b).similarity_checked_at).toBeNull();
    f.env.VECTORS.query = query;
    await backfillSimilarity(f.env);
    expect(row(f, b).similar_to).toBeNull();
    f.db.exec("UPDATE events_hot SET ts = datetime('now', '-2 hours')");
    await backfillSimilarity(f.env);
    expect(row(f, b).similar_to).toBe(a);
    expect(row(f, b).similarity_checked_at).not.toBeNull();
  } finally { f.db.close(); }
});

test('backfill never stamps rows without a visible vector', async () => {
  const f = fixture();
  try {
    f.seed(1); f.seed(2);
    f.db.exec("UPDATE events_hot SET ts = datetime('now', '-2 hours'), embedded = 1; UPDATE events_hot SET embedded = 0 WHERE id = 2");
    await backfillSimilarity(f.env);
    expect(row(f, 1).similarity_checked_at).toBeNull();
    expect(row(f, 2).similarity_checked_at).toBeNull();
  } finally { f.db.close(); }
});

test('explicit history survives default collapse when the successor is also similar', async () => {
  const f = fixture();
  try {
    similarIndex(f);
    const a = await write(f, 'needle old');
    const b = await write(f, 'needle new');
    await f.tool('edit', { event_id: b, patch: { supersedes: a } });
    const hits = data(await f.tool('find', { query: 'needle', include_superseded: true, touch: false })).events;
    expect(hits.map((h: any) => h.id).sort()).toEqual([a, b]);
    expect(hits.find((h: any) => h.id === a).superseded_by).toBe(b);
  } finally { f.db.close(); }
});

test('delivery resolves chains and groups in two queries per candidate phase', async () => {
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

test('a qualified older group member wakes the delivered newest entry', async () => {
  const f = fixture();
  try {
    similarIndex(f);
    const a = await write(f, 'needle old');
    const b = await write(f, 'needle new');
    f.db.exec("UPDATE events_hot SET resting_since = datetime('now')");
    f.env.VECTORS.query = async () => ({ matches: [{ id: `event-${a}`, score: 0.99 }] });
    const hits = data(await f.tool('find', { query: 'needle', mode: 'hybrid' })).events;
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

test("write-time facts collapse three versions, preserve unrelated hits and require no delivery index reads", async () => {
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
      const result = await f.tool("find", { query: "needle", mode, recency_boost: false, touch: false });
      const hits = data(result).events;
      expect(hits.map((h: any) => h.id).sort()).toEqual([c, d]);
      expect(hits.find((h: any) => h.id === c).similar_entries).toEqual([{ id: b, ts: row(f, b).ts }, { id: a, ts: row(f, a).ts }]);
      expect(hits.find((h: any) => h.id === c).similar_count).toBe(2);
      expect(result.content[0].text).toContain("Similar:");
      expect(f.calls.getByIds).toBe(before.getByIds);
      expect(f.calls.query - before.query).toBe(mode === "keyword" ? 0 : 1);
      expect(data(await f.tool("find", { query: "needle", mode, touch: false, collapse_similar: false })).events).toHaveLength(4);
    }
    expect(data(await f.tool("find", { query: "first", mode: "keyword", touch: false })).events.map((h: any) => h.id)).toEqual([a]);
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
    expect(data(await f.tool("find", { query: "same content", mode: "keyword", touch: false })).events).toHaveLength(4);
  } finally { f.db.close(); }
});

test("collapse traverses intermediates not in the result and limits references to three", async () => {
  const f = fixture();
  try {
    similarIndex(f);
    const ids = [];
    for (let i = 0; i < 6; i++) ids.push(await write(f, i === 2 ? "hidden intermediate" : "needle version"));
    const hits = data(await f.tool("find", { query: "needle", mode: "keyword", touch: false })).events;
    expect(hits).toHaveLength(1);
    expect(hits[0].id).toBe(ids[5]);
    expect(hits[0].similar_count).toBe(4);
    expect(hits[0].similar_entries.map((r: any) => r.id)).toEqual([ids[4], ids[3], ids[1]]);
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
    expect(row(f, b).similarity_checked_at).toBeNull();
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
    const hits = data(await f.tool('find', { query: 'needle', mode: 'keyword', touch: false })).events;
    expect(hits.map((h: any) => h.id)).toEqual([c]);
    expect(hits[0].found_via.sort()).toEqual([a, b]);
    expect(hits[0].similar_entries).toBeUndefined();
    const before = f.calls.embedding;
    await f.tool('edit', { event_id: c, patch: { content: 'unrelated replacement' }, re_embed: false });
    await backfillSimilarity(f.env);
    expect(row(f, c).similar_to).toBeNull();
    expect(f.calls.embedding).toBe(before + 1);
    expect(f.vectorRows.get(`event-${c}`).values[0]).toBe(1);
  } finally { f.db.close(); }
});

test('similarity does not supersede a sibling when its ancestor is replaced', async () => {
  const f = fixture();
  try {
    similarIndex(f);
    const a = await write(f, 'needle original');
    const b = await write(f, 'needle near original');
    const c = await write(f, 'needle unrelated replacement', { supersedes: a });
    const hits = data(await f.tool('find', { query: 'needle', mode: 'keyword', touch: false })).events;
    expect(hits.map((h: any) => h.id).sort()).toEqual([b, c]);
    expect(hits.find((h: any) => h.id === c).found_via).toEqual([a]);
    expect(hits.find((h: any) => h.id === c).similar_entries).toBeUndefined();
  } finally { f.db.close(); }
});

test("backfill uses stored vectors once in bounded batches without embedding", async () => {
  const f = fixture();
  try {
    similarIndex(f);
    for (let i = 0; i < 12; i++) await write(f, "needle version");
    f.db.exec("UPDATE events_hot SET similar_to = NULL, similarity_checked_at = NULL, ts = datetime('now', '-2 hours')");
    const embedding = f.calls.embedding, reads = f.calls.getByIds, queries = f.calls.query, sql = f.calls.sql.length;
    await backfillSimilarity(f.env);
    expect(f.calls.embedding).toBe(embedding);
    expect(f.calls.getByIds - reads).toBe(12);
    expect(f.calls.query - queries).toBe(12);
    expect(f.calls.sql.length - sql).toBeLessThanOrEqual(37);
    expect(f.db.query("SELECT COUNT(*) AS n FROM events_hot WHERE similarity_checked_at IS NOT NULL").get()).toEqual({ n: 12 });
    await backfillSimilarity(f.env);
    const last = f.calls.getByIds;
    await backfillSimilarity(f.env);
    expect(f.calls.getByIds).toBe(last);
  } finally { f.db.close(); }
});

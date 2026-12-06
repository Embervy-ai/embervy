import { expect, test } from "bun:test";
import { fixture } from "./testing/fixture";
import { data, row, post } from "./test-helpers";
import { runDaemon, runMechanicalDecay } from "./src/daemon";
import { consolidateEvent } from './src/index';

test('delivery follows consolidation after supersession and unsafe consolidation targets are rejected', async () => {
  const f = fixture();
  try {
    for (const id of [1, 2, 3]) f.seed(id);
    await f.tool('edit', { event_id: 2, patch: { supersedes: 1 } });
    await expect(consolidateEvent(f.env, 2, 1, 'duplicate')).rejects.toThrow();
    await expect(consolidateEvent(f.env, 3, 1, 'duplicate')).rejects.toThrow();
    await consolidateEvent(f.env, 2, 3, 'duplicate');
    f.env.VECTORS.query = async () => ({ matches: [{ id: 'event-1', score: 0.99 }] });
    const hits = data(await f.tool('find', { query: 'private needle', mode: 'vector', touch: false })).events;
    expect(hits.map((h: any) => h.id)).toEqual([3]);
    expect(hits[0].found_via).toContain(1);
  } finally { f.db.close(); }
});

test('legacy consolidation into a predecessor still delivers the retained row', async () => {
  const f = fixture();
  try {
    f.seed(1); f.seed(2);
    await f.tool('edit', { event_id: 2, patch: { supersedes: 1 } });
    f.db.exec(`UPDATE events_hot SET meta = '{"consolidated_into":1}' WHERE id = 2`);
    for (const id of [1, 2]) {
      f.env.VECTORS.query = async () => ({ matches: [{ id: `event-${id}`, score: 0.99 }] });
      expect(data(await f.tool('find', { query: 'private needle', mode: 'vector', touch: false })).events.map((h: any) => h.id)).toEqual([1]);
    }
  } finally { f.db.close(); }
});

for (const filter of ['entity', 'resolved', 'kind']) test(`delivery applies ${filter} to the chain end`, async () => {
  const f = fixture();
  try {
    f.seed(1); f.seed(2);
    f.db.exec("UPDATE events_hot SET entity_name = 'original'");
    await f.tool('edit', { event_id: 2, patch: { supersedes: 1 } });
    if (filter === 'entity') f.db.exec("UPDATE events_hot SET entity_name = 'other' WHERE id = 2");
    if (filter === 'resolved') f.db.exec("UPDATE events_hot SET resolved_at = datetime('now') WHERE id = 2");
    if (filter === 'kind') f.db.exec("UPDATE events_hot SET kind = 'surface' WHERE id = 2");
    const args = filter === 'entity' ? { entity: 'original' } : filter === 'resolved' ? { resolved: false } : { kind: 'observation' };
    expect(data(await f.tool('find', { query: 'private needle', mode: 'keyword', ...args })).events).toEqual([]);
    if (filter === 'entity') expect((await (await f.request('/lookup?name=original')).json() as any).recent).toEqual([]);
  } finally { f.db.close(); }
});

test('invalid supersession rolls back insertion and empty supersedes values are accepted', async () => {
  const f = fixture();
  try {
    f.seed(1);
    f.db.exec("CREATE TRIGGER reject_link BEFORE UPDATE OF superseded_by ON events_hot BEGIN SELECT RAISE(ABORT, 'link rejected'); END");
    const before = f.db.query('SELECT COUNT(*) AS n FROM events_hot').get();
    const result = await f.rpc('write', { kind: 'observation', content: 'must roll back', supersedes: 1 });
    expect(result.error).toBeDefined();
    expect(f.db.query('SELECT COUNT(*) AS n FROM events_hot').get()).toEqual(before);
    expect(row(f, 1).superseded_by).toBeNull();
    for (const supersedes of [[], null]) expect((await f.tool('write', { kind: 'observation', content: 'independent', supersedes })).isError).toBeUndefined();
  } finally { f.db.close(); }
});

test('invalid edit text rejects before supersession or durable planning', async () => {
  const f = fixture();
  try {
    f.seed(1); f.seed(2);
    expect((await f.rpc('edit', { event_id: 2, patch: { content: null, supersedes: 1 } })).error).toBeDefined();
    expect(row(f, 1).superseded_by).toBeNull();
    expect(f.db.query("SELECT name FROM sqlite_master WHERE name = 'event_deletions'").all()).toHaveLength(0);
  } finally { f.db.close(); }
});

test('a rejected replacement cannot apply supersession', async () => {
  const f = fixture();
  try {
    f.seed(1); f.seed(2);
    f.db.exec("CREATE TABLE event_deletions (id INTEGER PRIMARY KEY, tasks TEXT NOT NULL)");
    f.db.run('INSERT INTO event_deletions VALUES (2, ?)', [JSON.stringify([{ label: 'replacement 2', replacement: true, binds: ['pending body'] }])]);
    const result = await f.tool('edit', { event_id: 2, patch: { content: 'different body', supersedes: 1 } });
    expect(result.isError).toBe(true);
    expect(row(f, 1).superseded_by).toBeNull();
    expect(row(f, 2).content).not.toBe('different body');
    expect(result.content[0].text).not.toContain('delete');
  } finally { f.db.close(); }
});

test('wake tentative edges do not quote superseded text and tool output stays text plus JSON', async () => {
  const f = fixture();
  try {
    f.seed(1); f.seed(2);
    f.db.exec("UPDATE events_hot SET content = 'OBSOLETE_EDGE_SENTINEL' WHERE id = 1");
    await f.tool('edit', { event_id: 2, patch: { supersedes: 1 } });
    await f.tool('edge', { action: 'add', from_event: 1, to_event: 2, relation: 'led_to', reason: 'test connection' });
    expect((await f.tool('wake', {})).content[0].text).not.toContain('OBSOLETE_EDGE_SENTINEL');
    const health = await f.tool('health', {});
    expect(health.structuredContent).toBeUndefined();
    expect(data(health).hot_count).toBe(2);
  } finally { f.db.close(); }
});

for (const mode of ["keyword", "vector", "hybrid"]) {
  test(`${mode} follows explicit chains, deduplicates ends and can expose superseded entries`, async () => {
    const f = fixture();
    try {
      const a = data(await f.tool("write", { kind: "observation", content: "original needle", entity: "subject" })).event_id;
      const b = data(await f.tool("write", { kind: "observation", content: "first correction", entity: "subject", supersedes: a })).event_id;
      expect(row(f, a).superseded_by).toBe(b);
      expect(row(f, a).resting_since).not.toBeNull();
      expect(row(f, b).resting_since).toBeNull();
      const args = { query: "needle", mode, recency_boost: false, touch: false };
      const hits = data(await f.tool("find", args)).events;
      expect(hits.map((h: any) => h.id)).toEqual([b]);
      expect(hits[0].found_via).toContain(a);
      const lookup: any = await (await f.request("/lookup?name=subject")).json();
      expect(lookup.recent.map((h: any) => h.id)).toEqual([b]);
      // Lookup starts from live candidates, not historical predecessors.
      expect(lookup.recent[0].found_via).toEqual([]);
      const c = data(await f.tool("write", { kind: "observation", content: "final correction", entity: "subject" })).event_id;
      await f.tool("edit", { event_id: c, patch: { supersedes: [b] } });
      for (const query of ["needle", "first correction"]) {
        expect(data(await f.tool("find", { ...args, query })).events.map((h: any) => h.id)).toEqual([c]);
      }
      const explicit = data(await f.tool("find", { ...args, include_superseded: true, collapse_similar: false })).events;
      expect(explicit.find((h: any) => h.id === a).superseded_by).toBe(b);
      expect(data(await f.tool("health", {})).superseded_count).toBe(2);
    } finally { f.db.close(); }
  });
}

test("superseded observations are never touched, woken or read at night", async () => {
  const f = fixture();
  const fetcher = globalThis.fetch;
  try {
    f.seed(1); f.seed(2); f.seed(3, "surface");
    await f.tool("edit", { event_id: 2, patch: { supersedes: 1 } });
    f.db.exec(`UPDATE events_hot SET content = 'SUPERSEDED_SENTINEL' WHERE id = 1;
      UPDATE events_hot SET meta = '{"source_event_ids":[1,2]}' WHERE id = 3`);
    const before = row(f, 1);
    await f.tool("find", { query: "sentinel", mode: "vector", touch: true, include_superseded: true });
    await f.tool("engage", { surface_id: 3, meaning: "understood" });
    await post(f, "/touch", { ids: [1], source: "membrane-injected" });
    expect(row(f, 1)).toEqual(before);
    expect((await f.tool("wake", {})).content[0].text).not.toContain("SUPERSEDED_SENTINEL");
    f.env.OPENROUTER_API_KEY = "test";
    let prompt = "";
    globalThis.fetch = (async (_input, init) => { prompt = String(init?.body); return Response.json({ choices: [{ message: { content: "{}" } }] }); }) as typeof fetch;
    await runDaemon(f.env);
    expect(prompt).not.toBe("");
    expect(prompt).not.toContain("SUPERSEDED_SENTINEL");
    await runMechanicalDecay(f.env);
    expect(row(f, 1).resting_since).toBe(before.resting_since);
  } finally { globalThis.fetch = fetcher; f.db.close(); }
});

test("supersession rejects self, a three-entry cycle, unknown IDs, other kinds and canon", async () => {
  const f = fixture();
  try {
    for (const id of [1, 2, 3]) f.seed(id);
    f.seed(4, "journal"); f.seed(5);
    f.db.exec(`UPDATE events_hot SET tags = '["canon:key"]' WHERE id = 5`);
    await f.tool("edit", { event_id: 2, patch: { supersedes: 1 } });
    await f.tool("edit", { event_id: 3, patch: { supersedes: 2 } });
    for (const [successor, target, reason] of [[1, 1, "itself"], [1, 3, "cycle"], [3, 99, "unknown"], [3, 4, "observation"], [4, 3, "observations"], [3, 5, "canon"]] as const) {
      const reply = await f.rpc("edit", { event_id: successor, patch: { supersedes: target } });
      expect(reply.error.message).toContain(reason);
    }
    const count = f.db.query("SELECT COUNT(*) AS n FROM events_hot").get();
    expect((await f.rpc("write", { kind: "observation", content: "invalid", supersedes: 99 })).error.message).toContain("unknown");
    expect(f.db.query("SELECT COUNT(*) AS n FROM events_hot").get()).toEqual(count);
  } finally { f.db.close(); }
});

test("deleting a successor releases its predecessor without waking or deleting it", async () => {
  const f = fixture();
  try {
    f.seed(1); f.seed(2);
    await f.tool("edit", { event_id: 2, patch: { supersedes: [1] } });
    const resting = row(f, 1).resting_since;
    expect((await f.tool("delete", { event_id: 2 })).isError).toBeUndefined();
    expect(row(f, 1).superseded_by).toBeNull();
    expect(row(f, 1).resting_since).toBe(resting);
    await f.tool("find", { query: "private needle", mode: "vector", touch: true });
    expect(row(f, 1).resting_since).toBeNull();
  } finally { f.db.close(); }
});

test('archived observations can participate after targeted restoration', async () => {
  const f = fixture();
  try {
    f.seed(1, 'observation', true); f.seed(2, 'observation', true);
    await f.tool('edit', { event_id: 2, patch: { supersedes: 1 } });
    expect(row(f, 1).superseded_by).toBe(2);
    expect(f.db.query('SELECT * FROM events_archive').all()).toHaveLength(0);
    expect(row(f, 2).resting_since).toBeNull();
  } finally { f.db.close(); }
});

test('collide follows chains and never wakes the replaced seed', async () => {
  const f = fixture();
  try {
    f.seed(1); f.seed(2);
    await f.tool('edit', { event_id: 2, patch: { supersedes: 1 } });
    f.env.RAG_AUTH_TOKEN = 'test';
    f.env.RAG = { fetch: async () => Response.json({ results: [] }) };
    const before = row(f, 1);
    const response = data(await f.tool('collide', { seeds: ['first', 'second'] }));
    expect(response.resonances.filter((r: any) => r.type === 'hot').map((r: any) => r.event.id)).toEqual([2]);
    expect(row(f, 1)).toEqual(before);
  } finally { f.db.close(); }
});

test("recall remains chronicle search and gains no identifier retrieval", async () => {
  const f = fixture();
  try {
    expect((await f.rpc("recall", { event_id: 1 })).error.message).toContain("query required");
  } finally { f.db.close(); }
});

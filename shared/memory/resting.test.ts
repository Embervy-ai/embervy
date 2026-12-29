import { expect, test } from "bun:test";
import { fixture } from "./testing/fixture";
import worker from "./src/index";
import { ensureUsedColumns, runMechanicalDecay, runDaemon } from "./src/daemon";

import { data, row, post } from "./test-helpers";

test('resolution bookkeeping and pointer notes do not count as engagement', async () => {
  const f = fixture();
  try {
    for (const [index, note] of ['→ Surface #42 with a detailed reference', 'Bookkeeping: moved into another entry', 'done', 'A substantive resolution after considering the observation'].entries()) {
      const id = index + 1;
      f.seed(id);
      f.db.run("UPDATE events_hot SET resting_since = 'resting-marker' WHERE id = ?", [id]);
      await f.tool('resolve', { event_id: id, note });
      expect(row(f, id).resolved_at).not.toBeNull();
      expect(row(f, id).last_engaged_at === null).toBe(index < 3);
      expect(row(f, id).resting_since === null).toBe(index === 3);
    }
  } finally { f.db.close(); }
});

test("resting column upgrades an existing database without a manual migration", async () => {
  const f = fixture();
  try {
    f.db.exec("ALTER TABLE events_hot DROP COLUMN resting_since");
    await ensureUsedColumns(f.env);
    await ensureUsedColumns(f.env);
    expect(f.db.query("PRAGMA table_info(events_hot)").all().filter((c: any) => c.name === "resting_since")).toHaveLength(1);
  } finally { f.db.close(); }
});

test("old untouched observations including heavy rest; canon and recent touches remain awake", async () => {
  const f = fixture();
  try {
    for (let id = 1; id <= 11; id++) {
      f.seed(id);
      f.db.run("UPDATE events_hot SET ts = datetime('now', '-60 days') WHERE id = ?", [id]);
    }
    f.db.exec(`UPDATE events_hot SET tags = '["canon"]' WHERE id = 2;
      UPDATE events_hot SET tags = '["canon:rule"]' WHERE id = 3;
      UPDATE events_hot SET weight = 'heavy' WHERE id = 4;
      UPDATE events_hot SET last_injected_at = datetime('now', '-5 days') WHERE id = 5;
      UPDATE events_hot SET last_used_at = datetime('now', '-5 days') WHERE id = 6;
      UPDATE events_hot SET last_searched_at = datetime('now', '-5 days') WHERE id = 7;
      UPDATE events_hot SET last_engaged_at = datetime('now', '-5 days') WHERE id = 8;
      UPDATE events_hot SET ts = datetime('now', '-20 days') WHERE id = 9;
      UPDATE events_hot SET kind = 'journal' WHERE id = 10;
      UPDATE events_hot SET last_searched_at = datetime('now', '-29 days') WHERE id = 11;`);
    const content = row(f, 1).content;
    const report = await runMechanicalDecay(f.env);
    expect(report.ok).toBe(true);
    expect(report.resting).toBe(3);
    expect(row(f, 1).content).toBe(content);
    expect(row(f, 1).resting_since).not.toBeNull();
    expect(row(f, 11).resting_since).not.toBeNull();
    expect(row(f, 4).resting_since).not.toBeNull();
    for (let id = 2; id <= 10; id++) if (id !== 4) expect(row(f, id).resting_since).toBeNull();
    expect(f.db.query("SELECT * FROM events_archive").all()).toHaveLength(0);
    expect(f.objects.size).toBe(0);
    expect((await runMechanicalDecay(f.env)).resting).toBe(0);
  } finally { f.db.close(); }
});

for (const mode of ["keyword", "vector", "hybrid"]) {
  test(`${mode} find ranks relevance with only a small resting discount`, async () => {
    const f = fixture();
    try {
      for (const id of [1, 2, 3]) f.seed(id);
      f.db.exec("UPDATE events_hot SET resting_since = datetime('now'), ts = datetime('now') WHERE id IN (1, 3); UPDATE events_hot SET ts = datetime('now', '-60 days') WHERE id = 2");
      f.env.VECTORS.query = async () => ({ matches: [1, 2, 3].map(id => ({ id: `event-${id}`, score: id === 2 ? 0.6 : 0.9 })) });
      const args = { query: "private needle", mode, recency_boost: true, touch: false, include_json: true };
      expect(data(await f.tool("find", { ...args, limit: 1 })).events.map((r: any) => r.id)).toEqual([1]);
      const result = await f.tool("find", { ...args, limit: 2 });
      const hits = data(result).events;
      expect(hits.map((r: any) => r.id)).toEqual([1, 3]);
      expect(hits[0].resting_since).not.toBeNull();
      expect(hits[0].content).toBe(row(f, 1).content);
      f.env.VECTORS.query = async () => ({ matches: [1, 2, 3].map(id => ({ id: `event-${id}`, score: 0.9 })) });
      expect(data(await f.tool('find', { ...args, recency_boost: false, limit: 1 })).events[0].id).toBe(2);
      expect(result.content[0].text).toContain("[1] [resting]");
      expect(row(f, 1).last_searched_at).toBeNull();
      expect(row(f, 1).last_accessed_at).toBeNull();
      await f.tool("find", { ...args, limit: 2, touch: true });
      // A delivered hit wakes, whichever way it matched.
      expect(row(f, 1).resting_since).toBeNull();
      expect(row(f, 1).last_searched_at).not.toBeNull();
    } finally { f.db.close(); }
  });
}

for (const mode of ["vector", "hybrid"]) {
  test(`${mode} find keeps a clearly better old match ahead of a fresh weak one`, async () => {
    const f = fixture();
    try {
      f.seed(1); f.seed(2);
      f.db.exec("UPDATE events_hot SET ts = datetime('now', '-240 days') WHERE id = 1; UPDATE events_hot SET ts = datetime('now') WHERE id = 2");
      const scores = (old: number, fresh: number) => { f.env.VECTORS.query = async () => ({ matches: [{ id: "event-1", score: old }, { id: "event-2", score: fresh }] }); };
      const order = async () => data(await f.tool("find", { query: "private needle", mode, touch: false, include_json: true })).events.map((r: any) => r.id);
      scores(0.75, 0.55);
      expect(await order()).toEqual([1, 2]);
      // Between near-equal matches the newer one still comes first.
      scores(0.6, 0.58);
      expect(await order()).toEqual([2, 1]);
    } finally { f.db.close(); }
  });
}

for (const mode of ["keyword", "vector", "hybrid"]) {
  for (const tag of ["canon", "canon:fact"]) {
    test(`${mode} find preserves ${tag} relevance regardless of age`, async () => {
      const f = fixture();
      try {
        f.seed(1); f.seed(2);
        f.db.exec(`UPDATE events_hot SET entity_name = 'subject', ts = datetime('now', '-1 day');
          UPDATE events_hot SET ts = datetime('now', '-400 days') WHERE id = 1;`);
        f.env.VECTORS.query = async () => ({ matches: [
          { id: 'event-1', score: 0.9 }, { id: 'event-2', score: 0.85 },
        ] });
        for (const entity of [undefined, 'subject']) {
          for (const recency_boost of [undefined, true, 7]) {
            const args = { query: 'private needle', mode, entity, recency_boost, touch: false, include_json: true };
            f.db.run('UPDATE events_hot SET tags = ? WHERE id = 1', ['["not-canon"]']);
            const ordinary = data(await f.tool('find', args)).events;
            expect(ordinary.map((h: any) => h.id)).toEqual([2, 1]);
            f.db.run('UPDATE events_hot SET tags = ? WHERE id = 1', [JSON.stringify([tag])]);
            const canon = data(await f.tool('find', args)).events;
            expect(canon.map((h: any) => h.id)).toEqual([1, 2]);
            expect(canon[0]._final_score).toBe(mode === 'keyword' ? 0.5 : 0.9);
            expect(canon[1]._final_score).toBeCloseTo(ordinary[0]._final_score, 6);
          }
        }
        const args = { query: 'private needle', mode, recency_boost: false, touch: false, include_json: true };
        const canon = data(await f.tool('find', args)).events;
        f.db.exec('UPDATE events_hot SET tags = NULL WHERE id = 1');
        const ordinary = data(await f.tool('find', args)).events;
        for (const hit of canon) expect(hit._final_score).toBe(ordinary.find((h: any) => h.id === hit.id)._final_score);
        expect(row(f, 1).last_accessed_at).toBeNull();
      } finally { f.db.close(); }
    });
  }
}

test("keyword tags and filters preserve the better matching resting result", async () => {
  const f = fixture();
  try {
    for (const id of [1, 2, 3]) f.seed(id);
    f.db.exec(`UPDATE events_hot SET tags = '["unique-tag"]', content = 'unrelated content';
      UPDATE events_hot SET entity_name = 'target', resting_since = datetime('now') WHERE id = 1;
      UPDATE events_hot SET entity_name = 'target', ts = datetime('now', '-2000 days') WHERE id = 3;`);
    const hits = data(await f.tool("find", { query: "unique-tag", mode: "keyword", entity: "target", limit: 1, touch: false, include_json: true })).events;
    expect(hits.map((r: any) => r.id)).toEqual([1]);
  } finally { f.db.close(); }
});

for (const action of ["membrane-injected", "membrane-used", "membrane-distracting", "edit", "resolve", "engage", "collide"]) {
  test(`${action} has the specified wake behavior`, async () => {
    const f = fixture();
    try {
      f.seed(1);
      f.db.exec("UPDATE events_hot SET resting_since = datetime('now') WHERE id = 1");
      if (action.startsWith("membrane-")) expect((await post(f, "/touch", { ids: [1], source: action })).status).toBe(200);
      else if (action === "edit") await f.tool("edit", { event_id: 1, patch: { content: "updated" } });
      else if (action === "resolve") await f.tool("resolve", { event_id: 1, note: "The observation has been considered and settled." });
      else if (action === "collide") {
        f.env.RAG_AUTH_TOKEN = "test";
        f.env.RAG = { fetch: async () => Response.json({ results: [] }) };
        await f.tool("collide", { seeds: ["first", "second"] });
      }
      else {
        f.seed(2, "surface");
        f.db.exec(`UPDATE events_hot SET meta = '{"source_event_ids":[1]}', resting_since = datetime('now') WHERE id = 2`);
        await f.tool("engage", { surface_id: 2, meaning: "understood" });
        expect(row(f, 2).resting_since).toBeNull();
      }
      expect(row(f, 1).resting_since === null).toBe(action !== "membrane-distracting");
    } finally { f.db.close(); }
  });
}

test("wake and nightly unresolved reading omit resting observations while lookup retains them", async () => {
  const f = fixture();
  const original = globalThis.fetch;
  try {
    f.seed(1);
    f.seed(2);
    f.db.exec(`UPDATE events_hot SET entity_name = 'subject', ts = datetime('now', '-60 days');
      UPDATE events_hot SET content = 'RESTING_SENTINEL', resting_since = datetime('now') WHERE id = 1;
      UPDATE events_hot SET content = 'AWAKE_SENTINEL' WHERE id = 2;`);
    const wake = await f.tool("wake", {});
    expect(wake.content[0].text).not.toContain("RESTING_SENTINEL");
    expect(wake.content[0].text).toContain("AWAKE_SENTINEL");
    const lookup: any = await (await f.request("/lookup?name=subject")).json();
    expect(lookup.recent.map((r: any) => r.id)).toContain(1);
    let prompt = "";
    f.env.OPENROUTER_API_KEY = "test";
    globalThis.fetch = (async (_input, init) => {
      prompt = String(init?.body);
      return Response.json({ choices: [{ message: { content: "{}" } }] });
    }) as typeof fetch;
    await runDaemon(f.env);
    expect(prompt).not.toBe("");
    expect(prompt).not.toContain("RESTING_SENTINEL");
    expect(prompt).toContain("AWAKE_SENTINEL");
  } finally { globalThis.fetch = original; f.db.close(); }
});

test("concurrent first checks tolerate duplicate-column races", async () => {
  const f = fixture();
  try {
    for (const col of ['resting_since', 'superseded_by', 'similar_to', 'similarity_checked_at', 'used_count', 'last_used_at', 'injected_count', 'last_injected_at', 'distracting_count']) f.db.exec(`ALTER TABLE events_hot DROP COLUMN ${col}`);
    await Promise.all([ensureUsedColumns(f.env), ensureUsedColumns(f.env)]);
    const alters = f.calls.sql.filter(sql => sql.startsWith('ALTER TABLE events_hot ADD COLUMN resting_since'));
    expect(alters).toHaveLength(2);
    expect(f.db.query('PRAGMA table_info(events_hot)').all().filter((r: any) => r.name === 'superseded_by')).toHaveLength(1);
  } finally { f.db.close(); }
});

for (const column of ['last_searched_at', 'last_engaged_at', 'last_used_at', 'last_injected_at']) {
  test(`${column} protects at twenty-seven days but not twenty-nine`, async () => {
    const f = fixture();
    try {
      for (const id of [1, 2, 3]) f.seed(id);
      f.db.exec(`UPDATE events_hot SET ts = datetime('now', '-60 days');
        UPDATE events_hot SET ${column} = datetime('now', '-27 days') WHERE id = 1;
        UPDATE events_hot SET ${column} = datetime('now', '-29 days') WHERE id = 2;
        UPDATE events_hot SET ts = datetime('now', '-22 days') WHERE id = 3;`);
      await runMechanicalDecay(f.env);
      expect(row(f, 1).resting_since).toBeNull();
      expect(row(f, 2).resting_since).not.toBeNull();
      expect(row(f, 3).resting_since).not.toBeNull();
    } finally { f.db.close(); }
  });
}

for (const action of ['edit', 'resolve', 'search', 'injection']) {
  test(`${action} wakes a heavy observation and protects it on the next night`, async () => {
    const f = fixture();
    try {
      f.seed(1);
      f.db.exec(`UPDATE events_hot SET weight = 'heavy', ts = datetime('now', '-60 days')`);
      await runMechanicalDecay(f.env);
      expect(row(f, 1).resting_since).not.toBeNull();
      if (action === 'edit') await f.tool('edit', { event_id: 1, patch: { weight: 'heavy' } });
      if (action === 'resolve') await f.tool('resolve', { event_id: 1, note: 'The observation has been considered and settled.' });
      if (action === 'search') await f.tool('find', { query: 'private needle', mode: 'vector' });
      if (action === 'injection') await post(f, '/touch', { ids: [1], source: 'membrane-injected' });
      expect(row(f, 1).resting_since).toBeNull();
      await runMechanicalDecay(f.env);
      expect(row(f, 1).resting_since).toBeNull();
      if (['edit', 'resolve'].includes(action)) expect(row(f, 1).last_engaged_at).not.toBeNull();
    } finally { f.db.close(); }
  });
}

test('todo update repairs an old schema before editing', async () => {
  const f = fixture();
  try {
    f.seed(1, 'todo');
    f.db.exec('ALTER TABLE events_hot DROP COLUMN resting_since');
    expect((await f.tool('todo', { action: 'update', todo_id: 1, new_content: 'updated task' })).isError).toBeUndefined();
    expect(row(f, 1).content).toBe('updated task');
  } finally { f.db.close(); }
});

test('health survives optional state read failures', async () => {
  const f = fixture();
  try {
    const prepare = f.env.DB.prepare;
    f.env.DB.prepare = (sql: string) => {
      const stmt = prepare(sql);
      if (sql.includes('AS awake_count')) stmt.first = async () => { throw new Error('optional query unavailable'); };
      return stmt;
    };
    const health = await f.tool('health', {});
    expect(data(health)).toMatchObject({ hot_count: 0, unresolved_observations: 0, unresolved_awake: null });
    expect(health.content[0].text).toContain('Unresolved observations: 0 (unknown awake)');
  } finally { f.db.close(); }
});

test('hybrid does not scan keywords when semantic results fill the request; kind lists are bounded', async () => {
  const f = fixture();
  try {
    f.seed(1);
    await f.tool('find', { query: 'private', limit: 1, touch: false });
    expect(f.calls.sql.some(sql => sql.includes('content LIKE'))).toBe(false);
    expect((await f.rpc('find', { query: 'private', kind: Array(101).fill('observation') })).error.message).toContain('50 kinds');
  } finally { f.db.close(); }
});

test('canon waking updates only genuinely resting rows', async () => {
  const f = fixture();
  try {
    f.seed(1); f.seed(2);
    f.db.exec(`UPDATE events_hot SET tags = '["canon"]'; UPDATE events_hot SET resting_since = datetime('now') WHERE id = 2;
      CREATE TABLE wake_changes (id INTEGER);
      CREATE TRIGGER count_wake AFTER UPDATE OF resting_since ON events_hot BEGIN INSERT INTO wake_changes VALUES (NEW.id); END;`);
    await runMechanicalDecay(f.env);
    await runMechanicalDecay(f.env);
    expect(f.db.query('SELECT id FROM wake_changes').all()).toEqual([{ id: 2 }]);
  } finally { f.db.close(); }
});

test('health retains the unresolved total and separately reports awake unresolved observations', async () => {
  const f = fixture();
  try {
    for (let id = 1; id <= 105; id++) f.db.run(`INSERT INTO events_hot
      (id, kind, content, weight, resting_since) VALUES (?, 'observation', 'fact', ?, ?)`,
      [id, id % 2 ? 'medium' : 'heavy', id <= 14 ? null : '2020-01-01 00:00:00']);
    f.db.exec(`UPDATE events_hot SET resting_since = NULL, superseded_by = 1 WHERE id = 15;
      INSERT INTO events_hot (id, kind, content, weight) VALUES (106, 'observation', 'light fact', 'light'), (107, 'surface', 'surface', 'medium');
      INSERT INTO events_hot (id, kind, content, weight, resolved_at) VALUES (108, 'observation', 'settled', 'heavy', datetime('now'));`);
    const result = await f.tool('health', {});
    // The superseded entry 15 is no longer an open fact and counts nowhere.
    expect(data(result)).toMatchObject({ unresolved_observations: 104, unresolved_awake: 14 });
    expect(result.content[0].text).toContain('Unresolved observations: 104 (14 awake)');
    f.db.exec('DELETE FROM events_hot');
    expect(data(await f.tool('health', {}))).toMatchObject({ unresolved_observations: 0, unresolved_awake: 0 });
  } finally { f.db.close(); }
});

test("authenticated health exposes awake, resting, pending and protected counts", async () => {
  const f = fixture();
  try {
    f.seed(1); f.seed(2); f.seed(3, "observation", true);
    f.db.exec(`UPDATE events_hot SET resting_since = datetime('now'), tags = '["canon"]' WHERE id = 2;
      UPDATE events_archive SET tags = '["canon:key"]' WHERE id = 3;`);
    expect(data(await f.tool("health", {}))).toMatchObject({ awake_count: 1, resting_count: 1,
      restore_pending_count: 1, canon_resting_count: 1, canon_archive_count: 1 });
  } finally { f.db.close(); }
});

test("wake counts the same unresolved observations it lists, and health names the same awake number", async () => {
  const f = fixture();
  try {
    for (const id of [1, 2, 3, 4]) f.seed(id);
    f.db.exec(`UPDATE events_hot SET weight = 'medium' WHERE id IN (1, 2);
      UPDATE events_hot SET weight = 'light' WHERE id = 3;
      UPDATE events_hot SET weight = 'heavy', resting_since = datetime('now') WHERE id = 4;`);
    const wake = await f.tool("wake", {});
    expect(wake.content[0].text).toContain("Unresolved Observations — 2 total, 2 shown");
    const health = await f.tool("health", {});
    expect(health.content[0].text).toContain("Unresolved observations: 3 (2 awake)");
  } finally { f.db.close(); }
});

for (const stored of ['canon', '"canon"', '"[\\"canon\\"]"', '["CANON"]', '["Canon:Key"]', 'canon:key']) test(`canon stored as ${stored} never rests, and the night rewrites it as a plain list`, async () => {
  const f = fixture(); try {
    await ensureUsedColumns(f.env);
    f.db.run("INSERT INTO events_hot (id, ts, kind, content, tags) VALUES (1, datetime('now', '-90 days'), 'observation', 'old fact', ?)", [stored]);
    f.db.run("INSERT INTO events_hot (id, ts, kind, content, tags) VALUES (2, datetime('now', '-90 days'), 'observation', 'old note', 'harbour')");
    await runMechanicalDecay(f.env);
    const fact = f.db.query("SELECT tags, resting_since FROM events_hot WHERE id = 1").get() as any;
    expect(fact.resting_since).toBeNull();
    expect(Array.isArray(JSON.parse(fact.tags))).toBe(true);
    const note = f.db.query("SELECT tags, resting_since FROM events_hot WHERE id = 2").get() as any;
    expect(note.resting_since).not.toBeNull();
    expect(JSON.parse(note.tags)).toEqual(["harbour"]);
  } finally { f.db.close(); }
});

test("tags stored as an object keep their values through the nightly rewrite, and canon among them never rests", async () => {
  const f = fixture(); try {
    await ensureUsedColumns(f.env);
    f.db.run("INSERT INTO events_hot (id, ts, kind, content, tags) VALUES (1, datetime('now', '-90 days'), 'observation', 'old fact', '{\"k\":\"canon:pet\"}')");
    await runMechanicalDecay(f.env);
    const fact = f.db.query("SELECT tags, resting_since FROM events_hot WHERE id = 1").get() as any;
    expect(JSON.parse(fact.tags)).toEqual(["canon:pet"]);
    expect(fact.resting_since).toBeNull();
  } finally { f.db.close(); }
});

test("a canon entry that an earlier night merged stands on its own again; plain merges stay", async () => {
  const f = fixture();
  try {
    for (const id of [1, 2, 3]) f.seed(id);
    f.db.exec(`UPDATE events_hot SET tags = '["family","canon:birthday"]', resolved_at = datetime('now'), resolution_note = 'merged into event 3: same fact', meta = '{"consolidated_into":3,"consolidation_reason":"same fact"}' WHERE id = 1;
      UPDATE events_hot SET resolved_at = datetime('now'), resolution_note = 'merged into event 3: same fact', meta = '{"consolidated_into":3}' WHERE id = 2;`);
    await runMechanicalDecay(f.env);
    expect(row(f, 1).resolved_at).toBeNull();
    expect(row(f, 1).meta ?? "").not.toContain("consolidated_into");
    expect(row(f, 1).tags).toContain("canon:birthday");
    expect(row(f, 2).resolved_at).not.toBeNull();
    expect(row(f, 2).meta).toContain('"consolidated_into":3');
  } finally { f.db.close(); }
});

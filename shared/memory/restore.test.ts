import { expect, test } from "bun:test";
import { fixture } from "./testing/fixture";
import { row as hot, data, post } from "./test-helpers";
import worker, { eventVectorIds } from "./src/index";
import { RESTORE_MAX_ENTRIES, restoreArchive, runMechanicalDecay, cancelArchiveAttempts, budgetedEnv, InvocationBudget, runDaemon } from "./src/daemon";

test('scheduled phases share prior subrequests and stop independently at the invocation budget', async () => {
  const f = fixture();
  const log = console.log, error = console.error, fetch = globalThis.fetch;
  const messages: string[] = [];
  let modelCalls = 0, serviceCalls = 0;
  for (const service of [f.env.AI, f.env.ARCHIVE, f.env.VECTORS]) {
    for (const key of Object.keys(service)) {
      const call = service[key];
      service[key] = (...args: any[]) => { serviceCalls++; return call(...args); };
    }
  }
  f.env.OPENROUTER_API_KEY = 'offline';
  globalThis.fetch = (async () => { modelCalls++; return Response.json({ choices: [{ message: { content: '{}' } }] }); }) as typeof fetch;
  try {
    const deferred = budgetedEnv(f.env, new InvocationBudget(90));
    const result = await restoreArchive(deferred);
    const budget = new InvocationBudget(300);
    const env = budgetedEnv(f.env, budget);
    for (let i = 0; i < 50; i++) await env.DB.prepare('SELECT 1').first();
    expect(result.stopped_reason).toContain('budget');
    expect(result.restored).toBe(0);
    expect(result.checked_ids).toEqual([]);
    f.seed(1);
    f.db.exec(`UPDATE events_hot SET content = 'short retry body', ts = datetime('now', '-2 hours'), meta = '{"embedding_failed":true}', embedded = 0`);
    console.log = console.error = (...args) => { messages.push(args.join(' ')); };
    await worker.scheduled({} as any, env, {} as any);
    expect(modelCalls).toBe(1);
    expect(f.db.query('SELECT ok, finished_at FROM daemon_runs').get()).toMatchObject({ ok: 1, finished_at: expect.any(String) });
    const closingWrites = f.calls.sql.filter(sql => /^\s*UPDATE\s+daemon_runs\s+SET\s+finished_at\b/i.test(sql)).length;
    // Independently count executed calls, including the daemon's model request.
    expect(budget.used).toBe(f.calls.sql.length - closingWrites + serviceCalls + modelCalls);
    expect(messages.some(m => m.includes('Mechanical decay:'))).toBe(true);
    expect(messages.findIndex(m => m.includes('Embedding retry'))).toBeLessThan(messages.findIndex(m => m.includes('Similarity maintenance')));
    expect(hot(f, 1).embedded).toBe(1);
    expect(hot(f, 1).similarity_checked_at).not.toBeNull();
    while (budget.remaining) await env.DB.prepare('SELECT 1').first();
    messages.length = 0;
    await worker.scheduled({} as any, env, {} as any);
    expect(messages.some(m => m.includes('Embedding retry failed:'))).toBe(true);
    expect(messages.some(m => m.includes('Similarity maintenance stopped:'))).toBe(true);
  } finally { console.log = log; console.error = error; globalThis.fetch = fetch; f.db.close(); }
});

test('body stream failure preserves the archive row and reports failure', async () => {
  const f = fixture();
  try {
    const a = archived(f, 1);
    f.failures.add(`body:${a.path}`);
    expect(await restoreArchive(f.env)).toMatchObject({ restored: 0, failed: 1, remaining: 1 });
    expect(hot(f, 1)).toBeNull();
    expect(f.calls.r2).toBe(1);
    f.failures.clear();
    expect(await restoreArchive(f.env)).toMatchObject({ restored: 1, remaining: 0 });
    expect(hot(f, 1).content).toBe(a.value.content);
  } finally { f.db.close(); }
});

test('full D1 fallback text cannot bypass an all-missing bucket stop', async () => {
  const f = fixture();
  try {
    for (let id = 1; id <= 7; id++) archived(f, id);
    f.db.run('UPDATE events_archive SET content = ? WHERE id = 1', ['Full D1 text that is longer than the summary']);
    f.objects.clear();
    const result = await restoreArchive(f.env);
    expect(result).toMatchObject({ restored: 0, incomplete: 0, remaining: 7 });
    expect(result.stopped_reason).toContain('bucket');
    expect(hot(f, 1)).toBeNull();
    expect(await restoreArchive(f.env, undefined, true)).toMatchObject({ restored: 7, incomplete: 6 });
    expect(hot(f, 1).content).toBe('Full D1 text that is longer than the summary');
  } finally { f.db.close(); }
});

test('five missing initial objects stop restoration without consuming any rows', async () => {
  const f = fixture();
  try {
    for (let id = 1; id <= 7; id++) archived(f, id);
    f.objects.clear();
    const result = await restoreArchive(f.env);
    expect(result).toMatchObject({ restored: 0, incomplete: 0, remaining: 7 });
    expect(result.stopped_reason).toContain('bucket');
    expect(f.db.query('SELECT * FROM events_hot').all()).toHaveLength(0);
  } finally { f.db.close(); }
});

test('incomplete summaries retry retained paths but never overwrite an edit', async () => {
  const f = fixture();
  try {
    const entries = [archived(f, 1), archived(f, 2), archived(f, 3)];
    f.objects.clear();
    expect(await restoreArchive(f.env)).toMatchObject({ incomplete: 3, remaining: 0 });
    expect(data(await f.tool('health', {})).restore_incomplete_count).toBe(3);
    await f.tool('edit', { event_id: 2, patch: { content: 'edited body' } });
    await f.tool('edit', { event_id: 3, patch: { content: 'summary only' } });
    entries.forEach(a => f.objects.set(a.path, JSON.stringify(a.value)));
    expect(JSON.parse(hot(f, 3).meta).restore_edited).toBeUndefined();
    f.db.exec('UPDATE events_hot SET salience = NULL');
    expect(await restoreArchive(f.env)).toMatchObject({ repaired: 2 });
    expect(hot(f, 1).salience).toBeGreaterThan(0);
    expect(hot(f, 3).salience).toBeGreaterThan(0);
    expect(hot(f, 2).salience).toBeNull();
    expect(hot(f, 1).content).toBe(entries[0].value.content);
    expect(JSON.parse(hot(f, 1).meta).restore_incomplete).toBeUndefined();
    expect(JSON.parse(hot(f, 1).meta).embedding_failed).toBe(true);
    expect(hot(f, 2).content).toBe('edited body');
    expect(hot(f, 3).content).toBe(entries[2].value.content);
    expect(data(await f.tool('health', {})).restore_incomplete_count).toBe(1);
  } finally { f.db.close(); }
});

test('legacy incomplete rows without a summary snapshot can be repaired unless engaged', async () => {
  const f = fixture();
  try {
    const a = archived(f, 1), b = archived(f, 2);
    f.objects.clear();
    await restoreArchive(f.env);
    f.db.exec("UPDATE events_hot SET meta = json_remove(meta, '$.restore_summary'); UPDATE events_hot SET last_engaged_at = datetime('now') WHERE id = 2");
    f.objects.set(a.path, JSON.stringify(a.value)); f.objects.set(b.path, JSON.stringify(b.value));
    expect(await restoreArchive(f.env)).toMatchObject({ repaired: 1 });
    expect(hot(f, 1).content).toBe(a.value.content);
    expect(hot(f, 2).content).toBe('summary only');
  } finally { f.db.close(); }
});

test('hot duplicates can be edited and restored despite a durable replacement plan', async () => {
  const f = fixture();
  try {
    archived(f, 1); f.seed(1);
    expect((await f.tool('edit', { event_id: 1, patch: { content: 'new hot body' } })).isError).toBeUndefined();
    expect(hot(f, 1).content).toBe('new hot body');
    expect(f.db.query('SELECT * FROM events_archive').all()).toHaveLength(0);
    expect(f.db.query('SELECT * FROM event_deletions').all()).toHaveLength(0);
    archived(f, 1);
    f.db.run('INSERT INTO event_deletions VALUES (1, ?)', [JSON.stringify([{ label: 'replacement 1', replacement: true, sql: 'UPDATE events_hot SET content = ? WHERE id = ?', binds: ['old requested replacement', 1] }])]);
    expect(await restoreArchive(f.env)).toMatchObject({ skipped: 1, remaining: 0 });
    expect(hot(f, 1).content).toBe('new hot body');
    expect((await f.tool('edit', { event_id: 1, patch: { content: 'replacement after stale plan' } })).isError).toBeUndefined();
    expect(hot(f, 1).content).toBe('replacement after stale plan');
    expect(f.db.query('SELECT * FROM event_deletions').all()).toHaveLength(0);
  } finally { f.db.close(); }
});

test('duplicate cleanup preserves a replacement plan written by an in-flight edit', async () => {
  const f = fixture();
  try {
    archived(f, 1); f.seed(1);
    const prepare = f.env.DB.prepare;
    let interleaved = false;
    f.env.DB.prepare = (sql: string) => {
      const statement = prepare(sql);
      if (sql === 'INSERT INTO event_deletions (id, tasks) VALUES (?, ?)') {
        const run = statement.run;
        statement.run = async () => {
          const result = await run();
          interleaved = true;
          expect(await restoreArchive(f.env)).toMatchObject({ skipped: 1, remaining: 0 });
          expect(f.db.query('SELECT id FROM event_deletions WHERE id = 1').get()).not.toBeNull();
          return result;
        };
      }
      return statement;
    };
    expect((await f.tool('edit', { event_id: 1, patch: { content: 'in-flight replacement' } })).isError).toBeUndefined();
    expect(interleaved).toBe(true);
    expect(hot(f, 1).content).toBe('in-flight replacement');
    expect(f.db.query('SELECT * FROM event_deletions').all()).toHaveLength(0);
  } finally { f.db.close(); }
});

test('invalid object contents finish incomplete diagnostics on initial reads and retries', async () => {
  const f = fixture();
  try {
    const a = archived(f, 1), b = archived(f, 2);
    f.objects.set(a.path, 'invalid JSON');
    f.failures.add(`get:${b.path}`);
    expect(await restoreArchive(f.env)).toMatchObject({ restored: 1, incomplete: 1, failed: 1 });
    expect(data(await f.tool('health', {})).restore_retry_pending_count).toBe(0);
    f.failures.clear();
    f.objects.delete(b.path);
    await restoreArchive(f.env);
    expect(data(await f.tool('health', {})).restore_retry_pending_count).toBe(1);
    f.objects.set(b.path, 'invalid JSON');
    await restoreArchive(f.env);
    const health = data(await f.tool('health', {}));
    expect(health.restore_incomplete_count).toBe(2);
    expect(health.restore_retry_pending_count).toBe(0);
  } finally { f.db.close(); }
});

test('distributed probes do not let a missing prefix starve good objects and exclude deletion plans', async () => {
  const f = fixture();
  try {
    for (let id = 1; id <= 60; id++) archived(f, id);
    for (let id = 1; id <= 5; id++) f.objects.delete(`archive/${id}/retained-object.json`);
    f.db.exec("CREATE TABLE event_deletions (id INTEGER PRIMARY KEY, tasks TEXT NOT NULL); INSERT INTO event_deletions VALUES (60, '[]')");
    const result = await restoreArchive(f.env);
    expect(result.stopped_reason).toBeNull();
    expect(result.checked_ids).toHaveLength(20);
    expect(result.checked_ids).not.toContain(60);
    expect(result.checked_ids.at(-1)).toBe(59);
    expect(result.incomplete).toBe(5);
    expect(hot(f, 59).content).toContain('Complete archived content');
  } finally { f.db.close(); }
});

test('force bypasses an all-missing sample through the authenticated route', async () => {
  const f = fixture();
  try {
    for (let id = 1; id <= 8; id++) archived(f, id);
    f.objects.clear();
    const stopped = await restoreArchive(f.env);
    expect(stopped.checked_ids).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(stopped.stopped_reason).toContain('1, 2, 3');
    const result: any = await (await post(f, '/daemon/restore?force=1', {})).json();
    expect(result).toMatchObject({ restored: 8, incomplete: 8, remaining: 0, stopped_reason: null });
  } finally { f.db.close(); }
});

test('incomplete retries rotate past missing rows and exclude edited summaries', async () => {
  const f = fixture();
  try {
    const entries = Array.from({ length: 22 }, (_, i) => archived(f, i + 1));
    f.objects.clear();
    await restoreArchive(f.env, undefined, true);
    for (let id = 1; id <= 10; id++) await f.tool('edit', { event_id: id, patch: { content: 'edited summary' } });
    const last = entries[21];
    f.objects.set(last.path, JSON.stringify(last.value));
    expect((await restoreArchive(f.env)).repaired).toBe(0);
    expect((await restoreArchive(f.env)).repaired).toBe(1);
    expect(hot(f, 22).content).toBe(last.value.content);
    expect(hot(f, 1).content).toBe('edited summary');
    expect(JSON.parse(hot(f, 1).meta).restore_attempted_at).toBeUndefined();
    expect(data(await f.tool('health', {})).restore_retry_pending_count).toBe(0);
  } finally { f.db.close(); }
});

test('a missing object falls back to full D1 text rather than its summary', async () => {
  const f = fixture();
  try {
    const entry = archived(f, 1);
    f.objects.clear();
    f.db.run('UPDATE events_archive SET content = ? WHERE id = 1', [entry.value.content]);
    expect(await restoreArchive(f.env)).toMatchObject({ restored: 1, incomplete: 0 });
    expect(hot(f, 1).content).toBe(entry.value.content);
    expect(JSON.parse(hot(f, 1).meta).restore_incomplete).toBeUndefined();
  } finally { f.db.close(); }
});

for (const stage of ['preparation', 'transaction', 'vectors']) {
  test(`consolidation budget exhaustion during ${stage} retains the daemon failure reason`, async () => {
    const f = fixture(), original = globalThis.fetch;
    try {
      f.seed(1); f.seed(2);
      f.db.exec("UPDATE events_hot SET embedded = 1; INSERT INTO consolidation_proposals (duplicate_ids, keep_id, reason) VALUES ('[1]', 2, 'duplicate')");
      f.env.OPENROUTER_API_KEY = 'offline';
      const budget = new InvocationBudget(300);
      const prepare = f.env.DB.prepare;
      let exhausted = false;
      const exhaust = () => { exhausted = true; budget.take(budget.remaining); };
      f.env.DB.prepare = (sql: string) => {
        if (stage === 'preparation' && sql === 'SELECT tasks FROM event_deletions WHERE id = ?') exhaust();
        if (stage === 'transaction' && sql.startsWith('UPDATE events_hot SET meta = ?, resolved_at')) exhaust();
        return prepare(sql);
      };
      const remove = f.env.VECTORS.deleteByIds;
      f.env.VECTORS.deleteByIds = async (ids: string[]) => {
        if (stage === 'vectors') { exhaust(); budget.take(); }
        return remove(ids);
      };
      globalThis.fetch = (async () => Response.json({ choices: [{ message: { content: JSON.stringify({
        consolidations: [{ duplicate_event_ids: [1, 2], keep_id: 2, reason: 'duplicate' }],
      }) } }] })) as typeof fetch;
      expect(await runDaemon(budgetedEnv(f.env, budget), async () => {})).toMatchObject({ ok: false, reason: 'budget_exhausted' });
      expect(exhausted).toBe(true);
      expect(f.db.query('SELECT ok, finished_at, error_message FROM daemon_runs').get()).toMatchObject({ ok: 3, finished_at: expect.any(String), error_message: 'budget_exhausted' });
    } finally { globalThis.fetch = original; f.db.close(); }
  });
}

test('budget exhaustion after a model call closes the daemon run with its real cause', async () => {
  const f = fixture(), original = globalThis.fetch;
  try {
    const budget = new InvocationBudget(100);
    f.env.OPENROUTER_API_KEY = 'offline';
    const env = budgetedEnv(f.env, budget);
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      budget.take(budget.remaining);
      return Response.json({ choices: [{ message: { content: '{}' } }] });
    }) as typeof fetch;
    expect(await runDaemon(env)).toMatchObject({ ok: false, reason: 'budget_exhausted' });
    expect(calls).toBe(1);
    expect(f.db.query('SELECT ok, finished_at, error_message FROM daemon_runs').get()).toMatchObject({ ok: 3, finished_at: expect.any(String), error_message: 'budget_exhausted' });
    expect(data(await f.tool('health', {})).warnings).toContain('last daemon run failed: budget_exhausted');
    globalThis.fetch = (async () => Response.json({ choices: [{ message: { content: '{}' } }] })) as typeof fetch;
    expect((await runDaemon(f.env)).ok).toBe(true);
  } finally { globalThis.fetch = original; f.db.close(); }
});

test('optional incomplete count failures do not disable health', async () => {
  const f = fixture();
  try {
    const prepare = f.env.DB.prepare;
    f.env.DB.prepare = (sql: string) => {
      if (sql.includes('COUNT(*)') && sql.includes('restore_incomplete')) throw new Error('Optional query unavailable');
      return prepare(sql);
    };
    const health = data(await f.tool('health', {}));
    expect(health.hot_count).toBe(0);
    expect(health.restore_incomplete_count).toBeNull();
  } finally { f.db.close(); }
});

function archived(f: ReturnType<typeof fixture>, id: number, patch: any = {}) {
  const value = { kind: "observation", content: "Complete archived content ".repeat(50), entity_name: "subject", entity_type: "person",
    emotion: "calm", weight: "medium", source: "conversation", certainty: "known", tags: '["topic"]',
    resolved_at: "2020-01-02 00:00:00", resolution_note: "settled", mood_at_write: "quiet", meta: '{"preserved":"value"}', ...patch };
  const path = `archive/${id}/retained-object.json`;
  f.db.run(`INSERT INTO events_archive (id, ts, kind, summary, r2_path, archived_at, entity_type)
    VALUES (?, '2020-01-01 00:00:00', 'observation', 'summary only', ?, '2020-03-01 00:00:00', 'fallback type')`, [id, path]);
  f.objects.set(path, JSON.stringify(value));
  return { value, path };
}

test('restore computes salience only for changed rows using the nightly formula and shared budget', async () => {
  const f = fixture();
  try {
    archived(f, 1);
    archived(f, 2, { tags: '["canon:fact"]', weight: 'heavy', certainty: 'believed' });
    f.seed(3);
    f.db.exec('UPDATE events_hot SET salience = 123, access_count = 8, used_count = 4 WHERE id = 3');
    const budget = new InvocationBudget();
    const sqlBefore = f.calls.sql.length;
    expect(await restoreArchive(budgetedEnv(f.env, budget))).toMatchObject({ restored: 2, failed: 0 });
    expect(budget.used).toBe(f.calls.sql.length - sqlBefore + f.calls.r2 + f.calls.getByIds);
    expect(f.calls.sql.filter(sql => sql.startsWith('UPDATE events_hot SET salience ='))).toHaveLength(1);
    expect(hot(f, 3)).toMatchObject({ salience: 123, access_count: 8, used_count: 4 });
    const salience = [hot(f, 1).salience, hot(f, 2).salience];
    for (const value of salience) expect(value).toBeGreaterThan(0);
    await runMechanicalDecay(f.env);
    for (const id of [1, 2]) expect(hot(f, id).salience).toBeCloseTo(salience[id - 1], 6);
    const updates = f.calls.sql.filter(sql => sql.startsWith('UPDATE events_hot SET salience =')).length;
    expect(await restoreArchive(f.env)).toMatchObject({ restored: 0, repaired: 0 });
    expect(f.calls.sql.filter(sql => sql.startsWith('UPDATE events_hot SET salience ='))).toHaveLength(updates);
  } finally { f.db.close(); }
});

for (const failure of ['database', 'budget']) {
  test(`salience ${failure} failure does not fail restoration`, async () => {
    const f = fixture();
    const originalError = console.error;
    const messages: string[] = [];
    try {
      archived(f, 1);
      const budget = new InvocationBudget();
      const prepare = f.env.DB.prepare;
      let attempted = false;
      f.env.DB.prepare = (sql: string) => {
        if (sql.startsWith('UPDATE events_hot SET salience =')) {
          attempted = true;
          if (failure === 'budget') budget.take(budget.remaining);
          else f.failures.add(sql);
        }
        return prepare(sql);
      };
      console.error = (...args) => { messages.push(args.join(' ')); };
      expect(await restoreArchive(budgetedEnv(f.env, budget))).toMatchObject({ restored: 1, failed: 0, remaining: 0 });
      expect(attempted).toBe(true);
      expect(hot(f, 1).content).toContain('Complete archived content');
      expect(hot(f, 1).salience).toBeNull();
      expect(messages.some(message => message.includes('salience update failed'))).toBe(true);
      if (failure === 'budget') expect(budget.remaining).toBe(0);
    } finally { console.error = originalError; f.db.close(); }
  });
}

test("restore preserves full fields and only canon returns awake", async () => {
  const f = fixture();
  try {
    const a = archived(f, 1);
    archived(f, 2, { content: "Short content", tags: '["canon"]' });
    archived(f, 3, { tags: '["canon:rule"]' });
    archived(f, 4, { weight: "heavy" });
    eventVectorIds(1, a.value.content, a.value.entity_name).slice(1).forEach(id => f.vectors.add(id));
    f.vectors.add("event-2");
    expect(await restoreArchive(f.env)).toMatchObject({ restored: 4, skipped: 0, failed: 0, incomplete: 0, remaining: 0 });
    expect(hot(f, 1)).toMatchObject({ ...a.value, id: 1, ts: "2020-01-01 00:00:00", resting_since: "2020-03-01 00:00:00",
      embedded: 1, decay_weight: 1, salience: expect.any(Number), access_count: 0, used_count: 0, injected_count: 0, distracting_count: 0,
      last_accessed_at: null, last_searched_at: null, last_engaged_at: null, last_used_at: null, last_injected_at: null,
      access_boost_until: null, migration_origin: null, migrated_at: null });
    for (const id of [2, 3]) expect(hot(f, id).resting_since).toBeNull();
    expect(hot(f, 4).resting_since).not.toBeNull();
    const before = f.db.query("SELECT * FROM events_hot ORDER BY id").all();
    expect(await restoreArchive(f.env)).toMatchObject({ restored: 0, remaining: 0 });
    expect(f.db.query("SELECT * FROM events_hot ORDER BY id").all()).toEqual(before);
    expect((await f.tool("delete", { event_id: 1 })).isError).toBeUndefined();
    expect(f.objects.has(a.path)).toBe(false);
    expect(f.db.query("SELECT * FROM restored_archive_objects WHERE event_id = 1").all()).toHaveLength(0);
  } finally { f.db.close(); }
});

for (const missing of ["absent", "invalid json", "missing content"]) {
  test(`restore uses a marked summary only for ${missing}`, async () => {
    const f = fixture();
    try {
      const a = archived(f, 1);
      if (missing === "absent") f.objects.delete(a.path);
      else f.objects.set(a.path, missing === "invalid json" ? "not json" : '{"emotion":"preserved despite missing content"}');
      f.db.exec(`UPDATE events_archive SET meta = '{"kept":true}', tags = '["canon"]' WHERE id = 1`);
      expect(await restoreArchive(f.env)).toMatchObject({ restored: 1, incomplete: 1, failed: 0, remaining: 0 });
      expect(hot(f, 1)).toMatchObject({ content: "summary only", entity_type: "fallback type", resting_since: null });
      expect(JSON.parse(hot(f, 1).meta)).toMatchObject({ kept: true, restore_incomplete: true });
      if (missing === "missing content") expect(hot(f, 1).emotion).toBe("preserved despite missing content");
      await f.tool("delete", { event_id: 1 });
      expect(f.objects.size).toBe(0);
    } finally { f.db.close(); }
  });
}

test("transport failures remain archived for a later retry and do not starve other rows", async () => {
  const f = fixture();
  try {
    for (let id = 1; id <= 11; id++) {
      const a = archived(f, id);
      if (id <= 10) f.failures.add(`get:${a.path}`);
    }
    expect(await restoreArchive(f.env)).toMatchObject({ failed: 10, restored: 1, remaining: 10 });
    expect(hot(f, 1)).toBeNull();
    expect(hot(f, 11).content).toContain("Complete archived content");
    f.failures.clear();
    expect(await restoreArchive(f.env)).toMatchObject({ restored: 10, remaining: 0 });
  } finally { f.db.close(); }
});

test("legacy D1 bodies survive search and restore on an old schema", async () => {
  const f = fixture();
  try {
    for (const col of ["resting_since", "superseded_by", "similar_to", "similarity_checked_at"]) f.db.exec(`ALTER TABLE events_hot DROP COLUMN ${col}`);
    f.db.exec(`INSERT INTO events_archive (id, ts, kind, content, archived_at) VALUES (1, datetime('now'), 'observation', 'legacy full body', NULL)`);
    const hits = data(await f.tool("find", { query: "legacy", mode: "keyword", include_archive: true, touch: false }));
    expect(hits.archive_hits[0].content).toBe("legacy full body");
    expect(hits.archive_hits[0].content_truncated).toBeUndefined();
    expect(await restoreArchive(f.env)).toMatchObject({ restored: 1, incomplete: 0 });
    expect(hot(f, 1).content).toBe("legacy full body");
    expect(hot(f, 1).resting_since).not.toBeNull();
    expect(JSON.parse(hot(f, 1).meta).restore_incomplete).toBeUndefined();
  } finally { f.db.close(); }
});

test("restore insertion and cleanup roll back together; edit never leaves a replacement lock", async () => {
  const f = fixture();
  try {
    const a = archived(f, 1);
    const batch = f.env.DB.batch;
    f.env.DB.batch = async (statements: any[]) => {
      f.db.exec("BEGIN");
      try { await statements[0].run(); throw new Error("Interrupted between restore steps"); }
      finally { f.db.exec("ROLLBACK"); }
    };
    expect(await restoreArchive(f.env)).toMatchObject({ failed: 1, remaining: 1 });
    expect(hot(f, 1)).toBeNull();
    f.env.DB.batch = batch;
    // Reach replacement cleanup with both copies present, not the archived-only early return.
    f.seed(1);
    expect((await f.tool("edit", { event_id: 1, patch: { content: "new body" } })).isError).toBeUndefined();
    expect(f.db.query("SELECT * FROM event_deletions").all()).toHaveLength(0);
    expect(f.db.query("SELECT * FROM events_archive").all()).toHaveLength(0);
    expect(await restoreArchive(f.env)).toMatchObject({ restored: 0, remaining: 0 });
    expect((await f.tool("edit", { event_id: 1, patch: { content: "new body" } })).isError).toBeUndefined();
    expect(hot(f, 1).content).toBe("new body");
    expect(f.objects.has(a.path)).toBe(true);
  } finally { f.db.close(); }
});

test("existing hot rows win and retained objects survive cancelled archive attempts", async () => {
  const f = fixture();
  try {
    f.seed(1);
    const before = hot(f, 1);
    const a = archived(f, 1);
    expect(await restoreArchive(f.env)).toMatchObject({ skipped: 1, remaining: 0 });
    expect(hot(f, 1)).toEqual(before);
    f.db.run("INSERT INTO event_deletions VALUES (-1, ?)", [JSON.stringify([{ label: "archive attempt", eventId: 1, key: a.path, finished: true }])]);
    await cancelArchiveAttempts(f.env);
    expect(f.objects.has(a.path)).toBe(true);
    await f.tool("delete", { event_id: 1 });
    expect(f.objects.size).toBe(0);
  } finally { f.db.close(); }
});

test("legacy base vectors work and missing vectors enter the existing retry path", async () => {
  const f = fixture();
  try {
    archived(f, 1); archived(f, 2);
    f.vectors.add("event-1");
    await restoreArchive(f.env);
    expect(hot(f, 1).embedded).toBe(1);
    expect(hot(f, 2).embedded).toBe(0);
    expect(JSON.parse(hot(f, 2).meta).embedding_failed).toBe(true);
    await post(f, "/daemon/retry-embeddings", {});
    expect(hot(f, 2).embedded).toBe(1);
    expect(JSON.parse(hot(f, 2).meta).embedding_failed).toBeUndefined();
    expect(f.vectors.has("event-2-0")).toBe(true);
  } finally { f.db.close(); }
});

test("a pending delete fences insertion even while the archive row still exists", async () => {
  const f = fixture();
  try {
    archived(f, 1);
    const get = f.env.ARCHIVE.get;
    let deleted = false;
    f.env.ARCHIVE.get = async (path: string) => {
      const object = await get(path);
      if (!deleted) {
        expect(f.calls.sql.some(sql => sql.includes('AS restore_hot_exists'))).toBe(true);
        deleted = true;
        const batch = f.env.DB.batch;
        f.env.DB.batch = async () => { throw new Error('Deletion transaction unavailable'); };
        try { expect((await f.tool("delete", { event_id: 1 })).isError).toBe(true); }
        finally { f.env.DB.batch = batch; }
        expect(f.db.query('SELECT id FROM events_archive WHERE id = 1').get()).not.toBeNull();
        expect(f.db.query('SELECT id FROM event_deletions WHERE id = 1').get()).not.toBeNull();
      }
      return object;
    };
    expect(await restoreArchive(f.env, undefined, true)).toMatchObject({ restored: 0, remaining: 1 });
    expect(deleted).toBe(true);
    expect(hot(f, 1)).toBeNull();
  } finally { f.db.close(); }
});

test("restore prioritizes canon and bounds multi-batch work without pending deletion starvation", async () => {
  const f = fixture();
  try {
    for (let id = 1; id <= RESTORE_MAX_ENTRIES + 11; id++) archived(f, id);
    f.db.exec(`CREATE TABLE event_deletions (id INTEGER PRIMARY KEY, tasks TEXT NOT NULL)`);
    for (let id = 1; id <= 10; id++) f.db.run("INSERT INTO event_deletions VALUES (?, '[]')", [id]);
    f.db.run("UPDATE events_archive SET tags = '[\"canon:key\"]' WHERE id = ?", [RESTORE_MAX_ENTRIES + 11]);
    f.objects.set(`archive/${RESTORE_MAX_ENTRIES + 11}/retained-object.json`, JSON.stringify({ content: "canon body", tags: '["canon:key"]' }));
    expect((await worker.fetch(new Request("https://memory.example/daemon/restore", { method: "POST" }), f.env)).status).toBe(401);
    const result = await (await post(f, "/daemon/restore", {})).json() as any;
    expect(result.restored).toBeGreaterThan(10);
    expect(result.restored).toBeLessThanOrEqual(RESTORE_MAX_ENTRIES);
    expect(hot(f, RESTORE_MAX_ENTRIES + 11).resting_since).toBeNull();
    expect(hot(f, RESTORE_MAX_ENTRIES + 11).salience).toBeGreaterThan(0);
    expect(f.db.query('SELECT COUNT(*) AS n FROM events_hot WHERE salience IS NULL').get()).toEqual({ n: 0 });
    expect((await runMechanicalDecay(f.env)).restore?.remaining).toBe(10);
  } finally { f.db.close(); }
});

test("invalid required payload fields fail explicitly rather than being ignored", async () => {
  const f = fixture();
  try {
    archived(f, 1, { kind: null });
    const result = await restoreArchive(f.env);
    expect(result).toMatchObject({ failed: 1, skipped: 0, remaining: 1 });
    expect(result.errors[0].reason).toContain("NOT NULL");
  } finally { f.db.close(); }
});

test("archive search bounds object reads and marks summaries as truncated", async () => {
  const f = fixture();
  try {
    for (let id = 1; id <= 8; id++) archived(f, id);
    const result = data(await f.tool("find", { query: "summary", mode: "keyword", include_archive: true, touch: false }));
    expect(f.calls.r2).toBe(5);
    expect(result.archive_hits.filter((r: any) => r.content_truncated)).toHaveLength(3);
    expect(result.archive_hits.every((r: any) => r.restore_incomplete === undefined)).toBe(true);
    expect(result.archive_hits[0].content).toContain("Complete archived content");
  } finally { f.db.close(); }
});

test('editing an incomplete restore cleans chunks beyond the legacy fallback before replacing headers', async () => {
  const f = fixture();
  try {
    const id = data(await f.tool('write', { kind: 'observation', content: 'long text '.repeat(4000) })).event_id;
    expect(f.vectors.size).toBeGreaterThan(64);
    f.db.run(`INSERT INTO events_archive (id, ts, kind, summary, r2_path) VALUES (?, datetime('now'), 'observation', 'short summary', 'missing-object')`, [id]);
    f.db.run('DELETE FROM events_hot WHERE id = ?', [id]);
    await restoreArchive(f.env);
    expect(hot(f, id).embedded).toBe(0);
    expect((await f.tool('edit', { event_id: id, patch: { content: 'edited short body' } })).isError).toBeUndefined();
    expect([...f.vectors]).toEqual([`event-${id}`]);
    await f.tool('delete', { event_id: id });
    expect(f.vectors.size).toBe(0);
  } finally { f.db.close(); }
});

test("deleting an incomplete restore removes original chunk vectors", async () => {
  const f = fixture();
  try {
    const a = archived(f, 1, { content: "long text ".repeat(1000) });
    const ids = eventVectorIds(1, a.value.content);
    ids.forEach(id => f.vectors.add(id));
    f.objects.delete(a.path);
    await restoreArchive(f.env);
    expect(JSON.parse(hot(f, 1).meta).restore_incomplete).toBe(true);
    await f.tool("delete", { event_id: 1 });
    expect(f.vectors.size).toBe(0);
  } finally { f.db.close(); }
});

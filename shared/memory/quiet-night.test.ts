import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { runDaemon, runNight } from "./src/daemon";

// Nights without anything new call no model, and nothing else about the night changes.
const originalFetch = globalThis.fetch;
const databases: Database[] = [];
const spies: { mockRestore(): void }[] = [];
afterEach(() => {
  globalThis.fetch = originalFetch;
  spies.splice(0).forEach(s => s.mockRestore());
  databases.splice(0).forEach(db => db.close());
});
const pause = async () => {};

function house() {
  const db = new Database(":memory:");
  databases.push(db);
  db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
  let fault = "", calls = 0, status = 200, answer: unknown = {};
  const env: any = { OPENROUTER_API_KEY: "test", DB: {
    prepare(sql: string) {
      let args: any[] = [];
      const check = () => { if (fault && sql.includes(fault)) throw new Error("fault"); };
      return {
        bind(...values: any[]) { args = values; return this; },
        async first() { check(); return db.query(sql).get(...args); },
        async all() { check(); return { results: db.query(sql).all(...args) }; },
        async run() { check(); const r = db.query(sql).run(...args); return { meta: { last_row_id: Number(r.lastInsertRowid) } }; },
      };
    },
    async batch(statements: any[]) { return Promise.all(statements.map(s => s.run())); },
  } };
  globalThis.fetch = (async () => {
    calls++;
    return status === 200 ? Response.json({ choices: [{ message: { content: JSON.stringify(answer) } }] }) : new Response("", { status });
  }) as unknown as typeof fetch;
  spies.push(spyOn(console, "error").mockImplementation(() => {}), spyOn(console, "log").mockImplementation(() => {}));
  return {
    db, env, calls: () => calls, fail: (sql: string) => { fault = sql; }, answer: (code: number) => { status = code; }, propose: (value: unknown) => { answer = value; },
    write: (daysAgo: number, kind = "observation") =>
      db.run(`INSERT INTO events_hot (ts, kind, content) VALUES (datetime('now', ?), ?, 'x')`, [`-${daysAgo} days`, kind]),
    // One night passes: every recorded run moves a day into the past.
    dayPasses: () => {
      db.run(`UPDATE daemon_runs SET started_at = datetime(started_at, '-1 day')`);
      db.run(`UPDATE events_hot SET ts = datetime(ts, '-1 day'), migrated_at = datetime(migrated_at, '-1 day')`);
      db.run(`UPDATE mood_state SET pending_at = datetime(pending_at, '-1 day')`);
      for (const table of ["consolidation_proposals", "resolution_proposals"]) try { db.run(`UPDATE ${table} SET proposed_at = datetime(proposed_at, '-1 day')`); } catch {}
    },
    modes: () => (db.query("SELECT mode FROM daemon_runs ORDER BY id").all() as any[]).map(r => r.mode),
  };
}

test("two nights work through what is new, then it stays quiet until the agent writes again", async () => {
  const h = house();
  h.write(1);
  for (let night = 0; night < 4; night++) { await runNight(h.env, pause, pause); h.dayPasses(); }
  expect(h.modes()).toEqual(["normal", "normal", "quiet", "quiet"]);
  expect(h.calls()).toBe(2);
  h.write(0);
  h.dayPasses();
  expect((await runNight(h.env, pause, pause)).mode).toBe("normal");
  expect(h.calls()).toBe(3);
  const quiet = h.db.query("SELECT ok, finished_at, error_message FROM daemon_runs WHERE mode = 'quiet' LIMIT 1").get() as any;
  expect(quiet).toMatchObject({ ok: 1, error_message: null });
  expect(quiet.finished_at).toBeTruthy();
});

test("quiet runs never count as having seen anything", async () => {
  const h = house();
  h.write(3);
  h.db.run(`INSERT INTO daemon_runs (mode, ok, started_at) VALUES ('quiet', 1, datetime('now', '-2 days')), ('quiet', 1, datetime('now', '-1 day'))`);
  expect((await runNight(h.env, pause, pause)).mode).toBe("normal");
});

test("a failed night does not count, so the next one tries again", async () => {
  const h = house();
  h.write(1);
  h.answer(400);
  for (let night = 0; night < 3; night++) { expect((await runNight(h.env, pause, pause)).ok).toBe(false); h.dayPasses(); }
  expect(h.calls()).toBe(3);
  h.answer(200);
  expect((await runNight(h.env, pause, pause)).mode).toBe("normal");
});

test("journals and todos do not keep the night awake: the model never sees them", async () => {
  const h = house();
  h.write(5);
  h.db.run(`INSERT INTO daemon_runs (mode, ok, started_at) VALUES ('normal', 1, datetime('now', '-3 days')), ('normal', 1, datetime('now', '-2 days'))`);
  h.write(0, "journal"); h.write(0, "todo");
  expect((await runNight(h.env, pause, pause)).mode).toBe("quiet");
  expect(h.calls()).toBe(0);
});

test("a manual run always works, and a failing check falls back to the ordinary run", async () => {
  const h = house();
  h.db.run(`INSERT INTO daemon_runs (mode, ok, started_at) VALUES ('normal', 1, datetime('now', '-3 days')), ('normal', 1, datetime('now', '-2 days'))`);
  expect((await runDaemon(h.env, pause, pause)).mode).toBe("normal");
  h.dayPasses();
  h.fail("COALESCE(mode, '') <> 'quiet'");
  expect((await runNight(h.env, pause, pause)).mode).toBe("normal");
  expect(h.calls()).toBe(2);
});

test("health says why no model ran", async () => {
  const { default: memory } = await import("./src/index");
  const h = house();
  h.env.EMBERVY_API_KEY = "test";
  h.db.run(`INSERT INTO daemon_runs (mode, ok, started_at) VALUES ('normal', 1, datetime('now', '-3 days')), ('normal', 1, datetime('now', '-2 days'))`);
  await runNight(h.env, pause, pause);
  const response = await memory.fetch(new Request("https://memory.test/mcp", {
    method: "POST", headers: { Authorization: "Bearer test", "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "health", arguments: {} } }),
  }), h.env);
  const text = ((await response.json()) as any).result.content[0].text;
  expect(text).toContain("ok, nothing new, no model call");
  expect(JSON.parse(text.match(/```json\s*([\s\S]*?)```/)[1])).toMatchObject({ daemon_last_ok: true, daemon_last_quiet: true });
});

test("the worker's own notes are no news", async () => {
  const h = house();
  h.write(1);
  h.propose({ notes: ["one short bullet"] });
  for (let night = 0; night < 4; night++) { await runNight(h.env, pause, pause); h.dayPasses(); }
  expect(h.modes()).toEqual(["normal", "normal", "quiet", "quiet"]);
});

test("a proposal made late still gets its second night, also after a manual run and failed nights", async () => {
  const mood = { mood: { label: "calm", summary: ["a", "b"], hot_entities: [], active_surface_count: 0 } };
  const label = (h: ReturnType<typeof house>) => (h.db.query("SELECT mood_label FROM mood_state WHERE id = 1").get() as any)?.mood_label;
  const late = house();
  late.write(1);
  await runNight(late.env, pause, pause); late.dayPasses();
  late.propose(mood);
  for (let night = 0; night < 4; night++) { await runNight(late.env, pause, pause); late.dayPasses(); }
  expect(label(late)).toBe("calm");
  expect(late.modes()).toEqual(["normal", "normal", "normal", "quiet", "quiet"]);

  const h = house();
  h.write(3);
  const id = (h.db.query("SELECT id FROM events_hot").get() as any).id;
  h.propose({ resolutions_proposed: [{ event_id: id, note: "closed" }] });
  await runDaemon(h.env, pause, pause);
  await runNight(h.env, pause, pause); h.dayPasses(); // the same evening: too early to confirm
  h.answer(400);
  await runNight(h.env, pause, pause); h.dayPasses();
  await runNight(h.env, pause, pause); h.dayPasses();
  h.answer(200);
  for (let night = 0; night < 4; night++) { await runNight(h.env, pause, pause); h.dayPasses(); }
  expect((h.db.query("SELECT resolution_note FROM events_hot WHERE id = ?").get(id) as any).resolution_note).toContain("closed");
  expect(h.modes().at(-1)).toBe("quiet");
});

test("imported old entries are news, and a model that never stops proposing does not keep the house awake for ever", async () => {
  const h = house();
  h.db.run(`INSERT INTO daemon_runs (mode, ok, started_at) VALUES ('normal', 1, datetime('now', '-3 days')), ('normal', 1, datetime('now', '-2 days'))`);
  h.db.run(`INSERT INTO events_hot (ts, kind, content, migrated_at) VALUES ('2024-01-01 10:00:00', 'observation', 'old', datetime('now', '-1 hour'))`);
  let turn = 0;
  for (let night = 0; night < 20; night++) {
    h.propose({ mood: { label: ["red", "green", "blue", "grey"][turn++ % 4], summary: ["a", "b"], hot_entities: [], active_surface_count: 0 } });
    await runNight(h.env, pause, pause); h.dayPasses();
  }
  expect(h.modes().slice(2).filter((mode) => mode === "normal")).toHaveLength(14);
  expect(h.modes().at(-1)).toBe("quiet");
});

test("a date in the future does not keep the house awake", async () => {
  const h = house();
  h.db.run(`INSERT INTO events_hot (ts, kind, content, migrated_at) VALUES ('2099-01-01 10:00:00', 'observation', 'later', datetime('now', '-1 hour'))`);
  for (let night = 0; night < 4; night++) { await runNight(h.env, pause, pause); h.db.run(`UPDATE daemon_runs SET started_at = datetime(started_at, '-1 day')`); h.db.run(`UPDATE events_hot SET migrated_at = datetime(migrated_at, '-1 day')`); }
  expect(h.modes()).toEqual(["normal", "normal", "quiet", "quiet"]);
});

test("two runs on one evening are not two nights", async () => {
  const h = house();
  h.write(0.01);
  for (let run = 0; run < 2; run++) await runDaemon(h.env, pause, pause);
  h.db.run(`UPDATE daemon_runs SET started_at = datetime(date('now'), '+23 hours', '-3 days')`);
  h.db.run(`UPDATE events_hot SET ts = datetime(date('now'), '+22 hours', '-3 days')`);
  // One of them after midnight: still the same night.
  h.db.run(`UPDATE daemon_runs SET started_at = datetime(started_at, '+2 hours') WHERE id = 2`);
  await runNight(h.env, pause, pause);
  await runNight(h.env, pause, pause);
  expect(h.modes()).toEqual(["normal", "normal", "normal", "quiet"]);
});

import { describe, expect, test } from "bun:test";
import { fixture } from "./testing/fixture";
import { hiddenNoteMarks, parseTimestampMs, recencyFactor } from "./src/index";
import ragWorker from "../rag/src/index";
import { fakeEnv as fakeRagEnv, sessionFile, TOKEN as RAG_TOKEN } from "../rag/test/fake-env";

describe("recencyFactor & parseTimestampMs", () => {
  test("returns floor 0.85 for missing or unparseable timestamps and handles ISO Z, offsets, and date-only", () => {
    expect(recencyFactor(null, 21)).toBe(0.85);
    expect(recencyFactor("", 21)).toBe(0.85);
    expect(recencyFactor("not-a-date", 21)).toBe(0.85);
    expect(Number.isFinite(parseTimestampMs("2026-10-01"))).toBe(true);
    expect(Number.isFinite(parseTimestampMs("2026-10-01T12:00:00Z"))).toBe(true);
    expect(Number.isFinite(parseTimestampMs("2026-10-01T14:00:00+02:00"))).toBe(true);
    expect(parseTimestampMs("2026-10-01T12:00:00Z")).toBe(parseTimestampMs("2026-10-01T14:00:00+02:00"));
  });

  test("applies exact Math.LN2 half-life (0.925 at ageDays == halflifeDays)", () => {
    const twentyOneDaysAgo = new Date(Date.now() - 21 * 86_400_000).toISOString();
    expect(recencyFactor(twentyOneDaysAgo, 21)).toBeCloseTo(0.925, 3);
    const infinite = recencyFactor("2020-01-01 00:00:00", Infinity);
    expect(infinite).toBe(1.0);
  });
});

describe("find compact formatting, event_id loading, and inner-space boundary", () => {
  test("delivers short observations in full, truncates huge todos around query terms, and omits duplicate JSON by default", async () => {
    const f = fixture();
    try {
      const hugeTodo = ("Maintenance checklist item for server racks. ".repeat(80)) +
        "Special preference marker: preferred a $15 course for its problem sets. " +
        ("Trailing verification step and log archive note. ".repeat(80));
      const shortObs = "User explicitly preferred a $15 course over other platforms for its problem sets.";

      f.db.run(
        `INSERT INTO events_hot (id, ts, kind, entity_name, content, weight, tags) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [10, "2026-10-05 10:00:00", "todo", "Project", hugeTodo, "medium", '["checklist"]'],
      );
      f.db.run(
        `INSERT INTO events_hot (id, ts, kind, entity_name, content, weight, tags) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [11, "2026-10-06 10:00:00", "observation", "User", shortObs, "medium", '["learning"]'],
      );
      f.db.run(
        `INSERT INTO events_hot (id, ts, kind, entity_name, content, weight, tags) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [12, "2026-10-06 11:00:00", "journal", "User", "Private journal mentioning problem sets.", "heavy", "[]"],
      );
      f.db.run(
        `INSERT INTO events_hot (id, ts, kind, entity_name, content, weight, tags) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [13, "2026-10-06 12:00:00", "goal", "User", "Long-term goal mentioning problem sets.", "heavy", "[]"],
      );

      const res = await f.tool("find", { query: "problem sets course", mode: "keyword", touch: false });
      const text: string = res.content[0].text;
      expect(text).not.toContain("```json");
      expect(text).toContain(shortObs);
      expect(text).toContain("find(event_id=10)");
      expect(text).toContain("$15 course");
      expect(text.length).toBeLessThan(2000);
      // Inner space never leaks into find
      expect(text).not.toContain("Private journal");
      expect(text).not.toContain("Long-term goal");

      // On-demand full load by event_id works for normal entries and refuses inner space
      const fullTodo = await f.tool("find", { event_id: 10, touch: false });
      expect(fullTodo.content[0].text).toContain(hugeTodo);
      expect(fullTodo.content[0].text).not.toContain("```json");

      const innerBlocked = await f.tool("find", { event_ids: [11, 12, 13], touch: false });
      expect(innerBlocked.content[0].text).toContain(shortObs);
      expect(innerBlocked.content[0].text).toContain("[#12] not found");
      expect(innerBlocked.content[0].text).toContain("[#13] not found");
    } finally {
      f.db.close();
    }
  });
});

describe("find(mode='enumerate')", () => {
  test("paginates chronologically with stable keyset cursor, date bounds, LIKE escaping, and accent matching", async () => {
    const f = fixture();
    try {
      const entries = [
        [20, "2026-09-01 09:00:00", "observation", "Northwind", "Ticket 100%_alpha opened for Éclair one."],
        [21, "2026-09-15 09:00:00", "observation", "Northwind", "Ticket 100%_beta opened for éclair two."],
        [22, "2026-10-02 09:00:00", "observation", "Northwind", "Ticket 100%_gamma opened for ÉCLAIR three."],
        [23, "2026-10-20 09:00:00", "observation", "Northwind", "Unrelated note without the marker."],
        [24, "2026-10-03 09:00:00", "journal", "Northwind", "Private journal with Éclair."],
      ] as const;
      for (const [id, ts, kind, entity, content] of entries) {
        f.db.run(
          `INSERT INTO events_hot (id, ts, kind, entity_name, content, weight, tags) VALUES (?, ?, ?, ?, ?, 'medium', '[]')`,
          [id, ts, kind, entity, content],
        );
      }

      // Enumerate with accent query + cursor pagination
      const p1 = await f.tool("find", { mode: "enumerate", query: "éclair", order: "asc", limit: 2, include_json: true });
      const d1 = JSON.parse(p1.content[0].text.match(/```json\s*([\s\S]*?)```/)![1]);
      expect(d1.total).toBe(3); // excludes journal #24
      expect(d1.has_more).toBe(true);
      expect(d1.events.map((e: any) => e.id)).toEqual([20, 21]);

      const p2 = await f.tool("find", { mode: "enumerate", query: "éclair", order: "asc", limit: 2, cursor: d1.next_cursor, include_json: true });
      const d2 = JSON.parse(p2.content[0].text.match(/```json\s*([\s\S]*?)```/)![1]);
      expect(d2.has_more).toBe(false);
      expect(d2.events.map((e: any) => e.id)).toEqual([22]);

      // LIKE wildcard escaping: literal "100%_" matches only rows containing literal "100%_"
      const lit = await f.tool("find", { mode: "enumerate", query: "100%_", from: "2026-10-01", to: "2026-10-31", include_json: true });
      const dl = JSON.parse(lit.content[0].text.match(/```json\s*([\s\S]*?)```/)![1]);
      expect(dl.events.map((e: any) => e.id)).toEqual([22]);

      // Overlong term (>50 bytes) does not crash SQLite LIKE
      const longTerm = "a".repeat(80);
      const rLong = await f.tool("find", { mode: "enumerate", query: longTerm });
      expect(rLong.content[0].text).toContain("0 matches");
    } finally {
      f.db.close();
    }
  });
});

describe("recall end-to-end with Chronicle worker (enumerate + chunk_id + neighbors)", () => {
  test("enumerates sessions, fetches full chunks with neighbors, and blocks Builder_ without explicit prefix", async () => {
    const f = fixture();
    const rEnv = fakeRagEnv();
    f.env.RAG_AUTH_TOKEN = RAG_TOKEN;
    f.env.RAG = { fetch: (req: Request) => ragWorker.fetch(req, rEnv as any) };

    async function uploadSession(name: string, content: string) {
      const form = new FormData();
      form.append("file", new File([content], name, { type: "text/markdown" }));
      const res = await ragWorker.fetch(
        new Request("https://rag.internal/upload", {
          method: "POST",
          headers: { Authorization: `Bearer ${RAG_TOKEN}` },
          body: form,
        }),
        rEnv as any,
      );
      expect(res.status).toBe(200);
    }

    try {
      const multiTurn = sessionFile(
        "Session_20",
        "2026-10-04",
        { themes: "Audit, Tickets", summary: "Reviewed customer tickets." },
        [
          "**User**\n\nFirst block mentioning ticket K-101.",
          "**Agent**\n\n" + "Detailed analysis of architecture and storage layout. ".repeat(24),
          "**User**\n\nClosing note on ticket K-101 and next steps.",
        ].join("\n\n---\n\n"),
      );
      await uploadSession("Session_20_part01.md", multiTurn);
      await uploadSession("Session_20_part02.md", sessionFile("Session_20", "2026-10-04", { themes: "Tickets" }, "**User**\n\nFollow-up on K-101."));
      await uploadSession("Builder_09.md", sessionFile("Builder_09", "2026-10-04", { themes: "Build" }, "**Agent**\n\nBuilder log with K-101."));

      // Enumerate with session dedupe — compact, no JSON by default, Builder_ hidden
      const en = await f.tool("recall", { mode: "enumerate", query: "K-101", dedupe: "session", from: "2026-10-01", to: "2026-10-31" });
      expect(en.content[0].text).not.toContain("```json");
      expect(en.content[0].text).toContain("Session_20_part01.md");
      expect(en.content[0].text).not.toContain("Builder_09.md");

      // Load chunk with neighbors
      const ch = await f.tool("recall", { chunk_id: "Session_20_part01.md#1", neighbors: true });
      expect(ch.content[0].text).toContain("[Session_20_part01.md#0 (prev)");
      expect(ch.content[0].text).toContain("[Session_20_part01.md#1");
      expect(ch.content[0].text).toContain("Detailed analysis of architecture");

      // Builder_ chunk blocked without explicit filename_prefix
      const blocked = await f.rpc("recall", { chunk_id: "Builder_09.md#0" });
      expect(blocked.error.message).toContain("Builder_");
    } finally {
      f.db.close();
    }
  });
});

describe("hardening regressions (collide privacy, enumerate binds/unicode/archive, recency, recall errors/surrogates)", () => {
  test("collide never leaks journal, goal, wish, thread, or consolidated_into->journal entries", async () => {
    const f = fixture();
    try {
      f.db.run(`INSERT INTO events_hot (id, ts, kind, entity_name, content, weight, tags) VALUES
        (301, '2026-10-01 10:00:00', 'journal', 'Self', 'Secret inner journal text.', 'heavy', '[]'),
        (302, '2026-10-01 10:01:00', 'goal', 'Self', 'Private long-term goal.', 'heavy', '[]'),
        (303, '2026-10-01 10:02:00', 'wunsch', 'Self', 'Legacy wish entry.', 'heavy', '[]'),
        (304, '2026-10-01 10:03:00', 'faden', 'Self', 'Legacy thread entry.', 'heavy', '[]'),
        (305, '2026-10-01 10:04:00', 'observation', 'Self', 'Observation pointing to journal.', 'medium', '[]'),
        (306, '2026-10-01 10:05:00', 'observation', 'Self', 'Public control observation visible in collide.', 'medium', '[]')`);
      f.db.run(`UPDATE events_hot SET meta = '{"consolidated_into":301}' WHERE id = 305`);
      f.env.VECTORS.query = async () => ({
        matches: [301, 302, 303, 304, 305, 306].map((id) => ({ id: `event-${id}`, score: 0.95 })),
      });
      // Malformed Chronicle reply must not discard local hot hits either
      f.env.RAG = { fetch: async () => Response.json({ error: "failure" }) };

      const col = await f.tool("collide", { seeds: ["secret", "inner"], limit_per_seed: 10 });
      const txt: string = col.content[0].text;
      expect(txt).toContain("Public control observation visible in collide.");
      expect(txt).not.toContain("Secret inner journal");
      expect(txt).not.toContain("Private long-term goal");
      expect(txt).not.toContain("Legacy wish");
      expect(txt).not.toContain("Legacy thread");
    } finally {
      f.db.close();
    }
  });

  test("parseTimestampMs rejects impossible calendar dates (2027-02-30 -> floor 0.85)", () => {
    expect(Number.isNaN(parseTimestampMs("2027-02-30 12:00:00"))).toBe(true);
    expect(recencyFactor("2027-02-30 12:00:00", 21)).toBe(0.85);
  });

  test("date-filtered keyword search finds superseded successors and canon successors inherit no old age penalty", async () => {
    const f = fixture();
    try {
      f.db.run(`INSERT INTO events_hot (id, ts, kind, entity_name, content, weight, tags, superseded_by) VALUES
        (401, '2020-01-10 10:00:00', 'observation', 'Org', 'Old needle policy.', 'medium', '["canon:policy"]', 402),
        (402, '2026-02-15 10:00:00', 'observation', 'Org', 'Updated canonical rule.', 'heavy', '["canon:policy"]', NULL)`);

      const res = await f.tool("find", {
        query: "needle",
        mode: "keyword",
        from: "2026-02-01",
        to: "2026-02-28",
        recency_boost: true,
        touch: false,
        include_json: true,
      });
      const parsed = JSON.parse(res.content[0].text.match(/```json\s*([\s\S]*?)```/)![1]);
      expect(parsed.events.map((e: any) => e.id)).toEqual([402]);
      expect(parsed.events[0]._final_score).toBe(0.5);
    } finally {
      f.db.close();
    }
  });

  test("find(mode='enumerate') respects D1 bind ceiling, exact Unicode/long terms, normalized timestamps, and include_archive", async () => {
    const f = fixture();
    try {
      const longA = "a".repeat(44) + "CCC";
      const longB = "a".repeat(44) + "BBB";
      const longTs = "x".repeat(65);
      f.db.run(`INSERT INTO events_hot (id, ts, kind, entity_name, content, weight, tags) VALUES
        (501, '2026-01-02 20:00:00', 'observation', 'Lab', 'CaféÉclair matched here: ${longA}', 'medium', '[]'),
        (502, '2026-01-02T03:00:00Z', 'observation', 'Lab', 'Earlier UTC entry: ${longB}', 'medium', '[]'),
        (503, '', 'observation', 'Lab', 'Empty timestamp entry', 'medium', '[]'),
        (504, ?, 'observation', 'Lab', 'Overlong legacy timestamp entry', 'medium', '[]')`, [longTs]);
      f.db.run(`INSERT INTO events_archive (id, ts, kind, entity_name, summary, content, weight, tags) VALUES
        (505, '2026-01-01 12:00:00', 'observation', 'Lab', 'Archived CaféÉclair note', 'Archived CaféÉclair note', 'medium', '[]')`);

      // 12 mixed-case Unicode terms + 4 kinds must never exceed D1's 100-bind ceiling
      const twelveTerms = Array.from({ length: 12 }, (_, i) => `mÉller${i}`).join(" ");
      const rBind = await f.tool("find", { mode: "enumerate", query: twelveTerms, kind: ["observation", "todo", "entity", "relation"] });
      expect(rBind.content[0].text).toContain("0 matches");

      // Exact Unicode & long-term literal matching
      const rUni = await f.tool("find", { mode: "enumerate", query: `cafééclair ${longA}`, include_json: true });
      const dUni = JSON.parse(rUni.content[0].text.match(/```json\s*([\s\S]*?)```/)![1]);
      expect(dUni.events.map((e: any) => e.id)).toEqual([501]);

      // Chronological normalization: 03:00Z precedes 20:00:00, empty ts excluded from to-only filter, and 65-char ts cursor works
      const rChron = await f.tool("find", { mode: "enumerate", entity: "Lab", to: "2026-01-03", order: "asc", include_archive: true, include_json: true });
      const dChron = JSON.parse(rChron.content[0].text.match(/```json\s*([\s\S]*?)```/)![1]);
      expect(dChron.events.map((e: any) => e.id)).toEqual([505, 502, 501]);

      const rLong1 = await f.tool("find", { mode: "enumerate", entity: "Lab", limit: 3, order: "asc", include_json: true });
      const dLong1 = JSON.parse(rLong1.content[0].text.match(/```json\s*([\s\S]*?)```/)![1]);
      expect(dLong1.has_more).toBe(true);
      const rLong2 = await f.tool("find", { mode: "enumerate", entity: "Lab", limit: 3, order: "asc", cursor: dLong1.next_cursor, include_json: true });
      const dLong2 = JSON.parse(rLong2.content[0].text.match(/```json\s*([\s\S]*?)```/)![1]);
      expect(dLong2.events.map((e: any) => e.id)).toEqual([504]);
    } finally {
      f.db.close();
    }
  });

  test("find(event_id) explicitly marks incomplete archive payloads when R2 object is missing", async () => {
    const f = fixture();
    try {
      f.db.run(`INSERT INTO events_archive (id, ts, kind, entity_name, summary, r2_path, weight, tags) VALUES
        (601, '2026-01-01 12:00:00', 'observation', 'Lab', 'Short summary.', 'missing/601.json', 'medium', '[]')`);
      const res = await f.tool("find", { event_id: 601, touch: false });
      expect(res.content[0].text).toContain("incomplete archive payload");
      expect(res.content[0].text).toContain("Short summary.");
    } finally {
      f.db.close();
    }
  });

  test("recall enforces single-ended search date filter, surrogate-safe truncation, truncated_scan honesty, and upstream error propagation", async () => {
    const f = fixture();
    const rEnv = fakeRagEnv();
    f.env.RAG_AUTH_TOKEN = RAG_TOKEN;
    f.env.RAG = { fetch: (req: Request) => ragWorker.fetch(req, rEnv as any) };
    try {
      const form = new FormData();
      form.append("file", new File([sessionFile("Session_5", "2026-02-10", { themes: "Sample" }, "**User**\n\nSample search hit.")], "Session_5.md", { type: "text/markdown" }));
      await ragWorker.fetch(new Request("https://rag.internal/upload", { method: "POST", headers: { Authorization: `Bearer ${RAG_TOKEN}` }, body: form }), rEnv as any);

      // Single-ended from filter succeeds on recall search mode
      const rSingle = await f.tool("recall", { query: "Sample", from: "2026-02-01" });
      expect(rSingle.content[0].text).toContain("Session_5.md");

      // Mock upstream for surrogate truncation, truncated_scan honesty, and malformed JSON error
      const emojiText = "a".repeat(899) + "🌟" + "b".repeat(50);
      f.env.RAG = {
        fetch: async (req: Request) => {
          const u = new URL(req.url);
          if (u.pathname === "/search") {
            const b = await req.json() as any;
            if (b.query === "malformed") return new Response("not-json", { status: 200 });
            return Response.json({ results: [{ filename: "S.md", chunkIndex: 0, score: 0.9, content: emojiText }] });
          }
          if (u.pathname === "/enumerate") {
            return Response.json({ mode: "enumerate", order: "asc", dedupe: "none", total: 1, total_raw: 5000, truncated_scan: true, has_more: false, next_cursor: null, items: [{ source: "S.md#0", chunk_id: "S.md_chunk_0", snippet: "hit" }] });
          }
          return new Response("down", { status: 503 });
        },
      };

      const rSurr = await f.tool("recall", { query: "emoji" });
      expect((rSurr.content[0].text as string).isWellFormed()).toBe(true);

      const rTrunc = await f.tool("recall", { mode: "enumerate", query: "anything" });
      expect(rTrunc.content[0].text).toContain("truncated at scan cap");
      expect(rTrunc.content[0].text).not.toContain("· complete");

      const rBad = await f.rpc("recall", { query: "malformed" });
      expect(rBad.error.message).toContain("malformed JSON");
    } finally {
      f.db.close();
    }
  });

  test("find(mode='enumerate') handles STRASSE and its sharp s, timezone-offset day boundaries, and restore_incomplete", async () => {
    const f = fixture();
    try {
      f.db.run(`INSERT INTO events_hot (id, ts, kind, entity_name, content, weight, tags, meta) VALUES
        (701, '2026-01-02T00:15:00+02:00', 'observation', 'Geo', 'STRASSE am Hafen.', 'medium', '[]', '{"restore_incomplete":true}')`);

      const rStr = await f.tool("find", { mode: "enumerate", query: "stra\u00dfe", from: "2026-01-01", to: "2026-01-01", include_json: true });
      const dStr = JSON.parse(rStr.content[0].text.match(/```json\s*([\s\S]*?)```/)![1]);
      expect(dStr.events.map((e: any) => e.id)).toEqual([701]);

      const rInc = await f.tool("find", { event_id: 701, touch: false });
      expect(rInc.content[0].text).toContain("incomplete archive payload");
    } finally {
      f.db.close();
    }
  });
});

describe("a list never claims more than it has seen", () => {
  const list = async (f: ReturnType<typeof fixture>, args: object) => {
    const text: string = (await f.tool("find", { mode: "enumerate", include_json: true, ...args })).content[0].text;
    return { head: text.split("\n\n")[0]!, ...JSON.parse(text.match(/```json\s*([\s\S]*?)```/)![1]!) };
  };
  const add = (f: ReturnType<typeof fixture>, id: number, content: string, ts = "2026-10-01 09:00:00", meta = "{}") =>
    f.db.run(`INSERT INTO events_hot (id, ts, kind, entity_name, content, weight, tags, meta) VALUES (?, ?, 'observation', 'Lab', ?, 'medium', '[]', ?)`, [id, ts, content, meta]);

  test("entries written or deleted between two pages", async () => {
    const f = fixture();
    try {
      add(f, 1, "one"); add(f, 2, "two");
      const first = await list(f, { order: "desc", limit: 1 });
      expect([first.events[0].id, first.changed]).toEqual([2, false]);
      const plain = await list(f, { order: "desc", limit: 1, cursor: first.next_cursor });
      expect(plain.head).toContain("2 of 2 matches · complete");
      add(f, 3, "three");
      const later = await list(f, { order: "desc", limit: 1, cursor: first.next_cursor });
      expect([later.events[0].id, later.changed]).toEqual([1, true]);
      expect(later.head).toContain("start again without a cursor");
      expect(later.head).not.toContain("· complete");
      // One gone and one new keep the count, yet no page has shown the new one.
      f.db.run("DELETE FROM events_hot WHERE id = 2");
      const swapped = await list(f, { order: "desc", limit: 1, cursor: first.next_cursor });
      expect([swapped.shown ?? swapped.total, swapped.changed]).toEqual([2, true]);
      // A change once seen stays on the pages that follow.
      add(f, 4, "four"); add(f, 5, "five");
      const one = await list(f, { order: "desc", limit: 1 });
      add(f, 6, "six");
      const two = await list(f, { order: "desc", limit: 1, cursor: one.next_cursor });
      const three = await list(f, { order: "desc", limit: 1, cursor: two.next_cursor });
      expect([two.changed, three.changed]).toEqual([true, true]);
      f.db.run("DELETE FROM events_hot WHERE id > 1");
      expect((await list(f, { order: "desc", limit: 1, cursor: first.next_cursor })).head).toContain("1 of 1 matches · entries changed");
    } finally { f.db.close(); }
  });

  test("archived entries of which only the summary is here", async () => {
    const f = fixture();
    try {
      f.db.run(`INSERT INTO events_archive (id, ts, kind, entity_name, content, summary, weight, tags, r2_path) VALUES
        (801, '2026-01-01 09:00:00', 'observation', 'Lab', NULL, 'About the contract.', 'medium', '[]', 'archive/801.json')`);
      const word = await list(f, { query: "cancelled", include_archive: true });
      expect(word).toMatchObject({ total: 0, unread: 1 });
      expect(word.head).not.toContain("· complete");
      expect(word.head).toContain("Not covered: 1 entry whose full text is not here");
      const all = await f.tool("find", { mode: "enumerate", include_archive: true });
      expect(all.content[0].text).toContain("full entry: find(event_id=801)");
      expect((await list(f, { query: "contract", include_archive: true })).head).toContain("· complete");
      // The same after the entry came back with its summary only; and odd details of old rows break nothing.
      f.db.run("DELETE FROM events_archive");
      add(f, 801, "About the contract.", "2026-01-01 09:00:00", '{"restore_incomplete":true}');
      add(f, 802, "Something else.", "2026-01-02 09:00:00", "null");
      expect(await list(f, { query: "cancelled" })).toMatchObject({ total: 0, unread: 1 });
    } finally { f.db.close(); }
  });

  test("STRASSE finds the spelling with a sharp s, and a day is the same day for searching and for listing", async () => {
    const f = fixture();
    try {
      add(f, 1, "The Stra\u00dfe am Hafen.", "2026-01-02T00:15:00+02:00");
      expect((await list(f, { query: "STRASSE" })).total).toBe(1);
      expect((await list(f, { from: "2026-01-01", to: "2026-01-01" })).total).toBe(1);
      const found = await f.tool("find", { query: "Hafen", mode: "keyword", from: "2026-01-01", to: "2026-01-01", touch: false });
      expect(found.content[0].text).toContain("Stra\u00dfe am Hafen");
    } finally { f.db.close(); }
  });
});

test("marks behind the cut of a long passage are still named, each once", () => {
  const raw = `${"word ".repeat(200)}\n\n[obs42 · The yellow coat]\n\nmore, about "[obs9 · quoted]"\n\n[obs42 · The yellow coat]\n\n[obs51]\n`;
  expect(hiddenNoteMarks(raw, raw.slice(0, 900))).toEqual(["[obs42 · The yellow coat]", "[obs51]"]);
  expect(hiddenNoteMarks("[obs1 · Seen] rest", "[obs1 · Seen]")).toEqual([]);
});

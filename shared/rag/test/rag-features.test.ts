import { describe, expect, test } from "bun:test";
import { chunkSmart, compactSnippet, parseDateFilter } from "../src/rag-features";
import { fakeEnv, sessionFile, TOKEN } from "./fake-env";

let fresh = 0;
async function load(): Promise<{ fetch(req: Request, env: any): Promise<Response> }> {
  return (await import(`../src/index.ts?feat=${++fresh}`)).default;
}

const auth = { Authorization: `Bearer ${TOKEN}` };
const post = (path: string, body: unknown) =>
  new Request(`https://rag.test${path}`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

async function upload(worker: Awaited<ReturnType<typeof load>>, env: ReturnType<typeof fakeEnv>, name: string, content: string) {
  const form = new FormData();
  form.append("file", new File([content], name, { type: "text/markdown" }));
  const res = await worker.fetch(new Request("https://rag.test/upload", { method: "POST", headers: auth, body: form }), env);
  expect(res.status).toBe(200);
  return res.json() as Promise<any>;
}

describe("chunkSmart", () => {
  test("splits transcripts cleanly at turn boundaries without breaking words", () => {
    const turns = Array.from({ length: 12 }, (_, i) =>
      `**Speaker ${i % 2 === 0 ? "A" : "B"}**\n\nTurn number ${i} discusses quarterly milestone ${i} and archival checklist item ${i} in detail.`
    );
    const doc = [
      "# [Session 42] [DATE: 2026-10-05]",
      "SESSION=42 | TYPE=CHAT | DATE=2026-10-05",
      "THEMES=Planning, Archive, Milestones",
      "SUMMARY=Long planning conversation covering twelve milestones and archival rules for the project.",
      "KEY_MOMENTS=Milestone 1 | Milestone 6 | Milestone 11",
      "DYNAMIC=Collaborative",
    ].join("\n") + "\n\n---\n\n" + turns.join("\n\n---\n\n");

    const chunks = chunkSmart(doc, { targetSize: 400, overlap: 60 });
    expect(chunks.length).toBeGreaterThan(3);
    expect(chunks[0]).toContain("SUMMARY=Long planning conversation");
    for (let i = 0; i < 12; i++) {
      expect(chunks.some((c) => c.includes(`milestone ${i}`))).toBe(true);
    }
    for (const c of chunks) {
      expect(c).not.toMatch(/^[\uDC00-\uDFFF]/);
      expect(c).not.toMatch(/[\uD800-\uDBFF]$/);
    }
  });

  test("preserves UTF-16 surrogate pairs on long text with emojis", () => {
    const emojiBlock = "Sentence with an emoji 🌟 and clear words. ".repeat(80);
    const chunks = chunkSmart(emojiBlock, { targetSize: 300, overlap: 50 });
    expect(chunks.length).toBeGreaterThan(5);
    for (const c of chunks) {
      for (let i = 0; i < c.length; i++) {
        const code = c.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = c.charCodeAt(i + 1);
          expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
          i++;
        } else {
          expect(code >= 0xdc00 && code <= 0xdfff).toBe(false);
        }
      }
    }
  });

  test("keeps short documents intact as one chunk", () => {
    const shortDoc = sessionFile("Session_1", "2026-10-01", { themes: "Short" }, "**User**\n\nQuick note.");
    expect(chunkSmart(shortDoc)).toHaveLength(1);
  });
});

describe("parseDateFilter & compactSnippet", () => {
  test("rejects impossible calendar dates and inverted ranges", () => {
    expect(parseDateFilter("2026-02-30", null).ok).toBe(false);
    expect(parseDateFilter("2026-10-10", "2026-10-01").ok).toBe(false);
    const ok = parseDateFilter("2026-10-01", "2026-10-31");
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.filter).toEqual({ from: "2026-10-01", to: "2026-10-31" });
  });

  test("focuses snippet around query terms", () => {
    const text = "Introductory text ".repeat(25) + "Critical ticket INV-9942 was opened by customer Northwind." + " Trailing text".repeat(25);
    const snip = compactSnippet(text, "INV-9942 Northwind", 120);
    expect(snip.length).toBeLessThanOrEqual(125);
    expect(snip).toContain("INV-9942");
    expect(snip).toContain("Northwind");
  });
});

test("a short answer before a long passage and an emoji answer stay in the index", () => {
  const long = "abcdefghi ".repeat(128);
  for (const size of [1100, 1270, 1280, 1400, 3000]) {
    const chunks = chunkSmart(`No\n---\n${"abcdefghi ".repeat(size / 10)}`, { targetSize: 1000, overlap: 150 });
    expect([size, chunks[0]!.startsWith("No\n")]).toEqual([size, true]);
  }
  expect(chunkSmart(`${long}\n---\n👍\n---\n${long}`, { targetSize: 1000, overlap: 150 }).join()).toContain("👍");
  expect(chunkSmart(`${long}\n---\n***\n---\n${long}`, { targetSize: 1000, overlap: 150 }).join()).not.toContain("***");
});

test("short answers behind the session header survive once, flags included", () => {
  const header = `# [Session_1] DATE=2026-01-01\nSUMMARY=${"H".repeat(190)}`;
  const cut = (...turns: string[]) => chunkSmart(turns.join("\n---\n"), { targetSize: 1000, overlap: 150 });
  const text = cut(header, "No", "👍", "🇩🇪", "x".repeat(1280), "OK").join("");
  for (const token of ["No", "👍", "🇩🇪", "OK"]) expect([token, text.split(token).length - 1]).toEqual([token, 1]);
  expect(cut(header, "No", `${"👍".repeat(400)}\n\n${"x".repeat(478)}`).join("")).toContain("No");
  const thumbs = cut(header, "No", `${"x".repeat(820)}\n\n${"👍".repeat(75)}\n\n${"🙂".repeat(153)}`).slice(1).map((chunk) => chunk.split("👍").length - 1);
  expect(Math.max(...thumbs)).toBe(75);
  const signs = "👍".repeat(900);
  expect(chunkSmart(`${signs}\n\nNo\n\n${signs}\n\nOK\n\n${signs}`, { targetSize: 1000, overlap: 150 }).join()).toMatch(/No[^]*OK/);
});

describe("POST /enumerate", () => {
  test("a list that changed between two pages, or that misses files, does not call itself complete", async () => {
    const worker = await load(), env = fakeEnv();
    for (const n of [1, 2, 3]) await upload(worker, env, `Session_${n}.md`, sessionFile(`Session_${n}`, `2026-10-0${n}`, {}, "\n\n---\n\n**User**\n\nThe garden needs water today."));
    const page = async (body: object) => (await worker.fetch(post("/enumerate", { limit: 1, dedupe: "session", ...("query" in body ? {} : { filenamePrefix: "Session_" }), ...body }), env)).json() as any;
    const first = await page({}), second = await page({ cursor: first.next_cursor });
    expect([first.shown, first.changed, second.shown, second.changed]).toEqual([1, false, 2, false]);
    const word = await page({ query: "garden" });
    expect((await worker.fetch(post("/delete", { filename: "Session_1.md" }), env)).status).toBe(200);
    expect(await page({ cursor: first.next_cursor })).toMatchObject({ changed: true, total: 2 });
    expect(await page({ query: "garden", cursor: word.next_cursor })).toMatchObject({ changed: true });
    expect((await page({})).unlisted_files).toBe(0);
    // One file replaced by another keeps the count, yet the pages no longer show everything.
    const start = await page({});
    await env.FTS.prepare("UPDATE files SET filename = 'Session_1_part01.md', session = 1, date = '2026-10-01' WHERE filename = ?").bind("Session_2.md").run();
    expect(await page({ cursor: start.next_cursor })).toMatchObject({ total: 2, shown: 2, changed: true });
    expect(await page({ query: "👍" })).toMatchObject({ total: 0, no_words: true });
    await env.FTS.prepare("DELETE FROM files WHERE filename = ?").bind("Session_3.md").run();
    expect((await page({})).unlisted_files).toBeGreaterThan(0);
  });

  async function seedArchive() {
    const worker = await load();
    const env = fakeEnv();
    const body = (text: string) => `${text}\n\n---\n\n${"Filler context for separation. ".repeat(35)}\n\n---\n\n${text} again.`;
    await upload(worker, env, "Session_10_part01.md", sessionFile("Session_10", "2026-09-10", { themes: "Billing", summary: "Opened ticket Alpha." }, body("Ticket Alpha opened for client Acorn.")));
    await upload(worker, env, "Session_10_part02.md", sessionFile("Session_10", "2026-09-10", { themes: "Billing", summary: "Follow-up on Alpha." }, "Ticket Alpha follow-up note for Acorn."));
    await upload(worker, env, "Session_11.md", sessionFile("Session_11", "2026-10-02", { themes: "Onboarding", summary: "Acorn kickoff." }, "Ticket Beta opened for client Acorn."));
    await upload(worker, env, "Session_12.md", sessionFile("Session_12", "2026-10-15", { themes: "Renewal", summary: "Acorn renewal." }, "Ticket Gamma opened for client Acorn."));
    await upload(worker, env, "Builder_01.md", sessionFile("Builder_01", "2026-10-05", { themes: "Build" }, "Internal builder log mentioning Acorn ticket."));
    return { worker, env };
  }

  test("rejects completely unfiltered requests", async () => {
    const { worker, env } = await seedArchive();
    const res = await worker.fetch(post("/enumerate", {}), env);
    expect(res.status).toBe(400);
  });

  test("enumerates chronologically with cursor pagination, dedupe, date bounds, and Builder_ isolation", async () => {
    const { worker, env } = await seedArchive();

    // 1. All matches for Acorn across archive (Builder_ hidden by default)
    const rAll = await worker.fetch(post("/enumerate", { query: "Acorn", order: "asc", dedupe: "none", limit: 2 }), env);
    expect(rAll.status).toBe(200);
    const p1 = await rAll.json() as any;
    expect(p1.total).toBe(5); // 2 in part01 + 1 in part02 + 1 in S11 + 1 in S12 (Builder_ excluded)
    expect(p1.has_more).toBe(true);
    expect(p1.returned).toBe(2);
    expect(p1.items.every((i: any) => !i.filename.startsWith("Builder_"))).toBe(true);

    // Follow cursor to end
    const seenSources: string[] = p1.items.map((i: any) => i.source);
    let cursor = p1.next_cursor;
    while (cursor) {
      const rNext = await worker.fetch(post("/enumerate", { query: "Acorn", order: "asc", dedupe: "none", limit: 2, cursor }), env);
      expect(rNext.status).toBe(200);
      const pg = await rNext.json() as any;
      seenSources.push(...pg.items.map((i: any) => i.source));
      cursor = pg.next_cursor;
    }
    expect(seenSources).toHaveLength(5);
    expect(seenSources[0].startsWith("Session_10_part01.md")).toBe(true);
    expect(seenSources[seenSources.length - 1].startsWith("Session_12.md")).toBe(true);

    // Mismatched cursor rejected
    const rBad = await worker.fetch(post("/enumerate", { query: "Acorn", order: "desc", dedupe: "none", cursor: p1.next_cursor }), env);
    expect(rBad.status).toBe(400);

    // 2. Session deduplication collapses part01 + part02 into one session
    const rSess = await worker.fetch(post("/enumerate", { query: "Acorn", dedupe: "session", order: "asc" }), env);
    const sess = await rSess.json() as any;
    expect(sess.total).toBe(3);
    expect(sess.total_raw).toBe(5);
    expect(sess.items[0].match_count).toBe(3);
    expect(sess.items[0].files).toEqual(["Session_10_part01.md", "Session_10_part02.md"]);

    // 3. Date range filter
    const rOct = await worker.fetch(post("/enumerate", { query: "Acorn", dateFrom: "2026-10-01", dateTo: "2026-10-31", dedupe: "session" }), env);
    const oct = await rOct.json() as any;
    expect(oct.total).toBe(2);
    expect(oct.items.map((i: any) => i.filename)).toEqual(["Session_11.md", "Session_12.md"]);

    // 4. filenamePrefix alone (without query or dateFrom/dateTo) works
    const rPref = await worker.fetch(post("/enumerate", { filenamePrefix: "Session_10" }), env);
    expect(rPref.status).toBe(200);
    const pref = await rPref.json() as any;
    expect(pref.total).toBe(2);
    expect(pref.items.map((i: any) => i.filename)).toEqual(["Session_10_part01.md", "Session_10_part02.md"]);

    // 5. Explicit Builder_ prefix reveals Builder_ logs
    const rBuild = await worker.fetch(post("/enumerate", { query: "Acorn", filenamePrefix: "Builder_" }), env);
    const bld = await rBuild.json() as any;
    expect(bld.total).toBe(1);
    expect(bld.items[0].filename).toBe("Builder_01.md");
  });
});

describe("hardening regressions (deletion, scope, keyset cursor, short fragments, body bounds)", () => {
  test("chunkSmart preserves short trailing answers like 'No' and short turns between separators", () => {
    const trailing = "cat ".repeat(319) + "cat\nNo";
    const c1 = chunkSmart(trailing);
    expect(c1.join("\n")).toContain("No");

    const turns = "**User**\n\nLong enough opening question about the build configuration and rollout schedule.\n\n---\n\nNo\n\n---\n\nOK\n\n---\n\n42";
    const c2 = chunkSmart(turns, { targetSize: 200 });
    const joined = c2.join("\n");
    expect(joined).toContain("No");
    expect(joined).toContain("OK");
    expect(joined).toContain("42");
  });

  test("POST /enumerate rejects oversized and non-object JSON bodies", async () => {
    const worker = await load();
    const env = fakeEnv();
    const rNull = await worker.fetch(post("/enumerate", null), env);
    expect(rNull.status).toBe(400);
    const rArr = await worker.fetch(post("/enumerate", []), env);
    expect(rArr.status).toBe(400);
    const big = JSON.stringify({ filenamePrefix: "Session_", pad: "x".repeat(70_000) });
    const rBig = await worker.fetch(
      new Request("https://rag.test/enumerate", {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: big,
      }),
      env,
    );
    expect(rBig.status).toBe(413);
  });

  test("GET /chunk and POST /enumerate hide pending/deleted files and enforce filenamePrefix + date bounds", async () => {
    const worker = await load();
    const env = fakeEnv();
    await upload(worker, env, "Session_1.md", sessionFile("Session_1", "2026-03-01", { themes: "One" }, "**User**\n\nAlpha note."));
    await upload(worker, env, "Session_2.md", sessionFile("Session_2", "2026-03-02", { themes: "Two" }, "**User**\n\nBeta note."));
    await upload(worker, env, "Builder_2.md", sessionFile("Builder_2", "2026-03-02", { themes: "Build" }, "**Agent**\n\nPrivate build log."));

    // GET /chunk refuses Builder_ without explicit Builder_ prefix
    const bNoPrefix = await worker.fetch(new Request("https://rag.test/chunk?filename=Builder_2.md&index=0", { headers: auth }), env);
    expect(bNoPrefix.status).toBe(404);
    // And refuses mismatched Builder_ prefix or out-of-range date
    const bWrongPrefix = await worker.fetch(new Request("https://rag.test/chunk?filename=Builder_2.md&index=0&filenamePrefix=Builder_1", { headers: auth }), env);
    expect(bWrongPrefix.status).toBe(404);
    const bOutOfDate = await worker.fetch(new Request("https://rag.test/chunk?filename=Builder_2.md&index=0&filenamePrefix=Builder_2&dateTo=2020-01-01", { headers: auth }), env);
    expect(bOutOfDate.status).toBe(404);
    const bAllowed = await worker.fetch(new Request("https://rag.test/chunk?filename=Builder_2.md&index=0&filenamePrefix=Builder_2&dateFrom=2026-03-01", { headers: auth }), env);
    expect(bAllowed.status).toBe(200);

    // Mark Session_1 as pending deletion in rag_deletions: hidden from both /enumerate and /chunk
    env.FTS.db.run(`INSERT OR REPLACE INTO rag_deletions (filename, plan) VALUES (?, ?)`, ["Session_1.md", "{}"]);
    const enAfterDel = await (await worker.fetch(post("/enumerate", { query: "Alpha" }), env)).json() as any;
    expect(enAfterDel.total).toBe(0);
    const chAfterDel = await worker.fetch(new Request("https://rag.test/chunk?filename=Session_1.md&index=0", { headers: auth }), env);
    expect(chAfterDel.status).toBe(404);
  });

  test("keyset cursor survives deletion of page-1 file without skipping page-2 survivor", async () => {
    const worker = await load();
    const env = fakeEnv();
    await upload(worker, env, "Session_1.md", sessionFile("Session_1", "2026-04-01", { themes: "A" }, "**User**\n\nTopic A."));
    await upload(worker, env, "Session_2.md", sessionFile("Session_2", "2026-04-02", { themes: "B" }, "**User**\n\nTopic B."));
    await upload(worker, env, "Session_3.md", sessionFile("Session_3", "2026-04-03", { themes: "C" }, "**User**\n\nTopic C."));

    const p1 = await (await worker.fetch(post("/enumerate", { dateFrom: "2026-04-01", dateTo: "2026-04-30", limit: 1, order: "asc" }), env)).json() as any;
    expect(p1.items.map((i: any) => i.filename)).toEqual(["Session_1.md"]);
    expect(p1.next_cursor).toBeTruthy();

    // Delete Session_1 between pages
    const del = await worker.fetch(post("/delete", { filename: "Session_1.md" }), env);
    expect(del.status).toBe(200);

    // Page 2 must return Session_2, NOT skip to Session_3
    const p2 = await (await worker.fetch(post("/enumerate", { dateFrom: "2026-04-01", dateTo: "2026-04-30", limit: 1, order: "asc", cursor: p1.next_cursor }), env)).json() as any;
    expect(p2.items.map((i: any) => i.filename)).toEqual(["Session_2.md"]);
  });

  test("zero-chunk file inventory omits nonexistent #0 chunk reference and session dedupe stays chronological", async () => {
    const worker = await load();
    const env = fakeEnv();
    await upload(worker, env, "Session_1_part02.md", sessionFile("Session_1", "2026-01-03", { themes: "S1p2" }, "**User**\n\nPart two."));
    await upload(worker, env, "Session_1_part01.md", sessionFile("Session_1", "2026-01-01", { themes: "S1p1" }, "**User**\n\nPart one."));
    await upload(worker, env, "Session_2.md", sessionFile("Session_2", "2026-01-02", { themes: "S2" }, "**User**\n\nSession two."));
    await upload(worker, env, "Session_4.md", "... 🌟 !!!");

    const en = await (await worker.fetch(post("/enumerate", { dateFrom: "2026-01-01", dateTo: "2026-01-31", dedupe: "session", order: "asc" }), env)).json() as any;
    expect(en.items.map((i: any) => i.date)).toEqual(["2026-01-01", "2026-01-02"]);

    const emptyInv = await (await worker.fetch(post("/enumerate", { filenamePrefix: "Session_4" }), env)).json() as any;
    expect(emptyInv.items[0].chunk_id).toBeNull();
    expect(emptyInv.items[0].source).toBe("Session_4.md");
  });

  test("chunkSmart keeps leading short turns and caps repeated short turns at maxSize", () => {
    const lead = chunkSmart("No\n---\n" + "long ".repeat(300));
    expect(lead.join("\n")).toContain("No");
    const manyOk = chunkSmart(Array(500).fill("OK").join("\n---\n"));
    expect(manyOk.length).toBeGreaterThan(2);
    expect(Math.max(...manyOk.map((c) => c.length))).toBeLessThanOrEqual(1500);
  });

  test("inventory keyset cursor matches SQLite binary order on mixed-case filenames (X_B vs X_a)", async () => {
    const worker = await load();
    const env = fakeEnv();
    await upload(worker, env, "X_B.md", sessionFile("X_B", "2026-05-01", { themes: "B" }, "**User**\n\nAlpha B."));
    await upload(worker, env, "X_a.md", sessionFile("X_a", "2026-05-01", { themes: "a" }, "**User**\n\nAlpha a."));
    const p1 = await (await worker.fetch(post("/enumerate", { filenamePrefix: "X_", limit: 1, order: "asc" }), env)).json() as any;
    expect(p1.total).toBe(2);
    expect(p1.has_more).toBe(true);
    const p2 = await (await worker.fetch(post("/enumerate", { filenamePrefix: "X_", limit: 1, order: "asc", cursor: p1.next_cursor }), env)).json() as any;
    expect(p2.items).toHaveLength(1);
    expect(new Set([p1.items[0].filename, p2.items[0].filename])).toEqual(new Set(["X_B.md", "X_a.md"]));
  });

  test("a listed topic needs every telling word, and a period says which files it cannot place", async () => {
    const worker = await load();
    const env = fakeEnv();
    for (let n = 1; n <= 9; n++) await upload(worker, env, `Session_${n}.md`, sessionFile(`Session_${n}`, `2026-03-0${n}`, { themes: "Daily" }, "**User**\n\nWe went to the office and back to work."));
    await upload(worker, env, "Session_10.md", sessionFile("Session_10", "2026-03-10", { themes: "Travel" }, "**User**\n\nThe trip to Florence was planned for spring."));
    await upload(worker, env, "Session_3000.md", "# [Session_3000] [DATE: 2026-03]\n\nSESSION=3000 | TYPE=CHAT | DATE=2026-03\n\n---\n\n**User**\n\nAn old Florence memory.\n");
    const list = async (body: any) => (await worker.fetch(post("/enumerate", { dedupe: "session", ...body }), env)).json() as Promise<any>;
    expect(await list({ query: "What about the trip to Florence?" })).toMatchObject({ total: 1, words: ["trip", "Florence"], undated_files: 0 });
    expect((await list({ query: "Florence" })).total).toBe(2);
    expect(await list({ dateFrom: "2026-03-01", dateTo: "2026-03-31" })).toMatchObject({ total: 10, undated_files: 1 });
    expect(await list({ query: "Florence", dateFrom: "2026-03-01", dateTo: "2026-03-31" })).toMatchObject({ total: 1, undated_files: 1 });
    expect((await list({ query: "to the" })).total).toBeGreaterThan(8);
    expect(await list({ query: "What's the plan for Florence?" })).toMatchObject({ words: ["plan", "Florence"] });
    await upload(worker, env, "Session_12.md", sessionFile("Session_12", "2026-04-01", { themes: "Reise" }, "**User**\n\n京都に行きました。 Krieg, the war tour, C++ course."));
    expect((await list({ query: "京都" })).total).toBe(1);
    expect((await list({ query: "京都 tour" })).total).toBe(1);
    expect((await list({ query: "京都 Florence" })).total).toBe(0);
    expect((await list({ query: "war tour" })).words).toEqual(["war", "tour"]);
    expect((await list({ query: "Session_12.md" })).total).toBe(0);
  });
});

describe("marks of what the agent noted itself", () => {
  test("a session line carries them, once and in order, across the parts of a session", async () => {
    const worker = await load();
    const env = fakeEnv();
    const head = (n: number) => `# [Session ${n}] [DATE: 2026-10-0${n}]\n\nSESSION=${n} | TYPE=CHAT | DATE=2026-10-0${n}\nTHEMES=Harbour, Yellow coat\nSUMMARY=${"They walk along the harbour and talk about the coat. ".repeat(5)}The ferry stays open.\n\n---\n\n`;
    await upload(worker, env, "Session_1_part01.md", `${head(1)}**Agent**\n\nYou wore the coat.\n\n[obs42 · The yellow coat]\n\n[obs7 · Ferry times]\n`);
    await upload(worker, env, "Session_1_part02.md", `${head(1)}**Agent**\n\nIt hangs in the hall.\n\n[obs42 · The yellow coat]\n\n[obs51 · Hall]\n`);
    await upload(worker, env, "Session_2.md", `${head(2)}**Agent**\n\nWe observed an [obstacle · on the way]; a mark looks like "[obs42 · The yellow coat]", and nothing was noted.\n`);
    const res = await (await worker.fetch(post("/enumerate", { dateFrom: "2026-10-01", dateTo: "2026-10-31", dedupe: "session" }), env)).json() as any;
    expect(res.items.map((item: any) => item.notes)).toEqual([["obs7 Ferry times", "obs42 The yellow coat", "obs51 Hall"], []]);
    // The line stands for the whole session, so the end of the summary must be on it.
    expect(res.items[0].snippet).toContain("The ferry stays open.");
    const short = await (await worker.fetch(post("/enumerate", { dateFrom: "2026-10-01", dateTo: "2026-10-31", dedupe: "session", snippetChars: 80 }), env)).json() as any;
    expect(short.items[0].snippet.length).toBeLessThan(100);
  });

  test("the way from a note back to its passage is an exact word", async () => {
    const worker = await load();
    const env = fakeEnv();
    await upload(worker, env, "Session_3.md", "# [Session 3] [DATE: 2026-10-03]\n\nSESSION=3 | TYPE=CHAT | DATE=2026-10-03\n\n---\n\n**Agent**\n\nYou wore the coat.\n\n[obs42 · The yellow coat]\n");
    await upload(worker, env, "Session_4.md", "# [Session 4] [DATE: 2026-10-04]\n\nSESSION=4 | TYPE=CHAT | DATE=2026-10-04\n\n---\n\n**Agent**\n\nNothing here.\n\n[obs421 · Another one]\n");
    const res = await (await worker.fetch(post("/enumerate", { query: "obs42" }), env)).json() as any;
    expect(res.items.map((item: any) => item.filename)).toEqual(["Session_3.md"]);
  });
});

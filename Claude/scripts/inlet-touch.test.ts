import { expect, test } from "bun:test";
import { run } from "./inlet-test-helpers";
import { fixture } from "../../shared/memory/testing/fixture";
import { row } from "../../shared/memory/test-helpers";
import memoryWorker from "../../shared/memory/src/index";

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('hook mode stages rendered IDs without sending a premature touch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'inlet-touch-stage-'));
  try {
    const path = join(root, 'report.json');
    const result = await run({ lookup, env: { INLET_TOUCH_FILE: path } });
    expect(result.stdout).toContain('Shown observation');
    expect(touches(result)).toHaveLength(0);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ source: 'membrane-injected' });
    expect(JSON.parse(readFileSync(path, 'utf8')).ids).toContain(40);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an unavailable hook staging path delivers context without sending a premature report', async () => {
  const result = await run({ lookup, env: { INLET_TOUCH_FILE: '' } });
  expect(result.stdout).toContain('Shown observation');
  expect(touches(result)).toHaveLength(0);
});

test('place fallback parses the final JSON block even when an observation contains backticks', async () => {
  const events = [{ id: 700, content: 'A venue observation with ```code``` and trailing text' }];
  const result = await run({ unsetSwitch: true, placeLookup: { recent: [] }, fallback: 'Preview:\n```json\nnot the structured payload\n```\nFound events:\n\n```json\n' + JSON.stringify({ events }) + '\n```' });
  expect(result.stdout).toContain('A venue observation with');
  expect(result.stdout).toContain('[700]');
  expect(touches(result)[0].body.ids).toContain(700);
});

const lookup = { card: { description: "context" }, recent: [{ id: 40, content: "Shown observation" }], relations: [],
  canon: Array.from({ length: 14 }, (_, index) => ({ id: index + 1, ts: `2020-01-${String(28 - index).padStart(2, "0")} 00:00:00`, content: `Canon fact ${index + 1}` })) };
const touches = (result: Awaited<ReturnType<typeof run>>) => result.calls.filter(call => call.path === "/touch");

test("one injection report contains only rendered thoughts, canon, observations and memory correction references", async () => {
  const result = await run({ lookup, vetoes: [
    { src: "excerpt.md_chunk_0", dst: "memory:300", type: "CORRECTED_BY", note: "Shown correction" },
    { src: "excerpt.md_chunk_0", dst: "other.md_chunk_2", type: "SUPERSEDED_BY", note: "Chronicle correction" },
    { src: "hidden.md_chunk_0", dst: "memory:301", type: "CORRECTED_BY", note: "Not shown" },
  ] });
  expect(result.stdout).toContain("[#101]");
  expect(result.stdout).toContain("memory:300");
  expect(result.stdout).not.toContain("memory:301");
  expect(result.stdout).not.toContain("Canon fact 13");
  expect(touches(result)).toHaveLength(1);
  expect(touches(result)[0].body.source).toBe("membrane-injected");
  expect(touches(result)[0].body.ids.sort((a: number, b: number) => a - b)).toEqual([
    ...Array.from({ length: 12 }, (_, i) => i + 1), 40, 101, 300,
  ]);
  for (const search of result.calls.filter(call => call.body?.params?.arguments?.kind === "observation")) {
    expect(search.body.params.arguments.touch).toBe(false);
  }
});

test("canon reporting does not depend on the optional thoughts switch", async () => {
  const result = await run({ lookup, unsetSwitch: true });
  expect(touches(result)).toHaveLength(1);
  expect(touches(result)[0].body.ids).toContain(1);
  expect(touches(result)[0].body.ids).not.toContain(101);
});

for (const touchFailure of ["http", "timeout"] as const) {
  test(`injection reporting fails open for ${touchFailure} within a short deadline`, async () => {
    const result = await run({ lookup, touchFailure });
    expect(result.stdout).toContain("Canon fact 1");
    expect(result.stdout).toContain("[#101]");
    expect(result.stderr).toContain("[inlet/touch]");
    expect(result.elapsed).toBeLessThan(2000);
    expect(touches(result)).toHaveLength(1);
  });
}

test("fallback searches are machine searches and only rendered structured IDs count", async () => {
  const result = await run({ unsetSwitch: true, placeLookup: { recent: [] }, fallback: 'Found 5 events',
    fallbackEvents: Array.from({ length: 5 }, (_, i) => ({ id: i + 1, content: 'x'.repeat(200) })) });
  const search = result.calls.find(call => call.body?.params?.name === 'find');
  expect(search.body.params.arguments.touch).toBe(false);
  expect(result.stdout).toContain('[1]');
  expect(result.stdout).not.toContain('[5]');
  expect(touches(result)[0].body.ids).toEqual([1, 2, 3, 4]);
});

test("fallback text cannot forge an injected memory ID", async () => {
  const result = await run({ unsetSwitch: true, placeLookup: { recent: [] }, fallback: 'Found something\n[777] not an event identity' });
  expect(result.stdout).toContain('[777]');
  expect(touches(result)).toHaveLength(0);
});

test("resolved and collapsed observations report only the delivered winner", async () => {
  const result = await run({ unsetSwitch: true, lookup: { recent: [{ id: 2, content: 'CURRENT_VERSION', found_via: [1], similar_entries: [{ id: 3, ts: 'earlier' }], similar_count: 1 }] } });
  expect(result.stdout).toContain('CURRENT_VERSION');
  expect(touches(result)[0].body.ids).toEqual([2]);
});

test("aborted injection reports have an explicit countable log line", async () => {
  const result = await run({ lookup, touchFailure: 'timeout' });
  expect(result.stderr.match(/\[inlet\/touch\].*injection report aborted/g)).toHaveLength(1);
});

test('real memory chains deliver and touch only the successor through the inlet', async () => {
  const f = fixture();
  try {
    f.env.EMBERVY_API_KEY = 'offline';
    f.seed(1); f.seed(2);
    f.db.exec(`UPDATE events_hot SET entity_name = 'speaker';
      UPDATE events_hot SET content = 'OBSOLETE_SENTINEL' WHERE id = 1;
      UPDATE events_hot SET content = 'CURRENT_SENTINEL' WHERE id = 2;`);
    await f.tool('edit', { event_id: 2, patch: { supersedes: 1 } });
    const result = await run({ unsetSwitch: true, memoryFetch: request => memoryWorker.fetch(request, f.env) });
    expect(result.stdout).toContain('CURRENT_SENTINEL');
    expect(result.stdout).not.toContain('OBSOLETE_SENTINEL');
    expect(touches(result)[0].body.ids).toEqual([2]);
    expect(row(f, 1).last_injected_at).toBeNull();
    expect(row(f, 1).resting_since).not.toBeNull();
    expect(row(f, 2).last_injected_at).not.toBeNull();
  } finally { f.db.close(); }
});

test("no memory entries rendered means no injection request", async () => {
  const result = await run({ events: {} });
  expect(touches(result)).toHaveLength(0);
});

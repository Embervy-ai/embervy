import { expect, test } from "bun:test";
import { doctor } from "./embervy-doctor.test";
import { fixture } from '../memory/testing/fixture';
import { data } from '../memory/test-helpers';
import { restoreArchive } from '../memory/src/daemon';

test('invalid archive JSON reaches the doctor as incomplete information, not a pending warning', async () => {
  const f = fixture();
  try {
    f.seed(1, 'observation', true);
    f.objects.set('archive/1.json', 'invalid JSON');
    await restoreArchive(f.env);
    for (let attempt = 0; attempt < 2; attempt++) {
      const health = data(await f.tool('health', {}));
      const check = JSON.parse(doctor(health).stdout).checks.find((c: any) => c.id === 'memory.resting');
      expect(check.status).toBe('OK');
      expect(check.detail).toContain('1 incomplete');
      expect(check.detail).toContain('Info: no outstanding restoration retries');
      await restoreArchive(f.env);
    }
  } finally { f.db.close(); }
});

for (const [pending, resting, archived, status] of [
  [0, 0, 0, "OK"], [12, 0, 2, "WARN"], [0, 1, 0, "FAIL"], [0, 0, 1, "FAIL"],
] as const) {
  test(`doctor reports restoration ${pending}/${resting}/${archived} as ${status}`, () => {
    const result = doctor({ restore_pending_count: pending, canon_resting_count: resting, canon_archive_count: archived, awake_count: 17, resting_count: 23 });
    const check = JSON.parse(result.stdout).checks.find((check: any) => check.id === "memory.resting");
    expect(check.status).toBe(status);
    expect(check.detail).toContain('17 awake, 23 resting');
    expect(check.detail).toContain(`canon: ${resting} resting, ${archived} archived`);
    if (pending) expect(check.detail).toContain(`${pending} events awaiting restoration`);
  });
}

test('doctor warns about incomplete restored summaries even when the archive is empty', () => {
  const result = doctor({ restore_pending_count: 0, restore_incomplete_count: 4, canon_resting_count: 0, canon_archive_count: 0 });
  const check = JSON.parse(result.stdout).checks.find((check: any) => check.id === 'memory.resting');
  expect(check.status).toBe('WARN');
  expect(check.detail).toContain('4 incomplete');
});

test('confirmed missing objects are informational while outstanding retries still warn', () => {
  for (const [retry, status] of [[0, 'OK'], [2, 'WARN']] as const) {
    const result = doctor({ restore_pending_count: 0, restore_incomplete_count: 4, restore_retry_pending_count: retry, canon_resting_count: 0, canon_archive_count: 0 });
    const check = JSON.parse(result.stdout).checks.find((check: any) => check.id === 'memory.resting');
    expect(check.status).toBe(status);
    expect(check.detail).toContain('4 incomplete');
    if (!retry) expect(check.detail).toContain('Info: no outstanding restoration retries');
  }
});

test("an older worker without resting counters does not produce a red resting check", () => {
  const result = doctor();
  expect(JSON.parse(result.stdout).checks.find((check: any) => check.id === "memory.resting")).toBeUndefined();
});

test('doctor warns when a canon key is held twice and stays quiet otherwise', () => {
  const twice = JSON.parse(doctor({ restore_pending_count: 0, canon_resting_count: 0, canon_archive_count: 0, canon_duplicate_keys: 2 }).stdout).checks.find((check: any) => check.id === 'memory.canon-keys');
  expect(twice.status).toBe('WARN');
  expect(twice.detail).toContain('2 canon key(s)');
  const once = JSON.parse(doctor({ restore_pending_count: 0, canon_resting_count: 0, canon_archive_count: 0, canon_duplicate_keys: 0 }).stdout).checks.find((check: any) => check.id === 'memory.canon-keys');
  expect(once).toBeUndefined();
});

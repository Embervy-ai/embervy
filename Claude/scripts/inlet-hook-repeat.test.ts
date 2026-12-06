import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { fixture } from '../../shared/memory/testing/fixture';
import memoryWorker from '../../shared/memory/src/index';
import { row } from '../../shared/memory/test-helpers';

const INLET = join(import.meta.dir, "inlet.sh");
const PATH = `${dirname(process.execPath)}:${process.env.PATH ?? "/usr/bin:/bin"}`;
// Diagnose the real hook prerequisites, without installing or substituting any.
const missing = ["bash", "jq", "flock", "timeout", "python3", "mktemp", "find", "mv", "sha256sum", "awk", "curl"]
  .filter(command => !Bun.which(command, { PATH }));
test(`hook runtime prerequisites (missing: ${missing.join(", ") || "none"})`, () => {
  expect(missing).toEqual([]);
});

test("hook remains valid bash", () => {
  const result = Bun.spawnSync(["bash", "-n", INLET], { env: { PATH } });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
});

test('the real startup and output boundaries tolerate a missing touch auth helper', async () => {
  await withHome(async home => {
    const libraries = join(home, 'shared/scripts');
    mkdirSync(libraries, { recursive: true });
    for (const name of ['env-file.sh', 'house-runtime.sh', 'legacy-names.sh']) {
      writeFileSync(join(libraries, name), readFileSync(join(import.meta.dir, '../../shared/scripts', name)));
    }
    const source = readFileSync(INLET, 'utf8');
    const startup = source.slice(0, source.indexOf('PROMPT=$('));
    const staging = source.slice(source.indexOf('INLET_TOUCH_FILE=$(mktemp'), source.indexOf('DELIVER_MEMORY=1'));
    const output = source.slice(source.indexOf('ESCAPED=$('));
    const hook = join(home, 'Claude/scripts/inlet.sh');
    // Isolate the actual startup/output boundaries without substituting hook prerequisites.
    writeFileSync(hook, startup + '\n' + staging + '\nRESULT=FAKE-CONTEXT\nDELIVER_MEMORY=1\nprintf \'%s\' \'{"ids":[1],"source":"membrane-injected"}\' > "$INLET_TOUCH_FILE"\n' + output);
    expect(await invoke(home, 'missing-helper-boundary', {}, hook)).toContain('FAKE-CONTEXT');
    await Bun.sleep(30);
    expect(readFileSync(join(home, 'logs/inlet.log'), 'utf8').match(/\[inlet\/touch\]/g)).toHaveLength(1);
  });
});

test('a missing touch auth helper does not suppress hook context', async () => {
  await withHome(async home => {
    const libraries = join(home, 'shared/scripts');
    mkdirSync(libraries, { recursive: true });
    for (const name of ['env-file.sh', 'house-runtime.sh', 'legacy-names.sh']) {
      writeFileSync(join(libraries, name), readFileSync(join(import.meta.dir, '../../shared/scripts', name)));
    }
    const hook = join(home, 'Claude/scripts/inlet.sh');
    writeFileSync(hook, readFileSync(INLET));
    const output = await invoke(home, 'missing-helper', { TEST_TOUCH_IDS: '[1]' }, hook);
    expect(output).toContain('FAKE-CONTEXT');
    expect(output).toContain('UTC');
    expect(readFileSync(join(home, 'logs/inlet.log'), 'utf8').match(/\[inlet\/touch\]/g)).toHaveLength(1);
  });
});

type Capture = { counter: string | null; directory: string | null; turn: string | null; future: boolean };
const fakeWorker = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const counter = process.env.INLET_COUNTER_FILE ?? null;
const directory = process.env.INLET_CHUNK_CACHE_DIR ?? null;
const turn = counter ? readFileSync(counter, "utf8").trim() : null;
const shown = directory && existsSync(directory + "/chunks.json")
  ? JSON.parse(readFileSync(directory + "/chunks.json", "utf8")).shown : [];
await Bun.sleep(Number(process.env.TEST_WORKER_DELAY ?? 0));
// Read again after the delay: concurrent invocations must not overwrite this snapshot.
if (counter && readFileSync(counter, "utf8").trim() !== turn) throw new Error("snapshot changed during worker");
appendFileSync(process.env.EMBERVY_HOME + "/calls.jsonl", JSON.stringify({counter, directory, turn,
  future: shown.some(entry => entry[1] > Number(turn))}) + "\\n");
if (process.env.TEST_TOUCH_IDS && process.env.INLET_TOUCH_FILE) writeFileSync(process.env.INLET_TOUCH_FILE, JSON.stringify({source: 'membrane-injected', ids: JSON.parse(process.env.TEST_TOUCH_IDS)}));
console.log("FAKE-CONTEXT");
`;

async function withHome(action: (home: string) => Promise<void>, real = false) {
  const home = mkdtempSync(join(tmpdir(), "inlet-hook-repeat-"));
  mkdirSync(join(home, "Claude"));
  if (real) symlinkSync(import.meta.dir, join(home, "Claude/scripts"), "dir");
  else {
    mkdirSync(join(home, "Claude/scripts"));
    writeFileSync(join(home, "Claude/scripts/inlet-worker.ts"), fakeWorker);
  }
  try { await action(home); }
  finally { rmSync(home, { recursive: true, force: true }); }
}

async function invoke(home: string, session: unknown = "session-A", env: Record<string, string> = {}, hook = INLET) {
  const proc = Bun.spawn(["bash", "-c", 'umask 000; exec bash "$1"', "inlet-test", hook], {
    cwd: home,
    env: { PATH, HOME: home, EMBERVY_HOME: home, EMBERVY_TIMEZONE: "UTC", ...env },
    stdin: new Blob([JSON.stringify({ prompt: "storage decision", ...(session === null ? {} : { session_id: session }) })]),
    stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  expect(code, stderr).toBe(0);
  expect(stderr).toBe("");
  return JSON.parse(stdout).hookSpecificOutput?.additionalContext ?? "";
}

// Same launch-block isolation as inlet-worker.test.ts: exercise the real hook's
// worker boundary independently of its later clock/dedupe/output processing.
// Full-hook tests above/below remain strict and still expose missing prerequisites.
async function invokeWorkerStage(home: string, session: unknown = "session-A", env: Record<string, string> = {}) {
  mkdirSync(join(home, "logs"), { recursive: true });
  const launch = readFileSync(INLET, "utf8").match(/RESULT=\$\(timeout 25s bash[\s\S]*?\nWORKER\n\)/)?.[0];
  expect(launch).toBeDefined();
  const proc = Bun.spawn(["bash", "-c", launch + '\nprintf "%s" "$RESULT"'], {
    cwd: home,
    env: { PATH, HOME: home, EMBERVY_HOME: home, PROMPT: "storage decision", TRANSCRIPT: "",
      CHUNK_SESSION: typeof session === "string" ? session : "", ...env },
    stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  expect(code, stderr).toBe(0);
  expect(stderr).toBe("");
  return stdout;
}

function captures(home: string): Capture[] {
  return readFileSync(join(home, "calls.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
}
const cacheRoot = (home: string) => join(home, "state/inlet-chunk-cache");
const globalCounter = (home: string) => join(home, "state/inlet-chunk-turn-counter");

// Exercise the real staging/output boundary without substituting missing full-hook prerequisites.
async function invokeOutputStage(home: string, env: Record<string, string>) {
  mkdirSync(join(home, 'logs'), { recursive: true });
  writeFileSync(join(home, 'logs/inlet.log'), '');
  const source = readFileSync(INLET, 'utf8');
  const staging = source.slice(source.indexOf('INLET_TOUCH_FILE=$(mktemp'), source.indexOf('DELIVER_MEMORY=1'));
  const output = source.slice(source.indexOf('ESCAPED=$('));
  const script = `set -e\n. "$AUTH_HELPER"\n${staging}\nif [ -n "$INLET_TOUCH_FILE" ]; then printf '%s' '{"source":"membrane-injected","ids":[1]}' > "$INLET_TOUCH_FILE"; fi\n${output}`;
  const proc = Bun.spawn(['bash', '-c', script], {
    env: { PATH, HOME: home, EMBERVY_HOME: home, AUTH_HELPER: join(import.meta.dir, '../../shared/scripts/curl-auth.sh'), RESULT: 'FAKE-CONTEXT', DELIVER_MEMORY: '1', ...env },
    stdout: 'pipe', stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(code, stderr).toBe(0);
  expect(stderr).toBe('');
  return JSON.parse(stdout).hookSpecificOutput.additionalContext;
}

for (const failure of ['http', 'timeout']) {
  test(`hook output stage logs exactly one private touch failure for ${failure}`, async () => {
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch() {
      if (failure === 'timeout') return await new Promise<Response>(() => {});
      return new Response('private response body', { status: 503 });
    } });
    try {
      await withHome(async home => {
        expect(await invokeOutputStage(home, { TEST_TOUCH_IDS: '[1]', EMBERVY_URL: `http://127.0.0.1:${server.port}`, EMBERVY_API_KEY: 'private-test-token' })).toContain('FAKE-CONTEXT');
        const log = join(home, 'logs/inlet.log');
        for (let i = 0; i < 100 && !readFileSync(log, 'utf8').includes('[inlet/touch]'); i++) await Bun.sleep(20);
        const text = readFileSync(log, 'utf8');
        expect(text.match(/\[inlet\/touch\]/g)).toHaveLength(1);
        expect(text).not.toContain('private');
        expect(text).not.toContain('FAKE-CONTEXT');
      });
    } finally { server.stop(true); }
  });
}

test('hook output stage sends bearer through a descriptor, never through curl argv', async () => {
  await withHome(async home => {
    const bin = join(home, 'bin'); mkdirSync(bin);
    const capture = join(home, 'curl.json');
    writeFileSync(join(bin, 'curl'), `#!/usr/bin/env python3\nimport json,sys,os\na=sys.argv[1:]\nh=open(a[a.index('--header')+1][1:]).read()\nwith open(os.environ['CAPTURE'], 'w') as f: json.dump({'args':a,'header':h},f)\n`, { mode: 0o755 });
    const env = { PATH: `${bin}:${PATH}`, CAPTURE: capture, TEST_TOUCH_IDS: '[1]', EMBERVY_URL: 'http://unused', EMBERVY_API_KEY: 'private-test-token' };
    expect(await invokeOutputStage(home, env)).toContain('FAKE-CONTEXT');
    for (let i = 0; i < 50 && !existsSync(capture); i++) await Bun.sleep(20);
    const sent = JSON.parse(readFileSync(capture, 'utf8'));
    expect(sent.header).toBe('Authorization: Bearer private-test-token\n');
    expect(sent.args.join(' ')).not.toContain('private-test-token');
    expect(sent.args).toContain('--fail');
  });
});

test('staging and output stages retain context when the temporary directory is unavailable', async () => {
  await withHome(async home => {
    const bin = join(home, 'bin'); mkdirSync(bin);
    const realMktemp = Bun.which('mktemp', { PATH });
    writeFileSync(join(bin, 'mktemp'), `#!/bin/bash\nif [ "$#" = 0 ]; then exit 1; fi\nexec ${JSON.stringify(realMktemp)} "$@"\n`, { mode: 0o755 });
    expect(await invokeOutputStage(home, { PATH: `${bin}:${PATH}`, TEST_TOUCH_IDS: '[1]' })).toContain('FAKE-CONTEXT');
  });
});

test('full hook reports only the first identical block and does not wake the suppressed turn', async () => {
  const f = fixture();
  f.seed(1);
  let reports = 0;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    if (new URL(request.url).pathname === '/touch') reports++;
    return memoryWorker.fetch(request, f.env);
  } });
  try {
    await withHome(async home => {
      const env = { TEST_TOUCH_IDS: '[1]', EMBERVY_URL: `http://127.0.0.1:${server.port}`, EMBERVY_API_KEY: f.env.EMBERVY_API_KEY };
      expect(await invoke(home, 'same-session', env)).toContain('FAKE-CONTEXT');
      for (let i = 0; i < 50 && !row(f, 1).last_injected_at; i++) await Bun.sleep(20);
      expect(reports).toBe(1);
      expect(row(f, 1).last_injected_at).not.toBeNull();
      f.db.exec("UPDATE events_hot SET resting_since = 'resting-marker', last_injected_at = 'previous-marker'");
      expect(await invoke(home, 'same-session', env)).not.toContain('FAKE-CONTEXT');
      await Bun.sleep(300);
      expect(reports).toBe(1);
      expect(row(f, 1).resting_since).toBe('resting-marker');
      expect(row(f, 1).last_injected_at).toBe('previous-marker');
    });
  } finally { server.stop(true); f.db.close(); }
});

test("worker receives both variables and the current zero-based turn; sessions keep private separate snapshots", async () => {
  await withHome(async home => {
    await invoke(home);
    const first = captures(home)[0];
    expect(first.directory).toBe(join(cacheRoot(home), "session-A"));
    expect(first.counter).toBe(join(first.directory!, "turn"));
    expect(first.turn).toBe("0");
    expect(statSync(cacheRoot(home)).mode & 0o777).toBe(0o700);
    expect(statSync(first.directory!).mode & 0o777).toBe(0o700);
    expect(statSync(first.counter!).mode & 0o777).toBe(0o600);
    await invoke(home);
    const second = captures(home)[1];
    expect(second.directory).toBe(first.directory);
    expect(second.counter).toBe(first.counter);
    expect(second.turn).toBe("1");
    writeFileSync(join(first.directory!, "chunks.json"), JSON.stringify({ version: 1, shown: [["old.md#0", 1]] }));
    const newSession = await invoke(home, "session-B");
    const third = captures(home)[2];
    expect(third.directory).toBe(join(cacheRoot(home), "session-B"));
    expect(third.counter).not.toBe(first.counter);
    expect(third.turn).toBe("2");
    expect(newSession).toContain("⏰");
    // The old clock counter still resets; only the repeat counter continues.
    expect(readFileSync(join(home, "state/inlet-turn-counter"), "utf8").trim()).toBe("1");
    await invoke(home, "session-A");
    const resumed = captures(home)[3];
    expect(resumed.directory).toBe(first.directory);
    expect(resumed.turn).toBe("3");
    expect(resumed.future).toBe(false);
    expect(readFileSync(globalCounter(home), "utf8").trim()).toBe("3");
    expect(readdirSync(first.directory!).filter(name => /\.[A-Za-z0-9]{6}$/.test(name))).toEqual([]);
  });
});

test("invalid or missing session IDs never expose repeat variables or create a chunk directory", async () => {
  await withHome(async home => {
    for (const session of [null, "", "a/b", "..", "../escape", "a..b", "two words", "\u00e9", "a\nb", "a".repeat(101), 123, {}]) {
      await invoke(home, session, {
        INLET_COUNTER_FILE: join(home, "inherited-counter"), INLET_CHUNK_CACHE_DIR: join(home, "inherited-cache"),
      });
      expect(captures(home).at(-1)).toEqual({ counter: null, directory: null, turn: null, future: false });
      expect(existsSync(cacheRoot(home))).toBe(false);
      expect(existsSync(globalCounter(home))).toBe(false);
      expect(existsSync(join(home, "inherited-cache"))).toBe(false);
    }
  });
});

test("ASCII letters, digits, hyphen and underscore are accepted up to 100 characters", async () => {
  await withHome(async home => {
    const session = "Az09_-" + "x".repeat(94);
    await invoke(home, session);
    expect(captures(home)[0].directory).toBe(join(cacheRoot(home), session));
  });
});

test("concurrent double triggers retain their own snapshots and monotonically reserve turns", async () => {
  await withHome(async home => {
    await Promise.all(Array.from({ length: 3 }, () => invoke(home, "session-A", { TEST_WORKER_DELAY: "100" })));
    expect(captures(home).map(call => call.turn)).toEqual(["0", "1", "2"]);
    expect(new Set(captures(home).map(call => call.directory)).size).toBe(1);
  });
});

test("missing or malformed clock state does not rewind the independent repeat counter", async () => {
  await withHome(async home => {
    await invoke(home);
    const clock = join(home, "state/inlet-turn-counter");
    rmSync(clock);
    expect(await invoke(home)).toContain("⏰");
    writeFileSync(clock, "broken");
    expect(await invoke(home)).toContain("⏰");
    expect(captures(home).map(call => call.turn)).toEqual(["0", "1", "2"]);
  });
});

for (const [scope, run] of [["full hook", invoke], ["isolated worker launch", invokeWorkerStage]] as const)
test(`seven-day cleanup (${scope}) removes only expired session directories, never symlink targets`, async () => {
  await withHome(async home => {
    const root = cacheRoot(home);
    const stale = join(root, "stale");
    const fresh = join(root, "fresh");
    const active = join(root, "session-A");
    const outside = join(home, "outside");
    for (const path of [stale, fresh, active, outside]) mkdirSync(path, { recursive: true, mode: 0o700 });
    writeFileSync(join(outside, "keep"), "untouched");
    writeFileSync(join(stale, "chunks.json"), "{}");
    symlinkSync(outside, join(stale, "nested-link"));
    symlinkSync(outside, join(root, "root-link"));
    writeFileSync(join(root, "not-a-session"), "keep");
    const old = new Date(Date.now() - 8 * 86_400_000);
    const recent = new Date(Date.now() - 6 * 86_400_000);
    for (const path of [stale, active, outside, join(root, "not-a-session")]) utimesSync(path, old, old);
    utimesSync(fresh, recent, recent);
    await run(home);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(active)).toBe(true);
    expect(existsSync(join(root, "root-link"))).toBe(true);
    expect(readFileSync(join(outside, "keep"), "utf8")).toBe("untouched");
    expect(existsSync(join(root, "not-a-session"))).toBe(true);
  });
});

for (const [scope, run] of [["full hook", invoke], ["isolated worker launch", invokeWorkerStage]] as const)
for (const target of ["root", "session"]) test(`a symlink at the cache ${target} (${scope}) fails open without writing outside`, async () => {
  await withHome(async home => {
    const outside = join(home, "outside");
    mkdirSync(outside);
    mkdirSync(join(home, "state"));
    if (target === "root") symlinkSync(outside, cacheRoot(home));
    else {
      mkdirSync(cacheRoot(home));
      symlinkSync(outside, join(cacheRoot(home), "session-A"));
    }
    await run(home);
    expect(captures(home)[0].counter).toBeNull();
    expect(captures(home)[0].directory).toBeNull();
    expect(readdirSync(outside)).toEqual([]);
  });
});

test("isolated worker launch: stable private snapshots, continuing turns and invalid-ID fail-open", async () => {
  await withHome(async home => {
    for (const session of ["session-A", "session-A", "session-B", "session-A"]) {
      expect(await invokeWorkerStage(home, session)).toContain("FAKE-CONTEXT");
    }
    const calls = captures(home);
    expect(calls.map(call => call.turn)).toEqual(["0", "1", "2", "3"]);
    expect(calls[0].directory).toBe(join(cacheRoot(home), "session-A"));
    expect(calls[0].counter).toBe(join(calls[0].directory!, "turn"));
    expect(calls[0].directory).toBe(calls[1].directory);
    expect(calls[0].directory).toBe(calls[3].directory);
    expect(calls[0].directory).not.toBe(calls[2].directory);
    expect(statSync(calls[0].directory!).mode & 0o777).toBe(0o700);
    expect(statSync(calls[0].counter!).mode & 0o777).toBe(0o600);
    writeFileSync(join(calls[0].directory!, "chunks.json"), JSON.stringify({ version: 1, shown: [["old.md#0", 3]] }));
    await Promise.all(Array.from({ length: 3 }, () => invokeWorkerStage(home, "session-A", { TEST_WORKER_DELAY: "100" })));
    expect(captures(home).slice(4).map(call => call.turn)).toEqual(["4", "5", "6"]);
    expect(captures(home).every(call => !call.future)).toBe(true);
    for (const session of ["a/b", "..", "", "a".repeat(101)]) {
      expect(await invokeWorkerStage(home, session, { INLET_COUNTER_FILE: "foreign", INLET_CHUNK_CACHE_DIR: "foreign" })).toContain("FAKE-CONTEXT");
      expect(captures(home).at(-1)).toEqual({ counter: null, directory: null, turn: null, future: false });
    }
    expect(readdirSync(cacheRoot(home)).sort()).toEqual(["session-A", "session-B"]);
    expect(readFileSync(globalCounter(home), "utf8").trim()).toBe("6");
  });
});

for (const [scope, run] of [["full hook", invoke], ["isolated hook worker launch", invokeWorkerStage]] as const)
test(`real worker (${scope}) with a local archive suppresses old chunks on the second turn and survives session switches`, async () => {
  const hits = Array.from({ length: 8 }, (_, index) => ({
    filename: `excerpt-${index}.md`, chunkIndex: 0, content: `archive evidence ${index}`,
    score: 0.95 - index * 0.04, sources: ["rerank"],
  }));
  let available = hits.slice(0, 5);
  let searches = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (new URL(request.url).pathname !== "/search") return new Response("unexpected route", { status: 404 });
    expect((await request.json()).query).toBe("storage decision");
    searches++;
    return Response.json({ results: available });
  } });
  try {
    await withHome(async home => {
      const env = { RAG_URL: `http://127.0.0.1:${server.port}`, INLET_EXPAND: "0", INLET_TEMPORAL: "0", INLET_DIVERSITY: "0" };
      const first = await run(home, "session-A", env);
      expect(first).toContain("archive evidence 0");
      const saved = join(cacheRoot(home), "session-A/chunks.json");
      expect(JSON.parse(readFileSync(saved, "utf8")).shown).toHaveLength(5);
      available = hits.slice(0, 7);
      const second = await run(home, "session-A", env);
      expect(second).not.toContain("archive evidence 0");
      expect(second).toContain("archive evidence 5");
      expect(second).toContain("archive evidence 6");
      expect(second).toContain("## Chronicle (RAG)"); // Not merely hook whole-block dedupe.
      // Four excerpts, not five: an identical block would be dropped by the hook's own
      // whole-block dedupe, which is shared by the house and not what this test is about.
      available = hits.slice(0, 4);
      expect(await run(home, "session-B", env)).toContain("archive evidence 0");
      available = hits;
      const resumed = await run(home, "session-A", env);
      expect(resumed).not.toContain("archive evidence 0");
      expect(resumed).not.toContain("archive evidence 5");
      expect(resumed).toContain("archive evidence 7");
      const shown = JSON.parse(readFileSync(saved, "utf8")).shown;
      expect(shown).toContainEqual(["excerpt-0.md#0", 0]);
      expect(shown).toContainEqual(["excerpt-5.md#0", 1]);
      expect(shown).toContainEqual(["excerpt-7.md#0", 3]);
      expect(searches).toBe(4);
    }, true);
  } finally { server.stop(true); }
}, 30_000);

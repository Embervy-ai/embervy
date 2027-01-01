import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveHead } from "./heads";

const dir = mkdtempSync(join(tmpdir(), "header-routing-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const previous = process.env.BRAIN_LOG_DIR;
process.env.BRAIN_LOG_DIR = dir;
// Keep the test log directory independent of other runtime imports in the same suite.
const runtime = "./brain.ts?header-routing";
const { enrichArchiveHeader, headerEnrichEnv }: typeof import("./brain") = await import(runtime).finally(() => {
  if (previous === undefined) delete process.env.BRAIN_LOG_DIR;
  else process.env.BRAIN_LOG_DIR = previous;
});

const env = {
  BRAIN_HEAD: "claude", BRAIN_HEAD_FILE: join(dir, "selection.json"),
  BRAIN_ENDPOINT: "http://127.0.0.1:8000/custom", BRAIN_API_KEY: "test-key",
  BRAIN_AGY_BIN: "/bin/test-client", BRAIN_AGY_GEMINI_DIR: "/config dir", BRAIN_AGY_APP_DATA_DIR: "/app data",
};

for (const [name, transport] of [
  ["claude", "pipe"], ["gpt", "api"], ["gpt", "pipe"], ["grok", "api"],
  ["kimi", "pipe"], ["glm", "pipe"], ["api", "api"], ["agy", "pipe"],
] as const) test(`child settings for ${name} over ${transport}`, () => {
  const head = resolveHead(name, env, transport);
  if (name === "gpt" && transport === "pipe") head.endpoint += "///";
  expect(headerEnrichEnv(head, env)).toEqual({
    EMBERVY_ENRICH_HEAD: name, EMBERVY_ENRICH_TRANSPORT: transport,
    EMBERVY_ENRICH_MODEL: head.model, EMBERVY_ENRICH_API_KEY: head.apiKey,
    EMBERVY_ENRICH_ENDPOINT: name === "gpt" ? "http://127.0.0.1:3041/v1/chat/completions" : head.endpoint,
    EMBERVY_ENRICH_TIMEOUT_S: "70",
    EMBERVY_ENRICH_MAX_CHARS: String(name === "api" ? 150_000 : Math.min(480_000, Math.floor(head.contextWindow * 1.5))),
    ...(name === "agy" ? {
      EMBERVY_ENRICH_AGY_BIN: "/bin/test-client", EMBERVY_ENRICH_AGY_GEMINI_DIR: "/config dir",
      EMBERVY_ENRICH_AGY_APP_DATA_DIR: "/app data",
    } : {}),
  });
});

test("the helper receives only the file argument and the active settings in its environment", async () => {
  const cmd = join(dir, "check.sh");
  const original = "# [Input]\nTHEMES=—\n---\nTranscript\n";
  writeFileSync(cmd, `#!/bin/bash
set -eu
[ "$#" = 1 ] && [ -f "$1" ] || exit 3
[ "$EMBERVY_BRAIN_SUBTURN" = 1 ]
[ "$EMBERVY_ENRICH_HEAD" = api ]
[ "$EMBERVY_ENRICH_TRANSPORT" = api ]
[ "$EMBERVY_ENRICH_ENDPOINT" = http://127.0.0.1:8000/custom ]
[ "$EMBERVY_ENRICH_API_KEY" = test-key ]
printf '# [Input]\\nTHEMES=%s\\n---\\nTranscript\\n' "$EMBERVY_ENRICH_MODEL" > "$1"
`, { mode: 0o700 });
  const head = { ...resolveHead("api", env), model: "live" };
  expect(await enrichArchiveHeader("input", original, { cmd, env, head })).toBe(original.replace("—", "live"));
  const startup = { ...env, BRAIN_HEAD: "api", BRAIN_MODEL: "configured" };
  expect(await enrichArchiveHeader("input", original, { cmd, env: startup })).toBe(original.replace("—", "configured"));
  writeFileSync(env.BRAIN_HEAD_FILE, JSON.stringify({ version: 1, head: "api", model: "saved", transport: "api", window: 100000 }));
  expect(await enrichArchiveHeader("input", original, { cmd, env })).toBe(original.replace("—", "saved"));
  const logs = readdirSync(dir).filter(name => name.endsWith(".jsonl")).map(name => readFileSync(join(dir, name), "utf8")).join("");
  expect(logs).toContain("archive_header_enriched");
  expect(logs).not.toContain(env.BRAIN_API_KEY);
});

test("enrichArchiveHeader falls back to original markdown when tmpdir is unavailable", async () => {
  const cmd = join(dir, "noop.sh");
  writeFileSync(cmd, "#!/bin/bash\nexit 0\n", { mode: 0o700 });
  const original = "# [Input]\nTHEMES=—\n---\nTranscript\n";
  const prevTmp = process.env.TMPDIR;
  process.env.TMPDIR = join(dir, "missing-tmp-dir", "nested");
  try {
    expect(await enrichArchiveHeader("unwritable-tmp", original, { cmd, env })).toBe(original);
  } finally {
    if (prevTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmp;
  }
});

test("a provider that never answers does not hold the cut", () => {
  const bin = mkdtempSync(join(dir, "bin-")), file = join(bin, "session.md");
  const original = "# [Input] [DATE: 2026-12-22]\n\nSESSION=1\nTHEMES=—\nSUMMARY=—\nEMOTIONAL_ARC=—\nKEY_MOMENTS=—\nDYNAMIC=—\n---\nTranscript\n";
  writeFileSync(file, original);
  writeFileSync(join(bin, "claude"), '#!/bin/bash\n[ "$1" = --help ] && { echo --agents; exit 0; }\nexec sleep 30\n', { mode: 0o755 });
  // Same tool, shorter patience.
  writeFileSync(join(bin, "timeout"), '#!/bin/bash\nshift\nexec /usr/bin/timeout 1 "$@"\n', { mode: 0o755 });
  const started = Date.now();
  const run = Bun.spawnSync(["bash", join(import.meta.dir, "../Claude/scripts/enrich-header.sh"), file], {
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: bin, EMBERVY_HOME: join(import.meta.dir, "..") }, stdout: "ignore", stderr: "ignore", timeout: 15_000 });
  expect(run.exitCode).not.toBe(0);
  expect(Date.now() - started).toBeLessThan(12_000);
  expect(readFileSync(file, "utf8")).toBe(original);
}, 20_000);

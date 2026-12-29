import { afterAll, expect, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The doctor names two things a house would otherwise notice only when Claude stops answering:
// the end of the stored sign-in and an old Claude Code program.
const homes: string[] = [];
afterAll(() => homes.forEach(home => rmSync(home, { recursive: true, force: true })));
const DAY = 86_400_000;

function run(options: { endsIn?: number; token?: boolean; age?: number; installed?: string; stable?: string | null; offline?: boolean; config?: boolean; fileToken?: string; harness?: string }) {
  const home = mkdtempSync(join(tmpdir(), "doctor-age-"));
  homes.push(home);
  mkdirSync(join(home, "bin"));
  mkdirSync(join(home, "Brain"));
  const config = join(home, options.config ? "profile" : ".claude");
  mkdirSync(config);
  writeFileSync(join(home, "Brain/brain.env"), `BRAIN_INLET=false\n${options.config ? `CLAUDE_CONFIG_DIR=${config}\n` : ""}`);
  writeFileSync(join(home, ".env"), `EMBERVY_HARNESS=${options.harness ?? "brain"}\n${options.config && options.harness ? `CLAUDE_CONFIG_DIR=${config}\n` : ""}`);
  if (options.fileToken) appendFileSync(join(home, options.fileToken), "CLAUDE_CODE_OAUTH_TOKEN=private-test-token\n");
  if (options.endsIn !== undefined) {
    writeFileSync(join(config, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "private-test-token", refreshTokenExpiresAt: Date.now() + options.endsIn * DAY + 60_000 } }));
  }
  if (options.installed) {
    writeFileSync(join(home, "bin/claude"), `#!/bin/sh\necho "${options.installed} (Claude Code)"\n`);
    chmodSync(join(home, "bin/claude"), 0o755);
  }
  // The clock and the registry belong to the fixture; everything else is the doctor as shipped.
  const preload = join(home, "preload.ts");
  writeFileSync(preload, `
    import * as fs from "node:fs"; import { mock } from "bun:test";
    const real = { ...fs };
    mock.module("node:fs", () => ({ ...real, statSync: (path: any, ...rest: any[]) => {
      const found: any = (real.statSync as any)(path, ...rest);
      if (String(path).endsWith("/bin/claude")) Object.defineProperty(found, "ctimeMs", { value: Date.now() - ${options.age ?? 0} * ${DAY} - 60000 });
      return found;
    } }));
    globalThis.fetch = (async (url: any) => {
      if (!String(url).startsWith("https://registry.npmjs.org/")) return new Response("", { status: 503 });
      console.error("REGISTRY");
      return ${options.stable === null ? 'new Response("", { status: 500 })' : `Response.json({ stable: ${JSON.stringify(options.stable ?? "2.1.352")}, latest: "9.9.9" })`};
    }) as any;`);
  const result = Bun.spawnSync([process.execPath, "--preload", preload, join(import.meta.dir, "embervy-doctor.ts"), "--json", ...(options.offline ? ["--offline"] : [])], {
    env: { PATH: `${join(home, "bin")}:/usr/bin:/bin`, HOME: home, EMBERVY_HOME: home, EMBERVY_DOCTOR_SKIP_CANARY: "1",
      ...(options.token ? { CLAUDE_CODE_OAUTH_TOKEN: "private-test-token" } : {}) },
  });
  const output = result.stdout.toString();
  expect(output + result.stderr.toString()).not.toContain("private-test-token");
  const checks: any[] = JSON.parse(output).checks;
  const find = (id: string) => checks.find(c => c.id === id);
  return { ends: find("claude.signin-ends"), age: find("claude.program-age"), asked: result.stderr.toString().includes("REGISTRY") };
}

test("the end of the Claude sign-in is named before it comes", () => {
  expect(run({ endsIn: 20 }).ends).toMatchObject({ status: "OK", detail: expect.stringContaining("20 days left") });
  const soon = run({ endsIn: 8 }).ends;
  expect(soon).toMatchObject({ status: "WARN", detail: expect.stringContaining("8 days left") });
  expect(soon.fix).toContain("claude auth login");
  expect(run({ endsIn: 1 }).ends.detail).toContain("1 day left");
  // Brain always starts Claude with the default profile, whatever its settings name.
  expect(run({ endsIn: 1, config: true }).ends.status).toBe("SKIP");
  expect(run({ endsIn: 1, config: true, harness: "claude-code" }).ends.detail).toContain("1 day left");
  // A token left in Brain's settings says nothing about a Claude Code house.
  expect(run({ endsIn: 1, fileToken: "Brain/brain.env", harness: "claude-code" }).ends.status).toBe("WARN");
  expect(run({ endsIn: 1e13 / DAY }).ends.status).toBe("SKIP"); // No date a calendar knows.
  expect(run({ endsIn: -3 }).ends).toMatchObject({ status: "WARN", detail: expect.stringContaining("ended on") });
  expect(run({}).ends.status).toBe("SKIP");
  expect(run({ endsIn: 1, token: true }).ends.status).toBe("SKIP");
  expect(run({ endsIn: 1, fileToken: "Brain/brain.env" }).ends.status).toBe("SKIP");
  expect(run({ endsIn: 1, fileToken: ".env" }).ends.status).toBe("SKIP");
}, 60_000);

test("a young program is fine and asks nobody; an old one is compared with the stable version", () => {
  expect(run({ installed: "2.1.322", age: 20 })).toMatchObject({ age: { status: "OK", detail: "installed 20 days ago" }, asked: false });
  const old = run({ installed: "2.1.322", age: 41 });
  expect(old).toMatchObject({ age: { status: "WARN", detail: expect.stringContaining("2.1.322 is 41 days old, 2.1.352 is out") }, asked: true });
  expect(old.age.fix).toContain("claude update");
  expect(run({ installed: "2.1.358", age: 41 }).age.status).toBe("OK");
  expect(run({ installed: "2.1.352", age: 41 }).age.status).toBe("OK");
}, 60_000);

test("without a program, a network or an answer the doctor says so and warns about nothing", () => {
  expect(run({}).age).toMatchObject({ status: "SKIP" });
  expect(run({ installed: "2.1.322", age: 41, offline: true })).toMatchObject({ age: { status: "SKIP" }, asked: false });
  expect(run({ installed: "2.1.322", age: 41, stable: null }).age).toMatchObject({ status: "SKIP" });
  expect(run({ installed: "2.1.322", age: 41, stable: "<b>1</b>" }).age).toMatchObject({ status: "SKIP" });
  expect(run({ installed: "2.1.322", age: -2 }).age).toMatchObject({ status: "SKIP" }); // The clock was set back.
}, 60_000);

import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Load no MCP servers in the headless canary so it cannot start a second app bridge.

const home = mkdtempSync(join(tmpdir(), "doctor-canary-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

function runCanary(...args: string[]) {
  const bin = join(home, "bin");
  mkdirSync(bin, { recursive: true });
  const calls = join(home, "calls");
  writeFileSync(calls, "");
  writeFileSync(join(bin, "claude"), `#!/bin/bash
printf '%s\\n' "$*" >> "${calls}"
printf 'cwd=%s\\n' "$PWD" >> "${calls}"
[ "$1" = "--version" ] && { echo "0.0.0 (fake)"; exit 0; }
echo OK
`);
  chmodSync(join(bin, "claude"), 0o755);

  const run = Bun.spawnSync(["bun", join(import.meta.dir, "embervy-doctor.ts"), ...args, "--json"], {
    cwd: home,
    env: { PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`, HOME: home, EMBERVY_HOME: home, EMBERVY_SUBSTRATE: "claude",
      REBOOT_REQUIRED_FILE: join(home, "reboot-required"), REBOOT_REQUIRED_PKGS_FILE: join(home, "reboot-required.pkgs") },
    stdout: "pipe",
    stderr: "pipe",
  });
  const report = JSON.parse(run.stdout.toString());
  const canary = report.checks.find((c: any) => c.id === "claude-headless");
  return { canary, lines: readFileSync(calls, "utf8").split("\n") };
}

test("offline mode skips the headless canary without sending a prompt", () => {
  const { canary, lines } = runCanary("--offline");
  expect(canary).toMatchObject({ status: "SKIP", detail: "not checked — offline" });
  expect(lines.some(line => line.startsWith("-p "))).toBe(false);
}, 30_000);

test("the headless canary starts without any MCP server", () => {
  const { canary, lines } = runCanary();
  expect(canary?.status).toBe("OK");

  const prompt = lines.find((l) => l.startsWith("-p "));
  expect(prompt).toBeDefined();
  expect(prompt).toContain("--strict-mcp-config");
  expect(prompt).toContain('--mcp-config {"mcpServers":{}}');
  // A SessionStart hook would consume the canary's single turn.
  expect(prompt).toContain("--setting-sources  --strict-mcp-config");
  // Each run would otherwise leave a session file in the shared temporary folder's project directory.
  expect(prompt).toContain("--no-session-persistence");
  const cwd = lines[lines.indexOf(prompt!) + 1];
  expect(cwd).toStartWith("cwd=/");
  expect(cwd).not.toBe(`cwd=${home}`);
}, 30_000);

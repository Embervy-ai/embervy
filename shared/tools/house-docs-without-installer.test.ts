import { expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { houseSources, installerImports, INSTALLER_DIR } from "./house-installer-boundary.spec";

const repo = resolve(import.meta.dir, "../..");

test("house documents load and render in a tree without the installer", () => {
  const copy = mkdtempSync(join(tmpdir(), "house-without-installer-"));
  try {
    for (const file of houseSources(repo)) {
      if (file.startsWith(INSTALLER_DIR) || !existsSync(join(repo, file))) continue;
      mkdirSync(dirname(join(copy, file)), { recursive: true });
      copyFileSync(join(repo, file), join(copy, file));
    }
    expect(existsSync(join(copy, "shared/tools/installer"))).toBe(false);
    // The copy is not a Git repository, so this also exercises the walk.
    const copied = houseSources(copy);
    expect(copied.length).toBeGreaterThan(100);
    expect(installerImports(copy, copied)).toEqual([]);
    const result = Bun.spawnSync([process.execPath, "--eval", `
      const docs = await import('./shared/tools/house-docs.ts');
      const scope = await import('./shared/scripts/house-scope.ts');
      const output = [];
      for (const harness of ['brain', 'claude-code']) {
        const { facts } = docs.collectFacts(process.cwd(), { owner: scope.ROOT_OWNER, queryUnits: false });
        facts.harness = harness;
        output.push([docs.renderHandbook(docs.handbookVars(facts), harness), docs.renderInfrastructure(facts), docs.renderCapabilities(facts)]);
      }
      console.log(JSON.stringify(output));
    `], { cwd: copy });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    const rendered = JSON.parse(result.stdout.toString());
    expect(rendered).toHaveLength(2);
    for (const [handbook, infrastructure, capabilities] of rendered) {
      expect(handbook).toContain("# How to live in this house");
      expect(handbook).not.toContain("## You run in a sandbox");
      expect(infrastructure).toContain("INFRASTRUCTURE");
      expect(capabilities).toContain("# What this house can do");
      for (const document of [handbook, infrastructure, capabilities]) expect(document.length).toBeGreaterThan(100);
    }
  } finally { rmSync(copy, { recursive: true, force: true }); }
}, 30_000);

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { houseSources, installerImports } from "./house-installer-boundary.spec";

const repo = resolve(import.meta.dir, "../..");

// The house is also shipped without the installer: the open repository, a house built by
// hand, and an older house after an update. There are no exceptions outside the installer's
// own directory; in particular, house-docs.test.ts must remain a house-only test.
test("house sources never import the installer", () => {
  const files = houseSources(repo);
  expect(files.length).toBeGreaterThan(100);
  expect(installerImports(repo, files)).toEqual([]);
});

test("the boundary scanner rejects static, dynamic, require, re-export and type-only edges", () => {
  const root = mkdtempSync(join(tmpdir(), "house-boundary-"));
  try {
    const imports = [
      'import { owner } from "./installer/steps/layout";',
      'export { owner } from "./installer/steps/layout";',
      'const owner = import("./installer/steps/layout");',
      'const owner = require("./installer/steps/layout");',
      'import type { HouseOwner } from "./installer/steps/layout";',
      'export type { HouseOwner } from "./installer/steps/layout";',
      '#!/usr/bin/env bun\nimport { owner } from "./installer/steps/layout";',
    ];
    mkdirSync(join(root, "shared/tools"), { recursive: true });
    for (const source of imports) {
      writeFileSync(join(root, "shared/tools/probe.ts"), source);
      expect(installerImports(root, ["shared/tools/probe.ts"])).toEqual(["shared/tools/probe.ts: ./installer/steps/layout"]);
    }
    writeFileSync(join(root, "shared/tools/probe.ts"), '#!/usr/bin/env bun\nimport { owner } from "../scripts/house-scope";');
    expect(installerImports(root, ["shared/tools/probe.ts"])).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("without Git the product folders are walked", () => {
  const root = mkdtempSync(join(tmpdir(), "house-sources-"));
  try {
    for (const dir of ["shared/tools", "shared/node_modules/pkg", "Brain", "state"]) mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, "shared/tools/a.ts"), "");
    writeFileSync(join(root, "shared/node_modules/pkg/b.ts"), "");
    writeFileSync(join(root, "Brain/c.ts"), "");
    writeFileSync(join(root, "state/d.ts"), "");
    expect(houseSources(root).sort()).toEqual(["Brain/c.ts", "shared/tools/a.ts"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

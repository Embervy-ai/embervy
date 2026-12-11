import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { ClaudePipe } from "./claude-pipe";
import type { HeadPipe } from "./pipe-seam";

const members = [
  "start", "stop", "send", "steer", "canSteer", "steeringTurnNumber",
  "isAlive", "isBusy", "hasOpenTurn", "currentTurnIsSend", "currentTurnNumber",
  "brainVisibleTokens", "appliedSettings", "setEffort", "setModel", "flushUsage",
] as const satisfies readonly (keyof HeadPipe)[];

test("ClaudePipe is assignable to the Brain pipe seam", async () => {
  // The typed assignment is also a compile-time contract when typechecked.
  // No subprocess is needed to check the surface and the initial state.
  const pipe: HeadPipe = new ClaudePipe({
    model: "test-model", systemPrompt: "fixture", cwd: import.meta.dir,
    settingsPath: "{}", settingSources: "",
  });
  for (const member of members) expect(typeof pipe[member]).toBe("function");
  expect(pipe.isAlive()).toBe(false);
  expect(pipe.isBusy()).toBe(false);
  expect(pipe.hasOpenTurn()).toBe(false);
  expect(pipe.canSteer()).toBe(false);
  expect(pipe.currentTurnIsSend()).toBe(false);
  expect(pipe.currentTurnNumber()).toBe(0);
  expect(pipe.steeringTurnNumber()).toBe(1);
  expect(pipe.brainVisibleTokens()).toBe(0);
  expect(await pipe.appliedSettings()).toEqual({ ok: false, error: "pipe not running" });
});

function expectSingleConstructionSite(source: string): void {
  // Match tokens rather than line layout; reject concrete annotations, casts,
  // aliases, additional constructors, and namespace-qualified class references.
  expect(source.match(/\bClaudePipe\b/g)).toHaveLength(2);
  expect(source).toMatch(/\bimport\s*\{[^}]*\bClaudePipe\s*(?=[,}])[^}]*\}\s*from\s*["']\.\/claude-pipe["']/);
  // The factory may choose between pipes by head; the Claude pipe is still built only there, from the unchanged options.
  expect(source).toMatch(/\bfunction\s+createHeadPipe\s*\([^)]*\boptions\s*:\s*PipeOptions\b[^)]*\)\s*:\s*HeadPipe\s*\{[\s\S]*?\breturn\s+new\s+ClaudePipe\s*\(\s*options\s*\)\s*;?\s*\}/);
}

test("Brain requires ClaudePipe only at the construction site", () => {
  const source = readFileSync(new URL("./brain.ts", import.meta.url), "utf8");
  expectSingleConstructionSite(source);
  // The second pipe follows the same rule: one import, one construction.
  expect(source.match(/\bAgyPipe\b/g)).toHaveLength(2);
});

test("the construction-site guard tolerates whitespace and rejects concrete type leaks", () => {
  const source = `import { ClaudePipe } from "./claude-pipe";
    function createHeadPipe ( options : PipeOptions ) : HeadPipe {
      return new ClaudePipe ( options ) ;
    }`;
  expectSingleConstructionSite(source.replace(/\s+/g, "\n\t"));
  for (const leak of [
    "let pipe: ClaudePipe;",
    "const pipes = new WeakMap<ClaudePipe, string>();",
    "const pipe = value as ClaudePipe;",
    "const pipe = new ClaudePipe(options);",
  ]) expect(() => expectSingleConstructionSite(`${source}\n${leak}`)).toThrow();
});

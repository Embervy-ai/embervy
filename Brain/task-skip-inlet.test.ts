import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";

test("background task completion announcements skip the pre-turn inlet", () => {
  const src = readFileSync(new URL("./brain.ts", import.meta.url), "utf8");
  const start = src.indexOf("const taskRegistry = new TaskRegistry(");
  const end = src.indexOf("});", start);
  expect(start).toBeGreaterThan(-1);
  const block = src.slice(start, end);
  expect(block).toContain('text: `[task] ${buildCompletionMessage(task, opts)}`');
  expect(block).toContain("skipInlet: true");
});

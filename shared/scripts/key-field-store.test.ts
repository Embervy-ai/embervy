import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { keyFieldDirectory } from "./key-field-dir";
import { putKeyField, getKeyField, readKeyField } from "./key-field-store";

test("directory defaults to the installed app and relative overrides use cwd", () => {
  expect(keyFieldDirectory({})).toBe(resolve(import.meta.dir, "../../Claude/app/data/key-field"));
  expect(keyFieldDirectory({ EMBERVY_APP_DATA_DIR: "relative/data" })).toBe(resolve("relative/data/key-field"));
  expect(keyFieldDirectory({ EMBERVY_APP_DATA_DIR: "" })).toBe(keyFieldDirectory({}));
});
test("reads enforce seven days without a subsequent write", () => {
  const dir = mkdtempSync(join(tmpdir(), "key-field-expiry-"));
  try {
    const id = putKeyField(dir, "CANARY-expired");
    const past = new Date(Date.now() - 8 * 86400000);
    utimesSync(join(dir, id), past, past);
    expect(readFileSync(join(dir, id), "utf8")).toBe("CANARY-expired");
    expect(getKeyField(dir, id)).toBeNull();
    expect(() => readKeyField(dir, id)).toThrow("expired");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("storage removes exactly one trailing line ending and no other whitespace", () => {
  const dir = mkdtempSync(join(tmpdir(), "key-field-ending-"));
  try {
    for (const ending of ["\n", "\r\n", "\r"]) {
      const value = "  CANARY-whitespace\ninternal \t\n";
      expect(getKeyField(dir, putKeyField(dir, value + ending))).toBe(value);
    }
    expect(getKeyField(dir, putKeyField(dir, " value \t"))).toBe(" value \t");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

import { test, expect, afterEach } from "bun:test";
import { mkdtempSync, rmSync, existsSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { putKeyField, getKeyField, dropKeyField, textWithMark, keyFieldMark, KEY_FIELD_MARK, KEY_FIELD_MAX_BYTES } from "./key-field";
const roots: string[] = [];
const fresh = () => { const root = mkdtempSync(join(tmpdir(), "key-field-")); roots.push(root); return join(root, "store"); };
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
test("private storage preserves the exact value and only the mark enters text", () => {
  const dir = fresh(), value = " CANARY-key-field\nsecond line ";
  const id = putKeyField(dir, value);
  expect(id).toMatch(/^[a-f0-9]{12}$/);
  expect(getKeyField(dir, id)).toBe(value);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(statSync(join(dir, id)).mode & 0o777).toBe(0o600);
  expect(textWithMark(" Message ", id)).toBe(`Message\n\n${keyFieldMark(id)}`);
  expect(textWithMark(" ", id)).toBe(keyFieldMark(id));
  expect([...textWithMark("Message", id).matchAll(KEY_FIELD_MARK)][0][1]).toBe(id);
  expect(textWithMark("Message", id)).not.toContain(value);
});
test("invalid values do not create a directory, including UTF-8 byte overflow", () => {
  const dir = fresh();
  for (const value of ["", "x".repeat(KEY_FIELD_MAX_BYTES + 1), "é".repeat(KEY_FIELD_MAX_BYTES)]) expect(() => putKeyField(dir, value)).toThrow();
  expect(existsSync(dir)).toBe(false);
  expect(getKeyField(dir, putKeyField(dir, "x".repeat(KEY_FIELD_MAX_BYTES)))?.length).toBe(KEY_FIELD_MAX_BYTES);
});
test("invalid ids cannot read or delete even an existing traversal target", () => {
  const dir = fresh(); putKeyField(dir, "value");
  writeFileSync(join(dir, "..", "outside"), "CANARY-outside");
  for (const id of ["../outside", "ABCDEF123456", "abcdef123456\n", "", "a".repeat(13)]) {
    expect(getKeyField(dir, id)).toBeNull(); expect(dropKeyField(dir, id)).toBe(false);
  }
  expect(existsSync(join(dir, "..", "outside"))).toBe(true);
});
test("put prunes values older than seven days, preserves young and unrelated files; drop deletes", () => {
  const dir = fresh(), old = putKeyField(dir, "old"), young = putKeyField(dir, "young");
  const past = new Date(Date.now() - 8 * 86400000);
  utimesSync(join(dir, old), past, past);
  writeFileSync(join(dir, "unrelated"), "keep");
  putKeyField(dir, "new");
  expect(getKeyField(dir, old)).toBeNull(); expect(getKeyField(dir, young)).toBe("young");
  expect(existsSync(join(dir, "unrelated"))).toBe(true);
  expect(dropKeyField(dir, young)).toBe(true); expect(getKeyField(dir, young)).toBeNull();
});

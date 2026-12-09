import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, lstatSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const KEY_FIELD_MAX_BYTES = 16 * 1024;
export const KEY_FIELD_KEEP_DAYS = 7;
const ID = /^[a-f0-9]{12}$(?![\s\S])/;
export const KEY_FIELD_MARK = /\[Key field · ([a-f0-9]{12})\]/g;
export function keyFieldMark(id: string): string {
  if (!ID.test(id)) throw new Error("Invalid key field id");
  return `[Key field · ${id}]`;
}
export function textWithMark(text: string, id: string): string {
  return text.trim() ? `${text.trim()}\n\n${keyFieldMark(id)}` : keyFieldMark(id);
}
export function putKeyField(dir: string, value: string): string {
  if (typeof value !== "string") throw new Error("Invalid key field value");
  value = value.replace(/(?:\r\n|\n|\r)$/, "");
  if (!value.length) throw new Error("Key field is empty");
  if (Buffer.byteLength(value, "utf8") > KEY_FIELD_MAX_BYTES) throw new Error("Key field is too large");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  pruneKeyFields(dir);
  const id = randomBytes(6).toString("hex");
  writeFileSync(join(dir, id), value, { mode: 0o600, flag: "wx" });
  return id;
}
export function readKeyField(dir: string, id: string): string {
  if (!ID.test(id)) throw new Error("Unknown key field id");
  const file = join(dir, id);
  let stat;
  try { stat = lstatSync(file); } catch { throw new Error("Unknown key field id"); }
  if (!stat.isFile()) throw new Error("Unknown key field id");
  if (Date.now() - stat.mtimeMs > KEY_FIELD_KEEP_DAYS * 86400000) throw new Error("Key field value expired");
  try { return readFileSync(file, "utf8"); } catch { throw new Error("Key field value could not be read"); }
}
export function getKeyField(dir: string, id: string): string | null {
  try { return readKeyField(dir, id); } catch { return null; }
}
export function dropKeyField(dir: string, id: string): boolean {
  if (!ID.test(id)) return false;
  try { unlinkSync(join(dir, id)); return true; } catch { return false; }
}
export function pruneKeyFields(dir: string, now = Date.now()): number {
  let gone = 0;
  let names: string[];
  try { names = readdirSync(dir); } catch { return 0; }
  for (const id of names) {
    if (!ID.test(id)) continue;
    try {
      if (now - lstatSync(join(dir, id)).mtimeMs > KEY_FIELD_KEEP_DAYS * 86400000) {
        unlinkSync(join(dir, id)); gone++;
      }
    } catch {}
  }
  return gone;
}

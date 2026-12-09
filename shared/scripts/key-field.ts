#!/usr/bin/env bun
import { readFileSync, statSync, lstatSync, realpathSync, openSync, closeSync, writeFileSync, fchmodSync, fchownSync, renameSync, unlinkSync, fstatSync, constants } from "node:fs";
import { join, dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { envLine, envLineKey } from "./env-file";
import { putKeyField, readKeyField, dropKeyField, keyFieldMark, KEY_FIELD_MAX_BYTES } from "./key-field-store";
import { keyFieldDirectory } from "./key-field-dir";
export { keyFieldDirectory } from "./key-field-dir";

function validName(name: string) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$(?![\s\S])/.test(name || "")) throw new Error("Invalid variable name");
}
function offer(file: string, dir: string): string {
  const st = lstatSync(file);
  if (!st.isFile()) throw new Error("Expected a regular file");
  if (st.size > KEY_FIELD_MAX_BYTES) throw new Error("Key field is too large");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) throw new Error("Expected a regular file");
    if (opened.size > KEY_FIELD_MAX_BYTES) throw new Error("Key field is too large");
    return keyFieldMark(putKeyField(dir, readFileSync(fd, "utf8")));
  } finally { closeSync(fd); }
}
const USAGE = "Usage: key-field read <id> | set-env <id> <file> <NAME> | run <id> <NAME> -- <command> [args...] | offer <file> | drop <id>";
export function runKeyField(args: string[], dir = keyFieldDirectory()): string {
  const [command, id, file, name] = args;
  if (command === "offer") {
    if (args.length !== 2) throw new Error("Usage: key-field offer <file>");
    return offer(id, dir);
  }
  if (command === "drop") {
    if (args.length !== 2) throw new Error("Usage: key-field drop <id>");
    if (!dropKeyField(dir, id)) throw new Error("Unknown key field id");
    return "Dropped.";
  }
  if (command === "read") {
    if (args.length !== 2) throw new Error("Usage: key-field read <id>");
    return readKeyField(dir, id || "");
  }
  if (command === "run") {
    if (args[3] !== "--" || args.length < 5) throw new Error("Usage: run <id> <NAME> -- <command> [args...]");
    validName(file);
  } else if (command === "set-env") {
    if (args.length !== 4) throw new Error("Usage: key-field set-env <id> <file> <NAME>");
    validName(name);
  } else {
    throw new Error(USAGE);
  }
  const value = readKeyField(dir, id || "");
  if (command === "run") {
    if (value.includes("\0")) throw new Error("A value containing a null byte cannot be used in an environment variable");
    const child = spawnSync(args[4], args.slice(5), { env: { ...process.env, [file]: value }, stdio: "inherit" });
    if (child.error) throw new Error("Command could not be started");
    process.exitCode = child.status ?? 1;
    return "";
  }
  if (command === "set-env" && args.length === 4) {
    if (/[\r\n]/.test(value)) throw new Error("Multiline values cannot be written to an env file");
    const assignment = envLine(name, value);
    const target = realpathSync(file), st = statSync(target);
    if (!st.isFile()) throw new Error("Expected an env file");
    const original = readFileSync(target, "utf8");
    let found = false;
    // Keep each line's terminator, position and export prefix, including duplicates.
    let updated = original.replace(/([^\r\n]*)(\r\n|\n|\r|$)/g, (whole, line, ending) => {
      if (envLineKey(line) !== name) return whole;
      found = true;
      return (/^\s*export\s+/.test(line) ? "export " : "") + assignment + ending;
    });
    if (!found) {
      const ending = original.match(/\r\n|\n|\r/)?.[0] || "\n";
      updated += (updated && !/[\r\n]$/.test(updated) ? ending : "") + assignment + ending;
    }
    const temp = join(dirname(target), `.key-field-${randomBytes(8).toString("hex")}`);
    let fd: number | undefined;
    try {
      fd = openSync(temp, "wx", 0o600);
      writeFileSync(fd, updated);
      if (!process.geteuid || process.geteuid() === 0 || (st.uid === process.geteuid() && st.gid === process.getegid?.())) fchownSync(fd, st.uid, st.gid);
      fchmodSync(fd, st.mode & 0o7777);
      closeSync(fd); fd = undefined;
      renameSync(temp, target);
    } finally {
      if (fd !== undefined) closeSync(fd);
      try { unlinkSync(temp); } catch {}
    }
    if (st.mode & 0o044) console.error("Warning: env file is readable by group or others; permissions were preserved.");
    return `${name} set in ${file} (${Buffer.byteLength(value, "utf8")} bytes).`;
  }
  throw new Error(USAGE);
}
if (import.meta.main) {
  try { const output = runKeyField(process.argv.slice(2)); if (output) process.stdout.write(output + "\n"); }
  catch (error) {
    const err = error as Error & { code?: string };
    console.error(err.code === "ENOENT" ? "File not found." : err.code ? "File operation failed." : err.message);
    process.exitCode = 1;
  }
}

import { constants as C, closeSync, fstatSync, fsyncSync, lchownSync, lstatSync, mkdirSync,
  openSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { probeOptions, runCommand, type CommandRunner } from "./house-owner-command";
import { createHash, randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import type { Change, Entry } from "./house-owner-policy";

export function account(database: "passwd" | "group", id: number, run: CommandRunner = runCommand): string | null {
  // getent uses the host's NSS configuration, including directory-backed accounts.
  // Never interpret a missing executable, timeout, or database error as absence.
  const r = run("/usr/bin/getent", [database, String(id)], probeOptions);
  if (r.error || (r.status !== 0 && r.status !== 2)) throw new Error(`NSS ${database} lookup failed for ${id}.`);
  if (r.status === 2 && !r.stdout.trim()) return null;
  const fields = r.stdout.trim().split(":");
  if (r.status !== 0 || fields.length < 4 || fields[2] !== String(id) || !fields[0]) {
    throw new Error(`Invalid NSS ${database} result for ${id}.`);
  }
  return fields[0];
}
export function cachedAccounts() {
  const cache = new Map<string, string | null>();
  return (db: "passwd" | "group", id: number) => {
    const key = `${db}:${id}`;
    if (!cache.has(key)) cache.set(key, account(db, id));
    return cache.get(key)!;
  };
}
export function resolveHouse(script: string, explicit?: string): string {
  const home = realpathSync(resolve(dirname(realpathSync(script)), "../.."));
  if (explicit !== undefined && (!explicit.trim() || realpathSync(explicit) !== home)) {
    throw new Error("EMBERVY_HOME and the tool location do not identify the same house; run the tool installed in that house.");
  }
  if (home === "/") throw new Error("The filesystem root cannot be a house.");
  if (!["Brain", "Claude"].some(name => {
    try { return lstatSync(join(home, name)).isDirectory(); } catch { return false; }
  })) throw new Error("The tool is not installed in a house (Brain or Claude directory missing).");
  return home;
}
export function parents(home: string): string[] {
  const result = [home];
  while (result.at(-1) !== "/") result.push(dirname(result.at(-1)!));
  return result;
}
export function snapshot(path: string, s: ReturnType<typeof lstatSync>): Entry {
  return { path, uid: Number(s.uid), gid: Number(s.gid), mode: Number(s.mode), dev: Number(s.dev), ino: Number(s.ino),
    directory: s.isDirectory(), symlink: s.isSymbolicLink(), nlink: Number(s.nlink) };
}
export function decodePath(encoded: string): Buffer {
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.toString("base64") !== encoded || bytes.includes(0) || bytes[0] === 47
    || (bytes.length && bytes.toString("binary").split("/").some(c => !c || c === "." || c === ".."))) {
    throw new Error("Invalid relative path in ownership journal.");
  }
  return bytes;
}
export function displayPath(home: string, encoded: string): string {
  const bytes = decodePath(encoded);
  const text = bytes.toString("utf8");
  return JSON.stringify(home + (bytes.length ? "/" + text : ""))
    + (Buffer.from(text).equals(bytes) ? "" : ` (relative bytes base64: ${encoded})`);
}
const fdPath = (fd: number, leaf?: Buffer): Buffer => Buffer.concat([
  Buffer.from(`/proc/self/fd/${fd}`), ...(leaf ? [Buffer.from("/"), leaf] : []),
]);
const openDir = (path: string | Buffer) => openSync(path, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);

/** Linux directory descriptors anchor every traversal. Intermediate symlinks
 * are rejected, directory devices checked, and only lchown is used on leaves. */
export class HouseTree {
  readonly fd: number;
  readonly dev: number;
  constructor(readonly home: string) {
    this.fd = openDir(home);
    this.dev = Number(fstatSync(this.fd).dev);
  }
  close() { closeSync(this.fd); }
  scan(): Entry[] {
    const result: Entry[] = [];
    const visit = (fd: number, relative: Buffer) => {
      const s = fstatSync(fd);
      if (Number(s.dev) !== this.dev) return;
      result.push(snapshot(relative.toString("base64"), s));
      for (const rawName of readdirSync(`/proc/self/fd/${fd}`, { encoding: "buffer" })) {
        // Bun may expose a Uint8Array here; normalize before base64 encoding.
        const name = Buffer.from(rawName);
        const rel = relative.length ? Buffer.concat([relative, Buffer.from("/"), name]) : name;
        const path = fdPath(fd, name);
        const stat = lstatSync(path);
        if (Number(stat.dev) !== this.dev) continue;
        if (stat.isDirectory()) {
          const child = openDir(path);
          try {
            const current = fstatSync(child);
            if (current.dev !== stat.dev || current.ino !== stat.ino) throw new Error("Directory changed during scan; retry in a quiet tree.");
            visit(child, rel);
          } finally { closeSync(child); }
        } else result.push(snapshot(rel.toString("base64"), stat));
      }
    };
    visit(this.fd, Buffer.alloc(0));
    return result;
  }
  private withParent<T>(entry: Entry, fn: (path: Buffer, root: boolean) => T): T {
    const bytes = decodePath(entry.path);
    if (!bytes.length) return fn(fdPath(this.fd), true);
    const parts = bytes.toString("binary").split("/").map(p => Buffer.from(p, "binary"));
    let fd = this.fd;
    const opened: number[] = [];
    try {
      for (const part of parts.slice(0, -1)) {
        fd = openDir(fdPath(fd, part));
        opened.push(fd);
        if (Number(fstatSync(fd).dev) !== this.dev) throw new Error("Filesystem boundary changed; refusing entry.");
      }
      return fn(fdPath(fd, parts.at(-1)!), false);
    } finally { for (const handle of opened.reverse()) closeSync(handle); }
  }
  stat(entry: Entry): Entry {
    return this.withParent(entry, (path, root) => snapshot(entry.path, root ? fstatSync(this.fd) : lstatSync(path)));
  }
  chown(entry: Entry, uid: number, gid: number) {
    this.withParent(entry, (path, root) => {
      const now = root ? fstatSync(this.fd) : lstatSync(path);
      if (Number(now.dev) !== entry.dev || Number(now.ino) !== entry.ino || Number(now.dev) !== this.dev
        || Number(now.uid) !== entry.uid || Number(now.gid) !== entry.gid || Number(now.mode) !== entry.mode
        || Number(now.nlink) !== entry.nlink || (Number(now.mode) & 0o6000)) {
        throw new Error("Entry identity, ownership, or mode changed; refusing entry.");
      }
      // The root fd is a procfs symlink: use its real descriptor, never lchown that link.
      if (root) {
        // fchown does not change modes on ordinary directories.
        fchownSync(this.fd, uid, gid);
      } else lchownSync(path, uid, gid);
    });
  }
}
import { fchownSync } from "node:fs";

// Outside the repair tree: no bootstrap chown of state/ and no rollback record
// can become writable by the orphaned owner after back restores the house.
const JOURNAL_ROOT = "/var/lib/embervy-owner-repair";
export function journalBase(home: string): string {
  return join(JOURNAL_ROOT, createHash("sha256").update(home).digest("hex"));
}
function privateDirectory(path: string, create: boolean) {
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }); } catch (e: any) { if (e.code !== "EEXIST") throw e; }
  }
  const s = lstatSync(path);
  if (!s.isDirectory() || s.uid !== 0 || (s.mode & 0o077)) throw new Error(`Unsafe journal directory: ${path}`);
}
function secureJournalBase(home: string, create: boolean) {
  // System ancestors may be readable, but must not be symlinks or writable by other users.
  for (const path of ["/", "/var", "/var/lib"]) {
    const s = lstatSync(path);
    if (!s.isDirectory() || s.uid !== 0 || (s.mode & 0o022)) throw new Error(`Unsafe journal ancestor: ${path}`);
  }
  privateDirectory(JOURNAL_ROOT, create);
  privateDirectory(journalBase(home), create);
}
/** Timestamps of rollback lists kept for this house; null when the directory exists but cannot be read. */
export function listJournals(home: string): string[] | null {
  try {
    return readdirSync(journalBase(home)).filter(name => /^\d{4}-\d{2}-\d{2}T[\d-]+Z-[a-f0-9]{12}$/.test(name)).sort();
  } catch (e: any) { return e?.code === "ENOENT" ? [] : null; }
}
export function saveJournal(home: string, changes: Change[]): string {
  secureJournalBase(home, true);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomBytes(6).toString("hex");
  const directory = join(journalBase(home), stamp);
  mkdirSync(directory, { mode: 0o700 });
  privateDirectory(directory, false);
  const file = join(directory, "manifest.json");
  const fd = openSync(file, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
  try {
    const s = fstatSync(fd);
    if (s.uid !== 0 || (s.mode & 0o777) !== 0o600) throw new Error("Journal must be root-owned and mode 0600.");
    writeFileSync(fd, JSON.stringify({ version: 1, home, changes }) + "\n");
    fsyncSync(fd);
  } finally { closeSync(fd); }
  for (const path of [directory, journalBase(home), JOURNAL_ROOT, "/var/lib"]) {
    const dir = openDir(path);
    try { fsyncSync(dir); } finally { closeSync(dir); }
  }
  return file;
}
export function loadJournal(home: string, stamp: string): Change[] {
  if (!/^\d{4}-\d{2}-\d{2}T[\d-]+Z-[a-f0-9]{12}$/.test(stamp)) throw new Error("Invalid journal timestamp.");
  secureJournalBase(home, false);
  const directory = join(journalBase(home), stamp);
  privateDirectory(directory, false);
  const fd = openSync(join(directory, "manifest.json"), C.O_RDONLY | C.O_NOFOLLOW);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.uid !== 0 || (s.mode & 0o777) !== 0o600 || s.nlink !== 1) throw new Error("Unsafe journal file.");
    return parseJournal(readFileSync(fd, "utf8"), home);
  } finally { closeSync(fd); }
}
export function parseJournal(text: string, home: string): Change[] {
  const doc = JSON.parse(text);
  if (doc.version !== 1 || doc.home !== home || !Array.isArray(doc.changes)) throw new Error("Journal belongs to a different house or version.");
  const seen = new Set<string>();
  for (const c of doc.changes) {
    const b = c?.before;
    if (!b || typeof b.path !== "string" || seen.has(b.path)
      || ![b.uid, b.gid, b.mode, b.dev, b.ino, b.nlink, c.uid, c.gid].every(n => Number.isSafeInteger(n) && n >= 0)
      || typeof b.directory !== "boolean" || typeof b.symlink !== "boolean"
      || (c.uid !== b.uid && c.uid !== 0) || (c.gid !== b.gid && c.gid !== 0)
      || (b.mode & 0o6000)) throw new Error("Invalid ownership journal entry.");
    decodePath(b.path);
    seen.add(b.path);
  }
  return doc.changes;
}

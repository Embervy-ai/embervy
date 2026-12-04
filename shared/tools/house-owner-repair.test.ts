import { afterEach, expect, test } from "bun:test";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { account, decodePath, HouseTree, parseJournal, resolveHouse } from "./house-owner-fs";
import { accountless, executeBack, executeRepair, planRepair, type Change, type Entry } from "./house-owner-policy";
import { rootSystemService } from "./house-owner-service";
const confirmedService = rootSystemService(import.meta.dir, { EMBERVY_APP_SERVICE: "house-app" }, () => ({
  status: 0, stdout: `LoadState=loaded\nUser=root\nWorkingDirectory=${import.meta.dir}\n`,
}));
import { parseCommand } from "./house-owner-repair";

const temps: string[] = [];
function temp() { const dir = mkdtempSync(join(tmpdir(), "house-owner-test-")); temps.push(dir); return dir; }
afterEach(() => { for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const encoded = (name: string) => Buffer.from(name).toString("base64");
function entry(name = "", values: Partial<Entry> = {}): Entry {
  return { path: encoded(name), uid: 48123, gid: 48124, mode: name ? 0o100640 : 0o40700,
    ino: name ? 2 : 1, dev: 7, directory: !name, symlink: false, nlink: 1, ...values };
}
function fake(entries: Entry[]) {
  const state = new Map(entries.map(e => [e.path, { ...e }]));
  const calls: Array<[string, number, number]> = [];
  let journal = "", saved = false;
  const io = {
    save(changes: Change[]) { journal = JSON.stringify({ version: 1, home: "/house", changes }); saved = true; return "/protected/stamp/manifest.json"; },
    stat(e: Entry) { const current = state.get(e.path); if (!current) throw new Error("gone"); return { ...current }; },
    chown(e: Entry, uid: number, gid: number) { expect(saved).toBe(true); calls.push([e.path, uid, gid]); Object.assign(state.get(e.path)!, { uid, gid }); },
    scan() { return [...state.values()]; },
  };
  return { io, state, calls, journal: () => journal };
}
function apply(entries: Entry[], group: string | null = null) {
  const f = fake(entries);
  const plan = planRepair(0, confirmedService, entries[0], null, group, entries);
  return { ...f, plan, result: executeRepair(plan, entries[0], f.io) };
}

test("orphan uid/gid changes are independent, journal precedes every call, foreign ownership is preserved", () => {
  const entries = [entry(), entry("own"), entry("uid-only", { gid: 55, ino: 3 }),
    entry("gid-only", { uid: 56, ino: 4 }), entry("foreign", { uid: 57, gid: 58, ino: 5 })];
  const f = apply(entries);
  expect(f.result.code).toBe(0);
  expect(f.result.changed).toBe(4);
  expect(parseJournal(f.journal(), "/house").map(c => [c.before.path, c.before.uid, c.before.gid, c.uid, c.gid])).toEqual([
    [encoded("own"), 48123, 48124, 0, 0],
    [encoded("uid-only"), 48123, 55, 0, 55], [encoded("gid-only"), 56, 48124, 56, 0],
    ["", 48123, 48124, 0, 0],
  ]);
  expect(f.state.get(encoded("foreign"))).toEqual(entries[4]);
  for (const e of entries) expect(f.state.get(e.path)?.mode).toBe(e.mode);
});
test("an existing group is retained even for the orphan uid", () => {
  const f = apply([entry()], "existing-group");
  expect(f.calls).toEqual([["", 0, 48124]]);
});
test("already-root house with root system service is a successful no-op and creates no journal", () => {
  const root = entry("", { uid: 0, gid: 0 });
  const plan = planRepair(0, confirmedService, root, "root", "root", [root]);
  const f = fake([root]);
  expect(plan.reason).toContain("nothing to do");
  expect(executeRepair(plan, root, f.io).code).toBe(0);
  expect(f.journal()).toBe("");
});
test("existing account refuses without a journal", () => {
  const root = entry(), f = fake([root]);
  const plan = planRepair(0, confirmedService, root, "account", null, [root]);
  expect(plan.reason).toContain("existing account");
  expect(executeRepair(plan, root, f.io).code).toBe(1);
  expect(f.calls).toHaveLength(0); expect(f.journal()).toBe("");
});
for (const status of ["refused", "unknown"] as const) test(`${status} service evidence refuses regardless of uid`, () => {
  for (const uid of [0, 48123]) {
    expect(planRepair(0, { ...confirmedService, status, reason: "unconfirmed service" }, entry("", { uid }), null, null, []).action).toBe("refuse");
  }
});
test("non-root cannot apply even an already-root house", () => {
  expect(planRepair(2001, confirmedService, entry("", { uid: 0 }), "root", "root", []).action).toBe("refuse");
});
test("journal failure means zero ownership changes", () => {
  const root = entry(), f = fake([root]);
  const plan = planRepair(0, confirmedService, root, null, null, [root]);
  expect(() => executeRepair(plan, root, { ...f.io, save() { throw new Error("disk full"); } })).toThrow("disk full");
  expect(f.calls).toHaveLength(0);
});
for (const mode of [0o104755, 0o102755, 0o42750]) test(`privilege mode ${mode.toString(8)} is skipped and fails after safe work`, () => {
  const privileged = entry("privileged", { mode, directory: mode === 0o42750 });
  const f = apply([entry(), privileged, entry("safe", { ino: 3 })]);
  expect(f.result.code).toBe(1); expect(f.result.changed).toBe(2); expect(f.result.remaining).toBe(1);
  expect(f.plan.blocked).toEqual([privileged]);
  expect(f.state.get(privileged.path)).toEqual(privileged);
  expect(parseJournal(f.journal(), "/house")).toHaveLength(2);
});
test("hardlinked files are withheld", () => {
  const f = apply([entry(), entry("linked", { nlink: 2 })]);
  expect(f.result.code).toBe(1); expect(f.plan.blocked).toHaveLength(1);
});
test("foreign filesystems are not selected", () => {
  const root = entry(), other = entry("mount", { dev: 8 });
  expect(planRepair(0, confirmedService, root, null, null, [root, other]).changes.map(c => c.before.path)).toEqual([""]);
});
test("newline and arbitrary pathname bytes round-trip through manifest and back", () => {
  const path = Buffer.from([110, 10, 255, 34]).toString("base64");
  const f = apply([entry(), entry("", { path, directory: false, mode: 0o100600, ino: 2 })]);
  const changes = parseJournal(f.journal(), "/house");
  expect(decodePath(changes[0].before.path)).toEqual(Buffer.from([110, 10, 255, 34]));
  expect(executeBack(changes, f.io)).toEqual({ restored: 2, skipped: 0, failed: 0, code: 0 });
  expect(f.state.get(path)?.uid).toBe(48123);
  expect(f.state.get(path)?.gid).toBe(48124);
});
test("back preserves reassigned, replaced, and newly privileged entries", () => {
  const f = apply([entry(), entry("reassigned"), entry("replaced", { ino: 3 }), entry("privileged", { ino: 4 })]);
  f.state.get(encoded("reassigned"))!.uid = 99;
  f.state.get(encoded("replaced"))!.ino = 999;
  f.state.get(encoded("privileged"))!.mode |= 0o4000;
  const result = executeBack(parseJournal(f.journal(), "/house"), f.io);
  expect(result.restored).toBe(1); expect(result.skipped).toBe(3);
  expect(f.state.get(encoded("reassigned"))!.uid).toBe(99);
});
test("back skips group-only repair on a still-non-root-owned entry", () => {
  const f = apply([entry(), entry("group-only", { uid: 99 })]);
  expect(executeBack(parseJournal(f.journal(), "/house"), f.io).skipped).toBe(1);
});
test("second apply is harmless", () => {
  const f = apply([entry(), entry("file")]);
  const root = f.state.get("")!;
  const plan = planRepair(0, confirmedService, root, "root", "root", f.io.scan());
  expect(executeRepair(plan, root, f.io).code).toBe(0);
  expect(f.calls).toHaveLength(2);
});
test("changed metadata before lchown is refused and counted", () => {
  const root = entry(), f = fake([root]);
  const plan = planRepair(0, confirmedService, root, null, null, [root]);
  f.state.get("")!.uid = 42;
  const result = executeRepair(plan, root, f.io);
  expect(result.code).toBe(1); expect(result.failed).toBe(1); expect(f.calls).toHaveLength(0);
});
test("symlink scan never visits an outside target; planner changes the link itself only", () => {
  const home = temp(), outside = temp();
  writeFileSync(join(outside, "secret"), "not read");
  symlinkSync(outside, join(home, "link"));
  const before = lstatSync(join(outside, "secret"));
  const tree = new HouseTree(home);
  try {
    const entries = tree.scan();
    expect(entries).toHaveLength(2);
    const link = entries.find(e => e.path === encoded("link"))!;
    expect(link.symlink).toBe(true);
    const simulated = entries.map(e => ({ ...e, uid: 48123, gid: 48124 }));
    const f = apply(simulated);
    expect(f.calls.map(c => c[0])).toEqual([encoded("link"), ""]);
    expect(lstatSync(join(outside, "secret")).uid).toBe(before.uid);
    expect(readFileSync(join(outside, "secret"), "utf8")).toBe("not read");
  } finally { tree.close(); }
});
test("real scan preserves newline and non-UTF-8 filename bytes", () => {
  const home = temp();
  const name = Buffer.from([110, 10, 255, 34]);
  const path = Buffer.concat([Buffer.from(home + "/"), name]);
  writeFileSync(path, "");
  const tree = new HouseTree(home);
  try {
    const file = tree.scan().find(e => e.path !== "")!;
    expect(decodePath(file.path)).toEqual(name);
    expect(tree.stat(file).ino).toBe(lstatSync(path).ino);
  } finally { tree.close(); }
});
test("failed final verification still reports the durable rollback list", () => {
  const root = entry(), f = fake([root]);
  const plan = planRepair(0, confirmedService, root, null, null, [root]);
  const result = executeRepair(plan, root, { ...f.io, scan() { throw new Error("unreadable directory"); } });
  expect(result.code).toBe(1); expect(result.changed).toBe(1); expect(result.remaining).toBe(-1);
  expect(result.journal).toContain("manifest.json");
});
test("intermediate symlink introduced after scan is refused", () => {
  const home = temp(), outside = temp();
  mkdirSync(join(home, "sub")); writeFileSync(join(home, "sub/file"), "");
  const tree = new HouseTree(home);
  try {
    const file = tree.scan().find(e => e.path === encoded("sub/file"))!;
    rmSync(join(home, "sub"), { recursive: true });
    symlinkSync(outside, join(home, "sub"));
    expect(() => tree.stat(file)).toThrow();
  } finally { tree.close(); }
});
test("manifest rejects traversal, duplicate paths and another house", () => {
  const c = { before: entry(), uid: 0, gid: 0 };
  for (const path of ["../outside", "/outside", "x/../y", "x\0y"]) {
    expect(() => parseJournal(JSON.stringify({ version: 1, home: "/house", changes: [{ ...c, before: entry(path) }] }), "/house")).toThrow();
  }
  expect(() => parseJournal(JSON.stringify({ version: 1, home: "/house", changes: [c, c] }), "/house")).toThrow();
  expect(() => parseJournal(JSON.stringify({ version: 1, home: "/other", changes: [c] }), "/house")).toThrow();
});
function fixture() {
  const home = temp(); mkdirSync(join(home, "shared/tools"), { recursive: true }); mkdirSync(join(home, "Brain"));
  for (const name of ["house-owner-repair.ts", "house-owner-fs.ts", "house-owner-policy.ts", "house-owner-service.ts", "house-owner-command.ts"]) {
    copyFileSync(join(import.meta.dir, name), join(home, "shared/tools", name));
  }
  return home;
}
test("home is found from installed script, not cwd; explicit other home refuses", () => {
  const home = fixture(), script = join(home, "shared/tools/house-owner-repair.ts");
  expect(resolveHouse(script)).toBe(home); expect(resolveHouse(script, home)).toBe(home);
  expect(() => resolveHouse(script, temp())).toThrow("same house");
  expect(() => resolveHouse(script, "")).toThrow();
});
test("CLI default is check; no force, uid, home, kind or test bypass flags exist", () => {
  expect(parseCommand([]).command).toBe("check");
  for (const args of [["apply", "--force"], ["apply", "--uid=0"], ["--test"], ["apply", "--kind=resident"], ["--home", "/house"], ["back", "../../bad"]]) {
    expect(() => parseCommand(args)).toThrow("No override flags");
  }
});
test("production apply cannot be enabled by invented markers; unsuccessful output explains both recovery limits", () => {
  const home = fixture();
  writeFileSync(join(home, ".env"), "EMBERVY_SYSTEMD_SCOPE=system\nHOUSE_KIND=resident\n");
  const before = readdirSync(home, { recursive: true }).sort();
  const r = Bun.spawnSync([process.execPath, join(home, "shared/tools/house-owner-repair.ts"), "apply"], {
    cwd: "/", env: { PATH: process.env.PATH!, EMBERVY_HOME: home, HOUSE_KIND: "resident", HOUSE_OWNER_TEST_ROOT: "1" },
  });
  expect(r.exitCode).toBe(1);
  expect(r.stdout.toString() + r.stderr.toString()).toMatch(/Only root|EMBERVY_APP_SERVICE is missing/);
  expect(r.stderr.toString()).toContain("group changes only on entries still owned by root");
  expect(r.stderr.toString()).toContain("Apply can be repeated while the house directory still has the orphan owner");
  expect(readdirSync(home, { recursive: true }).sort()).toEqual(before);
});
test("default check is read-only and reports both evidence measurements and the apply decision", () => {
  const home = fixture();
  const before = readdirSync(home, { recursive: true }).sort();
  const r = Bun.spawnSync([process.execPath, join(home, "shared/tools/house-owner-repair.ts")], {
    cwd: "/", env: { PATH: process.env.PATH!, EMBERVY_HOME: home },
  });
  expect({ code: r.exitCode, error: r.stderr.toString() }).toEqual({ code: 0, error: "" });
  expect(r.stdout.toString()).toContain("Orphaned owner:");
  expect(r.stdout.toString()).toContain("Root system service: refused; unit=<unavailable>, scope=system, User=<unavailable>, WorkingDirectory=<unavailable>");
  expect(r.stdout.toString()).toContain("Apply would not change ownership");
  expect(r.stdout.toString()).toContain("EMBERVY_APP_SERVICE is missing");
  expect(r.stdout.toString()).toContain("Same-filesystem entries");
  expect(r.stdout.toString()).toContain("Planned changes: 0");
  expect(readdirSync(home, { recursive: true }).sort()).toEqual(before);
});
test("NSS root lookup uses the system account database", () => {
  expect(account("passwd", 0)).not.toBeNull();
  expect(account("group", 0)).not.toBeNull();
});

// The tests below change real owners in a throw-away tree. That needs root; elsewhere they are skipped.
import { chmodSync, lchownSync } from "node:fs";
const asRoot = process.geteuid?.() === 0;
function ownedTree() {
  const home = temp(), outside = temp();
  mkdirSync(join(home, "sub/deep"), { recursive: true });
  writeFileSync(join(home, "a"), "a"); writeFileSync(join(home, "sub/b"), "b"); chmodSync(join(home, "sub/b"), 0o640);
  writeFileSync(join(home, "sub/deep/c"), "c"); writeFileSync(join(outside, "secret"), "outside");
  symlinkSync(join(outside, "secret"), join(home, "sub/link"));
  const names = ["sub/deep/c", "sub/deep", "sub/link", "sub/b", "sub", "a", ""];
  for (const name of names) lchownSync(join(home, name), 48123, 48124);
  const owners = () => Object.fromEntries(names.map(n => [n, `${lstatSync(join(home, n)).uid}:${lstatSync(join(home, n)).gid}`]));
  return { home, outside, names, owners };
}
function realIo(tree: HouseTree, stopAfter = Infinity) {
  const journals: Change[][] = [];
  let calls = 0;
  return { journals, io: {
    save(changes: Change[]) { journals.push(JSON.parse(JSON.stringify(changes))); return "/protected/stamp/manifest.json"; },
    stat: tree.stat.bind(tree), scan: tree.scan.bind(tree),
    chown(e: Entry, uid: number, gid: number) { if (++calls > stopAfter) throw new Error("interrupted"); tree.chown(e, uid, gid); },
  } };
}
test.skipIf(!asRoot)("real apply changes every owner, keeps modes, and leaves a symlink's outside target alone; real back restores", () => {
  const t = ownedTree(), tree = new HouseTree(t.home);
  try {
    const outsideBefore = lstatSync(join(t.outside, "secret"));
    const entries = tree.scan(), root = entries.find(e => e.path === "")!;
    const { io, journals } = realIo(tree);
    const plan = planRepair(0, confirmedService, root, null, null, entries);
    expect(plan.changes.at(-1)!.before.path).toBe("");
    expect(executeRepair(plan, root, io)).toMatchObject({ code: 0, changed: 7, failed: 0, remaining: 0 });
    expect(new Set(Object.values(t.owners()))).toEqual(new Set(["0:0"]));
    expect(lstatSync(join(t.home, "sub/b")).mode & 0o777).toBe(0o640);
    expect(lstatSync(join(t.outside, "secret")).uid).toBe(outsideBefore.uid);
    expect(executeBack(journals[0], io)).toEqual({ restored: 7, skipped: 0, failed: 0, code: 0 });
    expect(new Set(Object.values(t.owners()))).toEqual(new Set(["48123:48124"]));
    expect(lstatSync(join(t.outside, "secret")).uid).toBe(outsideBefore.uid);
  } finally { tree.close(); }
});
test.skipIf(!asRoot)("an apply that stops midway leaves the house directory with its orphan owner, and a second apply finishes", () => {
  const t = ownedTree(), tree = new HouseTree(t.home);
  try {
    const first = tree.scan(), root = first.find(e => e.path === "")!;
    const stopped = realIo(tree, 3);
    expect(executeRepair(planRepair(0, confirmedService, root, null, null, first), root, stopped.io)).toMatchObject({ code: 1, changed: 3, failed: 4, remaining: 4 });
    expect(t.owners()[""]).toBe("48123:48124");
    const second = tree.scan(), again = second.find(e => e.path === "")!;
    const resumed = realIo(tree);
    const plan = planRepair(0, confirmedService, again, null, null, second);
    expect(plan.action).toBe("apply"); expect(plan.changes).toHaveLength(4);
    expect(executeRepair(plan, again, resumed.io)).toMatchObject({ code: 0, changed: 4, failed: 0, remaining: 0 });
    expect(new Set(Object.values(t.owners()))).toEqual(new Set(["0:0"]));
    // Both runs have their own list; undoing both restores the whole tree.
    for (const journal of [resumed.journals[0], stopped.journals[0]]) executeBack(journal, resumed.io);
    expect(new Set(Object.values(t.owners()))).toEqual(new Set(["48123:48124"]));
  } finally { tree.close(); }
});
test("a root-owned house with leftover entries of an accountless id is refused, not reported as done", () => {
  const root = entry("", { uid: 0, gid: 0 }), f = fake([root, entry("left")]);
  const plan = planRepair(0, confirmedService, root, "root", "root", f.io.scan(), 1);
  expect(plan.action).toBe("refuse"); expect(plan.reason).toContain("back <timestamp>");
  expect(executeRepair(plan, root, f.io).code).toBe(1);
  expect(f.calls).toHaveLength(0); expect(f.journal()).toBe("");
});

test("one failed entry keeps the house directory with its orphan owner; a repeat finishes once the entry can change", () => {
  const entries = [entry(), entry("ok"), entry("stuck", { ino: 3 })], f = fake(entries);
  let stuck = true;
  const io = { ...f.io, chown(e: Entry, uid: number, gid: number) { if (stuck && e.path === encoded("stuck")) throw new Error("EPERM"); f.io.chown(e, uid, gid); } };
  const first = executeRepair(planRepair(0, confirmedService, entries[0], null, null, entries), entries[0], io);
  expect(first).toMatchObject({ code: 1, changed: 1, failed: 2, remaining: 2 });
  expect(f.state.get("")!.uid).toBe(48123);
  stuck = false;
  const now = f.io.scan().map(e => ({ ...e })), plan = planRepair(0, confirmedService, now[0], null, null, now);
  expect(plan.changes.map(c => c.before.path)).toEqual([encoded("stuck"), ""]);
  expect(executeRepair(plan, now[0], io)).toMatchObject({ code: 0, changed: 2, failed: 0, remaining: 0 });
});
test("accountless counts a uid or a gid without an entry, never root or named ids", () => {
  const lookup = (db: "passwd" | "group", id: number) => (id === 0 ? "root" : id === 92 ? "named" : null);
  expect(accountless([entry("", { uid: 0, gid: 0 }), entry("u", { gid: 0 }), entry("g", { uid: 0 }),
    entry("named", { uid: 92, gid: 92 }), entry("both")], lookup)).toBe(3);
});

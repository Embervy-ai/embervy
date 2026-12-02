import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { rootSystemService, serviceEvidenceLine } from "./house-owner-service";
import { planRepair, executeRepair, type Entry } from "./house-owner-policy";
import { account } from "./house-owner-fs";
import type { CommandRunner } from "./house-owner-command";

const homes: string[] = [];
function house() { const home = mkdtempSync(join(tmpdir(), "house-owner-service-")); homes.push(home); return home; }
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });
const env = { EMBERVY_APP_SERVICE: "house-app" };
const response = (home: string, user = "") => ({ status: 0, stdout: `User=${user}\nLoadState=loaded\nWorkingDirectory=${home}\n` });
const owner: Entry = { path: "", uid: 48123, gid: 48124, mode: 0o40700, dev: 7, ino: 1, directory: true, symlink: false, nlink: 1 };

test("both recorded NSS and systemd evidence permit root apply, with a journal before mutation", () => {
  const home = house(); mkdirSync(join(home, "Claude"));
  const calls: string[] = [];
  const run: CommandRunner = (file, args, options) => {
    expect(options).toEqual({ encoding: "utf8", timeout: 5000, maxBuffer: 65536, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } });
    calls.push(file);
    if (file === "/usr/bin/getent") { expect(args).toEqual(["passwd", "48123"]); return { status: 2, stdout: "" }; }
    expect(file).toBe("/usr/bin/systemctl");
    expect(args).toEqual(["--system", "show", "--no-pager", "--all", "--property=LoadState,User,WorkingDirectory", "--", "house-app.service"]);
    return response(join(home, "Claude"));
  };
  const user = account("passwd", owner.uid, run);
  const service = rootSystemService(home, env, run);
  expect(service.status).toBe("confirmed");
  const plan = planRepair(0, service, owner, user, "kept-group", [owner]);
  let saved = false, current = { ...owner };
  const mutations: unknown[] = [];
  const result = executeRepair(plan, owner, {
    save(changes) { expect(changes).toHaveLength(1); saved = true; return "/protected/manifest.json"; },
    stat() { return current; },
    chown(entry, uid, gid) { expect(saved).toBe(true); mutations.push([entry.path, uid, gid]); current = { ...current, uid, gid }; },
    scan() { return [current]; },
  });
  expect(result.code).toBe(0); expect(result.changed).toBe(1);
  expect(mutations).toEqual([["", 0, 48124]]);
  expect(calls).toEqual(["/usr/bin/getent", "/usr/bin/systemctl"]);
  expect(serviceEvidenceLine(service)).toContain(`unit="house-app.service", scope=system, User="", WorkingDirectory=${JSON.stringify(join(home, "Claude"))}`);
});

for (const user of ["", "root"]) test(`literal User=${JSON.stringify(user)} is accepted`, () => {
  const home = house();
  expect(rootSystemService(home, env, () => response(home, user)).status).toBe("confirmed");
});

const cases: Array<[string, (home: string) => ReturnType<CommandRunner>, string]> = [
  ["unit not found", () => ({ status: 0, stdout: "LoadState=not-found\nUser=\nWorkingDirectory=\n" }), "was not found"],
  ["not found with nonzero exit", () => ({ status: 1, stdout: "LoadState=not-found\n" }), "was not found"],
  ["non-root service", home => response(home, "house-user"), 'User="house-user"'],
  ["numeric User is not the literal root contract", home => response(home, "0"), 'User="0"'],
  ["outside working directory", () => response("/"), "outside this house"],
  ["prefix sibling is outside", home => { mkdirSync(home + "-sibling"); homes.push(home + "-sibling"); return response(home + "-sibling"); }, "outside this house"],
  ["empty working directory", () => response(""), "empty or not an absolute"],
  ["relative working directory", () => response("Claude"), "empty or not an absolute"],
  ["nonexistent working directory", home => response(join(home, "absent")), "Cannot resolve"],
  ["working directory is a file", home => { writeFileSync(join(home, "file"), ""); return response(join(home, "file")); }, "not a directory"],
  ["systemctl missing", () => ({ status: null, stdout: "", error: { code: "ENOENT" } }), "systemctl is missing"],
  ["systemctl timeout", () => ({ status: null, stdout: "", error: { code: "ETIMEDOUT" } }), "timed out after 5000 ms"],
  ["no systemd", () => ({ status: 1, stdout: "", stderr: "System has not been booted with systemd as init system" }), "not been booted with systemd"],
  ["permission denied", () => ({ status: 1, stdout: "", stderr: "Access denied" }), "Access denied"],
  ["exec permission denied", () => ({ status: null, stdout: "", error: { code: "EACCES" } }), "EACCES"],
  ["missing property", home => ({ status: 0, stdout: `LoadState=loaded\nWorkingDirectory=${home}\n` }), "did not return"],
  ["duplicate property", home => ({ status: 0, stdout: response(home).stdout + "User=root\n" }), "duplicate"],
  ["masked unit", home => ({ status: 0, stdout: response(home).stdout.replace("loaded", "masked") }), 'LoadState is "masked"'],
];
for (const [name, recorded, reason] of cases) test(`${name}: fail closed with reason and zero writes`, () => {
  const home = house();
  const service = rootSystemService(home, env, () => recorded(home));
  expect(service.status).not.toBe("confirmed"); expect(service.reason).toContain(reason);
  const plan = planRepair(0, service, owner, null, null, [owner]);
  expect(plan.action).toBe("refuse"); expect(plan.reason).toContain(reason);
  let writes = 0;
  const result = executeRepair(plan, owner, { save() { writes++; return ""; }, stat() { return owner; }, chown() { writes++; }, scan() { return [owner]; } });
  expect(result.code).toBe(1); expect(writes).toBe(0);
});

test("WorkingDirectory symlink to outside is not evidence", () => {
  const home = house(), outside = house(); symlinkSync(outside, join(home, "link"));
  expect(rootSystemService(home, env, () => response(join(home, "link"))).reason).toContain("outside");
});
for (const source of ["environment", "house .env"]) test(`user scope from ${source} vetoes system probing`, () => {
  const home = house();
  if (source === "house .env") writeFileSync(join(home, ".env"), "EMBERVY_SYSTEMD_SCOPE='user'\n");
  let calls = 0;
  const service = rootSystemService(home, { ...env, EMBERVY_SYSTEMD_SCOPE: source === "environment" ? "user" : "system" }, () => { calls++; return response(home); });
  expect(service.scope).toBe("user"); expect(service.reason).toContain("EMBERVY_SYSTEMD_SCOPE=user"); expect(calls).toBe(0);
  expect(planRepair(0, service, owner, null, null, [owner]).action).toBe("refuse");
});
for (const unit of [undefined, "", "--help", "app;touch /tmp/no", "$(id)", "app*", "app\nother", "app/other", "%n", "foo\\x20bar", "a".repeat(256)]) {
  test(`missing or invalid app unit ${JSON.stringify(unit)} never executes systemctl`, () => {
    const home = house(); let calls = 0;
    const service = rootSystemService(home, { EMBERVY_APP_SERVICE: unit }, () => { calls++; return response(home); });
    expect(service.status).toBe("refused"); expect(service.reason).toContain("EMBERVY_APP_SERVICE"); expect(calls).toBe(0);
    expect(planRepair(0, service, owner, null, null, [owner]).action).toBe("refuse");
  });
}
test("reads only literal app and scope settings from .env; ambient app name takes precedence", () => {
  const home = house();
  writeFileSync(join(home, ".env"), "BROKEN='\nEVIL=$(touch SHOULD_NOT_RUN)\nexport EMBERVY_APP_SERVICE = 'house-app.service' # comment\nEMBERVY_SYSTEMD_SCOPE=system\n");
  const run: CommandRunner = (_, args) => { expect(args.at(-1)).toBe("house-app.service"); return response(home); };
  expect(rootSystemService(home, {}, run).status).toBe("confirmed");
  expect(rootSystemService(home, { EMBERVY_APP_SERVICE: "ambient-app" }, (_, args) => {
    expect(args.at(-1)).toBe("ambient-app.service"); return response(home);
  }).status).toBe("confirmed");
});
for (const text of ["EMBERVY_APP_SERVICE='unterminated\n", "EMBERVY_APP_SERVICE=app\nEMBERVY_APP_SERVICE=other\n"]) test("malformed selected .env setting fails closed", () => {
  const home = house(); writeFileSync(join(home, ".env"), text);
  expect(rootSystemService(home, {}, () => { throw new Error("must not execute"); }).status).toBe("unknown");
});
test("NSS command seam distinguishes no account, existing account and failed lookup", () => {
  expect(account("passwd", 48123, () => ({ status: 2, stdout: "" }))).toBeNull();
  expect(account("passwd", 48123, () => ({ status: 0, stdout: "named:x:48123:42::/:/bin/false\n" }))).toBe("named");
  for (const result of [{ status: 1, stdout: "" }, { status: 2, stdout: "unexpected" }, { status: null, stdout: "", error: { code: "ETIMEDOUT" } }]) {
    expect(() => account("passwd", 48123, () => result)).toThrow();
  }
});

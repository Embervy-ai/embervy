import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, statSync, lstatSync, chmodSync, symlinkSync, utimesSync, truncateSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keyFieldDirectory } from "./key-field";
import { envGet } from "./env-file";
test("CLI diagnostics, run, regular-file limits and env-file preservation", () => {
  const root = mkdtempSync(join(tmpdir(), "key-field-cli-details-"));
  const data = join(root, "data"), source = join(root, "source"), envFile = join(root, "service.env"), link = join(root, "linked.env");
  const value = "CANARY-run-secret-12345";
  const run = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "key-field.ts"), ...args], {
    cwd: root, env: { PATH: process.env.PATH!, EMBERVY_APP_DATA_DIR: data }, stdout: "pipe", stderr: "pipe",
  });
  const offered = (text: string) => {
    writeFileSync(source, text); const result = run("offer", source); expect(result.exitCode).toBe(0);
    return result.stdout.toString().match(/[a-f0-9]{12}/)![0];
  };
  const refused = (reason: RegExp, ...args: string[]) => {
    const result = run(...args); expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toMatch(reason);
    expect(result.stdout.toString() + result.stderr.toString()).not.toContain(value);
  };
  try {
    const id = offered(value);
    const child = run("run", id, "PRIVATE_VALUE", "--", process.execPath, "-e", 'console.log(process.env.PRIVATE_VALUE.length); console.error("child stderr"); process.exit(7)');
    expect(child.exitCode).toBe(7); expect(child.stdout.toString()).toBe(`${value.length}\n`);
    expect(child.stderr.toString()).toBe("child stderr\n");
    expect(child.stdout.toString() + child.stderr.toString()).not.toContain(value);
    writeFileSync(envFile, "BEFORE=keep\r\nexport TOKEN=old\r\nAFTER=keep", { mode: 0o644 });
    chmodSync(envFile, 0o644);
    symlinkSync(envFile, link); const before = statSync(envFile);
    const set = run("set-env", id, link, "TOKEN");
    expect(set.exitCode).toBe(0);
    expect(set.stderr.toString()).toMatch(/^Warning:.*readable.*\n$/);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    const text = readFileSync(envFile, "utf8");
    expect(text.split("\r\n")).toHaveLength(3);
    expect(text.startsWith("BEFORE=keep\r\nexport TOKEN=")).toBe(true);
    expect(text.endsWith("\r\nAFTER=keep")).toBe(true);
    expect(envGet(text, "TOKEN")).toBe(value);
    const after = statSync(envFile); expect([after.mode, after.uid, after.gid]).toEqual([before.mode, before.uid, before.gid]);
    refused(/Unknown key field id/, "read", "000000000000");
    refused(/Invalid variable name/, "set-env", id, envFile, "NOT-VALID");
    refused(/Invalid variable name/, "run", id, "NOT-VALID", "--", "true");
    refused(/File not found/, "set-env", id, join(root, "absent"), "TOKEN");
    refused(/File not found/, "offer", join(root, "absent"));
    refused(/regular file/, "offer", root);
    refused(/regular file/, "offer", link);
    const multi = offered(value + "\nsecond"); refused(/Multiline/, "set-env", multi, envFile, "TOKEN");
    const nul = offered(value + "\0"); refused(/null byte/, "run", nul, "TOKEN", "--", process.execPath, "-e", 'process.exit(0)');
    const past = new Date(Date.now() - 8 * 86400000); utimesSync(join(data, "key-field", id), past, past);
    refused(/expired/, "read", id);
    writeFileSync(source, ""); truncateSync(source, 16385);
    refused(/too large/, "offer", source);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("all four CLI operations use house storage without value arguments or set-env output", () => {
  const root = mkdtempSync(join(tmpdir(), "key-field-cli-"));
  const data = join(root, "data"), source = join(root, "source"), envFile = join(root, "service.env");
  const value = "CANARY-cli-value # safe";
  const run = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "key-field.ts"), ...args], {
    cwd: root, env: { PATH: process.env.PATH!, EMBERVY_HOME: root, EMBERVY_APP_DATA_DIR: data }, stdout: "pipe", stderr: "pipe",
  });
  try {
    expect(keyFieldDirectory({ EMBERVY_HOME: root })).toBe(join(import.meta.dir, "../../Claude/app/data/key-field"));
    writeFileSync(source, value);
    const offered = run("offer", source);
    expect(offered.exitCode).toBe(0); expect(offered.stderr.toString()).toBe("");
    expect(offered.stdout.toString()).toMatch(/^\[Key field · [a-f0-9]{12}\]\n$/);
    expect(offered.stdout.toString()).not.toContain(value);
    const id = offered.stdout.toString().match(/[a-f0-9]{12}/)![0];
    expect(readFileSync(join(data, "key-field", id), "utf8")).toBe(value);
    expect(run("read", id).stdout.toString()).toBe(value + "\n");
    writeFileSync(envFile, "OTHER=keep\nTOKEN=old\nexport TOKEN=older\n", { mode: 0o640 });
    const before = statSync(envFile);
    for (const name of ["TOKEN", "ADDED"]) {
      const set = run("set-env", id, envFile, name);
      expect(set.exitCode).toBe(0);
      expect(set.stdout.toString() + set.stderr.toString()).not.toContain(value);
      expect(set.stdout.toString()).toContain(`${Buffer.byteLength(value)} bytes`);
      expect(envGet(readFileSync(envFile, "utf8"), name)).toBe(value);
    }
    const after = statSync(envFile);
    expect([after.mode, after.uid, after.gid]).toEqual([before.mode, before.uid, before.gid]);
    expect(run("drop", id).exitCode).toBe(0);
    expect(run("read", id).exitCode).toBe(1);
    writeFileSync(source, "CANARY-multiline\nsecond");
    const multi = run("offer", source).stdout.toString().match(/[a-f0-9]{12}/)![0];
    const original = readFileSync(envFile, "utf8");
    const refused = run("set-env", multi, envFile, "TOKEN");
    expect(refused.exitCode).toBe(1); expect(refused.stderr.toString()).not.toContain("CANARY-multiline");
    expect(readFileSync(envFile, "utf8")).toBe(original);
    expect(run("read", "../source").exitCode).toBe(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("malformed CLI invocations report usage before validating ids", () => {
  const root = mkdtempSync(join(tmpdir(), "key-field-usage-"));
  const run = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "key-field.ts"), ...args], { env: { PATH: process.env.PATH!, EMBERVY_APP_DATA_DIR: join(root, "data") } });
  try {
    for (const bad of [[], ["unknown"], ["offer"], ["drop"], ["read"], ["set-env", "abcdef123456", "/tmp/x"]]) {
      const res = run(...bad);
      expect(res.exitCode).toBe(1);
      expect(res.stderr.toString()).toContain("Usage:");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

import { expect, test } from "bun:test";
import { configuredDirectories, doctorOwnership, ownershipPaths, SERVICE_DIRECTORIES } from "./house-owner-doctor";
import { ownershipFindings } from "./house-owner-policy";
import { rootSystemService } from "./house-owner-service";
import { account } from "./house-owner-fs";

const home = import.meta.dir;
const orphan = { path: `${home}/shared`, uid: 48123, mode: 0o40700,
  account: account("passwd", 48123, () => ({ status: 2, stdout: "" })) };
const named = { path: `${home}/Brain`, uid: 92, mode: 0o40750,
  account: account("passwd", 92, () => ({ status: 0, stdout: "service-account:x:92:92::/:/bin/false\n" })) };
const root = { path: home, uid: 0, mode: 0o40700, account: "root" };
const service = rootSystemService(home, { EMBERVY_APP_SERVICE: "house-app" }, () => ({
  status: 0, stdout: `LoadState=loaded\nUser=root\nWorkingDirectory=${home}\n`,
}));

test("both measured conditions warn with path, uid, mode and manual check, without a house-kind claim", () => {
  const findings = ownershipFindings(service, [orphan, { ...orphan, path: "/other" }], home);
  expect(findings).toHaveLength(1);
  expect(findings[0].id).toBe("health.owner.orphan");
  expect(findings[0].detail).toContain(`${JSON.stringify(orphan.path)}: uid 48123, mode 0700`);
  expect(findings[0].detail).toContain('"house-app.service" is a root system service');
  expect(findings[0].detail).not.toContain("/other");
  expect(findings[0].detail).not.toContain("resident");
  expect(findings[0].fix).toContain("house-owner-repair.ts");
  expect(findings[0].fix).toContain("check");
  expect(findings[0].fix).not.toContain(" apply");
});
for (const failure of [
  { status: 1, stdout: "", stderr: "Access denied" },
  { status: 1, stdout: "", stderr: "System has not been booted with systemd" },
  { status: null, stdout: "", error: { code: "ETIMEDOUT" } },
]) test("unreadable service evidence has an honest doctor line, never a repair suggestion", () => {
  const unreadable = rootSystemService(home, { EMBERVY_APP_SERVICE: "house-app" }, () => failure);
  const findings = ownershipFindings(unreadable, [orphan], home);
  expect(findings).toHaveLength(1);
  expect(findings[0].status).toBe("SKIP");
  expect(findings[0].detail).toContain("could not establish how this house runs");
  expect(findings[0].detail).toContain(unreadable.reason);
  expect(findings[0].fix).toBeUndefined();
});
test("existing account gets a cautious line without a repair suggestion", () => {
  const findings = ownershipFindings(service, [named], home);
  expect(findings).toHaveLength(1);
  expect(findings[0].id).toBe("health.owner.account");
  expect(findings[0].detail).toContain(`uid 92, mode 0750`);
  expect(findings[0].detail).toContain("may be intentional");
  expect(findings[0].fix).toBeUndefined();
});
test("orphan and existing-account paths can be reported independently", () => {
  expect(ownershipFindings(service, [orphan, named], home).map(f => f.id)).toEqual([
    "health.owner.orphan", "health.owner.account",
  ]);
});
test("user scope does not produce an orphan repair suggestion", () => {
  const scoped = rootSystemService(home, { EMBERVY_SYSTEMD_SCOPE: "user" });
  const findings = ownershipFindings(scoped, [orphan, named], home);
  expect(findings.some(f => f.id === "health.owner.orphan")).toBe(false);
  expect(findings.every(f => !f.fix)).toBe(true);
  expect(findings[0].detail).toContain("user scope");
});
test("a house owned by an existing account without a confirmed root system service gets no warning", () => {
  const scoped = rootSystemService(home, { EMBERVY_SYSTEMD_SCOPE: "user" });
  expect(ownershipFindings(scoped, [named], home).map(f => f.status)).toEqual(["SKIP"]);
  const ownUser = rootSystemService(home, { EMBERVY_APP_SERVICE: "house-app" }, () => ({
    status: 0, stdout: `LoadState=loaded\nUser=service-account\nWorkingDirectory=${home}\n`,
  }));
  expect(ownershipFindings(ownUser, [named], home).map(f => f.status)).toEqual(["SKIP"]);
});
test("unknown or missing service evidence keeps the account warning beside the honest line", () => {
  const unknown = rootSystemService(home, { EMBERVY_APP_SERVICE: "house-app" }, () => ({ status: 1, stdout: "", stderr: "Access denied" }));
  expect(ownershipFindings(unknown, [named], home).map(f => f.id)).toEqual(["health.owner.service", "health.owner.account"]);
  const noUnit = rootSystemService("/nonexistent-house", {});
  expect(ownershipFindings(noUnit, [named], home).map(f => f.id)).toEqual(["health.owner.service", "health.owner.account"]);
});
test("root-owned paths do not warn when service evidence is established", () => {
  expect(ownershipFindings(service, [root], home)).toEqual([]);
});
test("doctor wrapper uses measured service evidence rather than unavailable house classification", () => {
  // Bun loads a .env from the folder the test is started in; a house folder would supply the unit name.
  const saved = { service: process.env.EMBERVY_APP_SERVICE, scope: process.env.EMBERVY_SYSTEMD_SCOPE };
  delete process.env.EMBERVY_APP_SERVICE; delete process.env.EMBERVY_SYSTEMD_SCOPE;
  try {
    const findings = doctorOwnership("/nonexistent-house");
    expect(findings[0]).toMatchObject({ status: "SKIP", id: "health.owner.service" });
    expect(findings[0].detail).toContain("EMBERVY_APP_SERVICE is missing");
  } finally {
    if (saved.service !== undefined) process.env.EMBERVY_APP_SERVICE = saved.service;
    if (saved.scope !== undefined) process.env.EMBERVY_SYSTEMD_SCOPE = saved.scope;
  }
});
test("doctor paths include house ancestors, service code trees and explicit environment parents", () => {
  const paths = ownershipPaths("/uninstalled/house", configuredDirectories("/uninstalled/house", ["/external/config/brain.env"]));
  expect(paths.slice(0, 3)).toEqual(["/uninstalled/house", "/uninstalled", "/"]);
  for (const path of SERVICE_DIRECTORIES) expect(paths).toContain(`/uninstalled/house/${path}`);
  expect(paths).toContain("/external/config"); expect(paths).toContain("/external");
});

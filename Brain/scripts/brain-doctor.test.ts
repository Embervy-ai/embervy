import { expect, test } from "bun:test";
import { doctor, systemBusAvailable, systemBusArgs } from "./brain-doctor";

for (const scope of [undefined, "system", "other", "USER", "user"]) {
  test(`doctor probes the configured manager: ${scope ?? "unset"}`, () => {
    const env = { BRAIN_SYSTEMD_SCOPE: scope, BRAIN_STATE_DIR: "/nonexistent-doctor-test" };
    const args = [scope === "user" ? "--user" : "--system", "show", "--property=Version"];
    let calls = 0;
    const result = doctor(env, value => systemBusAvailable(value, ((command: string, actual: string[], options: any) => {
      calls++;
      expect(command).toBe("systemctl");
      expect(actual).toEqual(args);
      expect(options.env).toBe(env);
      expect(options.timeout).toBe(5000);
      return { status: 0, stdout: "Version=257.13-1~deb13u1\n" };
    }) as any));
    expect(calls).toBe(1);
    expect(systemBusArgs(env)).toEqual(args);
    expect(result.checks.find(c => c.name === "system-bus")).toEqual({ name: "system-bus", ok: true, detail: `systemctl ${args.join(" ")}` });
  });
}

for (const scope of ["system", "user"]) {
  for (const failure of ["refused", "timeout", "missing-version", "throw"]) {
    test(`doctor reports unavailable ${scope} manager: ${failure}`, () => {
      const result = doctor({ BRAIN_SYSTEMD_SCOPE: scope, BRAIN_STATE_DIR: "/nonexistent-doctor-test" }, env => systemBusAvailable(env, (() => {
        if (failure === "throw") throw new Error("missing systemctl");
        return { status: failure === "refused" ? 1 : 0, stdout: failure === "missing-version" ? "" : "Version=257\n", error: failure === "timeout" ? new Error("timeout") : undefined };
      }) as any));
      expect(result.ok).toBe(false);
      expect(result.checks.find(c => c.name === "system-bus")).toEqual({ name: "system-bus", ok: false, detail: `systemctl --${scope} show --property=Version` });
    });
  }
}

test("doctor recognises agy built-in search_web when BRAIN_AGY_BUILTIN_TOOLS=allow", () => {
  const base = { BRAIN_HEAD: "agy", BRAIN_AGY_BIN: "/usr/bin/agy", BRAIN_AGY_LOGIN_CHECK: "0", BRAIN_CONTROL_TOKEN: "test-control-token-123456", BRAIN_STATE_DIR: "/nonexistent-doctor-test" };
  const allowed = doctor({ ...base, BRAIN_AGY_BUILTIN_TOOLS: "allow", BRAIN_AGY_DISALLOWED_TOOLS: "swarm,run_workflow" }, () => true);
  const webAllowed = allowed.checks.find((c) => c.name === "web-backend");
  expect(webAllowed?.detail).toContain("agy built-in search_web");
  expect(webAllowed?.detail).not.toContain("Warning:");

  const blocked = doctor({ ...base, BRAIN_AGY_BUILTIN_TOOLS: "allow", BRAIN_AGY_DISALLOWED_TOOLS: "swarm,search_web" }, () => true);
  expect(blocked.checks.find((c) => c.name === "web-backend")?.detail).toContain("Warning:");
});

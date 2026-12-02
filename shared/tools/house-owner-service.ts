import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { probeOptions, runCommand, type CommandRunner } from "./house-owner-command";

export interface RootSystemService {
  status: "confirmed" | "refused" | "unknown";
  reason: string;
  unit: string | null;
  scope: "system" | "user";
  user: string | null;
  workingDirectory: string | null;
}
type Env = Record<string, string | undefined>;

/** Read only the requested literal setting; never source, expand or execute .env. */
function setting(text: string, key: string): string | undefined {
  let value: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (!match || match[1] !== key) continue;
    if (value !== undefined) throw new Error(`Duplicate ${key} in house .env.`);
    const raw = match[2].trim();
    const quoted = /^(["'])(.*?)\1\s*(?:#.*)?$/.exec(raw);
    if (raw.startsWith('"') || raw.startsWith("'")) {
      if (!quoted) throw new Error(`Invalid literal ${key} in house .env.`);
      value = quoted[2];
    } else value = raw.replace(/\s+#.*$/, "").trim();
  }
  return value;
}

/** Measures the configured app unit, not a resident/sandbox classification. */
export function rootSystemService(home: string, env: Env = process.env, run: CommandRunner = runCommand): RootSystemService {
  const evidence: RootSystemService = { status: "unknown", reason: "", unit: null, scope: "system", user: null, workingDirectory: null };
  const fail = (reason: string, status: RootSystemService["status"] = "refused") => ({ ...evidence, status, reason });
  try {
    let text = "";
    try { text = readFileSync(join(home, ".env"), "utf8"); }
    catch (error: any) { if (error.code !== "ENOENT") return fail(`Cannot read house .env (${error.code || "read failed"}).`, "unknown"); }
    // The scope veto is checked in both sources: an ambient system value must
    // not override an explicitly user-scoped house. No other .env keys are read.
    const scope = setting(text, "EMBERVY_SYSTEMD_SCOPE");
    evidence.scope = env.EMBERVY_SYSTEMD_SCOPE === "user" || scope === "user" ? "user" : "system";
    const configured = env.EMBERVY_APP_SERVICE ?? setting(text, "EMBERVY_APP_SERVICE");
    evidence.unit = configured ?? null;
    if (evidence.scope === "user") return fail("EMBERVY_SYSTEMD_SCOPE=user: the house uses the user scope, not a root system service.");
    if (!configured) return fail("EMBERVY_APP_SERVICE is missing or empty; no app unit can be established.");
    // One literal service name; no options, paths, globs, escapes or specifiers.
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.@:-]*$/.test(configured)) return fail("EMBERVY_APP_SERVICE contains invalid characters.");
    const unit = configured.endsWith(".service") ? configured : `${configured}.service`;
    if (unit.length > 255) return fail("EMBERVY_APP_SERVICE exceeds the systemd unit-name length limit.");
    evidence.unit = unit;
    const r = run("/usr/bin/systemctl", ["--system", "show", "--no-pager", "--all",
      "--property=LoadState,User,WorkingDirectory", "--", unit], probeOptions);
    if (r.error) {
      if (r.error.code === "ENOENT") return fail("systemctl is missing (/usr/bin/systemctl).", "unknown");
      if (r.error.code === "ETIMEDOUT") return fail("systemctl show timed out after 5000 ms.", "unknown");
      return fail(`systemctl show failed (${r.error.code || r.error.message || "command error"}).`, "unknown");
    }
    const properties = new Map<string, string>();
    for (const line of (r.stdout || "").split("\n").filter(Boolean)) {
      const match = /^(LoadState|User|WorkingDirectory)=(.*)$/.exec(line);
      if (!match || properties.has(match[1])) return fail("Invalid or duplicate systemctl show properties.", "unknown");
      properties.set(match[1], match[2]);
    }
    evidence.user = properties.get("User") ?? null;
    evidence.workingDirectory = properties.get("WorkingDirectory") ?? null;
    if (properties.get("LoadState") === "not-found") return fail(`System unit ${JSON.stringify(unit)} was not found.`);
    if (r.status !== 0) return fail(`systemctl show failed (exit ${r.status ?? "signal"}): ${JSON.stringify((r.stderr || "no diagnostic").trim().slice(0, 500))}.`, "unknown");
    if (properties.size !== 3) return fail("systemctl show did not return LoadState, User and WorkingDirectory.", "unknown");
    if (properties.get("LoadState") !== "loaded") return fail(`System unit LoadState is ${JSON.stringify(properties.get("LoadState"))}, not loaded.`);
    if (evidence.user !== "" && evidence.user !== "root") return fail(`System unit User=${JSON.stringify(evidence.user)} is not empty or root.`);
    if (!evidence.workingDirectory || !isAbsolute(evidence.workingDirectory)) return fail("System unit WorkingDirectory is empty or not an absolute path in this house.");
    let inside: string;
    try {
      const working = realpathSync(evidence.workingDirectory);
      if (!statSync(working).isDirectory()) return fail("System unit WorkingDirectory is not a directory.");
      inside = relative(realpathSync(home), working);
    }
    catch (error: any) { return fail(`Cannot resolve system unit WorkingDirectory in this house (${error.code || "path resolution failed"}).`, "unknown"); }
    if (inside === ".." || inside.startsWith("../") || isAbsolute(inside)) return fail("System unit WorkingDirectory is outside this house (resolved path).");
    return { ...evidence, status: "confirmed", reason: "App unit is a root system service with WorkingDirectory in this house." };
  } catch (error) {
    return fail(error instanceof Error ? error.message : "Root system service probe failed.", "unknown");
  }
}

export function serviceEvidenceLine(service: RootSystemService): string {
  const value = (v: string | null) => v === null ? "<unavailable>" : JSON.stringify(v);
  return `Root system service: ${service.status}; unit=${value(service.unit)}, scope=${service.scope}, User=${value(service.user)}, WorkingDirectory=${value(service.workingDirectory)}. ${service.reason}`;
}

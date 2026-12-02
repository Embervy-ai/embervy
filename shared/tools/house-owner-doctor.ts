import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { cachedAccounts, parents } from "./house-owner-fs";
import { ownershipFindings } from "./house-owner-policy";
import { rootSystemService } from "./house-owner-service";

// INSTALL.md's app, loop and watchdog units run these code trees. The
// wrappers load .env / Brain/brain.env; app imports shared scripts/calendar/mail.
export const SERVICE_DIRECTORIES = ["Brain", "Brain/scripts", "Claude", "Claude/scripts", "Claude/app",
  "Claude/app/public", "shared", "shared/scripts", "shared/tools", "shared/extensions", "shared/calendar", "shared/mail"];
export function ownershipPaths(home: string, extraDirectories: string[] = []): string[] {
  const result = new Set(parents(resolve(home)));
  for (const path of [...SERVICE_DIRECTORIES.map(p => resolve(home, p)), ...extraDirectories]) {
    // Include lexical and resolved parents: a symlinked code tree must not hide
    // either the path leading to the link or the directory actually read.
    for (const p of parents(resolve(home, path))) result.add(p);
    if (existsSync(path)) for (const p of parents(realpathSync(path))) result.add(p);
  }
  return [...result];
}
export function doctorOwnership(home: string, extraDirectories: string[] = []) {
  const service = rootSystemService(home);
  const lookup = cachedAccounts();
  if (service.workingDirectory?.startsWith("/")) extraDirectories = [...extraDirectories, service.workingDirectory];
  const entries = [];
  for (const path of ownershipPaths(home, extraDirectories)) {
    try {
      const s = statSync(path);
      if (s.isDirectory()) entries.push({ path, uid: s.uid, mode: s.mode, account: lookup("passwd", s.uid) });
    } catch (e: any) {
      if (e.code !== "ENOENT") throw e;
    }
  }
  return ownershipFindings(service, entries, home);
}
/** Directories from the doctor's explicit executable/environment overrides. */
export function configuredDirectories(home: string, files: Array<string | undefined>): string[] {
  return files.filter((f): f is string => !!f).map(f => dirname(resolve(home, f)));
}

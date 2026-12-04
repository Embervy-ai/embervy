#!/usr/bin/env bun
/** Explicit, local ownership maintenance. Never called automatically. */
import { lstatSync } from "node:fs";
import { cachedAccounts, displayPath, HouseTree, journalBase, listJournals, loadJournal, parents, resolveHouse, saveJournal } from "./house-owner-fs";
import { accountless, executeBack, executeRepair, planRepair } from "./house-owner-policy";
import { rootSystemService, serviceEvidenceLine } from "./house-owner-service";

export const INCOMPLETE_APPLY_NOTES = "Rollback restores group changes only on entries still owned by root; group-only changes on non-root-owned entries require manual review.\nApply can be repeated while the house directory still has the orphan owner: the house directory is changed last, and only when every other planned change succeeded. Each run writes its own rollback list; check names them.";

export function parseCommand(args: string[]): { command: "check" | "apply" | "back"; stamp?: string } {
  if (!args.length || (args.length === 1 && args[0] === "check")) return { command: "check" };
  if (args.length === 1 && args[0] === "apply") return { command: "apply" };
  if (args.length === 2 && args[0] === "back" && /^\d{4}-\d{2}-\d{2}T[\d-]+Z-[a-f0-9]{12}$/.test(args[1])) {
    return { command: "back", stamp: args[1] };
  }
  throw new Error("Usage: bun shared/tools/house-owner-repair.ts [check | apply | back <timestamp>]. No override flags are supported.");
}
export function main(args = process.argv.slice(2)): number {
  let clean = false;
  try {
    const code = perform(parseCommand(args));
    clean = code === 0;
    return code;
  } finally {
    if (args[0] === "apply" && !clean) console.error(INCOMPLETE_APPLY_NOTES);
  }
}
function perform({ command, stamp }: ReturnType<typeof parseCommand>): number {
  const euid = process.geteuid?.();
  if (command !== "check" && euid !== 0) throw new Error("Only root may apply or back ownership repairs.");
  const home = resolveHouse(import.meta.path, process.env.EMBERVY_HOME);
  console.log(`House: ${JSON.stringify(home)}`);
  const tree = new HouseTree(home);
  try {
    const io = {
      save: (changes: Parameters<typeof saveJournal>[1]) => {
        const file = saveJournal(home, changes);
        // Printed before the first change: an interrupted run must still have shown where its undo list is.
        console.log(`Rollback list (written before any change): ${JSON.stringify(file)}`);
        return file;
      },
      stat: tree.stat.bind(tree), chown: tree.chown.bind(tree), scan: tree.scan.bind(tree),
    };
    if (command === "back") {
      const result = executeBack(loadJournal(home, stamp!), io);
      console.log(`Restored: ${result.restored}; reassigned, replaced, or mode-changed entries skipped: ${result.skipped}; failed: ${result.failed}.`);
      return result.code;
    }
    const lookup = cachedAccounts();
    for (const path of parents(home)) {
      const s = lstatSync(path);
      console.log(`${JSON.stringify(path)}: uid ${s.uid} (${JSON.stringify(lookup("passwd", s.uid) ?? "no account")}), gid ${s.gid} (${JSON.stringify(lookup("group", s.gid) ?? "no account")}), mode ${(s.mode & 0o7777).toString(8).padStart(4, "0")}`);
    }
    const entries = tree.scan();
    const root = entries.find(e => e.path === "")!;
    const user = lookup("passwd", root.uid), group = lookup("group", root.gid);
    const orphanUid = root.uid !== 0 && user === null;
    const orphanGid = root.gid !== 0 && group === null;
    console.log(`Orphaned owner: ${orphanUid ? "yes" : "no"}; ${JSON.stringify(home)}: uid ${root.uid}, account=${JSON.stringify(user ?? "no account")}, mode ${(root.mode & 0o7777).toString(8).padStart(4, "0")}.`);
    const service = rootSystemService(home);
    console.log(serviceEvidenceLine(service));
    const uidCount = orphanUid ? entries.filter(e => e.uid === root.uid).length : 0;
    const gidCount = orphanGid ? entries.filter(e => e.gid === root.gid).length : 0;
    const either = entries.filter(e => (orphanUid && e.uid === root.uid) || (orphanGid && e.gid === root.gid)).length;
    console.log(`Same-filesystem entries (including house and symlinks): ${entries.length}; orphan uid: ${uidCount}; orphan gid: ${gidCount}; either: ${either}.`);
    const foreign = new Map<string, { count: number; examples: string[] }>();
    for (const entry of entries) {
      if ((!orphanUid || entry.uid !== root.uid) || (!orphanGid || entry.gid !== root.gid)) {
        const key = `uid ${entry.uid} (${JSON.stringify(lookup("passwd", entry.uid) ?? "no account")}), gid ${entry.gid} (${JSON.stringify(lookup("group", entry.gid) ?? "no account")})`;
        const row = foreign.get(key) ?? { count: 0, examples: [] };
        row.count++;
        if (row.examples.length < 5) row.examples.push(displayPath(home, entry.path));
        foreign.set(key, row);
      }
    }
    for (const [owner, row] of foreign) console.log(`Other ownership: ${owner}: ${row.count}; examples: ${row.examples.join(", ")}`);
    const privileged = entries.filter(e => e.mode & 0o6000);
    console.log(`Setuid/setgid entries: ${privileged.length}; never changed.`);
    for (const entry of privileged) console.log(`Privileged: ${displayPath(home, entry.path)}`);
    const leftovers = root.uid === 0 ? accountless(entries, lookup) : 0;
    if (root.uid === 0) console.log(`Entries below the root-owned house directory with a uid or gid without an account: ${leftovers}.`);
    const stamps = listJournals(home);
    console.log(`Rollback lists kept for this house: ${stamps === null ? "not readable for this user" : stamps.length ? stamps.join(", ") : "none"}.`);
    const plan = planRepair(euid ?? -1, service, root, user, group, entries, leftovers);
    console.log(`Apply would ${plan.action === "apply" ? "work" : "not change ownership"} for current effective uid ${euid ?? "unknown"}: ${plan.reason}`);
    console.log(`Planned changes: ${plan.changes.length}; blocked candidates: ${plan.blocked.length}.`);
    for (const entry of plan.blocked) console.log(`Blocked (privilege bits or hard links): ${displayPath(home, entry.path)}`);
    console.log(`Rollback storage: ${JSON.stringify(journalBase(home))}/<timestamp>/manifest.json (root-owned, 0600). Parents and other filesystems are never repaired. No services are stopped or restarted.`);
    if (command === "check") return 0;
    const result = executeRepair(plan, root, io);
    // A refusal counted nothing; a line of zeros would read like a clean result.
    if (plan.action === "refuse") { console.log("Nothing changed: apply was refused."); return result.code; }
    console.log(`Changed: ${result.changed}; failed or raced: ${result.failed}; orphan uid remaining: ${result.remaining < 0 ? "unknown (verification scan failed)" : result.remaining}; blocked: ${plan.blocked.length}.`);
    if (result.journal) console.log(`Rollback list: ${JSON.stringify(result.journal)}`);
    return result.code;
  } finally { tree.close(); }
}
if (import.meta.main) {
  try { process.exitCode = main(); }
  catch (error) {
    console.error(`house-owner-repair: ${error instanceof Error ? error.message : "operation failed"}`);
    process.exitCode = 1;
  }
}
